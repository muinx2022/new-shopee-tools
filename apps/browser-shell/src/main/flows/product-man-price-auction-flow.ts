import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type {
  BrowserProfileDto,
  FlowActionResult,
  LogLevel,
  PmPriceAuctionRunInput,
  PmPriceAuctionRunStatusDto,
  PmPriceAuctionShopProgressDto,
  PmPriceAuctionShopTargetInput,
  TabAttention
} from '@new-shopee-tools/shared-contracts';
import type { SessionManager } from '../session-manager';
import type { TabManager } from '../tab-manager';
import { classifyShopeeTabAlert, isBanhangUrl } from '../shopee-url-classifier';
import { acquireTrustedDebuggerLease, trustedClick } from '../trusted-input';
import { closeOrReturnShopTab, loadUrlSafe, sleepOrReject } from './flow-common';
import { readShopInfoOnly } from './seller-sync-runner';
import { SELLER_HOME_URL, getSellerReturnUrl } from './subaccount-entry-flow';

export interface PriceAuctionTimings {
  homeWaitMs: number;
  homeGraceAfterReadyMs: number;
  auctionPageWaitMs: number;
  expandWaitMs: number;
  confirmModalWaitMs: number;
  reloadWaitMs: number;
  nextPageWaitMs: number;
  pollMs: number;
  afterActionMs: number;
}

export const DEFAULT_PRICE_AUCTION_TIMINGS: Readonly<PriceAuctionTimings> = Object.freeze({
  homeWaitMs: 25_000,
  homeGraceAfterReadyMs: 2_500,
  auctionPageWaitMs: 25_000,
  expandWaitMs: 10_000,
  confirmModalWaitMs: 1_200,
  reloadWaitMs: 20_000,
  nextPageWaitMs: 15_000,
  pollMs: 400,
  afterActionMs: 300
});

export const DEFAULT_DELAY_AFTER_NOMINATE_MS = 800;

interface DomRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface HomeAuctionInspection {
  homeReady: boolean;
  found: boolean;
  count: number;
  rawText: string;
  clickRect: DomRect | null;
}

export interface AuctionPageInspection {
  ready: boolean;
  loading: boolean;
  isEmpty: boolean;
  rowCount: number;
  signature: string;
  url: string;
}

export interface AuctionVariationCandidate {
  rowTag: string;
  modelId: string | null;
  label: string;
  minPrice: number | null;
  minPriceRaw: string;
  disabled: boolean;
  order: number;
}

export interface ScannedAuctionProduct {
  productKey: string;
  parentItemId: string | null;
  title: string;
  groupIndex: number;
  canExpand: boolean;
  expandLabel: string;
  isExpanded: boolean;
  variations: AuctionVariationCandidate[];
}

export interface AuctionScanResult {
  loading: boolean;
  isEmpty: boolean;
  signature: string;
  hasNextPage: boolean;
  nextPageDisabled: boolean;
  products: ScannedAuctionProduct[];
}

export interface NominateClickResult {
  ok: boolean;
  needsHuman?: boolean;
  sawConfirmModal?: boolean;
  reloaded?: boolean;
  errorToast?: string | null;
  reason?: string;
}

export interface AuctionSimpleResult {
  ok: boolean;
  needsHuman?: boolean;
  reason?: string;
}

export interface PriceAuctionPageIo {
  getUrl: () => string;
  isDestroyed: () => boolean;
  navigateHome: (signal?: AbortSignal) => Promise<AuctionSimpleResult>;
  inspectHomeAuction: () => Promise<HomeAuctionInspection>;
  clickHomeAuctionCard: (signal?: AbortSignal) => Promise<{
    ok: boolean;
    needsHuman?: boolean;
    openedTabId?: string | null;
    reason?: string;
  }>;
  inspectAuctionPage: () => Promise<AuctionPageInspection>;
  scanAuctionProducts: () => Promise<AuctionScanResult>;
  clickExpandProduct: (
    groupIndex: number,
    signal?: AbortSignal
  ) => Promise<AuctionSimpleResult>;
  clickNominateVariation: (
    rowTag: string,
    opts: {
      prevSignature: string;
      confirmModalWaitMs: number;
      reloadWaitMs: number;
      pollMs: number;
    },
    signal?: AbortSignal
  ) => Promise<NominateClickResult>;
  clickNextPage: (
    opts: { prevSignature: string; waitMs: number; pollMs: number },
    signal?: AbortSignal
  ) => Promise<AuctionSimpleResult>;
  waitMs: (ms: number, signal?: AbortSignal) => Promise<void>;
}

// ═════════════ Pure helpers ═════════════

function alertMessage(alert: Exclude<TabAttention, null>): string {
  return alert === 'verify'
    ? 'Shopee yêu cầu xác minh (Captcha / OTP) — hãy hoàn tất trên trình duyệt rồi chạy lại.'
    : 'Tab đã chuyển về trang đăng nhập Shopee — hãy đăng nhập lại rồi chạy lại.';
}

function isHumanAuthError(err: unknown): boolean {
  const msg = String((err as { message?: unknown })?.message ?? err ?? '').toLowerCase();
  return (
    msg.includes('opaqueredirect') ||
    msg.includes('chuyển hướng') ||
    msg.includes('cần đăng nhập') ||
    msg.includes('đăng nhập lại') ||
    msg.includes('xác minh') ||
    msg.includes('captcha') ||
    msg.includes('http 401')
  );
}

function normalizeMatchText(raw: string | null | undefined): string {
  return String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd');
}

/**
 * Chuyển chuỗi giá tiền Việt Nam (VD: "76497", "96.976", "₫ 87,215") thành số nguyên >= 0.
 * Trả null nếu rỗng hoặc không parse được số hợp lệ.
 */
