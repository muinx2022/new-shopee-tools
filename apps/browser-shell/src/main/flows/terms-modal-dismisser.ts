import type { WebContents } from 'electron';
import { classifyShopeeTabAlert, isBanhangUrl, isShopPickerUrl } from '../shopee-url-classifier';
import { acquireTrustedDebuggerLease, detachTrustedDebugger, trustedClick } from '../trusted-input';
import { execPageFn, type Point } from './page-scripts';

export type { Point };

export interface TermsModalInspection {
  found: boolean;
  viewportReady: boolean;
  checkboxChecked: boolean;
  checkboxPoint: Point | null;
  confirmDisabled: boolean;
  confirmPoint: Point | null;
}

export type DismissTermsModalReason =
  | 'dismissed'
  | 'not-found'
  | 'not-eligible'
  | 'aborted'
  | 'viewport-not-ready'
  | 'failed';

export interface DismissTermsModalResult {
  dismissed: boolean;
  reason: DismissTermsModalReason;
  attempts: number;
  error?: string;
}

export interface TermsModalIo {
  isDestroyed: () => boolean;
  getUrl: () => string;
  inspect: () => Promise<TermsModalInspection>;
  isDebuggerAttached: () => boolean;
  acquireDebuggerLease?: () => Promise<() => void>;
  click: (x: number, y: number) => Promise<void>;
  detachDebugger: () => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type TermsModalLogFn = (
  level: 'info' | 'warn' | 'error' | 'success',
  source: string,
  message: string
) => void;

export interface DismissTermsModalOptions {
  signal?: AbortSignal;
  onLog?: TermsModalLogFn;
  logPrefix?: string;
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxAttempts?: number;
  io?: TermsModalIo;
}

export type TermsModalWatchTrigger = 'load' | 'navigate-in-page' | 'activate';

export type TermsModalRunner = (
  wc: WebContents | null,
  opts?: DismissTermsModalOptions
) => Promise<DismissTermsModalResult>;

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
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

export function isShopTermsWatchEligibleUrl(url: string): boolean {
  return isBanhangUrl(url) && !isShopPickerUrl(url) && classifyShopeeTabAlert(url) === null;
}

/**
 * Hàm tự chứa chạy trong ngữ cảnh trang (world MAIN) qua execPageFn.
 * TUYỆT ĐỐI không tham chiếu biến hoặc helper ngoài thân hàm.
 */
export function pageInspectTermsModal(): TermsModalInspection {
  const empty = (viewportReady: boolean): TermsModalInspection => ({
    found: false,
    viewportReady,
    checkboxChecked: false,
    checkboxPoint: null,
    confirmDisabled: true,
    confirmPoint: null
  });

  const viewportReady =
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    window.innerWidth > 0 &&
    window.innerHeight > 0;
  if (!viewportReady) {
    return empty(false);
  }

  const _na = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };

