import type { Point } from './page-scripts';

// Port từ D:\Projects\shopee-tools\extensions\shopee-orders\{constants,page-funcs,page-funcs-returns,pager}.js
// Mọi page function PHẢI 100% tự chứa (khai báo helper cục bộ trong thân hàm) để execPageFn serialize an toàn.

export const ORDERS_URL = 'https://banhang.shopee.vn/portal/sale/order';
export const ORDER_DETAIL_PREFIX = 'https://banhang.shopee.vn/portal/sale/order/';
export const RETURNS_URL = 'https://banhang.shopee.vn/portal/sale/returnrefundcancel';
export const SHIPPING_SETTINGS_URL = 'https://banhang.shopee.vn/portal/all-settings/shipping';

export const MODAL_SUA_DIA_CHI = '^sua dia chi$';
export const MODAL_GIAO_DON_HANG = '^giao don hang$';
export const MODAL_THONG_TIN_CHI_TIET = '^thong tin chi tiet$';

export const MAX_ORDER_PAGES = 10;
export const MAX_ORDER_FINALS = 30;
export const MAX_ORDER_PRODUCTS = 20;
export const MAX_RETURN_ROWS = 200;
export const MAX_RETURN_PAGES = 10;
export const MAX_RETURN_HEAD_HTML = 4000;
export const MAX_PREPARE_PER_SHOP = 50;
export const MAX_REDOWNLOAD_PER_SHOP = 20;

export const RETURN_TAB_RE = 'don tra hang\\s*[\\/|.,-]?\\s*hoan tien';
export const SORT_NEWEST_RE = 'ngay yeu cau.*moi\\s*[-–]\\s*cu';
export const SORT_MENU_MARK_RE = 'ngay yeu cau';

export const NGHI_DO_LAI_PAGER_MS = 400;
export const SO_LAN_BAM_LAI_PAGER = 1;

export type PagerRetryState = 'doi' | 'dangTai' | 'chuaDoi';

export interface RawScrapedOrderItem {
  name: string;
  variation: string;
  amount: string;
  image: string;
}

export interface RawScrapedOrder {
  orderSn: string;
  shopeeOrderId: string;
  buyer: string;
  items: RawScrapedOrderItem[];
  totalText: string;
  payment: string;
  status: string;
  statusDesc: string;
  cancelReason: string;
  channel: string;
  carrier: string;
  tracking: string;
}

export interface RawScrapedProduct {
  stt: string;
  ten: string;
  phanLoai: string;
  sku: string;
  donGia: string;
  soLuong: string;
  thanhTien: string;
  anh: string;
  metaLa: string[];
  bicat?: boolean;
}

export interface FinalAmountDiag {
  coThe: boolean;
  theCoSo: boolean;
}

export interface ModalActionTarget extends Point {
  title: string;
  label: string;
}

export interface ReturnCaseTabResult {
  daDung: boolean;
  dangChon?: string;
  x?: number;
  y?: number;
}

export interface SortButtonLocation extends Point {
  tong: number;
}

export interface DropdownMenuCounts {
  sapXep: number;
  khac: number;
}

export interface RawScrapedReturnRow {
  shopeeOrderId: string;
  shopeeReturnId: string;
  laTraHang: boolean;
  headHtml: string;
  returnCode: string;
  orderSn: string;
  status: string;
  buyerName: string;
  reason: string;
  dateText: string;
}

export interface ReturnPageDiag {
  url: string;
  title: string;
  coOTong: boolean;
  textOTong: string;
  soDong: number;
  coTabWrapper: boolean;
}

export interface AddressEditInfo {
  found: boolean;
  hasTag: boolean;
  hasEdit: boolean;
  x: number;
  y: number;
}

export interface OtherAddressEditInfo {
  found: boolean;
  hasEdit: boolean;
  x: number;
  y: number;
}

export interface ModalElementLocation extends Point {
  selected: boolean;
}

export interface CheckboxCountResult {
  total: number;
  done: number;
}

export type PrepareOrderResult =
  | { x: number; y: number; orderCode: string; thieuMa?: false }
  | { thieuMa: true; x?: undefined; y?: undefined; orderCode?: undefined };

export interface PrintInCardResult {
  found: boolean;
  hasPrint: boolean;
  x: number;
  y: number;
}

// ===== Safe pager helpers (port từ pager.js) =====

export async function trangThaiTruocBamLai(
  readSignature: () => Promise<string>,
  sigTruoc: string
): Promise<PagerRetryState> {
  let sig = '';
  try {
    sig = (await readSignature()) || '';
  } catch {
    sig = '';
  }
  if (!sig || sig.indexOf('0|') === 0) return 'dangTai';
  return sig !== sigTruoc ? 'doi' : 'chuaDoi';
}

export async function timNutTrangSau(
  locateNext: () => Promise<Point | null>,
  sleepFn: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  retryDelayMs = NGHI_DO_LAI_PAGER_MS
): Promise<Point | null> {
  let nhip1: Point | null = null;
  try {
    nhip1 = await locateNext();
  } catch {
    nhip1 = null;
  }
  if (!nhip1) return null;
  await sleepFn(retryDelayMs);
  let nhip2: Point | null = null;
  try {
    nhip2 = await locateNext();
  } catch {
    nhip2 = null;
  }
  return nhip2 || nhip1;
}

// ===== Orders list & detail page scripts (port từ page-funcs.js) =====

export function pageReadToShip(): string | null {
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
  const items = document.querySelectorAll('.to-do-box-item');
  for (const item of items) {
    const desc = item.querySelector('.item-desc');
    if (!desc) continue;
    if (norm(desc.textContent).toLowerCase() === 'chờ lấy hàng') {
      const title = item.querySelector('.item-title');
      if (title) return norm(title.textContent);
    }
  }
  const fb = document.querySelector("a[href*='type=toship'][href*='to_process'] .item-title");
  if (fb) return norm(fb.textContent);
  return null;
}

