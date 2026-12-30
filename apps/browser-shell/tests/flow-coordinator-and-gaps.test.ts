import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type {
  HarvestBuyerAccountDto,
  HarvestDownloadVideoInput,
  HarvestPlanRunResultDto,
  HarvestSaveItemResultDto,
  HarvestSettingsDto,
  HarvestTodoRowDto,
  MktGlobalSettingsDto,
  MktProfileSummaryDto,
  MktProgramPlanDto
} from '@new-shopee-tools/shared-contracts';
import { FlowCoordinator } from '../src/main/flow-coordinator';
import {
  runHarvestScrapeFlow,
  type CdpPdpCaptureEvent,
  type CdpPdpCaptureHandle,
  type HarvestSidecarApi
} from '../src/main/flows/harvest-scrape-flow';
import {
  runMarketingFlow,
  type MarketingVendorModules
} from '../src/main/flows/marketing-flow';
import { resolveSidecarLaunchTarget } from '../src/main/sidecar-client';

function createDeferred<T = void>() {
  let resolveFn!: (value: T | PromiseLike<T>) => void;
  let rejectFn!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolveFn = res;
    rejectFn = rej;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function makeMktProfile(id: number, name: string, subaccountUser: string): MktProfileSummaryDto {
  return {
    profileId: id,
    name,
    lane: 'marketing',
    loginType: 'subaccount',
    subaccountUser,
    proxyUrl: null,
    notes: null,
    partitionKey: `persist:profile-${id}`,
    shopCount: 1,
    createdAt: '2026-12-24T00:00:00.000Z',
    updatedAt: '2026-12-24T00:00:00.000Z',
    config: {
      profileId: id,
      tuDong: true,
      soNgay: 180,
      phanTram: 5,
      gioBatDau: '09:00',
      gioKetThuc: '23:00',
      lanChayCuoi: null,
      lanThuTuDong: null,
      cfgUpdatedAt: null,
      comboBat: false,
      comboGioBatDau: '09:00',
      comboGioKetThuc: '23:00',
      comboLoai: 3,
      comboMuaSl: 2,
      comboGiam: 2000,
      comboGioiHan: 3,
      comboLanChayCuoi: null,
      comboLanThuTuDong: null,
      flashBat: false,
      flashLanChayCuoi: null,
      flashLanThuTuDong: null,
      flashPhanTramGiam: 5,
      flashSoLuongThamGia: 10,
      flashCheDo: 0,
      chonKm: true,
      chonCombo: false,
      chonFlash: false,
      autoAttemptDay: null,
      autoAttemptsKm: 0,
      autoAttemptsCombo: 0,
      autoAttemptsFlash: 0
    }
  };
}

describe('FlowCoordinator (Stage 6 multi-lane)', () => {
  it('allows concurrent orders, marketing, and harvest on distinct profiles', () => {
    const fc = new FlowCoordinator();
    const o = fc.tryStart({ lane: 'orders', action: 'orders:startCheck', profileIds: [1] });
    const m = fc.tryStart({
      lane: 'marketing',
      action: 'marketing:run',
      profileIds: [2],
      subaccountUsers: ['MKT@shop.vn']
    });
    const h = fc.tryStart({ lane: 'harvest', action: 'harvest:run', profileIds: [3] });

    expect(o.ok).toBe(true);
    expect(m.ok).toBe(true);
    expect(h.ok).toBe(true);
    expect(fc.hasAnyRunning()).toBe(true);
    expect(fc.listActive()).toHaveLength(3);
  });

  it('blocks duplicate run on the same lane and releases cleanly on finish', () => {
    const fc = new FlowCoordinator();
    const first = fc.tryStart({ lane: 'orders', action: 'orders:startCheck', profileIds: [1] });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const dup = fc.tryStart({ lane: 'orders', action: 'orders:redownloadSlip', profileIds: [2] });
    expect(dup.ok).toBe(false);

    fc.finish(first.handle);
    const retry = fc.tryStart({ lane: 'orders', action: 'orders:redownloadSlip', profileIds: [2] });
    expect(retry.ok).toBe(true);
  });

  it('allows same profileId concurrently across independent module lanes and blocks within same module', () => {
    const fc = new FlowCoordinator();
    const orders = fc.tryStart({ lane: 'orders', action: 'orders:startCheck', profileIds: [42] });
    const marketing = fc.tryStart({ lane: 'marketing', action: 'marketing:run', profileIds: [42] });
    const harvest = fc.tryStart({ lane: 'harvest', action: 'harvest:run', profileIds: [42] });
    const xem = fc.tryStart({ lane: 'xem', action: 'flows:syncSelectedShops', profileIds: [42] });

    expect(orders.ok).toBe(true);
    expect(marketing.ok).toBe(true);
    expect(harvest.ok).toBe(true);
    expect(xem.ok).toBe(true);

    expect(fc.getBusyProfileIdsByModule()).toEqual({
      xem: [42],
      orders: [42],
      marketing: [42],
      harvest: [42]
    });
    expect(fc.isProfileBusy(42, 'orders')).toBe(true);
    expect(fc.getActionForProfile(42, 'harvest')).toBe('harvest:run');

    // Same module (xem <-> xem_upload <-> xem_video) MUST still block duplicate profileId
    const uploadConflict = fc.tryStart({
      lane: 'xem_upload',
      action: 'productMan:startAutoUpload',
      profileIds: [42]
    });
    const videoConflict = fc.tryStart({
      lane: 'xem_video',
      action: 'productMan:startAttachVideo',
      profileIds: [42]
    });
    const liveVideoConflict = fc.tryStart({
      lane: 'xem_live_video',
      action: 'productMan:startLiveVideoUpload',
      profileIds: [42]
    });
    expect(uploadConflict.ok).toBe(false);
    expect(videoConflict.ok).toBe(false);
    expect(liveVideoConflict.ok).toBe(false);
    expect(uploadConflict.ok ? '' : uploadConflict.message).toContain('#42');

    if (!orders.ok || !marketing.ok || !harvest.ok || !xem.ok) return;

    // abortProfile with moduleLane only aborts that module's entry
    expect(fc.abortProfile(42, 'verify', 'orders')).toBe(true);
    expect(orders.handle.signal.aborted).toBe(true);
    expect(fc.getAbortReason(orders.handle)).toBe('verify');
    expect(harvest.handle.signal.aborted).toBe(false);
    expect(marketing.handle.signal.aborted).toBe(false);
    expect(xem.handle.signal.aborted).toBe(false);
  });

  it('blocks bidirectional xem <-> marketing subaccount conflict (case-insensitive)', () => {
    const fc = new FlowCoordinator();
    const xem = fc.tryStart({
      lane: 'xem',
      action: 'productMan:startAutoUpload',
      profileIds: [10],
      subaccountUsers: ['  Team.A@Shop.VN ']
    });
    expect(xem.ok).toBe(true);
    expect(fc.isSubaccountBusyInLane('xem', 'team.a@shop.vn')).toBe(true);
    expect(fc.isSubaccountBusyInOtherLane('marketing', 'TEAM.A@SHOP.VN')).toBe(true);

    const mktConflict = fc.tryStart({
      lane: 'marketing',
      action: 'marketing:run',
      profileIds: [20],
      subaccountUsers: ['team.a@shop.vn']
    });
    expect(mktConflict.ok).toBe(false);

    if (xem.ok) fc.finish(xem.handle);

    const mkt = fc.tryStart({
      lane: 'marketing',
      action: 'marketing:run',
      profileIds: [20],
      subaccountUsers: ['Team.A@Shop.VN']
    });
    expect(mkt.ok).toBe(true);
    expect(fc.isSubaccountBusyInLane('marketing', 'team.a@shop.vn')).toBe(true);

    const xemConflict = fc.tryStart({
      lane: 'xem',
      action: 'productMan:runDeleteLive',
      profileIds: [10],
      subaccountUsers: ['team.a@shop.vn']
    });
    expect(xemConflict.ok).toBe(false);
  });

  it('abortProfile only aborts the lane holding that profile and keeps other lanes alive', () => {
    const fc = new FlowCoordinator();
    const o = fc.tryStart({ lane: 'orders', action: 'orders:startCheck', profileIds: [1] });
    const m = fc.tryStart({ lane: 'marketing', action: 'marketing:run', profileIds: [2] });
    expect(o.ok && m.ok).toBe(true);
    if (!o.ok || !m.ok) return;

    const aborted = fc.abortProfile(1, 'verify');
    expect(aborted).toBe(true);
    expect(o.handle.signal.aborted).toBe(true);
    expect(fc.getAbortReason(o.handle)).toBe('verify');
    expect(m.handle.signal.aborted).toBe(false);
    expect(fc.getAbortReason(m.handle)).toBeNull();
  });

  it('allows all 6 slots concurrently on distinct profiles and subaccounts and exposes active snapshot helpers', () => {
    const fc = new FlowCoordinator();
    const o = fc.tryStart({ lane: 'orders', action: 'orders:startCheck', profileIds: [6], subaccountUsers: ['s6@shop.vn'] });
    const m = fc.tryStart({ lane: 'marketing', action: 'marketing:run', profileIds: [2], subaccountUsers: ['s2@shop.vn'] });
    const h = fc.tryStart({ lane: 'harvest', action: 'harvest:run', profileIds: [5] });
    const x = fc.tryStart({ lane: 'xem', action: 'flows:syncSelectedShops', profileIds: [1], subaccountUsers: ['s1@shop.vn'] });
    const u = fc.tryStart({ lane: 'xem_upload', action: 'productMan:startAutoUpload', profileIds: [4], subaccountUsers: ['s4@shop.vn'] });
    const v = fc.tryStart({ lane: 'xem_video', action: 'productMan:startAttachVideo', profileIds: [3], subaccountUsers: ['s3@shop.vn'] });

    expect(o.ok && m.ok && h.ok && x.ok && u.ok && v.ok).toBe(true);
    expect(fc.listActive()).toHaveLength(6);
    expect(fc.getActiveSlots().sort()).toEqual([
      'harvest',
      'marketing',
      'orders',
      'xem',
      'xem_upload',
      'xem_video'
    ]);
    expect(fc.getActiveProfileIds()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(fc.getActionForProfile(1)).toBe('flows:syncSelectedShops');
    expect(fc.getActionForProfile(4)).toBe('productMan:startAutoUpload');
    expect(fc.getActionForProfile(3)).toBe('productMan:startAttachVideo');
    expect(fc.getActionForProfile(999)).toBeNull();
  });

  it('blocks xem_upload <-> xem_video on same profileId or subaccountUser (case-insensitive) and allows distinct ones', () => {
    const fc = new FlowCoordinator();
    const u = fc.tryStart({
      lane: 'xem_upload',
      action: 'productMan:startAutoUpload',
      profileIds: [11],
      subaccountUsers: ['  Team.Upload@Shop.VN ']
    });
    expect(u.ok).toBe(true);

    const sameProfile = fc.tryStart({
      lane: 'xem_video',
      action: 'productMan:startAttachVideo',
      profileIds: [11],
      subaccountUsers: ['other@shop.vn']
    });
    expect(sameProfile.ok).toBe(false);

    const sameSub = fc.tryStart({
      lane: 'xem_video',
      action: 'productMan:startAttachVideo',
      profileIds: [12],
      subaccountUsers: ['team.upload@shop.vn']
    });
    expect(sameSub.ok).toBe(false);

    const distinct = fc.tryStart({
      lane: 'xem_video',
      action: 'productMan:startAttachVideo',
      profileIds: [12],
      subaccountUsers: ['team.video@shop.vn']
    });
    expect(distinct.ok).toBe(true);
    expect(fc.isSubaccountBusyInSlots(['xem', 'xem_upload', 'xem_video'], 'TEAM.UPLOAD@SHOP.VN')).toBe(true);
    expect(fc.isSubaccountBusyInSlots(['xem', 'xem_upload', 'xem_video'], 'TEAM.VIDEO@SHOP.VN')).toBe(true);
    expect(fc.isSubaccountBusyInSlots(['xem', 'xem_upload', 'xem_video'], 'nobody@shop.vn')).toBe(false);
  });

  it('allows orders + marketing on same subaccountUser with distinct profiles while blocking xem/xem_upload/xem_video <-> marketing', () => {
    const fc = new FlowCoordinator();
    const o = fc.tryStart({
      lane: 'orders',
      action: 'orders:startCheck',
      profileIds: [101],
      subaccountUsers: ['shared@shop.vn']
    });
    const m = fc.tryStart({
      lane: 'marketing',
      action: 'marketing:run',
      profileIds: [102],
      subaccountUsers: ['SHARED@SHOP.VN']
    });
    expect(o.ok).toBe(true);
    expect(m.ok).toBe(true);

    expect(
      fc.tryStart({ lane: 'xem', action: 'flows:readShopList', profileIds: [103], subaccountUsers: ['shared@shop.vn'] }).ok
    ).toBe(false);
    expect(
      fc.tryStart({ lane: 'xem_upload', action: 'productMan:startAutoUpload', profileIds: [104], subaccountUsers: ['shared@shop.vn'] }).ok
    ).toBe(false);
    expect(
      fc.tryStart({ lane: 'xem_video', action: 'productMan:startAttachVideo', profileIds: [105], subaccountUsers: ['shared@shop.vn'] }).ok
    ).toBe(false);
    expect(
      fc.tryStart({ lane: 'xem_live_video', action: 'productMan:startLiveVideoUpload', profileIds: [106], subaccountUsers: ['shared@shop.vn'] }).ok
    ).toBe(false);

    if (m.ok) fc.finish(m.handle);

    const v = fc.tryStart({
      lane: 'xem_video',
      action: 'productMan:startAttachVideo',
      profileIds: [105],
      subaccountUsers: ['shared@shop.vn']
    });
    expect(v.ok).toBe(true);
    expect(
      fc.tryStart({ lane: 'marketing', action: 'marketing:run', profileIds: [102], subaccountUsers: ['SHARED@SHOP.VN'] }).ok
    ).toBe(false);
  });

  it('abortLane(xem_video) only aborts xem_video and leaves all other 5 slots running', () => {
    const fc = new FlowCoordinator();
    const o = fc.tryStart({ lane: 'orders', action: 'orders:startCheck', profileIds: [1] });
    const m = fc.tryStart({ lane: 'marketing', action: 'marketing:run', profileIds: [2] });
    const h = fc.tryStart({ lane: 'harvest', action: 'harvest:run', profileIds: [3] });
    const x = fc.tryStart({ lane: 'xem', action: 'flows:readShopList', profileIds: [4] });
    const u = fc.tryStart({ lane: 'xem_upload', action: 'productMan:startAutoUpload', profileIds: [5] });
    const v = fc.tryStart({ lane: 'xem_video', action: 'productMan:startAttachVideo', profileIds: [6] });
    expect(o.ok && m.ok && h.ok && x.ok && u.ok && v.ok).toBe(true);
    if (!o.ok || !m.ok || !h.ok || !x.ok || !u.ok || !v.ok) return;

    expect(fc.abortLane('xem_video')).toBe(true);
    expect(v.handle.signal.aborted).toBe(true);
    expect(u.handle.signal.aborted).toBe(false);
    expect(x.handle.signal.aborted).toBe(false);
    expect(o.handle.signal.aborted).toBe(false);
    expect(m.handle.signal.aborted).toBe(false);
    expect(h.handle.signal.aborted).toBe(false);
  });

  it('supports xem_live_video slot isolation, profile/subaccount conflicts, and targeted abortLane', () => {
    const fc = new FlowCoordinator();
    const o = fc.tryStart({ lane: 'orders', action: 'orders:startCheck', profileIds: [1], subaccountUsers: ['s1@shop.vn'] });
    const m = fc.tryStart({ lane: 'marketing', action: 'marketing:run', profileIds: [2], subaccountUsers: ['mkt@shop.vn'] });
    const h = fc.tryStart({ lane: 'harvest', action: 'harvest:run', profileIds: [3] });
    const x = fc.tryStart({ lane: 'xem', action: 'flows:readShopList', profileIds: [4], subaccountUsers: ['xem@shop.vn'] });
    const u = fc.tryStart({ lane: 'xem_upload', action: 'productMan:startAutoUpload', profileIds: [5], subaccountUsers: ['upload@shop.vn'] });
    const v = fc.tryStart({ lane: 'xem_video', action: 'productMan:startAttachVideo', profileIds: [6], subaccountUsers: ['video@shop.vn'] });
    const lv = fc.tryStart({
      lane: 'xem_live_video',
      action: 'productMan:startLiveVideoUpload',
      profileIds: [7],
      subaccountUsers: ['  LiveVid@Shop.VN ']
    });

    expect(o.ok && m.ok && h.ok && x.ok && u.ok && v.ok && lv.ok).toBe(true);
    if (!o.ok || !m.ok || !h.ok || !x.ok || !u.ok || !v.ok || !lv.ok) return;

    expect(fc.listActive()).toHaveLength(7);
    expect(fc.getBusyProfileIdsByModule().xem).toEqual([4, 5, 6, 7]);
    expect(fc.isSubaccountBusyInSlots(['xem', 'xem_upload', 'xem_video', 'xem_live_video'], 'livevid@shop.vn')).toBe(true);

    // Same profileId across orders/harvest/marketing allowed while same module (xem) is blocked
    expect(fc.tryStart({ lane: 'xem', action: 'dup', profileIds: [7] }).ok).toBe(false);
    expect(fc.tryStart({ lane: 'xem_upload', action: 'dup', profileIds: [7] }).ok).toBe(false);
    expect(fc.tryStart({ lane: 'xem_video', action: 'dup', profileIds: [7] }).ok).toBe(false);

    // Subaccount conflict against xem, xem_upload, xem_video, marketing
    expect(fc.tryStart({ lane: 'xem', action: 'dupSub', profileIds: [99], subaccountUsers: ['LIVEVID@SHOP.VN'] }).ok).toBe(false);
    expect(fc.tryStart({ lane: 'xem_upload', action: 'dupSub', profileIds: [99], subaccountUsers: ['LIVEVID@SHOP.VN'] }).ok).toBe(false);
    expect(fc.tryStart({ lane: 'xem_video', action: 'dupSub', profileIds: [99], subaccountUsers: ['LIVEVID@SHOP.VN'] }).ok).toBe(false);
    expect(fc.tryStart({ lane: 'marketing', action: 'dupSub', profileIds: [99], subaccountUsers: ['LIVEVID@SHOP.VN'] }).ok).toBe(false);

    // abortLane('xem_live_video') only aborts xem_live_video
    expect(fc.abortLane('xem_live_video')).toBe(true);
    expect(lv.handle.signal.aborted).toBe(true);
    expect(o.handle.signal.aborted).toBe(false);
    expect(m.handle.signal.aborted).toBe(false);
    expect(h.handle.signal.aborted).toBe(false);
    expect(x.handle.signal.aborted).toBe(false);
    expect(u.handle.signal.aborted).toBe(false);
    expect(v.handle.signal.aborted).toBe(false);
  });

  it('supports xem_price_auction slot isolation, profile/subaccount conflicts, and targeted abortLane', () => {
    const fc = new FlowCoordinator();
    const lv = fc.tryStart({
      lane: 'xem_live_video',
      action: 'productMan:startLiveVideoUpload',
      profileIds: [7],
      subaccountUsers: ['livevid@shop.vn']
    });
    const pa = fc.tryStart({
      lane: 'xem_price_auction',
      action: 'productMan:startPriceAuction',
      profileIds: [8],
      subaccountUsers: ['  Auction@Shop.VN ']
    });

    expect(lv.ok && pa.ok).toBe(true);
    if (!lv.ok || !pa.ok) return;

    expect(fc.getBusyProfileIdsByModule().xem).toEqual([7, 8]);
    expect(
      fc.isSubaccountBusyInSlots(
        ['xem', 'xem_upload', 'xem_video', 'xem_live_video', 'xem_price_auction'],
        'auction@shop.vn'
      )
    ).toBe(true);

    // Same profileId or subaccount blocked in sibling seller slots
    expect(fc.tryStart({ lane: 'xem', action: 'dup', profileIds: [8] }).ok).toBe(false);
    expect(fc.tryStart({ lane: 'marketing', action: 'dupSub', profileIds: [99], subaccountUsers: ['AUCTION@SHOP.VN'] }).ok).toBe(false);

    // abortLane('xem_price_auction') only aborts xem_price_auction
    expect(fc.abortLane('xem_price_auction')).toBe(true);
    expect(pa.handle.signal.aborted).toBe(true);
    expect(lv.handle.signal.aborted).toBe(false);
  });

  it('supports per-profile abort in multi-profile orders lane without aborting siblings until last profile aborts', () => {
    const fc = new FlowCoordinator();
    const started = fc.tryStart({
      lane: 'orders',
      action: 'orders:startMultiCheck',
      profileIds: [10, 20, 30]
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const { handle } = started;
    const sig10 = handle.getProfileSignal(10);
    const sig20 = handle.getProfileSignal(20);
    const sig30 = handle.getProfileSignal(30);

    // Abort only profile 20 with 'verify'
    expect(fc.abortProfile(20, 'verify')).toBe(true);
    expect(sig20.aborted).toBe(true);
    expect(handle.getProfileAbortReason(20)).toBe('verify');
    expect(sig10.aborted).toBe(false);
    expect(sig30.aborted).toBe(false);
    expect(handle.getProfileAbortReason(10)).toBeNull();
    expect(handle.getProfileAbortReason(30)).toBeNull();
    expect(handle.signal.aborted).toBe(false);
    expect(fc.getAbortReason(handle)).toBeNull();

    // Abort lane -> aborts all remaining profile signals and handle.signal
    expect(fc.abortLane('orders')).toBe(true);
    expect(sig10.aborted).toBe(true);
    expect(sig30.aborted).toBe(true);
    expect(handle.signal.aborted).toBe(true);
  });

  it('aborts handle.signal when the last remaining profile in a multi-profile lane aborts', () => {
    const fc = new FlowCoordinator();
    const started = fc.tryStart({
      lane: 'orders',
      action: 'orders:startMultiCheck',
      profileIds: [10, 20]
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const { handle } = started;
    expect(fc.abortProfile(10, 'login')).toBe(true);
    expect(handle.getProfileSignal(10).aborted).toBe(true);
    expect(handle.getProfileAbortReason(10)).toBe('login');
    expect(handle.getProfileSignal(20).aborted).toBe(false);
    expect(handle.signal.aborted).toBe(false);

    expect(fc.abortProfile(20, 'verify')).toBe(true);
    expect(handle.getProfileSignal(20).aborted).toBe(true);
    expect(handle.getProfileAbortReason(20)).toBe('verify');
    expect(handle.signal.aborted).toBe(true);
    expect(fc.getAbortReason(handle)).toBe('verify');
  });

  it('lazily creates profile abort signals and wakes them on abortSubaccount', () => {
    const fc = new FlowCoordinator();
    const started = fc.tryStart({
      lane: 'marketing',
      action: 'marketing:run',
      profileIds: [50],
      subaccountUsers: ['MKT@shop.vn']
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const { handle } = started;
    const lazySig = handle.getProfileSignal(999);
    expect(lazySig.aborted).toBe(false);

    expect(fc.abortSubaccount('mkt@shop.vn', 'verify')).toBe(true);
    expect(handle.signal.aborted).toBe(true);
    expect(handle.getProfileSignal(50).aborted).toBe(true);
    expect(lazySig.aborted).toBe(true);
    expect(handle.getProfileAbortReason(50)).toBe('verify');
  });

  it('does not overwrite abortReason when abortProfile is called after abortAll or abortLane without a reason', () => {
    const fc = new FlowCoordinator();
    const s1 = fc.tryStart({
      lane: 'xem',
      action: 'flows:syncSelectedShops',
      profileIds: [7]
    });
    expect(s1.ok).toBe(true);
    if (!s1.ok) return;

    const sig7 = s1.handle.getProfileSignal(7);
    fc.abortAll();
    expect(s1.handle.signal.aborted).toBe(true);
    expect(sig7.aborted).toBe(true);
    expect(fc.getAbortReason(s1.handle)).toBeNull();
    expect(s1.handle.getProfileAbortReason(7)).toBeNull();

    expect(fc.abortProfile(7, 'login', 'xem')).toBe(false);
    expect(fc.getAbortReason(s1.handle)).toBeNull();
    expect(s1.handle.getProfileAbortReason(7)).toBeNull();

    fc.finish(s1.handle);

    const s2 = fc.tryStart({
      lane: 'xem',
      action: 'flows:syncSelectedShops',
      profileIds: [8]
    });
    expect(s2.ok).toBe(true);
    if (!s2.ok) return;

    const sig8 = s2.handle.getProfileSignal(8);
    expect(fc.abortLane('xem')).toBe(true);
    expect(s2.handle.signal.aborted).toBe(true);
    expect(sig8.aborted).toBe(true);
    expect(fc.getAbortReason(s2.handle)).toBeNull();
    expect(s2.handle.getProfileAbortReason(8)).toBeNull();

    expect(fc.abortProfile(8, 'login', 'xem')).toBe(false);
    expect(fc.getAbortReason(s2.handle)).toBeNull();
    expect(s2.handle.getProfileAbortReason(8)).toBeNull();
  });
});

describe('AsyncLocalStorage parallel Marketing (vendor core.js)', () => {
  it('runs 2 profiles concurrently with isolated ctx.shopTabId, cookies, tokens, and results', async () => {
    const coreUrl = pathToFileURL(
      resolve(__dirname, '../src/main/flows/vendor/marketing/core.js')
    ).href;
    const realCore = (await import(/* @vite-ignore */ coreUrl)) as MarketingVendorModules['core'] & {
      send: (obj: unknown) => void;
    };

    const p1Entered = createDeferred();
    const p2Entered = createDeferred();
    const events: string[] = [];
    const seenByProfile = new Map<string, {
      tabBefore: number | null;
      tabAfter: number | null;
      cookie: string | null;
      token: string;
    }>();

    const vendor: MarketingVendorModules = {
      core: realCore,
      exec: { pageInstallHelpers: () => undefined },
      flowChung: {},
      flowFlash: {
        doChayFlashSale: async () => undefined,
        doDumpFlashSale: async () => undefined
      },
      flowCombo: {
        doChayCombo: async () => undefined,
        doDumpCombo: async () => undefined
      },
      flowKm: {
        doChayKm: async (ts, token) => {
          const shopKey = String(ts.shopKey ?? '');
          const tabBefore = realCore.ctx.shopTabId;
          events.push(`enter:${shopKey}`);

          if (shopKey === 'shop-1') {
            p1Entered.resolve();
            await p2Entered.promise;
          } else {
            p2Entered.resolve();
            await p1Entered.promise;
          }

          const cookieRes = await (globalThis as unknown as {
            chrome: { cookies: { get: (d: { name: string }) => Promise<{ value: string } | null> } };
          }).chrome.cookies.get({ name: 'SPC_CDS' });
          const tabAfter = realCore.ctx.shopTabId;
          seenByProfile.set(shopKey, {
            tabBefore,
            tabAfter,
            cookie: cookieRes?.value ?? null,
            token
          });
          events.push(`exit:${shopKey}`);

          realCore.send({
            action: 'pageData',
            kind: 'kmKetQua',
            token,
            data: JSON.stringify({
              daTao: true,
              soSanPham: shopKey === 'shop-1' ? 11 : 22,
              canhBao: []
            })
          });
        },
        doDumpKm: async () => undefined
      }
    };

    const p1 = makeMktProfile(101, 'Profile 1', 'sub1@shop.vn');
    const p2 = makeMktProfile(102, 'Profile 2', 'sub2@shop.vn');
    const recordedResults: Array<{ profileId: number; shopKey: string; soSanPham: number }> = [];
    const settings: MktGlobalSettingsDto = {
      parallelCount: 2,
      restMinSeconds: 0,
      restMaxSeconds: 0,
      autoScheduleEnabled: false
    };

    const res = await runMarketingFlow(
      { profileIds: [101, 102], programs: ['km'], manual: true },
      {
        vendorModules: vendor,
        sidecar: {
          mktGetSettings: vi.fn(async () => settings),
          mktListProfiles: vi.fn(async () => [p1, p2]),
          mktBuildProgramPlan: vi.fn(async (input): Promise<MktProgramPlanDto> => {
            const idx = input.profileId === 101 ? 1 : 2;
            return {
              ok: true,
              error: null,
              profileId: input.profileId,
              loai: 0,
              loaiName: 'KM của Shop',
              dayKey: '2026-12-24',
              ngayDichFlash: null,
              hanChotIso: null,
              moTa: 'Test KM plan',
              totalShops: 1,
              skippedDoneCount: 0,
              skippedDoneShopKeys: [],
              flashSoShopTungThay: 0,
              shops: [
                {
                  rowKey: `rk-${idx}`,
                  shopKey: `shop-${idx}`,
                  shopId: 1000 + idx,
                  shopName: `Shop ${idx}`,
                  shopLogin: `shop${idx}`,
                  thamSo: { shopKey: `shop-${idx}` }
                }
              ]
            };
          }),
          mktRecordShopResult: vi.fn(async (input) => {
            recordedResults.push({
              profileId: input.profileId,
              shopKey: input.shopKey,
              soSanPham: input.soSanPham
            });
            return { ok: true };
          }),
          mktUpdateFlashSkuProgress: vi.fn(async () => ({ ok: true })),
          mktFinalizeProgramRun: vi.fn(async () => ({ ok: true }))
        },
        ensurePickerAndReadShops: vi.fn(async (profile) => ({
          ok: true,
          message: 'ok',
          shops: [
            {
              rowKey: `rk-${profile.profileId === 101 ? 1 : 2}`,
              shopId: profile.profileId === 101 ? 1001 : 1002,
              shopName: profile.name,
              shopLogin: `shop${profile.profileId}`
            }
          ]
        })),
        openShopTab: vi.fn(async (profileId) => ({
          ok: true,
          tabId: `tab-${profileId}`,
          sameTab: false,
          message: 'ok'
        })),
        closeShopTab: vi.fn(async () => undefined),
        getTabUrl: (tabId) => `https://banhang.shopee.vn/${tabId}`,
        execInWebContents: vi.fn(async () => null),
        ensureDbg: vi.fn(async () => undefined),
        trustedClick: vi.fn(async () => undefined),
        dbgSend: vi.fn(async () => ({})),
        getCookie: vi.fn(async (profileId) => `cookie-for-${profileId}`),
        sleep: async () => undefined
      }
    );

    expect(res.ok).toBe(true);
    expect(res.completedShops).toBe(2);
    // Both entered before either exited -> genuine overlapping concurrency
    expect(events.slice(0, 2).sort()).toEqual(['enter:shop-1', 'enter:shop-2']);

    const s1 = seenByProfile.get('shop-1')!;
    const s2 = seenByProfile.get('shop-2')!;
    expect(s1.tabBefore).not.toBeNull();
    expect(s2.tabBefore).not.toBeNull();
    expect(s1.tabBefore).not.toBe(s2.tabBefore);
    expect(s1.tabAfter).toBe(s1.tabBefore);
    expect(s2.tabAfter).toBe(s2.tabBefore);
    expect(s1.cookie).toBe('cookie-for-101');
    expect(s2.cookie).toBe('cookie-for-102');
    expect(s1.token).not.toBe(s2.token);

    expect(recordedResults).toEqual(
      expect.arrayContaining([
        { profileId: 101, shopKey: 'shop-1', soSanPham: 11 },
        { profileId: 102, shopKey: 'shop-2', soSanPham: 22 }
      ])
    );
    expect((globalThis as Record<string, unknown>).chrome).toBeUndefined();
  });
});

describe('Harvest video download routing', () => {
  it('calls harvestDownloadVideo for video tasks and NOT fetchImageInTab', async () => {
    const account: HarvestBuyerAccountDto = {
      id: 7,
      label: 'Buyer #7',
      shopeeAccountLogin: 'buyer7|pass',
      username: 'buyer7',
      displayName: 'Buyer #7',
      hasPassword: true,
      hasSpcF: false,
      openWithShopeeAccount: false,
      kiotProxyKey: '',
      region: 'random',
      proxyType: 'http',
      manualProxy: '',
      requireProxy: false,
      ownProxySummary: 'IP trực tiếp',
      effectiveProxySummary: 'IP trực tiếp',
      disabled: false,
      lastError: null,
      captchaUrl: null,
      lastUsedTick: 0,
      partitionKey: 'persist:harvest-buyer-7',
      createdAt: '2026-12-24T00:00:00Z',
      updatedAt: '2026-12-24T00:00:00Z'
    };
    const settings: HarvestSettingsDto = {
      workbookPath: 'C:\\data\\products.xlsx',
      maxAgeDays: 7,
      rowsPerAccount: 10,
      restMinSeconds: 0,
      restMaxSeconds: 0,
      uncheckedSheetKeys: [],
      sheetRanges: {},
      autoSaveMedia: true,
      pushSourceImagesToHub: false,
      localImagesDir: 'C:\\data\\images',
      localVideosDir: 'C:\\data\\videos'
    };
    const row: HarvestTodoRowDto = {
      sheetKey: 'Sheet1',
      sheet: 'Sheet1',
      rowNumber: 1,
      excelRowNumber: 2,
      link: 'https://shopee.vn/sp-i.1001.555',
      itemKey: '1001_555',
      expectedItemId: 555,
      expectedShopId: 1001
    };
    const plan: HarvestPlanRunResultDto = {
      runId: 'run-vid',
      workbookPath: settings.workbookPath,
      maxAgeDays: 7,
      hubWarning: null,
      totalTodo: 1,
      todoRows: [row],
      sheets: [
        {
          sheetKey: 'Sheet1',
          sheet: 'Sheet1',
          fromRow: 1,
          toRow: 1,
          totalDataRows: 1,
          doneRows: 0,
          todoRows: 1,
          skippedRows: 0,
          linkColumnName: 'Link',
          warning: null,
          checked: true
        }
      ]
    };
    const videoCalls: HarvestDownloadVideoInput[] = [];
    const fetchImageInTab = vi.fn(async () => ({
      ok: true as const,
      base64: 'AAAA',
      contentType: 'image/jpeg',
      size: 3
    }));
    const captures: CdpPdpCaptureEvent[] = [];
    const sidecar: HarvestSidecarApi = {
      harvestGetSettings: vi.fn(async () => settings),
      harvestPlanRun: vi.fn(async () => plan),
      harvestSaveItem: vi.fn(async (): Promise<HarvestSaveItemResultDto> => ({
        ok: true,
        rejected: false,
        reason: null,
        itemId: 555,
        shopId: 1001,
        name: 'Video Product',
        queuedOutbox: false,
        mediaTasks: [
          {
            itemId: 555,
            imageId: 'vid-abc-123',
            baseName: '555_video',
            kind: 'video',
            url: 'https://down-aka-vn.vod.susercontent.com/api/v4/11110105/mms/vid-abc-123.mp4',
            needLocalSave: true,
            needHubUpload: false,
            durationSec: 18
          }
        ]
      })),
      harvestRecordFailure: vi.fn(async () => ({ recorded: true, keys: [] })),
      harvestSaveFetchedMedia: vi.fn(async () => ({
        ok: true,
        savedLocal: false,
        skippedLocal: false,
        localPath: null,
        uploadedHub: false,
        hubExisted: false,
        error: null
      })),
      harvestDownloadVideo: vi.fn(async (input) => {
        videoCalls.push(input);
        return {
          ok: true,
          savedLocal: true,
          skippedLocal: false,
          localPath: 'C:\\data\\videos\\555.mp4',
          bytes: 2048,
          error: null
        };
      }),
      harvestFlushOutbox: vi.fn(async () => ({
        drained: true,
        pending: 0,
        failed: 0,
        lastError: null
      })),
      harvestGetAccountsBundle: vi.fn(async () => ({
        accounts: [account],
        proxyPool: {
          entries: [],
          rawText: '',
          region: 'random' as const,
          proxyType: 'http' as const,
          overrideAccountProxy: true,
          kiotCount: 0,
          staticCount: 0,
          warnings: []
        },
        legacyAvailable: false,
        legacySourceSummary: null
      })),
      harvestMarkAccountState: vi.fn(async () => account),
      harvestResolveAccountProxy: vi.fn(async () => ({
        ok: true,
        source: 'direct' as const,
        proxyUrl: null,
        maskedProxy: 'IP trực tiếp',
        realIp: null,
        ttlSeconds: null,
        isKeyFatal: false,
        error: null
      }))
    };

    const res = await runHarvestScrapeFlow(
      { accountIds: [7] },
      {
        sidecar,
        openTabForProfile: async () => ({ tabId: 'tab-h7' }),
        navigateTab: async (_tabId, url) => {
          captures.push({
            url: `${url}?/api/v4/pdp/get_pc`,
            status: 200,
            body: JSON.stringify({
              error: 0,
              data: { item: { item_id: 555, shop_id: 1001, title: 'Video Product' } }
            }),
            receivedAtMs: Date.now()
          });
        },
        reloadTab: async () => undefined,
        getTabUrl: async () => row.link,
        attachCapture: async (): Promise<CdpPdpCaptureHandle> => ({
          getCaptures: () => captures,
          clear: () => { captures.length = 0; },
          dispose: () => undefined
        }),
        fetchImageInTab,
        markTabAttention: () => undefined,
        ensureBuyerLoggedIn: async () => ({ outcome: 'logged_in', alreadyLoggedIn: true }),
        sleep: async () => undefined,
        pdpWaitMs: 500,
        pdpPollMs: 10
      }
    );

    expect(res.ok).toBe(true);
    expect(fetchImageInTab).not.toHaveBeenCalled();
    expect(videoCalls).toEqual([
      {
        itemId: 555,
        videoUrl: 'https://down-aka-vn.vod.susercontent.com/api/v4/11110105/mms/vid-abc-123.mp4',
        shopeeVideoId: 'vid-abc-123',
        durationSec: 18
      }
    ]);
  });
});

describe('resolveSidecarLaunchTarget packaged resourcesPath', () => {
  it('prefers packaged sidecar exe and dll under resourcesPath before dev builds', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'nst-sidecar-res-'));
    const prevEnv = process.env.SHOPEE_SIDECAR_PATH;
    delete process.env.SHOPEE_SIDECAR_PATH;
    try {
      const sidecarDir = join(tempDir, 'sidecar');
      mkdirSync(sidecarDir, { recursive: true });
      const exePath = join(sidecarDir, 'Shopee.Sidecar.exe');
      const dllPath = join(sidecarDir, 'Shopee.Sidecar.dll');

      writeFileSync(dllPath, 'dll');
      const dllTarget = resolveSidecarLaunchTarget({ resourcesPath: tempDir });
      expect(dllTarget.command).toBe('dotnet');
      expect(dllTarget.resolvedPath).toBe(resolve(dllPath));

      writeFileSync(exePath, 'exe');
      const exeTarget = resolveSidecarLaunchTarget({ resourcesPath: tempDir });
      expect(exeTarget.command).toBe(resolve(exePath));
      expect(exeTarget.args).toEqual([]);
      expect(exeTarget.resolvedPath).toBe(resolve(exePath));
    } finally {
      if (prevEnv === undefined) {
        delete process.env.SHOPEE_SIDECAR_PATH;
      } else {
        process.env.SHOPEE_SIDECAR_PATH = prevEnv;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
