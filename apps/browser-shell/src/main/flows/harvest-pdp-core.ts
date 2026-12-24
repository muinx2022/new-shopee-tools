/**
 * Pure TypeScript port of Shopee Harvest core helpers from:
 * - extensions/shopee-harvest/pdp-core.js
 * - extensions/shopee-harvest/source-images.js
 * - extensions/shopee-harvest/background.js (URL classifiers)
 * - extensions/shopee-harvest/shared/net-detect.js (verify/traffic classifiers)
 */

export const CDN_BASE = 'https://cf.shopee.vn/file/';

export const IMAGE_ID_RULE = /^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

export const IMAGE_LIMITS = Object.freeze({
  maxBytes: 5 * 1024 * 1024,
  timeoutMs: 20_000
});

export const DEFAULT_BLOCK_ERROR_CODES: readonly number[] = Object.freeze([90309999]);

export interface PrivateRedactionRule {
  path: readonly string[];
  value: string;
}

export const PRIVATE_PATHS: readonly PrivateRedactionRule[] = Object.freeze([
  { path: ['data', 'account'], value: '{}' },
  { path: ['data', 'product_shipping', 'delivery_address'], value: 'null' }
]);

export interface ExtractedProductIds {
  shopId: string | null;
  itemId: string;
}

export function extractProductIds(url: string): ExtractedProductIds | null {
  if (typeof url !== 'string' || !url.trim()) return null;

  let m = /(?:^|[/\-])i\.(\d+)\.(\d+)(?=$|[?#&/])/i.exec(url);
  if (m) return { shopId: m[1], itemId: m[2] };

  m = /\/product\/(\d+)\/(\d+)/i.exec(url);
  if (m) return { shopId: m[1], itemId: m[2] };

  m = /[?&](?:item_?id|itemId)=(\d+)/i.exec(url);
  if (m) {
    const shop = /[?&](?:shop_?id|shopId)=(\d+)/i.exec(url);
    return { shopId: shop ? shop[1] : null, itemId: m[1] };
  }

  m = /\/pdp\/(?:item\/)?(\d+)/i.exec(url);
  if (m) return { shopId: null, itemId: m[1] };

  m = /[./-](\d{9,16})(?:[?#&/]|$)/.exec(url);
  if (m) return { shopId: null, itemId: m[1] };

  return null;
}

export type PdpBodyCheckResult =
  | { ok: true; itemId: string; shopId: string | null }
  | { ok: false; reason: string; isBotBlock?: boolean };

/**
 * Validates raw get_pc JSON body without returning the parsed object so callers
 * always keep exact original bytes (preserving >2^53 integers).
 * error === 0 | null | undefined is valid; error === 90309999 sets isBotBlock: true.
 */
export function checkPdpBody(
  text: string,
  expectedItemId: string | number | null | undefined = null,
  blockErrorCodes: readonly number[] = DEFAULT_BLOCK_ERROR_CODES
): PdpBodyCheckResult {
  if (typeof text !== 'string' || !text) {
    return { ok: false, reason: 'empty' };
  }

  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(text) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, reason: 'not-object' };
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'not-json' };
  }

  const errVal = parsed.error;
  if (errVal !== null && errVal !== undefined && errVal !== 0) {
    const errNum = Number(errVal);
    const isBotBlock = Number.isFinite(errNum) && blockErrorCodes.includes(errNum);
    return {
      ok: false,
      reason: `error=${String(errVal)}`,
      ...(isBotBlock ? { isBotBlock: true } : {})
    };
  }

  const data = parsed.data && typeof parsed.data === 'object' ? (parsed.data as Record<string, unknown>) : null;
  const item = data?.item && typeof data.item === 'object' ? (data.item as Record<string, unknown>) : null;
  const id = item?.item_id;
  if ((typeof id !== 'number' && typeof id !== 'string') || !/^\d+$/.test(String(id))) {
    return { ok: false, reason: 'no-item-id' };
  }

  const itemId = String(id);
  if (expectedItemId !== null && expectedItemId !== undefined && String(expectedItemId) !== itemId) {
    return { ok: false, reason: `item-mismatch(${itemId})` };
  }

  const shop = item?.shop_id;
  return {
    ok: true,
    itemId,
    shopId: shop === null || shop === undefined ? null : String(shop)
  };
}

function collectSpans(src: string, path: readonly string[]): Array<[number, number]> {
  const n = src.length;
  let i = 0;
  const ws = (): void => {
    while (i < n && /\s/.test(src[i])) i++;
  };
  const readString = (): void => {
    i++;
    while (i < n && src[i] !== '"') {
      i += src[i] === '\\' ? 2 : 1;
    }
    if (i >= n) throw new Error('eof');
    i++;
  };
  const skipValue = (): void => {
    ws();
    const c = src[i];
    if (c === '"') {
      readString();
      return;
    }
    if (c === '{' || c === '[') {
      let depth = 0;
      while (i < n) {
        const ch = src[i];
        if (ch === '"') {
          readString();
          continue;
        }
        if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') {
          depth--;
          if (depth === 0) {
            i++;
            return;
          }
        }
        i++;
      }
      throw new Error('eof');
    }
    while (i < n && !/[,}\]\s]/.test(src[i])) i++;
  };

  const spans: Array<[number, number]> = [];
  const walk = (depth: number): void => {
    ws();
    if (src[i] !== '{') {
      skipValue();
      return;
    }
    i++;
    for (;;) {
      ws();
      if (src[i] === '}') {
        i++;
        return;
      }
      if (src[i] !== '"') throw new Error('bad-key');
      const kStart = i;
      readString();
      const rawKey = src.slice(kStart + 1, i - 1);
      const key = rawKey.includes('\\') ? (JSON.parse(`"${rawKey}"`) as string) : rawKey;
      ws();
      if (src[i] !== ':') throw new Error('bad-colon');
      i++;
      ws();
      if (key === path[depth]) {
        if (depth === path.length - 1) {
          const s = i;
          skipValue();
          spans.push([s, i]);
        } else {
          walk(depth + 1);
        }
      } else {
        skipValue();
      }
      ws();
      if (src[i] === ',') {
        i++;
        continue;
      }
      if (src[i] === '}') {
        i++;
        return;
      }
      throw new Error('bad-sep');
    }
  };

  walk(0);
  return spans;
}

