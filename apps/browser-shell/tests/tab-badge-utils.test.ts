import { describe, expect, it } from 'vitest';
import { formatTabProfileBadge } from '../src/renderer/src/tab-badge-utils';

describe('formatTabProfileBadge', () => {
  it('extracts suffix after ":" for subaccount profileName', () => {
    expect(
      formatTabProfileBadge({
        profileName: 'hoangdh200392:muinx4',
        loginType: 'subaccount',
        subaccountUser: null
      })
    ).toBe('muinx4');
  });

  it('extracts suffix after "." for subaccount profileName', () => {
    expect(
      formatTabProfileBadge({
        profileName: 'hoangdh200392.muinx2',
        loginType: 'subaccount',
        subaccountUser: null
      })
    ).toBe('muinx2');
  });

  it('prefers ":" over "." when main username contains "."', () => {
    expect(
      formatTabProfileBadge({
        profileName: 'hoang.dh:muinx4',
        loginType: 'subaccount',
        subaccountUser: null
      })
    ).toBe('muinx4');
  });

  it('falls back to subaccountUser when subaccount profileName has no separator', () => {
    expect(
      formatTabProfileBadge({
        profileName: 'Shop A',
        loginType: 'subaccount',
        subaccountUser: 'hoangdh200392:muinx2'
      })
    ).toBe('muinx2');

    expect(
      formatTabProfileBadge({
        profileName: 'Shop A',
        loginType: 'subaccount',
        subaccountUser: 'hoangdh200392.muinx3'
      })
    ).toBe('muinx3');
  });

  it('falls back to first 8 chars of profileName when subaccount has trailing or no separator', () => {
    expect(
      formatTabProfileBadge({
        profileName: 'hoangdh200392:',
        loginType: 'subaccount',
        subaccountUser: null
      })
    ).toBe('hoangdh2');

    expect(
      formatTabProfileBadge({
        profileName: 'hoangdh200392.',
        loginType: 'subaccount',
        subaccountUser: null
      })
    ).toBe('hoangdh2');

    expect(
      formatTabProfileBadge({
        profileName: 'ShopAlphaOne',
        loginType: 'subaccount',
        subaccountUser: null
      })
    ).toBe('ShopAlph');
  });

  it('keeps first 8 chars for direct account even when containing "." or ":"', () => {
    expect(
      formatTabProfileBadge({
        profileName: 'shop.abc12345',
        loginType: 'direct',
        subaccountUser: null
      })
    ).toBe('shop.abc');

    expect(
      formatTabProfileBadge({
        profileName: 'myacc:test',
        loginType: 'direct',
        subaccountUser: null
      })
    ).toBe('myacc:te');
  });

  it('handles missing loginType based on presence of subaccountUser', () => {
    expect(
      formatTabProfileBadge({
        profileName: 'shop.abc12345',
        loginType: undefined,
        subaccountUser: null
      })
    ).toBe('shop.abc');

    expect(
      formatTabProfileBadge({
        profileName: 'Shop A',
        loginType: undefined,
        subaccountUser: 'hoangdh200392:muinx9'
      })
    ).toBe('muinx9');

    expect(
      formatTabProfileBadge({
        profileName: 'hoangdh200392.muinx5',
        loginType: undefined,
        subaccountUser: '  hoangdh200392.muinx5  '
      })
    ).toBe('muinx5');
  });
});