export function pageOrderCount(): number {
  return document.querySelectorAll("a[data-testid='order-item']").length;
}

export function pageListSignature(): string {
  const cards = document.querySelectorAll("a[data-testid='order-item']");
  let first = '';
  if (cards.length) {
    const sn = cards[0].querySelector('.order-sn');
    first = sn ? (sn.textContent || '').replace(/\s+/g, ' ').trim() : '';
  }
  return `${cards.length}|${first}`;
}

export function pageScanOrders(): string {
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
  const cards = document.querySelectorAll("a[data-testid='order-item']");
  const out: RawScrapedOrder[] = [];
  for (const card of cards) {
    try {
      const snEl = card.querySelector('.order-sn');
      const snRaw = snEl ? norm(snEl.textContent) : '';
      const snTokens = snRaw.split(' ');
      const orderSn = snTokens.length ? snTokens[snTokens.length - 1] : '';

      let shopeeOrderId = '';
      const href = card.getAttribute('href') || '';
      const hm = href.match(/\/portal\/sale\/order\/(\d+)/);
      if (hm) shopeeOrderId = hm[1];

      const buyerEl = card.querySelector('.buyer-username');
      const buyer = buyerEl ? norm(buyerEl.textContent) : '';

      const items: RawScrapedOrderItem[] = [];
      for (const it of card.querySelectorAll('.item')) {
        try {
          const nameEl = it.querySelector('.item-name');
          const descEl = it.querySelector('.item-description');
          const amtEl = it.querySelector('.item-amount');
          const imgEl = it.querySelector('.item-image');
          const name = nameEl ? norm(nameEl.textContent) : '';
          let variation = descEl ? norm(descEl.textContent) : '';
          variation = variation.replace(/^Variation\s*:?\s*/i, '').trim();
          let amount = amtEl ? norm(amtEl.textContent) : '';
          amount = amount.replace(/^[x×]\s*/i, '').trim();
          let image = '';
          if (imgEl) image = imgEl.getAttribute('src') || imgEl.getAttribute('data-src') || '';
          items.push({ name, variation, amount, image });
        } catch {
          // item lạ — bỏ qua
        }
      }

      const totalEl = card.querySelector('.total-price');
      const totalText = totalEl ? norm(totalEl.textContent) : '';
      const payEl = card.querySelector('.payment-method');
      const payment = payEl ? norm(payEl.textContent) : '';

      const statusColEl = card.querySelector('.status-info-col');
      let status = '';
      if (statusColEl) {
        let stEl = statusColEl.querySelector('.status');
        if (!stEl) {
          for (const c of statusColEl.querySelectorAll('[class*=status]')) {
            const cls = typeof c.className === 'string' ? c.className : '';
            if (cls.indexOf('status-description') >= 0 || cls.indexOf('status-info-col') >= 0) continue;
            if (norm(c.textContent)) {
              stEl = c;
              break;
            }
          }
        }
        status = stEl ? norm(stEl.textContent) : '';
        if (!status) {
          for (const ch of statusColEl.children) {
            const t = norm(ch.textContent);
            if (t) {
              status = t;
              break;
            }
          }
        }
      }

      const sdescEl = card.querySelector('.status-description');
      const statusDesc = sdescEl ? norm(sdescEl.textContent) : '';

      let cancelReason = '';
      const statusCol = card.querySelector('.status-info-col') || card;
      for (const pop of statusCol.querySelectorAll('.eds-popover__content')) {
        const raw = pop.textContent || '';
        if (raw.indexOf('Lý do hủy') >= 0) {
          cancelReason = norm(raw).replace(/^.*?Lý do hủy\s*:?\s*/, '').trim();
          break;
        }
      }

      const channelEl = card.querySelector('.maksed-channel-name');
      const channel = channelEl ? norm(channelEl.textContent) : '';
      const carrierEl = card.querySelector('.fulfilment-channel-name');
      const carrier = carrierEl ? norm(carrierEl.textContent) : '';
      const trackEl = card.querySelector('.tracking-number');
      const tracking = trackEl ? norm(trackEl.textContent) : '';

      out.push({
        orderSn,
        shopeeOrderId,
        buyer,
        items,
        totalText,
        payment,
        status,
        statusDesc,
        cancelReason,
        channel,
        carrier,
        tracking
      });
    } catch {
      // card lạ — bỏ qua, không phá cả trang
    }
  }
  return JSON.stringify(out);
}

/**
 * Đọc text "Số tiền cuối cùng" trên TRANG CHI TIẾT đơn.
 * Ưu tiên 1: bảng doanh thu (.income-item) — clone label, strip svg/i/.eds-popover,
 * bắt buộc khớp CẢ "doanh thu" LẪN "uoc tinh", ưu tiên dòng .highlighted.
 * Ưu tiên 2: [type='FinalAmount'] .amount.
 * Ưu tiên 3: neo text đúng "Số tiền cuối cùng", lần tối đa 4 cấp cha tìm .amount.
 */
