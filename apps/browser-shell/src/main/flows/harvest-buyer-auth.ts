import { createHash } from 'node:crypto';
import { session, type Cookie } from 'electron';
import type {
  BrowserProfileDto,
  HarvestBuyerAccountDto,
  HarvestLegacyCookieDto,
  LogLevel
} from '@new-shopee-tools/shared-contracts';
import { sleepAbortable } from '../tab-wait-helpers';

export const SHOPEE_BUYER_LOGIN_URL =
  'https://shopee.vn/buyer/login?next=https%3A%2F%2Fshopee.vn';
export const SHOPEE_BUYER_HOME_URL = 'https://shopee.vn';
export const DEFAULT_COOKIE_DOMAIN = '.shopee.vn';
const SPC_F_PREFIX = 'SPC_F=';

export interface ParsedBuyerLoginLine {
  ok: boolean;
  username: string;
  password: string;
  cookieDomain: string;
  spcF: string;
  error: string;
}

/**
 * Mirror of Sidecar `ShopeeBuyerLoginParser.ParseLoginLine`:
 * supports `user|pass`, `user|pass|.shopee.vn=SPC_F=value`, and `user|pass|SPC_F=value`,
 * re-joining `parts.slice(2).join('|')` so `|` inside `SPC_F` is preserved.
 */
export function parseBuyerLoginLine(
  raw: string,
  opts: { cookieOptional?: boolean; passwordOptional?: boolean } = {}
): ParsedBuyerLoginLine {
  const cookieOptional = opts.cookieOptional ?? true;
  const passwordOptional = opts.passwordOptional ?? false;
  const parts = (raw ?? '').split('|').map((p) => p.trim());

  if (parts.length < (cookieOptional ? 2 : 3)) {
    return {
      ok: false,
      username: '',
      password: '',
      cookieDomain: '',
      spcF: '',
      error: 'Định dạng tài khoản Shopee phải là user|pass hoặc user|pass|.shopee.vn=SPC_F=...'
    };
  }

  const username = parts[0];
  const password = parts[1];
  if (!username || (!password && !passwordOptional)) {
    return {
      ok: false,
      username: '',
      password: '',
      cookieDomain: '',
      spcF: '',
      error: 'Username hoặc password không được để trống.'
    };
  }

  const cookiePart = parts.length >= 3 ? parts.slice(2).join('|').trim() : '';
  if (!cookiePart) {
    if (cookieOptional) {
      return {
        ok: true,
        username,
        password,
        cookieDomain: '',
        spcF: '',
        error: ''
      };
    }
    return {
      ok: false,
      username: '',
      password: '',
      cookieDomain: '',
      spcF: '',
      error: 'Cookie SPC_F không được để trống.'
    };
  }

  let domain = '';
  let spcF = '';
  if (cookiePart.toUpperCase().startsWith(SPC_F_PREFIX)) {
    domain = DEFAULT_COOKIE_DOMAIN;
    spcF = cookiePart.slice(SPC_F_PREFIX.length).trim();
  } else {
    const eq = cookiePart.indexOf('=');
    if (eq <= 0) {
      if (cookieOptional) {
        return { ok: true, username, password, cookieDomain: '', spcF: '', error: '' };
      }
      return {
        ok: false,
        username: '',
        password: '',
        cookieDomain: '',
        spcF: '',
        error: 'Cookie SPC_F không hợp lệ.'
      };
    }
    domain = cookiePart.slice(0, eq).trim();
    const rest = cookiePart.slice(eq + 1).trim();
    if (rest.toUpperCase().startsWith(SPC_F_PREFIX)) {
      spcF = rest.slice(SPC_F_PREFIX.length).trim();
    } else {
      const nameEq = rest.indexOf('=');
      if (nameEq >= 0) {
        spcF = rest.slice(nameEq + 1).trim();
      } else if (cookieOptional) {
        spcF = rest;
      } else {
        return {
          ok: false,
          username: '',
          password: '',
          cookieDomain: '',
          spcF: '',
          error: 'Cookie phải có dạng .shopee.vn=SPC_F=... hoặc SPC_F=...'
        };
      }
    }
  }

  if (!cookieOptional && (!domain || !spcF)) {
    return {
      ok: false,
      username: '',
      password: '',
      cookieDomain: '',
      spcF: '',
      error: 'Domain hoặc giá trị SPC_F không hợp lệ.'
    };
  }

  return {
    ok: true,
    username,
    password,
    cookieDomain: domain,
    spcF,
    error: ''
  };
}

