import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BrowserProfileDto } from '@new-shopee-tools/shared-contracts';
import {
  attemptSellerAutoLogin,
  classifySellerLoginState,
  createEmptySellerLoginProbe,
  isHotmailRelatedUrl,
  isVerificationCodeUrl,
  resolveSellerLoginCredentials,
  VerifyCodeHotmailWatcher,
  type SellerAutoLoginDeps,
  type SellerLoginPageProbe
} from '../src/main/flows/seller-auto-login';

function makeProfile(overrides: Partial<BrowserProfileDto> = {}): BrowserProfileDto {
  return {
    id: 1,
    name: 'owner:staff01',
    lane: 'xem',
    loginType: 'subaccount',
    subaccountUser: 'owner:staff01',
    phone: '0901234567',
    password: 'SuperSecretPassword!@#',
    proxyUrl: null,
    notes: null,
    partitionKey: 'persist:profile-1',
    shopCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  };
}

function makeFormProbe(overrides: Partial<SellerLoginPageProbe> = {}): SellerLoginPageProbe {
  return {
    ...createEmptySellerLoginProbe(),
    hasForm: true,
    userRect: { x: 100, y: 100, width: 200, height: 36 },
    passRect: { x: 100, y: 160, width: 200, height: 36 },
    submitRect: { x: 100, y: 220, width: 200, height: 40 },
    submitDisabled: false,
    ...overrides
  };
}

function makeAutoLoginDeps(overrides: Partial<SellerAutoLoginDeps> = {}) {
  let clock = 0;
  const logs: Array<{ level: string; source: string; message: string }> = [];
  const deps: SellerAutoLoginDeps = {
    getUrl: vi.fn(async () => 'https://subaccount.shopee.com/login'),
    probePage: vi.fn(async () => makeFormProbe()),
    clickAt: vi.fn(async () => undefined),
    clearFocusedInput: vi.fn(async () => undefined),
    typeText: vi.fn(async () => undefined),
    pressEnter: vi.fn(async () => undefined),
    detachDebugger: vi.fn(),
    openHotmail: vi.fn(async () => true),
    sleep: vi.fn(async (ms: number) => {
      clock += ms;
    }),
    now: vi.fn(() => clock),
    onLog: vi.fn((level, source, message) => {
      logs.push({ level, source, message });
    }),
    ...overrides
  };
  return { deps, logs, getClock: () => clock, advanceClock: (ms: number) => { clock += ms; } };
}

describe('resolveSellerLoginCredentials', () => {
  it('returns hasPassword: false when password is null, empty, or whitespace for both subaccount and direct', () => {
    for (const loginType of ['subaccount', 'direct'] as const) {
      for (const password of [null, undefined, '', '   ']) {
        const res = resolveSellerLoginCredentials(makeProfile({ loginType, password }));
        expect(res.hasPassword).toBe(false);
        expect(res.password).toBe('');
        expect(res.skipReason).toBeTruthy();
      }
    }
  });

  it('follows username priority: subaccountUser > no-space name > phone (when name has spaces) > name', () => {
    expect(
      resolveSellerLoginCredentials(
        makeProfile({
          subaccountUser: 'sub_override',
          name: 'nospace_name',
          phone: '0999888777'
        })
      )
    ).toMatchObject({ username: 'sub_override', hasPassword: true });

    expect(
      resolveSellerLoginCredentials(
        makeProfile({
          subaccountUser: '   ',
          name: 'my_shop_login',
          phone: '0999888777'
        })
      )
    ).toMatchObject({ username: 'my_shop_login', hasPassword: true });

    expect(
      resolveSellerLoginCredentials(
        makeProfile({
          subaccountUser: null,
          name: 'Shop Truc Tiep A',
          phone: '0999888777'
        })
      )
    ).toMatchObject({ username: '0999888777', hasPassword: true });

    expect(
      resolveSellerLoginCredentials(
        makeProfile({
          subaccountUser: null,
          name: 'Shop Truc Tiep A',
          phone: ''
        })
      )
    ).toMatchObject({ username: 'Shop Truc Tiep A', hasPassword: true });
  });
});