export function pageReadFinalAmount(): string {
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
  const boDau = (s: string | null | undefined) => {
    const nf = norm(s).toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };

  let theoBang = '';
  for (const item of document.querySelectorAll('.income-item')) {
    const labEl = item.querySelector('.income-label-text');
    const valEl = item.querySelector('.income-value');
    if (!labEl || !valEl) continue;
    let nhan: string;
    try {
      const clone = labEl.cloneNode(true) as Element;
      for (const rac of clone.querySelectorAll('svg, i, .eds-popover')) rac.remove();
      nhan = boDau(clone.textContent);
    } catch {
      nhan = boDau(labEl.textContent);
    }
    if (nhan.indexOf('doanh thu') < 0 || nhan.indexOf('uoc tinh') < 0) continue;
    const giaTri = norm(valEl.textContent);
    if (!giaTri) continue;
    if (item.classList && item.classList.contains('highlighted')) return giaTri;
    if (!theoBang) theoBang = giaTri;
  }
  if (theoBang) return theoBang;

  const card = document.querySelector("[type='FinalAmount']");
  if (card) {
    const amt = card.querySelector('.amount');
    if (amt) return norm(amt.textContent);
  }

  const nodes = document.querySelectorAll('div, span, p');
  for (const t of nodes) {
    if (norm(t.textContent) === 'Số tiền cuối cùng') {
      let p = t.parentElement;
      for (let up = 0; up < 4 && p; up++, p = p.parentElement) {
        const amt = p.querySelector('.amount');
        if (amt) return norm(amt.textContent);
      }
    }
  }
  return '';
}

export function pageChanDoanUocTinh(): FinalAmountDiag {
  const card = document.querySelector("[type='FinalAmount']");
  const amt = card ? card.querySelector('.amount') : null;
  return {
    coThe: !!card,
    theCoSo: !!(amt && (amt.textContent || '').replace(/\s+/g, ' ').trim())
  };
}

/**
 * Đọc DANH SÁCH SẢN PHẨM trên trang chi tiết đơn.
 * Loại .product-list-head, xét nhãn SKU TRƯỚC phân loại, ưu tiên .product-name[title]
 * và background-image của .product-image.
 */
