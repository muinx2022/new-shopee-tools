import { describe, expect, it } from 'vitest';
import {
  buildCleanChromeUserAgent,
  FORBIDDEN_FLAGS,
  SHOPEE_CHROMIUM_ARGS,
  SHOPEE_CHROMIUM_SWITCHES
} from '../src/main/chromium-flags';

describe('chromium-flags', () => {
  it('contains required safe Chromium performance & locale switches', () => {
    const joined = SHOPEE_CHROMIUM_ARGS.join(' ');
    expect(joined).toContain('--disable-background-timer-throttling');
    expect(joined).toContain('--disable-backgrounding-occluded-windows');
    expect(joined).toContain('--disable-renderer-backgrounding');
    expect(joined).toContain('--disable-gpu-process-crash-limit');
    expect(joined).toContain('--disable-component-update');
    expect(joined).toContain('--lang=vi-VN');
    expect(joined).toContain('--disable-popup-blocking');
    expect(joined).toContain('--disable-features=Translate,CalculateNativeWinOcclusion,IntensiveWakeUpThrottling');
    expect(SHOPEE_CHROMIUM_SWITCHES.length).toBe(8);
  });

  it('never contains forbidden automation/headless/gpu flags', () => {
    const switchNames = SHOPEE_CHROMIUM_ARGS.map((arg) => arg.split('=')[0].toLowerCase());
    const joined = SHOPEE_CHROMIUM_ARGS.join(' ').toLowerCase();
    for (const forbidden of FORBIDDEN_FLAGS) {
      const f = forbidden.toLowerCase();
      if (f.startsWith('--')) {
        expect(switchNames).not.toContain(f);
      } else {
        expect(joined).not.toContain(f);
      }
    }
  });

  it('strips Electron and app tokens while preserving Chrome token', () => {
    const raw =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) @new-shopee-tools/browser-shell/0.1.0 Chrome/130.0.6723.118 Electron/33.2.1 Safari/537.36';
    const clean = buildCleanChromeUserAgent(raw, '@new-shopee-tools/browser-shell');
    expect(clean).not.toMatch(/Electron\//i);
    expect(clean).not.toMatch(/new-shopee-tools/i);
    expect(clean).toContain('Chrome/130.0.6723.118');
    expect(clean).toContain('Safari/537.36');
    expect(clean).not.toMatch(/\s{2,}/);
  });
});
