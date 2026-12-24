import type { WebContents } from 'electron';

const attachedIds = new Set<number>();
const hookedIds = new Set<number>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function ensureCleanupHook(wc: WebContents): void {
  const id = wc.id;
  if (hookedIds.has(id)) return;
  hookedIds.add(id);

  wc.debugger.on('detach', () => {
    attachedIds.delete(id);
  });
  wc.once('destroyed', () => {
    attachedIds.delete(id);
    hookedIds.delete(id);
  });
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

export function detachTrustedDebugger(wc: WebContents): void {
  if (wc.isDestroyed()) return;
  try {
    if (wc.debugger.isAttached()) {
      wc.debugger.detach();
    }
  } catch {
    // ignore detach errors
  } finally {
    attachedIds.delete(wc.id);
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
}