/**
 * Masks password in `user|pass|...` login strings for safe UI display and logs.
 */
export function maskBuyerLoginLine(line: string): string {
  const parts = (line ?? '').split('|');
  if (parts.length < 2) return (line ?? '').trim();
  const user = parts[0].trim();
  const rest = parts.slice(2).join('|').trim();
  return rest ? `${user}|***|${rest}` : `${user}|***`;
}

/**
 * Creates a runtime `BrowserProfileDto` for a Harvest Buyer Account using a negative ID
 * (`-account.id`) so it can never collide with Seller `browser_profiles` (`id > 0`).
 */
export function toHarvestBuyerRuntimeProfile(
  account: HarvestBuyerAccountDto,
  proxyUrl: string | null
): BrowserProfileDto {
  return {
    id: -account.id,
    name: account.displayName || account.username || `Buyer #${account.id}`,
    lane: 'harvest',
    loginType: 'direct',
    subaccountUser: null,
    proxyUrl: proxyUrl?.trim() || null,
    notes: null,
    partitionKey: account.partitionKey || `persist:harvest-buyer-${account.id}`,
    shopCount: 0,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt
  };
}

/**
 * Builds a safe isolated Electron partition key for Check Account workers.
 */
export function sanitizeCheckPartitionKey(username: string): string {
  const normalized = (username ?? '').trim().toLowerCase();
  const cleaned = normalized
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  const hash = createHash('sha256').update(normalized).digest('hex').slice(0, 10);
  return `persist:harvest-check-${cleaned || 'anon'}-${hash}`;
}

export function isBuyerSessionCookieObject(cookie: Pick<Cookie, 'domain' | 'name' | 'value'>): boolean {
  const domain = (cookie.domain ?? '').toLowerCase();
  const name = (cookie.name ?? '').toUpperCase();
  const value = (cookie.value ?? '').trim();
  return (
    domain.includes('shopee') &&
    (name === 'SPC_ST' || name === 'SPC_EC') &&
    value.length > 5 &&
    value !== '-'
  );
}

export async function getBuyerSessionStatus(
  partitionKey: string
): Promise<{ hasSessionCookie: boolean; cookieCount: number }> {
  const ses = session.fromPartition(partitionKey, { cache: true });
  const cookies = await ses.cookies.get({});
  const shopeeCookies = cookies.filter((c) => (c.domain ?? '').toLowerCase().includes('shopee'));
  const hasSessionCookie = shopeeCookies.some((c) => isBuyerSessionCookieObject(c));
  return {
    hasSessionCookie,
    cookieCount: shopeeCookies.length
  };
}

export async function hasBuyerSessionCookie(partitionKey: string): Promise<boolean> {
  const status = await getBuyerSessionStatus(partitionKey);
  return status.hasSessionCookie;
}

/**
 * Injects `SPC_F` into a Buyer partition.
 * Electron requires an explicit `url` alongside `domain`.
 */
export async function injectBuyerSpcFCookie(
  partitionKey: string,
  cookieDomain: string,
  spcF: string
): Promise<void> {
  const trimmedValue = (spcF ?? '').trim();
  if (!trimmedValue) return;
  const ses = session.fromPartition(partitionKey, { cache: true });
  const domain = (cookieDomain ?? '').trim() || DEFAULT_COOKIE_DOMAIN;
  const expSeconds = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
  await ses.cookies.set({
    url: SHOPEE_BUYER_HOME_URL,
    name: 'SPC_F',
    value: trimmedValue,
    domain,
    path: '/',
    secure: true,
    httpOnly: false,
    sameSite: 'lax',
    expirationDate: expSeconds
  });
}

/**
 * Copies all non-expired Shopee cookies from `srcPartitionKey` to `destPartitionKey`,
 * constructing the explicit `url` required by Electron's `cookies.set`.
 */