export function parseVietnamesePrice(raw: unknown): number | null {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) return null;
    return Math.round(raw);
  }
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const cleaned = text.replace(/[₫đĐvndVND\s]/g, '');
  if (!cleaned) return null;
  // Loại dấu phân tách hàng nghìn (. hoặc ,). Nếu có chuỗi số có dấu chấm/phẩy ở cuối dạng thập phân ".00" -> bỏ phần thập phân
  const normalizedDecimal = cleaned.replace(/[.,](\d{1,2})$/, (_, frac: string) => {
    // Nếu có >= 3 chữ số phía trước và chỉ 2 chữ số phía sau (hiếm ở VND) thì bỏ phần lẻ
    return frac === '00' || frac === '0' ? '' : frac;
  });
  const digitsOnly = normalizedDecimal.replace(/[^\d]/g, '');
  if (!digitsOnly) return null;
  const parsed = Number.parseInt(digitsOnly, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

/**
 * Trích số lượng SP từ thẻ trang chủ "Tham gia Đấu Giá Rẻ Vô Địch" (hỗ trợ 1361, 1.361, 1,361, 999+).
 */
export function parseHomeAuctionCount(raw: unknown): number {
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return Math.floor(raw);
  }
  const text = String(raw ?? '').trim();
  if (!text) return 0;
  // Tìm cụm số đầu tiên (có thể có dấu . hoặc , phân tách nghìn)
  const match = text.match(/(\d[\d.,]*)\s*\+?/);
  if (!match) return 0;
  const digitsOnly = match[1].replace(/[.,]/g, '');
  const parsed = Number.parseInt(digitsOnly, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return parsed;
}

/**
 * Tạo khoá ổn định cho 1 sản phẩm để không đề cử phân loại thứ 2 của cùng 1 SP sau khi reload.
 */
export function buildAuctionProductKey(product: {
  parentItemId?: string | null;
  title?: string | null;
  variations?: Array<{ modelId?: string | null }>;
}): string {
  const parentId = String(product.parentItemId ?? '').trim();
  if (/^\d+$/.test(parentId)) {
    return `item:${parentId}`;
  }
  const firstModelId = product.variations?.find((v) => /^\d+$/.test(String(v.modelId ?? '').trim()))
    ?.modelId;
  if (firstModelId) {
    return `model:${String(firstModelId).trim()}`;
  }
  const titleNorm = normalizeMatchText(product.title);
  if (titleNorm) {
    return `title:${titleNorm.slice(0, 120)}`;
  }
  return '';
}

/**
 * Chọn phân loại có "Giá đề cử tối thiểu" cao nhất trong các phân loại còn khả dụng (không disabled).
 * Khi bằng giá, giữ phân loại xuất hiện sớm hơn (order nhỏ hơn).
 */
export function pickBestVariationForAuction(
  variations: readonly AuctionVariationCandidate[]
): AuctionVariationCandidate | null {
  let best: AuctionVariationCandidate | null = null;
  for (const cand of variations) {
    if (cand.disabled) continue;
    if (cand.minPrice === null || !Number.isFinite(cand.minPrice) || cand.minPrice < 0) continue;
    if (!best) {
      best = cand;
      continue;
    }
    if (cand.minPrice > (best.minPrice ?? -1)) {
      best = cand;
    } else if (cand.minPrice === best.minPrice && cand.order < best.order) {
      best = cand;
    }
  }
  return best;
}

export function createIdlePriceAuctionStatus(): PmPriceAuctionRunStatusDto {
  return {
    ok: true,
    message: 'Sẵn sàng',
    running: false,
    runId: null,
    profileId: null,
    currentAccountIndex: 0,
    totalAccounts: 0,
    currentProfileName: null,
    parallelCount: 1,
    completedAccounts: 0,
    activeProfileNames: [],
    profileProgress: [],
    currentShopIndex: 0,
    totalShops: 0,
    currentProductName: '',
    phaseText: 'Sẵn sàng',
    needsHuman: false,
    completedShops: 0,
    skippedShops: 0,
    failedShops: 0,
    totalNominated: 0,
    totalFailed: 0,
    shops: [],
    errorLines: [],
    summaryText: ''
  };
}

function cloneShopProgress(s: PmPriceAuctionShopProgressDto): PmPriceAuctionShopProgressDto {
  return { ...s, errorLines: [...s.errorLines] };
}

function cloneStatus(s: PmPriceAuctionRunStatusDto): PmPriceAuctionRunStatusDto {
  return {
    ...s,
    shops: s.shops.map(cloneShopProgress),
    errorLines: [...s.errorLines],
    activeProfileNames: s.activeProfileNames ? [...s.activeProfileNames] : undefined,
    profileProgress: s.profileProgress ? s.profileProgress.map((p) => ({ ...p })) : undefined
  };
}

function formatPriceVnd(n: number | null): string {
  if (n === null || !Number.isFinite(n)) return '—';
  return `${Math.round(n).toLocaleString('vi-VN')}₫`;
}

// ═════════════ Self-contained DOM Page Scripts ═════════════
// Chú ý: các script bên dưới chạy trong world MAIN qua executeJavaScript,
// TUYỆT ĐỐI không tham chiếu biến/hàm bên ngoài thân hàm IIFE.

const SCRIPT_INSPECT_HOME_AUCTION = `(() => {
  const _na = (s) => {
    const nf = (s || '').replace(/\\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    try {
      const st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0)) return false;
    } catch {}
    return true;
  };
  const pickInnermost = (items) => {
    if (!items.length) return null;
    items.sort((a, b) => {
      const aHas = items.some((x) => x.el !== a.el && a.el.contains(x.el));
      const bHas = items.some((x) => x.el !== b.el && b.el.contains(x.el));
      if (aHas !== bHas) return aHas ? 1 : -1;
      return a.area - b.area;
    });
    return items[0].el;
  };
  const extractCount = (cardEl, labelText) => {
    if (!cardEl) return 0;
    const labelNorm = _na(labelText);
    const numNodes = [];
    const walker = cardEl.querySelectorAll('*');
    for (const node of walker) {
      if (!isVisible(node)) continue;
      if (node.children && node.children.length > 0) continue;
      const txt = (node.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!txt) continue;
      const n = _na(txt);
      if (n === labelNorm || n.includes('re vo dich') || n.includes('dau gia')) continue;
      if (/^\\d[\\d.,]*\\s*\\+?$/.test(txt)) {
        numNodes.push(txt);
      }
    }
    if (numNodes.length > 0) {
      const digits = numNodes[0].replace(/[^\\d]/g, '');
      const val = parseInt(digits, 10);
      if (Number.isFinite(val)) return val;
    }
    const raw = (cardEl.textContent || '').replace(/\\s+/g, ' ').trim();
    const stripped = raw.replace(/tham\\s*gia\\s*đấu\\s*giá\\s*rẻ\\s*vô\\s*địch/gi, '').replace(/đấu\\s*giá\\s*rẻ\\s*vô\\s*địch/gi, '').replace(/re\\s*vo\\s*dich/gi, '');
    const m = stripped.match(/(\\d[\\d.,]*)\\s*\\+?/);
    if (m) {
      const val = parseInt(m[1].replace(/[.,]/g, ''), 10);
      if (Number.isFinite(val)) return val;
    }
    return 0;
  };

  const bodyText = _na(document.body ? document.body.innerText : '');
  const todoAnchors = [
    'cho lay hang',
    'da xu ly',
    'don tra hang',
    'san pham bi tam khoa',
    'to-ship',
    'processed',
    'banned product'
  ];
  const todoMatches = todoAnchors.filter((k) => bodyText.includes(k)).length;
  const hasAuctionText = bodyText.includes('tham gia dau gia re vo dich') || bodyText.includes('dau gia re vo dich');
  const homeReady = todoMatches >= 2 || hasAuctionText;

  const exactLabelRe = /tham gia dau gia re vo dich/;
  const fallbackLabelRe = /dau gia re vo dich/;

  const collectLabels = (re) => {
    const out = [];
    const nodes = document.querySelectorAll('div, span, p, a, button, li, [role="button"]');
    for (const el of nodes) {
      if (!isVisible(el)) continue;
      const raw = (el.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!raw || raw.length > 90) continue;
      const t = _na(raw);
      if (!re.test(t)) continue;
      const r = el.getBoundingClientRect();
      out.push({ el, area: r.width * r.height });
    }
    return out;
  };

  let labelEl = pickInnermost(collectLabels(exactLabelRe));
  if (!labelEl) {
    labelEl = pickInnermost(collectLabels(fallbackLabelRe));
  }
  if (!labelEl) {
    return { homeReady, found: false, count: 0, rawText: '', clickRect: null };
  }

  let card = labelEl;
  let cur = labelEl;
  for (let d = 0; d < 6 && cur && cur !== document.body; d++, cur = cur.parentElement) {
    const r = cur.getBoundingClientRect();
    if (r.width >= 60 && r.width <= 420 && r.height >= 36 && r.height <= 240) {
      const text = (cur.textContent || '').replace(/\\s+/g, ' ').trim();
      if (/\\d/.test(text) && text.length <= 120) {
        card = cur;
        const tag = String(cur.tagName || '').toUpperCase();
        if (tag === 'A' || tag === 'BUTTON' || cur.getAttribute('role') === 'button') {
          break;
        }
      }
    }
  }

  const count = extractCount(card, labelEl.textContent || '');
  try {
    card.scrollIntoView({ block: 'center', behavior: 'instant' });
  } catch {
    try { card.scrollIntoView({ block: 'center' }); } catch {}
  }
  const rect = card.getBoundingClientRect();
  return {
    homeReady: true,
    found: true,
    count,
    rawText: (card.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 120),
    clickRect: rect.width > 0 && rect.height > 0
      ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height }
      : null
  };
})()`;

const SCRIPT_INSPECT_AUCTION_PAGE = `(() => {
  const _na = (s) => {
    const nf = (s || '').replace(/\\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    try {
      const st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0)) return false;
    } catch {}
    return true;
  };
  const isLoadingVisible = () => {
    const sels = [
      '.eds-loading',
      '.eds-spin',
      '.eds-table__loading',
      '.shopee-loading',
      '[class*="loading-mask"]',
      '[class*="spin-nested-loading"] > [class*="spin"]',
      '[class*="table-loading"]',
      '[aria-busy="true"]'
    ];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width >= 16 && r.height >= 16) return true;
      }
    }
    return false;
  };

  const text = _na(document.body ? document.body.innerText : '');
  const hasMinHeader = text.includes('gia de cu toi thieu');
  const hasTitle = text.includes('chi tiet de cu') || text.includes('re vo dich');
  const isEmpty =
    text.includes('khong co san pham') ||
    text.includes('khong tim thay san pham') ||
    text.includes('khong co du lieu') ||
    text.includes('chua co san pham') ||
    text.includes('no data');

  const modelMatches = (document.body ? document.body.innerText : '').match(/mã\\s*sản\\s*phẩm\\s*:?\\s*\\d+/gi) || [];
  const inputs = Array.from(document.querySelectorAll('input')).filter((inp) => {
    if (!isVisible(inp)) return false;
    const t = String(inp.getAttribute('type') || inp.type || 'text').toLowerCase();
    if (t === 'checkbox' || t === 'radio' || t === 'hidden' || t === 'file') return false;
    const ph = _na(inp.getAttribute('placeholder') || '');
    if (ph.includes('tim kiem') || ph.includes('search')) return false;
    return true;
  });
  const sig = [
    location.pathname,
    modelMatches.slice(0, 12).join(','),
    inputs.slice(0, 20).map((i) => i.value || '').join('|'),
    document.querySelectorAll('button').length
  ].join('::');

  return {
    ready: hasMinHeader || (hasTitle && (isEmpty || inputs.length > 0 || modelMatches.length > 0)),
    loading: isLoadingVisible(),
    isEmpty: isEmpty && modelMatches.length === 0,
    rowCount: modelMatches.length,
    signature: sig,
    url: location.href
  };
})()`;

const SCRIPT_SCAN_AUCTION_PRODUCTS = `(() => {
  const _na = (s) => {
    const nf = (s || '').replace(/\\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    try {
      const st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0)) return false;
    } catch {}
    return true;
  };
  const isInFixedOverlay = (el) => {
    if (!el || typeof el.closest !== 'function') return false;
    return Boolean(
      el.closest(
        '[class*="fixed-right"], [class*="table__fixed-right"], [class*="table__fixed"], [class*="fixed-column--right"]'
      )
    );
  };
  const isBtnDisabled = (el) => {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
    const cls = String(el.className || '').toLowerCase();
    if (cls.includes('disabled') || cls.includes('loading')) return true;
    try {
      const st = window.getComputedStyle(el);
      if (st && st.pointerEvents === 'none') return true;
    } catch {}
    return false;
  };
  const isLoadingVisible = () => {
    const sels = [
      '.eds-loading',
      '.eds-spin',
      '.eds-table__loading',
      '.shopee-loading',
      '[class*="loading-mask"]',
      '[class*="spin-nested-loading"] > [class*="spin"]',
      '[class*="table-loading"]',
      '[aria-busy="true"]'
    ];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width >= 16 && r.height >= 16) return true;
      }
    }
    return false;
  };
  const parsePrice = (raw) => {
    const text = String(raw || '').trim();
    if (!text) return null;
    const cleaned = text.replace(/[₫đĐvndVND\\s]/g, '');
    if (!cleaned) return null;
    const normalized = cleaned.replace(/[.,](0{1,2})$/, '');
    const digits = normalized.replace(/[^\\d]/g, '');
    if (!digits) return null;
    const v = parseInt(digits, 10);
    return Number.isFinite(v) && v >= 0 ? v : null;
  };
  const isPriceInput = (inp) => {
    if (!inp || !isVisible(inp) || isInFixedOverlay(inp)) return false;
    const t = String(inp.getAttribute('type') || inp.type || 'text').toLowerCase();
    if (t === 'checkbox' || t === 'radio' || t === 'hidden' || t === 'file' || t === 'search') return false;
    const ph = _na(inp.getAttribute('placeholder') || '');
    if (ph.includes('tim kiem') || ph.includes('search') || ph.includes('ten san pham')) return false;
    const r = inp.getBoundingClientRect();
    if (r.top < 40) return false;
    return true;
  };
  const extractItemCode = (text) => {
    const m = String(text || '').match(/m[ãa]\\s*s[ảa]n\\s*ph[ẩa]m\\s*:?\\s*(\\d{4,})/i);
    return m ? m[1] : null;
  };
  const cleanTitle = (el) => {
    const cloneText = (el.innerText || el.textContent || '')
      .split(/\\n+/)
      .map((s) => s.replace(/\\s+/g, ' ').trim())
      .filter((s) => {
        if (!s) return false;
        const n = _na(s);
        if (n.startsWith('ma san pham')) return false;
        if (n.startsWith('uoc tinh luot truy cap')) return false;
        if (n.startsWith('de cu')) return false;
        if (n.startsWith('chap nhan')) return false;
        if (/^[₫đ]?\\s*[\\d.,]+/.test(s)) return false;
        return true;
      });
    return cloneText[0] ? cloneText[0].slice(0, 120) : '';
  };

  // Xoá tag tạm cũ trước khi quét mới
  for (const old of document.querySelectorAll('[data-nst-pa-row]')) old.removeAttribute('data-nst-pa-row');
  for (const old of document.querySelectorAll('[data-nst-pa-expand]')) old.removeAttribute('data-nst-pa-expand');

  // Tìm toạ độ ngang cột "Giá đề cử tối thiểu" và "Giá đề cử tối đa"
  let minHeaderRect = null;
  let maxHeaderRect = null;
  for (const el of document.querySelectorAll('th, [class*="header"], [class*="cell"], div, span')) {
    if (!isVisible(el) || isInFixedOverlay(el)) continue;
    const raw = (el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (!raw || raw.length > 42) continue;
    const t = _na(raw);
    const r = el.getBoundingClientRect();
    if (r.height > 80 || r.width < 40) continue;
    if (t.includes('gia de cu toi thieu')) {
      if (!minHeaderRect || r.width * r.height < minHeaderRect.width * minHeaderRect.height) {
        minHeaderRect = r;
      }
    } else if (t.includes('gia de cu toi da')) {
      if (!maxHeaderRect || r.width * r.height < maxHeaderRect.width * maxHeaderRect.height) {
        maxHeaderRect = r;
      }
    }
  }
  const minLeft = minHeaderRect ? minHeaderRect.left - 24 : null;
  const minRight = minHeaderRect
    ? (maxHeaderRect && maxHeaderRect.left > minHeaderRect.left
        ? maxHeaderRect.left - 4
        : minHeaderRect.right + 24)
    : null;

  // Thu thập candidate các dòng biến thể, dòng cha, và nút Xem tất cả / Thu gọn
  const events = [];
  const seenNodes = new Set();

  // 1. Variation rows: đi từ mỗi input giá -> leo lên ancestor chung đại diện cho 1 dòng
  const allPriceInputs = Array.from(document.querySelectorAll('input')).filter(isPriceInput);
  const inputsByRow = new Map();
  const findRowContainer = (inp) => {
    const tr = inp.closest ? inp.closest('tr') : null;
    if (tr && !isInFixedOverlay(tr)) return tr;
    let cur = inp.parentElement;
    for (let d = 0; d < 8 && cur && cur !== document.body; d++, cur = cur.parentElement) {
      if (isInFixedOverlay(cur)) return null;
      const r = cur.getBoundingClientRect();
      const txt = _na(cur.textContent || '');
      if (r.width >= 480 && r.height >= 42 && r.height <= 260 && (txt.includes('ma san pham') || cur.querySelectorAll('input').length >= 1)) {
        // Kiểm tra đừng leo quá cao thành cả bảng sản phẩm chứa nhiều mã SP khác nhau
        const codeCount = ((cur.innerText || '').match(/m[ãa]\\s*s[ảa]n\\s*ph[ẩa]m\\s*:?\\s*\\d{4,}/gi) || []).length;
        if (codeCount <= 1) return cur;
      }
    }
    return inp.closest ? (inp.closest('[class*="row"], [class*="item"]') || inp.parentElement) : inp.parentElement;
  };

  for (const inp of allPriceInputs) {
    const row = findRowContainer(inp);
    if (!row || isInFixedOverlay(row)) continue;
    const list = inputsByRow.get(row) || [];
    list.push(inp);
    inputsByRow.set(row, list);
  }

  for (const [row, rowInputs] of inputsByRow.entries()) {
    const r = row.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    // Loại trừ dòng nằm ở vùng header/filter
    const rowText = (row.innerText || row.textContent || '');
    const rowNorm = _na(rowText);
    if (rowNorm.includes('chenh lech gia') && rowNorm.includes('tat ca nganh hang')) continue;

    // Chọn đúng input thuộc cột "Giá đề cử tối thiểu"
    const sortedInputs = rowInputs.slice().sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    let minInp = null;
    if (minLeft !== null && minRight !== null) {
      minInp = sortedInputs.find((inp) => {
        const ir = inp.getBoundingClientRect();
        const cx = ir.left + ir.width / 2;
        return cx >= minLeft && cx <= minRight;
      }) || null;
    }
    if (!minInp) {
      minInp = sortedInputs[0] || null;
    }
    if (!minInp) continue;

    const minRaw = String(minInp.value || '').trim();
    const minPrice = parsePrice(minRaw);
    const modelId = extractItemCode(rowText);
    const rowTitle = cleanTitle(row);

    // Kiểm tra nút Đề cử trong chính dòng (nếu có) có disabled không
    let btnDisabled = false;
    const inlineBtns = Array.from(row.querySelectorAll('button, [role="button"]')).filter((b) => {
      if (!isVisible(b)) return false;
      return _na(b.textContent) === 'de cu';
    });
    if (inlineBtns.length > 0 && isBtnDisabled(inlineBtns[0])) {
      btnDisabled = true;
    }

    seenNodes.add(row);
    events.push({
      type: 'variation',
      top: r.top,
      el: row,
      modelId,
      label: rowTitle,
      minRaw,
      minPrice,
      disabled: btnDisabled
    });
  }

  // 2. Parent header rows: chứa "Mã sản phẩm <digits>" nhưng không phải dòng variation
  const parentCandidates = [];
  for (const el of document.querySelectorAll('tr, [class*="parent"], [class*="spu"], [class*="item-header"], [class*="product-row"], div')) {
    if (!isVisible(el) || isInFixedOverlay(el) || seenNodes.has(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 320 || r.height < 42 || r.height > 210) continue;
    const txt = (el.innerText || el.textContent || '');
    const codeMatches = txt.match(/m[ãa]\\s*s[ảa]n\\s*ph[ẩa]m\\s*:?\\s*(\\d{4,})/gi) || [];
    if (codeMatches.length !== 1) continue;
    // Bỏ qua nếu bên trong chứa variation row đã đánh dấu
    let containsVar = false;
    for (const vNode of seenNodes) {
      if (el.contains(vNode) || vNode.contains(el)) {
        containsVar = true;
        break;
      }
    }
    if (containsVar) continue;
    const norm = _na(txt);
    const looksParent = norm.includes('de cu toan bo') || norm.includes('uoc tinh luot truy cap') || el.tagName === 'TR';
    if (!looksParent) continue;
    // Nếu có input giá thì không phải parent
    const hasPriceInp = Array.from(el.querySelectorAll('input')).some(isPriceInput);
    if (hasPriceInp) continue;
    parentCandidates.push({ el, top: r.top, area: r.width * r.height, txt });
  }

  // Khử trùng parent lồng nhau (giữ phần tử sâu nhất / diện tích nhỏ nhất)
  for (const p of parentCandidates) {
    const hasSmallerInside = parentCandidates.some(
      (other) => other.el !== p.el && p.el.contains(other.el)
    );
    if (hasSmallerInside) continue;
    const parentItemId = extractItemCode(p.txt);
    const title = cleanTitle(p.el);
    events.push({
      type: 'parent',
      top: p.top,
      el: p.el,
      parentItemId,
      title
    });
  }

  // 3. Expand / Collapse controls: "Xem tất cả (N)" hoặc "Thu gọn"
  const toggleCandidates = [];
  for (const el of document.querySelectorAll('button, a, div, span')) {
    if (!isVisible(el) || isInFixedOverlay(el)) continue;
    const raw = (el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (!raw || raw.length > 36) continue;
    const t = _na(raw);
    const isExpand = /^xem tat ca(\\s*\\(\\d+\\))?$/.test(t);
    const isCollapse = /^thu gon$/.test(t);
    if (!isExpand && !isCollapse) continue;
    const r = el.getBoundingClientRect();
    toggleCandidates.push({ el, top: r.top, area: r.width * r.height, raw, isExpand, isCollapse });
  }
  for (const tc of toggleCandidates) {
    const hasSmallerInside = toggleCandidates.some(
      (other) => other.el !== tc.el && tc.el.contains(other.el)
    );
    if (hasSmallerInside) continue;
    events.push({
      type: tc.isExpand ? 'expand' : 'collapse',
      top: tc.top,
      el: tc.el,
      label: tc.raw
    });
  }

  // Sắp xếp từ trên xuống theo vị trí dọc
  events.sort((a, b) => a.top - b.top);

  const products = [];
  let current = null;
  let varSeq = 0;

  const flushCurrent = () => {
    if (!current) return;
    if (current.variations.length > 0 || current.canExpand) {
      products.push(current);
    }
    current = null;
  };

  const ensureCurrent = () => {
    if (!current) {
      current = {
        parentItemId: null,
        title: '',
        groupIndex: products.length,
        canExpand: false,
        expandLabel: '',
        isExpanded: false,
        variations: []
      };
    }
    return current;
  };

  for (const ev of events) {
    if (ev.type === 'parent') {
      flushCurrent();
      current = {
        parentItemId: ev.parentItemId || null,
        title: ev.title || '',
        groupIndex: products.length,
        canExpand: false,
        expandLabel: '',
        isExpanded: false,
        variations: []
      };
    } else if (ev.type === 'variation') {
      const grp = ensureCurrent();
      const rowTag = 'pa-row-' + (varSeq++);
      ev.el.setAttribute('data-nst-pa-row', rowTag);
      if (!grp.title && ev.label) grp.title = ev.label;
      grp.variations.push({
        rowTag,
        modelId: ev.modelId || null,
        label: ev.label || '',
        minPrice: ev.minPrice,
        minPriceRaw: ev.minRaw || '',
        disabled: Boolean(ev.disabled),
        order: grp.variations.length
      });
    } else if (ev.type === 'expand') {
      const grp = ensureCurrent();
      grp.canExpand = true;
      grp.expandLabel = ev.label || 'Xem tất cả';
      ev.el.setAttribute('data-nst-pa-expand', String(grp.groupIndex));
      flushCurrent();
    } else if (ev.type === 'collapse') {
      if (current) {
        current.isExpanded = true;
        flushCurrent();
      }
    }
  }
  flushCurrent();

  // Bổ sung productKey chuẩn cho từng nhóm
  for (const p of products) {
    if (p.parentItemId && /^\\d+$/.test(p.parentItemId)) {
      p.productKey = 'item:' + p.parentItemId;
    } else {
      const m = p.variations.find((v) => v.modelId && /^\\d+$/.test(v.modelId));
      if (m) {
        p.productKey = 'model:' + m.modelId;
      } else {
        const tn = _na(p.title);
        p.productKey = tn ? 'title:' + tn.slice(0, 120) : 'group:' + p.groupIndex;
      }
    }
  }

  // Kiểm tra nút phân trang "Tiếp theo"
  let hasNextPage = false;
  let nextPageDisabled = true;
  for (const el of document.querySelectorAll('button, a, li, [role="button"]')) {
    if (!isVisible(el)) continue;
    const t = _na(el.textContent);
    if (t !== 'tiep theo' && t !== 'next') continue;
    const r = el.getBoundingClientRect();
    if (r.top < window.innerHeight * 0.4 && window.scrollY === 0 && products.length > 0) continue;
    hasNextPage = true;
    nextPageDisabled = isBtnDisabled(el);
    break;
  }

  const bodyText = _na(document.body ? document.body.innerText : '');
  const isEmpty =
    products.length === 0 &&
    (bodyText.includes('khong co san pham') ||
      bodyText.includes('khong tim thay san pham') ||
      bodyText.includes('khong co du lieu') ||
      bodyText.includes('chua co san pham') ||
      bodyText.includes('no data'));

  const sig = products
    .map(
      (p) =>
        p.productKey +
        '[' +
        p.variations.map((v) => (v.modelId || '') + '=' + (v.minPrice ?? '')).join(',') +
        ']' +
        (p.canExpand ? '+E' : p.isExpanded ? '+X' : '')
    )
    .join('|');

  return {
    loading: isLoadingVisible(),
    isEmpty,
    signature: sig,
    hasNextPage,
    nextPageDisabled,
    products
  };
})()`;

function buildScriptLocateExpand(groupIndex: number): string {
  return `(() => {
    const el = document.querySelector('[data-nst-pa-expand="${groupIndex}"]');
    if (!el) return null;
    try { el.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {
      try { el.scrollIntoView({ block: 'center' }); } catch {}
    }
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return null;
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  })()`;
}

function buildScriptLocateNominateBtn(rowTag: string): string {
  return `(() => {
    const _na = (s) => {
      const nf = (s || '').replace(/\\s+/g, ' ').trim().toLowerCase().normalize('NFD');
      let out = '';
      for (const ch of nf) {
        const c = ch.charCodeAt(0);
        if (c >= 0x300 && c <= 0x36f) continue;
        out += ch === 'đ' ? 'd' : ch;
      }
      return out;
    };
    const isVisible = (el) => {
      if (!el || typeof el.getBoundingClientRect !== 'function') return false;
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.height > 0)) return false;
      try {
        const st = window.getComputedStyle(el);
        if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0)) return false;
      } catch {}
      return true;
    };
    const isBtnDisabled = (el) => {
      if (!el) return true;
      if (el.disabled === true) return true;
      if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
      const cls = String(el.className || '').toLowerCase();
      if (cls.includes('disabled') || cls.includes('loading')) return true;
      try {
        const st = window.getComputedStyle(el);
        if (st && st.pointerEvents === 'none') return true;
      } catch {}
      return false;
    };
    const isInFixedOverlay = (el) => {
      if (!el || typeof el.closest !== 'function') return false;
      return Boolean(
        el.closest(
          '[class*="fixed-right"], [class*="table__fixed-right"], [class*="table__fixed"], [class*="fixed-column--right"]'
        )
      );
    };
    const row = document.querySelector('[data-nst-pa-row="${rowTag}"]');
    if (!row) return { ok: false, disabled: false, rect: null, reason: 'Không còn thấy dòng phân loại trên trang.' };
    try { row.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {
      try { row.scrollIntoView({ block: 'center' }); } catch {}
    }
    const rowRect = row.getBoundingClientRect();
    const rowCenterY = rowRect.top + rowRect.height / 2;
    const maxDy = Math.max(32, rowRect.height / 2 + 12);

    const checkPointHit = (btn) => {
      const r = btn.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      if (cx < 0 || cy < 0 || cx >= window.innerWidth || cy >= window.innerHeight) return false;
      const hit = document.elementFromPoint(cx, cy);
      return Boolean(hit && (hit === btn || btn.contains(hit) || hit.contains(btn)));
    };

    // Cách 1: nút nằm trong chính dòng gốc và không bị che
    const inlineBtns = Array.from(row.querySelectorAll('button, [role="button"]')).filter((b) => {
      if (!isVisible(b)) return false;
      return _na(b.textContent) === 'de cu';
    });
    for (const btn of inlineBtns) {
      if (checkPointHit(btn)) {
        const r = btn.getBoundingClientRect();
        return {
          ok: !isBtnDisabled(btn),
          disabled: isBtnDisabled(btn),
          rect: { left: r.left, top: r.top, width: r.width, height: r.height },
          reason: isBtnDisabled(btn) ? 'Nút Đề cử đang bị khoá.' : ''
        };
      }
    }

    // Cách 2: tìm nút "Đề cử" trên overlay fixed-right có tâm Y khớp với dòng gốc
    const allBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter((b) => {
      if (!isVisible(b)) return false;
      return _na(b.textContent) === 'de cu';
    });
    const matched = [];
    for (const btn of allBtns) {
      const r = btn.getBoundingClientRect();
      const dy = Math.abs(r.top + r.height / 2 - rowCenterY);
      if (dy <= maxDy) {
        matched.push({
          btn,
          rect: r,
          dy,
          inOverlay: isInFixedOverlay(btn),
          hit: checkPointHit(btn)
        });
      }
    }
    if (matched.length === 0) {
      return { ok: false, disabled: false, rect: null, reason: 'Không tìm thấy nút "Đề cử" khớp với dòng phân loại.' };
    }
    matched.sort((a, b) => {
      if (a.hit !== b.hit) return a.hit ? -1 : 1;
      if (a.inOverlay !== b.inOverlay) return a.inOverlay ? -1 : 1;
      return a.dy - b.dy;
    });
    const pick = matched[0];
    const disabled = isBtnDisabled(pick.btn);
    return {
      ok: !disabled,
      disabled,
      rect: { left: pick.rect.left, top: pick.rect.top, width: pick.rect.width, height: pick.rect.height },
      reason: disabled ? 'Nút Đề cử đang bị khoá.' : ''
    };
  })()`;
}

const SCRIPT_CHECK_CONFIRM_MODAL = `(() => {
  const _na = (s) => {
    const nf = (s || '').replace(/\\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    try {
      const st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0)) return false;
    } catch {}
    return true;
  };
  const modals = Array.from(
    document.querySelectorAll('[role="dialog"], [aria-modal="true"], [class*="modal__box"], [class*="modal-content"], [class*="eds-modal__container"]')
  ).filter(isVisible);

  for (const modal of modals) {
    const t = _na(modal.textContent || '');
    // Tuyệt đối không đụng vào modal Điều khoản - Điều kiện (đã có TermsModalWatcher riêng)
    if (t.includes('dieu khoan') && t.includes('dieu kien')) continue;
    const btns = Array.from(modal.querySelectorAll('button, [role="button"]')).filter((b) => {
      if (!isVisible(b)) return false;
      if (b.disabled === true || b.getAttribute('aria-disabled') === 'true') return false;
      const cls = String(b.className || '').toLowerCase();
      if (cls.includes('disabled')) return false;
      return true;
    });
    for (const b of btns) {
      const bt = _na(b.textContent);
      if (bt === 'xac nhan' || bt === 'dong y' || bt === 'de cu' || bt === 'ok' || bt === 'confirm') {
        const r = b.getBoundingClientRect();
        return {
          found: true,
          rect: { left: r.left, top: r.top, width: r.width, height: r.height }
        };
      }
    }
  }
  return { found: false, rect: null };
})()`;

const SCRIPT_READ_TOAST_AND_STATE = `(() => {
  const _na = (s) => {
    const nf = (s || '').replace(/\\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    try {
      const st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0)) return false;
    } catch {}
    return true;
  };
  const isLoadingVisible = () => {
    const sels = [
      '.eds-loading',
      '.eds-spin',
      '.eds-table__loading',
      '.shopee-loading',
      '[class*="loading-mask"]',
      '[class*="spin-nested-loading"] > [class*="spin"]',
      '[class*="table-loading"]',
      '[aria-busy="true"]'
    ];
    for (const sel of sels) {
      for (const el of document.querySelectorAll(sel)) {
        if (!isVisible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.width >= 16 && r.height >= 16) return true;
      }
    }
    return false;
  };

  let okToast = null;
  let errToast = null;
  const toastNodes = document.querySelectorAll(
    '.eds-toast, .eds-message, .shopee-toast, [class*="toast__content"], [class*="message__content"], [role="alert"]'
  );
  for (const el of toastNodes) {
    if (!isVisible(el)) continue;
    const raw = (el.textContent || '').replace(/\\s+/g, ' ').trim();
    if (!raw || raw.length > 220) continue;
    const n = _na(raw);
    const cls = String(el.className || '').toLowerCase();
    if (cls.includes('error') || cls.includes('fail') || n.includes('that bai') || n.includes('khong the') || n.includes('loi')) {
      if (!errToast) errToast = raw;
    } else if (cls.includes('success') || n.includes('thanh cong')) {
      if (!okToast) okToast = raw;
    }
  }

  const modelMatches = (document.body ? document.body.innerText : '').match(/m[ãa]\\s*s[ảa]n\\s*ph[ẩa]m\\s*:?\\s*\\d+/gi) || [];
  const inputs = Array.from(document.querySelectorAll('input')).filter((inp) => {
    if (!isVisible(inp)) return false;
    const t = String(inp.getAttribute('type') || inp.type || 'text').toLowerCase();
    return t !== 'checkbox' && t !== 'radio' && t !== 'hidden' && t !== 'file' && t !== 'search';
  });
  const sig = [
    modelMatches.join(','),
    inputs.slice(0, 30).map((i) => i.value || '').join('|')
  ].join('::');

  return { loading: isLoadingVisible(), okToast, errToast, signature: sig };
})()`;

const SCRIPT_SCROLL_AND_LOCATE_NEXT_PAGE = `(() => {
  const _na = (s) => {
    const nf = (s || '').replace(/\\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const isVisible = (el) => {
    if (!el || typeof el.getBoundingClientRect !== 'function') return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    try {
      const st = window.getComputedStyle(el);
      if (st && (st.display === 'none' || st.visibility === 'hidden' || parseFloat(st.opacity || '1') === 0)) return false;
    } catch {}
    return true;
  };
  const isBtnDisabled = (el) => {
    if (!el) return true;
    if (el.disabled === true) return true;
    if (el.getAttribute && el.getAttribute('aria-disabled') === 'true') return true;
    const cls = String(el.className || '').toLowerCase();
    if (cls.includes('disabled')) return true;
    try {
      const st = window.getComputedStyle(el);
      if (st && st.pointerEvents === 'none') return true;
    } catch {}
    return false;
  };
  for (const el of document.querySelectorAll('button, a, li, [role="button"]')) {
    if (!isVisible(el)) continue;
    const t = _na(el.textContent);
    if (t !== 'tiep theo' && t !== 'next') continue;
    try { el.scrollIntoView({ block: 'center', behavior: 'instant' }); } catch {
      try { el.scrollIntoView({ block: 'center' }); } catch {}
    }
    const r = el.getBoundingClientRect();
    return {
      found: true,
      disabled: isBtnDisabled(el),
      rect: { left: r.left, top: r.top, width: r.width, height: r.height }
    };
  }
  return { found: false, disabled: true, rect: null };
})()`;

// ═════════════ Pure Testable Engine ═════════════

export interface ExecutePriceAuctionOptions {
  input: PmPriceAuctionRunInput;
  openShop: (target: PmPriceAuctionShopTargetInput) => Promise<FlowActionResult>;
  verifyShopId: (
    tabId: string,
    expectedShopId?: number
  ) => Promise<{ ok: boolean; shopId?: number | null; needsHuman?: boolean; error?: string }>;
  createPageIo: (tabId: string) => Promise<{
    io: PriceAuctionPageIo;
    dispose: () => void;
  } | null>;
  closeOrReturnShop: (opts: {
    tabId: string;
    sameTab: boolean;
    keepForHuman?: boolean;
    signal?: AbortSignal;
  }) => Promise<void>;
  closeExtraTab?: (tabId: string) => void;
  onStatusChange: (status: PmPriceAuctionRunStatusDto) => void;
  onLog: (level: LogLevel, source: string, message: string) => void;
  signal: AbortSignal;
  timings?: Partial<PriceAuctionTimings>;
}

function summarizeNominateText(shop: PmPriceAuctionShopProgressDto): string {
  const parts: string[] = [];
  if (shop.homeAuctionCount !== null) {
    parts.push(`Trang chủ: ${shop.homeAuctionCount} SP`);
  }
  parts.push(`Đã đề cử: ${shop.nominatedProducts}`);
  if (shop.failedProducts > 0) parts.push(`Lỗi: ${shop.failedProducts}`);
  if (shop.pagesVisited > 1) parts.push(`${shop.pagesVisited} trang`);
  return parts.join(' · ');
}

export async function executePriceAuctionMultiShop(
  opts: ExecutePriceAuctionOptions
): Promise<PmPriceAuctionRunStatusDto> {
  const {
    input,
    openShop,
    verifyShopId,
    createPageIo,
    closeOrReturnShop,
    closeExtraTab,
    onStatusChange,
    onLog,
    signal
  } = opts;
  const t: PriceAuctionTimings = {
    ...DEFAULT_PRICE_AUCTION_TIMINGS,
    ...(opts.timings ?? {})
  };
  const maxProductsPerShop =
    input.maxProductsPerShop != null && Number.isFinite(input.maxProductsPerShop) && input.maxProductsPerShop > 0
      ? Math.floor(input.maxProductsPerShop)
      : 0;
  const delayAfterNominateMs =
    input.delayAfterNominateMs != null && Number.isFinite(input.delayAfterNominateMs) && input.delayAfterNominateMs >= 0
      ? Math.floor(input.delayAfterNominateMs)
      : DEFAULT_DELAY_AFTER_NOMINATE_MS;

  const targets = Array.isArray(input.targets) ? input.targets : [];
  const runId = randomUUID();
  const shops: PmPriceAuctionShopProgressDto[] = targets.map((tgt) => ({
    profileId: tgt.profileId ?? input.profileId,
    profileName: tgt.profileName,
    discoveredShopId: tgt.discoveredShopId,
    rowKey: tgt.rowKey,
    shopId: tgt.shopId ?? null,
    label: tgt.label,
    status: 'pending',
    stepLabel: 'Chờ',
    homeAuctionCount: null,
    nominatedProducts: 0,
    failedProducts: 0,
    skippedProducts: 0,
    pagesVisited: 0,
    summary: '',
    errorLines: []
  }));

  const state: PmPriceAuctionRunStatusDto = {
    ...createIdlePriceAuctionStatus(),
    running: true,
    runId,
    profileId: input.profileId,
    totalShops: targets.length,
    phaseText:
      targets.length > 0
        ? `Chuẩn bị tham gia Đấu Giá Rẻ Vô Địch cho ${targets.length} shop...`
        : 'Chưa chọn shop nào.',
    message:
      targets.length > 0
        ? `Chuẩn bị tham gia Đấu Giá Rẻ Vô Địch cho ${targets.length} shop...`
        : 'Chưa chọn shop nào.',
    shops
  };

  const emit = () => {
    state.completedShops = shops.filter((s) => s.status === 'done').length;
    state.skippedShops = shops.filter((s) => s.status === 'skipped').length;
    state.failedShops = shops.filter((s) => s.status === 'failed').length;
    state.totalNominated = shops.reduce((acc, s) => acc + s.nominatedProducts, 0);
    state.totalFailed = shops.reduce((acc, s) => acc + s.failedProducts, 0);
    state.errorLines = shops.flatMap((s) => s.errorLines.map((ln) => `[${s.label}] ${ln}`));
    onStatusChange(cloneStatus(state));
  };

  if (targets.length === 0) {
    state.ok = false;
    state.running = false;
    state.summaryText = 'Chưa chọn shop nào để tham gia Đấu Giá Rẻ Vô Địch.';
    state.message = state.summaryText;
    state.phaseText = state.summaryText;
    emit();
    return cloneStatus(state);
  }

  emit();

  let anyNeedsHuman = false;
  let stopReason: string | null = null;

  for (let i = 0; i < targets.length; i++) {
    if (signal.aborted) {
      stopReason = 'Đã dừng bởi người dùng.';
      break;
    }

    const target = targets[i];
    const shopRow = shops[i];
    state.currentShopIndex = i + 1;
    state.currentProductName = '';
    shopRow.status = 'running';
    shopRow.stepLabel = 'Đang mở shop';
    state.phaseText = `[${i + 1}/${targets.length}] ${target.label}: Đang mở shop...`;
    state.message = state.phaseText;
    emit();

    let openedTabId: string | null = null;
    let openedSameTab = false;
    let extraTabId: string | null = null;
    let keepForHuman = false;
    let activePageHandle: { io: PriceAuctionPageIo; dispose: () => void } | null = null;

    const releasePageHandle = () => {
      if (activePageHandle) {
        try {
          activePageHandle.dispose();
        } catch {
          // ignore dispose error
        }
        activePageHandle = null;
      }
    };

    try {
      const openRes = await openShop(target);
      if (signal.aborted) {
        shopRow.status = 'skipped';
        shopRow.stepLabel = 'Đã dừng';
        shopRow.summary = 'Đã dừng bởi người dùng.';
        stopReason = shopRow.summary;
        emit();
        break;
      }

      if (!openRes.ok || !openRes.tabId) {
        const msg = openRes.message || 'Không mở được shop.';
        shopRow.status = 'failed';
        shopRow.stepLabel = openRes.needsHuman ? 'Cần thao tác' : 'Lỗi mở shop';
        shopRow.summary = msg;
        shopRow.errorLines.push(msg);
        onLog(openRes.needsHuman ? 'warn' : 'error', 'price-auction', `[${target.label}] ${msg}`);
        if (openRes.needsHuman) {
          anyNeedsHuman = true;
          keepForHuman = true;
          if (openRes.tabId) openedTabId = openRes.tabId;
          stopReason = msg;
          emit();
          break;
        }
        emit();
        continue;
      }

      openedTabId = openRes.tabId;
      openedSameTab = Boolean(openRes.sameTab);

      const expectedShopId =
        target.shopId && target.shopId > 0
          ? target.shopId
          : /^\d+$/.test(target.rowKey)
            ? Number(target.rowKey)
            : undefined;
      const verified = await verifyShopId(openedTabId, expectedShopId);
      if (!verified.ok) {
        const msg = verified.error || 'Không xác nhận được shop.';
        shopRow.status = 'failed';
        shopRow.stepLabel = verified.needsHuman ? 'Cần thao tác' : 'Sai shop';
        shopRow.summary = msg;
        shopRow.errorLines.push(msg);
        onLog(verified.needsHuman ? 'warn' : 'error', 'price-auction', `[${target.label}] ${msg}`);
        if (verified.needsHuman) {
          anyNeedsHuman = true;
          keepForHuman = true;
          stopReason = msg;
          emit();
          break;
        }
        emit();
        continue;
      }
      if (verified.shopId) {
        shopRow.shopId = verified.shopId;
      }

      activePageHandle = await createPageIo(openedTabId);
      if (!activePageHandle) {
        shopRow.status = 'failed';
        shopRow.stepLabel = 'Lỗi tab';
        shopRow.summary = 'Không gắn được điều khiển vào tab shop.';
        shopRow.errorLines.push(shopRow.summary);
        emit();
        continue;
      }
      let io = activePageHandle.io;

      // Bước 1: vào trang chủ shop
      shopRow.stepLabel = 'Vào trang chủ';
      state.phaseText = `[${i + 1}/${targets.length}] ${target.label}: Đang kiểm tra mục Đấu Giá Rẻ Vô Địch trên trang chủ...`;
      state.message = state.phaseText;
      emit();

      const navHome = await io.navigateHome(signal);
      if (!navHome.ok) {
        const msg = navHome.reason || 'Không mở được trang chủ Kênh Người bán.';
        shopRow.status = 'failed';
        shopRow.stepLabel = navHome.needsHuman ? 'Cần thao tác' : 'Lỗi trang chủ';
        shopRow.summary = msg;
        shopRow.errorLines.push(msg);
        if (navHome.needsHuman) {
          anyNeedsHuman = true;
          keepForHuman = true;
          stopReason = msg;
          emit();
          break;
        }
        emit();
        continue;
      }

      // Bước 2: chờ khối to-do tải xong và đọc số SP "Tham gia Đấu Giá Rẻ Vô Địch"
      const homeDeadline = Date.now() + t.homeWaitMs;
      let homeReadyAt: number | null = null;
      let homeCheck: HomeAuctionInspection = {
        homeReady: false,
        found: false,
        count: 0,
        rawText: '',
        clickRect: null
      };

      while (Date.now() < homeDeadline) {
        if (signal.aborted) break;
        if (io.isDestroyed()) break;
        homeCheck = await io.inspectHomeAuction();
        if (homeCheck.found) break;
        if (homeCheck.homeReady) {
          if (homeReadyAt === null) {
            homeReadyAt = Date.now();
          } else if (Date.now() - homeReadyAt >= t.homeGraceAfterReadyMs) {
            break;
          }
        }
        await io.waitMs(t.pollMs, signal);
      }

      if (signal.aborted) {
        shopRow.status = 'skipped';
        shopRow.stepLabel = 'Đã dừng';
        shopRow.summary = 'Đã dừng bởi người dùng.';
        stopReason = shopRow.summary;
        emit();
        break;
      }

      shopRow.homeAuctionCount = homeCheck.found ? homeCheck.count : 0;

      if (!homeCheck.found || homeCheck.count <= 0) {
        shopRow.status = 'skipped';
        shopRow.stepLabel = 'Không có SP';
        shopRow.summary = !homeCheck.found
          ? 'Không xuất hiện mục "Tham gia Đấu Giá Rẻ Vô Địch" trên trang chủ — bỏ qua shop.'
          : 'Số SP đấu giá = 0 — bỏ qua shop.';
        onLog('info', 'price-auction', `[${target.label}] ${shopRow.summary}`);
        emit();
        continue;
      }

      // Bước 3: click vào số SP tham gia đấu giá
      shopRow.stepLabel = `Mở trang (${homeCheck.count} SP)`;
      state.phaseText = `[${i + 1}/${targets.length}] ${target.label}: Phát hiện ${homeCheck.count} SP — đang mở trang đấu giá...`;
      state.message = state.phaseText;
      emit();

      const clickCardRes = await io.clickHomeAuctionCard(signal);
      if (!clickCardRes.ok) {
        const msg = clickCardRes.reason || 'Không click được vào mục "Tham gia Đấu Giá Rẻ Vô Địch".';
        shopRow.status = 'failed';
        shopRow.stepLabel = clickCardRes.needsHuman ? 'Cần thao tác' : 'Lỗi click';
        shopRow.summary = msg;
        shopRow.errorLines.push(msg);
        onLog(clickCardRes.needsHuman ? 'warn' : 'error', 'price-auction', `[${target.label}] ${msg}`);
        if (clickCardRes.needsHuman) {
          anyNeedsHuman = true;
          keepForHuman = true;
          stopReason = msg;
          emit();
          break;
        }
        emit();
        continue;
      }

      // Nếu click mở tab popup mới thì chuyển io sang tab mới
      if (clickCardRes.openedTabId && clickCardRes.openedTabId !== openedTabId) {
        extraTabId = clickCardRes.openedTabId;
        releasePageHandle();
        activePageHandle = await createPageIo(extraTabId);
        if (!activePageHandle) {
          shopRow.status = 'failed';
          shopRow.stepLabel = 'Lỗi tab';
          shopRow.summary = 'Không gắn được điều khiển vào tab Đấu Giá mới mở.';
          shopRow.errorLines.push(shopRow.summary);
          emit();
          continue;
        }
        io = activePageHandle.io;
      }

      // Chờ trang "Chi tiết đề cử" tải xong
      const pageDeadline = Date.now() + t.auctionPageWaitMs;
      let pageReady = false;
      while (Date.now() < pageDeadline) {
        if (signal.aborted) break;
        if (io.isDestroyed()) break;
        const pageState = await io.inspectAuctionPage();
        if (pageState.ready && !pageState.loading) {
          pageReady = true;
          break;
        }
        await io.waitMs(t.pollMs, signal);
      }

      if (signal.aborted) {
        shopRow.status = 'skipped';
        shopRow.stepLabel = 'Đã dừng';
        shopRow.summary = 'Đã dừng bởi người dùng.';
        stopReason = shopRow.summary;
        emit();
        break;
      }

      if (!pageReady) {
        const msg = 'Trang Chi tiết đề cử Rẻ Vô Địch không tải xong kịp thời gian.';
        shopRow.status = 'failed';
        shopRow.stepLabel = 'Quá thời gian';
        shopRow.summary = msg;
        shopRow.errorLines.push(msg);
        onLog('warn', 'price-auction', `[${target.label}] ${msg}`);
        emit();
        continue;
      }

      // Bước 4: duyệt từng sản phẩm qua các trang
      const processedProductKeys = new Set<string>();
      const failedProductKeys = new Set<string>();
      const expandedProductKeys = new Set<string>();
      let pageNum = 1;
      shopRow.pagesVisited = 1;
      let hitLimit = false;
      let emptyRetries = 0;

      while (!signal.aborted) {
        if (maxProductsPerShop > 0 && shopRow.nominatedProducts >= maxProductsPerShop) {
          hitLimit = true;
          break;
        }

        const scan = await io.scanAuctionProducts();
        if (scan.loading) {
          await io.waitMs(t.pollMs, signal);
          continue;
        }

        if (scan.products.length === 0) {
          if (scan.isEmpty) break;
          emptyRetries += 1;
          if (emptyRetries >= 5) break;
          await io.waitMs(t.pollMs, signal);
          continue;
        }
        emptyRetries = 0;

        // Chọn sản phẩm đầu tiên chưa xử lý trên trang hiện tại
        let nextProduct = scan.products.find(
          (p) => !processedProductKeys.has(p.productKey) && !failedProductKeys.has(p.productKey)
        );

        if (!nextProduct) {
          // Hết SP chưa xử lý trên trang hiện tại -> thử chuyển sang trang tiếp theo
          if (scan.hasNextPage && !scan.nextPageDisabled) {
            shopRow.stepLabel = `Sang trang ${pageNum + 1}`;
            state.phaseText = `[${i + 1}/${targets.length}] ${target.label}: Đang chuyển sang trang ${pageNum + 1}...`;
            state.message = state.phaseText;
            emit();

            const nextRes = await io.clickNextPage(
              {
                prevSignature: scan.signature,
                waitMs: t.nextPageWaitMs,
                pollMs: t.pollMs
              },
              signal
            );
            if (!nextRes.ok) {
              if (nextRes.needsHuman) {
                anyNeedsHuman = true;
                keepForHuman = true;
                stopReason = nextRes.reason || 'Cần thao tác thủ công.';
                shopRow.errorLines.push(stopReason);
              }
              break;
            }
            pageNum += 1;
            shopRow.pagesVisited = pageNum;
            await io.waitMs(t.afterActionMs, signal);
            continue;
          }
          break;
        }

        const productLabel =
          nextProduct.title ||
          nextProduct.parentItemId ||
          nextProduct.productKey;
        state.currentProductName = productLabel;

        // Nếu SP có nhiều phân loại đang thu gọn -> bấm "Xem tất cả" trước
        if (nextProduct.canExpand && !expandedProductKeys.has(nextProduct.productKey)) {
          const prevVarCount = nextProduct.variations.length;
          shopRow.stepLabel = `Mở phân loại`;
          state.phaseText = `[${i + 1}/${targets.length}] ${target.label}: Đang mở tất cả phân loại cho "${productLabel}"...`;
          state.message = state.phaseText;
          emit();

          const expRes = await io.clickExpandProduct(nextProduct.groupIndex, signal);
          expandedProductKeys.add(nextProduct.productKey);
          if (!expRes.ok) {
            onLog(
              'warn',
              'price-auction',
              `[${target.label}] Không bấm được "Xem tất cả" cho "${productLabel}": ${expRes.reason || 'lỗi không rõ'}`
            );
            if (expRes.needsHuman) {
              anyNeedsHuman = true;
              keepForHuman = true;
              stopReason = expRes.reason || 'Cần thao tác thủ công.';
              shopRow.errorLines.push(stopReason);
              break;
            }
          } else {
            const expDeadline = Date.now() + t.expandWaitMs;
            while (Date.now() < expDeadline) {
              if (signal.aborted) break;
              await io.waitMs(t.pollMs, signal);
              const rescan = await io.scanAuctionProducts();
              const updated = rescan.products.find((p) => p.productKey === nextProduct!.productKey);
              if (!updated) break;
              if (updated.isExpanded || !updated.canExpand || updated.variations.length > prevVarCount) {
                nextProduct = updated;
                break;
              }
            }
            if (signal.aborted) break;
          }
        }

        // Quét lại nếu trước đó chưa gán variation mới nhất
        if (nextProduct.variations.length === 0) {
          const rescanEmpty = await io.scanAuctionProducts();
          const refound = rescanEmpty.products.find((p) => p.productKey === nextProduct!.productKey);
          if (refound) {
            nextProduct = refound;
          }
        }

        const bestVar = pickBestVariationForAuction(nextProduct.variations);
        if (!bestVar) {
          shopRow.skippedProducts += 1;
          processedProductKeys.add(nextProduct.productKey);
          onLog(
            'warn',
            'price-auction',
            `[${target.label}] Bỏ qua "${productLabel}": không có phân loại hợp lệ có giá đề cử tối thiểu.`
          );
          emit();
          continue;
        }

        shopRow.stepLabel = `Đề cử (${shopRow.nominatedProducts + 1})`;
        state.phaseText = `[${i + 1}/${targets.length}] ${target.label}: Đề cử "${productLabel}" (phân loại giá tối thiểu cao nhất: ${formatPriceVnd(bestVar.minPrice)})...`;
        state.message = state.phaseText;
        emit();

        const nomRes = await io.clickNominateVariation(
          bestVar.rowTag,
          {
            prevSignature: scan.signature,
            confirmModalWaitMs: t.confirmModalWaitMs,
            reloadWaitMs: t.reloadWaitMs,
            pollMs: t.pollMs
          },
          signal
        );

        if (signal.aborted) {
          stopReason = 'Đã dừng bởi người dùng.';
          break;
        }

        if (!nomRes.ok) {
          failedProductKeys.add(nextProduct.productKey);
          shopRow.failedProducts += 1;
          const errMsg = nomRes.errorToast || nomRes.reason || `Đề cử thất bại: ${productLabel}`;
          shopRow.errorLines.push(`${productLabel}: ${errMsg}`);
          onLog('error', 'price-auction', `[${target.label}] ${productLabel}: ${errMsg}`);
          if (nomRes.needsHuman) {
            anyNeedsHuman = true;
            keepForHuman = true;
            stopReason = errMsg;
            emit();
            break;
          }
          emit();
          continue;
        }

        // Đánh dấu đã đề cử 1 phân loại của SP này -> không đề cử phân loại thứ 2 sau reload
        processedProductKeys.add(nextProduct.productKey);
        shopRow.nominatedProducts += 1;
        onLog(
          'success',
          'price-auction',
          `[${target.label}] Đã đề cử "${productLabel}"${bestVar.label && bestVar.label !== productLabel ? ` (${bestVar.label})` : ''} — Giá tối thiểu: ${formatPriceVnd(bestVar.minPrice)}.`
        );
        emit();

        if (delayAfterNominateMs > 0) {
          await io.waitMs(delayAfterNominateMs, signal);
        }
      }

      if (signal.aborted) {
        shopRow.stepLabel = 'Đã dừng';
        shopRow.summary = `${summarizeNominateText(shopRow)} · Đã dừng`;
        stopReason = 'Đã dừng bởi người dùng.';
        emit();
        break;
      }

      if (anyNeedsHuman && keepForHuman) {
        shopRow.status = 'failed';
        shopRow.stepLabel = 'Cần thao tác';
        shopRow.summary = stopReason || summarizeNominateText(shopRow);
        emit();
        break;
      }

      shopRow.status = shopRow.failedProducts > 0 && shopRow.nominatedProducts === 0 ? 'failed' : 'done';
      shopRow.stepLabel = hitLimit ? 'Đạt giới hạn' : 'Xong';
      shopRow.summary = `${summarizeNominateText(shopRow)}${hitLimit ? ` (đạt giới hạn ${maxProductsPerShop} SP)` : ''}`;
      onLog('success', 'price-auction', `[${target.label}] Hoàn tất: ${shopRow.summary}`);
      emit();
    } catch (err) {
      if (signal.aborted) {
        shopRow.stepLabel = 'Đã dừng';
        shopRow.summary = `${summarizeNominateText(shopRow)} · Đã dừng`;
        stopReason = 'Đã dừng bởi người dùng.';
        emit();
        break;
      }
      const msg = err instanceof Error ? err.message : String(err);
      const isHuman = isHumanAuthError(msg);
      shopRow.status = 'failed';
      shopRow.stepLabel = isHuman ? 'Cần thao tác' : 'Lỗi';
      shopRow.summary = msg;
      shopRow.errorLines.push(msg);
      onLog(isHuman ? 'warn' : 'error', 'price-auction', `[${target.label}] ${msg}`);
      if (isHuman) {
        anyNeedsHuman = true;
        keepForHuman = true;
        stopReason = msg;
        emit();
        break;
      }
      emit();
    } finally {
      releasePageHandle();
      if (extraTabId && !keepForHuman && closeExtraTab) {
        try {
          closeExtraTab(extraTabId);
        } catch {
          // ignore close error
        }
      }
      if (openedTabId) {
        await closeOrReturnShop({
          tabId: openedTabId,
          sameTab: openedSameTab,
          keepForHuman,
          signal
        }).catch(() => undefined);
      }
    }
  }

  // Đánh dấu các shop chưa chạy khi dừng giữa chừng
  if (stopReason) {
    for (const s of shops) {
      if (s.status === 'pending') {
        s.status = 'skipped';
        s.stepLabel = 'Chưa chạy';
        s.summary = 'Đã dừng trước khi tới lượt.';
      }
    }
  }

  state.running = false;
  state.currentProductName = '';
  state.needsHuman = anyNeedsHuman;
  emit();

  const headline = stopReason
    ? `Đã dừng Đấu Giá Rẻ Vô Địch: ${state.completedShops} xong / ${state.skippedShops} bỏ qua / ${state.failedShops} lỗi · ${state.totalNominated} SP đã đề cử (${stopReason})`
    : `Hoàn tất Đấu Giá Rẻ Vô Địch: ${state.completedShops} xong / ${state.skippedShops} bỏ qua / ${state.failedShops} lỗi · ${state.totalNominated} SP đã đề cử.`;

  state.ok = !signal.aborted && !anyNeedsHuman && state.failedShops === 0;
  state.phaseText = headline;
  state.message = headline;
  state.summaryText = [
    headline,
    ...shops.map((s) => `• ${s.label}: ${s.summary || s.stepLabel}`)
  ].join('\n');
  emit();
  return cloneStatus(state);
}

// ═════════════ Electron WebContents Adapter ═════════════

async function clickRectCenter(wc: WebContents, rect: DomRect): Promise<void> {
  const cx = Math.round(rect.left + rect.width / 2);
  const cy = Math.round(rect.top + rect.height / 2);
  await trustedClick(wc, cx, cy);
}

export function createWebContentsPriceAuctionPageIo(
  wc: WebContents,
  tabManager: TabManager,
  tabId: string,
  profile?: Pick<BrowserProfileDto, 'id' | 'lane'>
): PriceAuctionPageIo {
  const exec = async <T>(script: string): Promise<T> => {
    if (wc.isDestroyed()) throw new Error('Tab shop đã đóng.');
    return (await wc.executeJavaScript(script, true)) as T;
  };
  const resolveOwner = (): Pick<BrowserProfileDto, 'id' | 'lane'> | null => {
    if (profile) return profile;
    const tab = tabManager.getTab(tabId);
    return tab ? { id: tab.profile.id, lane: tab.profile.lane } : null;
  };

  return {
    getUrl: () => (wc.isDestroyed() ? '' : wc.getURL()),
    isDestroyed: () => wc.isDestroyed(),
    waitMs: (ms, signal) => sleepOrReject(ms, signal),
    navigateHome: async (signal) => {
      if (wc.isDestroyed()) return { ok: false, reason: 'Tab shop đã đóng.' };
      const curUrl = wc.getURL();
      const alert0 = classifyShopeeTabAlert(curUrl);
      if (alert0) {
        tabManager.activateTab(tabId);
        return { ok: false, needsHuman: true, reason: alertMessage(alert0) };
      }

      const isAlreadyHome = (() => {
        try {
          const parsed = new URL(curUrl);
          return (
            parsed.hostname === 'banhang.shopee.vn' &&
            (parsed.pathname === '/' || parsed.pathname === '')
          );
        } catch {
          return false;
        }
      })();

      if (!isAlreadyHome) {
        await loadUrlSafe(wc, SELLER_HOME_URL, { timeoutMs: 25_000, signal });
        await tabManager.waitForTabFinishLoad(tabId, 25_000, signal).catch(() => undefined);
      }

      const alert1 = classifyShopeeTabAlert(wc.isDestroyed() ? '' : wc.getURL());
      if (alert1) {
        tabManager.activateTab(tabId);
        return { ok: false, needsHuman: true, reason: alertMessage(alert1) };
      }
      return { ok: true };
    },
    inspectHomeAuction: async () => {
      return await exec<HomeAuctionInspection>(SCRIPT_INSPECT_HOME_AUCTION);
    },
    clickHomeAuctionCard: async (signal) => {
      if (wc.isDestroyed()) return { ok: false, reason: 'Tab shop đã đóng.' };
      const info = await exec<HomeAuctionInspection>(SCRIPT_INSPECT_HOME_AUCTION);
      if (!info.found || !info.clickRect) {
        return {
          ok: false,
          reason: 'Không tìm thấy vị trí click của thẻ "Tham gia Đấu Giá Rẻ Vô Địch".'
        };
      }

      const owner = resolveOwner();
      const beforeTabIds = owner
        ? tabManager.getTabIdsForProfile(owner.id, owner.lane)
        : new Set(tabManager.listTabs().tabs.map((t) => t.id));
      const startUrl = wc.getURL();
      await clickRectCenter(wc, info.clickRect);

      const waitDeadline = Date.now() + 12_000;
      while (Date.now() < waitDeadline) {
        if (signal?.aborted) return { ok: false, reason: 'Đã dừng.' };
        const candidateIds = owner
          ? [...tabManager.getTabIdsForProfile(owner.id, owner.lane)].filter(
              (id) => !beforeTabIds.has(id)
            )
          : tabManager
              .listTabs()
              .tabs.map((t) => t.id)
              .filter((id) => !beforeTabIds.has(id));
        const newTabId =
          candidateIds.find((id) => tabManager.getTab(id)?.openerTabId === tabId) ??
          candidateIds[0] ??
          null;
        if (newTabId) {
          const newWc = tabManager.getWebContents(newTabId);
          if (newWc && !newWc.isDestroyed()) {
            const newAlert = classifyShopeeTabAlert(newWc.getURL());
            if (newAlert) {
              tabManager.activateTab(newTabId);
              return { ok: false, needsHuman: true, reason: alertMessage(newAlert) };
            }
          }
          await tabManager.waitForTabFinishLoad(newTabId, 15_000, signal).catch(() => undefined);
          return { ok: true, openedTabId: newTabId };
        }
        if (wc.isDestroyed()) {
          return { ok: false, reason: 'Tab shop đã đóng sau khi click.' };
        }
        const curUrl = wc.getURL();
        const alert = classifyShopeeTabAlert(curUrl);
        if (alert) {
          tabManager.activateTab(tabId);
          return { ok: false, needsHuman: true, reason: alertMessage(alert) };
        }
        if (curUrl !== startUrl) {
          await tabManager.waitForTabFinishLoad(tabId, 15_000, signal).catch(() => undefined);
          return { ok: true, openedTabId: null };
        }
        await sleepOrReject(300, signal).catch(() => undefined);
      }

      // Có thể trang render dạng SPA không đổi URL sớm -> kiểm tra lại bằng inspectAuctionPage
      const checkAfter = await exec<AuctionPageInspection>(SCRIPT_INSPECT_AUCTION_PAGE).catch(
        () => null
      );
      if (checkAfter?.ready) {
        return { ok: true, openedTabId: null };
      }
      return {
        ok: false,
        reason: 'Đã click vào mục "Tham gia Đấu Giá Rẻ Vô Địch" nhưng không mở được trang danh sách sản phẩm.'
      };
    },
    inspectAuctionPage: async () => {
      return await exec<AuctionPageInspection>(SCRIPT_INSPECT_AUCTION_PAGE);
    },
    scanAuctionProducts: async () => {
      return await exec<AuctionScanResult>(SCRIPT_SCAN_AUCTION_PRODUCTS);
    },
    clickExpandProduct: async (groupIndex, signal) => {
      if (wc.isDestroyed()) return { ok: false, reason: 'Tab shop đã đóng.' };
      const rect = await exec<DomRect | null>(buildScriptLocateExpand(groupIndex));
      if (!rect) {
        return { ok: false, reason: 'Không tìm thấy nút "Xem tất cả".' };
      }
      await sleepOrReject(120, signal).catch(() => undefined);
      await clickRectCenter(wc, rect);
      return { ok: true };
    },
    clickNominateVariation: async (rowTag, opts, signal) => {
      if (wc.isDestroyed()) return { ok: false, reason: 'Tab shop đã đóng.' };
      const locate = await exec<{
        ok: boolean;
        disabled: boolean;
        rect: DomRect | null;
        reason: string;
      }>(buildScriptLocateNominateBtn(rowTag));

      if (!locate.ok || !locate.rect) {
        return { ok: false, reason: locate.reason || 'Không bấm được nút "Đề cử".' };
      }

      const startUrl = wc.getURL();
      await clickRectCenter(wc, locate.rect);

      // Kiểm tra ngắn xem có modal xác nhận không
      let sawConfirmModal = false;
      const confirmDeadline = Date.now() + Math.max(0, opts.confirmModalWaitMs);
      while (Date.now() < confirmDeadline) {
        if (signal?.aborted) return { ok: false, reason: 'Đã dừng.' };
        const modal = await exec<{ found: boolean; rect: DomRect | null }>(
          SCRIPT_CHECK_CONFIRM_MODAL
        ).catch(() => ({ found: false, rect: null }));
        if (modal.found && modal.rect) {
          sawConfirmModal = true;
          await clickRectCenter(wc, modal.rect);
          break;
        }
        const quick = await exec<{ loading: boolean; okToast: string | null; errToast: string | null; signature: string }>(
          SCRIPT_READ_TOAST_AND_STATE
        ).catch(() => null);
        if (quick?.loading || quick?.okToast || quick?.errToast) {
          break;
        }
        await sleepOrReject(200, signal).catch(() => undefined);
      }

      // Chờ trang / bảng reload sau khi đề cử
      let sawLoading = false;
      let sawChange = false;
      let okToast: string | null = null;
      let errToast: string | null = null;
      const reloadDeadline = Date.now() + Math.max(3_000, opts.reloadWaitMs);
      let settledAt: number | null = null;

      while (Date.now() < reloadDeadline) {
        if (signal?.aborted) return { ok: false, reason: 'Đã dừng.' };
        if (wc.isDestroyed()) return { ok: false, reason: 'Tab shop đã đóng.' };
        const curUrl = wc.getURL();
        const alert = classifyShopeeTabAlert(curUrl);
        if (alert) {
          tabManager.activateTab(tabId);
          return { ok: false, needsHuman: true, reason: alertMessage(alert) };
        }
        if (curUrl !== startUrl) {
          sawChange = true;
          await tabManager.waitForTabFinishLoad(tabId, 10_000, signal).catch(() => undefined);
        }

        const st = await exec<{
          loading: boolean;
          okToast: string | null;
          errToast: string | null;
          signature: string;
        }>(SCRIPT_READ_TOAST_AND_STATE).catch(() => null);

        if (st) {
          if (st.errToast) errToast = st.errToast;
          if (st.okToast) okToast = st.okToast;
          if (st.loading) {
            sawLoading = true;
            settledAt = null;
          } else {
            if (st.signature !== opts.prevSignature) {
              sawChange = true;
            }
            if ((sawLoading || sawChange || okToast) && !errToast) {
              if (settledAt === null) {
                settledAt = Date.now();
              } else if (Date.now() - settledAt >= 450) {
                break;
              }
            }
            if (errToast) {
              break;
            }
          }
        }
        await sleepOrReject(Math.max(200, opts.pollMs), signal).catch(() => undefined);
      }

      if (errToast && !okToast) {
        return {
          ok: false,
          sawConfirmModal,
          reloaded: sawLoading || sawChange,
          errorToast: errToast,
          reason: errToast
        };
      }

      return {
        ok: true,
        sawConfirmModal,
        reloaded: sawLoading || sawChange || Boolean(okToast)
      };
    },
    clickNextPage: async (opts, signal) => {
      if (wc.isDestroyed()) return { ok: false, reason: 'Tab shop đã đóng.' };
      const loc = await exec<{ found: boolean; disabled: boolean; rect: DomRect | null }>(
        SCRIPT_SCROLL_AND_LOCATE_NEXT_PAGE
      );
      if (!loc.found || loc.disabled || !loc.rect) {
        return { ok: false, reason: 'Không còn trang tiếp theo.' };
      }

      await clickRectCenter(wc, loc.rect);
      const deadline = Date.now() + Math.max(3_000, opts.waitMs);
      let sawLoading = false;
      while (Date.now() < deadline) {
        if (signal?.aborted) return { ok: false, reason: 'Đã dừng.' };
        if (wc.isDestroyed()) return { ok: false, reason: 'Tab shop đã đóng.' };
        const alert = classifyShopeeTabAlert(wc.getURL());
        if (alert) {
          tabManager.activateTab(tabId);
          return { ok: false, needsHuman: true, reason: alertMessage(alert) };
        }
        const rescan = await exec<AuctionScanResult>(SCRIPT_SCAN_AUCTION_PRODUCTS).catch(() => null);
        if (rescan) {
          if (rescan.loading) {
            sawLoading = true;
          } else if (rescan.signature !== opts.prevSignature || sawLoading) {
            return { ok: true };
          }
        }
        await sleepOrReject(Math.max(200, opts.pollMs), signal).catch(() => undefined);
      }
      return { ok: false, reason: 'Quá thời gian chờ tải trang tiếp theo.' };
    }
  };
}

export interface RunPriceAuctionMultiShopOptions {
  input: PmPriceAuctionRunInput;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  openShopFn: (rowKey: string) => Promise<FlowActionResult>;
  onStatusChange: (status: PmPriceAuctionRunStatusDto) => void;
  onLog: (level: LogLevel, source: string, message: string) => void;
  signal: AbortSignal;
}

export async function runPriceAuctionMultiShop(
  opts: RunPriceAuctionMultiShopOptions
): Promise<PmPriceAuctionRunStatusDto> {
  const { input, sessionManager, tabManager, profile, openShopFn, onStatusChange, onLog, signal } =
    opts;

  return executePriceAuctionMultiShop({
    input,
    signal,
    onStatusChange,
    onLog,
    openShop: (target) => openShopFn(target.rowKey),
    verifyShopId: async (tabId, expectedShopId) => {
      const wc = tabManager.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) {
        return { ok: false, error: 'Tab shop không tồn tại hoặc đã đóng.' };
      }
      const url = wc.getURL();
      const alert = classifyShopeeTabAlert(url);
      if (alert) {
        tabManager.activateTab(tabId);
        return { ok: false, needsHuman: true, error: alertMessage(alert) };
      }
      if (!isBanhangUrl(url)) {
        return { ok: false, error: `Tab không ở banhang.shopee.vn: ${url}` };
      }
      const info = await readShopInfoOnly(wc, sessionManager, profile.partitionKey, {
        expectedShopId,
        signal,
        onLog,
        logPrefix: `[${profile.name}] `
      });
      if (!info.ok) {
        const errText = info.error || `Không xác nhận được shop #${expectedShopId}`;
        const needsHuman = isHumanAuthError(errText);
        if (needsHuman) tabManager.activateTab(tabId);
        return {
          ok: false,
          shopId: info.shopId,
          needsHuman: needsHuman || undefined,
          error: errText
        };
      }
      return { ok: true, shopId: info.shopId };
    },
    createPageIo: async (tabId) => {
      const wc = tabManager.getWebContents(tabId);
      if (!wc || wc.isDestroyed()) return null;
      const releaseLease = await acquireTrustedDebuggerLease(wc);
      return {
        io: createWebContentsPriceAuctionPageIo(wc, tabManager, tabId, profile),
        dispose: () => {
          releaseLease();
        }
      };
    },
    closeExtraTab: (tabId) => {
      tabManager.closeTab(tabId);
    },
    closeOrReturnShop: async ({ tabId, sameTab, keepForHuman, signal: s }) => {
      await closeOrReturnShopTab({
        tabManager,
        profile,
        tabId,
        sameTab,
        keepForHuman,
        signal: s,
        returnUrl: getSellerReturnUrl(profile.loginType)
      });
    }
  });
}
