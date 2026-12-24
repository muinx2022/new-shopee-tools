import { describe, expect, it, vi } from 'vitest';
import type { PmAttachVideoShopTargetInput } from '@new-shopee-tools/shared-contracts';
import {
  attachVideoSingleProduct,
  createIdleAttachVideoStatus,
  executeAttachVideoMultiShop,
  loadVendorVideoCore,
  runAttachVideoForShop,
  type AttachVideoPageIo,
  type AttachVideoSidecar,
  type SellerSyncVideoCore,
  type VideoJobItem,
  type VideoSaveEvent
} from '../src/main/flows/product-man-video-flow';

const SHOP_ID = 555001;
const PROFILE_ID = 7;

const FAST_TIMINGS = {
  inputWaitMs: 2_000,
  modalWaitMs: 2_000,
  confirmWaitMs: 2_000,
  processWaitMs: 3_000,
  saveButtonWaitMs: 2_000,
  resultWaitMs: 3_000,
  pollMs: 100,
  problemGraceMs: 300,
  stableChecks: 3,
  stableGapMs: 100,
  verifyTries: 3,
  verifyGapMs: 100,
  bidModalRetryGapMs: 500
};

function makeClock(start = 1_000) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number) => {
      t += ms;
    }
  };
}

function makeTarget(overrides: Partial<PmAttachVideoShopTargetInput> = {}): PmAttachVideoShopTargetInput {
  return {
    discoveredShopId: 101,
    rowKey: '555001',
    shopId: SHOP_ID,
    label: 'Shop Alpha',
    ...overrides
  };
}

function makeShopInfoJson(shopId = SHOP_ID, name = 'Shop Alpha') {
  return { code: 0, data: { shop_id: shopId, name } };
}

function makeProductListJson(items: Array<{ id: number; sku: string; name?: string }>) {
  return {
    code: 0,
    data: {
      page_info: { total: items.length, page_number: 1, page_size: 48 },
      products: items.map((it) => ({
        id: it.id,
        name: it.name ?? `SP ${it.id}`,
        parent_sku: it.sku,
        status: 1
      }))
    }
  };
}

function makeNeedOptimizedJson(missingIds: number[]) {
  return {
    code: 0,
    data: {
      page_info: { total: missingIds.length, cursor: '' },
      products: missingIds.map((id) => ({
        id,
        content_quality: {
          task_list: [{ id: 25, name: 'video_include', finished: false }]
        }
      }))
    }
  };
}

function makeProductInfoJson(sku: string, videoCount: number) {
  return {
    code: 0,
    data: {
      product_info: {
        parent_sku: sku,
        video_list: Array.from({ length: videoCount }, (_, i) => ({ id: i + 1 }))
      }
    }
  };
}

