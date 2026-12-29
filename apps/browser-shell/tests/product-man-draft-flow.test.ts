import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type { SellerShopProductItem } from '@new-shopee-tools/shared-contracts';
import {
  DRAFT_LIST_URL,
  DRAFT_UI_PATCH_SCRIPT,
  isDraftListUrl,
  runDraftUiWithReloadLoop,
  runProductManDraftActionBatch,
  runProductManDraftActionForShop,
  type DraftUiLoopIo
} from '../src/main/flows/product-man-draft-flow';
import { loadVendorSyncCoreSource } from '../src/main/flows/seller-sync-runner';
import { analyzeSnapshotProducts } from '../src/renderer/src/product-man-utils';

function makeProduct(overrides: Partial<SellerShopProductItem>): SellerShopProductItem {
  return {
    itemId: 1,
    name: 'SP mẫu',
    parentSku: 'SKU-1',
    status: 'live',
    priceMin: 10000,
    priceMax: 10000,
    stock: 10,
    coverImage: null,
    ...overrides
  };
}

function makeMockIo(overrides: Partial<DraftUiLoopIo> = {}): DraftUiLoopIo {
  return {
    isDestroyed: () => false,
    getUrl: () => DRAFT_LIST_URL,
    navigate: vi.fn(async () => undefined),
    waitForFinishLoad: vi.fn(async () => undefined),
    readPublishQuota: vi.fn(async () => ({
      ok: true,
      limit: 1000,
      used: 500,
      left: 500,
      text: 'Giới hạn shop: 1000 SP, đang dùng 500, còn trống 500 → lượt này hiển thị tối đa 500 SP.'
    })),
    hasPersistedRun: vi.fn(async () => false),
    runPageSegment: vi.fn(async () => ({
      finished: true as const,
      end: { ok: true, reason: 'đã hết bản nháp', stopped: false },
      run: { round: 2, clicks: 2, removed: 20 },
      summaryText: '✓ Xong: đã hết bản nháp.'
    })),
    sleep: vi.fn(async () => undefined),
    ...overrides
  };
}

describe('analyzeSnapshotProducts', () => {
  it('counts statuses and detects duplicate live SKUs case-insensitively while ignoring blanks and non-live items', () => {
    const items: SellerShopProductItem[] = [
      makeProduct({ itemId: 1, parentSku: ' abc-1 ', status: 'live' }),
      makeProduct({ itemId: 2, parentSku: 'ABC-1', status: 'live' }),
      makeProduct({ itemId: 3, parentSku: 'UNIQUE', status: 'live' }),
      makeProduct({ itemId: 4, parentSku: '   ', status: 'live' }),
      makeProduct({ itemId: 5, parentSku: null, status: 'live' }),
      makeProduct({ itemId: 6, parentSku: 'DRAFT-DUP', status: 'draft' }),
      makeProduct({ itemId: 7, parentSku: 'draft-dup', status: 'draft' }),
      makeProduct({ itemId: 8, parentSku: 'UNIQUE', status: 'violation', violationReason: 'Sai ngành' }),
      makeProduct({ itemId: 9, parentSku: 'VP-1', status: 'violation' }),
      makeProduct({ itemId: 10, parentSku: 'REV-1', status: 'reviewing' })
    ];

    const res = analyzeSnapshotProducts(items);
    expect(res.total).toBe(10);
    expect(res.live).toBe(5);
    expect(res.draft).toBe(2);
    expect(res.violation).toBe(2);
    expect(res.reviewing).toBe(1);
    expect([...res.duplicateLiveSkus]).toEqual(['ABC-1']);
    expect([...res.duplicateLiveItemIds].sort((a, b) => a - b)).toEqual([1, 2]);
    expect(res.duplicateLiveCount).toBe(2);
  });
});

describe('isDraftListUrl', () => {
  it('matches draft list URL with or without trailing slash, query, and hash', () => {
    expect(isDraftListUrl(DRAFT_LIST_URL)).toBe(true);
    expect(isDraftListUrl(`${DRAFT_LIST_URL}/`)).toBe(true);
    expect(isDraftListUrl(`${DRAFT_LIST_URL}?page=2#top`)).toBe(true);
    expect(isDraftListUrl(`${DRAFT_LIST_URL}/?foo=bar`)).toBe(true);
  });

  it('rejects live list, shop picker, other origins, and malformed URLs', () => {
    expect(isDraftListUrl('https://banhang.shopee.vn/portal/product/list/live/all')).toBe(false);
    expect(isDraftListUrl('https://banhang.shopee.vn/portal/shop')).toBe(false);
    expect(isDraftListUrl('https://evil.example/portal/product/list/unpublished/draft')).toBe(false);
    expect(isDraftListUrl('not-a-url')).toBe(false);
  });
});

