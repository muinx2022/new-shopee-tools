import type { WebContents } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  dismissTermsModalOnWebContents,
  isShopTermsWatchEligibleUrl,
  pageInspectTermsModal,
  TermsModalWatcher,
  type TermsModalInspection,
  type TermsModalIo
} from '../src/main/flows/terms-modal-dismisser';

interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface StyleLike {
  display?: string;
  visibility?: string;
  opacity?: string;
  pointerEvents?: string;
}

class FakeElement {
  tagName: string;
  className: string;
  attrs: Record<string, string>;
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  rect: RectLike;
  style: StyleLike;
  checked: boolean;
  disabled: boolean;
  type: string;
  private ownText: string;

  constructor(opts: {
    tagName: string;
    className?: string;
    attrs?: Record<string, string>;
    text?: string;
    rect?: RectLike;
    style?: StyleLike;
    checked?: boolean;
    disabled?: boolean;
    type?: string;
    children?: FakeElement[];
  }) {
    this.tagName = opts.tagName.toUpperCase();
    this.className = opts.className ?? '';
    this.attrs = { ...(opts.attrs ?? {}) };
    if (opts.type) {
      this.attrs.type = opts.type;
    }
    this.ownText = opts.text ?? '';
    this.rect = opts.rect ?? { left: 0, top: 0, width: 100, height: 30 };
    this.style = opts.style ?? {};
    this.checked = opts.checked ?? false;
    this.disabled = opts.disabled ?? false;
    this.type = opts.type ?? this.attrs.type ?? '';
    for (const child of opts.children ?? []) {
      this.appendChild(child);
    }
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  get textContent(): string {
    return this.ownText + this.children.map((c) => c.textContent).join(' ');
  }

  getAttribute(name: string): string | null {
    return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name] : null;
  }

  getBoundingClientRect(): RectLike {
    return this.rect;
  }

  scrollIntoView(): void {
    // no-op
  }

  contains(other: FakeElement | null): boolean {
    if (!other) return false;
    if (other === this) return true;
    return this.children.some((c) => c.contains(other));
  }

  matches(selectorList: string): boolean {
    return selectorList
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .some((sel) => this.matchesSingle(sel));
  }

  private matchesSingle(selector: string): boolean {
    if (selector === '*') return true;
    let remaining = selector;

    const attrMatches = [...remaining.matchAll(/\[([^\]=*~^$|]+)([*]?=)"([^"]*)"\]/g)];
    for (const m of attrMatches) {
      const [, attr, op, val] = m;
      const actual = attr === 'class' ? this.className : (this.getAttribute(attr) ?? '');
      if (op === '=') {
        if (actual.toLowerCase() !== val.toLowerCase()) return false;
      } else if (op === '*=') {
        if (!actual.toLowerCase().includes(val.toLowerCase())) return false;
      }
      remaining = remaining.replace(m[0], '');
    }

    const tag = remaining.trim().toUpperCase();
    if (tag && this.tagName !== tag) return false;
    return true;
  }

  closest(selectorList: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selectorList)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selectorList: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matches(selectorList)) {
          out.push(child);
        }
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selectorList: string): FakeElement | null {
    return this.querySelectorAll(selectorList)[0] ?? null;
  }
}

const origWindow = (globalThis as { window?: unknown }).window;
const origDocument = (globalThis as { document?: unknown }).document;

function installFakeDom(rootChildren: FakeElement[], width = 1280, height = 800): void {
  const body = new FakeElement({
    tagName: 'body',
    rect: { left: 0, top: 0, width, height },
    children: rootChildren
  });
  const docEl = new FakeElement({
    tagName: 'html',
    rect: { left: 0, top: 0, width, height },
    children: [body]
  });

  (globalThis as { window?: unknown }).window = {
    innerWidth: width,
    innerHeight: height,
    getComputedStyle: (el: FakeElement) => ({
      display: el.style.display ?? 'block',
      visibility: el.style.visibility ?? 'visible',
      opacity: el.style.opacity ?? '1',
      pointerEvents: el.style.pointerEvents ?? 'auto'
    })
  };
  (globalThis as { document?: unknown }).document = {
    body,
    documentElement: docEl,
    querySelectorAll: (sel: string) => docEl.querySelectorAll(sel),
    querySelector: (sel: string) => docEl.querySelector(sel)
  };
}

