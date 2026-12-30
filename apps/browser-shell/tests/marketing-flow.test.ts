import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';
import type {
  MktFinalizeProgramRunInput,
  MktGlobalSettingsDto,
  MktProfileSummaryDto,
  MktProgramKind,
  MktProgramPlanDto,
  MktRecordShopResultInput,
  MktUpdateFlashSkuProgressInput
} from '@new-shopee-tools/shared-contracts';
import {
  loadMarketingVendorModules,
  resolveProgramsForProfile,
  runMarketingFlow,
  sortProgramsByPriority,
  type MarketingFlowDeps,
  type MarketingVendorMessage,
  type MarketingVendorModules
} from '../src/main/flows/marketing-flow';

function makeProfile(overrides: Partial<MktProfileSummaryDto> = {}): MktProfileSummaryDto {
  return {
    profileId: 10,
    name: 'MKT Profile A',
    lane: 'marketing',
    loginType: 'subaccount',
    subaccountUser: 'sub_a',
    proxyUrl: null,
    notes: null,
    partitionKey: 'persist:profile-10',
    shopCount: 2,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    config: {
      profileId: 10,
      tuDong: true,
      soNgay: 180,
      phanTram: 5,
      gioBatDau: '09:00',
      gioKetThuc: '23:00',
      lanChayCuoi: null,
      lanThuTuDong: null,
      cfgUpdatedAt: null,
      comboBat: true,
      comboGioBatDau: '09:00',
      comboGioKetThuc: '23:00',
      comboLoai: 3,
      comboMuaSl: 2,
      comboGiam: 2000,
      comboGioiHan: 3,
      comboLanChayCuoi: null,
      comboLanThuTuDong: null,
      flashBat: true,
      flashLanChayCuoi: null,
      flashLanThuTuDong: null,
      flashPhanTramGiam: 5,
      flashSoLuongThamGia: 10,
      flashCheDo: 0,
      chonKm: true,
      chonCombo: true,
      chonFlash: true,
      autoAttemptDay: null,
      autoAttemptsKm: 0,
      autoAttemptsCombo: 0,
      autoAttemptsFlash: 0
    },
    ...overrides
  };
}

function makeDefaultSettings(overrides: Partial<MktGlobalSettingsDto> = {}): MktGlobalSettingsDto {
  return {
    parallelCount: 1,
    restMinSeconds: 0,
    restMaxSeconds: 0,
    autoScheduleEnabled: true,
    ...overrides
  };
}

function makeMockVendor(hooks: {
  onFlash?: (ctx: { shopTabId: number | null; send: (m: MarketingVendorMessage) => void }, ts: Record<string, unknown>, token: string) => Promise<void>;
  onKm?: (ctx: { shopTabId: number | null; send: (m: MarketingVendorMessage) => void }, ts: Record<string, unknown>, token: string) => Promise<void>;
  onCombo?: (ctx: { shopTabId: number | null; send: (m: MarketingVendorMessage) => void }, ts: Record<string, unknown>, token: string) => Promise<void>;
  onDumpFlash?: (shop?: string) => Promise<void>;
  onDumpKm?: () => Promise<void>;
  onDumpCombo?: () => Promise<void>;
}): MarketingVendorModules {
  let registeredOnMessage: ((m: MarketingVendorMessage) => void) | null = null;
  const ctx = {
    listTabId: null as number | null,
    shopTabId: null as number | null,
    lastTabUrls: [] as string[],
    theHeTabShop: 0,
    shopPageMap: {} as Record<string, number>,
    workerShopTabs: {} as Record<string, number>,
    theHeWorkerTabs: 0
  };
  const send = (m: MarketingVendorMessage) => registeredOnMessage?.(m);

  return {
    core: {
      ctx,
      configureMarketingAdapter: (adapterHooks) => {
        registeredOnMessage = adapterHooks.onMessage;
      },
      resetMarketingAdapter: () => {
        registeredOnMessage = null;
        ctx.shopTabId = null;
      }
    },
    exec: { pageInstallHelpers: () => undefined },
    flowChung: {},
    flowFlash: {
      doChayFlashSale: async (ts, token) => {
        if (hooks.onFlash) {
          await hooks.onFlash({ shopTabId: ctx.shopTabId, send }, ts, token);
          return;
        }
        send({
          action: 'pageData',
          kind: 'flashKetQua',
          token,
          data: JSON.stringify({ daTao: true, soSanPham: 10, soKhungDaTao: 1, soTaiChe: 0, canhBao: [] })
        });
      },
      doDumpFlashSale: async (shop) => {
        await hooks.onDumpFlash?.(shop);
        send({
          action: 'pageData',
          kind: 'flashDump',
          data: JSON.stringify({ ketQua: { daTao: false, soSanPham: 0, canhBao: [] }, buoc: [] })
        });
      }
    },
    flowKm: {
      doChayKm: async (ts, token) => {
        if (hooks.onKm) {
          await hooks.onKm({ shopTabId: ctx.shopTabId, send }, ts, token);
          return;
        }
        send({
          action: 'pageData',
          kind: 'kmKetQua',
          token,
          data: JSON.stringify({ daTao: true, soSanPham: 20, canhBao: [] })
        });
      },
      doDumpKm: async () => {
        await hooks.onDumpKm?.();
        send({
          action: 'pageData',
          kind: 'kmDump',
          data: JSON.stringify({ ketQua: { daTao: true, soSanPham: 5, canhBao: [] }, buoc: [] })
        });
      }
    },
    flowCombo: {
      doChayCombo: async (ts, token) => {
        if (hooks.onCombo) {
          await hooks.onCombo({ shopTabId: ctx.shopTabId, send }, ts, token);
          return;
        }
        send({
          action: 'pageData',
          kind: 'kmKetQua',
          token,
          data: JSON.stringify({ daTao: true, soSanPham: 15, canhBao: [] })
        });
      },
      doDumpCombo: async () => {
        await hooks.onDumpCombo?.();
        send({
          action: 'pageData',
          kind: 'kmDump',
          data: JSON.stringify({ ketQua: { daTao: true, soSanPham: 4, canhBao: [] }, buoc: [] })
        });
      }
    }
  };
}

