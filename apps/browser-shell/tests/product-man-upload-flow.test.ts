import { describe, expect, it, vi } from 'vitest';
import type {
  PmAutoUploadRunInput,
  PmAutoUploadRunStatusDto
} from '@new-shopee-tools/shared-contracts';
import {
  chuanHoaChu,
  chupMocFileTrongBang,
  executeAutoUploadPipeline,
  khopDongMoiChoFile,
  laLoiDaySlot,
  laTrangThaiXong,
  nhanTrangThai,
  phanLoaiTrangThaiUpload,
  tenFileTuDuongDan,
  tomTatUploadSp,
  type AutoUploadPipelineIo,
  type AutoUploadPipelineSidecar,
  type UploadTableRow
} from '../src/main/flows/product-man-upload-flow';

function makeBaseInput(overrides: Partial<PmAutoUploadRunInput> = {}): PmAutoUploadRunInput {
  return {
    profileId: 1,
    workbookPath: 'C:\\data\\source.xlsx',
    sheetMode: 'match',
    sharedSheet: '',
    fromRow: 0,
    toRow: 0,
    stockPerVariation: 3369,
    dropOutOfStock: false,
    allowDuplicateLinks: false,
    categoryName: 'Thời Trang Nữ',
    publishDraftsAfterUpload: true,
    syncAfterPublish: true,
    pushToHubAfterSync: false,
    restMinSeconds: 3,
    restMaxSeconds: 3,
    targets: [
      { discoveredShopId: 101, rowKey: '1001', label: 'Shop A', sheet: 'Sheet A' },
      { discoveredShopId: 102, rowKey: '1002', label: 'Shop B', sheet: 'Sheet B' }
    ],
    ...overrides
  };
}

function makeMockIo(overrides: Partial<AutoUploadPipelineIo> = {}): AutoUploadPipelineIo {
  return {
    openShop: vi.fn(async (target) => ({
      ok: true,
      tabId: `tab-${target.discoveredShopId}`,
      sameTab: false,
      shopId: Number(target.rowKey),
      shopName: target.label,
      message: 'ok'
    })),
    downloadTemplate: vi.fn(async ({ target }) => ({
      ok: true,
      filePath: `C:\\tmp\\tpl-${target.discoveredShopId}.xlsx`,
      message: 'Đã tải bản mẫu'
    })),
    uploadFiles: vi.fn(async ({ files }) => ({
      ok: true,
      uploadedFiles: files.length,
      failedFiles: 0,
      partialFiles: 0,
      message: `Upload xong ${files.length}/${files.length} file.`
    })),
    publishDrafts: vi.fn(async () => ({
      ok: true,
      clicks: 1,
      removed: 5,
      message: 'Hiển thị xong 5 bản nháp.'
    })),
    syncShop: vi.fn(async () => ({
      ok: true,
      message: 'Đồng bộ xong.'
    })),
    closeOrReturnShop: vi.fn(async () => undefined),
    ...overrides
  };
}

function makeMockSidecar(
  overrides: Partial<AutoUploadPipelineSidecar> = {}
): AutoUploadPipelineSidecar {
  return {
    prepare: vi.fn(async () => ({
      sessionId: 'sess-1',
      exportDirectory: 'C:\\out',
      sizeChartImagePath: 'C:\\size.png',
      skipMissingHubImages: false,
      sheetErrors: {}
    })),
    exportShop: vi.fn(async ({ discoveredShopId }) => ({
      ok: true,
      files: [`C:\\out\\shop-${discoveredShopId}-1.xlsx`],
      exportedItems: 10,
      nothingToUpload: false,
      summary: 'Xuất 1 file (10 SP)'
    })),
    cancelSession: vi.fn(async () => ({ cancelled: true })),
    markExported: vi.fn(async () => ({ saved: true })),
    saveCategory: vi.fn(async () => undefined),
    ...overrides
  };
}

