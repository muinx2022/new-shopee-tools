import type { BrowserProfileDto, LoginType, LogLevel } from '@new-shopee-tools/shared-contracts';
import { classifyShopeeTabAlert, isBanhangUrl, isSubaccountUrl } from '../shopee-url-classifier';

export const HOTMAIL_URL = 'https://hotmail.com';

const HOTMAIL_DOMAINS = [
  'hotmail.com',
  'outlook.live.com',
  'outlook.office.com',
  'outlook.office365.com',
  'login.live.com',
  'login.microsoftonline.com',
  'account.live.com'
];

const VERIFY_PATH_OR_QUERY_RE = /\/verify(\/|\?|$)/i;
const OTP_PATH_RE = /\/(otp|2fa|vcode)(\/|$)/i;

const WRONG_CREDENTIAL_PHRASES = [
  'incorrect',
  'wrong password',
  'invalid password',
  'invalid credentials',
  'khong chinh xac',
  'khong dung',
  'sai mat khau',
  'mat khau sai',
  'sai tai khoan',
  'bi sai',
  'account and/or password',
  'username or password'
];

const ACCOUNT_LOCKED_PHRASES = [
  'bi khoa',
  'tam khoa',
  'bi cam',
  'vo hieu hoa',
  'khong ton tai',
  'banned',
  'frozen',
  'suspended',
  'locked',
  'does not exist',
  'not exist',
  'account disabled'
];