describe('marketing vendored modules and pure helpers', () => {
  it('loads all real vendored marketing ESM modules and exports expected pure functions', async () => {
    const mods = await loadMarketingVendorModules(true);

    expect(typeof mods.flowKm.doChayKm).toBe('function');
    expect(typeof mods.flowKm.doDumpKm).toBe('function');
    expect(typeof mods.flowCombo.doChayCombo).toBe('function');
    expect(typeof mods.flowCombo.doDumpCombo).toBe('function');
    expect(typeof mods.flowFlash.doChayFlashSale).toBe('function');
    expect(typeof mods.flowFlash.doDumpFlashSale).toBe('function');

    const gomCanhBao = mods.flowChung.gomCanhBao as (ds: unknown[], tran?: number) => string[];
    const docMocNgay = mods.flowChung.docMocNgay as (o: unknown) => { loi: string | null; ngayDayDu: string | null };
    const cauLoiThamSo = mods.flowChung.cauLoiThamSo as (loi: Record<string, string>, nhan: string) => string | null;
    const soTrangLonNhat = mods.flowChung.soTrangLonNhat as (coSan: string[]) => number;

    // gomCanhBao
    const grouped = gomCanhBao([
      { loai: 'dup', cau: 'cảnh báo 1', gom: 'trùng', chiTiet: 'trang 1' },
      { loai: 'dup', cau: 'cảnh báo 2', gom: 'trùng', chiTiet: 'trang 2' },
      { loai: 'solo', cau: 'duy nhất' }
    ], 10);
    expect(grouped).toEqual(['2 lần — trùng (trang 1, trang 2)', 'duy nhất']);

    // docMocNgay
    expect(docMocNgay({ ngayTrongThang: 24, thang: 12, nam: 2026, ngayDayDu: '24-12-2026' }).loi).toBeNull();
    expect(docMocNgay({ ngayTrongThang: 24, thang: 12, nam: 2026, ngayDayDu: '25-12-2026' }).loi).toContain('KHÔNG khớp');

    // cauLoiThamSo
    expect(cauLoiThamSo({}, 'KM')).toBeNull();
    expect(cauLoiThamSo({ phanTram: 'sai' }, 'Combo')).toContain('tham số lượt Combo KHÔNG dùng được');

    // soTrangLonNhat
    expect(soTrangLonNhat(['1', '2', '…', '24'])).toBe(24);
    expect(soTrangLonNhat(['…'])).toBe(0);

    // flow-flashsale pure functions
    const docThamSoFlash = mods.flowFlash.docThamSoFlash as (ts: Record<string, unknown>) => {
      loi: string | null;
      cheDo: number;
      daChayItemIds: string[];
    };
    const chonDongTheoSku = mods.flowFlash.chonDongTheoSku as (
      dsDong: Array<{ chiSo: number; itemId: string | null; disabled: boolean }>,
      skuByItemId: Record<string, string>,
      daChaySet: Set<string>,
      daChonSkuSet: Set<string>,
      daChonItemSet: Set<string>,
      gioiHan: number,
      choPhepDaChay: boolean
    ) => { chon: Array<{ chiSo: number; itemId: string; skuKey: string }>; soBoQuaTrungSku: number; soUnrunThay: number };
    const khungChuaDung = mods.flowFlash.khungChuaDung as (
      dsKhung: Array<{ chiSo: number; value: string; disabled: boolean; nhan: string }>,
      daDung: string[],
      rng?: () => number
    ) => { chiSo: number; value: string | null };
    const trangChoKhung = mods.flowFlash.trangChoKhung as (soKhungDaTao: number, soTrang: number) => number;
    const ngayKeTiep = mods.flowFlash.ngayKeTiep as (d: number, m: number, y: number) => { ngay: number; thang: number; nam: number };

    // docThamSoFlash fail-closed
    expect(docThamSoFlash({ ngay: 25, thang: 12, nam: 2026 }).loi).toContain('%giảm');
    const okFlash = docThamSoFlash({
      ngay: 25,
      thang: 12,
      nam: 2026,
      phanTramGiam: 10,
      soLuongThamGia: 15,
      cheDo: 1,
      daChayItemIds: ['1001', 1002, '1001']
    });
    expect(okFlash.loi).toBeNull();
    expect(okFlash.cheDo).toBe(1);
    expect(okFlash.daChayItemIds).toEqual(['1001', '1002']);

    // chonDongTheoSku deduplicates normalized base SKU
    const pick = chonDongTheoSku(
      [
        { chiSo: 0, itemId: '1', disabled: false },
        { chiSo: 1, itemId: '2', disabled: false },
        { chiSo: 2, itemId: '3', disabled: false },
        { chiSo: 3, itemId: '4', disabled: false }
      ],
      { '1': 'N0038-MELXB', '2': 'N0038-ABCDE', '3': 'SP01-XYZAB', '4': '' },
      new Set(),
      new Set(),
      new Set(),
      10,
      false
    );
    expect(pick.chon.map((x) => x.itemId)).toEqual(['1', '3', '4']);
    expect(pick.soBoQuaTrungSku).toBe(1);
    expect(pick.soUnrunThay).toBe(4);

    // khungChuaDung prioritizes 06-22h slots
    const pickedSlot = khungChuaDung(
      [
        { chiSo: 0, value: 'v00', disabled: false, nhan: '00:00 - 02:00' },
        { chiSo: 1, value: 'v09', disabled: false, nhan: '09:00 - 12:00' },
        { chiSo: 2, value: 'v12', disabled: false, nhan: '12:00 - 15:00' }
      ],
      ['v09'],
      () => 0
    );
    expect(pickedSlot.chiSo).toBe(2);
    expect(pickedSlot.value).toBe('v12');

    // trangChoKhung wraps around
    expect([0, 1, 2, 3, 4].map((n) => trangChoKhung(n, 3))).toEqual([1, 2, 3, 1, 2]);

    // ngayKeTiep handles leap year and year rollover
    expect(ngayKeTiep(28, 2, 2024)).toEqual({ ngay: 29, thang: 2, nam: 2024 });
    expect(ngayKeTiep(28, 2, 2026)).toEqual({ ngay: 1, thang: 3, nam: 2026 });
    expect(ngayKeTiep(31, 12, 2026)).toEqual({ ngay: 1, thang: 1, nam: 2027 });
  });
});