export function pageReadOrderProducts(maxItems = 20): string {
  const norm = (s: string | null | undefined) => (s || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
  const tran = maxItems > 0 ? maxItems : 20;
  const rows = document.querySelectorAll('.product-list .product-list-item:not(.product-list-head)');
  const out: RawScrapedProduct[] = [];
  for (const row of rows) {
    if (out.length >= tran) {
      if (out.length) out[out.length - 1].bicat = true;
      break;
    }
    try {
      const txt = (sel: string) => {
        const el = row.querySelector(sel);
        return el ? norm(el.textContent) : '';
      };

      const nameEl = row.querySelector('.product-name');
      let ten = nameEl ? norm(nameEl.getAttribute('title')) : '';
      if (!ten && nameEl) ten = norm(nameEl.textContent);

      let phanLoai = '';
      let sku = '';
      const metaLa: string[] = [];
      for (const d of row.querySelectorAll('.product-meta > div')) {
        const raw = norm(d.textContent);
        if (!raw) continue;
        const ci = raw.indexOf(':');
        const nhan = (ci >= 0 ? raw.substring(0, ci) : raw).toLowerCase();
        const giaTri = ci >= 0 ? raw.substring(ci + 1).trim() : '';
        if (nhan.indexOf('sku') >= 0) {
          if (!sku) sku = giaTri;
        } else if (
          nhan.indexOf('phân loại') >= 0 ||
          nhan.indexOf('phan loai') >= 0 ||
          nhan.indexOf('variation') >= 0
        ) {
          if (!phanLoai) phanLoai = giaTri;
        } else {
          metaLa.push(raw);
        }
      }

      let anh = '';
      const imgEl = row.querySelector('.product-image') as HTMLElement | null;
      if (imgEl) {
        const bg = (imgEl.style && imgEl.style.backgroundImage) || '';
        const m = bg.match(/url\((['"]?)(.*?)\1\)/);
        if (m) anh = m[2];
      }

      out.push({
        stt: txt('.no'),
        ten,
        phanLoai,
        sku,
        donGia: txt('.price'),
        soLuong: txt('.qty'),
        thanhTien: txt('.subtotal'),
        anh,
        metaLa
      });
    } catch {
      // dòng lạ — bỏ qua, không phá cả đơn
    }
  }
  return JSON.stringify(out);
}

export function pageFindNextPage(): Point | null {
  const sels = [
    '.eds-pager button.eds-pager__button-next',
    'li.eds-pager__next button',
    "button[class*='next']",
    "[class*='pager'] button:last-of-type"
  ];
  for (const sel of sels) {
    let els: NodeListOf<Element>;
    try {
      els = document.querySelectorAll(sel);
    } catch {
      continue;
    }
    for (const el of els) {
      const r0 = el.getBoundingClientRect();
      if (!(r0.width > 0 && r0.height > 0)) continue;
      if ((el as HTMLButtonElement).disabled) continue;
      if (el.getAttribute('aria-disabled') === 'true') continue;
      const cls = (el.getAttribute('class') || '').toLowerCase();
      if (cls.split(/\s+/).some((c) => c.indexOf('disabled') >= 0)) continue;
      try {
        el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
      } catch {
        try {
          el.scrollIntoView({ block: 'center' });
        } catch {
          // ignore
        }
      }
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }
  }
  return null;
}

// ===== Blocking modal & tour dismissal scripts (port từ page-funcs.js) =====

export function pageLocateBlockingModalButton(exceptTitleReSrc = ''): ModalActionTarget | null {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const NHAN_DONG =
    /^(dong y|ok|xac nhan|da hieu|toi da hieu|toi biet roi|da biet|bo qua|de sau|dong|tiep tuc|hoan tat)$/;
  const SEL_NUT = ['.eds-modal__footer button', ".eds-modal__footer [role='button']", 'button', "[role='button']", 'a'];
  const SEL_X = ".eds-modal__close, .eds-icon-close, [aria-label='Close'], [class*='eds-modal__close']";

  let except: RegExp | null = null;
  if (exceptTitleReSrc) {
    try {
      except = new RegExp(exceptTitleReSrc);
    } catch {
      except = null;
    }
  }

  const toaDo = (el: Element, t: string): ModalActionTarget => {
    try {
      el.scrollIntoView({ block: 'center' });
    } catch {
      // ignore
    }
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      title: t || '',
      label: (_naLocal(el.textContent) || 'x').slice(0, 40)
    };
  };

  for (const box of document.querySelectorAll('.eds-modal__box, .on-boarding')) {
    const clsBox = typeof box.className === 'string' ? box.className : '';
    const laTour = clsBox.indexOf('on-boarding') >= 0;
    const rb = box.getBoundingClientRect();
    if (!laTour && !(rb.width > 0 && rb.height > 0)) continue;
    const titleEl = box.querySelector('.eds-modal__title') || box.querySelector('.title');
    const t = titleEl ? _naLocal(titleEl.textContent) : '';
    if (except && except.test(t)) continue;

    for (const sel of SEL_NUT) {
      let els: NodeListOf<Element>;
      try {
        els = box.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const el of els) {
        if ((el as HTMLButtonElement).disabled) continue;
        if (!NHAN_DONG.test(_naLocal(el.textContent))) continue;
        const r0 = el.getBoundingClientRect();
        if (!(r0.width > 0 && r0.height > 0)) continue;
        return toaDo(el, t);
      }
    }

    let nutX: Element | null = null;
    try {
      nutX = box.querySelector(SEL_X);
    } catch {
      nutX = null;
    }
    if (nutX) {
      const r0 = nutX.getBoundingClientRect();
      if (r0.width > 0 && r0.height > 0) return toaDo(nutX, t);
    }
  }
  return null;
}

export function pageLocateBlockingModalCheckbox(exceptTitleReSrc = ''): ModalActionTarget | null {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const NHAN_DONG =
    /^(dong y|ok|xac nhan|da hieu|toi da hieu|toi biet roi|da biet|bo qua|de sau|dong|tiep tuc|hoan tat)$/;
  const SEL_NUT = ['.eds-modal__footer button', ".eds-modal__footer [role='button']", 'button', "[role='button']"];

  let except: RegExp | null = null;
  if (exceptTitleReSrc) {
    try {
      except = new RegExp(exceptTitleReSrc);
    } catch {
      except = null;
    }
  }

  const biKhoa = (el: Element): boolean => {
    if ((el as HTMLButtonElement).disabled === true) return true;
    const cls = typeof el.className === 'string' ? el.className : '';
    return cls.split(/\s+/).indexOf('disabled') >= 0 || el.getAttribute('aria-disabled') === 'true';
  };

  for (const box of document.querySelectorAll('.eds-modal__box')) {
    const rb = box.getBoundingClientRect();
    if (!(rb.width > 0 && rb.height > 0)) continue;
    const titleEl = box.querySelector('.eds-modal__title') || box.querySelector('.title');
    const t = titleEl ? _naLocal(titleEl.textContent) : '';
    if (except && except.test(t)) continue;

    let coNutKhoa = false;
    let coNutMo = false;
    for (const sel of SEL_NUT) {
      let els: NodeListOf<Element>;
      try {
        els = box.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const el of els) {
        if (!NHAN_DONG.test(_naLocal(el.textContent))) continue;
        const r0 = el.getBoundingClientRect();
        if (!(r0.width > 0 && r0.height > 0)) continue;
        if (biKhoa(el)) coNutKhoa = true;
        else coNutMo = true;
      }
    }
    if (coNutMo || !coNutKhoa) continue;

    for (const lbl of box.querySelectorAll('label.eds-checkbox')) {
      const cls = typeof lbl.className === 'string' ? lbl.className : '';
      if (cls.indexOf('disabled') >= 0) continue;
      const inp = (lbl.querySelector('input.eds-checkbox__input') ||
        lbl.querySelector("input[type='checkbox']")) as HTMLInputElement | null;
      if (inp && (inp.checked === true || inp.disabled === true)) continue;
      const b0 = lbl.getBoundingClientRect();
      if (!(b0.width > 0 && b0.height > 0)) continue;
      try {
        lbl.scrollIntoView({ block: 'center' });
      } catch {
        // ignore
      }
      const b = lbl.getBoundingClientRect();
      return {
        x: Math.round(b.left + b.width / 2),
        y: Math.round(b.top + b.height / 2),
        title: t || '',
        label: (_naLocal(lbl.textContent) || 'x').slice(0, 40)
      };
    }
  }
  return null;
}

export function pageConLopPhuChan(x?: number | null, y?: number | null): string {
  const diem: Array<[number, number]> = [];
  if (typeof x === 'number' && typeof y === 'number') {
    diem.push([x, y]);
  }
  diem.push([Math.round(window.innerWidth / 2), Math.round(window.innerHeight / 2)]);

  for (const d of diem) {
    let el: Element | null = null;
    try {
      el = document.elementFromPoint(d[0], d[1]);
    } catch {
      el = null;
    }
    let sau = 0;
    while (el && sau < 12) {
      const cls = typeof el.className === 'string' ? el.className : '';
      if (/eds-modal|on-boarding|onboarding|mask|overlay|backdrop/i.test(cls)) {
        return `${(el.tagName || '?').toLowerCase()}.${cls.split(/\s+/).slice(0, 3).join('.')}`;
      }
      el = el.parentElement;
      sau++;
    }
  }
  return '';
}

// ===== Returns tab page scripts (port từ page-funcs-returns.js) =====

export function pageLocateReturnTab(): Point | null {
  const el = document.querySelector("[data-testid='l1-tab-return_refund_cancel']");
  if (!el) return null;
  const r0 = el.getBoundingClientRect();
  if (!(r0.width > 0 && r0.height > 0)) return null;
  try {
    el.scrollIntoView({ block: 'center' });
  } catch {
    // ignore
  }
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
}

export function pageLocateReturnCaseTab(reSrc: string): ReturnCaseTabResult | null {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const re = new RegExp(reSrc);
  const KHUNG = ['.return-case-tab-wrapper', ''];
  const SEL_TAB = ".eds-tabs__nav-tab, [role='tab']";

  const doc = (tab: Element): ReturnCaseTabResult | null => {
    const cls = ` ${tab.getAttribute('class') || ''} `;
    if (cls.indexOf(' active ') >= 0 || tab.getAttribute('aria-selected') === 'true') {
      return { daDung: true, dangChon: (_naLocal(tab.textContent) || '').slice(0, 40) };
    }
    const r0 = tab.getBoundingClientRect();
    if (!(r0.width > 0 && r0.height > 0)) return null;
    try {
      tab.scrollIntoView({ block: 'center' });
    } catch {
      // ignore
    }
    const r = tab.getBoundingClientRect();
    return {
      daDung: false,
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2)
    };
  };

  for (const k of KHUNG) {
    let goc: ArrayLike<ParentNode>;
    try {
      goc = k ? document.querySelectorAll(k) : [document];
    } catch {
      continue;
    }
    for (let i = 0; i < goc.length; i++) {
      const wrap = goc[i];
      let tabs: NodeListOf<Element>;
      try {
        tabs = wrap.querySelectorAll(SEL_TAB);
      } catch {
        continue;
      }
      for (const tab of tabs) {
        if (!re.test(_naLocal(tab.textContent))) continue;
        const kq = doc(tab);
        if (kq) return kq;
      }
    }
  }

  for (const wrap of document.querySelectorAll('.return-case-tab-wrapper')) {
    let ung: Element | null = null;
    let els: NodeListOf<Element>;
    try {
      els = wrap.querySelectorAll('*');
    } catch {
      continue;
    }
    for (const el of els) {
      if (!re.test(_naLocal(el.textContent))) continue;
      let coConKhop = false;
      for (const con of el.children) {
        if (re.test(_naLocal(con.textContent))) {
          coConKhop = true;
          break;
        }
      }
      if (coConKhop) continue;
      ung = el;
      break;
    }
    if (!ung) continue;
    const textTab = _naLocal(ung.textContent);
    let leo: Element | null = ung;
    for (let i = 0; i < 4 && leo && leo !== wrap; i++) {
      if (_naLocal(leo.textContent) !== textTab) break;
      const cls = ` ${leo.getAttribute('class') || ''} `;
      if (cls.indexOf(' active ') >= 0 || leo.getAttribute('aria-selected') === 'true') {
        return { daDung: true, dangChon: textTab.slice(0, 40) };
      }
      leo = leo.parentElement;
    }
    const kq = doc(ung);
    if (kq) return kq;
  }
  return null;
}

export function pageChanDoanTabTraHang(maxHtml = 2000): string {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const phan: string[] = [];
  const khung = document.querySelector('.return-case-tab-wrapper');
  phan.push(`wrapper=${khung ? 'co' : 'KHONG'}`);
  let dem = 0;
  for (const tab of document.querySelectorAll(".eds-tabs__nav-tab, [role='tab']")) {
    const r = tab.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    if (dem++ >= 12) {
      phan.push('…');
      break;
    }
    const cls = (tab.getAttribute('class') || '').split(/\s+/).slice(0, 2).join('.');
    phan.push(`"${(_naLocal(tab.textContent) || '').slice(0, 40)}" [${cls}]`);
  }
  if (dem === 0) phan.push('KHONG co phan tu nao trong nhu tab');
  if (khung) {
    let html = '';
    try {
      const clone = khung.cloneNode(true) as Element;
      for (const rac of clone.querySelectorAll('img, svg')) rac.remove();
      html = clone.outerHTML || '';
    } catch {
      html = khung.outerHTML || '';
    }
    const tran = maxHtml || 2000;
    phan.push(`HTML khung: ${html.length > tran ? html.substring(0, tran) : html}`);
  }
  return phan.join(' · ');
}

export function pageReturnSummaryText(): string {
  const el = document.querySelector('.return-list-summary-title');
  return el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
}

export function pageLocateSortButton(idx = 0): SortButtonLocation | null {
  const trongO: Element[] = [];
  const conLai: Element[] = [];
  for (const el of document.querySelectorAll('.sort-button')) {
    const r0 = el.getBoundingClientRect();
    if (!(r0.width > 0 && r0.height > 0)) continue;
    (el.closest('.return-list-summary') ? trongO : conLai).push(el);
  }
  const ds = trongO.concat(conLai);
  const el = ds[idx || 0];
  if (!el) return null;
  try {
    el.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
  } catch {
    try {
      el.scrollIntoView({ block: 'center' });
    } catch {
      // ignore
    }
  }
  const r = el.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), tong: ds.length };
}

export function pageDemMenuHien(reSrc = 'ngay yeu cau'): DropdownMenuCounts {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const re = new RegExp(reSrc || 'ngay yeu cau');
  let sapXep = 0;
  let khac = 0;
  for (const m of document.querySelectorAll('.eds-dropdown-menu')) {
    const r = m.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    if (re.test(_naLocal(m.textContent))) sapXep++;
    else khac++;
  }
  return { sapXep, khac };
}

export function pageLocateSortOption(reSrc: string): Point | null {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const re = new RegExp(reSrc);
  for (const menu of document.querySelectorAll('.eds-dropdown-menu')) {
    const mr = menu.getBoundingClientRect();
    if (!(mr.width > 0 && mr.height > 0)) continue;
    for (const li of menu.querySelectorAll("li.eds-dropdown-item, li, [role='menuitem']")) {
      if (!re.test(_naLocal(li.textContent))) continue;
      const r0 = li.getBoundingClientRect();
      if (!(r0.width > 0 && r0.height > 0)) continue;
      try {
        li.scrollIntoView({ block: 'center' });
      } catch {
        // ignore
      }
      const r = li.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }
  }
  return null;
}

export function pageChanDoanSapXep(): string {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const phan: string[] = [];
  const tatCa = document.querySelectorAll('.sort-button');
  phan.push(`sort-button tong=${tatCa.length}`);
  let i = 0;
  for (const el of tatCa) {
    if (i++ >= 4) {
      phan.push('…');
      break;
    }
    const r = el.getBoundingClientRect();
    phan.push(
      `nut#${i} ${Math.round(r.width)}x${Math.round(r.height)} tai(${Math.round(r.left)},${Math.round(r.top)}) trong-o-tong=${el.closest('.return-list-summary') ? 'CO' : 'khong'}`
    );
  }
  const menus = document.querySelectorAll('.eds-dropdown-menu');
  let hien = 0;
  const muc: string[] = [];
  for (const m of menus) {
    const r = m.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    hien++;
    for (const li of m.querySelectorAll("li, [role='menuitem']")) {
      if (muc.length >= 10) break;
      muc.push(`"${(_naLocal(li.textContent) || '').slice(0, 40)}"`);
    }
  }
  phan.push(`menu tong=${menus.length} hien=${hien}`);
  phan.push(muc.length ? `muc: ${muc.join(', ')}` : 'KHONG co muc nao trong menu dang hien');
  return phan.join(' · ');
}

export function pageReturnRowCount(): number {
  return document.querySelectorAll('.return-table-content a.return-row-item').length;
}

export function pageReturnListSignature(): string {
  const rows = document.querySelectorAll('.return-table-content a.return-row-item');
  return `${rows.length}|${rows.length ? rows[0].getAttribute('href') || '' : ''}`;
}

export function pageChanDoanPagerTraHang(maxHtml = 4000): string | null {
  for (const el of document.querySelectorAll("[class*='pager'], [class*='pagination']")) {
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    let html = '';
    try {
      const clone = el.cloneNode(true) as Element;
      for (const rac of clone.querySelectorAll('img, svg')) rac.remove();
      html = clone.outerHTML;
    } catch {
      html = el.outerHTML;
    }
    return html.length > maxHtml ? html.substring(0, maxHtml) : html;
  }
  return null;
}

export function pageScanReturnRows(maxRows = 200, maxHtml = 4000): string {
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
  const rows = document.querySelectorAll('.return-table-content a.return-row-item');
  const out: RawScrapedReturnRow[] = [];
  for (const row of rows) {
    if (out.length >= maxRows) break;
    try {
      const href = row.getAttribute('href') || '';
      const om = href.match(/\/portal\/sale\/order\/(\d+)/);
      const shopeeOrderId = om ? om[1] : '';
      const rm = href.match(/\/portal\/sale\/return\/(\d+)/);
      const shopeeReturnId = rm ? rm[1] : '';
      const laTraHang = /\/portal\/sale\/return\//.test(href);

      const head = row.querySelector('.return-row-item-head');
      const src = head || row;
      let html = '';
      try {
        const clone = src.cloneNode(true) as Element;
        for (const rac of clone.querySelectorAll('img, svg')) rac.remove();
        html = clone.outerHTML;
      } catch {
        html = src.outerHTML;
      }
      if (html.length > maxHtml) html = html.substring(0, maxHtml);

      const returnIdEl =
        row.querySelector('.return-id .id-content') || row.querySelector('.return-id');
      const orderIdEl =
        row.querySelector('.order-id .id-content') || row.querySelector('.order-id');
      const statusEl = row.querySelector('.return-status, .status-col .status, [class*="status-text"]');
      const buyerEl = row.querySelector('.buyer-username, [class*="buyer"]');
      const reasonEl = row.querySelector('.return-reason, [class*="reason"]');
      const rowText = norm(row.textContent);
      const dateMatch = rowText.match(/\b(\d{2}\/\d{2}\/\d{4}|\d{4}-\d{2}-\d{2})\b/);

      out.push({
        shopeeOrderId,
        shopeeReturnId,
        laTraHang,
        headHtml: html,
        returnCode: returnIdEl ? norm(returnIdEl.textContent) : '',
        orderSn: orderIdEl ? norm(orderIdEl.textContent) : '',
        status: statusEl ? norm(statusEl.textContent) : '',
        buyerName: buyerEl ? norm(buyerEl.textContent) : '',
        reason: reasonEl ? norm(reasonEl.textContent) : '',
        dateText: dateMatch ? dateMatch[1] : ''
      });
    } catch {
      // dòng lạ — bỏ qua, không phá cả lượt
    }
  }
  return JSON.stringify(out);
}

export function pageChanDoanTraHang(): ReturnPageDiag {
  const el = document.querySelector('.return-list-summary-title');
  return {
    url: location.href,
    title: document.title || '',
    coOTong: !!el,
    textOTong: el ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '',
    soDong: document.querySelectorAll('a.return-row-item').length,
    coTabWrapper: !!document.querySelector('.return-case-tab-wrapper')
  };
}

// ===== O2 + O3 Address, Prepare, Tracking, Print & Slip page scripts (port từ page-funcs.js) =====

export function pageDumpClickables(): string {
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
  const out: string[] = [];
  const seen = new Set<string>();
  const els = document.querySelectorAll(
    "a, button, [role='button'], [role='menuitem'], span.entry-text, .entry, li, .nav-item"
  );
  for (const el of els) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    const t = norm(el.textContent);
    if (!t || t.length > 40 || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
    if (out.length >= 40) break;
  }
  return JSON.stringify(out);
}

export function pageFindAddressEdit(province: string): AddressEditInfo | null {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const _provCoreLocal = (p: string | null | undefined): string => {
    let s = _naLocal(p);
    const prefixes = ['thanh pho ', 'tinh ', 'tp.', 'tp '];
    for (const pre of prefixes) {
      if (s.indexOf(pre) === 0) {
        s = s.substring(pre.length).trim();
        break;
      }
    }
    return s;
  };

  const core = _provCoreLocal(province);
  if (!core) return null;
  const items = document.querySelectorAll('.address-list .address-item-container');
  for (const it of items) {
    let detail = '';
    for (const grid of it.querySelectorAll('div.grid')) {
      const label = grid.querySelector('span.label');
      if (label && _naLocal(label.textContent) === 'dia chi') {
        const d = grid.querySelector('.detail');
        if (d) detail = d.textContent || '';
        break;
      }
    }
    let last = '';
    for (const line of detail.split('\n')) {
      if (line.trim()) last = line;
    }
    const target = _naLocal(last || detail);
    if (!target || target.indexOf(core) < 0) continue;

    let hasTag = false;
    for (const tag of it.querySelectorAll('.address-label')) {
      if (_naLocal(tag.textContent) === 'dia chi lay hang') {
        hasTag = true;
        break;
      }
    }
    let edit: Element | null = null;
    for (const b of it.querySelectorAll("button, [role='button'], a")) {
      if (_naLocal(b.textContent) === 'sua') {
        const r = b.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          edit = b;
          break;
        }
      }
    }
    let ex = 0;
    let ey = 0;
    if (edit) {
      try {
        edit.scrollIntoView({ block: 'center' });
      } catch {
        // ignore
      }
      const r = edit.getBoundingClientRect();
      ex = Math.round(r.left + r.width / 2);
      ey = Math.round(r.top + r.height / 2);
    }
    return { found: true, hasTag, hasEdit: !!edit, x: ex, y: ey };
  }
  return null;
}