describe('runDraftUiWithReloadLoop', () => {
  it('returns early with 0 clicks when publish quota left === 0 without navigating or running page segment', async () => {
    const quota = {
      ok: true,
      limit: 1000,
      used: 1000,
      left: 0,
      text: 'Shop đã hết suất (1000/1000) — không hiển thị được thêm SP nào.'
    };
    const io = makeMockIo({
      getUrl: () => 'https://banhang.shopee.vn/portal/product/list/live/all',
      readPublishQuota: vi.fn(async () => quota)
    });

    const res = await runDraftUiWithReloadLoop({
      action: 'publish',
      shopId: 1001,
      io
    });

    expect(res.ok).toBe(true);
    expect(res.action).toBe('publish');
    expect(res.rounds).toBe(0);
    expect(res.clicks).toBe(0);
    expect(res.removed).toBe(0);
    expect(res.quota).toEqual(quota);
    expect(res.summaryText).toBe(quota.text);
    expect(io.navigate).not.toHaveBeenCalled();
    expect(io.runPageSegment).not.toHaveBeenCalled();
  });

  it('completes normal in-place publish run and returns counters, quota, and summary', async () => {
    const io = makeMockIo();
    const res = await runDraftUiWithReloadLoop({
      action: 'publish',
      shopId: 1001,
      io
    });

    expect(res.ok).toBe(true);
    expect(res.rounds).toBe(2);
    expect(res.clicks).toBe(2);
    expect(res.removed).toBe(20);
    expect(res.quota?.left).toBe(500);
    expect(res.summaryText).toContain('✓ Xong');
    expect(io.runPageSegment).toHaveBeenCalledTimes(1);
    expect(io.runPageSegment).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'publish', shopId: 1001, resuming: false })
    );
  });

  it('resumes seamlessly when a full-page reload throws mid-run and persisted run exists', async () => {
    const onLog = vi.fn();
    const runPageSegment = vi
      .fn()
      .mockRejectedValueOnce(new Error('Script failed to execute, this normally means an error was thrown.'))
      .mockResolvedValueOnce({
        finished: true as const,
        end: { ok: true, reason: 'đã hết bản nháp', stopped: false },
        run: { round: 4, clicks: 4, removed: 45 },
        summaryText: '✓ Xong: đã hết bản nháp (sau tải lại).'
      });
    const io = makeMockIo({
      hasPersistedRun: vi.fn(async () => true),
      runPageSegment
    });

    const res = await runDraftUiWithReloadLoop({
      action: 'publish',
      shopId: 1001,
      io,
      onLog
    });

    expect(res.ok).toBe(true);
    expect(res.rounds).toBe(4);
    expect(res.clicks).toBe(4);
    expect(res.removed).toBe(45);
    expect(runPageSegment).toHaveBeenCalledTimes(2);
    expect(runPageSegment).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ resuming: false })
    );
    expect(runPageSegment).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ resuming: true })
    );
    expect(onLog).toHaveBeenCalledWith(
      'info',
      'product-man',
      expect.stringContaining('tiếp tục chạy lượt')
    );
  });

  it('returns needsHuman immediately when redirected to /verify or /login after reload', async () => {
    let currentUrl = DRAFT_LIST_URL;
    const io = makeMockIo({
      getUrl: () => currentUrl,
      hasPersistedRun: vi.fn(async () => true),
      runPageSegment: vi.fn(async () => {
        currentUrl = 'https://banhang.shopee.vn/verify/captcha';
        throw new Error('navigation');
      })
    });

    const res = await runDraftUiWithReloadLoop({
      action: 'publish',
      shopId: 1001,
      io
    });

    expect(res.ok).toBe(false);
    expect(res.needsHuman).toBe(true);
    expect(res.message).toContain('/verify');
    expect(io.hasPersistedRun).not.toHaveBeenCalled();
  });

  it('stops cleanly on AbortSignal without resuming', async () => {
    const controller = new AbortController();
    const io = makeMockIo({
      hasPersistedRun: vi.fn(async () => true),
      runPageSegment: vi.fn(async () => {
        controller.abort();
        throw new Error('aborted during execution');
      })
    });

    const res = await runDraftUiWithReloadLoop({
      action: 'delete',
      shopId: 1001,
      io,
      signal: controller.signal
    });

    expect(res.ok).toBe(false);
    expect(res.needsHuman).toBeUndefined();
    expect(res.message).toBe('Đã dừng bởi người dùng');
    expect(io.runPageSegment).toHaveBeenCalledTimes(1);
    expect(io.hasPersistedRun).not.toHaveBeenCalled();
  });

  it('skips readPublishQuota for delete mode and returns delete summary', async () => {
    const io = makeMockIo({
      runPageSegment: vi.fn(async () => ({
        finished: true as const,
        end: { ok: true, reason: 'đã hết bản nháp', stopped: false },
        run: { round: 3, clicks: 3, removed: 30 },
        summaryText: '✓ Xong: đã hết bản nháp.\n3 vòng, 3 lần bấm Xóa, 30 SP đã rời bản nháp.'
      }))
    });

    const res = await runDraftUiWithReloadLoop({
      action: 'delete',
      shopId: 1001,
      io
    });

    expect(res.ok).toBe(true);
    expect(res.action).toBe('delete');
    expect(res.rounds).toBe(3);
    expect(res.clicks).toBe(3);
    expect(res.removed).toBe(30);
    expect(res.quota).toBeNull();
    expect(res.summaryText).toContain('3 lần bấm Xóa');
    expect(io.readPublishQuota).not.toHaveBeenCalled();
  });
});

// ── Fake DOM harness for DRAFT_UI_PATCH_SCRIPT (vm.runInNewContext) ──

interface FakeEl {
  tagName: string;
  className: string;
  textContent: string;
  children: FakeEl[];
  parentElement: FakeEl | null;
  hidden: boolean;
  disabled: boolean;
  checked: boolean;
  name: string;
  attrs: Record<string, string>;
  role?: string;
  rect: { width: number; height: number };
  onClick?: () => void;
  getAttribute: (k: string) => string | null;
  getClientRects: () => Array<{ width: number; height: number }>;
  getBoundingClientRect: () => { width: number; height: number };
  closest: (sel: string) => FakeEl | null;
  click: () => void;
  querySelectorAll: (sel: string) => FakeEl[];
  querySelector: (sel: string) => FakeEl | null;
}