function normalizeText(raw: string | null | undefined): string {
  const nf = (raw || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
  let out = '';
  for (const ch of nf) {
    const code = ch.charCodeAt(0);
    if (code >= 0x300 && code <= 0x36f) continue;
    out += ch === 'đ' ? 'd' : ch;
  }
  return out;
}

export function isHotmailRelatedUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  if (!host) return false;
  return HOTMAIL_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export interface ResolvedSellerCredentials {
  username: string;
  password: string;
  hasPassword: boolean;
  skipReason?: string;
}

export function resolveSellerLoginCredentials(
  profile: Pick<BrowserProfileDto, 'loginType' | 'name' | 'subaccountUser' | 'phone' | 'password'>
): ResolvedSellerCredentials {
  const password = (profile.password ?? '').trim();
  const subaccountUser = (profile.subaccountUser ?? '').trim();
  const trimmedName = (profile.name ?? '').trim();
  const phone = (profile.phone ?? '').trim();

  let username = '';
  if (subaccountUser) {
    username = subaccountUser;
  } else if (trimmedName && !/\s/.test(trimmedName)) {
    username = trimmedName;
  } else if (phone) {
    username = phone;
  } else {
    username = trimmedName;
  }

  if (!password) {
    return {
      username,
      password: '',
      hasPassword: false,
      skipReason: 'Không có mật khẩu Shopee trong app — bỏ qua tự động đăng nhập.'
    };
  }
  if (!username) {
    return {
      username: '',
      password,
      hasPassword: true,
      skipReason: 'Thiếu tên đăng nhập Shopee trong app — bỏ qua tự động đăng nhập.'
    };
  }
  return {
    username,
    password,
    hasPassword: true
  };
}

export interface SellerLoginElementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SellerLoginPageProbe {
  hasForm: boolean;
  userRect: SellerLoginElementRect | null;
  passRect: SellerLoginElementRect | null;
  submitRect: SellerLoginElementRect | null;
  submitDisabled: boolean;
  hasVerifyCodeInput: boolean;
  hasVerifyCodeText: boolean;
  hasCaptchaWidget: boolean;
  alertText: string;
}

export function createEmptySellerLoginProbe(): SellerLoginPageProbe {
  return {
    hasForm: false,
    userRect: null,
    passRect: null,
    submitRect: null,
    submitDisabled: false,
    hasVerifyCodeInput: false,
    hasVerifyCodeText: false,
    hasCaptchaWidget: false,
    alertText: ''
  };
}

/**
 * Self-contained DOM probe executed via `fn.toString()` inside Electron `executeJavaScript`.
 * MUST have ZERO references to outer functions, variables, regex constants, or imports.
 */
export function pageProbeSellerLoginState(): SellerLoginPageProbe {
  const _norm = (s: string | null | undefined): string => {
    const nf = String(s || '').replace(/\s+/g, ' ').trim().toLowerCase().normalize('NFD');
    let out = '';
    for (let i = 0; i < nf.length; i++) {
      const ch = nf[i];
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === 'đ' ? 'd' : ch;
    }
    return out;
  };

  const isVisible = (el: Element | null): boolean => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (!(r.width > 0 && r.height > 0)) return false;
    const cs = window.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    const opacity = parseFloat(cs.opacity || '1');
    if (!isNaN(opacity) && opacity <= 0) return false;
    return true;
  };

  const toRect = (el: Element | null): SellerLoginElementRect | null => {
    if (!el || !isVisible(el)) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left, y: r.top, width: r.width, height: r.height };
  };

  const isDisabledInput = (el: Element): boolean => {
    const input = el as HTMLInputElement;
    return Boolean(input.disabled) || el.getAttribute('aria-disabled') === 'true';
  };

  let passEl: HTMLInputElement | null = null;
  const passSelectors = [
    '.login-card input[type="password"]',
    'input[name="password"]',
    'input[type="password"]'
  ];
  for (let i = 0; i < passSelectors.length; i++) {
    const list = document.querySelectorAll(passSelectors[i]);
    for (let j = 0; j < list.length; j++) {
      const el = list[j] as HTMLInputElement;
      if (isVisible(el) && !isDisabledInput(el)) {
        passEl = el;
        break;
      }
    }
    if (passEl) break;
  }

  let userEl: HTMLInputElement | null = null;
  let submitEl: Element | null = null;
  let submitDisabled = false;

  if (passEl) {
    const container: ParentNode =
      passEl.closest(
        'form, .login-card, [class*="login-box"], [class*="login-form"], [class*="login-container"], main'
      ) || document;

    const userSelectors = [
      'input[name="loginKey"]',
      'input[name="username"]',
      'input[name="account"]',
      'input[autocomplete="username"]'
    ];
    for (let i = 0; i < userSelectors.length; i++) {
      const list = document.querySelectorAll(userSelectors[i]);
      for (let j = 0; j < list.length; j++) {
        const el = list[j] as HTMLInputElement;
        if (el !== passEl && isVisible(el) && !isDisabledInput(el)) {
          userEl = el;
          break;
        }
      }
      if (userEl) break;
    }

    if (!userEl) {
      const allowedTypes: Record<string, boolean> = {
        '': true,
        text: true,
        email: true,
        tel: true
      };
      const inputs = container.querySelectorAll('input');
      let bestBeforePass: HTMLInputElement | null = null;
      for (let i = 0; i < inputs.length; i++) {
        const el = inputs[i] as HTMLInputElement;
        if (el === passEl || !isVisible(el) || isDisabledInput(el)) continue;
        const typeAttr = String(el.getAttribute('type') || '').trim().toLowerCase();
        if (!allowedTypes[typeAttr]) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 80) continue;
        const meta = _norm(
          (el.getAttribute('placeholder') || '') +
            ' ' +
            (el.getAttribute('name') || '') +
            ' ' +
            (el.getAttribute('aria-label') || '')
        );
        if (typeAttr === 'search' || meta.indexOf('tim kiem') >= 0 || meta.indexOf('search') >= 0) {
          continue;
        }
        const autoComp = String(el.getAttribute('autocomplete') || '').trim().toLowerCase();
        if (autoComp === 'one-time-code' || el.maxLength === 1) continue;
        const pos = el.compareDocumentPosition(passEl);
        if ((pos & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
          bestBeforePass = el;
        }
      }
      userEl = bestBeforePass;
    }

    const secondaryRe =
      /\b(qr|sms|facebook|google|apple|hien|an|show|hide)\b|quen mat khau|forgot|dang ky|sign up|register|tai khoan chinh|main\/sub|subaccount|gui lai|resend|quay lai|back|huy|cancel/;
    const exactLoginRe = /^(dang nhap|log\s*in|sign\s*in)$/;
    const partialLoginRe = /dang nhap|log\s*in|sign\s*in/;
    const passRectTmp = passEl.getBoundingClientRect();
    const btnList = container.querySelectorAll('button, [role="button"], input[type="submit"]');
    let bestScore = 0;
    let bestBelowPass = false;

    for (let i = 0; i < btnList.length; i++) {
      const btn = btnList[i];
      if (!isVisible(btn)) continue;
      const rawText =
        btn.tagName.toLowerCase() === 'input'
          ? (btn as HTMLInputElement).value
          : btn.textContent || btn.getAttribute('aria-label') || '';
      const text = _norm(rawText);
      if (text && secondaryRe.test(text)) continue;

      const cls = String(typeof btn.className === 'string' ? btn.className : '').toLowerCase();
      const typeAttr = String(btn.getAttribute('type') || '').trim().toLowerCase();
      let score = 0;
      if (text && exactLoginRe.test(text)) {
        score = 3;
      } else if (typeAttr === 'submit') {
        score = 2;
      } else if (
        (cls.indexOf('primary') >= 0 || cls.indexOf('submit') >= 0) &&
        text &&
        partialLoginRe.test(text)
      ) {
        score = 1;
      }
      if (score === 0) continue;

      const br = btn.getBoundingClientRect();
      const belowPass = br.top >= passRectTmp.top;
      if (score > bestScore || (score === bestScore && belowPass && !bestBelowPass)) {
        bestScore = score;
        bestBelowPass = belowPass;
        submitEl = btn;
      }
    }

    if (submitEl) {
      const btnEl = submitEl as HTMLButtonElement;
      const cls = String(typeof submitEl.className === 'string' ? submitEl.className : '').toLowerCase();
      submitDisabled =
        btnEl.disabled === true ||
        submitEl.getAttribute('aria-disabled') === 'true' ||
        cls.indexOf('disabled') >= 0;
    }
  }

  let hasVerifyCodeInput = false;
  const verifyInputRe =
    /ma xac minh|ma xac nhan|nhap ma|verification code|verify code|email code|security code|\botp\b|\bvcode\b/;
  const verifyTypes: Record<string, boolean> = {
    '': true,
    text: true,
    tel: true,
    number: true
  };
  const allInputs = document.querySelectorAll('input');
  let singleCharOtpBoxes = 0;
  for (let i = 0; i < allInputs.length; i++) {
    const el = allInputs[i] as HTMLInputElement;
    if (el === userEl || el === passEl || !isVisible(el) || isDisabledInput(el)) continue;
    const autoComp = String(el.getAttribute('autocomplete') || '').trim().toLowerCase();
    if (autoComp === 'one-time-code') {
      hasVerifyCodeInput = true;
      break;
    }
    if (el.maxLength === 1) {
      singleCharOtpBoxes++;
      if (singleCharOtpBoxes >= 4) {
        hasVerifyCodeInput = true;
        break;
      }
    }
    const typeAttr = String(el.getAttribute('type') || '').trim().toLowerCase();
    if (!verifyTypes[typeAttr]) continue;
    const meta = _norm(
      (el.getAttribute('name') || '') +
        ' ' +
        (el.getAttribute('id') || '') +
        ' ' +
        (el.getAttribute('placeholder') || '') +
        ' ' +
        (el.getAttribute('aria-label') || '')
    );
    if (meta && verifyInputRe.test(meta)) {
      hasVerifyCodeInput = true;
      break;
    }
  }

  let verifyScopeText = '';
  const scopeSelectors =
    '[role="dialog"], .eds-modal, .shopee-modal, .login-card, main, form, [class*="verify"], [class*="otp"], [class*="modal"], [class*="dialog"]';
  const scopeEls = document.querySelectorAll(scopeSelectors);
  const scopeParts: string[] = [];
  let totalLen = 0;
  for (let i = 0; i < scopeEls.length && totalLen < 6000; i++) {
    const el = scopeEls[i] as HTMLElement;
    if (!isVisible(el)) continue;
    const txt = (el.innerText || el.textContent || '').trim();
    if (!txt) continue;
    const remaining = 6000 - totalLen;
    const chunk = txt.length > remaining ? txt.slice(0, remaining) : txt;
    scopeParts.push(chunk);
    totalLen += chunk.length;
  }
  if (scopeParts.length === 0 && document.body) {
    const bodyTxt = (document.body.innerText || document.body.textContent || '').trim();
    verifyScopeText = bodyTxt.slice(0, 6000);
  } else {
    verifyScopeText = scopeParts.join(' ');
  }
  const normScopeText = _norm(verifyScopeText);
  const verifyTextRe =
    /nhap ma xac minh|nhap ma xac nhan|ma xac minh|ma xac nhan|xac minh qua email|xac minh bang email|xac minh email|gui ma xac minh|gui ma xac nhan|gui lai ma|chon phuong thuc xac minh|phuong thuc xac minh|xac minh danh tinh|xac minh bao mat|verification code|verify by email|verify via email|email verification|enter the code|enter verification code|send verification code|resend code|choose a verification method|security verification|verify your account|one-time password|\botp\b/;
  const hasVerifyCodeText = verifyTextRe.test(normScopeText);

  let hasCaptchaWidget = false;
  const captchaEls = document.querySelectorAll(
    'iframe[src*="captcha"], iframe[src*="verify"], [class*="captcha"], [id*="captcha"]'
  );
  for (let i = 0; i < captchaEls.length; i++) {
    const el = captchaEls[i];
    if (!isVisible(el)) continue;
    const r = el.getBoundingClientRect();
    if (r.width > 40 && r.height > 40) {
      hasCaptchaWidget = true;
      break;
    }
  }
  if (!hasCaptchaWidget) {
    const captchaTextRe =
      /keo de hoan thanh|slide to complete|complete the puzzle|hinh ghep|giai ma captcha|\bcaptcha\b/;
    if (captchaTextRe.test(normScopeText)) {
      hasCaptchaWidget = true;
    }
  }

  const alertTexts: string[] = [];
  const seenAlerts: Record<string, boolean> = {};
  const alertEls = document.querySelectorAll(
    '[role="alert"], .eds-form-item__error, .shopee-form-item__error, .eds-message, [class*="error"], [class*="alert"], [class*="toast"]'
  );
  for (let i = 0; i < alertEls.length; i++) {
    const el = alertEls[i] as HTMLElement;
    if (!isVisible(el)) continue;
    const raw = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (raw.length < 3 || raw.length > 300) continue;
    const key = _norm(raw);
    if (!key || seenAlerts[key]) continue;
    seenAlerts[key] = true;
    alertTexts.push(raw);
  }

  const userRect = toRect(userEl);
  const passRect = toRect(passEl);
  const submitRect = toRect(submitEl);

  return {
    hasForm: Boolean(passRect),
    userRect,
    passRect,
    submitRect,
    submitDisabled,
    hasVerifyCodeInput,
    hasVerifyCodeText,
    hasCaptchaWidget,
    alertText: alertTexts.join(' | ')
  };
}