export function pageFindOtherAddressEdit(): OtherAddressEditInfo {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };

  const items = document.querySelectorAll('.address-list .address-item-container');
  for (const it of items) {
    let hasTag = false;
    for (const tag of it.querySelectorAll('.address-label')) {
      if (_naLocal(tag.textContent) === 'dia chi lay hang') {
        hasTag = true;
        break;
      }
    }
    if (hasTag) continue;
    let edit: Element | null = null;
    for (const b of it.querySelectorAll("button, [role='button'], a")) {
      if (_naLocal(b.textContent) === 'sua') {
        const r = b.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) {
          edit = b;
          break;
        }
      }
    }
    if (!edit) continue;
    try {
      edit.scrollIntoView({ block: 'center' });
    } catch {
      // ignore
    }
    const r = edit.getBoundingClientRect();
    return {
      found: true,
      hasEdit: true,
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2)
    };
  }
  return { found: false, hasEdit: false, x: 0, y: 0 };
}

export function pageModalHasTitle(reSrc: string): boolean {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };

  const re = new RegExp(reSrc);
  for (const box of document.querySelectorAll('.eds-modal__box')) {
    const r = box.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    const title = box.querySelector('.eds-modal__title') || box.querySelector('.title');
    if (title && re.test(_naLocal(title.textContent))) return true;
  }
  return false;
}

