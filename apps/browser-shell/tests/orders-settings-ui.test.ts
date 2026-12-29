import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const RENDERER_SRC = resolve(THIS_DIR, '../src/renderer/src');

const ACCOUNT_CONFIG_PATH = join(RENDERER_SRC, 'components/AccountConfigView.tsx');
const ORDERS_RUN_PATH = join(RENDERER_SRC, 'orders/OrdersRunSubTab.tsx');
const ORDERS_PANEL_PATH = join(RENDERER_SRC, 'orders/OrdersPanel.tsx');
const APP_PATH = join(RENDERER_SRC, 'App.tsx');

describe('orders settings UI & sync contracts', () => {
  const accountConfigSrc = readFileSync(ACCOUNT_CONFIG_PATH, 'utf8');
  const ordersRunSrc = readFileSync(ORDERS_RUN_PATH, 'utf8');
  const ordersPanelSrc = readFileSync(ORDERS_PANEL_PATH, 'utf8');
  const appSrc = readFileSync(APP_PATH, 'utf8');

  it('AccountConfigView renders shared Slack Webhook and Google Sheet configs under showOrdersGlobal', () => {
    expect(accountConfigSrc).toMatch(
      /const showOrdersGlobal =\s*!embeddedSectionOnly && mode === 'edit' && \(section === 'all' \|\| section === 'orders'\);/
    );
    expect(accountConfigSrc).toContain('{showOrdersGlobal && (');

    // Slack Webhook card & API calls
    expect(accountConfigSrc).toContain('Cấu hình thông báo Slack');
    expect(accountConfigSrc).toContain(
      'URL Slack Webhook — Cảnh báo lỗi địa chỉ (Bắt buộc *)'
    );
    expect(accountConfigSrc).toContain('getNotifyConfig');
    expect(accountConfigSrc).toContain('saveNotifyConfig');
    expect(accountConfigSrc).toContain('testNotifyWebhook');
    expect(accountConfigSrc).toContain('validateOrdersWebhookUrl');

    // Google Sheet card & API calls
    expect(accountConfigSrc).toContain('Cấu hình Google Sheet dùng chung (Web App)');
    expect(accountConfigSrc).toContain('URL Web App Apps Script (Bắt buộc *)');
    expect(accountConfigSrc).toContain('getGsheetConfig');
    expect(accountConfigSrc).toContain('saveGsheetConfig');
    expect(accountConfigSrc).toContain('pullGsheetConfigFromHub');
  });

  it('AccountConfigView syncs ordersConfigVersion with selfOrdersVersionBumpRef and notifies changes', () => {
    expect(accountConfigSrc).toContain('ordersConfigVersion?: number;');
    expect(accountConfigSrc).toContain('selfOrdersVersionBumpRef');
    expect(accountConfigSrc).toContain("onAccountSettingsChanged('orders')");
    expect(accountConfigSrc).toContain('notifyOrdersSettingsChanged()');

    // Save/pull handlers notify parent orders settings change
    const notifyCalls = accountConfigSrc.match(/notifyOrdersSettingsChanged\(\)/g) ?? [];
    expect(notifyCalls.length).toBeGreaterThanOrEqual(5);
  });

  it('OrdersRunSubTab syncs notify & gsheet configs on external accountConfigVersion changes and marks required fields', () => {
    expect(ordersRunSrc).toContain('onOrdersSettingsChanged?: () => void;');
    expect(ordersRunSrc).toContain('selfOrdersVersionBumpRef');
    expect(ordersRunSrc).toMatch(
      /useEffect\(\(\) => \{[\s\S]*?accountConfigVersion[\s\S]*?selfOrdersVersionBumpRef\.current[\s\S]*?loadGsheetConfig\(\);[\s\S]*?loadNotifyConfig\(\);/
    );

    const emitCalls = ordersRunSrc.match(/onOrdersSettingsChanged\?\.\(\)/g) ?? [];
    expect(emitCalls.length).toBeGreaterThanOrEqual(3);

    expect(ordersRunSrc).toContain('URL Web App Apps Script (Bắt buộc *)');
    expect(ordersRunSrc).toMatch(
      /\{onOpenAccountConfig && \(\s*<button[\s\S]*?onClick=\{\(\) => onOpenAccountConfig\('orders'\)\}[\s\S]*?Cấu hình ngay →/
    );
    expect(ordersRunSrc).not.toMatch(
      /\{activeProfile && onOpenAccountConfig && \(\s*<button[\s\S]*?Cấu hình ngay →/
    );
  });

  it('OrdersPanel forwards onOrdersSettingsChanged and App allows opening orders config without selectedProfileId', () => {
    expect(ordersPanelSrc).toContain('onOrdersSettingsChanged?: () => void;');
    expect(ordersPanelSrc).toContain('onOrdersSettingsChanged={onOrdersSettingsChanged}');

    expect(appSrc).toContain(
      "if (section !== 'hub' && section !== 'orders' && !selectedProfileId) return;"
    );
    expect(appSrc).toContain(
      "onOrdersSettingsChanged={() => handleAccountSettingsChanged('orders')}"
    );
    expect(appSrc).toContain('ordersConfigVersion={ordersConfigVersion}');
  });

  it('hardens GSheet URL validation, global self-bump isolation, auto-loop visibility, and AccountConfigView hints', () => {
    expect(accountConfigSrc).toContain('validateOrdersGsheetWebAppUrl');
    expect(accountConfigSrc).toContain('previewProxyInput');
    expect(accountConfigSrc).toContain('{showHub ?');

    expect(ordersRunSrc).toContain('validateOrdersGsheetWebAppUrl');
    expect(ordersRunSrc).toContain('selfGlobalBumpForProfileRef');
    expect(ordersRunSrc).toContain('savedGsheetUrl');
    expect(ordersRunSrc).toContain('savedNotifyLoiApp');
    expect(ordersRunSrc).toContain('ordersSlotActive');
    expect(ordersRunSrc).toContain('!loadingGsheet && !loadingNotify && !loadingSettings');
  });
});
