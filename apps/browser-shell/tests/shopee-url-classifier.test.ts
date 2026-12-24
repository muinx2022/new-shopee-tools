import { describe, expect, it } from 'vitest';
import {
  classifyShopeeTabAlert,
  isBanhangUrl,
  isShopPickerUrl,
  isSubaccountUrl
} from '../src/main/shopee-url-classifier';

describe('shopee-url-classifier', () => {
  it('detects /verify routes on Shopee', () => {
    expect(classifyShopeeTabAlert('https://banhang.shopee.vn/verify/captcha?anti_bot_tracking_id=123')).toBe('verify');
    expect(classifyShopeeTabAlert('https://subaccount.shopee.com/verify')).toBe('verify');
    expect(classifyShopeeTabAlert('https://banhang.shopee.vn/verify?foo=bar')).toBe('verify');
  });

  it('detects /login and /signin on allowed Shopee hosts only (pathname only)', () => {
    expect(classifyShopeeTabAlert('https://subaccount.shopee.com/login/')).toBe('login');
    expect(classifyShopeeTabAlert('https://banhang.shopee.vn/account/signin?next=/')).toBe('login');
    expect(classifyShopeeTabAlert('https://accounts.shopee.vn/seller/login?next=https%3A%2F%2Fbanhang.shopee.vn')).toBe('login');
    expect(classifyShopeeTabAlert('https://example.com/login')).toBeNull();
  });

  it('ignores ?next=/login and transient SSO handshake URLs', () => {
    expect(classifyShopeeTabAlert('https://banhang.shopee.vn/portal/shop?next=/login')).toBeNull();
    expect(classifyShopeeTabAlert('https://banhang.shopee.vn/api/subaccount/sso?token=abc')).toBeNull();
    expect(classifyShopeeTabAlert('https://accounts.shopee.vn/oauth/callback?code=xyz')).toBeNull();
    expect(classifyShopeeTabAlert('https://banhang.shopee.vn/portal/shop?ticket=t123')).toBeNull();
  });

  it('returns null for normal seller centre pages', () => {
    expect(classifyShopeeTabAlert('https://banhang.shopee.vn/portal/shop')).toBeNull();
    expect(classifyShopeeTabAlert('https://banhang.shopee.vn/portal/product/list/all')).toBeNull();
    expect(classifyShopeeTabAlert('https://banhang.shopee.vn/portal/sale/order')).toBeNull();
  });

  it('classifies banhang, subaccount, and shop picker URLs', () => {
    expect(isBanhangUrl('https://banhang.shopee.vn/portal/shop')).toBe(true);
    expect(isBanhangUrl('https://subaccount.shopee.com/login/')).toBe(false);
    expect(isSubaccountUrl('https://subaccount.shopee.com/account/')).toBe(true);
    expect(isShopPickerUrl('https://banhang.shopee.vn/portal/shop')).toBe(true);
    expect(isShopPickerUrl('https://banhang.shopee.vn/portal/shop/')).toBe(true);
    expect(isShopPickerUrl('https://banhang.shopee.vn/portal/shop?cnsc_shop_id=123456')).toBe(false);
    expect(isShopPickerUrl('https://banhang.shopee.vn/portal/product/list/all')).toBe(false);
  });
});