export function pageAnyModalVisible(): boolean {
  for (const box of document.querySelectorAll('.eds-modal__box')) {
    const r = box.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) return true;
  }
  return false;
}

export function pageLocateInModal(
  titleReSrc: string,
  selectors: string[],
  textReSrc: string
): ModalElementLocation | null {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };

  const tre = new RegExp(titleReSrc);
  const re = new RegExp(textReSrc);
  for (const box of document.querySelectorAll('.eds-modal__box')) {
    const r = box.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    const title = box.querySelector('.eds-modal__title') || box.querySelector('.title');
    if (!title || !tre.test(_naLocal(title.textContent))) continue;
    for (const sel of selectors) {
      let els: NodeListOf<Element>;
      try {
        els = box.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const el of els) {
        if (re.test(_naLocal(el.textContent))) {
          const b0 = el.getBoundingClientRect();
          if (!(b0.width > 0 && b0.height > 0)) continue;
          try {
            el.scrollIntoView({ block: 'center' });
          } catch {
            // ignore
          }
          const b = el.getBoundingClientRect();
          const cls = typeof el.className === 'string' ? el.className.toLowerCase() : '';
          return {
            x: Math.round(b.left + b.width / 2),
            y: Math.round(b.top + b.height / 2),
            selected: cls.indexOf('selected') >= 0
          };
        }
      }
    }
  }
  return null;
}

