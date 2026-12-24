import type { App } from 'electron';

export interface ChromiumSwitch {
  readonly name: string;
  readonly value?: string;
}

export const FORBIDDEN_FLAGS = [
  '--enable-automation',
  '--headless',
  '--disable-gpu',
  'AutomationControlled'
] as const;

export const SHOPEE_CHROMIUM_SWITCHES: readonly ChromiumSwitch[] = Object.freeze([
  Object.freeze({ name: 'disable-background-timer-throttling' }),
  Object.freeze({ name: 'disable-backgrounding-occluded-windows' }),
  Object.freeze({ name: 'disable-renderer-backgrounding' }),
  Object.freeze({ name: 'disable-gpu-process-crash-limit' }),
  Object.freeze({ name: 'disable-component-update' }),
  Object.freeze({ name: 'lang', value: 'vi-VN' }),
  Object.freeze({ name: 'disable-popup-blocking' }),
  Object.freeze({
    name: 'disable-features',
    value: 'Translate,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling'
  })
]);

export const SHOPEE_CHROMIUM_ARGS: readonly string[] = Object.freeze(
  SHOPEE_CHROMIUM_SWITCHES.map((sw) => (sw.value !== undefined ? `--${sw.name}=${sw.value}` : `--${sw.name}`))
);

export function applyShopeeChromiumFlags(app: Pick<App, 'commandLine'>): void {
  for (const sw of SHOPEE_CHROMIUM_SWITCHES) {
    if (sw.value !== undefined) {
      app.commandLine.appendSwitch(sw.name, sw.value);
    } else {
      app.commandLine.appendSwitch(sw.name);
    }
  }
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Loại bỏ token Electron/<ver> và tên app khỏi User-Agent mặc định của Electron,
 * giữ nguyên token Chrome/<ver>, OS, AppleWebKit và Safari.
 */
export function buildCleanChromeUserAgent(rawUa: string, appName?: string): string {
  let ua = rawUa || '';
  ua = ua.replace(/\s*\bElectron\/[^\s]+/gi, '');
  if (appName && appName.trim()) {
    const trimmed = appName.trim();
    const pattern = new RegExp(`\\s*${escapeRegExp(trimmed)}\\/[^\\s]+`, 'gi');
    ua = ua.replace(pattern, '');
    const normalized = trimmed.replace(/\s+/g, '-');
    if (normalized !== trimmed) {
      ua = ua.replace(new RegExp(`\\s*${escapeRegExp(normalized)}\\/[^\\s]+`, 'gi'), '');
    }
  }
  ua = ua.replace(/\s*@?new-shopee-tools(?:\/browser-shell)?\/[^\s]+/gi, '');
  return ua.replace(/\s{2,}/g, ' ').trim();
}