describe('isHotmailRelatedUrl', () => {
  it('matches official Hotmail/Outlook/Microsoft login domains and subdomains', () => {
    const validUrls = [
      'https://hotmail.com',
      'https://www.hotmail.com/',
      'https://outlook.live.com/mail/0/',
      'https://login.live.com/login.srf?wa=wsignin1.0',
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
      'https://outlook.office.com/mail/',
      'https://outlook.office365.com/mail/inbox',
      'https://account.live.com/proofs/manage'
    ];
    for (const url of validUrls) {
      expect(isHotmailRelatedUrl(url)).toBe(true);
    }
  });

  it('rejects non-Microsoft URLs, spoofed suffixes, non-http(s) schemes, and invalid URLs', () => {
    const invalidUrls = [
      'https://shopee.vn',
      'https://evil-hotmail.com',
      'https://hotmail.com.evil.com',
      'javascript:alert(1)',
      'ftp://hotmail.com',
      'not-a-url',
      ''
    ];
    for (const url of invalidUrls) {
      expect(isHotmailRelatedUrl(url)).toBe(false);
    }
  });
});

describe('isVerificationCodeUrl & classifySellerLoginState', () => {
  it('classifies /verify/traffic as traffic_blocked, never needs_verify_code', () => {
    const url = 'https://banhang.shopee.vn/verify/traffic?anti_bot=1';
    expect(isVerificationCodeUrl(url)).toBe(false);
    expect(classifySellerLoginState(url, createEmptySellerLoginProbe(), 'direct')).toBe('traffic_blocked');
  });

  it('classifies /verify/captcha as needs_captcha without OTP, and needs_verify_code WITH OTP input/text', () => {
    const url = 'https://subaccount.shopee.com/verify/captcha?scene=login';
    expect(isVerificationCodeUrl(url)).toBe(false);
    expect(classifySellerLoginState(url, createEmptySellerLoginProbe(), 'subaccount')).toBe('needs_captcha');
    expect(
      classifySellerLoginState(
        url,
        { ...createEmptySellerLoginProbe(), hasVerifyCodeInput: true },
        'subaccount'
      )
    ).toBe('needs_verify_code');
    expect(
      classifySellerLoginState(
        url,
        { ...createEmptySellerLoginProbe(), hasVerifyCodeText: true },
        'subaccount'
      )
    ).toBe('needs_verify_code');
  });

  it('classifies /verify/email, /verify/otp, /verify?scene=email as needs_verify_code', () => {
    for (const url of [
      'https://subaccount.shopee.com/verify/email',
      'https://banhang.shopee.vn/verify/otp',
      'https://accounts.shopee.vn/verify?scene=email'
    ]) {
      expect(isVerificationCodeUrl(url)).toBe(true);
      expect(classifySellerLoginState(url, createEmptySellerLoginProbe(), 'subaccount')).toBe(
        'needs_verify_code'
      );
    }
  });

  it('classifies in-page OTP on subaccount /login as needs_verify_code', () => {
    const url = 'https://subaccount.shopee.com/login';
    expect(
      classifySellerLoginState(
        url,
        { ...createEmptySellerLoginProbe(), hasForm: true, hasVerifyCodeInput: true },
        'subaccount'
      )
    ).toBe('needs_verify_code');
    expect(
      classifySellerLoginState(
        url,
        { ...createEmptySellerLoginProbe(), hasForm: true, hasVerifyCodeText: true },
        'subaccount'
      )
    ).toBe('needs_verify_code');
  });

  it('classifies wrong credentials and account locked alert text', () => {
    expect(
      classifySellerLoginState(
        'https://subaccount.shopee.com/login',
        makeFormProbe({ alertText: 'Tài khoản hoặc mật khẩu không chính xác.' }),
        'subaccount'
      )
    ).toBe('wrong_credentials');
    expect(
      classifySellerLoginState(
        'https://banhang.shopee.vn/account/signin',
        makeFormProbe({ alertText: 'Tài khoản của bạn đã bị khóa.' }),
        'direct'
      )
    ).toBe('account_locked');
  });

  it('classifies authenticated subaccount /account and banhang / without form as logged_in', () => {
    expect(
      classifySellerLoginState(
        'https://subaccount.shopee.com/account',
        createEmptySellerLoginProbe(),
        'subaccount'
      )
    ).toBe('logged_in');
    expect(
      classifySellerLoginState(
        'https://banhang.shopee.vn/',
        createEmptySellerLoginProbe(),
        'direct'
      )
    ).toBe('logged_in');
    expect(
      classifySellerLoginState(
        'https://subaccount.shopee.com/account',
        createEmptySellerLoginProbe(),
        'direct'
      )
    ).toBe('loading');
  });
});