  const getRect = (el: Element | null | undefined): DOMRect | null => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    try {
      return el.getBoundingClientRect();
    } catch {
      return null;
    }
  };

  const isVisible = (el: Element | null | undefined): boolean => {
    const r = getRect(el);
    if (!r || !(r.width > 0 && r.height > 0)) return false;
    if (typeof window.getComputedStyle === 'function') {
      try {
        const st = window.getComputedStyle(el as Element);
        if (st) {
          if (st.display === 'none' || st.visibility === 'hidden') return false;
          const op = parseFloat(st.opacity || '1');
          if (!Number.isNaN(op) && op === 0) return false;
        }
      } catch {
        // ignore getComputedStyle errors
      }
    }
    return true;
  };

  const isInViewport = (x: number, y: number): boolean =>
    x > 0 && x < window.innerWidth && y > 0 && y < window.innerHeight;

  const scrollIntoViewSafe = (el: Element): void => {
    if (typeof el.scrollIntoView !== 'function') return;
    try {
      el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
    } catch {
      try {
        el.scrollIntoView({ block: 'center' });
      } catch {
        // ignore
      }
    }
  };

  const getClassTokens = (el: Element | null | undefined): string[] => {
    if (!el) return [];
    const cls = typeof el.className === 'string' ? el.className : '';
    return cls.toLowerCase().split(/\s+/).filter(Boolean);
  };

  const hasCheckedClass = (el: Element | null | undefined): boolean =>
    getClassTokens(el).some((tok) => !tok.includes('unchecked') && /^(.*[-_])?checked$/.test(tok));

  const isRootTag = (el: Element): boolean => {
    const tag = String(el.tagName || '').toUpperCase();
    return tag === 'BODY' || tag === 'HTML' || el === document.body || el === document.documentElement;
  };

  const matchesTitle = (t: string): boolean =>
    /dieu khoan\s*[-–—&]\s*dieu kien/.test(t) ||
    (t.includes('dieu khoan') && t.includes('dieu kien') && t.includes('dieu kien su dung'));

  const checkboxTextRe = /toi xac nhan da doc.*hieu va dong y/;

  const findConfirmButton = (root: Element): Element | null => {
    let nodes: ArrayLike<Element>;
    try {
      nodes = root.querySelectorAll('button, [role="button"], [class*="button"], [class*="btn"]');
    } catch {
      return null;
    }

    const candidates: Array<{ el: Element; preferred: boolean; area: number }> = [];
    const seen = new Set<Element>();

    for (let i = 0; i < nodes.length; i++) {
      let el = nodes[i];
      if (!el || !isVisible(el)) continue;
      if (_na(el.textContent) !== 'dong y') continue;

      const isBtn =
        String(el.tagName || '').toUpperCase() === 'BUTTON' ||
        (typeof el.getAttribute === 'function' && el.getAttribute('role') === 'button');
      if (!isBtn && typeof el.closest === 'function') {
        try {
          const ancestorBtn = el.closest('button, [role="button"]');
          if (ancestorBtn && root.contains(ancestorBtn) && _na(ancestorBtn.textContent) === 'dong y' && isVisible(ancestorBtn)) {
            el = ancestorBtn;
          }
        } catch {
          // ignore
        }
      }

      if (seen.has(el)) continue;
      const r = getRect(el);
      if (!r || r.width < 30 || r.height < 20) continue;
      seen.add(el);

      const preferred =
        String(el.tagName || '').toUpperCase() === 'BUTTON' ||
        (typeof el.getAttribute === 'function' && el.getAttribute('role') === 'button');
      candidates.push({ el, preferred, area: r.width * r.height });
    }

    if (candidates.length === 0) return null;
    candidates.sort((a, b) => {
      if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
      return a.area - b.area;
    });
    return candidates[0].el;
  };

  const pickInnermost = (items: Array<{ el: Element; area: number }>): Element | null => {
    if (items.length === 0) return null;
    const annotated = items.map((item, idx) => {
      let hasDesc = false;
      if (typeof item.el.contains === 'function') {
        for (let j = 0; j < items.length; j++) {
          if (idx === j) continue;
          if (item.el.contains(items[j].el)) {
            hasDesc = true;
            break;
          }
        }
      }
      return { ...item, hasDesc };
    });
    annotated.sort((a, b) => {
      if (a.hasDesc !== b.hasDesc) return a.hasDesc ? 1 : -1;
      return a.area - b.area;
    });
    return annotated[0].el;
  };

  // Pass 1: các container modal/dialog phổ biến
  let modal: Element | null = null;
  try {
    const modalNodes = document.querySelectorAll(
      '[role="dialog"], [aria-modal="true"], [class*="modal__box"], [class*="modal__content"], [class*="modal-content"], [class*="modal"], [class*="dialog"]'
    );
    const candidates: Array<{ el: Element; area: number }> = [];
    for (let i = 0; i < modalNodes.length; i++) {
      const el = modalNodes[i];
      if (!el || isRootTag(el) || !isVisible(el)) continue;
      const r = getRect(el);
      if (!r || r.width < 240 || r.height < 140) continue;
      const t = _na(el.textContent);
      if (!matchesTitle(t) || !checkboxTextRe.test(t) || !t.includes('dong y')) continue;
      candidates.push({ el, area: r.width * r.height });
    }
    modal = pickInnermost(candidates);
  } catch {
    modal = null;
  }

  // Pass 2: fallback cho CSS module / class đã bị hash
  if (!modal) {
    try {
      const allNodes = document.querySelectorAll('*');
      const textCandidates: Array<{ el: Element; area: number }> = [];
      for (let i = 0; i < allNodes.length; i++) {
        const el = allNodes[i];
        if (!el || isRootTag(el)) continue;
        const raw = el.textContent || '';
        if (!raw || raw.length > 1000) continue;
        const t = _na(raw);
        if (!t || t.length > 240 || !checkboxTextRe.test(t)) continue;
        if (!isVisible(el)) continue;
        const r = getRect(el);
        if (!r) continue;
        textCandidates.push({ el, area: r.width * r.height });
      }
      const bestText = pickInnermost(textCandidates);
      if (bestText) {
        let cur: Element | null = bestText.parentElement;
        for (let depth = 0; depth < 10 && cur && !isRootTag(cur); depth++, cur = cur.parentElement) {
          if (!isVisible(cur)) continue;
          const r = getRect(cur);
          if (!r || r.width < 240 || r.height < 140) continue;
          const t = _na(cur.textContent);
          if (!matchesTitle(t)) continue;
          if (findConfirmButton(cur)) {
            modal = cur;
            break;
          }
        }
      }
    } catch {
      modal = null;
    }
  }

  if (!modal) {
    return empty(true);
  }

  // Định vị checkbox & trạng thái checked bên trong modal
  const isCheckboxInput = (el: Element | null | undefined): boolean => {
    if (!el) return false;
    if (String(el.tagName || '').toUpperCase() !== 'INPUT') return false;
    const typeAttr = typeof el.getAttribute === 'function' ? el.getAttribute('type') : null;
    const typeProp = (el as HTMLInputElement).type;
    return String(typeAttr ?? typeProp ?? '').toLowerCase() === 'checkbox';
  };

  let labelEl: Element | null = null;
  try {
    const insideNodes = modal.querySelectorAll('*');
    const labelCandidates: Array<{ el: Element; area: number }> = [];
    for (let i = 0; i < insideNodes.length; i++) {
      const el = insideNodes[i];
      if (!el) continue;
      const raw = el.textContent || '';
      if (!raw || raw.length > 1000) continue;
      const t = _na(raw);
      if (!t || t.length > 240 || !checkboxTextRe.test(t)) continue;
      if (!isVisible(el)) continue;
      const r = getRect(el);
      if (!r) continue;
      labelCandidates.push({ el, area: r.width * r.height });
    }
    labelEl = pickInnermost(labelCandidates);
  } catch {
    labelEl = null;
  }

  let wrapper: Element | null = null;
  if (labelEl) {
    let cur: Element | null = labelEl;
    for (let depth = 0; depth <= 4 && cur && cur !== modal && !isRootTag(cur); depth++, cur = cur.parentElement) {
      const tag = String(cur.tagName || '').toUpperCase();
      const role = typeof cur.getAttribute === 'function' ? cur.getAttribute('role') : null;
      const cls = typeof cur.className === 'string' ? cur.className.toLowerCase() : '';
      let hasCheckboxInput = false;
      try {
        hasCheckboxInput =
          isCheckboxInput(cur) ||
          (typeof cur.querySelector === 'function' && Boolean(cur.querySelector('input[type="checkbox"]')));
      } catch {
        hasCheckboxInput = false;
      }
      if (tag === 'LABEL' || role === 'checkbox' || cls.includes('checkbox') || hasCheckboxInput) {
        wrapper = cur;
        break;
      }
    }
    if (!wrapper) wrapper = labelEl;
  }
  if (!wrapper && typeof modal.querySelector === 'function') {
    try {
      wrapper = modal.querySelector('input[type="checkbox"], [role="checkbox"]');
    } catch {
      wrapper = null;
    }
  }

  let input: Element | null = null;
  if (isCheckboxInput(wrapper)) {
    input = wrapper;
  } else {
    try {
      input =
        (wrapper && typeof wrapper.querySelector === 'function'
          ? wrapper.querySelector('input[type="checkbox"]')
          : null) ??
        (typeof modal.querySelector === 'function' ? modal.querySelector('input[type="checkbox"]') : null);
    } catch {
      input = null;
    }
  }

  let indicator: Element | null = null;
  if (wrapper && typeof wrapper.querySelector === 'function') {
    try {
      indicator = wrapper.querySelector(
        '[class*="indicator"], [class*="checkbox-inner"], [class*="checkbox__box"], [class*="checkbox-box"], [role="checkbox"]'
      );
    } catch {
      indicator = null;
    }
  }

  const checkboxChecked =
    Boolean(input && (input as HTMLInputElement).checked === true) ||
    (wrapper && typeof wrapper.getAttribute === 'function' && wrapper.getAttribute('aria-checked') === 'true') ||
    (input && typeof input.getAttribute === 'function' && input.getAttribute('aria-checked') === 'true') ||
    hasCheckedClass(wrapper) ||
    hasCheckedClass(indicator);

  let checkboxPoint: Point | null = null;
  if (indicator && isVisible(indicator)) {
    const r0 = getRect(indicator);
    if (r0 && r0.width >= 8 && r0.width <= 40 && r0.height >= 8 && r0.height <= 40) {
      scrollIntoViewSafe(indicator);
      const r = getRect(indicator);
      if (r) {
        const pt = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        if (isInViewport(pt.x, pt.y)) checkboxPoint = pt;
      }
    }
  }
  if (!checkboxPoint && input && isVisible(input)) {
    const r0 = getRect(input);
    if (r0 && r0.width >= 8 && r0.height >= 8) {
      scrollIntoViewSafe(input);
      const r = getRect(input);
      if (r) {
        const pt = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        if (isInViewport(pt.x, pt.y)) checkboxPoint = pt;
      }
    }
  }
  if (!checkboxPoint && wrapper && isVisible(wrapper)) {
    scrollIntoViewSafe(wrapper);
    const r = getRect(wrapper);
    if (r) {
      const pt = {
        x: Math.round(r.left + Math.min(12, r.width / 2)),
        y: Math.round(r.top + Math.min(12, r.height / 2))
      };
      if (isInViewport(pt.x, pt.y)) checkboxPoint = pt;
    }
  }

  // Định vị nút "Đồng ý" bên trong modal
  const confirmBtn = findConfirmButton(modal);
  let confirmDisabled = true;
  let confirmPoint: Point | null = null;

  if (confirmBtn) {
    let pointerNone = false;
    if (typeof window.getComputedStyle === 'function') {
      try {
        pointerNone = window.getComputedStyle(confirmBtn)?.pointerEvents === 'none';
      } catch {
        pointerNone = false;
      }
    }
    confirmDisabled =
      (confirmBtn as HTMLButtonElement).disabled === true ||
      (typeof confirmBtn.getAttribute === 'function' && confirmBtn.getAttribute('aria-disabled') === 'true') ||
      getClassTokens(confirmBtn).some((tok) => tok.includes('disabled')) ||
      pointerNone;

    scrollIntoViewSafe(confirmBtn);
    const r = getRect(confirmBtn);
    if (r) {
      const pt = { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      if (isInViewport(pt.x, pt.y)) {
        confirmPoint = pt;
      }
    }
  }

  return {
    found: true,
    viewportReady: true,
    checkboxChecked,
    checkboxPoint,
    confirmDisabled,
    confirmPoint
  };
}