export function isVerificationCodeUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const lower = rawUrl.toLowerCase();
  if (lower.includes('/verify/traffic') || lower.includes('/verify/captcha')) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const isShopeeHost =
    host === 'banhang.shopee.vn' ||
    host === 'subaccount.shopee.com' ||
    host === 'accounts.shopee.vn' ||
    host === 'shopee.vn' ||
    host.endsWith('.shopee.vn') ||
    host.endsWith('.shopee.com');
  if (!isShopeeHost) return false;
  const pathAndSearch = `${parsed.pathname}${parsed.search}`;
  return VERIFY_PATH_OR_QUERY_RE.test(pathAndSearch) || OTP_PATH_RE.test(parsed.pathname);
}

export type SellerLoginStateKind =
  | 'network_error'
  | 'traffic_blocked'
  | 'wrong_credentials'
  | 'account_locked'
  | 'needs_verify_code'
  | 'needs_captcha'
  | 'logged_in'
  | 'login_form'
  | 'loading';

export function classifySellerLoginState(
  url: string,
  probe: SellerLoginPageProbe,
  loginType: LoginType
): SellerLoginStateKind {
  const rawUrl = url ?? '';
  const u = rawUrl.toLowerCase();
  const normAlert = normalizeText(probe.alertText);

  if (u.startsWith('chrome-error://')) {
    return 'network_error';
  }
  if (u.includes('/verify/traffic')) {
    return 'traffic_blocked';
  }
  if (normAlert && WRONG_CREDENTIAL_PHRASES.some((phrase) => normAlert.includes(phrase))) {
    return 'wrong_credentials';
  }
  if (normAlert && ACCOUNT_LOCKED_PHRASES.some((phrase) => normAlert.includes(phrase))) {
    return 'account_locked';
  }
  if (probe.hasVerifyCodeInput || probe.hasVerifyCodeText || isVerificationCodeUrl(rawUrl)) {
    return 'needs_verify_code';
  }
  if (/\/verify\/captcha/i.test(u) || probe.hasCaptchaWidget) {
    return 'needs_captcha';
  }
  if (
    !probe.hasForm &&
    classifyShopeeTabAlert(rawUrl) === null &&
    (loginType === 'subaccount' ? isSubaccountUrl(rawUrl) || isBanhangUrl(rawUrl) : isBanhangUrl(rawUrl))
  ) {
    return 'logged_in';
  }
  if (probe.hasForm) {
    return 'login_form';
  }
  return 'loading';
}

