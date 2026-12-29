import type { WebContents } from 'electron';

const attachedIds = new Set<number>();
const hookedIds = new Set<number>();
const leaseCounts = new Map<number, number>();
const pendingDetach = new Set<number>();
const inputQueues = new Map<number, Promise<void>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureCleanupHook(wc: WebContents): void {
  const id = wc.id;
  if (hookedIds.has(id)) return;
  hookedIds.add(id);

  wc.debugger.on('detach', () => {
    attachedIds.delete(id);
    pendingDetach.delete(id);
    leaseCounts.delete(id);
  });
  wc.once('destroyed', () => {
    attachedIds.delete(id);
    hookedIds.delete(id);
    pendingDetach.delete(id);
    leaseCounts.delete(id);
    inputQueues.delete(id);
  });
}

function forceDetachInternal(wc: WebContents): void {
  const id = wc.id;
  if (wc.isDestroyed()) {
    attachedIds.delete(id);
    pendingDetach.delete(id);
    leaseCounts.delete(id);
    return;
  }
  try {
    if (wc.debugger.isAttached()) {
      wc.debugger.detach();
    }
  } catch {
    // ignore detach errors
  } finally {
    attachedIds.delete(id);
    pendingDetach.delete(id);
  }
}

export async function ensureTrustedDebugger(wc: WebContents): Promise<void> {
  if (wc.isDestroyed()) {
    throw new Error('Tab đã đóng trước khi gắn debugger');
  }
  ensureCleanupHook(wc);
  if (wc.debugger.isAttached()) {
    attachedIds.add(wc.id);
    return;
  }
  wc.debugger.attach('1.3');
  attachedIds.add(wc.id);
}

/**
 * Acquires a reference-counted lease on `wc.debugger`.
 * Non-force calls to `detachTrustedDebugger(wc)` are deferred until the last lease releases.
 */
export async function acquireTrustedDebuggerLease(wc: WebContents): Promise<() => void> {
  await ensureTrustedDebugger(wc);
  const id = wc.id;
  leaseCounts.set(id, (leaseCounts.get(id) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = Math.max(0, (leaseCounts.get(id) ?? 1) - 1);
    if (next === 0) {
      leaseCounts.delete(id);
      if (pendingDetach.has(id)) {
        pendingDetach.delete(id);
        forceDetachInternal(wc);
      }
    } else {
      leaseCounts.set(id, next);
    }
  };
}

export function detachTrustedDebugger(wc: WebContents, opts?: { force?: boolean }): void {
  const id = wc.id;
  if (opts?.force) {
    leaseCounts.delete(id);
    pendingDetach.delete(id);
    forceDetachInternal(wc);
    return;
  }
  if ((leaseCounts.get(id) ?? 0) > 0) {
    pendingDetach.add(id);
    return;
  }
  forceDetachInternal(wc);
}

/**
 * Serializes trusted mouse/keyboard CDP commands per WebContents so background watchers
 * and active flows never interleave events on the same tab.
 */
export async function withTrustedInputLock<T>(
  wc: WebContents,
  fn: () => Promise<T>
): Promise<T> {
  if (wc.isDestroyed()) {
    throw new Error('Tab đã đóng');
  }
  const id = wc.id;
  ensureCleanupHook(wc);
  const prev = inputQueues.get(id) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(
    () => gate,
    () => gate
  );
  inputQueues.set(id, tail);
  await prev.catch(() => undefined);
  try {
    return await fn();
  } finally {
    release();
    if (inputQueues.get(id) === tail) {
      inputQueues.delete(id);
    }
  }
}

export interface TrustedClickOptions {
  moveDelayMs?: number;
  pressDelayMs?: number;
}

/**
 * Bắn chuỗi chuột trusted qua webContents.debugger (CDP 1.3):
 * mouseMoved -> chờ 70ms -> mousePressed -> chờ 50ms -> mouseReleased.
 */
export async function trustedClick(
  wc: WebContents,
  x: number,
  y: number,
  opts: TrustedClickOptions = {}
): Promise<void> {
  return withTrustedInputLock(wc, async () => {
    const { moveDelayMs = 70, pressDelayMs = 50 } = opts;
    await ensureTrustedDebugger(wc);

    const rx = Math.round(x);
    const ry = Math.round(y);
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: rx,
      y: ry,
      buttons: 0
    });
    await sleep(moveDelayMs);
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: rx,
      y: ry,
      button: 'left',
      buttons: 1,
      clickCount: 1
    });
    await sleep(pressDelayMs);
    await wc.debugger.sendCommand('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: rx,
      y: ry,
      button: 'left',
      buttons: 0,
      clickCount: 1
    });
  });
}

