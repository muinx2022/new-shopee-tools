import { describe, expect, it } from 'vitest';
import { decidePopupAction } from '../src/main/popup-policy';

describe('decidePopupAction', () => {
  it('allows http/https URLs to be adopted as native WebContentsView tabs', () => {
    expect(decidePopupAction('https://banhang.shopee.vn/portal/shop')).toEqual({
      mode: 'native-tab',
      response: { action: 'allow' }
    });
    expect(decidePopupAction('http://localhost:3000/test')).toEqual({
      mode: 'native-tab',
      response: { action: 'allow' }
    });
  });

  it('allows empty and about:blank popups (including hash/query) as native tabs', () => {
    expect(decidePopupAction('')).toEqual({
      mode: 'native-tab',
      response: { action: 'allow' }
    });
    expect(decidePopupAction('about:blank')).toEqual({
      mode: 'native-tab',
      response: { action: 'allow' }
    });
    expect(decidePopupAction('about:blank#sso')).toEqual({
      mode: 'native-tab',
      response: { action: 'allow' }
    });
  });

  it('denies unsafe non-http schemes and malformed URLs', () => {
    expect(decidePopupAction('javascript:alert(1)')).toEqual({
      mode: 'deny',
      response: { action: 'deny' }
    });
    expect(decidePopupAction('file:///C:/Windows/System32/cmd.exe')).toEqual({
      mode: 'deny',
      response: { action: 'deny' }
    });
    expect(decidePopupAction('data:text/html,<script>alert(1)</script>')).toEqual({
      mode: 'deny',
      response: { action: 'deny' }
    });
  });
});
