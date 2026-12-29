import { describe, expect, it } from 'vitest';
import type {
  BrowserProfileDto,
  DiscoveredShopDto,
  FlowLogEntry
} from '@new-shopee-tools/shared-contracts';
import {
  computeLocalDayKey,
  decideDayRollover,
  DEFAULT_PICKUP_PROVINCE,
  filterLogsForAccount,
  formatAccountTimestamp,
  formatPinnedShopsText,
  PICKUP_PROVINCE_PRESETS,
  previewProxyInput
} from '../src/renderer/src/account-info/account-info-utils';

function makeShop(partial: Partial<DiscoveredShopDto> & { id: number; rowKey: string }): DiscoveredShopDto {
  return {
    profileId: 1,
    shopId: null,
    shopName: null,
    shopLogin: null,
    lastSeenAt: '2026-12-20T00:00:00Z',
    lastSyncAt: null,
    liveCount: 0,
    draftCount: 0,
    violationCount: 0,
    reviewingCount: 0,
    ...partial
  };
}

function makeProfile(partial: Partial<BrowserProfileDto> = {}): BrowserProfileDto {
  return {
    id: 1,
    name: 'Acc Alpha',
    lane: 'xem',
    loginType: 'subaccount',
    subaccountUser: 'owner:alpha',
    proxyUrl: null,
    notes: null,
    partitionKey: 'persist:profile-1',
    shopCount: 0,
    createdAt: '2026-12-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...partial
  };
}

function makeLog(id: string, ts: string, message: string): FlowLogEntry {
  return { id, ts, level: 'info', source: 'test', message };
}

describe('account-info-utils', () => {
  it('exports default pickup province presets', () => {
    expect(PICKUP_PROVINCE_PRESETS).toEqual(['Thanh Hóa', 'Hà Nội', 'TP Hồ Chí Minh']);
    expect(DEFAULT_PICKUP_PROVINCE).toBe('Thanh Hóa');
  });

  it('computeLocalDayKey formats local yyyy-MM-dd', () => {
    const dt = new Date(2026, 0, 5, 23, 59, 0);
    expect(computeLocalDayKey(dt)).toBe('2026-01-05');
  });

  it('decideDayRollover rolls forward only when viewing previous today', () => {
    expect(decideDayRollover('2026-12-26', '2026-12-26', '2026-12-27')).toEqual({
      rollover: true,
      nextDayKey: '2026-12-27'
    });
    expect(decideDayRollover('2026-12-20', '2026-12-26', '2026-12-27')).toEqual({
      rollover: false,
      nextDayKey: '2026-12-20'
    });
    expect(decideDayRollover('2026-12-26', '2026-12-26', '2026-12-26')).toEqual({
      rollover: false,
      nextDayKey: '2026-12-26'
    });
  });

  it('formatPinnedShopsText matches AccountsViewModel.DungShopDaLuuText parity', () => {
    expect(formatPinnedShopsText([])).toEqual({
      text: '(chưa có)',
      abnormal: false
    });

    expect(
      formatPinnedShopsText([
        makeShop({ id: 1, rowKey: 'shop_one', shopId: 123, shopName: 'Shop Một' }),
        makeShop({ id: 2, rowKey: 'shop_one_dup', shopId: 123, shopName: 'Shop Một' })
      ])
    ).toEqual({
      text: 'Shop Một (id 123)',
      abnormal: false
    });

    expect(
      formatPinnedShopsText([makeShop({ id: 1, rowKey: 'shop_no_name', shopId: 456 })])
    ).toEqual({
      text: 'id 456',
      abnormal: false
    });

    const abnormal = formatPinnedShopsText([
      makeShop({ id: 1, rowKey: 's1', shopId: 111, shopName: 'Shop A' }),
      makeShop({ id: 2, rowKey: 's2', shopId: 222, shopName: 'Shop B' })
    ]);
    expect(abnormal.abnormal).toBe(true);
    expect(abnormal.text).toBe(
      'BẤT THƯỜNG — Shop A (id 111); Shop B (id 222) (bấm "Quên shop đã lưu" rồi chạy lại)'
    );
  });

  it('previewProxyInput validates allowed schemes and masks password', () => {
    expect(previewProxyInput('')).toEqual({
      valid: true,
      mode: 'direct',
      summary: 'IP trực tiếp (không dùng proxy)'
    });
    expect(previewProxyInput('http://alice:supersecret@1.2.3.4:8080')).toEqual({
      valid: true,
      mode: 'proxy',
      summary: 'Proxy hợp lệ: http://alice:***@1.2.3.4:8080'
    });
    expect(previewProxyInput('socks5://10.0.0.1:1080')).toEqual({
      valid: true,
      mode: 'proxy',
      summary: 'Proxy hợp lệ: socks5://10.0.0.1:1080'
    });
    expect(previewProxyInput('ftp://1.2.3.4:21').valid).toBe(false);
    expect(previewProxyInput('not-a-url').valid).toBe(false);
  });

  it('formatAccountTimestamp outputs dd/MM/yyyy HH:mm or dash', () => {
    expect(formatAccountTimestamp(null)).toBe('—');
    expect(formatAccountTimestamp('')).toBe('—');
    expect(formatAccountTimestamp('not-a-date')).toBe('—');
    const local = new Date(2026, 11, 5, 9, 4, 0);
    expect(formatAccountTimestamp(local.toISOString())).toBe('05/12/2026 09:04');
  });

  it('filterLogsForAccount matches profile/shop tokens (len >= 3) and respects cutoff', () => {
    const profile = makeProfile({ name: 'Acc Alpha', subaccountUser: 'owner:alpha' });
    const shops = [
      makeShop({ id: 1, rowKey: 'sh1', shopName: 'Cửa Hàng Hoa', shopLogin: 'hoa_vn' }),
      makeShop({ id: 2, rowKey: 'ab', shopName: 'AB', shopLogin: 'xy' })
    ];
    const logs: FlowLogEntry[] = [
      makeLog('1', '2026-12-20T10:00:00.000Z', '[Acc Alpha] Bắt đầu đọc shop'),
      makeLog('2', '2026-12-20T10:05:00.000Z', 'Shop hoa_vn đồng bộ xong'),
      makeLog('3', '2026-12-20T10:06:00.000Z', 'Đang chạy shop khác abc'),
      makeLog('4', '2026-12-20T10:07:00.000Z', 'Thông báo chứa chữ ab và xy không được khớp'),
      makeLog('5', '2026-12-20T10:10:00.000Z', 'OWNER:ALPHA vừa cập nhật cookie')
    ];

    expect(filterLogsForAccount(logs, profile, shops).map((l) => l.id)).toEqual(['1', '2', '5']);
    expect(
      filterLogsForAccount(logs, profile, shops, '2026-12-20T10:05:00.000Z').map((l) => l.id)
    ).toEqual(['5']);
    expect(filterLogsForAccount(logs, null, shops).map((l) => l.id)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5'
    ]);
  });
});