describe('attemptSellerAutoLogin', () => {
  it('skips immediately without touching browser or Hotmail when password is empty', async () => {
    const { deps, logs } = makeAutoLoginDeps();
    const res = await attemptSellerAutoLogin({
      profile: makeProfile({ password: '' }),
      deps
    });

    expect(res.outcome).toBe('skipped_no_password');
    expect(deps.probePage).not.toHaveBeenCalled();
    expect(deps.clickAt).not.toHaveBeenCalled();
    expect(deps.typeText).not.toHaveBeenCalled();
    expect(deps.openHotmail).not.toHaveBeenCalled();
    expect(logs.some((l) => l.message.includes('Không có mật khẩu'))).toBe(true);
  });

  it('fills credentials via trusted input, clicks re-probed submit button, detaches debugger, returns logged_in, and never logs password', async () => {
    const secret = 'UltraSecret#2026!';
    let phase = 0;
    const { deps, logs } = makeAutoLoginDeps({
      getUrl: vi.fn(async () =>
        phase >= 2 ? 'https://subaccount.shopee.com/account' : 'https://subaccount.shopee.com/login'
      ),
      probePage: vi.fn(async () => {
        if (phase === 0) {
          phase = 1;
          return makeFormProbe({ submitDisabled: true });
        }
        if (phase === 1) {
          phase = 2;
          return makeFormProbe({ submitDisabled: false, submitRect: { x: 120, y: 240, width: 180, height: 40 } });
        }
        return createEmptySellerLoginProbe();
      })
    });

    const res = await attemptSellerAutoLogin({
      profile: makeProfile({ password: secret }),
      deps
    });

    expect(res.outcome).toBe('logged_in');
    expect(deps.typeText).toHaveBeenNthCalledWith(1, 'owner:staff01', undefined);
    expect(deps.typeText).toHaveBeenNthCalledWith(2, secret, undefined);
    expect(deps.clickAt).toHaveBeenNthCalledWith(3, 210, 260);
    expect(deps.pressEnter).not.toHaveBeenCalled();
    expect(deps.detachDebugger).toHaveBeenCalledTimes(1);
    expect(deps.openHotmail).not.toHaveBeenCalled();
    for (const entry of logs) {
      expect(entry.message).not.toContain(secret);
    }
    expect(res.message).not.toContain(secret);
  });

  it('detects needs_verify_code via /verify/email URL, detaches debugger, and opens Hotmail ONCE', async () => {
    let submitted = false;
    const { deps } = makeAutoLoginDeps({
      getUrl: vi.fn(async () =>
        submitted
          ? 'https://subaccount.shopee.com/verify/email?scene=login'
          : 'https://subaccount.shopee.com/login'
      ),
      probePage: vi.fn(async () =>
        submitted ? createEmptySellerLoginProbe() : makeFormProbe()
      ),
      clickAt: vi.fn(async (_x, y) => {
        if (y === 240) submitted = true;
      })
    });

    const res = await attemptSellerAutoLogin({
      profile: makeProfile(),
      deps
    });

    expect(res).toMatchObject({ outcome: 'needs_verify_code', openedHotmail: true });
    expect(deps.detachDebugger).toHaveBeenCalledTimes(1);
    expect(deps.openHotmail).toHaveBeenCalledTimes(1);
  });

  it('detects in-page needs_verify_code on /login, detaches debugger, and opens Hotmail ONCE', async () => {
    let submitted = false;
    const { deps } = makeAutoLoginDeps({
      getUrl: vi.fn(async () => 'https://subaccount.shopee.com/login'),
      probePage: vi.fn(async () =>
        submitted
          ? { ...createEmptySellerLoginProbe(), hasVerifyCodeInput: true, hasVerifyCodeText: true }
          : makeFormProbe()
      ),
      clickAt: vi.fn(async (_x, y) => {
        if (y === 240) submitted = true;
      })
    });

    const res = await attemptSellerAutoLogin({
      profile: makeProfile(),
      deps
    });

    expect(res).toMatchObject({ outcome: 'needs_verify_code', openedHotmail: true });
    expect(deps.detachDebugger).toHaveBeenCalledTimes(1);
    expect(deps.openHotmail).toHaveBeenCalledTimes(1);
  });

  it('detects needs_captcha and does NOT open Hotmail', async () => {
    let submitted = false;
    const { deps } = makeAutoLoginDeps({
      getUrl: vi.fn(async () =>
        submitted
          ? 'https://subaccount.shopee.com/verify/captcha'
          : 'https://subaccount.shopee.com/login'
      ),
      probePage: vi.fn(async () =>
        submitted
          ? { ...createEmptySellerLoginProbe(), hasCaptchaWidget: true }
          : makeFormProbe()
      ),
      clickAt: vi.fn(async (_x, y) => {
        if (y === 240) submitted = true;
      })
    });

    const res = await attemptSellerAutoLogin({
      profile: makeProfile(),
      deps
    });

    expect(res.outcome).toBe('needs_captcha');
    expect(deps.openHotmail).not.toHaveBeenCalled();
    expect(deps.detachDebugger).toHaveBeenCalledTimes(1);
  });

  it('stops immediately on wrong_credentials without retrying', async () => {
    let submitted = false;
    const { deps, logs } = makeAutoLoginDeps({
      getUrl: vi.fn(async () => 'https://subaccount.shopee.com/login'),
      probePage: vi.fn(async () =>
        submitted
          ? makeFormProbe({ alertText: 'Sai mật khẩu đăng nhập.' })
          : makeFormProbe()
      ),
      clickAt: vi.fn(async (_x, y) => {
        if (y === 240) submitted = true;
      })
    });

    const res = await attemptSellerAutoLogin({
      profile: makeProfile(),
      deps
    });

    expect(res.outcome).toBe('wrong_credentials');
    expect(res.message).toContain('Sai mật khẩu');
    expect(deps.typeText).toHaveBeenCalledTimes(2);
    expect(deps.openHotmail).not.toHaveBeenCalled();
    for (const l of logs) {
      expect(l.message).not.toContain('SuperSecretPassword!@#');
    }
  });

  it('falls back to pressEnter when submit button remains disabled or missing', async () => {
    let step = 0;
    const { deps } = makeAutoLoginDeps({
      getUrl: vi.fn(async () =>
        step >= 3 ? 'https://banhang.shopee.vn/' : 'https://banhang.shopee.vn/account/signin'
      ),
      probePage: vi.fn(async () => {
        step++;
        if (step <= 3) return makeFormProbe({ submitDisabled: true });
        return createEmptySellerLoginProbe();
      }),
      pressEnter: vi.fn(async () => {
        step = 3;
      })
    });

    const res = await attemptSellerAutoLogin({
      profile: makeProfile({ loginType: 'direct' }),
      deps
    });

    expect(res.outcome).toBe('logged_in');
    expect(deps.pressEnter).toHaveBeenCalledTimes(1);
    expect(deps.detachDebugger).toHaveBeenCalledTimes(1);
  });

  it('opens Hotmail without typing when already on verify-code screen in Phase 1', async () => {
    const { deps } = makeAutoLoginDeps({
      getUrl: vi.fn(async () => 'https://subaccount.shopee.com/verify/email'),
      probePage: vi.fn(async () => ({
        ...createEmptySellerLoginProbe(),
        hasVerifyCodeInput: true
      }))
    });

    const res = await attemptSellerAutoLogin({
      profile: makeProfile(),
      deps
    });

    expect(res).toMatchObject({ outcome: 'needs_verify_code', openedHotmail: true });
    expect(deps.clickAt).not.toHaveBeenCalled();
    expect(deps.typeText).not.toHaveBeenCalled();
    expect(deps.openHotmail).toHaveBeenCalledTimes(1);
  });
});

