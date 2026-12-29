import { describe, expect, it } from 'vitest';
import {
  buildRendererLoadTarget,
  resolveInitialMainWindowSize,
  resolveWindowKindFromSearch,
  sanitizeViewportBounds,
  shouldAutoRevealBrowserOnAttention,
  shouldInterceptBrowserWindowClose
} from '../src/main/window-routing';
import {
  formatActiveFlowSummary,
  hasActiveFlows,
  IDLE_FLOW_PROGRESS,
  resolveProfileScopedXemProgress
} from '../src/renderer/src/flow-status-utils';

describe('window-routing helpers', () => {
  describe('resolveInitialMainWindowSize', () => {
    it('returns default 1360x1200 on large displays', () => {
      expect(resolveInitialMainWindowSize({ width: 2560, height: 1392 })).toEqual({
        width: 1360,
        height: 1200
      });
    });

    it('clamps height with margin on 1080p workArea', () => {
      expect(resolveInitialMainWindowSize({ width: 1920, height: 1032 })).toEqual({
        width: 1360,
        height: 1000
      });
    });

    it('clamps both dimensions safely on small laptop displays', () => {
      expect(resolveInitialMainWindowSize({ width: 1280, height: 720 })).toEqual({
        width: 1248,
        height: 688
      });
    });

    it('falls back to 1360x1200 for missing or invalid workArea', () => {
      expect(resolveInitialMainWindowSize(undefined)).toEqual({ width: 1360, height: 1200 });
      expect(resolveInitialMainWindowSize(null)).toEqual({ width: 1360, height: 1200 });
      expect(resolveInitialMainWindowSize({ width: 0, height: 900 })).toEqual({
        width: 1360,
        height: 1200
      });
      expect(resolveInitialMainWindowSize({ width: Number.NaN, height: -100 })).toEqual({
        width: 1360,
        height: 1200
      });
    });
  });

  describe('resolveWindowKindFromSearch', () => {
    it('returns browser when window=browser is present', () => {
      expect(resolveWindowKindFromSearch('?window=browser')).toBe('browser');
      expect(resolveWindowKindFromSearch('?foo=1&window=browser&bar=2')).toBe('browser');
      expect(resolveWindowKindFromSearch('window=browser')).toBe('browser');
    });

    it('defaults to control for missing or other query values', () => {
      expect(resolveWindowKindFromSearch('')).toBe('control');
      expect(resolveWindowKindFromSearch('?')).toBe('control');
      expect(resolveWindowKindFromSearch('?window=control')).toBe('control');
      expect(resolveWindowKindFromSearch('?window=other')).toBe('control');
      expect(resolveWindowKindFromSearch('?foo=bar')).toBe('control');
    });
  });

  describe('buildRendererLoadTarget', () => {
    it('builds dev URL targets and appends window=browser without losing query params', () => {
      expect(buildRendererLoadTarget('http://localhost:5173', 'control')).toEqual({
        mode: 'url',
        url: 'http://localhost:5173'
      });
      expect(buildRendererLoadTarget('  http://localhost:5173/?foo=1  ', 'browser')).toEqual({
        mode: 'url',
        url: 'http://localhost:5173/?foo=1&window=browser'
      });
      expect(buildRendererLoadTarget('http://localhost:5173/?window=control', 'browser')).toEqual({
        mode: 'url',
        url: 'http://localhost:5173/?window=browser'
      });
    });

    it('builds file targets when dev URL is missing or blank', () => {
      expect(buildRendererLoadTarget(undefined, 'control')).toEqual({ mode: 'file' });
      expect(buildRendererLoadTarget('   ', 'control')).toEqual({ mode: 'file' });
      expect(buildRendererLoadTarget(undefined, 'browser')).toEqual({
        mode: 'file',
        query: { window: 'browser' }
      });
      expect(buildRendererLoadTarget('', 'browser')).toEqual({
        mode: 'file',
        query: { window: 'browser' }
      });
    });
  });

  describe('shouldInterceptBrowserWindowClose', () => {
    it('intercepts close only when app is not quitting and main window is alive', () => {
      expect(
        shouldInterceptBrowserWindowClose({ isAppQuitting: false, hasLiveMainWindow: true })
      ).toBe(true);
      expect(
        shouldInterceptBrowserWindowClose({ isAppQuitting: true, hasLiveMainWindow: true })
      ).toBe(false);
      expect(
        shouldInterceptBrowserWindowClose({ isAppQuitting: false, hasLiveMainWindow: false })
      ).toBe(false);
      expect(
        shouldInterceptBrowserWindowClose({ isAppQuitting: true, hasLiveMainWindow: false })
      ).toBe(false);
    });
  });

  describe('sanitizeViewportBounds', () => {
    it('rejects non-finite or zero/negative dimensions', () => {
      expect(sanitizeViewportBounds({ x: 0, y: 84, width: 0, height: 600 })).toBeNull();
      expect(sanitizeViewportBounds({ x: 0, y: 84, width: 800, height: 0 })).toBeNull();
      expect(sanitizeViewportBounds({ x: 0, y: 84, width: -10, height: 500 })).toBeNull();
      expect(sanitizeViewportBounds({ x: 0, y: 84, width: Number.NaN, height: 500 })).toBeNull();
      expect(
        sanitizeViewportBounds({ x: 0, y: 84, width: 800, height: Number.POSITIVE_INFINITY })
      ).toBeNull();
    });

    it('rounds valid bounds and clamps negative or non-finite x/y to 0', () => {
      expect(sanitizeViewportBounds({ x: 12.6, y: 83.4, width: 1279.6, height: 775.2 })).toEqual({
        x: 13,
        y: 83,
        width: 1280,
        height: 775
      });
      expect(
        sanitizeViewportBounds({ x: -5, y: Number.NaN, width: 800.4, height: 600.4 })
      ).toEqual({
        x: 0,
        y: 0,
        width: 800,
        height: 600
      });
    });
  });

  describe('shouldAutoRevealBrowserOnAttention', () => {
    it('suppresses login attention during SSO flows or when suppressed', () => {
      expect(
        shouldAutoRevealBrowserOnAttention({
          attention: 'login',
          suppressLoginAttentionCount: 1,
          profileAction: null,
          lane: 'xem',
          isHarvestLaneBusy: false,
          profileId: 1
        })
      ).toBe(false);
      expect(
        shouldAutoRevealBrowserOnAttention({
          attention: 'login',
          suppressLoginAttentionCount: 0,
          profileAction: 'gotoSellerCentre',
          lane: 'xem',
          isHarvestLaneBusy: false,
          profileId: 1
        })
      ).toBe(false);
      expect(
        shouldAutoRevealBrowserOnAttention({
          attention: 'login',
          suppressLoginAttentionCount: 0,
          profileAction: 'openPortalShop',
          lane: 'orders',
          isHarvestLaneBusy: false,
          profileId: 2
        })
      ).toBe(false);
    });

    it('does not suppress verify attention during SSO flows', () => {
      expect(
        shouldAutoRevealBrowserOnAttention({
          attention: 'verify',
          suppressLoginAttentionCount: 1,
          profileAction: 'openPortalShop',
          lane: 'xem',
          isHarvestLaneBusy: false,
          profileId: 1
        })
      ).toBe(true);
    });

    it('suppresses harvest attention when harvest lane is busy or profileId < 0', () => {
      expect(
        shouldAutoRevealBrowserOnAttention({
          attention: 'verify',
          suppressLoginAttentionCount: 0,
          profileAction: null,
          lane: 'harvest',
          isHarvestLaneBusy: true,
          profileId: 1
        })
      ).toBe(false);
      expect(
        shouldAutoRevealBrowserOnAttention({
          attention: 'login',
          suppressLoginAttentionCount: 0,
          profileAction: null,
          lane: 'harvest',
          isHarvestLaneBusy: false,
          profileId: -42
        })
      ).toBe(false);
    });

    it('reveals browser for genuine human gates', () => {
      expect(
        shouldAutoRevealBrowserOnAttention({
          attention: 'login',
          suppressLoginAttentionCount: 0,
          profileAction: 'syncSelectedShops',
          lane: 'xem',
          isHarvestLaneBusy: false,
          profileId: 5
        })
      ).toBe(true);
      expect(
        shouldAutoRevealBrowserOnAttention({
          attention: 'verify',
          suppressLoginAttentionCount: 0,
          profileAction: 'orders:startMultiCheck',
          lane: 'orders',
          isHarvestLaneBusy: false,
          profileId: 7
        })
      ).toBe(true);
      expect(
        shouldAutoRevealBrowserOnAttention({
          attention: 'verify',
          suppressLoginAttentionCount: 0,
          profileAction: null,
          lane: 'harvest',
          isHarvestLaneBusy: false,
          profileId: 3
        })
      ).toBe(true);
    });
  });
});