describe('product-man-upload-flow pure helpers', () => {
  it('chuanHoaChu strips Vietnamese diacritics, maps đ/Đ to d, lowercases and trims', () => {
    expect(chuanHoaChu('  Đăng   lên — Bản mẫu nâng cao  ')).toBe('dang len — ban mau nang cao');
    expect(chuanHoaChu('ĐÃ XỬ LÝ XONG')).toBe('da xu ly xong');
  });

  it('tenFileTuDuongDan extracts basename from Windows and POSIX paths', () => {
    expect(tenFileTuDuongDan('C:\\exports\\shop-a\\file-01.xlsx')).toBe('file-01.xlsx');
    expect(tenFileTuDuongDan('/tmp/exports/file-02.xlsx')).toBe('file-02.xlsx');
    expect(tenFileTuDuongDan('  simple.xlsx  ')).toBe('simple.xlsx');
  });

  it('phanLoaiTrangThaiUpload enforces processing > partial > failed > success precedence', () => {
    expect(phanLoaiTrangThaiUpload('Đang xử lý...')).toBe('processing');
    expect(phanLoaiTrangThaiUpload('Validating file')).toBe('processing');
    expect(phanLoaiTrangThaiUpload('Thành công một phần (3/5)')).toBe('partial');
    expect(phanLoaiTrangThaiUpload('Partially completed')).toBe('partial');
    expect(phanLoaiTrangThaiUpload('Không thành công - lỗi cột giá')).toBe('failed');
    expect(phanLoaiTrangThaiUpload('Thất bại')).toBe('failed');
    expect(phanLoaiTrangThaiUpload('Thành công')).toBe('success');
    expect(phanLoaiTrangThaiUpload('Completed')).toBe('success');
    expect(phanLoaiTrangThaiUpload('---', true)).toBe('processing');
    expect(phanLoaiTrangThaiUpload('---', false)).toBe('unknown');
  });

  it('laTrangThaiXong, laLoiDaySlot, and nhanTrangThai match legacy semantics', () => {
    expect(laTrangThaiXong('success')).toBe(true);
    expect(laTrangThaiXong('partial')).toBe(true);
    expect(laTrangThaiXong('failed')).toBe(true);
    expect(laTrangThaiXong('processing')).toBe(false);
    expect(laTrangThaiXong('unknown')).toBe(false);

    expect(laLoiDaySlot('Bạn chỉ có thể xử lý tối đa 5 tập tin cùng lúc')).toBe(true);
    expect(laLoiDaySlot('Max 5 files processing')).toBe(true);
    expect(laLoiDaySlot('Sai định dạng cột cân nặng')).toBe(false);

    expect(nhanTrangThai('success')).toBe('Thành công');
    expect(nhanTrangThai('partial')).toBe('Thành công 1 phần');
    expect(nhanTrangThai('failed')).toBe('Thất bại');
    expect(nhanTrangThai('processing')).toBe('Đang xử lý');
    expect(nhanTrangThai('unknown')).toBe('Chờ cập nhật');
  });

  it('chupMocFileTrongBang and khopDongMoiChoFile match newly appeared or shifted rows', () => {
    const beforeRows: UploadTableRow[] = [
      { fileName: 'batch-1.xlsx', statusText: 'Thành công', sig: '09:00|batch-1.xlsx' }
    ];
    const snap = chupMocFileTrongBang(beforeRows, 'batch-1.xlsx');
    expect(snap).toEqual({ prevCount: 1, prevTopSig: '09:00|batch-1.xlsx' });

    const item = {
      filePath: 'C:\\out\\batch-1.xlsx',
      baseName: 'batch-1.xlsx',
      uploadedAt: 0,
      prevCount: snap.prevCount,
      prevTopSig: snap.prevTopSig,
      seenInTable: false,
      matchedSig: null
    };

    // Unchanged table -> no new row match
    expect(khopDongMoiChoFile(beforeRows, item)).toBeNull();

    // New row prepended (count increased)
    const afterCountRows: UploadTableRow[] = [
      { fileName: 'batch-1.xlsx', statusText: 'Đang xử lý', sig: '09:05|batch-1.xlsx' },
      ...beforeRows
    ];
    expect(khopDongMoiChoFile(afterCountRows, item)?.index).toBe(0);

    // Same count due to pagination, but top sig changed
    const afterSigRows: UploadTableRow[] = [
      { fileName: 'batch-1.xlsx', statusText: 'Đang xử lý', sig: '09:05|batch-1.xlsx' }
    ];
    expect(khopDongMoiChoFile(afterSigRows, item)?.row.sig).toBe('09:05|batch-1.xlsx');

    // Already seen in table keeps matching saved sig when count/topSig match and respects usedIndices
    const seenItem = {
      ...item,
      prevCount: 2,
      prevTopSig: '09:05|batch-1.xlsx',
      seenInTable: true,
      matchedSig: '09:00|batch-1.xlsx'
    };
    expect(khopDongMoiChoFile(afterCountRows, seenItem)?.row.sig).toBe('09:00|batch-1.xlsx');
    expect(khopDongMoiChoFile(afterCountRows, seenItem, new Set([0, 1]))).toBeNull();
  });

  it('tomTatUploadSp formats success, partial, and failure counts clearly', () => {
    expect(
      tomTatUploadSp(2, [
        { baseName: 'a.xlsx', status: 'success' },
        { baseName: 'b.xlsx', status: 'partial' }
      ])
    ).toBe('Upload xong 2/2 file (1 thành công, 1 thành công 1 phần).');

    const failSummary = tomTatUploadSp(2, [
      { baseName: 'a.xlsx', status: 'success' },
      { baseName: 'b.xlsx', status: 'failed', reason: 'Sai danh mục' }
    ]);
    expect(failSummary).toContain('1 thành công');
    expect(failSummary).toContain('1 thất bại');
    expect(failSummary).toContain('b.xlsx: Sai danh mục');
  });
});

