import { describe, expect, it } from 'vitest';
import type {
  BrowserProfileDto,
  DraftActionResultDto,
  FlowProgressState,
  PmAttachVideoRunInput,
  PmAttachVideoRunStatusDto,
  PmAutoUploadRunInput,
  PmAutoUploadRunStatusDto,
  PmLiveVideoUploadRunInput,
  PmLiveVideoUploadRunStatusDto
} from '@new-shopee-tools/shared-contracts';
import {
  normalizeRowKeysJobs,
  runSequentialAttachVideoProfiles,
  runSequentialAutoUploadProfiles,
  runSequentialDraftActionProfiles,
  runSequentialLiveVideoProfiles,
  runSequentialSyncProfiles
} from '../src/main/flows/product-man-multi-profile-runner';

function makeProfile(id: number, name: string): BrowserProfileDto {
  return {
    id,
    name,
    lane: 'xem',
    loginType: 'subaccount',
    subaccountUser: `user${id}`,
    proxyUrl: null,
    partitionKey: `persist:p-${id}`,
    shopCount: 0,
    notes: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z'
  };
}

function makeIdleLiveVideo(): PmLiveVideoUploadRunStatusDto {
  return {
    ok: true,
    message: 'Sẵn sàng',
    running: false,
    runId: null,
    profileId: null,
    currentShopIndex: 0,
    totalShops: 0,
    currentBatchIndex: 0,
    totalBatches: 0,
    currentVideoIndex: 0,
    totalVideosInBatch: 0,
    currentFileName: '',
    phaseText: 'Sẵn sàng',
    needsHuman: false,
    completedShops: 0,
    restrictedShops: 0,
    failedShops: 0,
    totalPublished: 0,
    totalFailed: 0,
    shops: [],
    errorLines: [],
    summaryText: ''
  };
}

function makeIdleAutoUpload(): PmAutoUploadRunStatusDto {
  return {
    ok: true,
    message: 'Sẵn sàng',
    running: false,
    runId: null,
    profileId: null,
    categoryName: 'Thời Trang',
    currentShopIndex: 0,
    totalShops: 0,
    phaseText: 'Sẵn sàng',
    needsHuman: false,
    completedShops: 0,
    skippedShops: 0,
    failedShops: 0,
    shops: [],
    summaryText: ''
  };
}

function makeIdleAttachVideo(): PmAttachVideoRunStatusDto {
  return {
    ok: true,
    message: 'Sẵn sàng',
    running: false,
    runId: null,
    profileId: null,
    currentShopIndex: 0,
    totalShops: 0,
    currentProductIndex: 0,
    totalProductsInBatch: 0,
    currentProductSku: '',
    phaseText: 'Sẵn sàng',
    needsHuman: false,
    completedShops: 0,
    rejectedShops: 0,
    failedShops: 0,
    totalAttached: 0,
    totalFailed: 0,
    totalSkipped: 0,
    shops: [],
    errorLines: [],
    skippedLines: [],
    summaryText: ''
  };
}