export type SellerAutoLoginOutcome =
  | 'logged_in'
  | 'skipped_no_password'
  | 'skipped_no_username'
  | 'needs_verify_code'
  | 'needs_captcha'
  | 'wrong_credentials'
  | 'account_locked'
  | 'traffic_blocked'
  | 'network_error'
  | 'form_not_found'
  | 'timeout'
  | 'aborted';

export interface SellerAutoLoginResult {
  outcome: SellerAutoLoginOutcome;
  message: string;
  url?: string;
  openedHotmail?: boolean;
}

export interface SellerAutoLoginDeps {
  getUrl: () => Promise<string>;
  probePage: () => Promise<SellerLoginPageProbe>;
  clickAt: (x: number, y: number) => Promise<void>;
  clearFocusedInput: () => Promise<void>;
  typeText: (text: string, signal?: AbortSignal) => Promise<void>;
  pressEnter: () => Promise<void>;
  detachDebugger?: () => void;
  openHotmail?: () => Promise<boolean>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  onLog?: (level: LogLevel, source: string, message: string) => void;
}

export interface SellerAutoLoginOptions {
  profile: Pick<BrowserProfileDto, 'name' | 'loginType' | 'subaccountUser' | 'phone' | 'password'>;
  deps: SellerAutoLoginDeps;
  signal?: AbortSignal;
  formWaitMs?: number;
  outcomeWaitMs?: number;
  pollMs?: number;
}

function defaultAbortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    return signal?.aborted
      ? Promise.reject(new Error('Đã dừng bởi người dùng.'))
      : Promise.resolve();
  }
  if (signal?.aborted) {
    return Promise.reject(new Error('Đã dừng bởi người dùng.'));
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Đã dừng bởi người dùng.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function rectCenter(rect: SellerLoginElementRect): { x: number; y: number } {
  return {
    x: rect.x + rect.width / 2,
    y: rect.y + rect.height / 2
  };
}

export async function attemptSellerAutoLogin(
  opts: SellerAutoLoginOptions
): Promise<SellerAutoLoginResult> {
  const {
    profile,
    deps,
    signal,
    formWaitMs = 10_000,
    outcomeWaitMs = 25_000,
    pollMs = 600
  } = opts;
  const sleepFn = deps.sleep ?? defaultAbortableSleep;
  const nowFn = deps.now ?? Date.now;

  if (signal?.aborted) {
    return { outcome: 'aborted', message: 'Đã dừng bởi người dùng.' };
  }

  const creds = resolveSellerLoginCredentials(profile);
  if (!creds.hasPassword) {
    deps.onLog?.(
      'info',
      'auto-login',
      `[${profile.name}] Không có mật khẩu Shopee trong app — bỏ qua tự đăng nhập, chờ đăng nhập thủ công.`
    );
    return {
      outcome: 'skipped_no_password',
      message: creds.skipReason || 'Không có mật khẩu Shopee trong app — bỏ qua tự động đăng nhập.'
    };
  }
  if (!creds.username) {
    deps.onLog?.(
      'warn',
      'auto-login',
      `[${profile.name}] Thiếu tên đăng nhập Shopee trong app — bỏ qua tự đăng nhập, chờ đăng nhập thủ công.`
    );
    return {
      outcome: 'skipped_no_username',
      message: creds.skipReason || 'Thiếu tên đăng nhập Shopee trong app — bỏ qua tự động đăng nhập.'
    };
  }

  // Phase 1: Wait for login form or immediate terminal/verify state
  const formDeadline = nowFn() + formWaitMs;
  let lastUrl = '';
  let formProbe: SellerLoginPageProbe | null = null;

  do {
    if (signal?.aborted) {
      return { outcome: 'aborted', message: 'Đã dừng bởi người dùng.' };
    }
    lastUrl = (await deps.getUrl().catch(() => lastUrl)) || lastUrl;
    const probe = await deps.probePage().catch(() => createEmptySellerLoginProbe());
    const state = classifySellerLoginState(lastUrl, probe, profile.loginType);

    if (state === 'logged_in') {
      return {
        outcome: 'logged_in',
        url: lastUrl,
        message: 'Tài khoản đã đăng nhập sẵn.'
      };
    }
    if (state === 'needs_verify_code') {
      const openedHotmail = Boolean(await deps.openHotmail?.());
      deps.onLog?.(
        'info',
        'auto-login',
        `[${profile.name}] Shopee yêu cầu nhập mã xác minh — ${openedHotmail ? 'đã mở sẵn hotmail.com để bạn lấy mã.' : 'vui lòng kiểm tra email lấy mã.'}`
      );
      return {
        outcome: 'needs_verify_code',
        url: lastUrl,
        openedHotmail,
        message: 'Shopee yêu cầu nhập mã xác minh — đã mở sẵn hotmail.com để bạn lấy mã.'
      };
    }
    if (state === 'needs_captcha') {
      deps.onLog?.(
        'warn',
        'auto-login',
        `[${profile.name}] Shopee yêu cầu xác minh Captcha thủ công.`
      );
      return {
        outcome: 'needs_captcha',
        url: lastUrl,
        message: 'Shopee yêu cầu xác minh Captcha thủ công.'
      };
    }
    if (state === 'traffic_blocked') {
      return {
        outcome: 'traffic_blocked',
        url: lastUrl,
        message: `Shopee tạm chặn lưu lượng (/verify/traffic): ${lastUrl}`
      };
    }
    if (state === 'network_error') {
      return {
        outcome: 'network_error',
        url: lastUrl,
        message: `Lỗi mạng khi tải trang đăng nhập (${lastUrl}).`
      };
    }
    if (state === 'login_form' && probe.userRect && probe.passRect) {
      formProbe = probe;
      break;
    }

    const remaining = formDeadline - nowFn();
    if (remaining <= 0) break;
    try {
      await sleepFn(Math.min(400, remaining), signal);
    } catch {
      if (signal?.aborted) {
        return { outcome: 'aborted', message: 'Đã dừng bởi người dùng.' };
      }
    }
  } while (nowFn() <= formDeadline);

  if (signal?.aborted) {
    return { outcome: 'aborted', message: 'Đã dừng bởi người dùng.' };
  }
  if (!formProbe || !formProbe.userRect || !formProbe.passRect) {
    return {
      outcome: 'form_not_found',
      url: lastUrl,
      message: 'Không tìm thấy ô nhập tài khoản/mật khẩu — chờ đăng nhập thủ công.'
    };
  }

  // Phase 2: Fill credentials using trusted CDP input (never log password)
  deps.onLog?.('info', 'auto-login', `[${profile.name}] Tự động đăng nhập Shopee (${creds.username})...`);
  try {
    const userCenter = rectCenter(formProbe.userRect);
    await deps.clickAt(userCenter.x, userCenter.y);
    await deps.clearFocusedInput();
    await deps.typeText(creds.username, signal);
    await sleepFn(250, signal);

    const passCenter = rectCenter(formProbe.passRect);
    await deps.clickAt(passCenter.x, passCenter.y);
    await deps.clearFocusedInput();
    await deps.typeText(creds.password, signal);
    await sleepFn(350, signal);

    const afterType = await deps.probePage().catch(() => createEmptySellerLoginProbe());
    if (afterType.submitRect && !afterType.submitDisabled) {
      const submitCenter = rectCenter(afterType.submitRect);
      await deps.clickAt(submitCenter.x, submitCenter.y);
    } else if (afterType.submitRect) {
      await sleepFn(300, signal);
      const retryProbe = await deps.probePage().catch(() => createEmptySellerLoginProbe());
      if (retryProbe.submitRect && !retryProbe.submitDisabled) {
        const submitCenter = rectCenter(retryProbe.submitRect);
        await deps.clickAt(submitCenter.x, submitCenter.y);
      } else {
        await deps.pressEnter();
      }
    } else {
      await deps.pressEnter();
    }
  } catch (err) {
    if (signal?.aborted) {
      return { outcome: 'aborted', message: 'Đã dừng bởi người dùng.' };
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    deps.onLog?.('warn', 'auto-login', `[${profile.name}] Lỗi khi điền form đăng nhập: ${errMsg}`);
    return {
      outcome: 'network_error',
      url: lastUrl,
      message: 'Không thể hoàn tất thao tác tự đăng nhập — vui lòng đăng nhập thủ công.'
    };
  } finally {
    deps.detachDebugger?.();
  }

  if (signal?.aborted) {
    return { outcome: 'aborted', message: 'Đã dừng bởi người dùng.' };
  }

  // Phase 3: Poll for login outcome
  const outcomeDeadline = nowFn() + outcomeWaitMs;
  const initialWait = Math.min(800, Math.max(0, outcomeDeadline - nowFn()));
  if (initialWait > 0) {
    try {
      await sleepFn(initialWait, signal);
    } catch {
      if (signal?.aborted) {
        return { outcome: 'aborted', message: 'Đã dừng bởi người dùng.' };
      }
    }
  }

  do {
    if (signal?.aborted) {
      return { outcome: 'aborted', message: 'Đã dừng bởi người dùng.' };
    }
    lastUrl = (await deps.getUrl().catch(() => lastUrl)) || lastUrl;
    const probe = await deps.probePage().catch(() => createEmptySellerLoginProbe());
    const state = classifySellerLoginState(lastUrl, probe, profile.loginType);

    if (state === 'logged_in') {
      try {
        await sleepFn(500, signal);
      } catch {
        if (signal?.aborted) {
          return { outcome: 'aborted', message: 'Đã dừng bởi người dùng.' };
        }
      }
      if (signal?.aborted) {
        return { outcome: 'aborted', message: 'Đã dừng bởi người dùng.' };
      }
      const confirmUrl = (await deps.getUrl().catch(() => lastUrl)) || lastUrl;
      const confirmProbe = await deps.probePage().catch(() => createEmptySellerLoginProbe());
      const confirmState = classifySellerLoginState(confirmUrl, confirmProbe, profile.loginType);
      lastUrl = confirmUrl;
      if (confirmState === 'logged_in') {
        deps.onLog?.('success', 'auto-login', `[${profile.name}] Tự động đăng nhập Shopee thành công.`);
        return {
          outcome: 'logged_in',
          url: confirmUrl,
          message: 'Tự động đăng nhập Shopee thành công.'
        };
      }
      if (confirmState === 'needs_verify_code') {
        deps.onLog?.(
          'info',
          'auto-login',
          `[${profile.name}] Đã tự đăng nhập — Shopee yêu cầu mã xác minh email.`
        );
        const openedHotmail = Boolean(await deps.openHotmail?.());
        return {
          outcome: 'needs_verify_code',
          url: confirmUrl,
          openedHotmail,
          message: 'Đã tự đăng nhập — Shopee yêu cầu mã xác minh (đã mở sẵn tab hotmail.com để bạn lấy mã).'
        };
      }
      if (confirmState === 'needs_captcha') {
        deps.onLog?.(
          'warn',
          'auto-login',
          `[${profile.name}] Đã tự đăng nhập — đang chờ bạn hoàn tất xác minh Captcha trên trình duyệt.`
        );
        return {
          outcome: 'needs_captcha',
          url: confirmUrl,
          message: 'Đã tự đăng nhập — đang chờ bạn hoàn tất xác minh Captcha trên trình duyệt.'
        };
      }
      if (confirmState === 'wrong_credentials') {
        const msg = confirmProbe.alertText.trim() || 'Sai tài khoản hoặc mật khẩu Shopee.';
        deps.onLog?.('warn', 'auto-login', `[${profile.name}] ${msg}`);
        return { outcome: 'wrong_credentials', url: confirmUrl, message: msg };
      }
      if (confirmState === 'account_locked') {
        const msg = confirmProbe.alertText.trim() || 'Tài khoản Shopee bị khoá hoặc không tồn tại.';
        deps.onLog?.('warn', 'auto-login', `[${profile.name}] ${msg}`);
        return { outcome: 'account_locked', url: confirmUrl, message: msg };
      }
      if (confirmState === 'traffic_blocked') {
        return {
          outcome: 'traffic_blocked',
          url: confirmUrl,
          message: `Shopee tạm chặn lưu lượng (/verify/traffic): ${confirmUrl}`
        };
      }
      if (confirmState === 'network_error') {
        return {
          outcome: 'network_error',
          url: confirmUrl,
          message: `Lỗi mạng khi đăng nhập (${confirmUrl}).`
        };
      }
    } else if (state === 'needs_verify_code') {
      deps.onLog?.(
        'info',
        'auto-login',
        `[${profile.name}] Đã tự đăng nhập — Shopee yêu cầu mã xác minh email.`
      );
      const openedHotmail = Boolean(await deps.openHotmail?.());
      return {
        outcome: 'needs_verify_code',
        url: lastUrl,
        openedHotmail,
        message: 'Đã tự đăng nhập — Shopee yêu cầu mã xác minh (đã mở sẵn tab hotmail.com để bạn lấy mã).'
      };
    } else if (state === 'needs_captcha') {
      deps.onLog?.(
        'warn',
        'auto-login',
        `[${profile.name}] Đã tự đăng nhập — đang chờ bạn hoàn tất xác minh Captcha trên trình duyệt.`
      );
      return {
        outcome: 'needs_captcha',
        url: lastUrl,
        message: 'Đã tự đăng nhập — đang chờ bạn hoàn tất xác minh Captcha trên trình duyệt.'
      };
    } else if (state === 'wrong_credentials') {
      const msg = probe.alertText.trim() || 'Sai tài khoản hoặc mật khẩu Shopee.';
      deps.onLog?.('warn', 'auto-login', `[${profile.name}] ${msg}`);
      return { outcome: 'wrong_credentials', url: lastUrl, message: msg };
    } else if (state === 'account_locked') {
      const msg = probe.alertText.trim() || 'Tài khoản Shopee bị khoá hoặc không tồn tại.';
      deps.onLog?.('warn', 'auto-login', `[${profile.name}] ${msg}`);
      return { outcome: 'account_locked', url: lastUrl, message: msg };
    } else if (state === 'traffic_blocked') {
      return {
        outcome: 'traffic_blocked',
        url: lastUrl,
        message: `Shopee tạm chặn lưu lượng (/verify/traffic): ${lastUrl}`
      };
    } else if (state === 'network_error') {
      return {
        outcome: 'network_error',
        url: lastUrl,
        message: `Lỗi mạng khi đăng nhập (${lastUrl}).`
      };
    }

    const remaining = outcomeDeadline - nowFn();
    if (remaining <= 0) break;
    try {
      await sleepFn(Math.min(pollMs, remaining), signal);
    } catch {
      if (signal?.aborted) {
        return { outcome: 'aborted', message: 'Đã dừng bởi người dùng.' };
      }
    }
  } while (nowFn() <= outcomeDeadline);

  return {
    outcome: 'timeout',
    url: lastUrl,
    message: 'Đã thử tự đăng nhập nhưng chưa thấy phản hồi hoàn tất — hãy kiểm tra trực tiếp trên trình duyệt.'
  };
}

export interface VerifyCodeWatcherDeps {
  getTabState: (tabId: string) => { url: string; destroyed: boolean } | null;
  probeTab: (tabId: string) => Promise<SellerLoginPageProbe>;
  onVerifyCodeDetected: (
    profile: BrowserProfileDto,
    tabId: string,
    url: string
  ) => Promise<void> | void;
  onLog?: (level: LogLevel, source: string, message: string) => void;
  pollMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

interface WatcherEntry {
  timer: ReturnType<typeof setTimeout> | null;
  deadline: number;
  cancelled: boolean;
}

export class VerifyCodeHotmailWatcher {
  private readonly entries = new Map<string, WatcherEntry>();
  private readonly pollMs: number;
  private readonly timeoutMs: number;
  private readonly nowFn: () => number;

  constructor(private readonly deps: VerifyCodeWatcherDeps) {
    this.pollMs = deps.pollMs ?? 1200;
    this.timeoutMs = deps.timeoutMs ?? 120_000;
    this.nowFn = deps.now ?? Date.now;
  }

  watchTab(profile: BrowserProfileDto, tabId: string): void {
    this.cancelTab(tabId);
    const entry: WatcherEntry = {
      timer: null,
      deadline: this.nowFn() + this.timeoutMs,
      cancelled: false
    };
    this.entries.set(tabId, entry);
    this.scheduleNext(profile, tabId, entry);
  }

  cancelTab(tabId: string): void {
    const existing = this.entries.get(tabId);
    if (!existing) return;
    existing.cancelled = true;
    if (existing.timer !== null) {
      clearTimeout(existing.timer);
      existing.timer = null;
    }
    this.entries.delete(tabId);
  }

  cancelAll(): void {
    for (const tabId of [...this.entries.keys()]) {
      this.cancelTab(tabId);
    }
  }

  private scheduleNext(profile: BrowserProfileDto, tabId: string, entry: WatcherEntry): void {
    if (entry.cancelled || this.entries.get(tabId) !== entry) return;
    const timer = setTimeout(() => {
      entry.timer = null;
      void this.tick(profile, tabId, entry);
    }, this.pollMs);
    timer.unref?.();
    entry.timer = timer;
  }

  private async tick(profile: BrowserProfileDto, tabId: string, entry: WatcherEntry): Promise<void> {
    if (entry.cancelled || this.entries.get(tabId) !== entry) return;

    const tabState = this.deps.getTabState(tabId);
    if (!tabState || tabState.destroyed) {
      this.cancelTab(tabId);
      return;
    }
    if (this.nowFn() >= entry.deadline) {
      this.cancelTab(tabId);
      return;
    }

    const probe = await this.deps.probeTab(tabId).catch(() => createEmptySellerLoginProbe());
    if (entry.cancelled || this.entries.get(tabId) !== entry) return;

    const tabStateAfter = this.deps.getTabState(tabId);
    if (!tabStateAfter || tabStateAfter.destroyed) {
      this.cancelTab(tabId);
      return;
    }

    const state = classifySellerLoginState(tabStateAfter.url, probe, profile.loginType);
    if (state === 'needs_verify_code') {
      this.cancelTab(tabId);
      try {
        await this.deps.onVerifyCodeDetected(profile, tabId, tabStateAfter.url);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.deps.onLog?.(
          'warn',
          'auto-login',
          `[${profile.name}] Không mở được tab hotmail.com khi phát hiện mã xác minh: ${msg}`
        );
      }
      return;
    }

    if (state === 'logged_in' || state === 'traffic_blocked') {
      this.cancelTab(tabId);
      return;
    }

    if (this.nowFn() >= entry.deadline) {
      this.cancelTab(tabId);
      return;
    }

    this.scheduleNext(profile, tabId, entry);
  }
}