describe('executeAutoUploadPipeline', () => {
  it('runs 2-shop happy path in order, marks exported, rests once between shops, and cancels session', async () => {
    const order: string[] = [];
    const sleepCalls: number[] = [];
    const statuses: PmAutoUploadRunStatusDto[] = [];

    const io = makeMockIo({
      openShop: vi.fn(async (t) => {
        order.push(`open:${t.discoveredShopId}`);
        return { ok: true, tabId: `tab-${t.discoveredShopId}`, shopId: Number(t.rowKey), message: 'ok' };
      }),
      downloadTemplate: vi.fn(async ({ target }) => {
        order.push(`dl:${target.discoveredShopId}`);
        return { ok: true, filePath: `tpl-${target.discoveredShopId}.xlsx`, message: 'ok' };
      }),
      uploadFiles: vi.fn(async ({ target, files }) => {
        order.push(`upload:${target.discoveredShopId}`);
        return { ok: true, uploadedFiles: files.length, message: 'upload ok' };
      }),
      publishDrafts: vi.fn(async ({ target }) => {
        order.push(`publish:${target.discoveredShopId}`);
        return { ok: true, clicks: 1, removed: 4, message: 'publish ok' };
      }),
      syncShop: vi.fn(async ({ target }) => {
        order.push(`sync:${target.discoveredShopId}`);
        return { ok: true, message: 'sync ok' };
      }),
      closeOrReturnShop: vi.fn(async ({ target }) => {
        order.push(`close:${target.discoveredShopId}`);
      })
    });

    const sidecar = makeMockSidecar({
      exportShop: vi.fn(async ({ discoveredShopId }) => {
        order.push(`export:${discoveredShopId}`);
        return {
          ok: true,
          files: [`f-${discoveredShopId}.xlsx`],
          exportedItems: 3,
          nothingToUpload: false,
          summary: '1 file'
        };
      }),
      markExported: vi.fn(async (id, exported) => {
        order.push(`mark:${id}:${exported}`);
        return { saved: true };
      }),
      cancelSession: vi.fn(async (sid) => {
        order.push(`cancel:${sid}`);
        return { cancelled: true };
      })
    });

    const res = await executeAutoUploadPipeline({
      input: makeBaseInput(),
      io,
      sidecar,
      random: () => 0.5,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
      onStatusChange: (s) => statuses.push(s)
    });

    expect(res.ok).toBe(true);
    expect(res.running).toBe(false);
    expect(res.completedShops).toBe(2);
    expect(res.skippedShops).toBe(0);
    expect(res.failedShops).toBe(0);
    expect(order).toEqual([
      'open:101',
      'dl:101',
      'export:101',
      'upload:101',
      'mark:101:true',
      'publish:101',
      'sync:101',
      'close:101',
      'open:102',
      'dl:102',
      'export:102',
      'upload:102',
      'mark:102:true',
      'publish:102',
      'sync:102',
      'close:102',
      'cancel:sess-1'
    ]);
    // Exactly 1 inter-shop rest of 3 seconds (3 * 1s countdown ticks), none after shop 2
    expect(sleepCalls).toEqual([1000, 1000, 1000]);
    expect(sidecar.saveCategory).toHaveBeenCalledWith('Thời Trang Nữ');
    expect(statuses.length).toBeGreaterThan(2);
  });

  it('skips upload, publish, sync, markExported, and rest when nothingToUpload is true', async () => {
    const sleep = vi.fn(async () => undefined);
    const io = makeMockIo();
    const sidecar = makeMockSidecar({
      exportShop: vi.fn(async ({ discoveredShopId }) =>
        discoveredShopId === 101
          ? {
              ok: true,
              files: [],
              exportedItems: 0,
              nothingToUpload: true,
              summary: 'Không có SP mới'
            }
          : {
              ok: true,
              files: ['b.xlsx'],
              exportedItems: 2,
              nothingToUpload: false,
              summary: '1 file'
            }
      )
    });

    const res = await executeAutoUploadPipeline({
      input: makeBaseInput(),
      io,
      sidecar,
      sleep
    });

    expect(res.ok).toBe(true);
    expect(res.skippedShops).toBe(1);
    expect(res.completedShops).toBe(1);
    expect(res.shops[0].status).toBe('skipped');
    expect(res.shops[0].summary).toBe('Không có SP mới');
    expect(res.shops[1].status).toBe('done');
    expect(io.uploadFiles).toHaveBeenCalledTimes(1);
    expect(io.publishDrafts).toHaveBeenCalledTimes(1);
    expect(io.syncShop).toHaveBeenCalledTimes(1);
    expect(sidecar.markExported).toHaveBeenCalledTimes(1);
    expect(sidecar.markExported).toHaveBeenCalledWith(102, true);
    expect(sleep).not.toHaveBeenCalled();
    expect(sidecar.cancelSession).toHaveBeenCalledWith('sess-1');
  });

  it('stops immediately on needsHuman, leaves shop tab open, and never touches remaining shops', async () => {
    const closeOrReturnShop = vi.fn(async () => undefined);
    const io = makeMockIo({
      downloadTemplate: vi.fn(async () => ({
        ok: false,
        needsHuman: true,
        message: 'Cần xác minh captcha (/verify)'
      })),
      closeOrReturnShop
    });
    const sidecar = makeMockSidecar();

    const res = await executeAutoUploadPipeline({
      input: makeBaseInput(),
      io,
      sidecar
    });

    expect(res.ok).toBe(false);
    expect(res.needsHuman).toBe(true);
    expect(res.failedShops).toBe(1);
    expect(io.openShop).toHaveBeenCalledTimes(1);
    expect(sidecar.exportShop).not.toHaveBeenCalled();
    expect(closeOrReturnShop).toHaveBeenCalledWith(
      expect.objectContaining({ keepForHuman: true, tabId: 'tab-101' })
    );
    expect(sidecar.cancelSession).toHaveBeenCalledWith('sess-1');
  });

  it('aborts cleanly mid-rest without starting shop 2', async () => {
    const abort = new AbortController();
    const io = makeMockIo();
    const sidecar = makeMockSidecar();
    let ticks = 0;

    const res = await executeAutoUploadPipeline({
      input: makeBaseInput({ restMinSeconds: 5, restMaxSeconds: 5 }),
      io,
      sidecar,
      signal: abort.signal,
      sleep: async () => {
        ticks++;
        if (ticks === 2) {
          abort.abort();
        }
      }
    });

    expect(res.ok).toBe(false);
    expect(res.running).toBe(false);
    expect(res.completedShops).toBe(1);
    expect(res.shops[0].status).toBe('done');
    expect(res.shops[1].status).toBe('pending');
    expect(io.openShop).toHaveBeenCalledTimes(1);
    expect(sidecar.cancelSession).toHaveBeenCalledWith('sess-1');
  });

  it('aborts immediately when sidecar.prepare hangs and calls cancelSession', async () => {
    const abort = new AbortController();
    const io = makeMockIo();
    const sidecar = makeMockSidecar({
      prepare: vi.fn(() => new Promise<never>(() => undefined))
    });

    const start = Date.now();
    const promise = executeAutoUploadPipeline({
      input: makeBaseInput(),
      io,
      sidecar,
      signal: abort.signal
    });
    setTimeout(() => abort.abort(), 20);
    const res = await promise;
    const elapsedMs = Date.now() - start;

    expect(res.ok).toBe(false);
    expect(res.running).toBe(false);
    expect(elapsedMs).toBeLessThan(300);
    expect(sidecar.cancelSession).toHaveBeenCalled();
    expect(io.openShop).not.toHaveBeenCalled();
  });

  it('aborts immediately when sidecar.exportShop hangs, marks shop stopped, and calls cancelSession(sessionId)', async () => {
    const abort = new AbortController();
    const io = makeMockIo();
    const sidecar = makeMockSidecar({
      exportShop: vi.fn(() => new Promise<never>(() => undefined))
    });

    const start = Date.now();
    const promise = executeAutoUploadPipeline({
      input: makeBaseInput(),
      io,
      sidecar,
      signal: abort.signal
    });
    setTimeout(() => abort.abort(), 20);
    const res = await promise;
    const elapsedMs = Date.now() - start;

    expect(res.ok).toBe(false);
    expect(res.running).toBe(false);
    expect(res.shops[0].status).toBe('failed');
    expect(res.shops[0].stepLabel).toBe('Đã dừng');
    expect(elapsedMs).toBeLessThan(300);
    expect(sidecar.cancelSession).toHaveBeenCalledWith('sess-1');
    expect(io.uploadFiles).not.toHaveBeenCalled();
  });
});