export async function copyShopeeCookiesBetweenPartitions(
  srcPartitionKey: string,
  destPartitionKey: string
): Promise<number> {
  const srcSes = session.fromPartition(srcPartitionKey, { cache: true });
  const destSes = session.fromPartition(destPartitionKey, { cache: true });
  const allCookies = await srcSes.cookies.get({});
  const nowSec = Date.now() / 1000;
  let copied = 0;

  for (const c of allCookies) {
    const rawDomain = (c.domain ?? '').trim();
    if (!rawDomain.toLowerCase().includes('shopee')) continue;
    if (!c.name) continue;
    if (
      typeof c.expirationDate === 'number' &&
      c.expirationDate > 0 &&
      c.expirationDate <= nowSec
    ) {
      continue;
    }

    const host = rawDomain.replace(/^\.+/, '');
    if (!host) continue;
    const path = c.path && c.path.startsWith('/') ? c.path : '/';
    const scheme = c.secure ? 'https' : 'http';
    const url = `${scheme}://${host}${path}`;

    try {
      await destSes.cookies.set({
        url,
        name: c.name,
        value: c.value,
        ...(rawDomain.startsWith('.') ? { domain: rawDomain } : {}),
        path,
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        sameSite:
          c.sameSite === 'no_restriction' ||
          c.sameSite === 'lax' ||
          c.sameSite === 'strict' ||
          c.sameSite === 'unspecified'
            ? c.sameSite
            : 'unspecified',
        ...(typeof c.expirationDate === 'number' && c.expirationDate > 0
          ? { expirationDate: c.expirationDate }
          : {})
      });
      copied++;
    } catch {
      // Skip malformed cookies safely without blocking other session cookies
    }
  }

  return copied;
}

/**
 * Injects decrypted legacy Chrome Shopee cookies into an Electron partition.
 * Skips expired cookies and flushes the cookie store to disk.
 */
export async function injectLegacyShopeeCookies(
  partitionKey: string,
  cookies: HarvestLegacyCookieDto[]
): Promise<{ injected: number; hasSession: boolean }> {
  const ses = session.fromPartition(partitionKey, { cache: true });
  const nowSec = Date.now() / 1000;
  let injected = 0;
  let hasSession = false;

  for (const c of cookies) {
    const rawDomain = (c.domain ?? '').trim();
    if (!rawDomain.toLowerCase().includes('shopee')) continue;
    if (!c.name) continue;
    if (
      typeof c.expirationDate === 'number' &&
      c.expirationDate > 0 &&
      c.expirationDate <= nowSec
    ) {
      continue;
    }

    const host = rawDomain.replace(/^\.+/, '');
    if (!host) continue;
    const path = c.path && c.path.startsWith('/') ? c.path : '/';
    const scheme = c.secure ? 'https' : 'http';
    const url = `${scheme}://${host}${path}`;
    const sameSite =
      c.sameSite === 'no_restriction' ||
      c.sameSite === 'lax' ||
      c.sameSite === 'strict' ||
      c.sameSite === 'unspecified'
        ? c.sameSite
        : 'unspecified';

    try {
      await ses.cookies.set({
        url,
        name: c.name,
        value: c.value,
        ...(rawDomain.startsWith('.') ? { domain: rawDomain } : {}),
        path,
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        sameSite,
        ...(typeof c.expirationDate === 'number' && c.expirationDate > 0
          ? { expirationDate: c.expirationDate }
          : {})
      });
      injected++;
      if (isBuyerSessionCookieObject({ domain: rawDomain, name: c.name, value: c.value })) {
        hasSession = true;
      }
    } catch {
      // Skip malformed cookies safely without blocking other session cookies
    }
  }

  if (injected > 0) {
    try {
      await ses.cookies.flushStore();
    } catch {
      // flushStore is best-effort
    }
  }

  return { injected, hasSession };
}

export type LoginPageClassification =
  | 'network_error'
  | 'traffic_blocked'
  | 'wrong_credentials'
  | 'account_locked'
  | 'needs_manual'
  | 'unknown';

/**
 * Pure classifier matching legacy `ShopeeSessionBootstrapper.ClassifyLoginPageState`.
 * `/verify/traffic` MUST be checked BEFORE generic `/verify`.
 */