function createFakePageIo(overrides: Partial<AttachVideoPageIo> & {
  initialUrl?: string;
  getFetchJson?: (url: string) => Promise<unknown>;
  eventsQueue?: VideoSaveEvent[];
} = {}) {
  let currentUrl = overrides.initialUrl ?? 'https://banhang.shopee.vn/portal/shop';
  let seq = 0;
  const events: VideoSaveEvent[] = [];
  const calls: string[] = [];
  const removedFiles: string[] = [];
  let watcherInstalled = false;

  const io: AttachVideoPageIo = {
    navigateTo: vi.fn(async (url: string) => {
      calls.push(`navigate:${url}`);
      currentUrl = url;
    }),
    getUrl: () => currentUrl,
    readCds: vi.fn(async () => 'cds-token-1'),
    fetchJson:
      overrides.fetchJson ??
      overrides.getFetchJson ??
      vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/search_product_list')) {
          return makeProductListJson([{ id: 1001, sku: 'SKU-1001' }]);
        }
        if (url.includes('/search_need_optimized_product_list')) {
          return makeNeedOptimizedJson([1001]);
        }
        if (url.includes('/get_product_info')) {
          return makeProductInfoJson('SKU-1001', 0);
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    hasFileInput: vi.fn(async () => true),
    hasVideoInDom: vi.fn(async () => false),
    setFileViaCdp: vi.fn(async (filePath: string) => {
      calls.push(`setFile:${filePath}`);
      return true;
    }),
    installSaveWatcher: vi.fn(async () => {
      watcherInstalled = true;
      calls.push('installWatcher');
    }),
    uninstallSaveWatcher: vi.fn(async () => {
      watcherInstalled = false;
      calls.push('uninstallWatcher');
    }),
    markSaveWatcher: vi.fn(async () => seq),
    getSaveEventsSince: vi.fn(async (mark: number) => events.filter((e) => e.seq > mark)),
    findEditModal: vi.fn(async () => true),
    clickEditModalConfirm: vi.fn(async () => {
      calls.push('clickConfirm');
      return true;
    }),
    readProcessingState: vi.fn(async () => ({
      hasDuration: true,
      busy: null,
      uploadError: null
    })),
    hasUpdateButton: vi.fn(async () => true),
    clickUpdateButton: vi.fn(async () => {
      calls.push('clickUpdate');
      if (overrides.eventsQueue) {
        for (const ev of overrides.eventsQueue) {
          events.push({ ...ev, seq: ++seq });
        }
      } else {
        events.push({
          seq: ++seq,
          path: '/api/v3/product/update_product_info',
          status: 200,
          code: 0,
          productId: 1001
        });
      }
      return true;
    }),
    clickSaveOnlyModalButton: vi.fn(async () => null),
    readErrorText: vi.fn(async () => null),
    removeStagedFile: vi.fn(async (filePath: string) => {
      removedFiles.push(filePath);
      calls.push(`removeFile:${filePath}`);
    }),
    ...overrides
  };

  return {
    io,
    calls,
    removedFiles,
    pushEvent: (ev: Omit<VideoSaveEvent, 'seq'>) => {
      events.push({ ...ev, seq: ++seq });
    },
    setUrl: (u: string) => {
      currentUrl = u;
    },
    isWatcherInstalled: () => watcherInstalled
  };
}

function createFakeSidecar(overrides: Partial<AttachVideoSidecar> = {}): AttachVideoSidecar {
  return {
    videoPlan: vi.fn(async ({ items }: { shopId: number; items: Array<{ productId: number; sku: string | null }> }) => ({
      ok: true,
      items: items.map((it) => ({
        productId: it.productId,
        sku: it.sku ?? '',
        status: 'ready' as const,
        reason: null,
        itemIdGoc: 9000 + it.productId,
        bytes: 12_345,
        durationSec: 12
      }))
    })),
    videoPrepareFile: vi.fn(async ({ itemId }) => ({
      ok: true,
      filePath: `C:\\temp\\staged-${itemId}.mp4`,
      bytes: 12_345
    })),
    videoKnownGet: vi.fn(async () => []),
    videoKnownAdd: vi.fn(async () => ({ saved: true })),
    videoRoundMark: vi.fn(async () => ({ saved: true })),
    ...overrides
  };
}

