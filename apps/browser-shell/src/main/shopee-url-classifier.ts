import type { TabAttention } from '@new-shopee-tools/shared-contracts';

const LOGIN_HOSTS = new Set([
  'banhang.shopee.vn',
  'subaccount.shopee.com',
  'accounts.shopee.vn'
]);

const VERIFY_PATH_RE = /\/verify(\/|\?|$)/i;
const LOGIN_PATH_RE = /\/(login|signin)(\/|$)/i;
const SSO_PATH_RE = /sso|token|callback|oauth/i;
const BARE_LOGIN_PATH_RE = /^\/(seller\/)?(login|signin)\/?$/i;

function parseUrlSafe(rawUrl: string): URL | null {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  try {
    return new URL(rawUrl);
  } catch {
    return null;
  }
}

export function classifyShopeeTabAlert(url: string): TabAttention {
  if (!url || typeof url !== 'string') return null;
  const parsed = parseUrlSafe(url);
  if (!parsed) {
    if (VERIFY_PATH_RE.test(url)) return 'verify';
    return null;
  }

  const pathAndSearch = `${parsed.pathname}${parsed.search}`;
  if (VERIFY_PATH_RE.test(pathAndSearch) || VERIFY_PATH_RE.test(parsed.pathname)) {
    return 'verify';
  }

  const host = parsed.hostname.toLowerCase();
  if (!LOGIN_HOSTS.has(host)) {
    return null;
  }

  // Bỏ qua các đường dẫn / query bắt tay SSO tạm thời trên Shopee
  if (SSO_PATH_RE.test(parsed.pathname)) {
    return null;
  }
  const hasSsoQuery =
    parsed.searchParams.has('code') ||
    parsed.searchParams.has('token') ||
    parsed.searchParams.has('ticket');
  if (hasSsoQuery && !BARE_LOGIN_PATH_RE.test(parsed.pathname)) {
    return null;
  }

  // Chỉ kiểm tra LOGIN_PATH_RE trên pathname (tránh false-positive với ?next=.../login)
  if (LOGIN_PATH_RE.test(parsed.pathname)) {
    return 'login';
  }
  return null;
}

export function isBanhangUrl(url: string): boolean {
  const parsed = parseUrlSafe(url);
  return (
    parsed !== null &&
    (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
    parsed.hostname.toLowerCase() === 'banhang.shopee.vn'
  );
}

export function isSubaccountUrl(url: string): boolean {
  const parsed = parseUrlSafe(url);
  return (
    parsed !== null &&
    (parsed.protocol === 'https:' || parsed.protocol === 'http:') &&
    parsed.hostname.toLowerCase() === 'subaccount.shopee.com'
  );
}

export function isShopPickerUrl(url: string): boolean {
  const parsed = parseUrlSafe(url);
  if (!parsed || parsed.hostname.toLowerCase() !== 'banhang.shopee.vn') return false;
  if (/^\d+$/.test(parsed.searchParams.get('cnsc_shop_id') ?? '')) return false;
  return /^\/portal\/shop\/?$/i.test(parsed.pathname);
}