function sleepAbortableLocal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) {
    return Promise.reject(new Error('Đã dừng bởi người dùng'));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Đã dừng bởi người dùng'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type TrustedKeyName = 'Enter' | 'Backspace' | 'Tab';

const KEY_SPECS: Record<
  TrustedKeyName,
  { key: string; code: string; vk: number; text?: string }
> = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 }
};

async function pressKeyUnlocked(wc: WebContents, key: TrustedKeyName): Promise<void> {
  await ensureTrustedDebugger(wc);
  const spec = KEY_SPECS[key];
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    nativeVirtualKeyCode: spec.vk,
    ...(spec.text ? { text: spec.text, unmodifiedText: spec.text } : {})
  });
  await sleep(25);
  await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    nativeVirtualKeyCode: spec.vk
  });
}

export async function trustedPressKey(
  wc: WebContents,
  key: TrustedKeyName
): Promise<void> {
  return withTrustedInputLock(wc, () => pressKeyUnlocked(wc, key));
}

export async function trustedClearFocusedInput(wc: WebContents): Promise<void> {
  return withTrustedInputLock(wc, async () => {
    await ensureTrustedDebugger(wc);
    const modifier = process.platform === 'darwin' ? 4 : 2;
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyDown',
      modifiers: modifier,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65,
      commands: ['selectAll']
    });
    await sleep(20);
    await wc.debugger.sendCommand('Input.dispatchKeyEvent', {
      type: 'keyUp',
      modifiers: modifier,
      key: 'a',
      code: 'KeyA',
      windowsVirtualKeyCode: 65,
      nativeVirtualKeyCode: 65
    });
    await sleep(25);
    await pressKeyUnlocked(wc, 'Backspace');
  });
}

export interface TrustedTypeTextOptions {
  minDelayMs?: number;
  maxDelayMs?: number;
  signal?: AbortSignal;
}

/**
 * Gõ chuỗi văn bản theo nhịp người dùng qua CDP `Input.insertText` / `Input.dispatchKeyEvent`.
 * Hỗ trợ huỷ tức thì qua AbortSignal; không chỉnh sửa `navigator.webdriver`.
 */
export async function trustedTypeText(
  wc: WebContents,
  text: string,
  opts: TrustedTypeTextOptions = {}
): Promise<void> {
  return withTrustedInputLock(wc, async () => {
    const minDelayMs = Math.max(0, opts.minDelayMs ?? 35);
    const maxDelayMs = Math.max(minDelayMs, opts.maxDelayMs ?? 95);
    await ensureTrustedDebugger(wc);

    const chars = Array.from(text);
    for (let i = 0; i < chars.length; i++) {
      if (opts.signal?.aborted) {
        throw new Error('Đã dừng bởi người dùng');
      }
      const ch = chars[i];
      if (ch === '\n' || ch === '\r') {
        await pressKeyUnlocked(wc, 'Enter');
      } else if (ch === '\t') {
        await pressKeyUnlocked(wc, 'Tab');
      } else {
        await wc.debugger.sendCommand('Input.insertText', { text: ch });
      }
      if (i < chars.length - 1 && maxDelayMs > 0) {
        const delay = minDelayMs + Math.floor(Math.random() * (maxDelayMs - minDelayMs + 1));
        await sleepAbortableLocal(delay, opts.signal);
      }
    }
  });
}
