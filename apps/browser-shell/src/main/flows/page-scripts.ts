import type { WebContents } from 'electron';

export interface Point {
  x: number;
  y: number;
}

export interface PickerShopRow {
  rowKey: string;
  name: string;
  login: string;
}

export interface ShopPickerState {
  count: number;
  rowSig: string;
  activePage: string;
  loading: boolean;
  hasPager: boolean;
}

export interface PageLocateResult extends Point {
  alreadyActive?: boolean;
}

/**
 * Thực thi một hàm tự chứa trong trang (world MAIN) qua webContents.executeJavaScript.
 * Chỉ cung cấp helper cục bộ `_na` bên trong IIFE khi cần, KHÔNG ghi biến toàn cục lên `window`.
 */
export async function execPageFn<T, A extends unknown[] = unknown[]>(
  wc: WebContents,
  fn: (...args: A) => T | Promise<T>,
  args: A = [] as unknown as A,
  withNaHelper = false
): Promise<T> {
  if (wc.isDestroyed()) {
    throw new Error('Tab đã đóng');
  }
  const naSource = withNaHelper
    ? `const _na = (s) => {
        const nf = (s || "").replace(/\\s+/g, " ").trim().toLowerCase().normalize("NFD");
        let out = "";
        for (const ch of nf) {
          const c = ch.charCodeAt(0);
          if (c >= 0x300 && c <= 0x36f) continue;
          out += ch === "đ" ? "d" : ch;
        }
        return out;
      };`
    : '';
  const serializedArgs = JSON.stringify(args);
  const script = `(() => {
    ${naSource}
    const __fn = ${fn.toString()};
    return __fn.apply(null, ${serializedArgs});
  })()`;
  return (await wc.executeJavaScript(script, true)) as T;
}

// Port từ D:\Projects\shopee-tools\extensions\shopee-orders\page-funcs.js

export function pageIsLoginForm(): boolean {
  const sels = [".login-card input[type='password']", "input[type='password']"];
  for (const sel of sels) {
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return true;
    }
  }
  return false;
}

export function pageLocateByText(selectors: string[], reSrc: string, maxTextLen = 48): Point | null {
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
  const candidates: Array<{ el: Element; area: number; hasMatchingDesc: boolean }> = [];
  const seen = new Set<Element>();

  for (const sel of selectors) {
    let els: NodeListOf<Element>;
    try {
      els = document.querySelectorAll(sel);
    } catch {
      continue;
    }
    for (const el of els) {
      if (seen.has(el)) continue;
      seen.add(el);
      const t = _naLocal(el.textContent);
      if (!t || t.length > maxTextLen || !re.test(t)) continue;
      const r0 = el.getBoundingClientRect();
      if (!(r0.width > 0 && r0.height > 0)) continue;
      candidates.push({ el, area: r0.width * r0.height, hasMatchingDesc: false });
    }
  }

  if (candidates.length === 0) return null;

  for (let i = 0; i < candidates.length; i++) {
    const outer = candidates[i].el;
    for (let j = 0; j < candidates.length; j++) {
      if (i === j) continue;
      if (outer.contains(candidates[j].el)) {
        candidates[i].hasMatchingDesc = true;
        break;
      }
    }
  }

  candidates.sort((a, b) => {
    if (a.hasMatchingDesc !== b.hasMatchingDesc) {
      return a.hasMatchingDesc ? 1 : -1;
    }
    return a.area - b.area;
  });

  const best = candidates[0].el;
  try {
    best.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
  } catch {
    try {
      best.scrollIntoView({ block: 'center' });
    } catch {
      // ignore
    }
  }
  const r = best.getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
}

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

export function pageShopRowCount(): number {
  return document.querySelectorAll('tr[data-row-key]').length;
}

export function pageScanShopList(): string {
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
  const rows = document.querySelectorAll('tr[data-row-key]');
  const out: Array<{ rowKey: string; name: string; login: string }> = [];
  for (const row of rows) {
    try {
      const rowKey = row.getAttribute('data-row-key') || '';
      const nameEl = row.querySelector("span[class*='shop-name-text']");
      const name = nameEl ? norm(nameEl.textContent) : '';
      let login = '';
      const tds = row.querySelectorAll('td');
      if (tds.length >= 2) {
        const span = tds[1].querySelector('span');
        login = norm(span ? span.textContent : tds[1].textContent);
      }
      out.push({ rowKey, name, login });
    } catch {
      // skip unexpected row
    }
  }
  return JSON.stringify(out);
}

