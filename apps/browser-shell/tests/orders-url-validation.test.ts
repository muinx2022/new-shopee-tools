import { describe, expect, it } from 'vitest';
import {
  validateOrdersGsheetWebAppUrl,
  validateOrdersWebhookUrl
} from '@new-shopee-tools/shared-contracts';

describe('orders URL validation contracts', () => {
  it('does not throw URIError on malformed percent-encoding in Telegram query', () => {
    const url = 'https://api.telegram.org/bot123:ABC/sendMessage?chat_id=%';
    expect(() => validateOrdersWebhookUrl(url)).not.toThrow();
    expect(validateOrdersWebhookUrl(url)).toBeNull();
  });

  it('rejects spoofed Slack query/host URLs and non-HTTPS webhooks', () => {
    expect(validateOrdersWebhookUrl('http://example.com/?x=hooks.slack.com')).not.toBeNull();
    expect(
      validateOrdersWebhookUrl('http://hooks.slack.com/services/T000/B000/SECRET')
    ).not.toBeNull();
    expect(
      validateOrdersWebhookUrl('https://evil.example/hooks.slack.com/services/T000/B000/SECRET')
    ).not.toBeNull();
    expect(validateOrdersWebhookUrl('https://api.telegram.org/bot123:ABC/getUpdates')).not.toBeNull();
  });

  it('accepts valid Slack, Discord, and Telegram HTTPS webhook URLs', () => {
    expect(
      validateOrdersWebhookUrl('https://hooks.slack.com/services/T000/B000/SECRETTOKEN')
    ).toBeNull();
    expect(
      validateOrdersWebhookUrl('https://discord.com/api/webhooks/123456789/abcdef_token')
    ).toBeNull();
    expect(
      validateOrdersWebhookUrl('https://api.telegram.org/bot123456:ABC-DEF/sendMessage?chat_id=-100123')
    ).toBeNull();
  });

  it('rejects Google Sheets document URLs and accepts Apps Script Web App URLs', () => {
    expect(validateOrdersGsheetWebAppUrl('')).not.toBeNull();
    expect(validateOrdersGsheetWebAppUrl('https://docs.google.com/spreadsheets/d/abc')).not.toBeNull();
    expect(
      validateOrdersGsheetWebAppUrl('http://script.google.com/macros/s/abc/exec')
    ).not.toBeNull();
    expect(validateOrdersGsheetWebAppUrl('https://example.com/macros/s/abc/exec')).not.toBeNull();
    expect(
      validateOrdersGsheetWebAppUrl('https://script.google.com/macros/s/abc/exec')
    ).toBeNull();
  });
});
