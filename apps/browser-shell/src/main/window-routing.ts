import type { ProfileLane, ViewportBounds } from '@new-shopee-tools/shared-contracts';

export type AppWindowKind = 'control' | 'browser';

export const DEFAULT_MAIN_WINDOW_WIDTH = 1360;
export const DEFAULT_MAIN_WINDOW_HEIGHT = 1200;
export const MIN_MAIN_WINDOW_WIDTH = 960;
export const MIN_MAIN_WINDOW_HEIGHT = 680;

export function resolveInitialMainWindowSize(
  workArea?: { width: number; height: number } | null
): { width: number; height: number } {
  const hasValidWorkArea =
    Boolean(workArea) &&
    Number.isFinite(workArea!.width) &&
    workArea!.width > 0 &&
    Number.isFinite(workArea!.height) &&
    workArea!.height > 0;

  if (!hasValidWorkArea) {
    return {
      width: DEFAULT_MAIN_WINDOW_WIDTH,
      height: DEFAULT_MAIN_WINDOW_HEIGHT
    };
  }

  const availWidth = Math.floor(workArea!.width);
  const availHeight = Math.floor(workArea!.height);
  const maxFitWidth = Math.max(MIN_MAIN_WINDOW_WIDTH, availWidth - 32);
  const maxFitHeight = Math.max(MIN_MAIN_WINDOW_HEIGHT, availHeight - 32);

  return {
    width: Math.min(DEFAULT_MAIN_WINDOW_WIDTH, availWidth, maxFitWidth),
    height: Math.min(DEFAULT_MAIN_WINDOW_HEIGHT, availHeight, maxFitHeight)
  };
}

export type RendererLoadTarget =
  | { mode: 'url'; url: string }
  | { mode: 'file'; query?: Record<string, string> };

export function resolveWindowKindFromSearch(search: string): AppWindowKind {
  return new URLSearchParams(search).get('window') === 'browser' ? 'browser' : 'control';
}

export function buildRendererLoadTarget(
  devRendererUrl: string | undefined,
  kind: AppWindowKind
): RendererLoadTarget {
  const trimmed = devRendererUrl?.trim();
  if (trimmed) {
    if (kind === 'browser') {
      const u = new URL(trimmed);
      u.searchParams.set('window', 'browser');
      return { mode: 'url', url: u.toString() };
    }
    return { mode: 'url', url: trimmed };
  }
  if (kind === 'browser') {
    return { mode: 'file', query: { window: 'browser' } };
  }
  return { mode: 'file' };
}

export function shouldInterceptBrowserWindowClose(opts: {
  isAppQuitting: boolean;
  hasLiveMainWindow: boolean;
}): boolean {
  return !opts.isAppQuitting && opts.hasLiveMainWindow;
}

export function sanitizeViewportBounds(bounds: ViewportBounds): ViewportBounds | null {
  if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height)) {
    return null;
  }
  const width = Math.max(0, Math.round(bounds.width));
  const height = Math.max(0, Math.round(bounds.height));
  if (width <= 0 || height <= 0) {
    return null;
  }
  return {
    x: Math.max(0, Number.isFinite(bounds.x) ? Math.round(bounds.x) : 0),
    y: Math.max(0, Number.isFinite(bounds.y) ? Math.round(bounds.y) : 0),
    width,
    height
  };
}

export function shouldAutoRevealBrowserOnAttention(opts: {
  attention: 'verify' | 'login';
  isLoginAttentionSuppressed?: boolean;
  suppressLoginAttentionCount?: number;
  profileAction: string | null;
  lane: ProfileLane;
  isHarvestLaneBusy: boolean;
  profileId: number;
}): boolean {
  const loginSuppressed =
    opts.isLoginAttentionSuppressed ?? (opts.suppressLoginAttentionCount ?? 0) > 0;
  if (
    opts.attention === 'login' &&
    (loginSuppressed ||
      opts.profileAction === 'gotoSellerCentre' ||
      opts.profileAction === 'openPortalShop')
  ) {
    return false;
  }
  if (opts.lane === 'harvest' && (opts.isHarvestLaneBusy || opts.profileId < 0)) {
    return false;
  }
  return true;
}