describe('flow-status-utils', () => {
  it('returns inactive and empty summary when idle', () => {
    const idle = {
      running: false,
      action: null,
      message: 'Sẵn sàng',
      activeSlots: []
    };
    expect(hasActiveFlows(idle)).toBe(false);
    expect(formatActiveFlowSummary(idle)).toBe('');
    expect(hasActiveFlows(null)).toBe(false);
    expect(formatActiveFlowSummary(undefined)).toBe('');
  });

  it('formats active xem flow with currentIndex and total', () => {
    const progress = {
      running: true,
      action: 'syncSelectedShops',
      message: 'Đang đồng bộ shop',
      currentIndex: 2,
      total: 5,
      activeSlots: ['xem' as const],
      busyModuleProfiles: { xem: [1] }
    };
    expect(hasActiveFlows(progress)).toBe(true);
    expect(formatActiveFlowSummary(progress)).toBe('Đang đồng bộ shop (2/5)');
  });

  it('detects and formats independent background lane when running=false', () => {
    const progress = {
      running: false,
      action: null,
      message: 'Sẵn sàng',
      activeSlots: ['marketing' as const],
      busyModuleProfiles: { marketing: [6] }
    };
    expect(hasActiveFlows(progress)).toBe(true);
    expect(formatActiveFlowSummary(progress)).toBe('Đang chạy: Marketing (1 TK)');
  });

  it('combines xem flow message with concurrent lanes', () => {
    const progress = {
      running: true,
      action: 'syncSelectedShops',
      message: 'Đang đồng bộ shop',
      currentIndex: 1,
      total: 3,
      activeSlots: ['xem' as const, 'marketing' as const, 'orders' as const],
      busyModuleProfiles: { xem: [1], marketing: [2, 3], orders: [4] }
    };
    expect(hasActiveFlows(progress)).toBe(true);
    expect(formatActiveFlowSummary(progress)).toBe(
      'Đang đồng bộ shop (1/3) · Cùng chạy: Marketing (2 TK), Check đơn (1 TK)'
    );
  });

  describe('resolveProfileScopedXemProgress', () => {
    it('keeps active progress visible regardless of selectedProfileId', () => {
      const active = {
        running: true,
        action: 'syncSelectedShops',
        profileId: 10,
        message: 'Đang đồng bộ shop',
        currentIndex: 1,
        total: 3
      };
      expect(resolveProfileScopedXemProgress(active, 20)).toBe(active);
      expect(resolveProfileScopedXemProgress(active, 10)).toBe(active);
      expect(resolveProfileScopedXemProgress(active, null)).toBe(active);
    });

    it('keeps idle/settled progress when profileId matches selectedProfileId or is null/undefined', () => {
      const needsHuman = {
        running: false,
        action: null,
        profileId: 10,
        needsHuman: true,
        message: 'Cần đăng nhập thủ công — tự động hoá đã tạm dừng.'
      };
      const unscoped = {
        running: false,
        action: null,
        profileId: null,
        needsHuman: true,
        message: 'Cần xác minh thủ công (/verify) — tự động hoá đã tạm dừng.'
      };
      const omitted = {
        running: false,
        action: null,
        message: 'Đã hoàn tất'
      };
      expect(resolveProfileScopedXemProgress(needsHuman, 10)).toBe(needsHuman);
      expect(resolveProfileScopedXemProgress(unscoped, 20)).toBe(unscoped);
      expect(resolveProfileScopedXemProgress(omitted, 20)).toBe(omitted);
    });

    it('returns IDLE_FLOW_PROGRESS when idle progress belongs to another profile', () => {
      const otherProfileHuman = {
        running: false,
        action: null,
        profileId: 10,
        needsHuman: true,
        message: 'Cần đăng nhập thủ công — tự động hoá đã tạm dừng.'
      };
      expect(resolveProfileScopedXemProgress(otherProfileHuman, 20)).toBe(IDLE_FLOW_PROGRESS);
    });
  });
});