export function classifyLoginPageState(url: string, alertText: string): LoginPageClassification {
  const u = (url ?? '').toLowerCase();
  const t = (alertText ?? '').toLowerCase();

  if (u.startsWith('chrome-error://')) {
    return 'network_error';
  }

  if (u.includes('/verify/traffic')) {
    return 'traffic_blocked';
  }

  if (
    t.includes('incorrect') ||
    t.includes('wrong password') ||
    t.includes('không chính xác') ||
    t.includes('khong chinh xac') ||
    t.includes('không đúng') ||
    t.includes('khong dung') ||
    t.includes('sai mật khẩu') ||
    t.includes('sai mat khau') ||
    t.includes('mật khẩu sai') ||
    t.includes('mat khau sai') ||
    t.includes('sai tài khoản') ||
    t.includes('sai tai khoan') ||
    t.includes('bị sai') ||
    t.includes('account and/or password') ||
    t.includes('username or password')
  ) {
    return 'wrong_credentials';
  }

  if (
    t.includes('bị khóa') ||
    t.includes('bi khoa') ||
    t.includes('tạm khóa') ||
    t.includes('tam khoa') ||
    t.includes('bị cấm') ||
    t.includes('bi cam') ||
    t.includes('vô hiệu hóa') ||
    t.includes('vo hieu hoa') ||
    t.includes('không tồn tại') ||
    t.includes('khong ton tai') ||
    t.includes('banned') ||
    t.includes('frozen') ||
    t.includes('suspended') ||
    t.includes('locked') ||
    t.includes('does not exist') ||
    t.includes('not exist')
  ) {
    return 'account_locked';
  }

  if (
    u.includes('/verify') ||
    t.includes('captcha') ||
    t.includes('otp') ||
    t.includes('mã xác') ||
    t.includes('ma xac') ||
    t.includes('xác minh') ||
    t.includes('xac minh')
  ) {
    return 'needs_manual';
  }

  return 'unknown';
}

export interface LoginFormProbeResult {
  hasForm: boolean;
  userRect: { x: number; y: number; width: number; height: number } | null;
  passRect: { x: number; y: number; width: number; height: number } | null;
  submitRect: { x: number; y: number; width: number; height: number } | null;
  alertText: string;
}

export type EnsureBuyerLoginOutcome =
  | 'logged_in'
  | 'skipped_no_credentials'
  | 'wrong_credentials'
  | 'account_locked'
  | 'needs_manual'
  | 'traffic_blocked'
  | 'network_error'
  | 'timeout'
  | 'aborted';

export interface EnsureBuyerLoggedInResult {
  outcome: EnsureBuyerLoginOutcome;
  alreadyLoggedIn?: boolean;
  reason?: string;
  url?: string;
}

export interface EnsureBuyerLoggedInDeps {
  hasSessionCookie: (partitionKey: string) => Promise<boolean>;
  injectSpcF: (partitionKey: string, cookieDomain: string, spcF: string) => Promise<void>;
  navigate: (url: string) => Promise<void>;
  getUrl: () => Promise<string>;
  probePage: () => Promise<LoginFormProbeResult>;
  clickAt: (x: number, y: number) => Promise<void>;
  clearFocusedInput: () => Promise<void>;
  typeText: (text: string, signal?: AbortSignal) => Promise<void>;
  pressEnter: () => Promise<void>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  onLog?: (level: LogLevel, message: string) => void;
}

export interface EnsureBuyerLoggedInOptions {
  partitionKey: string;
  displayName: string;
  openWithShopeeAccount: boolean;
  shopeeAccountLogin: string;
  forceFormCheck?: boolean;
  formWaitMs?: number;
  outcomeWaitMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
  deps: EnsureBuyerLoggedInDeps;
}

function rectCenter(r: { x: number; y: number; width: number; height: number }): {
  x: number;
  y: number;
} {
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return sleepAbortable(ms, signal).catch(() => undefined);
}

/**
 * Ensures a Buyer partition has a live Shopee session cookie (`SPC_ST` / `SPC_EC`),
 * using trusted CDP typing/clicking on the login form when needed.
 */
