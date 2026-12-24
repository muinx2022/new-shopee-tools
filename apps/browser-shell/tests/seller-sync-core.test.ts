import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const ORIGINAL_PATH = 'D:\\Projects\\shopee-tools\\extensions\\shopee-seller-sync\\sync-core.js';
const VENDOR_PATH = resolve(__dirname, '../src/main/flows/vendor/seller-sync-core.js');

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').toUpperCase();
}

describe('seller-sync-core vendor copy', () => {
  it('exists and matches D:\\Projects\\shopee-tools original byte-for-byte', () => {
    expect(existsSync(VENDOR_PATH)).toBe(true);
    const vendorBytes = readFileSync(VENDOR_PATH);
    expect(existsSync(ORIGINAL_PATH)).toBe(true);
    const origBytes = readFileSync(ORIGINAL_PATH);
    expect(sha256(vendorBytes)).toBe(sha256(origBytes));
  });

  it('loads cleanly in Node vm and exposes runSync and readShopInfo', () => {
    const code = readFileSync(VENDOR_PATH, 'utf8');
    const context: Record<string, unknown> = {
      URL,
      URLSearchParams,
      console,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Set,
      Map,
      Error,
      Promise,
      RegExp,
      Number,
      String,
      Boolean,
      encodeURIComponent,
      decodeURIComponent,
      setTimeout,
      clearTimeout
    };
    context.globalThis = context;
    vm.runInNewContext(code, context, { filename: 'seller-sync-core.js' });

    const core = context.__shopeeSellerSyncCore as Record<string, unknown> | undefined;
    expect(core).toBeDefined();
    expect(typeof core?.runSync).toBe('function');
    expect(typeof core?.readShopInfo).toBe('function');
    expect(typeof core?.readShopInfoSettled).toBe('function');
    expect(core?.ORIGIN).toBe('https://banhang.shopee.vn');
  });
});