function runSerializedPageInspect(): TermsModalInspection {
  // Kiểm chứng hàm 100% tự chứa giống execPageFn(wc, pageInspectTermsModal)
  return new Function(`return (${pageInspectTermsModal.toString()})();`)() as TermsModalInspection;
}

afterEach(() => {
  if (origWindow === undefined) {
    delete (globalThis as { window?: unknown }).window;
  } else {
    (globalThis as { window?: unknown }).window = origWindow;
  }
  if (origDocument === undefined) {
    delete (globalThis as { document?: unknown }).document;
  } else {
    (globalThis as { document?: unknown }).document = origDocument;
  }
});

function makeInspection(overrides: Partial<TermsModalInspection> = {}): TermsModalInspection {
  return {
    found: false,
    viewportReady: true,
    checkboxChecked: false,
    checkboxPoint: null,
    confirmDisabled: true,
    confirmPoint: null,
    ...overrides
  };
}

function makeFakeWc(url: string, destroyed = false): WebContents {
  return {
    isDestroyed: () => destroyed,
    getURL: () => url
  } as unknown as WebContents;
}

describe('isShopTermsWatchEligibleUrl', () => {
  it('accepts banhang shop pages (including cnsc_shop_id query)', () => {
    expect(isShopTermsWatchEligibleUrl('https://banhang.shopee.vn/')).toBe(true);
    expect(isShopTermsWatchEligibleUrl('https://banhang.shopee.vn/portal/sale/order')).toBe(true);
    expect(isShopTermsWatchEligibleUrl('https://banhang.shopee.vn/portal/product/list/all')).toBe(true);
    expect(isShopTermsWatchEligibleUrl('https://banhang.shopee.vn/portal/shop?cnsc_shop_id=999')).toBe(true);
  });

  it('rejects picker, verify, login, subaccount, external, and blank URLs', () => {
    expect(isShopTermsWatchEligibleUrl('https://banhang.shopee.vn/portal/shop')).toBe(false);
    expect(isShopTermsWatchEligibleUrl('https://banhang.shopee.vn/verify/captcha')).toBe(false);
    expect(isShopTermsWatchEligibleUrl('https://banhang.shopee.vn/account/signin')).toBe(false);
    expect(isShopTermsWatchEligibleUrl('https://subaccount.shopee.com/account')).toBe(false);
    expect(isShopTermsWatchEligibleUrl('https://example.com')).toBe(false);
    expect(isShopTermsWatchEligibleUrl('about:blank')).toBe(false);
  });
});