function createWebContentsIo(wc: WebContents): TermsModalIo {
  return {
    isDestroyed: () => wc.isDestroyed(),
    getUrl: () => (wc.isDestroyed() ? '' : wc.getURL()),
    inspect: () => execPageFn(wc, pageInspectTermsModal),
    isDebuggerAttached: () => !wc.isDestroyed() && wc.debugger.isAttached(),
    acquireDebuggerLease: () => acquireTrustedDebuggerLease(wc),
    click: (x: number, y: number) => trustedClick(wc, x, y),
    detachDebugger: () => detachTrustedDebugger(wc),
    sleep: defaultSleep
  };
}

export async function dismissTermsModalOnWebContents(
  wc: WebContents | null,
  opts: DismissTermsModalOptions = {}
): Promise<DismissTermsModalResult> {
  const {
    signal,
    onLog,
    logPrefix = '',
    timeoutMs = 8_000,
    pollIntervalMs = 450,
    maxAttempts = 2
  } = opts;

  if (!opts.io && !wc) {
    return { dismissed: false, reason: 'aborted', attempts: 0 };
  }

  const io = opts.io ?? createWebContentsIo(wc!);
  const sleepFn = io.sleep ?? defaultSleep;
  let attempts = 0;

  const checkGuard = (): DismissTermsModalReason | null => {
    if (io.isDestroyed() || signal?.aborted) return 'aborted';
    if (!isShopTermsWatchEligibleUrl(io.getUrl())) return 'not-eligible';
    return null;
  };

  const logDismissed = () => {
    onLog?.('success', 'auto-dismiss', `${logPrefix}Đã tự động xác nhận và đóng hộp thoại "Điều khoản - Điều kiện".`);
  };

  try {
    const deadline = Date.now() + timeoutMs;
    let state: TermsModalInspection | null = null;

    while (true) {
      const guard = checkGuard();
      if (guard) return { dismissed: false, reason: guard, attempts };

      const inspected = await io.inspect();
      const postGuard = checkGuard();
      if (postGuard) return { dismissed: false, reason: postGuard, attempts };

      if (!inspected.viewportReady) {
        return { dismissed: false, reason: 'viewport-not-ready', attempts };
      }

      if (inspected.found) {
        state = inspected;
        break;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return { dismissed: false, reason: 'not-found', attempts };
      }
      await sleepFn(Math.min(pollIntervalMs, remaining), signal);
    }

    const alreadyAttached = io.isDebuggerAttached();
    let releaseLease: (() => void) | null = null;
    let didClick = false;
    let cur = state;

    const ensureLeaseBeforeClick = async () => {
      if (!releaseLease && io.acquireDebuggerLease) {
        releaseLease = await io.acquireDebuggerLease();
      }
    };

    try {
      for (let i = 0; i < maxAttempts; i++) {
        attempts++;
        const guard0 = checkGuard();
        if (guard0) return { dismissed: false, reason: guard0, attempts };

        if (!cur.checkboxChecked) {
          if (!cur.checkboxPoint) {
            await sleepFn(250, signal);
            const guardWait = checkGuard();
            if (guardWait) return { dismissed: false, reason: guardWait, attempts };
            cur = await io.inspect();
            const guardRe = checkGuard();
            if (guardRe) return { dismissed: false, reason: guardRe, attempts };
            if (!cur.viewportReady) {
              return { dismissed: false, reason: 'viewport-not-ready', attempts };
            }
            if (!cur.found) {
              logDismissed();
              return { dismissed: true, reason: 'dismissed', attempts };
            }
            if (!cur.checkboxChecked && !cur.checkboxPoint) {
              continue;
            }
          } else {
            await ensureLeaseBeforeClick();
            didClick = true;
            await io.click(cur.checkboxPoint.x, cur.checkboxPoint.y);

            const checkDeadline = Date.now() + 1_600;
            while (true) {
              await sleepFn(180, signal);
              const guardPoll = checkGuard();
              if (guardPoll) return { dismissed: false, reason: guardPoll, attempts };
              cur = await io.inspect();
              const guardPollAfter = checkGuard();
              if (guardPollAfter) return { dismissed: false, reason: guardPollAfter, attempts };
              if (!cur.viewportReady) {
                return { dismissed: false, reason: 'viewport-not-ready', attempts };
              }
              if (!cur.found) {
                logDismissed();
                return { dismissed: true, reason: 'dismissed', attempts };
              }
              if ((cur.checkboxChecked && !cur.confirmDisabled && cur.confirmPoint !== null) || Date.now() >= checkDeadline) {
                break;
              }
            }
          }
        }

        const guardBeforeConfirm = checkGuard();
        if (guardBeforeConfirm) return { dismissed: false, reason: guardBeforeConfirm, attempts };

        if (cur.confirmPoint && !cur.confirmDisabled) {
          await ensureLeaseBeforeClick();
          didClick = true;
          await io.click(cur.confirmPoint.x, cur.confirmPoint.y);

          const closeDeadline = Date.now() + 1_500;
          while (true) {
            await sleepFn(200, signal);
            const guardClose = checkGuard();
            if (guardClose) return { dismissed: false, reason: guardClose, attempts };
            const after = await io.inspect();
            const guardCloseAfter = checkGuard();
            if (guardCloseAfter) return { dismissed: false, reason: guardCloseAfter, attempts };
            if (!after.viewportReady) {
              return { dismissed: false, reason: 'viewport-not-ready', attempts };
            }
            if (!after.found) {
              logDismissed();
              return { dismissed: true, reason: 'dismissed', attempts };
            }
            cur = after;
            if (Date.now() >= closeDeadline) {
              break;
            }
          }
        } else if (i + 1 < maxAttempts) {
          await sleepFn(300, signal);
          const guardRetry = checkGuard();
          if (guardRetry) return { dismissed: false, reason: guardRetry, attempts };
          cur = await io.inspect();
          const guardRetryAfter = checkGuard();
          if (guardRetryAfter) return { dismissed: false, reason: guardRetryAfter, attempts };
          if (!cur.viewportReady) {
            return { dismissed: false, reason: 'viewport-not-ready', attempts };
          }
          if (!cur.found) {
            logDismissed();
            return { dismissed: true, reason: 'dismissed', attempts };
          }
        }
      }
    } finally {
      if (didClick && !alreadyAttached) {
        io.detachDebugger();
      }
      if (releaseLease) {
        releaseLease();
      }
    }

    onLog?.('warn', 'auto-dismiss', `${logPrefix}Hộp thoại "Điều khoản - Điều kiện" vẫn còn sau khi thử đóng.`);
    return {
      dismissed: false,
      reason: 'failed',
      attempts,
      error: 'Hộp thoại Điều khoản - Điều kiện vẫn còn sau khi thử đóng'
    };
  } catch (err) {
    if (io.isDestroyed() || signal?.aborted) {
      return { dismissed: false, reason: 'aborted', attempts };
    }
    const msg = err instanceof Error ? err.message : String(err);
    onLog?.('warn', 'auto-dismiss', `${logPrefix}Không thể tự đóng hộp thoại "Điều khoản - Điều kiện": ${msg}`);
    return {
      dismissed: false,
      reason: 'failed',
      attempts,
      error: msg
    };
  }
}