describe('product-man-multi-profile-runner', () => {
  it('runs Live Video sequentially across 3 accounts and aggregates restricted + done counters', async () => {
    const profiles = new Map<number, BrowserProfileDto>([
      [1, makeProfile(1, 'Acc Alpha')],
      [2, makeProfile(2, 'Acc Beta')],
      [3, makeProfile(3, 'Acc Gamma')]
    ]);
    const executionOrder: number[] = [];
    const emitted: PmLiveVideoUploadRunStatusDto[] = [];
    const changedProfiles: number[] = [];

    const input: PmLiveVideoUploadRunInput = {
      profileId: 1,
      targets: [],
      videoDirectory: 'D:\\videos',
      excelFilePath: 'D:\\data.xlsx',
      useFirstProductNameAsTitle: false,
      profileJobs: [
        {
          profileId: 1,
          profileName: 'Acc Alpha',
          targets: [
            { discoveredShopId: 101, rowKey: 'a1', label: 'Shop A1', sheet: 'S1' },
            { discoveredShopId: 102, rowKey: 'a2', label: 'Shop A2', sheet: 'S2' }
          ]
        },
        {
          profileId: 2,
          profileName: 'Acc Beta',
          targets: [{ discoveredShopId: 201, rowKey: 'b1', label: 'Shop B1', sheet: 'S3' }]
        },
        {
          profileId: 3,
          profileName: 'Acc Gamma',
          targets: [{ discoveredShopId: 301, rowKey: 'c1', label: 'Shop C1', sheet: 'S4' }]
        }
      ]
    };

    const res = await runSequentialLiveVideoProfiles({
      input,
      getProfile: async (id) => profiles.get(id)!,
      ensurePicker: async (p) => ({ ok: true, tabId: `picker-${p.id}` }),
      getProfileSignal: () => new AbortController().signal,
      getProfileAbortReason: () => null,
      signal: new AbortController().signal,
      onLog: () => undefined,
      onShopsChanged: (pid) => changedProfiles.push(pid),
      createIdleStatus: makeIdleLiveVideo,
      onStatusChange: (s) => emitted.push(s),
      runSingleProfile: async ({ profile, input: subInput, onStatusChange }) => {
        executionOrder.push(profile.id);
        const isBeta = profile.id === 2;
        const rows = subInput.targets.map((t, idx) => ({
          discoveredShopId: t.discoveredShopId,
          rowKey: t.rowKey,
          shopId: null,
          label: t.label,
          sheet: t.sheet ?? null,
          status: (isBeta && idx === 0 ? 'restricted' : 'done') as 'restricted' | 'done',
          stepLabel: isBeta ? 'Không upload được' : 'Xong',
          totalVideos: isBeta ? 0 : 2,
          publishedVideos: isBeta ? 0 : 2,
          failedVideos: 0,
          batchesRun: isBeta ? 0 : 1,
          items: [],
          summary: isBeta ? 'Bị hạn chế' : 'OK',
          errorLines: isBeta ? ['Bị hạn chế'] : []
        }));
        const sub: PmLiveVideoUploadRunStatusDto = {
          ...makeIdleLiveVideo(),
          ok: !isBeta,
          running: false,
          profileId: profile.id,
          currentShopIndex: rows.length,
          totalShops: rows.length,
          completedShops: isBeta ? 0 : rows.length,
          restrictedShops: isBeta ? 1 : 0,
          failedShops: 0,
          totalPublished: isBeta ? 0 : rows.length * 2,
          totalFailed: 0,
          shops: rows,
          errorLines: isBeta ? ['Shop B1 hạn chế'] : [],
          summaryText: isBeta ? '⊘ Shop B1' : '✓ OK',
          message: isBeta ? 'Shop B1 hạn chế' : 'OK',
          phaseText: 'Hoàn tất'
        };
        onStatusChange({ ...sub, running: true, currentShopIndex: 1 });
        return sub;
      }
    });

    expect(executionOrder).toEqual([1, 2, 3]);
    expect(changedProfiles).toEqual([1, 2, 3]);
    expect(res.totalAccounts).toBe(3);
    expect(res.totalShops).toBe(4);
    expect(res.completedShops).toBe(3);
    expect(res.restrictedShops).toBe(1);
    expect(res.failedShops).toBe(0);
    expect(res.totalPublished).toBe(6);
    expect(res.ok).toBe(false);
    expect(res.shops.map((s) => `${s.profileId}:${s.profileName}:${s.status}`)).toEqual([
      '1:Acc Alpha:done',
      '1:Acc Alpha:done',
      '2:Acc Beta:restricted',
      '3:Acc Gamma:done'
    ]);
    expect(res.summaryText).toContain('=== [Acc 1/3] Acc Alpha ===');
    expect(res.summaryText).toContain('=== [Acc 2/3] Acc Beta ===');
    expect(res.summaryText).toContain('=== [Acc 3/3] Acc Gamma ===');
    // Progress emitted during Acc 3 has global offset 3 + 1 = 4
    expect(emitted.some((e) => e.currentAccountIndex === 3 && e.currentShopIndex === 4)).toBe(true);
  });

  it('continues to Acc 2 when Acc 1 hits needsHuman and marks pending shops of Acc 1 as Cần thao tác', async () => {
    const profiles = new Map<number, BrowserProfileDto>([
      [1, makeProfile(1, 'Acc 1')],
      [2, makeProfile(2, 'Acc 2')]
    ]);
    const opened: number[] = [];
    const logs: string[] = [];

    const res = await runSequentialLiveVideoProfiles({
      input: {
        profileId: 1,
        targets: [],
        videoDirectory: 'D:\\videos',
        useFirstProductNameAsTitle: false,
        profileJobs: [
          {
            profileId: 1,
            profileName: 'Acc 1',
            targets: [
              { discoveredShopId: 11, rowKey: 's1', label: 'S1' },
              { discoveredShopId: 12, rowKey: 's2', label: 'S2' }
            ]
          },
          {
            profileId: 2,
            profileName: 'Acc 2',
            targets: [{ discoveredShopId: 21, rowKey: 's3', label: 'S3' }]
          }
        ]
      },
      getProfile: async (id) => profiles.get(id)!,
      ensurePicker: async (p) => {
        opened.push(p.id);
        return { ok: true, tabId: `tab-${p.id}` };
      },
      getProfileSignal: () => new AbortController().signal,
      getProfileAbortReason: (pid) => (pid === 1 ? 'verify' : null),
      signal: new AbortController().signal,
      onLog: (_lvl, _src, msg) => logs.push(msg),
      createIdleStatus: makeIdleLiveVideo,
      onStatusChange: () => undefined,
      runSingleProfile: async ({ profile, input: subInput }) => {
        if (profile.id === 1) {
          return {
            ...makeIdleLiveVideo(),
            ok: false,
            needsHuman: true,
            profileId: 1,
            message: 'Captcha',
            shops: [
              {
                discoveredShopId: 11,
                rowKey: 's1',
                shopId: null,
                label: 'S1',
                status: 'failed',
                stepLabel: 'Cần xác minh',
                totalVideos: 1,
                publishedVideos: 0,
                failedVideos: 1,
                batchesRun: 1,
                items: [],
                summary: 'Captcha',
                errorLines: ['Captcha']
              },
              {
                discoveredShopId: 12,
                rowKey: 's2',
                shopId: null,
                label: 'S2',
                status: 'pending',
                stepLabel: 'Chờ',
                totalVideos: 0,
                publishedVideos: 0,
                failedVideos: 0,
                batchesRun: 0,
                items: [],
                summary: '',
                errorLines: []
              }
            ]
          };
        }
        return {
          ...makeIdleLiveVideo(),
          ok: true,
          profileId: 2,
          completedShops: 1,
          totalPublished: 3,
          shops: subInput.targets.map((t) => ({
            discoveredShopId: t.discoveredShopId,
            rowKey: t.rowKey,
            shopId: null,
            label: t.label,
            status: 'done' as const,
            stepLabel: 'Xong',
            totalVideos: 3,
            publishedVideos: 3,
            failedVideos: 0,
            batchesRun: 1,
            items: [],
            summary: 'OK',
            errorLines: []
          }))
        };
      }
    });

    expect(opened).toEqual([1, 2]);
    expect(res.needsHuman).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.completedShops).toBe(1);
    expect(res.failedShops).toBe(2);
    expect(res.totalPublished).toBe(3);
    expect(res.shops[1].status).toBe('failed');
    expect(res.shops[1].stepLabel).toBe('Cần thao tác');
    expect(res.shops[2].status).toBe('done');
    expect(logs.some((l) => l.includes('Acc 1'))).toBe(true);
  });

  it('stops immediately on global AbortSignal and does not open subsequent accounts', async () => {
    const controller = new AbortController();
    const opened: number[] = [];

    const res = await runSequentialLiveVideoProfiles({
      input: {
        profileId: 1,
        targets: [],
        videoDirectory: 'D:\\videos',
        useFirstProductNameAsTitle: false,
        profileJobs: [
          {
            profileId: 1,
            profileName: 'Acc 1',
            targets: [{ discoveredShopId: 11, rowKey: 's1', label: 'S1' }]
          },
          {
            profileId: 2,
            profileName: 'Acc 2',
            targets: [{ discoveredShopId: 21, rowKey: 's2', label: 'S2' }]
          }
        ]
      },
      getProfile: async (id) => makeProfile(id, `Acc ${id}`),
      ensurePicker: async (p) => {
        opened.push(p.id);
        return { ok: true, tabId: `tab-${p.id}` };
      },
      getProfileSignal: () => controller.signal,
      getProfileAbortReason: () => null,
      signal: controller.signal,
      onLog: () => undefined,
      createIdleStatus: makeIdleLiveVideo,
      onStatusChange: () => undefined,
      runSingleProfile: async () => {
        controller.abort();
        return {
          ...makeIdleLiveVideo(),
          ok: false,
          message: 'Đã dừng',
          shops: [
            {
              discoveredShopId: 11,
              rowKey: 's1',
              shopId: null,
              label: 'S1',
              status: 'failed',
              stepLabel: 'Đã dừng',
              totalVideos: 1,
              publishedVideos: 0,
              failedVideos: 0,
              batchesRun: 0,
              items: [],
              summary: 'Đã dừng',
              errorLines: []
            }
          ]
        };
      }
    });

    expect(opened).toEqual([1]);
    expect(res.ok).toBe(false);
    expect(res.message).toContain('Đã dừng Upload Video');
    expect(res.shops[1].status).toBe('pending');
  });

  it('isolates ensurePicker failure in Auto Upload and completes remaining accounts', async () => {
    const input: PmAutoUploadRunInput = {
      profileId: 1,
      workbookPath: 'D:\\wb.xlsx',
      sheetMode: 'match',
      sharedSheet: '',
      fromRow: 0,
      toRow: 0,
      stockPerVariation: 100,
      dropOutOfStock: false,
      allowDuplicateLinks: false,
      categoryName: 'Thời Trang',
      publishDraftsAfterUpload: false,
      syncAfterPublish: false,
      pushToHubAfterSync: false,
      restMinSeconds: 0,
      restMaxSeconds: 0,
      targets: [],
      profileJobs: [
        {
          profileId: 1,
          profileName: 'Acc Fail',
          targets: [{ discoveredShopId: 11, rowKey: 'a1', label: 'A1', sheet: 'S1' }]
        },
        {
          profileId: 2,
          profileName: 'Acc Ok',
          targets: [
            { discoveredShopId: 21, rowKey: 'b1', label: 'B1', sheet: 'S2' },
            { discoveredShopId: 22, rowKey: 'b2', label: 'B2', sheet: 'S3' }
          ]
        }
      ]
    };

    const res = await runSequentialAutoUploadProfiles({
      input,
      getProfile: async (id) => makeProfile(id, id === 1 ? 'Acc Fail' : 'Acc Ok'),
      ensurePicker: async (p) =>
        p.id === 1
          ? { ok: false, message: 'Không mở được picker' }
          : { ok: true, tabId: 'tab-2' },
      getProfileSignal: () => new AbortController().signal,
      getProfileAbortReason: () => null,
      signal: new AbortController().signal,
      onLog: () => undefined,
      createIdleStatus: makeIdleAutoUpload,
      onStatusChange: () => undefined,
      runSingleProfile: async ({ input: subInput }) => ({
        ...makeIdleAutoUpload(),
        ok: true,
        completedShops: 1,
        skippedShops: 1,
        shops: subInput.targets.map((t, idx) => ({
          discoveredShopId: t.discoveredShopId,
          rowKey: t.rowKey,
          label: t.label,
          sheet: t.sheet,
          status: idx === 0 ? 'done' : 'skipped',
          stepLabel: idx === 0 ? 'Xong' : 'Bỏ qua',
          exportedFiles: idx === 0 ? 1 : 0,
          uploadedFiles: idx === 0 ? 1 : 0,
          summary: ''
        }))
      })
    });

    expect(res.ok).toBe(false);
    expect(res.failedShops).toBe(1);
    expect(res.completedShops).toBe(1);
    expect(res.skippedShops).toBe(1);
    expect(res.shops[0].stepLabel).toBe('Lỗi mở acc');
    expect(res.shops[1].status).toBe('done');
    expect(res.shops[2].status).toBe('skipped');
  });

  it('aggregates Attach Video counters including rejected shops across accounts', async () => {
    const input: PmAttachVideoRunInput = {
      profileId: 1,
      targets: [],
      autoChainBatches: true,
      syncAfterShop: false,
      pushToHubAfterSync: false,
      profileJobs: [
        {
          profileId: 1,
          profileName: 'Acc 1',
          targets: [{ discoveredShopId: 11, rowKey: 'a1', label: 'A1' }]
        },
        {
          profileId: 2,
          profileName: 'Acc 2',
          targets: [{ discoveredShopId: 21, rowKey: 'b1', label: 'B1' }]
        }
      ]
    };

    const res = await runSequentialAttachVideoProfiles({
      input,
      getProfile: async (id) => makeProfile(id, `Acc ${id}`),
      ensurePicker: async (p) => ({ ok: true, tabId: `tab-${p.id}` }),
      getProfileSignal: () => new AbortController().signal,
      getProfileAbortReason: () => null,
      signal: new AbortController().signal,
      onLog: () => undefined,
      createIdleStatus: makeIdleAttachVideo,
      onStatusChange: () => undefined,
      runSingleProfile: async ({ profile, input: subInput }) => {
        const rej = profile.id === 1;
        return {
          ...makeIdleAttachVideo(),
          ok: !rej,
          rejectedShops: rej ? 1 : 0,
          completedShops: rej ? 0 : 1,
          totalAttached: rej ? 2 : 5,
          totalFailed: rej ? 1 : 0,
          totalSkipped: 1,
          errorLines: rej ? ['429 limit'] : [],
          skippedLines: [`skip-${profile.id}`],
          shops: subInput.targets.map((t) => ({
            discoveredShopId: t.discoveredShopId,
            rowKey: t.rowKey,
            shopId: null,
            label: t.label,
            status: rej ? 'rejected' : 'done',
            stepLabel: rej ? '429/403' : 'Xong',
            planned: 6,
            attached: rej ? 2 : 5,
            failed: rej ? 1 : 0,
            skipped: 1,
            remaining: 0,
            batchesRun: 1,
            summary: '',
            errorLines: [],
            skippedLines: []
          }))
        };
      }
    });

    expect(res.ok).toBe(false);
    expect(res.rejectedShops).toBe(1);
    expect(res.completedShops).toBe(1);
    expect(res.totalAttached).toBe(7);
    expect(res.totalFailed).toBe(1);
    expect(res.totalSkipped).toBe(2);
    expect(res.errorLines).toEqual(['[Acc 1] 429 limit']);
    expect(res.skippedLines).toEqual(['[Acc 1] skip-1', '[Acc 2] skip-2']);
  });

  it('runs Sync and Draft actions sequentially with global offsets and tagged summaries', async () => {
    const syncProgress: FlowProgressState[] = [];
    const jobs = normalizeRowKeysJobs(1, ['a1', 'a2'], [
      { profileId: 1, profileName: 'Acc 1', rowKeys: ['a1', 'a2', 'a1'] },
      { profileId: 2, profileName: 'Acc 2', rowKeys: ['b1'] }
    ]);
    expect(jobs).toEqual([
      { profileId: 1, profileName: 'Acc 1', rowKeys: ['a1', 'a2'] },
      { profileId: 2, profileName: 'Acc 2', rowKeys: ['b1'] }
    ]);

    const syncRes = await runSequentialSyncProfiles({
      jobs,
      getProfile: async (id) => makeProfile(id, `Acc ${id}`),
      ensurePicker: async (p) =>
        p.id === 1
          ? { ok: true, tabId: 'tab-1' }
          : { ok: false, needsHuman: true, message: 'Cần đăng nhập lại' },
      getProfileSignal: () => new AbortController().signal,
      getProfileAbortReason: (pid) => (pid === 2 ? 'login' : null),
      signal: new AbortController().signal,
      onLog: () => undefined,
      onProgress: (p) => syncProgress.push(p),
      runSingleProfile: async ({ rowKeys, onProgress }) => {
        onProgress({
          running: true,
          action: 'syncSelectedShops',
          currentIndex: 1,
          total: rowKeys.length,
          message: 'Đang đọc a1'
        });
        return { ok: true, syncedCount: 2, failedCount: 0, message: 'Xong 2 shop' };
      }
    });

    expect(syncRes.ok).toBe(false);
    expect(syncRes.needsHuman).toBe(true);
    expect(syncRes.syncedCount).toBe(2);
    expect(syncRes.failedCount).toBe(1);
    expect(syncProgress.some((p) => p.currentIndex === 1 && p.total === 3 && p.message.includes('[Acc 1/2: Acc 1]'))).toBe(true);

    const draftRes = await runSequentialDraftActionProfiles({
      action: 'publish',
      jobs,
      getProfile: async (id) => makeProfile(id, `Acc ${id}`),
      ensurePicker: async (p) => ({ ok: true, tabId: `tab-${p.id}` }),
      getProfileSignal: () => new AbortController().signal,
      getProfileAbortReason: () => null,
      signal: new AbortController().signal,
      onLog: () => undefined,
      onProgress: () => undefined,
      runSingleProfile: async ({ profile, rowKeys }): Promise<DraftActionResultDto> => ({
        ok: true,
        action: 'publish',
        rounds: 1,
        clicks: rowKeys.length,
        removed: rowKeys.length * 5,
        completedShops: rowKeys.length,
        failedShops: 0,
        perShopSummaries: rowKeys.map((rk) => ({
          rowKey: rk,
          ok: true,
          summaryText: `OK ${rk}`
        })),
        summaryText: `Acc ${profile.id} OK`,
        message: `Acc ${profile.id} OK`
      })
    });

    expect(draftRes.ok).toBe(true);
    expect(draftRes.rounds).toBe(2);
    expect(draftRes.clicks).toBe(3);
    expect(draftRes.removed).toBe(15);
    expect(draftRes.completedShops).toBe(3);
    expect(
      (draftRes.perShopSummaries ?? []).map((s) => `${s.profileId}:${s.profileName}:${s.rowKey}`)
    ).toEqual(['1:Acc 1:a1', '1:Acc 1:a2', '2:Acc 2:b1']);
  });

  it('preserves single-profile stop-on-ensurePicker-failure behavior', async () => {
    const res = await runSequentialLiveVideoProfiles({
      input: {
        profileId: 5,
        targets: [{ discoveredShopId: 501, rowKey: 'only', label: 'Only Shop' }],
        videoDirectory: 'D:\\videos',
        useFirstProductNameAsTitle: false
      },
      getProfile: async (id) => makeProfile(id, 'Single Acc'),
      ensurePicker: async () => ({ ok: false, needsHuman: true, message: 'Cần OTP' }),
      getProfileSignal: () => new AbortController().signal,
      getProfileAbortReason: () => null,
      signal: new AbortController().signal,
      onLog: () => undefined,
      createIdleStatus: makeIdleLiveVideo,
      onStatusChange: () => undefined,
      runSingleProfile: async () => {
        throw new Error('should not run');
      }
    });

    expect(res.ok).toBe(false);
    expect(res.needsHuman).toBe(true);
    expect(res.totalAccounts).toBe(1);
    expect(res.currentProfileName).toBe('Single Acc');
    expect(res.message).toBe('Cần OTP');
    expect(res.shops[0].profileId).toBe(5);
  });
});