/**
 * Redacts private account/address fields by string span so untouched bytes (including >2^53 numbers)
 * remain byte-identical, while catching duplicate keys and escaped keys. Fails closed by throwing.
 */
export function redactPrivate(
  text: string,
  rules: readonly PrivateRedactionRule[] = PRIVATE_PATHS
): string {
  if (typeof text !== 'string' || !text) {
    throw new Error('redact-failed: body rỗng');
  }
  try {
    JSON.parse(text);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`redact-failed: body không phải JSON (${msg})`);
  }

  let out: string;
  try {
    const edits: Array<{ span: [number, number]; value: string }> = [];
    for (const rule of rules) {
      for (const span of collectSpans(text, rule.path)) {
        edits.push({ span, value: rule.value });
      }
    }
    edits.sort((a, b) => b.span[0] - a.span[0]);
    for (let k = 1; k < edits.length; k++) {
      if (edits[k].span[1] > edits[k - 1].span[0]) {
        throw new Error('span riêng tư chồng nhau');
      }
    }
    out = text;
    for (const { span, value } of edits) {
      out = out.slice(0, span[0]) + value + out.slice(span[1]);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`redact-failed: cắt chuỗi lỗi (${msg})`);
  }

  try {
    JSON.parse(out);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(`redact-failed: kết quả không còn là JSON (${msg})`);
  }

  for (const rule of rules) {
    for (const span of collectSpans(out, rule.path)) {
      if (out.slice(span[0], span[1]).trim() !== rule.value.trim()) {
        throw new Error(`redact-failed: ${rule.path.join('.')} vẫn còn dữ liệu sau khi cắt`);
      }
    }
  }
  return out;
}

export function isValidImageId(id: unknown): id is string {
  return typeof id === 'string' && IMAGE_ID_RULE.test(id);
}

export type DetectedImageType = 'image/jpeg' | 'image/png' | 'image/webp' | null;

export function detectImageType(bytes: Uint8Array | ArrayLike<number> | null | undefined): DetectedImageType {
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes ? Array.from(bytes) : []);
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return 'image/jpeg';
  }
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length >= 8 && png.every((v, idx) => b[idx] === v)) {
    return 'image/png';
  }
  if (b.length >= 12) {
    const riff = String.fromCharCode(b[0], b[1], b[2], b[3]);
    const webp = String.fromCharCode(b[8], b[9], b[10], b[11]);
    if (riff === 'RIFF' && webp === 'WEBP') {
      return 'image/webp';
    }
  }
  return null;
}

export type CdnStatusClassification =
  | { kind: 'ok' }
  | { kind: 'bad'; reason: string }
  | { kind: 'temp'; reason: string };

export function classifyCdn(status: number): CdnStatusClassification {
  if (status === 200) return { kind: 'ok' };
  if (status === 404 || status === 410) {
    return { kind: 'bad', reason: `CDN trả HTTP ${status}` };
  }
  return { kind: 'temp', reason: `CDN chặn / tạm lỗi (HTTP ${status})` };
}

export function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
}

export function isShopeeLoginUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (!/(^|\.)shopee\./i.test(host)) return false;
    if (/^accounts\.shopee\./i.test(host)) return true;
    return /^\/(buyer\/(login|signup|register)|user\/login|login)(\/|$)/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

export function isVerifyOrTrafficUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    return /^\/verify(?:\/|$)/i.test(new URL(url).pathname);
  } catch {
    return /\/verify(?:\/|$)/i.test(url);
  }
}

export function isTrafficErrorUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    return /\/verify\/traffic\/error\/?$/i.test(new URL(url).pathname);
  } catch {
    return /\/verify\/traffic\/error/i.test(url);
  }
}

export function isShopeeProductUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (!/(^|\.)shopee\./i.test(host)) return false;
    if (isVerifyOrTrafficUrl(url)) return false;
    return (
      /(?:^|[/\-])i\.\d+\.\d+(?=$|\/)/i.test(parsed.pathname) ||
      /\/product\/\d+\/\d+/i.test(parsed.pathname) ||
      /[?&](?:item_?id|itemId|shop_?id|shopId)=/i.test(parsed.search)
    );
  } catch {
    return false;
  }
}