describe('product-man-video-flow', () => {
  it('createIdleAttachVideoStatus trả trạng thái rỗng hợp lệ', () => {
    const idle = createIdleAttachVideoStatus();
    expect(idle.running).toBe(false);
    expect(idle.shops).toEqual([]);
    expect(idle.errorLines).toEqual([]);
    expect(idle.skippedLines).toEqual([]);
    expect(idle.totalAttached).toBe(0);
  });

  it('1. Happy path 1 shop: lập kế hoạch -> gắn -> xác minh -> knownAdd -> roundMark(done) -> sync -> dọn file & watcher', async () => {
    const clock = makeClock();
    let getProductInfoCalls = 0;

    const fake = createFakePageIo({
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/search_product_list')) {
          return makeProductListJson([{ id: 1001, sku: 'SKU-1001' }]);
        }
        if (url.includes('/search_need_optimized_product_list')) {
          return makeNeedOptimizedJson([1001]);
        }
        if (url.includes('/get_product_info')) {
          getProductInfoCalls += 1;
          // Lần đầu trước khi gắn: videoCount = 0; sau khi bấm Cập nhật: videoCount = 1
          return makeProductInfoJson('SKU-1001', getProductInfoCalls >= 2 ? 1 : 0);
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    });
    const sidecar = createFakeSidecar();
    const syncShop = vi.fn(async () => ({ ok: true, message: 'Đã đồng bộ xong 1 SP' }));

    const res = await runAttachVideoForShop({
      profileId: PROFILE_ID,
      target: makeTarget(),
      autoChainBatches: false,
      syncAfterShop: true,
      pushToHubAfterSync: true,
      pauseBetweenProductsMinMs: 0,
      pauseBetweenProductsMaxMs: 0,
      io: fake.io,
      sidecar,
      syncShop,
      timings: FAST_TIMINGS,
      sleep: clock.sleep,
      now: clock.now
    });

    expect(res.needsHuman).toBe(false);
    expect(res.aborted).toBe(false);
    expect(res.rejected).toBe(false);
    expect(res.shopProgress.status).toBe('done');
    expect(res.shopProgress.attached).toBe(1);
    expect(res.shopProgress.failed).toBe(0);
    expect(res.shopProgress.skipped).toBe(0);

    expect(sidecar.videoPrepareFile).toHaveBeenCalledWith({
      shopId: SHOP_ID,
      itemId: 10_001,
      productId: 1001
    });
    expect(fake.io.setFileViaCdp).toHaveBeenCalledWith('C:\\temp\\staged-10001.mp4');
    expect(fake.io.clickEditModalConfirm).toHaveBeenCalledTimes(1);
    expect(fake.io.clickUpdateButton).toHaveBeenCalledTimes(1);
    expect(sidecar.videoKnownAdd).toHaveBeenCalledWith(SHOP_ID, [1001]);
    expect(syncShop).toHaveBeenCalledWith(
      expect.objectContaining({ shopId: SHOP_ID, pushToHub: true })
    );
    expect(sidecar.videoRoundMark).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: PROFILE_ID,
        rowKey: '555001',
        shopId: SHOP_ID,
        status: 'done'
      })
    );
    expect(fake.isWatcherInstalled()).toBe(false);
    expect(fake.removedFiles).toEqual(['C:\\temp\\staged-10001.mp4']);
    expect(res.shopProgress.summary).toContain('Đã đồng bộ xong 1 SP');
  });

  it('2. Anti-overwrite API: get_product_info trả videoCount > 0 -> bỏ qua, không prepareFile / save, lưu videoKnownAdd', async () => {
    const clock = makeClock();
    const fake = createFakePageIo({
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/search_product_list')) {
          return makeProductListJson([{ id: 2001, sku: 'SKU-2001' }]);
        }
        if (url.includes('/search_need_optimized_product_list')) {
          return makeNeedOptimizedJson([2001]);
        }
        if (url.includes('/get_product_info')) {
          return makeProductInfoJson('SKU-2001', 1);
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    });
    const sidecar = createFakeSidecar();

    const res = await runAttachVideoForShop({
      profileId: PROFILE_ID,
      target: makeTarget(),
      autoChainBatches: false,
      syncAfterShop: false,
      pushToHubAfterSync: false,
      io: fake.io,
      sidecar,
      timings: FAST_TIMINGS,
      sleep: clock.sleep,
      now: clock.now
    });

    expect(res.shopProgress.status).toBe('done');
    expect(res.shopProgress.attached).toBe(0);
    expect(res.shopProgress.skipped).toBe(1);
    expect(sidecar.videoPrepareFile).not.toHaveBeenCalled();
    expect(fake.io.clickUpdateButton).not.toHaveBeenCalled();
    expect(sidecar.videoKnownAdd).toHaveBeenCalledWith(SHOP_ID, [2001]);
    expect(res.shopProgress.skippedLines).toEqual(['SKU-2001\tđã có video']);
  });

  it('3. Anti-overwrite DOM: DOM hasVideo() trả true -> bỏ qua, không prepareFile hay bấm lưu', async () => {
    const clock = makeClock();
    const fake = createFakePageIo({
      hasVideoInDom: vi.fn(async () => true),
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/get_product_info')) return makeProductInfoJson('SKU-3001', 0);
        throw new Error(`Unexpected URL: ${url}`);
      })
    });
    const prepareFile = vi.fn(async () => ({ ok: true, filePath: 'C:\\temp\\x.mp4', bytes: 12_345 }));

    const job: VideoJobItem = {
      productId: 3001,
      sku: 'SKU-3001',
      kind: 'live',
      itemIdGoc: 93001,
      bytes: 12_345,
      shopId: SHOP_ID
    };

    const res = await attachVideoSingleProduct(
      {
        io: fake.io,
        prepareFile,
        timings: FAST_TIMINGS,
        sleep: clock.sleep,
        now: clock.now
      },
      job
    );

    expect(res.status).toBe('skipped');
    expect(res.reason).toBe('đã có video');
    expect(prepareFile).not.toHaveBeenCalled();
    expect(fake.io.setFileViaCdp).not.toHaveBeenCalled();
    expect(fake.io.clickUpdateButton).not.toHaveBeenCalled();
  });

  it('4. SKU không khớp kế hoạch -> bỏ qua, không prepareFile', async () => {
    const clock = makeClock();
    const fake = createFakePageIo({
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/get_product_info')) return makeProductInfoJson('SKU-OTHER', 0);
        throw new Error(`Unexpected URL: ${url}`);
      })
    });
    const prepareFile = vi.fn(async () => ({ ok: true, filePath: 'C:\\temp\\x.mp4', bytes: 12_345 }));

    const res = await attachVideoSingleProduct(
      {
        io: fake.io,
        prepareFile,
        timings: FAST_TIMINGS,
        sleep: clock.sleep,
        now: clock.now
      },
      {
        productId: 4001,
        sku: 'SKU-4001',
        kind: 'live',
        itemIdGoc: 94001,
        bytes: 12_345,
        shopId: SHOP_ID
      }
    );

    expect(res.status).toBe('skipped');
    expect(res.reason).toContain('SKU-OTHER');
    expect(prepareFile).not.toHaveBeenCalled();
    expect(fake.io.clickUpdateButton).not.toHaveBeenCalled();
  });

  it('5. Hộp thoại Đấu Giá Rẻ Vô Địch sau khi bấm Cập nhật -> bấm "Chỉ cập nhật giá gốc", không bấm đấu giá, xác minh thành công', async () => {
    const clock = makeClock();
    let getInfoCount = 0;
    let bidModalShown = false;

    const fake = createFakePageIo({
      eventsQueue: [],
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/get_product_info')) {
          getInfoCount += 1;
          return makeProductInfoJson('SKU-5001', getInfoCount >= 2 ? 1 : 0);
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    });
    const origClickUpdate = fake.io.clickUpdateButton;
    fake.io.clickUpdateButton = vi.fn(async () => {
      bidModalShown = true;
      return origClickUpdate();
    });
    fake.io.clickSaveOnlyModalButton = vi.fn(async () => {
      if (!bidModalShown) return null;
      bidModalShown = false;
      fake.pushEvent({
        path: '/api/v3/product/update_product_info',
        status: 200,
        code: 0,
        productId: 5001
      });
      return 'Chỉ cập nhật giá gốc';
    });

    const prepareFile = vi.fn(async () => ({
      ok: true,
      filePath: 'C:\\temp\\staged-5001.mp4',
      bytes: 12_345
    }));

    const res = await attachVideoSingleProduct(
      {
        io: fake.io,
        prepareFile,
        timings: FAST_TIMINGS,
        sleep: clock.sleep,
        now: clock.now
      },
      {
        productId: 5001,
        sku: 'SKU-5001',
        kind: 'live',
        itemIdGoc: 95001,
        bytes: 12_345,
        shopId: SHOP_ID
      }
    );

    expect(res.status).toBe('attached');
    expect(fake.io.clickUpdateButton).toHaveBeenCalledTimes(1);
    expect(fake.io.clickSaveOnlyModalButton).toHaveBeenCalledTimes(1);
    expect(fake.isWatcherInstalled()).toBe(false);
    expect(fake.removedFiles).toEqual(['C:\\temp\\staged-5001.mp4']);
  });

  it('6. Abort trong lúc prepareFile / trước khi bấm lưu -> dừng sạch, không bấm Cập nhật, xoá file tạm và gỡ watcher', async () => {
    const clock = makeClock();
    const ac = new AbortController();
    const fake = createFakePageIo({
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/get_product_info')) return makeProductInfoJson('SKU-6001', 0);
        throw new Error(`Unexpected URL: ${url}`);
      })
    });

    // Trường hợp A: abort ngay khi prepareFile vừa trả filePath
    const resAbortPrep = await attachVideoSingleProduct(
      {
        io: fake.io,
        prepareFile: vi.fn(async () => {
          ac.abort();
          return { ok: true, filePath: 'C:\\temp\\abort-prep.mp4', bytes: 12_345 };
        }),
        timings: FAST_TIMINGS,
        sleep: clock.sleep,
        now: clock.now,
        signal: ac.signal
      },
      {
        productId: 6001,
        sku: 'SKU-6001',
        kind: 'live',
        itemIdGoc: 96001,
        bytes: 12_345,
        shopId: SHOP_ID
      }
    );

    expect(resAbortPrep.status).toBe('failed');
    expect(resAbortPrep.aborted).toBe(true);
    expect(fake.io.clickUpdateButton).not.toHaveBeenCalled();
    expect(fake.removedFiles).toContain('C:\\temp\\abort-prep.mp4');

    // Trường hợp B: abort sau khi đã cài watcher & xử lý video, trước khi bấm Cập nhật
    const ac2 = new AbortController();
    let checks = 0;
    const fake2 = createFakePageIo({
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/get_product_info')) return makeProductInfoJson('SKU-6002', 0);
        throw new Error(`Unexpected URL: ${url}`);
      }),
      hasUpdateButton: vi.fn(async () => {
        checks += 1;
        if (checks === 1) {
          ac2.abort();
        }
        return true;
      })
    });

    const resAbortBeforeSave = await attachVideoSingleProduct(
      {
        io: fake2.io,
        prepareFile: vi.fn(async () => ({
          ok: true,
          filePath: 'C:\\temp\\abort-save.mp4',
          bytes: 12_345
        })),
        timings: FAST_TIMINGS,
        sleep: clock.sleep,
        now: clock.now,
        signal: ac2.signal
      },
      {
        productId: 6002,
        sku: 'SKU-6002',
        kind: 'live',
        itemIdGoc: 96002,
        bytes: 12_345,
        shopId: SHOP_ID
      }
    );

    expect(resAbortBeforeSave.status).toBe('failed');
    expect(resAbortBeforeSave.aborted).toBe(true);
    expect(fake2.io.clickUpdateButton).not.toHaveBeenCalled();
    expect(fake2.isWatcherInstalled()).toBe(false);
    expect(fake2.removedFiles).toEqual(['C:\\temp\\abort-save.mp4']);
  });

  it('7a. 3 SP lỗi liên tiếp -> dừng shop sớm và không mark done', async () => {
    const clock = makeClock();
    const fake = createFakePageIo({
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/search_product_list')) {
          return makeProductListJson([
            { id: 1, sku: 'S1' },
            { id: 2, sku: 'S2' },
            { id: 3, sku: 'S3' },
            { id: 4, sku: 'S4' }
          ]);
        }
        if (url.includes('/search_need_optimized_product_list')) {
          return makeNeedOptimizedJson([1, 2, 3, 4]);
        }
        if (url.includes('/get_product_info')) {
          const m = url.match(/product_id=(\d+)/);
          return makeProductInfoJson(`S${m?.[1] ?? '1'}`, 0);
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    });
    const sidecar = createFakeSidecar({
      videoPrepareFile: vi.fn(async () => ({ ok: false, reason: 'Thiếu file mp4 cục bộ' }))
    });

    const res = await runAttachVideoForShop({
      profileId: PROFILE_ID,
      target: makeTarget(),
      autoChainBatches: false,
      syncAfterShop: false,
      pushToHubAfterSync: false,
      pauseBetweenProductsMinMs: 0,
      pauseBetweenProductsMaxMs: 0,
      io: fake.io,
      sidecar,
      timings: FAST_TIMINGS,
      sleep: clock.sleep,
      now: clock.now
    });

    expect(res.shopProgress.status).toBe('failed');
    expect(res.shopProgress.failed).toBe(3);
    expect(sidecar.videoPrepareFile).toHaveBeenCalledTimes(3);
    expect(sidecar.videoRoundMark).not.toHaveBeenCalled();
    expect(res.shopProgress.errorLines).toHaveLength(3);
  });

  it('7b. HTTP 429/403 -> đánh dấu shop rejected trong pm_video_round_shops', async () => {
    const clock = makeClock();
    const fake = createFakePageIo({
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/search_product_list')) {
          return makeProductListJson([{ id: 7001, sku: 'S7001' }]);
        }
        if (url.includes('/search_need_optimized_product_list')) {
          throw new Error('Shopee chặn lệnh (403) — thử F5 tab Seller Centre rồi chạy lại');
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    });
    const sidecar = createFakeSidecar();

    const res = await runAttachVideoForShop({
      profileId: PROFILE_ID,
      target: makeTarget(),
      autoChainBatches: false,
      syncAfterShop: true,
      pushToHubAfterSync: true,
      io: fake.io,
      sidecar,
      timings: FAST_TIMINGS,
      sleep: clock.sleep,
      now: clock.now
    });

    expect(res.rejected).toBe(true);
    expect(res.shopProgress.status).toBe('rejected');
    expect(sidecar.videoRoundMark).toHaveBeenCalledWith(
      expect.objectContaining({
        profileId: PROFILE_ID,
        rowKey: '555001',
        status: 'rejected'
      })
    );
  });

  it('7c. Chuyển hướng /verify -> needsHuman: true dừng ngay toàn bộ multi-shop run', async () => {
    const clock = makeClock();
    const fake = createFakePageIo({
      navigateTo: vi.fn(async () => {
        fake.setUrl('https://banhang.shopee.vn/verify/captcha');
      }),
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/search_product_list')) {
          return makeProductListJson([{ id: 8001, sku: 'S8001' }]);
        }
        if (url.includes('/search_need_optimized_product_list')) {
          return makeNeedOptimizedJson([8001]);
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    });
    const sidecar = createFakeSidecar();
    const openShop = vi.fn(async (t: PmAttachVideoShopTargetInput) => ({
      ok: true,
      tabId: `tab-${t.discoveredShopId}`,
      message: 'ok'
    }));

    const final = await executeAttachVideoMultiShop({
      input: {
        profileId: PROFILE_ID,
        targets: [
          makeTarget({ discoveredShopId: 1, rowKey: '111', shopId: SHOP_ID, label: 'Shop 1' }),
          makeTarget({ discoveredShopId: 2, rowKey: '222', shopId: 555002, label: 'Shop 2' })
        ],
        autoChainBatches: false,
        syncAfterShop: false,
        pushToHubAfterSync: false
      },
      openShop,
      createPageIo: () => fake.io,
      sidecar,
      closeOrReturnShop: vi.fn(async () => undefined),
      timings: FAST_TIMINGS,
      sleep: clock.sleep,
      now: clock.now
    });

    expect(final.ok).toBe(false);
    expect(final.needsHuman).toBe(true);
    expect(openShop).toHaveBeenCalledTimes(1);
    expect(final.shops[1].status).toBe('pending');
  });

  it('8. Auto-chain batches: chuyển excludeIds sang đợt 2 khi remaining > 0; dừng nối đợt nếu đợt có 0 attached và >= 1 failed', async () => {
    const clock = makeClock();
    const baseCore = loadVendorVideoCore();
    const seenExcludeIds: string[][] = [];
    let batchCall = 0;

    const fakeCore: SellerSyncVideoCore = {
      ...baseCore,
      prepareAttachVideo: vi.fn(async (deps: Parameters<SellerSyncVideoCore['prepareAttachVideo']>[0]) => {
        batchCall += 1;
        seenExcludeIds.push([...(deps.excludeIds ?? [])]);
        if (batchCall === 1) {
          return {
            ok: true,
            empty: false,
            plan: {
              planId: 'p1',
              shopId: SHOP_ID,
              shopName: 'Shop Alpha',
              items: [
                {
                  productId: 101,
                  sku: 'SKU-101',
                  name: 'SP 101',
                  kind: 'live' as const,
                  itemIdGoc: 9101,
                  bytes: 12_345,
                  durationSec: 10
                }
              ],
              skipped: [],
              liveCount: 1,
              draftCount: 0,
              totalLiveCount: 2,
              skipReasons: [],
              remaining: 1
            }
          };
        }
        return {
          ok: true,
          empty: false,
          plan: {
            planId: 'p2',
            shopId: SHOP_ID,
            shopName: 'Shop Alpha',
            items: [
              {
                productId: 102,
                sku: 'SKU-102',
                name: 'SP 102',
                kind: 'live' as const,
                itemIdGoc: 9102,
                bytes: 12_345,
                durationSec: 10
              }
            ],
            skipped: [],
            liveCount: 1,
            draftCount: 0,
            totalLiveCount: 2,
            skipReasons: [],
            remaining: 0
          }
        };
      })
    };

    const infoCounts = new Map<number, number>();
    const fake = createFakePageIo({
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/get_product_info')) {
          const m = url.match(/product_id=(\d+)/);
          const pid = Number(m?.[1] ?? 0);
          const n = (infoCounts.get(pid) ?? 0) + 1;
          infoCounts.set(pid, n);
          return makeProductInfoJson(`SKU-${pid}`, n >= 2 ? 1 : 0);
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    });
    const sidecar = createFakeSidecar();

    const chained = await runAttachVideoForShop({
      core: fakeCore,
      profileId: PROFILE_ID,
      target: makeTarget(),
      autoChainBatches: true,
      maxBatchesPerShop: 5,
      syncAfterShop: false,
      pushToHubAfterSync: false,
      pauseBetweenProductsMinMs: 0,
      pauseBetweenProductsMaxMs: 0,
      pauseBetweenBatchesMinMs: 0,
      pauseBetweenBatchesMaxMs: 0,
      io: fake.io,
      sidecar,
      timings: FAST_TIMINGS,
      sleep: clock.sleep,
      now: clock.now
    });

    expect(chained.shopProgress.batchesRun).toBe(2);
    expect(chained.shopProgress.attached).toBe(2);
    expect(seenExcludeIds).toEqual([[], ['live:101']]);

    // Nhánh dừng nối đợt khi đợt 1 gắn 0 và >= 1 lỗi
    let failBatchCall = 0;
    const stopChainCore: SellerSyncVideoCore = {
      ...baseCore,
      prepareAttachVideo: vi.fn(async () => {
        failBatchCall += 1;
        return {
          ok: true,
          empty: false,
          plan: {
            planId: `pf${failBatchCall}`,
            shopId: SHOP_ID,
            shopName: 'Shop Alpha',
            items: [
              {
                productId: 201,
                sku: 'SKU-201',
                name: 'SP 201',
                kind: 'live' as const,
                itemIdGoc: 9201,
                bytes: 12_345,
                durationSec: 10
              }
            ],
            skipped: [],
            liveCount: 1,
            draftCount: 0,
            totalLiveCount: 2,
            skipReasons: [],
            remaining: 1
          }
        };
      })
    };
    const fakeFail = createFakePageIo({
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson();
        if (url.includes('/get_product_info')) return makeProductInfoJson('SKU-201', 0);
        throw new Error(`Unexpected URL: ${url}`);
      })
    });
    const sidecarFail = createFakeSidecar({
      videoPrepareFile: vi.fn(async () => ({ ok: false, reason: 'Không tìm thấy video' }))
    });

    const stopped = await runAttachVideoForShop({
      core: stopChainCore,
      profileId: PROFILE_ID,
      target: makeTarget(),
      autoChainBatches: true,
      maxBatchesPerShop: 5,
      syncAfterShop: false,
      pushToHubAfterSync: false,
      pauseBetweenProductsMinMs: 0,
      pauseBetweenProductsMaxMs: 0,
      pauseBetweenBatchesMinMs: 0,
      pauseBetweenBatchesMaxMs: 0,
      io: fakeFail.io,
      sidecar: sidecarFail,
      timings: FAST_TIMINGS,
      sleep: clock.sleep,
      now: clock.now
    });

    expect(failBatchCall).toBe(1);
    expect(stopped.shopProgress.batchesRun).toBe(1);
    expect(stopped.shopProgress.attached).toBe(0);
    expect(stopped.shopProgress.failed).toBe(1);
  });

  it('9. Multi-shop chạy tuần tự, tiếp tục sau khi 1 shop bị rejected (429/403), gộp errorLines và skippedLines', async () => {
    const clock = makeClock();
    const order: string[] = [];

    const s1InfoCount = new Map<number, number>();
    const s2InfoCount = new Map<number, number>();
    const fakeShop1 = createFakePageIo({
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson(555001, 'Shop 1');
        if (url.includes('/search_product_list')) {
          return makeProductListJson([{ id: 11, sku: 'S1-11' }]);
        }
        if (url.includes('/search_need_optimized_product_list')) {
          throw new Error('Shopee đang giới hạn tần suất (HTTP 429) — chờ vài phút rồi chạy lại phần còn lại');
        }
        if (url.includes('/get_product_info')) {
          s1InfoCount.set(11, (s1InfoCount.get(11) ?? 0) + 1);
          return makeProductInfoJson('S1-11', 0);
        }
        throw new Error(`Unexpected Shop 1 URL: ${url}`);
      })
    });

    const fakeShop2 = createFakePageIo({
      getFetchJson: vi.fn(async (url: string) => {
        if (url.includes('/shop_info/')) return makeShopInfoJson(555002, 'Shop 2');
        if (url.includes('/search_product_list')) {
          return makeProductListJson([
            { id: 21, sku: 'S2-21' },
            { id: 22, sku: 'S2-22' },
            { id: 23, sku: '' }
          ]);
        }
        if (url.includes('/search_need_optimized_product_list')) {
          return makeNeedOptimizedJson([21, 22]);
        }
        if (url.includes('/get_product_info')) {
          const m = url.match(/product_id=(\d+)/);
          const pid = Number(m?.[1] ?? 0);
          const n = (s2InfoCount.get(pid) ?? 0) + 1;
          s2InfoCount.set(pid, n);
          return makeProductInfoJson(`S2-${pid}`, pid === 21 && n >= 2 ? 1 : 0);
        }
        throw new Error(`Unexpected Shop 2 URL: ${url}`);
      })
    });

    const sidecar = createFakeSidecar({
      videoPrepareFile: vi.fn(async ({ productId }) => {
        if (productId === 22) {
          return { ok: false, reason: 'Video quá 30 MB' };
        }
        return { ok: true, filePath: `C:\\temp\\s-${productId}.mp4`, bytes: 12_345 };
      })
    });

    // Giảm rateLimitWaitsMs để HTTP 429 fail ngay trong unit test
    const realCore = loadVendorVideoCore();
    const fastCore: SellerSyncVideoCore = {
      ...realCore,
      VIDEO: { ...realCore.VIDEO },
      prepareAttachVideo: (deps) =>
        realCore.prepareAttachVideo({
          ...deps,
          sleep: async () => undefined
        })
    };

    const final = await executeAttachVideoMultiShop({
      core: fastCore,
      input: {
        profileId: PROFILE_ID,
        targets: [
          makeTarget({ discoveredShopId: 1, rowKey: '555001', shopId: 555001, label: 'Shop 1' }),
          makeTarget({ discoveredShopId: 2, rowKey: '555002', shopId: 555002, label: 'Shop 2' })
        ],
        autoChainBatches: false,
        syncAfterShop: false,
        pushToHubAfterSync: false,
        pauseBetweenProductsMinMs: 0,
        pauseBetweenProductsMaxMs: 0
      },
      openShop: async (t) => {
        order.push(`open:${t.rowKey}`);
        return { ok: true, tabId: `tab-${t.rowKey}`, message: 'ok' };
      },
      verifyShopId: async (_tabId, expectedShopId) => ({ ok: true, shopId: expectedShopId }),
      createPageIo: (tabId) => (tabId === 'tab-555001' ? fakeShop1.io : fakeShop2.io),
      sidecar,
      closeOrReturnShop: async ({ tabId }) => {
        order.push(`close:${tabId}`);
      },
      timings: FAST_TIMINGS,
      sleep: clock.sleep,
      now: clock.now
    });

    expect(order).toEqual(['open:555001', 'close:tab-555001', 'open:555002', 'close:tab-555002']);
    expect(final.ok).toBe(false);
    expect(final.rejectedShops).toBe(1);
    expect(final.completedShops).toBe(1);
    expect(final.failedShops).toBe(0);
    expect(final.shops[0].status).toBe('rejected');
    expect(final.shops[1].status).toBe('done');
    expect(final.totalAttached).toBe(1);
    expect(final.totalFailed).toBe(1);
    expect(final.totalSkipped).toBe(1);
    expect(final.errorLines).toEqual(['[Shop 2] S2-22\tVideo quá 30 MB']);
    expect(final.skippedLines).toEqual(['[Shop 2] SP 23\tkhông có SKU']);
    expect(sidecar.videoRoundMark).toHaveBeenCalledWith(
      expect.objectContaining({ rowKey: '555001', status: 'rejected' })
    );
    expect(sidecar.videoRoundMark).toHaveBeenCalledWith(
      expect.objectContaining({ rowKey: '555002', status: 'done' })
    );
  });
});