function matchesSimplePart(el: FakeEl, part: string): boolean {
  let rest = part.trim();
  if (!rest) return false;
  if (rest === '*') return true;

  // Attribute selectors like [role='tab'] or [href^="/portal/..."]
  const attrMatches: Array<{ key: string; op?: string; val?: string }> = [];
  rest = rest.replace(/\[([^=\]^]+)(?:(\^?=)["']?([^"'\]]*)["']?)?\]/g, (_m, k, op, v) => {
    attrMatches.push({ key: k.trim(), op, val: v });
    return '';
  });

  const tagMatch = /^[a-zA-Z0-9_-]+/.exec(rest);
  if (tagMatch) {
    if (el.tagName.toUpperCase() !== tagMatch[0].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  const classTokens = el.className.split(/\s+/).filter(Boolean);
  const dotRe = /\.([a-zA-Z0-9_-]+)/g;
  let cm: RegExpExecArray | null;
  while ((cm = dotRe.exec(rest)) !== null) {
    if (!classTokens.includes(cm[1])) return false;
  }

  for (const attr of attrMatches) {
    const actual = el.getAttribute(attr.key);
    if (attr.op === undefined) {
      if (actual === null) return false;
    } else if (attr.op === '=') {
      if (actual !== attr.val) return false;
    } else if (attr.op === '^=') {
      if (!actual || !actual.startsWith(attr.val ?? '')) return false;
    }
  }
  return true;
}

function matchesSelector(el: FakeEl, selector: string): boolean {
  return selector.split(',').some((group) => {
    const parts = group.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return false;
    if (!matchesSimplePart(el, parts[parts.length - 1])) return false;
    let cur = el.parentElement;
    for (let i = parts.length - 2; i >= 0; i--) {
      let found: FakeEl | null = null;
      while (cur) {
        if (matchesSimplePart(cur, parts[i])) {
          found = cur;
          break;
        }
        cur = cur.parentElement;
      }
      if (!found) return false;
      cur = found.parentElement;
    }
    return true;
  });
}

function makeEl(
  tagName: string,
  opts: Partial<{
    className: string;
    textContent: string;
    children: FakeEl[];
    hidden: boolean;
    disabled: boolean;
    checked: boolean;
    name: string;
    attrs: Record<string, string>;
    rect: { width: number; height: number };
    onClick: () => void;
  }> = {}
): FakeEl {
  const children = opts.children ?? [];
  const el: FakeEl = {
    tagName: tagName.toUpperCase(),
    className: opts.className ?? '',
    textContent: opts.textContent ?? '',
    children,
    parentElement: null,
    hidden: opts.hidden ?? false,
    disabled: opts.disabled ?? false,
    checked: opts.checked ?? false,
    name: opts.name ?? '',
    attrs: opts.attrs ?? {},
    rect: opts.rect ?? { width: 100, height: 24 },
    onClick: opts.onClick,
    getAttribute(k: string) {
      if (k === 'name' && el.name) return el.name;
      if (k === 'disabled' && el.disabled) return '';
      return Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null;
    },
    getClientRects() {
      return el.hidden ? [] : [el.rect];
    },
    getBoundingClientRect() {
      return el.hidden ? { width: 0, height: 0 } : el.rect;
    },
    closest(sel: string) {
      let cur: FakeEl | null = el;
      while (cur) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    click() {
      el.onClick?.();
    },
    querySelectorAll(sel: string) {
      const out: FakeEl[] = [];
      const walk = (node: FakeEl) => {
        for (const ch of node.children) {
          if (matchesSelector(ch, sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(el);
      return out;
    },
    querySelector(sel: string) {
      return el.querySelectorAll(sel)[0] ?? null;
    }
  };
  for (const ch of children) ch.parentElement = el;
  return el;
}

function makeDoc(rootChildren: FakeEl[]) {
  const body = makeEl('body', { children: rootChildren });
  const syncBodyText = (node: FakeEl): string => {
    if (node.children.length === 0) return node.textContent;
    return node.children.map(syncBodyText).join(' ');
  };
  Object.defineProperty(body, 'textContent', {
    get: () => syncBodyText(body),
    configurable: true
  });
  return {
    body,
    defaultView: {
      getComputedStyle: (el: FakeEl) => ({
        display: el.hidden ? 'none' : 'block',
        visibility: el.hidden ? 'hidden' : 'visible',
        opacity: el.hidden ? '0' : '1'
      })
    },
    querySelectorAll: (sel: string) => body.querySelectorAll(sel),
    querySelector: (sel: string) => body.querySelector(sel)
  };
}

function loadCoreAndPatch() {
  const sandbox: Record<string, unknown> = {
    console,
    URL,
    Date,
    Math,
    setTimeout,
    clearTimeout,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    JSON,
    Error,
    Promise
  };
  sandbox.globalThis = sandbox;
  runInNewContext(loadVendorSyncCoreSource(), sandbox);
  runInNewContext(DRAFT_UI_PATCH_SCRIPT, sandbox);
  return {
    core: sandbox.__shopeeSellerSyncCore as {
      newDeleteRun: (now: number, shopId?: number | null) => Record<string, unknown>;
      runDeleteUi: (deps: Record<string, unknown>, run: Record<string, unknown>) => Promise<{ ok: boolean; reason: string; stopped: boolean }>;
      makeDraftListUi: (env: { document: unknown }) => Record<string, unknown>;
    },
    patch: sandbox.__nstDraftUiPatch as {
      makeDraftListUi: (env: { document: unknown }) => {
        draftCount: () => { total: number | null; rows: number };
        draftCountDetailed: () => { total: number | null; source: string; rows: number };
        rows: () => Array<{ id: number | null; deleteAction: { el: FakeEl; enabled: boolean; reason: string | null } | null }>;
        footerDelete: () => { shown: boolean; selected: number | null; button: { el: FakeEl; enabled: boolean; reason: string | null } | null };
        clickFooterDelete: () => boolean;
      };
      pickDeleteModalButton: (m: { buttons: Array<{ text: string; disabled?: boolean }> }) => { stop: boolean; btn: { text: string } | null };
      runDeleteUi: (deps: Record<string, unknown>, run: Record<string, unknown>) => Promise<{ ok: boolean; reason: string; stopped: boolean }>;
    }
  };
}

function createDraftPageHarness(opts: {
  initialIds: number[];
  pageSize?: number;
  startPage?: number;
  headerMode: 'none' | 'stale-tab-badge';
  badgeTotal?: number;
  deleteBehavior?: 'remove' | 'noop';
  footerDeleteLabel?: string;
  modalConfirmLabel?: string;
}) {
  const pageSize = opts.pageSize ?? 24;
  let allIds = [...opts.initialIds];
  let page = opts.startPage ?? 0;
  let checked = new Set<number>();
  let modalOpen = false;
  let loading = false;

  const currentSlice = () => allIds.slice(page * pageSize, (page + 1) * pageSize);

  const buildDoc = () => {
    const slice = currentSlice();
    const els: FakeEl[] = [];

    if (opts.headerMode === 'stale-tab-badge') {
      els.push(
        makeEl('div', {
          className: 'eds-tabs__nav-tab active',
          attrs: { role: 'tab', 'aria-selected': 'true' },
          textContent: `Bản nháp (${opts.badgeTotal ?? opts.initialIds.length})`
        })
      );
    }

    const headerLabel = makeEl('label', {
      className: 'eds-checkbox product-checkbox',
      children: [makeEl('input', { className: 'eds-checkbox__input', checked: slice.length > 0 && slice.every((id) => checked.has(id)) })],
      onClick: () => {
        if (slice.every((id) => checked.has(id))) {
          for (const id of slice) checked.delete(id);
        } else {
          for (const id of slice) checked.add(id);
        }
      }
    });
    els.push(makeEl('div', { className: 'draft-product-list-table-header', children: [headerLabel] }));

    if (slice.length === 0) {
      els.push(makeEl('div', { className: 'eds-table__empty', textContent: 'Không có dữ liệu' }));
    } else {
      for (const id of slice) {
        const input = makeEl('input', { className: 'eds-checkbox__input', name: String(id), checked: checked.has(id) });
        const label = makeEl('label', {
          className: 'eds-checkbox product-checkbox',
          children: [input],
          onClick: () => {
            if (checked.has(id)) checked.delete(id);
            else checked.add(id);
          }
        });
        els.push(makeEl('div', { className: 'draft-product-list-table-row', children: [label] }));
      }
    }

    const hasChecked = slice.some((id) => checked.has(id));
    if (hasChecked) {
      const delBtn = makeEl('button', {
        className: 'eds-button eds-button--normal',
        textContent: opts.footerDeleteLabel ?? 'Xóa',
        onClick: () => {
          modalOpen = true;
        }
      });
      els.push(
        makeEl('div', {
          className: 'fix-footer',
          children: [
            makeEl('div', {
              className: 'fix-selected-text',
              children: [makeEl('span', { className: 'count', textContent: String(checked.size) })]
            }),
            makeEl('div', { className: 'fix-operation', children: [delBtn] })
          ]
        })
      );
    }

    if (modalOpen) {
      const confirmBtn = makeEl('button', {
        className: 'eds-button eds-button--primary',
        textContent: opts.modalConfirmLabel ?? 'Xóa',
        onClick: () => {
          modalOpen = false;
          if (opts.deleteBehavior !== 'noop') {
            allIds = allIds.filter((id) => !checked.has(id));
          }
          checked = new Set();
        }
      });
      els.push(
        makeEl('div', {
          className: 'eds-modal',
          children: [makeEl('div', { className: 'eds-modal__box', children: [confirmBtn] })]
        })
      );
    }

    const hasPrev = page > 0;
    const hasNext = (page + 1) * pageSize < allIds.length;
    els.push(
      makeEl('div', {
        className: 'eds-pagination product-list-pagination',
        children: [
          makeEl('button', {
            className: 'eds-pager__button-prev',
            disabled: !hasPrev,
            onClick: () => {
              if (page > 0) page -= 1;
            }
          }),
          makeEl('button', {
            className: 'eds-pager__button-next',
            disabled: !hasNext,
            onClick: () => {
              page += 1;
            }
          })
        ]
      })
    );

    if (loading) {
      els.push(makeEl('div', { className: 'eds-table__loading' }));
    }

    return makeDoc(els);
  };

  const doc = {
    get body() {
      return buildDoc().body;
    },
    get defaultView() {
      return buildDoc().defaultView;
    },
    querySelectorAll: (sel: string) => buildDoc().querySelectorAll(sel),
    querySelector: (sel: string) => buildDoc().querySelector(sel)
  };

  let fakeNow = 1_000_000;
  return {
    doc,
    getNow: () => fakeNow,
    sleep: async (ms: number) => {
      fakeNow += Math.max(ms, 100);
    }
  };
}

describe('DRAFT_UI_PATCH_SCRIPT', () => {
  it('reads lowercase, nested span, and tab-badge totals while ignoring excluded nodes and handling empty page 1', () => {
    const { patch } = loadCoreAndPatch();

    // Lowercase "492 Sản phẩm" while ignoring button, footer, and product row
    const lowerDoc = makeDoc([
      makeEl('button', { textContent: '+ Thêm 1 sản phẩm mới' }),
      makeEl('div', {
        className: 'fix-footer',
        children: [makeEl('span', { textContent: 'Đã chọn 24 sản phẩm' })]
      }),
      makeEl('div', {
        className: 'draft-product-list-table-row',
        children: [makeEl('span', { textContent: '999 sản phẩm' })]
      }),
      makeEl('div', { textContent: '492 Sản phẩm' })
    ]);
    expect(patch.makeDraftListUi({ document: lowerDoc }).draftCountDetailed()).toMatchObject({
      total: 492,
      source: 'table-header'
    });

    // Nested <span>1.205</span> sản phẩm
    const nestedWrapper = makeEl('div', {
      children: [makeEl('span', { textContent: '1.205' }), makeEl('span', { textContent: ' sản phẩm' })]
    });
    Object.defineProperty(nestedWrapper, 'textContent', { get: () => '1.205 sản phẩm' });
    const nestedDoc = makeDoc([nestedWrapper]);
    expect(patch.makeDraftListUi({ document: nestedDoc }).draftCountDetailed()).toMatchObject({
      total: 1205,
      source: 'table-header'
    });

    // Tab badge fallback "Bản nháp (88)"
    const badgeDoc = makeDoc([
      makeEl('div', {
        className: 'draft-product-list-table-row',
        children: [makeEl('input', { className: 'eds-checkbox__input', name: '1' })]
      }),
      makeEl('div', {
        className: 'eds-tabs__nav-tab active',
        attrs: { role: 'tab', 'aria-selected': 'true' },
        textContent: 'Bản nháp (88)'
      })
    ]);
    expect(patch.makeDraftListUi({ document: badgeDoc }).draftCountDetailed()).toMatchObject({
      total: 88,
      source: 'tab-badge'
    });

    // Empty page 1 (pagerPrev disabled) overrides stale tab badge "Bản nháp (12)" -> 0
    const emptyPage1Doc = makeDoc([
      makeEl('div', {
        className: 'eds-tabs__nav-tab active',
        textContent: 'Bản nháp (12)'
      }),
      makeEl('div', { className: 'eds-table__empty', textContent: 'Không có dữ liệu' }),
      makeEl('div', {
        className: 'eds-pagination product-list-pagination',
        children: [makeEl('button', { className: 'eds-pager__button-prev', disabled: true })]
      })
    ]);
    expect(patch.makeDraftListUi({ document: emptyPage1Doc }).draftCountDetailed()).toMatchObject({
      total: 0,
      source: 'empty'
    });

    // Empty page 2 (pagerPrev enabled) does NOT force 0 -> reads stale tab badge 12
    const emptyPage2Doc = makeDoc([
      makeEl('div', {
        className: 'eds-tabs__nav-tab active',
        textContent: 'Bản nháp (12)'
      }),
      makeEl('div', { className: 'eds-table__empty', textContent: 'Không có dữ liệu' }),
      makeEl('div', {
        className: 'eds-pagination product-list-pagination',
        children: [makeEl('button', { className: 'eds-pager__button-prev', disabled: false })]
      })
    ]);
    expect(patch.makeDraftListUi({ document: emptyPage2Doc }).draftCountDetailed()).toMatchObject({
      total: 12,
      source: 'tab-badge'
    });
  });

  it('deletes 75 drafts across 4 pages without total (and reproduces vendor core stopping at 2 rounds)', async () => {
    const { core, patch } = loadCoreAndPatch();
    const ids75 = Array.from({ length: 75 }, (_, i) => i + 1);

    // Pin original vendor core bug: stops after 2 clicks when DOM has no total
    const vendorHarness = createDraftPageHarness({ initialIds: ids75, headerMode: 'none' });
    const vendorRun = core.newDeleteRun(vendorHarness.getNow(), 100);
    const vendorEnd = await core.runDeleteUi(
      {
        ui: core.makeDraftListUi({ document: vendorHarness.doc }),
        sleep: vendorHarness.sleep,
        now: vendorHarness.getNow,
        random: () => 0,
        aborted: () => false,
        save: () => undefined,
        log: () => undefined,
        progress: () => undefined
      },
      vendorRun
    );
    expect(vendorEnd.ok).toBe(false);
    expect(vendorRun.clicks).toBe(2);
    expect(vendorRun.removed).toBe(0);

    // Patched run completes all 4 rounds (24 + 24 + 24 + 3 = 75)
    const harnessA = createDraftPageHarness({ initialIds: ids75, headerMode: 'none' });
    const runA = core.newDeleteRun(harnessA.getNow(), 100);
    const endA = await patch.runDeleteUi(
      {
        ui: patch.makeDraftListUi({ document: harnessA.doc }),
        sleep: harnessA.sleep,
        now: harnessA.getNow,
        random: () => 0,
        aborted: () => false,
        save: () => undefined,
        log: () => undefined,
        progress: () => undefined
      },
      runA
    );
    expect(endA.ok).toBe(true);
    expect(endA.reason).toBe('đã hết bản nháp');
    expect(runA.clicks).toBe(4);
    expect(runA.removed).toBe(75);
  });

  it('deletes 75 drafts across 4 pages when tab badge stays stale at 75 until empty', async () => {
    const { core, patch } = loadCoreAndPatch();
    const ids75 = Array.from({ length: 75 }, (_, i) => i + 1);
    const harnessB = createDraftPageHarness({
      initialIds: ids75,
      headerMode: 'stale-tab-badge',
      badgeTotal: 75
    });
    const runB = core.newDeleteRun(harnessB.getNow(), 100);
    const endB = await patch.runDeleteUi(
      {
        ui: patch.makeDraftListUi({ document: harnessB.doc }),
        sleep: harnessB.sleep,
        now: harnessB.getNow,
        random: () => 0,
        aborted: () => false,
        save: () => undefined,
        log: () => undefined,
        progress: () => undefined
      },
      runB
    );
    expect(endB.ok).toBe(true);
    expect(endB.reason).toBe('đã hết bản nháp');
    expect(runB.clicks).toBe(4);
    expect(runB.removed).toBe(75);
  });

  it('stops safely after 2 rounds when Shopee refuses to remove rows', async () => {
    const { core, patch } = loadCoreAndPatch();
    const harness = createDraftPageHarness({
      initialIds: Array.from({ length: 24 }, (_, i) => i + 1),
      headerMode: 'none',
      deleteBehavior: 'noop'
    });
    const run = core.newDeleteRun(harness.getNow(), 100);
    const end = await patch.runDeleteUi(
      {
        ui: patch.makeDraftListUi({ document: harness.doc }),
        sleep: harness.sleep,
        now: harness.getNow,
        random: () => 0,
        aborted: () => false,
        save: () => undefined,
        log: () => undefined,
        progress: () => undefined
      },
      run
    );
    expect(end.ok).toBe(false);
    expect(run.clicks).toBe(2);
    expect(run.removed).toBe(0);
  });

  it('goes back from empty page 2 via prevPage and deletes remaining drafts on page 1', async () => {
    const { core, patch } = loadCoreAndPatch();
    const harness = createDraftPageHarness({
      initialIds: Array.from({ length: 30 }, (_, i) => i + 1),
      pageSize: 24,
      startPage: 1,
      headerMode: 'none'
    });
    const run = core.newDeleteRun(harness.getNow(), 100);
    const end = await patch.runDeleteUi(
      {
        ui: patch.makeDraftListUi({ document: harness.doc }),
        sleep: harness.sleep,
        now: harness.getNow,
        random: () => 0,
        aborted: () => false,
        save: () => undefined,
        log: () => undefined,
        progress: () => undefined
      },
      run
    );
    expect(end.ok).toBe(true);
    expect(end.reason).toBe('đã hết bản nháp');
    expect(run.clicks).toBe(2);
    expect(run.removed).toBe(30);
  });

  it('supports Unicode Xoá/Xóa (NFC/NFD) for row action, footer, and modal while rejecting Huỷ/Ẩn/Hiển thị', () => {
    const { patch } = loadCoreAndPatch();
    const xoaNfd = 'Xoá'.normalize('NFD');
    const xoaOldNfc = 'Xoá'.normalize('NFC');
    const xoaNewNfc = 'Xóa'.normalize('NFC');

    const rowHide = makeEl('button', { textContent: 'Ẩn' });
    const rowShow = makeEl('button', { textContent: 'Hiển thị' });
    const rowDel = makeEl('button', { textContent: xoaNfd });
    const row = makeEl('div', {
      className: 'draft-product-list-table-row',
      children: [
        makeEl('input', { className: 'eds-checkbox__input', name: '42' }),
        makeEl('div', { className: 'draft-product-list-table-action', children: [rowHide, rowShow, rowDel] })
      ]
    });
    const footerDel = makeEl('button', { className: 'eds-button--normal', textContent: xoaOldNfc });
    const footerHide = makeEl('button', { className: 'eds-button--normal', textContent: 'Ẩn' });
    const footerShow = makeEl('button', { className: 'eds-button--primary', textContent: 'Hiển thị' });
    const doc = makeDoc([
      row,
      makeEl('div', {
        className: 'fix-footer',
        children: [
          makeEl('div', { className: 'fix-operation', children: [footerHide, footerShow, footerDel] })
        ]
      })
    ]);

    const ui = patch.makeDraftListUi({ document: doc });
    expect(ui.rows()[0].deleteAction?.el).toBe(rowDel);
    expect(ui.footerDelete().button?.el).toBe(footerDel);

    expect(patch.pickDeleteModalButton({ buttons: [{ text: 'Huỷ' }, { text: xoaNfd }] })).toEqual({
      stop: false,
      btn: { text: xoaNfd }
    });
    expect(patch.pickDeleteModalButton({ buttons: [{ text: 'Ẩn' }, { text: xoaNewNfc }] })).toEqual({
      stop: false,
      btn: { text: xoaNewNfc }
    });
    expect(patch.pickDeleteModalButton({ buttons: [{ text: 'Huỷ' }, { text: 'Ẩn' }, { text: 'Hiển thị' }] })).toEqual({
      stop: true,
      btn: null
    });
  });

  it('does not exit early when .eds-table__empty flashes after batch 1 (with header or without header)', async () => {
    const { core, patch } = loadCoreAndPatch();
    const ids75 = Array.from({ length: 75 }, (_, i) => i + 1);

    const runFlashScenario = async (mode: 'header' | 'no-header', flashPolls: number) => {
      const pageSize = 24;
      let allIds = [...ids75];
      let checked = new Set<number>();
      let modalOpen = false;
      let remainingFlashPolls = 0;
      let flashedOnce = false;
      let fakeNow = 1_000_000;

      const buildDoc = () => {
        const slice = remainingFlashPolls > 0 ? [] : allIds.slice(0, pageSize);
        const els: FakeEl[] = [];
        if (mode === 'header') {
          els.push(makeEl('div', { textContent: `${allIds.length} Sản phẩm` }));
        }
        const headerLabel = makeEl('label', {
          className: 'eds-checkbox product-checkbox',
          children: [
            makeEl('input', {
              className: 'eds-checkbox__input',
              checked: slice.length > 0 && slice.every((id) => checked.has(id))
            })
          ],
          onClick: () => {
            if (slice.every((id) => checked.has(id))) {
              for (const id of slice) checked.delete(id);
            } else {
              for (const id of slice) checked.add(id);
            }
          }
        });
        els.push(makeEl('div', { className: 'draft-product-list-table-header', children: [headerLabel] }));
        if (slice.length === 0) {
          els.push(makeEl('div', { className: 'eds-table__empty', textContent: 'Không có dữ liệu' }));
        } else {
          for (const id of slice) {
            const input = makeEl('input', { className: 'eds-checkbox__input', name: String(id), checked: checked.has(id) });
            const label = makeEl('label', {
              className: 'eds-checkbox product-checkbox',
              children: [input],
              onClick: () => {
                if (checked.has(id)) checked.delete(id);
                else checked.add(id);
              }
            });
            els.push(makeEl('div', { className: 'draft-product-list-table-row', children: [label] }));
          }
        }
        if (slice.some((id) => checked.has(id))) {
          els.push(
            makeEl('div', {
              className: 'fix-footer',
              children: [
                makeEl('div', {
                  className: 'fix-operation',
                  children: [
                    makeEl('button', {
                      className: 'eds-button--normal',
                      textContent: 'Xóa',
                      onClick: () => {
                        modalOpen = true;
                      }
                    })
                  ]
                })
              ]
            })
          );
        }
        if (modalOpen) {
          els.push(
            makeEl('div', {
              className: 'eds-modal',
              children: [
                makeEl('div', {
                  className: 'eds-modal__box',
                  children: [
                    makeEl('button', {
                      className: 'eds-button--primary',
                      textContent: 'Xóa',
                      onClick: () => {
                        modalOpen = false;
                        allIds = allIds.filter((id) => !checked.has(id));
                        checked = new Set();
                        if (!flashedOnce && allIds.length > 0) {
                          flashedOnce = true;
                          remainingFlashPolls = flashPolls;
                        }
                      }
                    })
                  ]
                })
              ]
            })
          );
        }
        return makeDoc(els);
      };

      const doc = {
        get body() {
          return buildDoc().body;
        },
        get defaultView() {
          return buildDoc().defaultView;
        },
        querySelectorAll: (sel: string) => buildDoc().querySelectorAll(sel),
        querySelector: (sel: string) => buildDoc().querySelector(sel)
      };

      const run = core.newDeleteRun(fakeNow, 100);
      const end = await patch.runDeleteUi(
        {
          ui: patch.makeDraftListUi({ document: doc }),
          sleep: async (ms: number) => {
            fakeNow += Math.max(ms, 100);
            if (remainingFlashPolls > 0 && ms <= 300) {
              remainingFlashPolls -= 1;
            }
          },
          now: () => fakeNow,
          random: () => 0,
          aborted: () => false,
          save: () => undefined,
          log: () => undefined,
          progress: () => undefined
        },
        run
      );
      return { end, run, remaining: allIds.length };
    };

    const caseA = await runFlashScenario('header', 4);
    expect(caseA.end.ok).toBe(true);
    expect(caseA.run.clicks).toBe(4);
    expect(caseA.run.removed).toBe(75);
    expect(caseA.remaining).toBe(0);

    const caseB = await runFlashScenario('no-header', 3);
    expect(caseB.end.ok).toBe(true);
    expect(caseB.run.clicks).toBe(4);
    expect(caseB.run.removed).toBe(75);
    expect(caseB.remaining).toBe(0);
  });

  it('supports extended pager selectors, parent li disabled detection, and page-1 fallback click', () => {
    const { patch } = loadCoreAndPatch();
    const prevClicked = vi.fn();
    const enabledPrevBtn = makeEl('button', { onClick: prevClicked });
    const prevLiEnabled = makeEl('li', {
      className: 'eds-pager__prev',
      children: [enabledPrevBtn]
    });
    const docPrev = makeDoc([
      makeEl('div', { className: 'eds-table__empty', textContent: 'Không có dữ liệu' }),
      makeEl('ul', { className: 'eds-pager', children: [prevLiEnabled] })
    ]);
    const uiPrev = patch.makeDraftListUi({ document: docPrev }) as ReturnType<typeof patch.makeDraftListUi> & {
      prevPage: () => boolean;
    };
    expect(uiPrev.prevPage()).toBe(true);
    expect(prevClicked).toHaveBeenCalledTimes(1);

    // Parent <li> disabled blocks prev button, then falls back to active>1 -> page "1" item
    const disabledPrevClick = vi.fn();
    const pageOneClick = vi.fn();
    const prevLiDisabled = makeEl('li', {
      className: 'eds-pager__prev disabled',
      children: [makeEl('button', { onClick: disabledPrevClick })]
    });
    const page1 = makeEl('li', {
      className: 'eds-pager__page',
      textContent: '1',
      onClick: pageOneClick
    });
    const page2 = makeEl('li', {
      className: 'eds-pager__page active',
      textContent: '2'
    });
    const docFallback = makeDoc([
      makeEl('div', { className: 'eds-table__empty', textContent: 'Không có dữ liệu' }),
      makeEl('ul', { className: 'eds-pager', children: [prevLiDisabled, page1, page2] })
    ]);
    const uiFallback = patch.makeDraftListUi({ document: docFallback }) as ReturnType<typeof patch.makeDraftListUi> & {
      prevPage: () => boolean;
    };
    expect(uiFallback.prevPage()).toBe(true);
    expect(disabledPrevClick).not.toHaveBeenCalled();
    expect(pageOneClick).toHaveBeenCalledTimes(1);
  });
});

describe('Tier 2 reload verification in runDraftUiWithReloadLoop', () => {
  it('reloads after delete reports empty, continues while drafts remain, and aggregates totals', async () => {
    const runPageSegment = vi
      .fn()
      .mockResolvedValueOnce({
        finished: true as const,
        end: { ok: true, reason: 'đã hết bản nháp', stopped: false },
        run: { round: 2, clicks: 2, removed: 48 },
        summaryText: '✓ Xong: đã hết bản nháp.\n2 vòng, 2 lần bấm Xóa, 48 SP đã rời bản nháp · 10 giây.'
      })
      .mockResolvedValueOnce({
        finished: true as const,
        end: { ok: true, reason: 'đã hết bản nháp', stopped: false },
        run: { round: 2, clicks: 2, removed: 27 },
        summaryText: '✓ Xong: đã hết bản nháp.\n2 vòng, 2 lần bấm Xóa, 27 SP đã rời bản nháp · 8 giây.'
      });
    const reloadAndCheckRemainingDrafts = vi
      .fn()
      .mockResolvedValueOnce({ rows: 24, total: 27 })
      .mockResolvedValueOnce({ rows: 0, total: 0 });
    const io = makeMockIo({
      runPageSegment,
      reloadAndCheckRemainingDrafts
    });

    const res = await runDraftUiWithReloadLoop({
      action: 'delete',
      shopId: 1001,
      io
    });

    expect(res.ok).toBe(true);
    expect(res.rounds).toBe(4);
    expect(res.clicks).toBe(4);
    expect(res.removed).toBe(75);
    expect(reloadAndCheckRemainingDrafts).toHaveBeenCalledTimes(2);
    expect(runPageSegment).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ resuming: false })
    );
    expect(res.summaryText).toContain('4 vòng, 4 lần bấm Xóa, 75 SP đã rời bản nháp');
  });
});

describe('Tier 3 post-sync draftCount verification in runProductManDraftActionForShop', () => {
  function makeShopOpts(params: {
    runUiLoopImpl: NonNullable<Parameters<typeof runProductManDraftActionForShop>[0]['runUiLoopImpl']>;
    syncShopImpl: NonNullable<Parameters<typeof runProductManDraftActionForShop>[0]['syncShopImpl']>;
  }) {
    const wc = {
      isDestroyed: () => false,
      isLoading: () => false,
      getURL: () => DRAFT_LIST_URL,
      loadURL: vi.fn(async () => undefined),
      once: vi.fn(),
      removeListener: vi.fn(),
      executeJavaScript: vi.fn(async (code: string) => {
        if (code.includes('Boolean(globalThis.__shopeeSellerSyncCore)')) return true;
        if (code.includes('core.readShopInfoSettled')) {
          return { ok: true, shopId: 123, shopName: 'Shop Demo' };
        }
        return null;
      })
    };
    const tabManager = {
      getWebContents: () => wc,
      activateTab: vi.fn()
    };
    return {
      action: 'delete' as const,
      sidecar: {} as never,
      sessionManager: { readShopeeCookie: vi.fn(async () => 'cds-token') } as never,
      tabManager: tabManager as never,
      profile: { id: 1, name: 'Acc 1', partitionKey: 'persist:p1', lane: 'xem', loginType: 'subaccount' } as never,
      shopTabId: 'tab-1',
      rowKey: '123',
      pushToHub: false,
      syncAfter: true,
      onLog: vi.fn(),
      signal: new AbortController().signal,
      runUiLoopImpl: params.runUiLoopImpl,
      syncShopImpl: params.syncShopImpl
    };
  }

  it('auto-retries delete when post-sync still finds drafts and returns ok: true once draftCount reaches 0', async () => {
    const runUiLoopImpl = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        action: 'delete' as const,
        rounds: 2,
        clicks: 2,
        removed: 24,
        summaryText: '✓ Xong: đã hết bản nháp.',
        message: '✓ Xong: đã hết bản nháp.'
      })
      .mockResolvedValueOnce({
        ok: true,
        action: 'delete' as const,
        rounds: 1,
        clicks: 1,
        removed: 18,
        summaryText: '✓ Xong: đã hết bản nháp.',
        message: '✓ Xong: đã hết bản nháp.'
      });
    const syncShopImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, message: 'sync 1 (18 nháp)', draftCount: 18 })
      .mockResolvedValueOnce({ ok: true, message: 'sync 2 (0 nháp)', draftCount: 0 });

    const res = await runProductManDraftActionForShop(makeShopOpts({ runUiLoopImpl, syncShopImpl }));
    expect(res.ok).toBe(true);
    expect(res.rounds).toBe(3);
    expect(res.clicks).toBe(3);
    expect(res.removed).toBe(42);
    expect(runUiLoopImpl).toHaveBeenCalledTimes(2);
    expect(syncShopImpl).toHaveBeenCalledTimes(2);
    expect(res.summaryText).toContain('Đồng bộ lại: sync 2 (0 nháp)');
  });

  it('never returns ok: true when post-sync still reports draftCount > 0 and retry removes 0', async () => {
    const runUiLoopImpl = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        action: 'delete' as const,
        rounds: 1,
        clicks: 1,
        removed: 10,
        summaryText: '✓ Xong: đã hết bản nháp.',
        message: '✓ Xong: đã hết bản nháp.'
      })
      .mockResolvedValueOnce({
        ok: true,
        action: 'delete' as const,
        rounds: 1,
        clicks: 0,
        removed: 0,
        summaryText: '✓ Xong: đã hết bản nháp.',
        message: '✓ Xong: đã hết bản nháp.'
      });
    const syncShopImpl = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, message: 'sync 1 (5 nháp)', draftCount: 5 })
      .mockResolvedValueOnce({ ok: true, message: 'sync 2 (5 nháp)', draftCount: 5 });

    const res = await runProductManDraftActionForShop(makeShopOpts({ runUiLoopImpl, syncShopImpl }));
    expect(res.ok).toBe(false);
    expect(res.clicks).toBe(1);
    expect(res.removed).toBe(10);
    expect(res.summaryText).toContain('Chưa xoá hết: trên Shopee vẫn còn 5 bản nháp');
    expect(res.summaryText).not.toContain('✓ Xong');
  });
});