interface WatchEntry {
  url: string;
  active: AbortController | null;
  completedReason: DismissTermsModalReason | null;
}

export interface TermsModalWatcherOptions {
  onLog?: TermsModalLogFn;
  runner?: TermsModalRunner;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

export class TermsModalWatcher {
  private readonly entries = new Map<string, WatchEntry>();
  private readonly onLog?: TermsModalLogFn;
  private readonly runner: TermsModalRunner;
  private readonly timeoutMs?: number;
  private readonly pollIntervalMs?: number;

  constructor(opts: TermsModalWatcherOptions = {}) {
    this.onLog = opts.onLog;
    this.runner = opts.runner ?? dismissTermsModalOnWebContents;
    this.timeoutMs = opts.timeoutMs;
    this.pollIntervalMs = opts.pollIntervalMs;
  }

  watchTab(tabId: string, wc: WebContents, profileName: string, trigger: TermsModalWatchTrigger): void {
    if (wc.isDestroyed()) {
      this.cancelTab(tabId);
      return;
    }

    const url = wc.getURL();
    if (!isShopTermsWatchEligibleUrl(url)) {
      this.cancelTab(tabId);
      return;
    }

    const existing = this.entries.get(tabId);
    if (existing && existing.url === url) {
      if (existing.active) return;
      if (trigger === 'activate' && existing.completedReason !== null && existing.completedReason !== 'viewport-not-ready') {
        return;
      }
      if (trigger === 'load' && existing.completedReason === 'dismissed') {
        return;
      }
    }

    existing?.active?.abort();

    const abort = new AbortController();
    const entry: WatchEntry = {
      url,
      active: abort,
      completedReason: null
    };
    this.entries.set(tabId, entry);

    void this.runner(wc, {
      signal: abort.signal,
      onLog: this.onLog,
      logPrefix: `[${profileName}] `,
      ...(this.timeoutMs !== undefined ? { timeoutMs: this.timeoutMs } : {}),
      ...(this.pollIntervalMs !== undefined ? { pollIntervalMs: this.pollIntervalMs } : {})
    })
      .then((res) => {
        const cur = this.entries.get(tabId);
        if (cur && cur.active === abort) {
          cur.active = null;
          cur.completedReason = res.reason;
        }
      })
      .catch(() => {
        const cur = this.entries.get(tabId);
        if (cur && cur.active === abort) {
          cur.active = null;
          cur.completedReason = 'failed';
        }
      });
  }

  cancelTab(tabId: string): void {
    const entry = this.entries.get(tabId);
    if (!entry) return;
    entry.active?.abort();
    this.entries.delete(tabId);
  }

  cancelAll(): void {
    for (const entry of this.entries.values()) {
      entry.active?.abort();
    }
    this.entries.clear();
  }
}