describe('sortProgramsByPriority', () => {
  it('orders programs strictly flash -> km -> combo and deduplicates', () => {
    const ordered = sortProgramsByPriority(['combo', 'km', 'flash', 'km', 'combo'] as MktProgramKind[]);
    expect(ordered).toEqual(['flash', 'km', 'combo']);
  });
});

describe('runMarketingFlow', () => {
  function createBaseDeps(overrides: Partial<MarketingFlowDeps> = {}) {
    const recorded: MktRecordShopResultInput[] = [];
    const finalized: MktFinalizeProgramRunInput[] = [];
    const skuCommits: MktUpdateFlashSkuProgressInput[] = [];
    const closedTabs: string[] = [];
    const attentionTabs: Array<{ tabId: string; reason: 'verify' | 'login' }> = [];

    const deps: MarketingFlowDeps = {
      sidecar: {
        mktGetSettings: vi.fn(async () => makeDefaultSettings()),
        mktListProfiles: vi.fn(async () => [makeProfile()]),
        mktBuildProgramPlan: vi.fn(async (req): Promise<MktProgramPlanDto> => ({
          ok: true,
          error: null,
          profileId: req.profileId,
          loai: req.loai,
          loaiName: req.loai === 2 ? 'Flash Sale' : req.loai === 0 ? 'KM' : 'Combo',
          dayKey: '2026-12-24',
          ngayDichFlash: '2026-12-25',
          hanChotIso: null,
          moTa: 'Test plan',
          totalShops: 2,
          skippedDoneCount: 0,
          skippedDoneShopKeys: [],
          flashSoShopTungThay: req.loai === 2 ? 2 : 0,
          shops: [
            { shopKey: 's1', shopName: 'Shop 1', shopLogin: 'shop1', shopId: 1001, rowKey: '101', thamSo: { test: 1 } },
            { shopKey: 's2', shopName: 'Shop 2', shopLogin: 'shop2', shopId: 1002, rowKey: '102', thamSo: { test: 2 } }
          ]
        })),
        mktRecordShopResult: vi.fn(async (entry) => { recorded.push(entry); }),
        mktUpdateFlashSkuProgress: vi.fn(async (entry) => { skuCommits.push(entry); }),
        mktFinalizeProgramRun: vi.fn(async (entry) => { finalized.push(entry); })
      },
      ensurePickerAndReadShops: vi.fn(async () => ({
        ok: true,
        message: 'OK',
        shops: [
          { rowKey: '101', shopId: 1001, shopName: 'Shop 1', shopLogin: 'shop1' },
          { rowKey: '102', shopId: 1002, shopName: 'Shop 2', shopLogin: 'shop2' }
        ]
      })),
      openShopTab: vi.fn(async (_pid, rowKey) => ({ ok: true, tabId: `tab-${rowKey}`, sameTab: false, message: 'OK' })),
      closeShopTab: vi.fn(async (tabId) => { closedTabs.push(tabId); }),
      getTabUrl: vi.fn(() => 'https://banhang.shopee.vn/portal/marketing'),
      execInWebContents: vi.fn(async () => null),
      ensureDbg: vi.fn(async () => undefined),
      trustedClick: vi.fn(async () => undefined),
      dbgSend: vi.fn(async () => ({})),
      markTabAttention: (tabId, reason) => { attentionTabs.push({ tabId, reason }); },
      sleep: vi.fn(async () => undefined),
      ...overrides
    };

    return { deps, recorded, finalized, skuCommits, closedTabs, attentionTabs };
  }

  it('executes multiple programs strictly in flash -> km -> combo priority order', async () => {
    const order: string[] = [];
    const vendor = makeMockVendor({
      onFlash: async ({ send }, _ts, token) => {
        order.push('flash');
        send({ action: 'pageData', kind: 'flashKetQua', token, data: JSON.stringify({ daTao: true, soSanPham: 10, soKhungDaTao: 1 }) });
      },
      onKm: async ({ send }, _ts, token) => {
        order.push('km');
        send({ action: 'pageData', kind: 'kmKetQua', token, data: JSON.stringify({ daTao: true, soSanPham: 20 }) });
      },
      onCombo: async ({ send }, _ts, token) => {
        order.push('combo');
        send({ action: 'pageData', kind: 'kmKetQua', token, data: JSON.stringify({ daTao: true, soSanPham: 15 }) });
      }
    });

    const { deps, finalized } = createBaseDeps({ vendorModules: vendor });
    const status = await runMarketingFlow(
      { profileIds: [10], programs: ['combo', 'km', 'flash'], manual: true },
      deps
    );

    expect(order).toEqual(['flash', 'flash', 'km', 'km', 'combo', 'combo']);
    expect(finalized.map((f) => f.loai)).toEqual([2, 0, 1]);
    expect(finalized[0].shops?.map((s) => s.shopKey)).toEqual(['s1', 's2']);
    expect(finalized[0].ngayDich).toBe('2026-12-25');
    expect(finalized[0].soShopTungThay).toBe(2);
    expect(status.ok).toBe(true);
    expect(status.completedShops).toBe(6);
  });

  it('stops starting new Flash shops when auto cutoff (22:15) has passed', async () => {
    const vendor = makeMockVendor({});
    const { deps, finalized } = createBaseDeps({
      vendorModules: vendor,
      now: () => Date.parse('2026-12-24T15:16:00.000Z') // past 22:15+07:00
    });
    (deps.sidecar.mktBuildProgramPlan as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      error: null,
      profileId: 10,
      loai: 2,
      loaiName: 'Flash Sale',
      dayKey: '2026-12-24',
      ngayDichFlash: '2026-12-25',
      hanChotIso: '2026-12-24T15:15:00.000Z',
      moTa: 'Flash plan',
      totalShops: 2,
      skippedDoneCount: 0,
      skippedDoneShopKeys: [],
      flashSoShopTungThay: 2,
      shops: [
        { shopKey: 's1', shopName: 'Shop 1', shopLogin: 'shop1', shopId: 1001, rowKey: '101', thamSo: {} },
        { shopKey: 's2', shopName: 'Shop 2', shopLogin: 'shop2', shopId: 1002, rowKey: '102', thamSo: {} }
      ]
    });

    const status = await runMarketingFlow(
      { profileIds: [10], programs: ['flash'], manual: false },
      deps
    );

    expect(deps.openShopTab).not.toHaveBeenCalled();
    expect(finalized).toHaveLength(1);
    expect(finalized[0].hetKhung).toBe(true);
    expect(finalized[0].soShopChuaChay).toBe(2);
    expect(status.summaryText).toContain('22:15');
  });

  it('forwards incremental flashSkuTienDo updates before recording final shop result', async () => {
    const events: string[] = [];
    const vendor = makeMockVendor({
      onFlash: async ({ send }, _ts, token) => {
        send({
          action: 'pageData',
          kind: 'flashSkuTienDo',
          token,
          data: JSON.stringify({ itemIdsDaChay: ['111', '222'], skuDaResetChuKy: true })
        });
        send({
          action: 'pageData',
          kind: 'flashKetQua',
          token,
          data: JSON.stringify({ daTao: true, soSanPham: 2, soKhungDaTao: 1, itemIdsDaChay: ['111', '222'], skuDaResetChuKy: true })
        });
      }
    });

    const { deps, skuCommits, recorded } = createBaseDeps({ vendorModules: vendor });
    (deps.sidecar.mktUpdateFlashSkuProgress as ReturnType<typeof vi.fn>).mockImplementation(async (entry) => {
      events.push('sku');
      skuCommits.push(entry);
    });
    (deps.sidecar.mktRecordShopResult as ReturnType<typeof vi.fn>).mockImplementation(async (entry) => {
      events.push('record');
      recorded.push(entry);
    });

    await runMarketingFlow({ profileIds: [10], programs: ['flash'], manual: true }, deps);

    expect(skuCommits).toHaveLength(2);
    expect(skuCommits[0]).toMatchObject({
      profileId: 10,
      shopKey: 's1',
      itemIdsDaChay: ['111', '222'],
      skuDaResetChuKy: true
    });
    expect(events).toEqual(['sku', 'record', 'sku', 'record']);
  });

  it('stops shop loop immediately on captcha and finalizes with captcha: true', async () => {
    let calls = 0;
    const vendor = makeMockVendor({
      onKm: async ({ send }, _ts, token) => {
        calls++;
        send({ action: 'captcha', message: 'https://banhang.shopee.vn/verify/traffic/error' });
        send({
          action: 'pageData',
          kind: 'kmKetQua',
          token,
          data: JSON.stringify({ daTao: false, soSanPham: 0, captcha: true, buocHong: [{ ten: '1', loi: 'verify' }] })
        });
      }
    });

    const { deps, finalized, attentionTabs } = createBaseDeps({ vendorModules: vendor });
    const status = await runMarketingFlow(
      { profileIds: [10], programs: ['km', 'combo'], manual: true },
      deps
    );

    expect(calls).toBe(1);
    expect(status.captcha).toBe(true);
    expect(status.ok).toBe(false);
    expect(attentionTabs).toEqual([{ tabId: 'tab-101', reason: 'verify' }]);
    expect(finalized).toHaveLength(1);
    expect(finalized[0].captcha).toBe(true);
    expect(finalized[0].soShopChuaChay).toBe(1);
  });

  it('skips profile when same subaccountUser is busy in Product Man', async () => {
    const vendor = makeMockVendor({});
    const { deps, finalized } = createBaseDeps({
      vendorModules: vendor,
      isSubaccountBusyByProductMan: (u) => u === 'sub_a'
    });

    const status = await runMarketingFlow(
      { profileIds: [10], programs: ['km'], manual: true },
      deps
    );

    expect(deps.ensurePickerAndReadShops).not.toHaveBeenCalled();
    expect(finalized).toHaveLength(0);
    expect(status.summaryText).toContain('Xung đột PM: 1 hồ sơ');
  });

  it('stops cleanly when AbortSignal is aborted', async () => {
    const controller = new AbortController();
    const vendor = makeMockVendor({
      onKm: async ({ send }, _ts, token) => {
        controller.abort();
        send({ action: 'pageData', kind: 'kmKetQua', token, data: JSON.stringify({ daTao: true, soSanPham: 10 }) });
      }
    });

    const { deps, finalized } = createBaseDeps({ vendorModules: vendor, signal: controller.signal });
    const status = await runMarketingFlow(
      { profileIds: [10], programs: ['km'], manual: true },
      deps
    );

    expect(deps.openShopTab).toHaveBeenCalledTimes(1);
    expect(finalized).toHaveLength(1);
    expect(finalized[0].soShopChuaChay).toBe(1);
    expect(status.ok).toBe(false);
    expect(status.summaryText).toContain('Đã dừng theo yêu cầu');
  });

  it('runs diagnostic dump on only the first shop without recording or finalizing', async () => {
    const onDumpFlash = vi.fn(async () => undefined);
    const vendor = makeMockVendor({ onDumpFlash });
    const { deps, recorded, finalized } = createBaseDeps({ vendorModules: vendor });

    const status = await runMarketingFlow(
      { profileIds: [10], programs: ['km'], manual: true, diagnosticMode: 'flash' },
      deps
    );

    expect(onDumpFlash).toHaveBeenCalledTimes(1);
    expect(onDumpFlash).toHaveBeenCalledWith('Shop 1');
    expect(recorded).toHaveLength(0);
    expect(finalized).toHaveLength(0);
    expect(status.ok).toBe(true);
  });

  it('vendor flow-flashsale.js removes 120s idle wait and filters bulk wrappers in pageAnhBangSanPhamFlash', () => {
    const flashPath = resolve(__dirname, '../src/main/flows/vendor/marketing/flow-flashsale.js');
    const source = readFileSync(flashPath, 'utf8');

    expect(source).toMatch(/const\s+CHO_DIALOG_TAO_NHIP\s*=\s*4\s*;/);
    expect(source).toMatch(/const\s+CHO_O_NGAY_DO_NHIP\s*=\s*40\s*;/);

    const fnMatch = source.match(/function\s+pageAnhBangSanPhamFlash\s*\([^)]*\)\s*\{[\s\S]*?\n\}/);
    expect(fnMatch).not.toBeNull();

    const mkSuffix = (val: string, ancestorClasses: string[]) => ({
      textContent: '%GIẢM',
      closest: (selector: string) => {
        const targets = selector.split(',').map((s) => s.trim().replace(/^\./, ''));
        return ancestorClasses.some((c) => targets.includes(c)) ? {} : null;
      },
      parentElement: {
        querySelector: () => ({ value: val })
      }
    });

    const suffixes = [
      mkSuffix('15', ['detail-batch']),
      mkSuffix('15', ['batch-setting-panel']),
      mkSuffix('15', ['batch-setting-wrapper']),
      mkSuffix('15', ['product-row']),
      mkSuffix('20', ['product-row']),
      mkSuffix('', ['product-row'])
    ];

    const sandbox: Record<string, unknown> = {
      document: {
        querySelectorAll: (sel: string) => (sel === '.eds-input__suffix' ? suffixes : [])
      }
    };
    vm.runInNewContext(`${fnMatch![0]}\nthis.fn = pageAnhBangSanPhamFlash;`, sandbox);
    const fn = sandbox.fn as (target?: number | string) => {
      soO: number;
      soODaCoSo: number;
      soDungGiaTri: number;
      mauDau: string[];
    };

    expect(fn(15)).toEqual({
      soO: 3,
      soODaCoSo: 2,
      soDungGiaTri: 1,
      mauDau: ['15', '20', '']
    });
  });

  it('isolates per-profile captcha and abort from sibling parallel workers and passes isAutoRun', async () => {
    const p1 = makeProfile({ profileId: 10, name: 'MKT A', subaccountUser: 'sub_a' });
    const p2 = makeProfile({ profileId: 20, name: 'MKT B', subaccountUser: 'sub_b' });
    const recorded: MktRecordShopResultInput[] = [];
    const finalized: MktFinalizeProgramRunInput[] = [];
    const p2Finished = { done: false };
    const abortP1 = new AbortController();

    const vendor = makeMockVendor({
      onKm: async ({ send }, ts, token) => {
        if (token.startsWith('10-')) {
          send({ action: 'captcha', message: 'verify on p1' });
          send({ action: 'pageData', kind: 'kmKetQua', token, data: JSON.stringify({ daTao: false, captcha: true }) });
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
        p2Finished.done = true;
        send({ action: 'pageData', kind: 'kmKetQua', token, data: JSON.stringify({ daTao: true, soSanPham: 5 }) });
      }
    });
    // Enable ALS so concurrency=2 runs both workers in parallel
    const als = new AsyncLocalStorage<{ onMessage: (m: MarketingVendorMessage) => void }>();
    vendor.core.createDefaultMarketingCtx = () => ({
      listTabId: null,
      shopTabId: null,
      lastTabUrls: [],
      theHeTabShop: 0,
      shopPageMap: {},
      workerShopTabs: {},
      theHeWorkerTabs: 0
    });
    vendor.core.runWithMarketingContext = async (store, fn) =>
      als.run({ onMessage: store.hooks.onMessage }, fn);
    vendor.flowKm.doChayKm = async (_ts, token) => {
      if (token.startsWith('10-')) {
        abortP1.abort();
        throw new Error('Đã dừng bởi người dùng');
      }
      await new Promise((r) => setTimeout(r, 20));
      p2Finished.done = true;
      als.getStore()?.onMessage({
        action: 'pageData',
        kind: 'kmKetQua',
        token,
        data: JSON.stringify({ daTao: true, soSanPham: 5 })
      });
    };

    const { deps } = createBaseDeps({
      vendorModules: vendor,
      getProfileSignal: (pid) => (pid === 10 ? abortP1.signal : new AbortController().signal),
      sidecar: {
        mktGetSettings: vi.fn(async () => makeDefaultSettings({ parallelCount: 2 })),
        mktListProfiles: vi.fn(async () => [p1, p2]),
        mktBuildProgramPlan: vi.fn(async (inp): Promise<MktProgramPlanDto> => ({
          ok: true,
          error: null,
          profileId: inp.profileId,
          loai: inp.loai,
          loaiName: 'KM của Shop',
          moTa: 'Test',
          dayKey: '2026-12-29',
          ngayDichFlash: null,
          hanChotIso: null,
          totalShops: 1,
          skippedDoneCount: 0,
          skippedDoneShopKeys: [],
          flashSoShopTungThay: 0,
          shops: [
            { shopKey: 's1', rowKey: '1', shopId: 1, shopName: 'Shop 1', shopLogin: 'shop1', thamSo: {} }
          ]
        })),
        mktRecordShopResult: vi.fn(async (inp) => {
          recorded.push(inp);
          return { ok: true };
        }),
        mktUpdateFlashSkuProgress: vi.fn(async () => ({ ok: true })),
        mktFinalizeProgramRun: vi.fn(async (inp) => {
          finalized.push(inp);
          return { ok: true };
        })
      }
    });

    const status = await runMarketingFlow(
      { profileIds: [10, 20], programs: ['km'], manual: false },
      deps
    );

    expect(p2Finished.done).toBe(true);
    // Aborted p1 must not record a fake shop error
    expect(recorded.filter((r) => r.profileId === 10)).toHaveLength(0);
    expect(recorded.filter((r) => r.profileId === 20)).toHaveLength(1);
    expect(recorded.find((r) => r.profileId === 20)?.daTao).toBe(true);
    // isAutoRun is true because manual: false
    expect(finalized.every((f) => f.isAutoRun === true)).toBe(true);
    expect(finalized.every((f) => f.loi === null)).toBe(true);
    expect(status.completedShops).toBe(1);
  });

  it('calls onProfileNeedsHuman with login when ensurePickerAndReadShops returns needsHuman', async () => {
    const onProfileNeedsHuman = vi.fn();
    const vendor = makeMockVendor({});
    const { deps } = createBaseDeps({
      vendorModules: vendor,
      onProfileNeedsHuman,
      ensurePickerAndReadShops: vi.fn(async () => ({
        ok: false,
        needsHuman: true,
        message: 'Cần đăng nhập'
      }))
    });

    await runMarketingFlow({ profileIds: [10], programs: ['km'], manual: false }, deps);

    expect(onProfileNeedsHuman).toHaveBeenCalledTimes(1);
    expect(onProfileNeedsHuman).toHaveBeenCalledWith(10, 'login');
  });

  it('calls onProfileNeedsHuman with verify when openShopTab returns needsHuman', async () => {
    const onProfileNeedsHuman = vi.fn();
    const vendor = makeMockVendor({});
    const { deps } = createBaseDeps({
      vendorModules: vendor,
      onProfileNeedsHuman,
      openShopTab: vi.fn(async () => ({
        ok: false,
        needsHuman: true,
        message: 'Phát hiện CAPTCHA'
      }))
    });

    await runMarketingFlow({ profileIds: [10], programs: ['km'], manual: false }, deps);

    expect(onProfileNeedsHuman).toHaveBeenCalledTimes(1);
    expect(onProfileNeedsHuman).toHaveBeenCalledWith(10, 'verify');
  });

  it('calls onProfileNeedsHuman with verify when vendor emits action captcha', async () => {
    const onProfileNeedsHuman = vi.fn();
    const vendor = makeMockVendor({
      onKm: async ({ send }, _ts, token) => {
        send({ action: 'captcha', message: 'https://banhang.shopee.vn/verify/traffic/error' });
        send({
          action: 'pageData',
          kind: 'kmKetQua',
          token,
          data: JSON.stringify({ daTao: false, captcha: true })
        });
      }
    });
    const { deps } = createBaseDeps({
      vendorModules: vendor,
      onProfileNeedsHuman
    });

    await runMarketingFlow({ profileIds: [10], programs: ['km'], manual: false }, deps);

    expect(onProfileNeedsHuman).toHaveBeenCalledTimes(1);
    expect(onProfileNeedsHuman).toHaveBeenCalledWith(10, 'verify');
  });

  it('calls onProfileNeedsHuman with abort reason when profile is aborted for login or verify', async () => {
    // Case 1: login abort after ensurePickerAndReadShops
    const onLogin = vi.fn();
    const abortLogin = new AbortController();
    const vendor1 = makeMockVendor({});
    const { deps: deps1 } = createBaseDeps({
      vendorModules: vendor1,
      onProfileNeedsHuman: onLogin,
      getProfileSignal: () => abortLogin.signal,
      getProfileAbortReason: () => 'login',
      ensurePickerAndReadShops: vi.fn(async () => {
        abortLogin.abort();
        return { ok: false, message: 'Aborted' };
      })
    });
    await runMarketingFlow({ profileIds: [10], programs: ['km'], manual: false }, deps1);
    expect(onLogin).toHaveBeenCalledTimes(1);
    expect(onLogin).toHaveBeenCalledWith(10, 'login');

    // Case 2: verify abort after openShopTab
    const onVerify = vi.fn();
    const abortVerify = new AbortController();
    const vendor2 = makeMockVendor({});
    const { deps: deps2 } = createBaseDeps({
      vendorModules: vendor2,
      onProfileNeedsHuman: onVerify,
      getProfileSignal: () => abortVerify.signal,
      getProfileAbortReason: () => 'verify',
      openShopTab: vi.fn(async () => {
        abortVerify.abort();
        return { ok: false, message: 'Aborted' };
      })
    });
    await runMarketingFlow({ profileIds: [10], programs: ['km'], manual: false }, deps2);
    expect(onVerify).toHaveBeenCalledTimes(1);
    expect(onVerify).toHaveBeenCalledWith(10, 'verify');
  });

  it('supports programsByProfile per account, skips empty profiles, and falls back to input.programs', async () => {
    const profileA = makeProfile({ profileId: 10, name: 'Acc A', subaccountUser: 'sub_a' });
    const profileB = makeProfile({ profileId: 20, name: 'Acc B', subaccountUser: 'sub_b' });
    const profileC = makeProfile({ profileId: 30, name: 'Acc C', subaccountUser: 'sub_c' });
    const profileD = makeProfile({ profileId: 40, name: 'Acc D', subaccountUser: 'sub_d' });

    expect(
      resolveProgramsForProfile(
        {
          profileIds: [10, 20, 30, 40],
          programs: ['combo'],
          programsByProfile: {
            10: ['combo', 'km'],
            20: ['flash'],
            30: []
          },
          manual: true
        },
        40
      )
    ).toEqual(['combo']);

    const executed: string[] = [];
    const openedPickers: number[] = [];
    const vendor = makeMockVendor({
      onFlash: async ({ send }, _ts, token) => {
        executed.push('flash');
        send({
          action: 'pageData',
          kind: 'flashKetQua',
          token,
          data: JSON.stringify({ daTao: true, soSanPham: 1, soKhungDaTao: 1 })
        });
      },
      onKm: async ({ send }, _ts, token) => {
        executed.push('km');
        send({
          action: 'pageData',
          kind: 'kmKetQua',
          token,
          data: JSON.stringify({ daTao: true, soSanPham: 1 })
        });
      },
      onCombo: async ({ send }, _ts, token) => {
        executed.push('combo');
        send({
          action: 'pageData',
          kind: 'kmKetQua',
          token,
          data: JSON.stringify({ daTao: true, soSanPham: 1 })
        });
      }
    });

    const { deps, finalized } = createBaseDeps({
      vendorModules: vendor,
      ensurePickerAndReadShops: vi.fn(async (profile) => {
        openedPickers.push(profile.profileId);
        return {
          ok: true,
          message: 'OK',
          shops: [{ rowKey: `${profile.profileId}1`, shopId: profile.profileId * 100 + 1, shopName: `Shop ${profile.profileId}`, shopLogin: `shop${profile.profileId}` }]
        };
      })
    });
    (deps.sidecar.mktListProfiles as ReturnType<typeof vi.fn>).mockResolvedValue([
      profileA,
      profileB,
      profileC,
      profileD
    ]);
    (deps.sidecar.mktBuildProgramPlan as ReturnType<typeof vi.fn>).mockImplementation(async (req) => ({
      ok: true,
      error: null,
      profileId: req.profileId,
      loai: req.loai,
      loaiName: req.loai === 2 ? 'Flash Sale' : req.loai === 0 ? 'KM' : 'Combo',
      dayKey: '2026-12-24',
      ngayDichFlash: '2026-12-25',
      hanChotIso: null,
      moTa: 'Test plan',
      totalShops: 1,
      skippedDoneCount: 0,
      skippedDoneShopKeys: [],
      flashSoShopTungThay: req.loai === 2 ? 1 : 0,
      shops: [{ shopKey: `s-${req.profileId}`, shopName: `Shop ${req.profileId}`, shopLogin: `shop${req.profileId}`, shopId: req.profileId * 100 + 1, rowKey: `${req.profileId}1`, thamSo: {} }]
    }));

    const status = await runMarketingFlow(
      {
        profileIds: [10, 20, 30, 40],
        programs: ['combo'],
        programsByProfile: {
          10: ['combo', 'km'],
          20: ['flash'],
          30: []
        },
        manual: true
      },
      deps
    );

    expect(status.ok).toBe(true);
    expect(openedPickers).toEqual([10, 20, 40]);
    expect(finalized.map((f) => [f.profileId, f.loai])).toEqual([
      [10, 0],
      [10, 1],
      [20, 2],
      [40, 1]
    ]);
    expect(executed).toEqual(['km', 'combo', 'flash', 'combo']);
  });
});
