import type { WebContents } from 'electron';
import type { BrowserProfileDto } from '@new-shopee-tools/shared-contracts';
import type { TabManager } from '../tab-manager';
import { detachTrustedDebugger } from '../trusted-input';
import { getSellerReturnUrl } from './subaccount-entry-flow';

const USER_ABORT_MESSAGE = 'Đã dừng bởi người dùng';

function isBenignAbortError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    const text = String(err ?? '');
    return text.includes('ERR_ABORTED') || text.includes('-3');
  }
  const e = err as { code?: unknown; errno?: unknown; message?: unknown };
  if (e.code === 'ERR_ABORTED' || e.errno === -3) return true;
  const msg = String(e.message ?? '');
  return msg.includes('ERR_ABORTED') || /\(-3\)/.test(msg);
}

/**
 * Sleeps for `ms`, rejecting immediately with `Đã dừng bởi người dùng` if `signal` aborts.
 */
export function sleepOrReject(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new Error(USER_ABORT_MESSAGE));
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error(USER_ABORT_MESSAGE));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Sleeps for `ms`, resolving immediately when `signal` aborts.
 */
export function sleepOrResolve(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Races an async operation against `signal`, invoking `onAbort` and rejecting immediately on cancel.
 */
export function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onAbort?: () => void
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    try {
      onAbort?.();
    } catch {
      // ignore onAbort errors
    }
    void promise.catch(() => undefined);
    return Promise.reject(new Error(USER_ABORT_MESSAGE));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const handleAbort = () => {
      if (settled) return;
      settled = true;
      try {
        onAbort?.();
      } catch {
        // ignore onAbort errors
      }
      reject(new Error(USER_ABORT_MESSAGE));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', handleAbort);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', handleAbort);
        reject(err);
      }
    );
  });
}

/**
 * Loads `url` in `wc`, ignoring benign `ERR_ABORTED` (-3) when not user-aborted,
 * and racing against `timeoutMs` and `signal` (calling `wc.stop()` on abort/timeout).
 */
export async function loadUrlSafe(
  wc: WebContents,
  url: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<void> {
  const { timeoutMs = 25_000, signal } = opts;
  if (signal?.aborted) {
    throw new Error(USER_ABORT_MESSAGE);
  }
  if (wc.isDestroyed()) {
    throw new Error('Tab đã đóng');
  }

  const stopWc = () => {
    try {
      if (!wc.isDestroyed()) {
        wc.stop();
      }
    } catch {
      // ignore stop errors
    }
  };

  let timer: NodeJS.Timeout | null = null;
  const loadPromise = wc.loadURL(url).catch((err) => {
    if (signal?.aborted) {
      throw new Error(USER_ABORT_MESSAGE);
    }
    if (isBenignAbortError(err)) {
      return;
    }
    throw err;
  });

  const timeoutPromise =
    timeoutMs > 0
      ? new Promise<void>((resolveTimeout) => {
          timer = setTimeout(() => {
            stopWc();
            resolveTimeout();
          }, timeoutMs);
        })
      : null;

  try {
    const raced = timeoutPromise ? Promise.race([loadPromise, timeoutPromise]) : loadPromise;
    await raceWithAbort(raced, signal, stopWc);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Safely closes a temporary shop tab, returns a sameTab back to the seller return URL,
 * or force-detaches the debugger and leaves the tab open when human attention is needed.
 */
export async function closeOrReturnShopTab(opts: {
  tabManager: Pick<TabManager, 'getTab' | 'getWebContents' | 'closeTab' | 'waitForTabFinishLoad'>;
  profile: BrowserProfileDto;
  tabId: string;
  sameTab: boolean;
  keepForHuman?: boolean;
  signal?: AbortSignal;
  returnUrl?: string;
}): Promise<void> {
  const { tabManager, profile, tabId, sameTab, keepForHuman, signal } = opts;
  const tab = tabManager.getTab(tabId);
  if (!tab) return;

  if (keepForHuman || tab.state.attentionRequired) {
    const wc = tabManager.getWebContents(tabId);
    if (wc && !wc.isDestroyed()) {
      detachTrustedDebugger(wc, { force: true });
    }
    return;
  }

  if (sameTab) {
    const wc = tabManager.getWebContents(tabId);
    if (wc && !wc.isDestroyed() && !signal?.aborted) {
      const targetUrl = opts.returnUrl ?? getSellerReturnUrl(profile.loginType);
      await loadUrlSafe(wc, targetUrl, { timeoutMs: 20_000, signal }).catch(() => undefined);
      if (!signal?.aborted) {
        await tabManager.waitForTabFinishLoad(tabId, 20_000, signal).catch(() => undefined);
      }
    }
    return;
  }

  if (tab.state.role !== 'picker') {
    tabManager.closeTab(tabId);
  }
}