describe('dismissTermsModalOnWebContents', () => {
  it('waits for delayed modal mount, clicks checkbox then confirm, and detaches debugger when not previously attached', async () => {
    const states: TermsModalInspection[] = [
      makeInspection({ found: false }),
      makeInspection({ found: false }),
      makeInspection({
        found: true,
        checkboxChecked: false,
        checkboxPoint: { x: 120, y: 310 },
        confirmDisabled: true,
        confirmPoint: { x: 520, y: 420 }
      }),
      makeInspection({
        found: true,
        checkboxChecked: true,
        checkboxPoint: { x: 120, y: 310 },
        confirmDisabled: false,
        confirmPoint: { x: 520, y: 420 }
      }),
      makeInspection({ found: false })
    ];
    let idx = 0;
    const clicks: Array<{ x: number; y: number }> = [];
    const logs: Array<{ level: string; source: string; message: string }> = [];
    const detachDebugger = vi.fn();

    const io: TermsModalIo = {
      isDestroyed: () => false,
      getUrl: () => 'https://banhang.shopee.vn/portal/product/list/all',
      inspect: async () => states[Math.min(idx++, states.length - 1)],
      isDebuggerAttached: () => false,
      click: async (x, y) => {
        clicks.push({ x, y });
      },
      detachDebugger,
      sleep: async () => undefined
    };

    const res = await dismissTermsModalOnWebContents(null, {
      io,
      logPrefix: '[Shop A] ',
      onLog: (level, source, message) => logs.push({ level, source, message })
    });

    expect(res).toEqual({ dismissed: true, reason: 'dismissed', attempts: 1 });
    expect(clicks).toEqual([
      { x: 120, y: 310 },
      { x: 520, y: 420 }
    ]);
    expect(detachDebugger).toHaveBeenCalledTimes(1);
    expect(logs.some((l) => l.level === 'success' && l.source === 'auto-dismiss' && l.message.includes('[Shop A]'))).toBe(true);
  });

  it('skips checkbox click when checkbox is already checked', async () => {
    const states: TermsModalInspection[] = [
      makeInspection({
        found: true,
        checkboxChecked: true,
        checkboxPoint: { x: 120, y: 310 },
        confirmDisabled: false,
        confirmPoint: { x: 520, y: 420 }
      }),
      makeInspection({ found: false })
    ];
    let idx = 0;
    const clicks: Array<{ x: number; y: number }> = [];
    const detachDebugger = vi.fn();

    const res = await dismissTermsModalOnWebContents(null, {
      io: {
        isDestroyed: () => false,
        getUrl: () => 'https://banhang.shopee.vn/portal/sale/order',
        inspect: async () => states[Math.min(idx++, states.length - 1)],
        isDebuggerAttached: () => false,
        click: async (x, y) => {
          clicks.push({ x, y });
        },
        detachDebugger,
        sleep: async () => undefined
      }
    });

    expect(res).toEqual({ dismissed: true, reason: 'dismissed', attempts: 1 });
    expect(clicks).toEqual([{ x: 520, y: 420 }]);
    expect(detachDebugger).toHaveBeenCalledTimes(1);
  });

  it('preserves debugger when it was already attached before clicking', async () => {
    const states: TermsModalInspection[] = [
      makeInspection({
        found: true,
        checkboxChecked: true,
        confirmDisabled: false,
        confirmPoint: { x: 500, y: 400 }
      }),
      makeInspection({ found: false })
    ];
    let idx = 0;
    const detachDebugger = vi.fn();

    const res = await dismissTermsModalOnWebContents(null, {
      io: {
        isDestroyed: () => false,
        getUrl: () => 'https://banhang.shopee.vn/',
        inspect: async () => states[Math.min(idx++, states.length - 1)],
        isDebuggerAttached: () => true,
        click: async () => undefined,
        detachDebugger,
        sleep: async () => undefined
      }
    });

    expect(res.dismissed).toBe(true);
    expect(detachDebugger).not.toHaveBeenCalled();
  });

  it.each([
    'https://banhang.shopee.vn/verify/captcha',
    'https://banhang.shopee.vn/account/signin',
    'https://banhang.shopee.vn/portal/shop'
  ])('aborts immediately without clicking if URL changes to %s', async (redirectUrl) => {
    let url = 'https://banhang.shopee.vn/portal/product/list/all';
    const click = vi.fn(async () => undefined);
    const detachDebugger = vi.fn();

    const res = await dismissTermsModalOnWebContents(null, {
      io: {
        isDestroyed: () => false,
        getUrl: () => url,
        inspect: async () => {
          url = redirectUrl;
          return makeInspection({
            found: true,
            checkboxChecked: false,
            checkboxPoint: { x: 100, y: 200 },
            confirmDisabled: false,
            confirmPoint: { x: 300, y: 400 }
          });
        },
        isDebuggerAttached: () => false,
        click,
        detachDebugger,
        sleep: async () => undefined
      }
    });

    expect(res).toEqual({ dismissed: false, reason: 'not-eligible', attempts: 0 });
    expect(click).not.toHaveBeenCalled();
    expect(detachDebugger).not.toHaveBeenCalled();
  });

  it('returns viewport-not-ready immediately without clicking', async () => {
    const click = vi.fn(async () => undefined);
    const res = await dismissTermsModalOnWebContents(null, {
      io: {
        isDestroyed: () => false,
        getUrl: () => 'https://banhang.shopee.vn/portal/sale/order',
        inspect: async () => makeInspection({ viewportReady: false }),
        isDebuggerAttached: () => false,
        click,
        detachDebugger: vi.fn(),
        sleep: async () => undefined
      }
    });

    expect(res).toEqual({ dismissed: false, reason: 'viewport-not-ready', attempts: 0 });
    expect(click).not.toHaveBeenCalled();
  });

  it('returns not-found after timeout with zero clicks when modal never appears', async () => {
    const click = vi.fn(async () => undefined);
    const res = await dismissTermsModalOnWebContents(null, {
      timeoutMs: 40,
      pollIntervalMs: 15,
      io: {
        isDestroyed: () => false,
        getUrl: () => 'https://banhang.shopee.vn/portal/sale/order',
        inspect: async () => makeInspection({ found: false }),
        isDebuggerAttached: () => false,
        click,
        detachDebugger: vi.fn()
      }
    });

    expect(res).toEqual({ dismissed: false, reason: 'not-found', attempts: 0 });
    expect(click).not.toHaveBeenCalled();
  });

  it('stops after maxAttempts if modal refuses to close and logs warning', async () => {
    const logs: Array<{ level: string; source: string; message: string }> = [];
    const click = vi.fn(async () => undefined);
    const detachDebugger = vi.fn();
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);

    try {
      const res = await dismissTermsModalOnWebContents(null, {
        maxAttempts: 2,
        onLog: (level, source, message) => logs.push({ level, source, message }),
        io: {
          isDestroyed: () => false,
          getUrl: () => 'https://banhang.shopee.vn/portal/sale/order',
          inspect: async () =>
            makeInspection({
              found: true,
              checkboxChecked: true,
              confirmDisabled: false,
              confirmPoint: { x: 500, y: 400 }
            }),
          isDebuggerAttached: () => false,
          click,
          detachDebugger,
          sleep: async (ms) => {
            now += ms;
          }
        }
      });

      expect(res.dismissed).toBe(false);
      expect(res.reason).toBe('failed');
      expect(res.attempts).toBe(2);
      expect(click).toHaveBeenCalledTimes(2);
      expect(detachDebugger).toHaveBeenCalledTimes(1);
      expect(logs.some((l) => l.level === 'warn' && l.source === 'auto-dismiss')).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('handles CDP click error gracefully and returns failed', async () => {
    const logs: Array<{ level: string; source: string; message: string }> = [];
    const detachDebugger = vi.fn();

    const res = await dismissTermsModalOnWebContents(null, {
      onLog: (level, source, message) => logs.push({ level, source, message }),
      io: {
        isDestroyed: () => false,
        getUrl: () => 'https://banhang.shopee.vn/portal/sale/order',
        inspect: async () =>
          makeInspection({
            found: true,
            checkboxChecked: true,
            confirmDisabled: false,
            confirmPoint: { x: 500, y: 400 }
          }),
        isDebuggerAttached: () => false,
        click: async () => {
          throw new Error('CDP detached');
        },
        detachDebugger,
        sleep: async () => undefined
      }
    });

    expect(res.dismissed).toBe(false);
    expect(res.reason).toBe('failed');
    expect(res.error).toContain('CDP detached');
    expect(detachDebugger).toHaveBeenCalledTimes(1);
    expect(logs.some((l) => l.level === 'warn' && l.message.includes('CDP detached'))).toBe(true);
  });
});

describe('TermsModalWatcher', () => {
  it('deduplicates back-to-back load triggers on the same URL', async () => {
    let resolveRun!: (v: { dismissed: boolean; reason: 'not-found'; attempts: number }) => void;
    const runner = vi.fn(
      () =>
        new Promise<{ dismissed: boolean; reason: 'not-found'; attempts: number }>((resolve) => {
          resolveRun = resolve;
        })
    );
    const watcher = new TermsModalWatcher({ runner });
    const wc = makeFakeWc('https://banhang.shopee.vn/portal/sale/order');

    watcher.watchTab('tab-1', wc, 'Profile 1', 'load');
    watcher.watchTab('tab-1', wc, 'Profile 1', 'load');
    watcher.watchTab('tab-1', wc, 'Profile 1', 'activate');

    expect(runner).toHaveBeenCalledTimes(1);
    resolveRun({ dismissed: false, reason: 'not-found', attempts: 0 });
    await Promise.resolve();
  });

  it('re-triggers on activate only after viewport-not-ready, not after not-found or dismissed', async () => {
    let nextReason: 'viewport-not-ready' | 'not-found' | 'dismissed' = 'viewport-not-ready';
    const runner = vi.fn(async () => ({
      dismissed: nextReason === 'dismissed',
      reason: nextReason,
      attempts: 0
    }));
    const watcher = new TermsModalWatcher({ runner });
    const wc = makeFakeWc('https://banhang.shopee.vn/portal/product/list/all');

    watcher.watchTab('tab-1', wc, 'Profile 1', 'load');
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(1));
    await Promise.resolve();

    nextReason = 'not-found';
    watcher.watchTab('tab-1', wc, 'Profile 1', 'activate');
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(2));
    await Promise.resolve();

    // Sau not-found -> activate không chạy lại
    watcher.watchTab('tab-1', wc, 'Profile 1', 'activate');
    await Promise.resolve();
    expect(runner).toHaveBeenCalledTimes(2);

    // Load mới vẫn chạy lại sau not-found, nhưng nếu dismissed thì load/activate không chạy lại
    nextReason = 'dismissed';
    watcher.watchTab('tab-1', wc, 'Profile 1', 'load');
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(3));
    await Promise.resolve();

    watcher.watchTab('tab-1', wc, 'Profile 1', 'activate');
    watcher.watchTab('tab-1', wc, 'Profile 1', 'load');
    await Promise.resolve();
    expect(runner).toHaveBeenCalledTimes(3);
  });

  it('cancelTab aborts in-flight run and resets state so next load runs fresh', async () => {
    const signals: AbortSignal[] = [];
    const runner = vi.fn(
      (_wc: WebContents | null, opts?: { signal?: AbortSignal }) =>
        new Promise<{ dismissed: boolean; reason: 'aborted' | 'not-found'; attempts: number }>((resolve) => {
          if (opts?.signal) signals.push(opts.signal);
          opts?.signal?.addEventListener('abort', () => {
            resolve({ dismissed: false, reason: 'aborted', attempts: 0 });
          });
        })
    );
    const watcher = new TermsModalWatcher({ runner });
    const wc = makeFakeWc('https://banhang.shopee.vn/portal/sale/order');

    watcher.watchTab('tab-1', wc, 'Profile 1', 'load');
    expect(signals[0]?.aborted).toBe(false);

    watcher.cancelTab('tab-1');
    expect(signals[0]?.aborted).toBe(true);

    watcher.watchTab('tab-1', wc, 'Profile 1', 'load');
    expect(runner).toHaveBeenCalledTimes(2);
    expect(signals[1]?.aborted).toBe(false);
    watcher.cancelAll();
  });

  it('cancelAll aborts all active watchers', () => {
    const signals: AbortSignal[] = [];
    const runner = vi.fn(
      (_wc: WebContents | null, opts?: { signal?: AbortSignal }) =>
        new Promise<{ dismissed: boolean; reason: 'aborted'; attempts: number }>(() => {
          if (opts?.signal) signals.push(opts.signal);
        })
    );
    const watcher = new TermsModalWatcher({ runner });

    watcher.watchTab('tab-1', makeFakeWc('https://banhang.shopee.vn/portal/sale/order'), 'P1', 'load');
    watcher.watchTab('tab-2', makeFakeWc('https://banhang.shopee.vn/portal/product/list/all'), 'P2', 'load');
    expect(signals).toHaveLength(2);

    watcher.cancelAll();
    expect(signals.every((s) => s.aborted)).toBe(true);
  });
});