describe('runProductManDraftActionBatch headline', () => {
  function makeBatchOpts(segResult: { ok: boolean; reason: string; clicks: number; removed: number; summaryText: string }) {
    const wc = {
      isDestroyed: () => false,
      isLoading: () => false,
      getURL: () => DRAFT_LIST_URL,
      loadURL: vi.fn(async () => undefined),
      once: vi.fn(),
      removeListener: vi.fn(),
      executeJavaScript: vi.fn(async (code: string) => {
        if (code.includes('Boolean(globalThis.__shopeeSellerSyncCore)')) return true;
        if (code.includes('Boolean(globalThis.__nstDraftUiPatch)')) return true;
        if (code.includes('core.readShopInfoSettled')) {
          return { ok: true, shopId: 123, shopName: 'Shop Demo' };
        }
        if (code.includes('runDeleteUi')) {
          return {
            finished: true,
            end: { ok: segResult.ok, reason: segResult.reason, stopped: false },
            run: { round: segResult.clicks, clicks: segResult.clicks, removed: segResult.removed },
            summaryText: segResult.summaryText
          };
        }
        if (code.includes('draftCountDetailed')) {
          return { rows: 0, total: 0 };
        }
        return null;
      })
    };

    const tabManager = {
      getWebContents: () => wc,
      getTab: () => ({ state: { attentionRequired: null, role: 'shop' } }),
      activateTab: vi.fn(),
      closeTab: vi.fn(),
      waitForTabFinishLoad: vi.fn(async () => undefined)
    };

    return {
      action: 'delete' as const,
      sidecar: {} as never,
      sessionManager: { readShopeeCookie: vi.fn(async () => 'cds-token') } as never,
      tabManager: tabManager as never,
      profile: { id: 1, name: 'Acc 1', partitionKey: 'persist:p1', lane: 'xem', loginType: 'subaccount' } as never,
      rowKeys: ['123'],
      pushToHub: false,
      syncAfter: false,
      delayMs: 0,
      openShopFn: vi.fn(async () => ({
        ok: true,
        tabId: 'tab-1',
        shopId: 123,
        shopName: 'Shop Demo',
        message: 'ok'
      })),
      onProgress: vi.fn(),
      onLog: vi.fn(),
      onShopsChanged: vi.fn(),
      signal: new AbortController().signal
    };
  }

  it('uses "Xoá bản nháp chưa hoàn tất" when failedShops > 0 and "Hoàn tất xoá bản nháp" when ok', async () => {
    const failRes = await runProductManDraftActionBatch(
      makeBatchOpts({
        ok: false,
        reason: '2 vòng liền không SP nào rời danh sách bản nháp',
        clicks: 2,
        removed: 0,
        summaryText: '✗ Dừng: 2 vòng liền không SP nào rời danh sách bản nháp.\n2 vòng, 2 lần bấm Xóa, 0 SP đã rời bản nháp.'
      })
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.summaryText?.split('\n')[0]).toContain('Xoá bản nháp chưa hoàn tất:');
    expect(failRes.summaryText?.split('\n')[0]).toContain('Dừng: 2 vòng liền không SP nào rời danh sách bản nháp.');

    const okRes = await runProductManDraftActionBatch(
      makeBatchOpts({
        ok: true,
        reason: 'đã hết bản nháp',
        clicks: 4,
        removed: 75,
        summaryText: '✓ Xong: đã hết bản nháp.\n4 vòng, 4 lần bấm Xóa, 75 SP đã rời bản nháp.'
      })
    );
    expect(okRes.ok).toBe(true);
    expect(okRes.summaryText?.split('\n')[0]).toContain('Hoàn tất xoá bản nháp:');
  });
});