export async function ensureBuyerLoggedIn(
  opts: EnsureBuyerLoggedInOptions
): Promise<EnsureBuyerLoggedInResult> {
  const {
    partitionKey,
    displayName,
    openWithShopeeAccount,
    shopeeAccountLogin,
    forceFormCheck = false,
    formWaitMs = 25_000,
    outcomeWaitMs = 65_000,
    pollMs = 2_000,
    signal,
    deps
  } = opts;
  const sleepFn = deps.sleep ?? defaultSleep;
  const nowFn = deps.now ?? Date.now;

  if (signal?.aborted) {
    return { outcome: 'aborted', reason: 'Đã dừng bởi người dùng.' };
  }

  if (!forceFormCheck) {
    const loggedIn = await deps.hasSessionCookie(partitionKey);
    if (loggedIn) {
      return { outcome: 'logged_in', alreadyLoggedIn: true };
    }
  }

  if (!openWithShopeeAccount || !shopeeAccountLogin.trim()) {
    return { outcome: 'skipped_no_credentials', reason: 'Không bật tự đăng nhập hoặc thiếu thông tin.' };
  }

  const parsed = parseBuyerLoginLine(shopeeAccountLogin, { cookieOptional: true });
  if (!parsed.ok || !parsed.username || !parsed.password) {
    return {
      outcome: 'wrong_credentials',
      reason: parsed.error || 'Chuỗi đăng nhập thiếu username hoặc password.'
    };
  }

  if (parsed.spcF) {
    try {
      await deps.injectSpcF(partitionKey, parsed.cookieDomain, parsed.spcF);
    } catch (err) {
      deps.onLog?.(
        'warn',
        `[${displayName}] Không nạp được cookie SPC_F: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  deps.onLog?.('info', `[${displayName}] Đang mở trang đăng nhập Shopee Buyer...`);
  try {
    await deps.navigate(SHOPEE_BUYER_LOGIN_URL);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (signal?.aborted) return { outcome: 'aborted', reason: msg };
    return { outcome: 'network_error', reason: msg };
  }

  // Phase 1: Wait up to 25s for cookie / block / visible login form
  const formDeadline = nowFn() + formWaitMs;
  let formProbe: LoginFormProbeResult | null = null;
  let lastUrl = SHOPEE_BUYER_LOGIN_URL;

  while (nowFn() <= formDeadline) {
    if (signal?.aborted) return { outcome: 'aborted', reason: 'Đã dừng bởi người dùng.' };

    if (await deps.hasSessionCookie(partitionKey)) {
      return { outcome: 'logged_in', alreadyLoggedIn: false, url: lastUrl };
    }

    lastUrl = (await deps.getUrl().catch(() => lastUrl)) || lastUrl;
    const probe = await deps.probePage().catch(
      (): LoginFormProbeResult => ({
        hasForm: false,
        userRect: null,
        passRect: null,
        submitRect: null,
        alertText: ''
      })
    );

    const state = classifyLoginPageState(lastUrl, probe.alertText);
    if (state === 'network_error') {
      return { outcome: 'network_error', reason: `Lỗi mạng (${lastUrl})`, url: lastUrl };
    }
    if (state === 'traffic_blocked') {
      return { outcome: 'traffic_blocked', reason: `Bị chặn lưu lượng (${lastUrl})`, url: lastUrl };
    }
    if (state === 'needs_manual') {
      return {
        outcome: 'needs_manual',
        reason: probe.alertText.trim() || `Cần xác minh thủ công (${lastUrl})`,
        url: lastUrl
      };
    }

    if (probe.hasForm && probe.userRect && probe.passRect) {
      formProbe = probe;
      break;
    }

    const wait = Math.min(1000, Math.max(0, formDeadline - nowFn()));
    if (wait <= 0) break;
    await sleepFn(wait, signal);
  }

  if (signal?.aborted) return { outcome: 'aborted', reason: 'Đã dừng bởi người dùng.' };

  if (!formProbe || !formProbe.userRect || !formProbe.passRect) {
    const finalState = classifyLoginPageState(lastUrl, '');
    if (finalState === 'traffic_blocked') {
      return { outcome: 'traffic_blocked', reason: `Bị chặn lưu lượng (${lastUrl})`, url: lastUrl };
    }
    if (finalState === 'network_error') {
      return { outcome: 'network_error', reason: `Lỗi mạng (${lastUrl})`, url: lastUrl };
    }
    if (finalState === 'needs_manual') {
      return { outcome: 'needs_manual', reason: `Cần xác minh (${lastUrl})`, url: lastUrl };
    }
    return {
      outcome: 'timeout',
      reason: 'Không thấy form đăng nhập Shopee sau thời gian chờ.',
      url: lastUrl
    };
  }

  // Phase 2: Trusted human-paced typing & submit
  try {
    const uc = rectCenter(formProbe.userRect);
    await deps.clickAt(uc.x, uc.y);
    await deps.clearFocusedInput();
    await deps.typeText(parsed.username, signal);
    await sleepFn(250, signal);

    const pc = rectCenter(formProbe.passRect);
    await deps.clickAt(pc.x, pc.y);
    await deps.clearFocusedInput();
    await deps.typeText(parsed.password, signal);
    await sleepFn(300, signal);

    if (formProbe.submitRect) {
      const sc = rectCenter(formProbe.submitRect);
      await deps.clickAt(sc.x, sc.y);
    } else {
      await deps.pressEnter();
    }
  } catch (err) {
    if (signal?.aborted) return { outcome: 'aborted', reason: 'Đã dừng bởi người dùng.' };
    return {
      outcome: 'network_error',
      reason: `Lỗi thao tác form đăng nhập: ${err instanceof Error ? err.message : String(err)}`,
      url: lastUrl
    };
  }

  // Phase 3: Poll up to 65s for login outcome
  const outcomeDeadline = nowFn() + outcomeWaitMs;
  let lastAlert = '';

  while (nowFn() <= outcomeDeadline) {
    if (signal?.aborted) return { outcome: 'aborted', reason: 'Đã dừng bởi người dùng.' };

    await sleepFn(Math.min(pollMs, Math.max(0, outcomeDeadline - nowFn())), signal);
    if (signal?.aborted) return { outcome: 'aborted', reason: 'Đã dừng bởi người dùng.' };

    if (await deps.hasSessionCookie(partitionKey)) {
      return { outcome: 'logged_in', alreadyLoggedIn: false, url: lastUrl };
    }

    lastUrl = (await deps.getUrl().catch(() => lastUrl)) || lastUrl;
    const probe = await deps.probePage().catch(
      (): LoginFormProbeResult => ({
        hasForm: false,
        userRect: null,
        passRect: null,
        submitRect: null,
        alertText: ''
      })
    );
    if (probe.alertText.trim()) lastAlert = probe.alertText.trim();

    const state = classifyLoginPageState(lastUrl, probe.alertText);
    if (state === 'wrong_credentials') {
      return {
        outcome: 'wrong_credentials',
        reason: lastAlert || 'Sai tài khoản hoặc mật khẩu Shopee.',
        url: lastUrl
      };
    }
    if (state === 'account_locked') {
      return {
        outcome: 'account_locked',
        reason: lastAlert || 'Tài khoản Shopee bị khóa hoặc không tồn tại.',
        url: lastUrl
      };
    }
    if (state === 'traffic_blocked') {
      return {
        outcome: 'traffic_blocked',
        reason: lastAlert || `Bị chặn lưu lượng (${lastUrl})`,
        url: lastUrl
      };
    }
    if (state === 'network_error') {
      return {
        outcome: 'network_error',
        reason: `Lỗi mạng (${lastUrl})`,
        url: lastUrl
      };
    }
    if (state === 'needs_manual') {
      return {
        outcome: 'needs_manual',
        reason: lastAlert || `Cần giải Captcha / OTP (${lastUrl})`,
        url: lastUrl
      };
    }

    if (nowFn() >= outcomeDeadline) break;
  }

  return {
    outcome: 'timeout',
    reason: lastAlert || 'Hết thời gian chờ kết quả đăng nhập Shopee.',
    url: lastUrl
  };
}

/**
 * Read-only DOM probe for Shopee buyer login form bounding boxes & alert text.
 */
export function pageProbeBuyerLoginForm(): LoginFormProbeResult {
  const toRect = (el: Element | null) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  };

  const userEl = document.querySelector('input[name="loginKey"]');
  const passEl = document.querySelector('input[name="password"]');
  const submitCandidates = Array.from(document.querySelectorAll('button[type="submit"], form button'));
  let submitEl: Element | null = null;
  for (const btn of submitCandidates) {
    const txt = (btn.textContent || '').trim().toLowerCase();
    if (btn.getAttribute('type') === 'submit' || txt.includes('đăng nhập') || txt.includes('log in')) {
      const rect = toRect(btn);
      if (rect) {
        submitEl = btn;
        break;
      }
    }
  }

  const alertTexts: string[] = [];
  const alertEls = document.querySelectorAll(
    '[role="alert"], .shopee-form-item__error, [class*="error"], [class*="alert"], [class*="toast"], main div'
  );
  for (const el of Array.from(alertEls)) {
    const role = (el.getAttribute('role') || '').toLowerCase();
    const cls = (typeof el.className === 'string' ? el.className : '').toLowerCase();
    const isLikelyAlert =
      role === 'alert' ||
      cls.includes('error') ||
      cls.includes('alert') ||
      cls.includes('toast');
    if (!isLikelyAlert) continue;
    const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
    if (text && text.length <= 240) {
      alertTexts.push(text);
    }
  }

  return {
    hasForm: Boolean(toRect(userEl) && toRect(passEl)),
    userRect: toRect(userEl),
    passRect: toRect(passEl),
    submitRect: toRect(submitEl),
    alertText: [...new Set(alertTexts)].join(' | ').slice(0, 500)
  };
}
