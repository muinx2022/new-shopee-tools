import { describe, expect, it } from 'vitest';
import { maskProxyUrl, parseProxyUrl } from '../src/main/proxy-utils';

describe('proxy-utils', () => {
  it('returns direct mode for empty or whitespace proxy values', () => {
    expect(parseProxyUrl('')).toEqual({
      ok: true,
      mode: 'direct',
      proxyRules: null,
      username: null,
      password: null,
      masked: ''
    });
    expect(parseProxyUrl('   ')).toEqual({
      ok: true,
      mode: 'direct',
      proxyRules: null,
      username: null,
      password: null,
      masked: ''
    });
    expect(parseProxyUrl(null)).toEqual({
      ok: true,
      mode: 'direct',
      proxyRules: null,
      username: null,
      password: null,
      masked: ''
    });
  });

  it('extracts credentials from http proxy URL and masks password', () => {
    const parsed = parseProxyUrl('http://user%40team:s3cr%21t@203.0.113.10:8080');
    expect(parsed).toEqual({
      ok: true,
      mode: 'fixed_servers',
      proxyRules: 'http://203.0.113.10:8080',
      username: 'user@team',
      password: 's3cr!t',
      masked: 'http://user@team:***@203.0.113.10:8080'
    });
    if (parsed.ok) {
      expect(parsed.proxyRules).not.toContain('s3cr');
      expect(parsed.masked).not.toContain('s3cr');
      expect(parsed.masked).not.toContain('user%40team:s3cr');
    }
    expect(maskProxyUrl('http://alice:hunter2@1.2.3.4:3128')).toBe('http://alice:***@1.2.3.4:3128');
  });

  it('parses socks5 proxy URL without credentials', () => {
    expect(parseProxyUrl('socks5://127.0.0.1:1080')).toEqual({
      ok: true,
      mode: 'fixed_servers',
      proxyRules: 'socks5://127.0.0.1:1080',
      username: null,
      password: null,
      masked: 'socks5://127.0.0.1:1080'
    });
  });

  it('rejects unsupported schemes and malformed URLs', () => {
    const ftp = parseProxyUrl('ftp://1.2.3.4:21');
    expect(ftp.ok).toBe(false);
    const bad = parseProxyUrl('not-a-url');
    expect(bad.ok).toBe(false);
    expect(maskProxyUrl('not-a-url')).toBe('(proxy không hợp lệ)');
  });
});