export function pageFirstUncheckedBox(skipReturn: boolean): Point | null {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };

  for (const box of document.querySelectorAll('.eds-modal__box')) {
    const r = box.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    const title = box.querySelector('.eds-modal__title') || box.querySelector('.title');
    if (!title || _naLocal(title.textContent) !== 'sua dia chi') continue;
    for (const lbl of box.querySelectorAll('label.eds-checkbox')) {
      const cls = typeof lbl.className === 'string' ? lbl.className : '';
      if (cls.indexOf('disabled') >= 0) continue;
      const inp = lbl.querySelector('input.eds-checkbox__input') as HTMLInputElement | null;
      if (inp && (inp.checked === true || inp.disabled === true)) continue;
      if (skipReturn && _naLocal(lbl.textContent).indexOf('tra hang') >= 0) continue;
      const b0 = lbl.getBoundingClientRect();
      if (!(b0.width > 0 && b0.height > 0)) continue;
      try {
        lbl.scrollIntoView({ block: 'center' });
      } catch {
        // ignore
      }
      const b = lbl.getBoundingClientRect();
      return { x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) };
    }
    return null;
  }
  return null;
}

export function pageCheckboxCount(): CheckboxCountResult | null {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };

  for (const box of document.querySelectorAll('.eds-modal__box')) {
    const r = box.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    const title = box.querySelector('.eds-modal__title') || box.querySelector('.title');
    if (!title || _naLocal(title.textContent) !== 'sua dia chi') continue;
    let total = 0;
    let done = 0;
    for (const lbl of box.querySelectorAll('label.eds-checkbox')) {
      const b = lbl.getBoundingClientRect();
      if (!(b.width > 0 && b.height > 0)) continue;
      total++;
      const cls = typeof lbl.className === 'string' ? lbl.className : '';
      const inp = lbl.querySelector('input.eds-checkbox__input') as HTMLInputElement | null;
      const disabled = cls.indexOf('disabled') >= 0 || !!(inp && inp.disabled === true);
      if ((inp && inp.checked === true) || disabled) done++;
    }
    return { total, done };
  }
  return null;
}