export function pageScrollDetailIntoView(shopId: string): boolean {
  const row = Array.from(document.querySelectorAll('tr[data-row-key]')).find(
    (r) => r.getAttribute('data-row-key') === shopId
  );
  if (!row) return false;
  const cands = row.querySelectorAll("button, a, [role='button']");
  for (const b of cands) {
    const t = (b.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (t.includes('chi tiết') || t.includes('chi tiet') || t === 'detail') {
      try {
        b.scrollIntoView({ block: 'center', behavior: 'instant' as ScrollBehavior });
      } catch {
        try {
          b.scrollIntoView({ block: 'center' });
        } catch {
          // ignore
        }
      }
      return true;
    }
  }
  return false;
}

export function pageLocateDetailRect(shopId: string): Point | null {
  const row = Array.from(document.querySelectorAll('tr[data-row-key]')).find(
    (r) => r.getAttribute('data-row-key') === shopId
  );
  if (!row) return null;
  const cands = row.querySelectorAll("button, a, [role='button']");
  for (const b of cands) {
    const t = (b.textContent || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (t.includes('chi tiết') || t.includes('chi tiet') || t === 'detail') {
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    }
  }
  return null;
}

export function pageShopPickerState(): ShopPickerState {
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
  const rows = document.querySelectorAll('tr[data-row-key]');
  const keys: string[] = [];
  for (const r of rows) {
    const k = typeof r.getAttribute === 'function' ? (r.getAttribute('data-row-key') || '').trim() : '';
    if (k) keys.push(k);
  }
  const rowSig = `${keys.length}|${keys.join(',')}`;

  let activePage = '';
  const activeSels = [
    '.eds-react-table-pagination li.eds-react-pagination-pager__page.active',
    'li.eds-react-pagination-pager__page.active',
    'li.eds-pager__page.active',
    "[class*='pagination'] li[class*='active']",
    "[class*='pagination'] [aria-current='page']",
    "[class*='pager'] li[class*='active']",
    "[class*='pager'] [aria-current='page']"
  ];
  for (const sel of activeSels) {
    let el: Element | null = null;
    try {
      el = document.querySelector(sel);
    } catch {
      el = null;
    }
    if (!el) continue;
    const t = norm(el.textContent);
    if (/^\d+$/.test(t)) {
      activePage = t;
      break;
    }
  }

  let hasPager = activePage !== '';
  if (!hasPager) {
    const pagerSels = [
      'button.eds-react-pagination-pager__button-next',
      'button.eds-react-pagination-pager__button-prev',
      'li.eds-react-pagination-pager__page',
      '.eds-pager button.eds-pager__button-next',
      'li.eds-pager__page',
      "[class*='pagination'] button[class*='next']",
      "[class*='pager'] button[class*='next']",
      "[class*='pagination'] li[class*='next']"
    ];
    for (const sel of pagerSels) {
      let els: NodeListOf<Element>;
      try {
        els = document.querySelectorAll(sel);
      } catch {
        continue;
      }
      for (const el of els) {
        const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (r && r.width > 0 && r.height > 0) {
          hasPager = true;
          break;
        }
      }
      if (hasPager) break;
    }
  }

  let loading = false;
  const loadSels = [
    '.eds-react-table-loading',
    '.eds-react-spin-spinning',
    '.eds-loading-indicator',
    "[class*='shop-table'] [class*='loading']"
  ];
  for (const sel of loadSels) {
    let els: NodeListOf<Element>;
    try {
      els = document.querySelectorAll(sel);
    } catch {
      continue;
    }
    for (const el of els) {
      const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (r && r.width > 0 && r.height > 0) {
        loading = true;
        break;
      }
    }
    if (loading) break;
  }

  return { count: keys.length, rowSig, activePage, loading, hasPager };
}

export function pageLocateShopPagerNext(): Point | null {
  const sels = [
    '.eds-react-table-pagination button.eds-react-pagination-pager__button-next',
    'button.eds-react-pagination-pager__button-next',
    ".eds-react-pagination button[class*='next']",
    '.eds-pager button.eds-pager__button-next',
    'li.eds-pager__next button',
    "[class*='pagination'] button[class*='next']",
    "[class*='pager'] button[class*='next']",
    "[class*='pagination'] li[class*='next'] button",
    "[class*='pagination'] li[class*='next']"
  ];
  const isDisabled = (el: Element): boolean => {
    if ((el as HTMLButtonElement).disabled === true) return true;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') return true;
    const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
    if (cls.split(/\s+/).some((c) => c.indexOf('disabled') >= 0)) return true;
    const p = el.parentElement;
    if (p && String(p.tagName || '').toUpperCase() === 'LI') {
      if (typeof p.getAttribute === 'function' && p.getAttribute('aria-disabled') === 'true') return true;
      const pcls = (typeof p.className === 'string' ? p.className : '').toLowerCase();
      if (pcls.split(/\s+/).some((c) => c.indexOf('disabled') >= 0)) return true;
    }
    return false;
  };
  for (const sel of sels) {
    let els: NodeListOf<Element>;
    try {
      els = document.querySelectorAll(sel);
    } catch {
      continue;
    }
    for (const el of els) {
      const r0 = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!r0 || !(r0.width > 0 && r0.height > 0)) continue;
      if (isDisabled(el)) continue;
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

export function pageLocateShopPagerPrev(): Point | null {
  const sels = [
    '.eds-react-table-pagination button.eds-react-pagination-pager__button-prev',
    'button.eds-react-pagination-pager__button-prev',
    ".eds-react-pagination button[class*='prev']",
    '.eds-pager button.eds-pager__button-prev',
    'li.eds-pager__prev button',
    "[class*='pagination'] button[class*='prev']",
    "[class*='pager'] button[class*='prev']",
    "[class*='pagination'] li[class*='prev'] button",
    "[class*='pagination'] li[class*='prev']"
  ];
  const isDisabled = (el: Element): boolean => {
    if ((el as HTMLButtonElement).disabled === true) return true;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') return true;
    const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
    if (cls.split(/\s+/).some((c) => c.indexOf('disabled') >= 0)) return true;
    const p = el.parentElement;
    if (p && String(p.tagName || '').toUpperCase() === 'LI') {
      if (typeof p.getAttribute === 'function' && p.getAttribute('aria-disabled') === 'true') return true;
      const pcls = (typeof p.className === 'string' ? p.className : '').toLowerCase();
      if (pcls.split(/\s+/).some((c) => c.indexOf('disabled') >= 0)) return true;
    }
    return false;
  };
  for (const sel of sels) {
    let els: NodeListOf<Element>;
    try {
      els = document.querySelectorAll(sel);
    } catch {
      continue;
    }
    for (const el of els) {
      const r0 = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!r0 || !(r0.width > 0 && r0.height > 0)) continue;
      if (isDisabled(el)) continue;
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

export function pageLocateShopPagerPage(pageNum: number): { alreadyActive: true } | Point | null {
  const target = String(pageNum ?? '').trim();
  if (!/^\d+$/.test(target)) return null;
  const norm = (s: string | null | undefined) => (s || '').replace(/\s+/g, ' ').trim();
  const sels = [
    '.eds-react-table-pagination li.eds-react-pagination-pager__page',
    'li.eds-react-pagination-pager__page',
    'li.eds-pager__page',
    "[class*='pagination'] li",
    "[class*='pager'] li",
    "[class*='pagination'] button",
    "[class*='pager'] button"
  ];
  for (const sel of sels) {
    let els: NodeListOf<Element>;
    try {
      els = document.querySelectorAll(sel);
    } catch {
      continue;
    }
    for (const el of els) {
      const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
      if (cls.indexOf('dot') >= 0 || cls.indexOf('ellipsis') >= 0) continue;
      if (typeof el.closest === 'function' && el.closest("[class*='size'], [class*='select'], [class*='dropdown']")) continue;
      if (norm(el.textContent) !== target) continue;
      const r0 = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!r0 || !(r0.width > 0 && r0.height > 0)) continue;
      const tokens = cls.split(/\s+/);
      const isActive =
        tokens.some((c) => c === 'active' || c.endsWith('-active') || c.endsWith('--active')) ||
        (typeof el.getAttribute === 'function' && el.getAttribute('aria-current') === 'page');
      if (isActive) return { alreadyActive: true };
      if (
        (el as HTMLButtonElement).disabled === true ||
        (typeof el.getAttribute === 'function' && el.getAttribute('aria-disabled') === 'true') ||
        tokens.some((c) => c.indexOf('disabled') >= 0)
      ) {
        continue;
      }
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

export function pageDumpShopPager(maxHtml = 600): string {
  const cap = maxHtml > 0 ? maxHtml : 600;
  for (const el of document.querySelectorAll(".eds-react-table-pagination, [class*='pagination'], [class*='pager']")) {
    const r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!r || !(r.width > 0 && r.height > 0)) continue;
    const html = (el.outerHTML || '').replace(/\s+/g, ' ').trim();
    if (html) return html.slice(0, cap);
  }
  return '';
}