describe('VerifyCodeHotmailWatcher', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires onVerifyCodeDetected once when tab transitions from captcha to needs_verify_code, then stops polling', async () => {
    const profile = makeProfile();
    let pollCount = 0;
    const onVerifyCodeDetected = vi.fn(async () => undefined);
    const watcher = new VerifyCodeHotmailWatcher({
      pollMs: 500,
      timeoutMs: 10_000,
      getTabState: vi.fn(() => ({
        url: pollCount >= 2 ? 'https://subaccount.shopee.com/verify/email' : 'https://subaccount.shopee.com/verify/captcha',
        destroyed: false
      })),
      probeTab: vi.fn(async () => {
        pollCount++;
        return pollCount >= 2
          ? { ...createEmptySellerLoginProbe(), hasVerifyCodeInput: true }
          : { ...createEmptySellerLoginProbe(), hasCaptchaWidget: true };
      }),
      onVerifyCodeDetected
    });

    watcher.watchTab(profile, 'tab-1');
    await vi.advanceTimersByTimeAsync(500);
    expect(onVerifyCodeDetected).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(500);
    expect(onVerifyCodeDetected).toHaveBeenCalledTimes(1);
    expect(onVerifyCodeDetected).toHaveBeenCalledWith(
      profile,
      'tab-1',
      'https://subaccount.shopee.com/verify/email'
    );

    await vi.advanceTimersByTimeAsync(5000);
    expect(pollCount).toBe(2);
    expect(onVerifyCodeDetected).toHaveBeenCalledTimes(1);
  });

  it('stops cleanly when tab logs in, closes, or is cancelled', async () => {
    const profile = makeProfile();
    let destroyed = false;
    let url = 'https://subaccount.shopee.com/login';
    const probeTab = vi.fn(async () => makeFormProbe());
    const onVerifyCodeDetected = vi.fn();

    const watcher = new VerifyCodeHotmailWatcher({
      pollMs: 300,
      timeoutMs: 10_000,
      getTabState: vi.fn(() => (destroyed ? null : { url, destroyed: false })),
      probeTab,
      onVerifyCodeDetected
    });

    // Logged in stops watcher
    watcher.watchTab(profile, 'tab-login');
    url = 'https://subaccount.shopee.com/account';
    probeTab.mockResolvedValueOnce(createEmptySellerLoginProbe());
    await vi.advanceTimersByTimeAsync(300);
    expect(probeTab).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(probeTab).toHaveBeenCalledTimes(1);

    // Closed tab stops watcher
    destroyed = true;
    watcher.watchTab(profile, 'tab-closed');
    await vi.advanceTimersByTimeAsync(1500);
    expect(probeTab).toHaveBeenCalledTimes(1);

    // Cancelled stops watcher
    destroyed = false;
    url = 'https://subaccount.shopee.com/login';
    watcher.watchTab(profile, 'tab-cancel');
    watcher.cancelTab('tab-cancel');
    await vi.advanceTimersByTimeAsync(1500);
    expect(probeTab).toHaveBeenCalledTimes(1);
    expect(onVerifyCodeDetected).not.toHaveBeenCalled();
  });

  it('deduplicates repeated watchTab calls for the same tabId', async () => {
    const profile = makeProfile();
    const probeTab = vi.fn(async () => makeFormProbe());
    const watcher = new VerifyCodeHotmailWatcher({
      pollMs: 500,
      timeoutMs: 10_000,
      getTabState: vi.fn(() => ({ url: 'https://subaccount.shopee.com/login', destroyed: false })),
      probeTab,
      onVerifyCodeDetected: vi.fn()
    });

    watcher.watchTab(profile, 'tab-dup');
    watcher.watchTab(profile, 'tab-dup');
    watcher.watchTab(profile, 'tab-dup');

    await vi.advanceTimersByTimeAsync(500);
    expect(probeTab).toHaveBeenCalledTimes(1);
    watcher.cancelAll();
  });
});