export function pageFindPrepareOrder(): PrepareOrderResult | null {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };

  const cards = document.querySelectorAll("a[data-testid='order-item']");
  let thieuMa = false;
  for (const card of cards) {
    for (const b of card.querySelectorAll("button, [role='button'], a")) {
      if (_naLocal(b.textContent) === 'chuan bi hang') {
        const r0 = b.getBoundingClientRect();
        if (!(r0.width > 0 && r0.height > 0)) continue;
        const snEl = card.querySelector('.order-sn');
        const snRaw = snEl ? (snEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
        const toks = snRaw.split(' ');
        const orderCode = toks.length ? toks[toks.length - 1] : '';
        if (!orderCode) {
          thieuMa = true;
          break;
        }
        try {
          b.scrollIntoView({ block: 'center' });
        } catch {
          // ignore
        }
        const r = b.getBoundingClientRect();
        return {
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
          orderCode
        };
      }
    }
  }
  return thieuMa ? { thieuMa: true } : null;
}

export function pageReadModalTracking(): string {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };

  for (const box of document.querySelectorAll('.eds-modal__box')) {
    const r = box.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) continue;
    const title = box.querySelector('.eds-modal__title') || box.querySelector('.title');
    if (!(title && /thong tin chi tiet/.test(_naLocal(title.textContent)))) continue;
    const el =
      box.querySelector("[data-testid='shipping-detail-tracking-number']") ||
      box.querySelector('.pickup-tn-and-short-code .tracking-number');
    if (!el) return '';
    const raw = (el.textContent || '').trim();
    if (!raw || /đang được tạo|đang tạo|creating|generat/i.test(raw)) return '';
    const compact = raw.replace(/\s+/g, '');
    if (compact.length < 6 || /[^A-Za-z0-9]/.test(compact)) return '';
    return compact;
  }
  return '';
}

export function pagePrintButton(): Point | null {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const pick = (el: Element | null): Point | null => {
    if (!el) return null;
    const r0 = el.getBoundingClientRect();
    if (!(r0.width > 0 && r0.height > 0)) return null;
    try {
      el.scrollIntoView({ block: 'center' });
    } catch {
      // ignore
    }
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  };

  for (const box of document.querySelectorAll('.eds-modal__box')) {
    const rb = box.getBoundingClientRect();
    if (!(rb.width > 0 && rb.height > 0)) continue;
    const byId = pick(box.querySelector("button[data-testid='print-button']"));
    if (byId) return byId;
    for (const btn of box.querySelectorAll('button')) {
      if (_naLocal(btn.textContent) === 'in phieu giao') {
        const p = pick(btn);
        if (p) return p;
      }
    }
  }
  return null;
}

export async function pageFetchSlipBase64(): Promise<string> {
  const srcs: string[] = [];
  for (const e of document.querySelectorAll('iframe')) {
    if (e.src) srcs.push(e.src);
  }
  for (const e of document.querySelectorAll('embed')) {
    if (e.src) srcs.push(e.src);
  }
  for (const e of document.querySelectorAll('object')) {
    if (e.data) srcs.push(e.data);
  }
  let url = srcs.find((s) => s.indexOf('blob:') === 0) || srcs.find((s) => s.indexOf('http') === 0) || '';
  if (!url) return '';
  const h = url.indexOf('#');
  if (h >= 0) url = url.substring(0, h);
  try {
    const resp = await fetch(url);
    const buf = await resp.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let bin = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      bin += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + chunk)));
    }
    return btoa(bin);
  } catch {
    return '';
  }
}

export function pageFindPrintInCardBySn(orderSn: string): PrintInCardResult {
  const _naLocal = (s: string | null | undefined): string => {
    const nf = (s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();

  const cards = document.querySelectorAll("a[data-testid='order-item']");
  for (const card of cards) {
    const snEl = card.querySelector('.order-sn');
    const snRaw = snEl ? norm(snEl.textContent) : '';
    const toks = snRaw.split(' ');
    const sn = toks.length ? toks[toks.length - 1] : '';
    if (sn !== orderSn) continue;
    for (const b of card.querySelectorAll("button, [role='button'], a")) {
      if (_naLocal(b.textContent) === 'in phieu giao') {
        const r0 = b.getBoundingClientRect();
        if (!(r0.width > 0 && r0.height > 0)) continue;
        try {
          b.scrollIntoView({ block: 'center' });
        } catch {
          // ignore
        }
        const r = b.getBoundingClientRect();
        return {
          found: true,
          hasPrint: true,
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2)
        };
      }
    }
    return { found: true, hasPrint: false, x: 0, y: 0 };
  }
  return { found: false, hasPrint: false, x: 0, y: 0 };
}