describe('pageInspectTermsModal', () => {
  it('detects Vietnamese Điều khoản - Điều kiện modal unchecked/disabled then checked/enabled', () => {
    const input = new FakeElement({
      tagName: 'input',
      type: 'checkbox',
      checked: false,
      rect: { left: 320, top: 430, width: 16, height: 16 }
    });
    const indicator = new FakeElement({
      tagName: 'span',
      className: 'eds-checkbox__indicator',
      rect: { left: 320, top: 430, width: 18, height: 18 }
    });
    const checkboxLabel = new FakeElement({
      tagName: 'label',
      className: 'eds-checkbox',
      rect: { left: 320, top: 425, width: 420, height: 28 },
      children: [
        input,
        indicator,
        new FakeElement({
          tagName: 'span',
          text: 'Tôi xác nhận đã đọc, hiểu và đồng ý với Điều khoản và Điều kiện sử dụng',
          rect: { left: 344, top: 425, width: 390, height: 24 }
        })
      ]
    });
    const confirmBtn = new FakeElement({
      tagName: 'button',
      className: 'eds-button eds-button--primary eds-button--disabled',
      disabled: true,
      rect: { left: 740, top: 500, width: 96, height: 34 },
      children: [
        new FakeElement({
          tagName: 'span',
          text: 'Đồng ý',
          rect: { left: 760, top: 508, width: 56, height: 18 }
        })
      ]
    });
    const modal = new FakeElement({
      tagName: 'div',
      className: 'eds-modal__box',
      attrs: { role: 'dialog', 'aria-modal': 'true' },
      rect: { left: 280, top: 180, width: 600, height: 380 },
      children: [
        new FakeElement({
          tagName: 'div',
          className: 'eds-modal__header',
          text: 'Điều khoản - Điều kiện',
          rect: { left: 300, top: 200, width: 560, height: 36 }
        }),
        checkboxLabel,
        confirmBtn
      ]
    });

    installFakeDom([modal]);

    const first = runSerializedPageInspect();
    expect(first).toEqual({
      found: true,
      viewportReady: true,
      checkboxChecked: false,
      checkboxPoint: { x: 329, y: 439 },
      confirmDisabled: true,
      confirmPoint: { x: 788, y: 517 }
    });

    input.checked = true;
    indicator.className = 'eds-checkbox__indicator eds-checkbox__indicator--checked';
    confirmBtn.disabled = false;
    confirmBtn.className = 'eds-button eds-button--primary';

    const second = runSerializedPageInspect();
    expect(second.found).toBe(true);
    expect(second.checkboxChecked).toBe(true);
    expect(second.confirmDisabled).toBe(false);
    expect(second.confirmPoint).toEqual({ x: 788, y: 517 });
  });

  it('rejects unrelated modal with a Đồng ý button', () => {
    const unrelated = new FakeElement({
      tagName: 'div',
      className: 'eds-modal__box',
      attrs: { role: 'dialog' },
      rect: { left: 300, top: 200, width: 480, height: 220 },
      children: [
        new FakeElement({
          tagName: 'div',
          text: 'Xác nhận xoá sản phẩm này?',
          rect: { left: 320, top: 220, width: 440, height: 40 }
        }),
        new FakeElement({
          tagName: 'button',
          text: 'Đồng ý',
          rect: { left: 620, top: 360, width: 90, height: 34 }
        })
      ]
    });

    installFakeDom([unrelated]);
    expect(runSerializedPageInspect()).toEqual({
      found: false,
      viewportReady: true,
      checkboxChecked: false,
      checkboxPoint: null,
      confirmDisabled: true,
      confirmPoint: null
    });
  });

  it('matches fallback modal container when CSS classes are hashed/obfuscated', () => {
    const hiddenInput = new FakeElement({
      tagName: 'input',
      type: 'checkbox',
      checked: false,
      style: { opacity: '0' },
      rect: { left: 310, top: 430, width: 14, height: 14 }
    });
    const textSpan = new FakeElement({
      tagName: 'span',
      className: '_x9a21',
      text: 'Tôi xác nhận đã đọc, hiểu và đồng ý tất cả điều khoản.',
      rect: { left: 330, top: 425, width: 380, height: 22 }
    });
    const hashedModal = new FakeElement({
      tagName: 'div',
      className: '_a1b2c3 _z9y8x7',
      rect: { left: 260, top: 150, width: 640, height: 420 },
      children: [
        new FakeElement({
          tagName: 'h2',
          className: '_hdr42',
          text: 'Điều khoản & Điều kiện',
          rect: { left: 290, top: 170, width: 500, height: 32 }
        }),
        new FakeElement({
          tagName: 'div',
          className: '_wrap9',
          rect: { left: 300, top: 420, width: 440, height: 32 },
          children: [hiddenInput, textSpan]
        }),
        new FakeElement({
          tagName: 'button',
          className: '_okBtn8',
          text: 'Đồng ý',
          rect: { left: 760, top: 510, width: 92, height: 36 }
        })
      ]
    });

    installFakeDom([hashedModal]);
    const res = runSerializedPageInspect();
    expect(res.found).toBe(true);
    expect(res.viewportReady).toBe(true);
    expect(res.checkboxChecked).toBe(false);
    // Input bị opacity:0 nên fallback bấm phía trái wrapper (x + 12, y + 12)
    expect(res.checkboxPoint).toEqual({ x: 312, y: 432 });
    expect(res.confirmDisabled).toBe(false);
    expect(res.confirmPoint).toEqual({ x: 806, y: 528 });
  });
});
