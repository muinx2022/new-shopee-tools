import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { deflateRawSync } from 'node:zlib';
import type { WebContents } from 'electron';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PmLiveVideoFileEntryDto } from '@new-shopee-tools/shared-contracts';

const oversizedNames = new Set<string>();

vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    statSync: ((path: Parameters<typeof actual.statSync>[0], opts?: Parameters<typeof actual.statSync>[1]) => {
      const real = actual.statSync(path, opts as never);
      const p = String(path);
      for (const name of oversizedNames) {
        if (p.endsWith(`\\${name}`) || p.endsWith(`/${name}`)) {
          return Object.assign(Object.create(Object.getPrototypeOf(real)), real, {
            size: 1024 * 1024 * 1024 + 512
          });
        }
      }
      return real;
    }) as typeof actual.statSync
  };
});

import {
  CREATOR_VIDEO_UPLOAD_URL,
  MAX_CREATOR_VIDEO_BATCH,
  MAX_CREATOR_VIDEO_CAPTION_LEN,
  MAX_CREATOR_VIDEO_PRODUCTS,
  SCRIPT_CHECK_DROPZONE,
  SCRIPT_FIND_ADD_PRODUCT_BTN,
  SCRIPT_FIND_CAPTION_EDITOR,
  SCRIPT_FIND_CONFIRM_DELETE_BTN,
  SCRIPT_FIND_DETAIL_CANCEL_BTN,
  SCRIPT_FIND_LEAVE_MODAL_CANCEL_BTN,
  SCRIPT_FIND_LEAVE_MODAL_CONFIRM_BTN,
  SCRIPT_FIND_SAVE_AND_RETURN_BTN,
  SCRIPT_INSPECT_CHOOSE_VIDEO_BTN,
  SCRIPT_INSPECT_TERMS_CHECKBOX,
  SCRIPT_IS_DETAIL_OPEN,
  buildScriptDomClickTermsCheckbox,
  buildScriptFindMultiRowDeleteBtn,
  buildScriptFindMultiRowDetailLink,
  buildScriptInspectTermsCheckbox,
  buildScriptInspectUploadView,
  chunkFilesForCreatorUpload,
  composeCreatorVideoCaption,
  createWebContentsLiveVideoPageIo,
  executeLiveVideoUploadMultiShop,
  normalizeHashtags,
  normalizeLiveVideoBatchSize,
  parseVideoCodeFilter,
  runLiveVideoUploadForShop,
  scanLiveVideoFolder,
  selectCreatorVideoFilesViaCdp,
  type LiveVideoPageIo
} from '../src/main/flows/product-man-live-video-flow';
import {
  readLiveVideoExcelWorkbook,
  sliceLiveVideoExcelSheetRows,
  validateLiveVideoRowRange
} from '../src/main/flows/live-video-xlsx-reader';

const tempDirs: string[] = [];

function makeTempVideoDir(fileNames: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'nst-live-video-'));
  tempDirs.push(dir);
  for (const name of fileNames) {
    writeFileSync(join(dir, name), Buffer.from('mp4-data'));
  }
  return dir;
}

function makeFileEntries(count: number): PmLiveVideoFileEntryDto[] {
  return Array.from({ length: count }, (_, idx) => {
    const num = String(idx + 1).padStart(4, '0');
    const code = `N${num}`;
    return {
      fileName: `${code}.mp4`,
      filePath: `C:\\videos\\${code}.mp4`,
      code,
      bytes: 1024
    };
  });
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function colIdxToLetters(col: number): string {
  let n = col + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function buildZipBuffer(
  files: Array<{ name: string; content: string; deflate?: boolean; dataDescriptor?: boolean }>
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const rawBuf = Buffer.from(file.content, 'utf8');
    const useDeflate = file.deflate !== false;
    const compBuf = useDeflate ? deflateRawSync(rawBuf) : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);
    const flags = file.dataDescriptor ? 0x0008 : 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(file.dataDescriptor ? 0 : crc, 14);
    lfh.writeUInt32LE(file.dataDescriptor ? 0 : compBuf.length, 18);
    lfh.writeUInt32LE(file.dataDescriptor ? 0 : rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const dd = file.dataDescriptor ? Buffer.alloc(16) : Buffer.alloc(0);
    if (file.dataDescriptor) {
      dd.writeUInt32LE(0x08074b50, 0);
      dd.writeUInt32LE(crc, 4);
      dd.writeUInt32LE(compBuf.length, 8);
      dd.writeUInt32LE(rawBuf.length, 12);
    }

    localParts.push(lfh, nameBuf, compBuf, dd);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(rawBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(offset, 42);
    cdParts.push(cd, nameBuf);

    offset += lfh.length + nameBuf.length + compBuf.length + dd.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

interface TestSheetSpec {
  name: string;
  rows: Array<Array<string | { inline: string }>>;
  dataDescriptor?: boolean;
}

function writeTestXlsx(dir: string, fileName: string, sheets: TestSheetSpec[]): string {
  const shared: string[] = [];
  const sharedIdx = new Map<string, number>();
  const addShared = (s: string): number => {
    const existing = sharedIdx.get(s);
    if (existing !== undefined) return existing;
    const idx = shared.length;
    shared.push(s);
    sharedIdx.set(s, idx);
    return idx;
  };

  const zipFiles: Array<{ name: string; content: string; deflate?: boolean; dataDescriptor?: boolean }> = [];
  const sheetEntriesXml: string[] = [];
  const relEntriesXml: string[] = [];

  sheets.forEach((sheet, sIdx) => {
    const num = sIdx + 1;
    const rid = `rId${num}`;
    sheetEntriesXml.push(
      `<sheet name="${escapeXml(sheet.name)}" sheetId="${num}" r:id="${rid}"/>`
    );
    relEntriesXml.push(
      `<Relationship Id="${rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${num}.xml"/>`
    );

    const rowsXml = sheet.rows
      .map((row, rIdx) => {
        const rNum = rIdx + 1;
        const cellsXml = row
          .map((cell, cIdx) => {
            const ref = `${colIdxToLetters(cIdx)}${rNum}`;
            if (typeof cell === 'object' && cell !== null && 'inline' in cell) {
              return `<c r="${ref}" t="inlineStr"><is><t>${escapeXml(cell.inline)}</t></is></c>`;
            }
            const idx = addShared(String(cell));
            return `<c r="${ref}" t="s"><v>${idx}</v></c>`;
          })
          .join('');
        return `<row r="${rNum}">${cellsXml}</row>`;
      })
      .join('');

    zipFiles.push({
      name: `xl/worksheets/sheet${num}.xml`,
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowsXml}</sheetData></worksheet>`,
      deflate: true,
      dataDescriptor: sheet.dataDescriptor
    });
  });

  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared
    .map((s) => `<si><t>${escapeXml(s)}</t></si>`)
    .join('')}</sst>`;

  zipFiles.unshift(
    {
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetEntriesXml.join('')}</sheets></workbook>`,
      deflate: false
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${relEntriesXml.join('')}</Relationships>`,
      deflate: true
    },
    {
      name: 'xl/sharedStrings.xml',
      content: sharedStringsXml,
      deflate: true
    }
  );

  const filePath = join(dir, fileName);
  writeFileSync(filePath, buildZipBuffer(zipFiles));
  return filePath;
}

function createMockIo(overrides: Partial<LiveVideoPageIo> = {}): LiveVideoPageIo {
  return {
    navigateToUploadPage: vi.fn(async () => undefined),
    getUrl: vi.fn(() => CREATOR_VIDEO_UPLOAD_URL),
    isDestroyed: vi.fn(() => false),
    waitForDropzone: vi.fn(async () => true),
    selectVideoFiles: vi.fn(async () => ({ ok: true, method: 'fileChooser' })),
    waitForUploadViewReady: vi.fn(async (fileNames) => ({
      ok: true,
      mode: fileNames.length === 1 ? ('single' as const) : ('multi' as const),
      failedFiles: []
    })),
    removeFailedMultiRows: vi.fn(async (names) => ({ removed: names, remaining: [] })),
    openMultiRowDetail: vi.fn(async () => ({ ok: true })),
    selectProductsInModal: vi.fn(async (keyword) => ({
      ok: true,
      selectedCount: 6,
      firstProductName: `Sản phẩm ${keyword} chất lượng cao`
    })),
    fillCaption: vi.fn(async (caption) => ({ ok: true, captionApplied: caption })),
    saveDetailAndReturnToList: vi.fn(async () => ({ ok: true })),
    cancelDetailAndReturn: vi.fn(async (mode) => ({ ok: true, returnedToList: mode === 'multi' })),
    ensureTermsAccepted: vi.fn(async () => ({ ok: true, alreadyChecked: false })),
    clickPublishAndWait: vi.fn(async () => ({ ok: true })),
    ...overrides
  };
}

afterEach(() => {
  oversizedNames.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('product-man-live-video-flow helpers', () => {
  it('parseVideoCodeFilter strips .mp4, preserves order, and deduplicates case-insensitively', () => {
    expect(parseVideoCodeFilter(' N0003.mp4, N0001\nn0003 , N0002.MP4 , ')).toEqual([
      'N0003',
      'N0001',
      'N0002'
    ]);
    expect(parseVideoCodeFilter('')).toEqual([]);
  });

  it('scanLiveVideoFolder sorts naturally, caps willUploadCount at 30, filters by order, and flags missing/oversized', () => {
    const names = Array.from({ length: 35 }, (_, i) => `N${i + 1}.mp4`);
    names.push('ignore.txt', 'HUGE.mp4');
    const dir = makeTempVideoDir(names);
    oversizedNames.add('HUGE.mp4');

    const fullScan = scanLiveVideoFolder({ videoDirectory: dir });
    expect(fullScan.ok).toBe(true);
    expect(fullScan.totalMp4InDir).toBe(36);
    expect(fullScan.matchedCount).toBe(35);
    expect(fullScan.willUploadCount).toBe(MAX_CREATOR_VIDEO_BATCH);
    expect(fullScan.files[0].fileName).toBe('N1.mp4');
    expect(fullScan.files[1].fileName).toBe('N2.mp4');
    expect(fullScan.files[9].fileName).toBe('N10.mp4');
    expect(fullScan.oversizedFiles).toEqual(['HUGE.mp4']);

    const filteredScan = scanLiveVideoFolder({
      videoDirectory: dir,
      videoCodesText: 'N10, N2.mp4, MISSING_1, HUGE'
    });
    expect(filteredScan.ok).toBe(true);
    expect(filteredScan.files.map((f) => f.fileName)).toEqual(['N10.mp4', 'N2.mp4']);
    expect(filteredScan.missingCodes).toEqual(['MISSING_1']);
    expect(filteredScan.oversizedFiles).toEqual(['HUGE.mp4']);
    expect(filteredScan.willUploadCount).toBe(2);

    const emptyDir = makeTempVideoDir([]);
    const emptyScan = scanLiveVideoFolder({ videoDirectory: emptyDir });
    expect(emptyScan.ok).toBe(true);
    expect(emptyScan.totalMp4InDir).toBe(0);
    expect(emptyScan.files).toEqual([]);
    expect(emptyScan.willUploadCount).toBe(0);

    const missingDirScan = scanLiveVideoFolder({
      videoDirectory: join(tmpdir(), 'does-not-exist-nst-live-video-xyz')
    });
    expect(missingDirScan.ok).toBe(false);
    expect(missingDirScan.error).toBeTruthy();
  });

  it('normalizeHashtags cleans duplicate #, internal spaces, commas, and case-insensitive duplicates', () => {
    expect(normalizeHashtags('#tag1 #tag2 #TAG1')).toBe('#tag1 #tag2');
    expect(normalizeHashtags('ao thun, quan jean, ##ao thun')).toBe('#aothun #quanjean');
    expect(normalizeHashtags('#sale #flash, #Deal Hot')).toBe('#sale #flash #DealHot');
    expect(normalizeHashtags('   ')).toBe('');
  });

  it('composeCreatorVideoCaption prioritizes firstProductName, respects toggle, keeps hashtags intact, and stays <= 150 chars', () => {
    expect(
      composeCreatorVideoCaption({
        firstProductName: 'Áo thun cotton',
        defaultTitle: 'Tiêu đề mặc định',
        hashtags: 'thoitrang, #shopeevideo',
        useFirstProductNameAsTitle: true
      })
    ).toBe('Áo thun cotton #thoitrang #shopeevideo');

    expect(
      composeCreatorVideoCaption({
        firstProductName: 'Áo thun cotton',
        defaultTitle: 'Tiêu đề mặc định',
        hashtags: '#thoitrang',
        useFirstProductNameAsTitle: false
      })
    ).toBe('Tiêu đề mặc định #thoitrang');

    expect(
      composeCreatorVideoCaption({
        firstProductName: null,
        defaultTitle: 'Dự phòng',
        hashtags: '#tag',
        useFirstProductNameAsTitle: true
      })
    ).toBe('Dự phòng #tag');

    const longTitle =
      'Áo khoác gió nam nữ chống nước hai lớp cao cấp thoáng khí mặc đi học đi làm đi phượt cực đẹp form rộng unisex mùa đông';
    const tags = '#thoitrang #aokhoac #shopeevideo';
    const composed = composeCreatorVideoCaption({
      firstProductName: longTitle,
      defaultTitle: 'fallback',
      hashtags: tags,
      useFirstProductNameAsTitle: true
    });
    expect(composed.length).toBeLessThanOrEqual(MAX_CREATOR_VIDEO_CAPTION_LEN);
    expect(composed.endsWith(tags)).toBe(true);
    // Word boundary check: text before tags is a prefix of longTitle ending cleanly before a space
    const titlePart = composed.slice(0, composed.length - tags.length - 1);
    expect(longTitle.startsWith(titlePart)).toBe(true);
    expect(longTitle[titlePart.length]).toBe(' ');

    const hugeTags = Array.from({ length: 30 }, (_, i) => `#hashtag${i}`).join(' ');
    const safeHuge = composeCreatorVideoCaption({
      firstProductName: 'Tiêu đề ngắn',
      hashtags: hugeTags,
      useFirstProductNameAsTitle: true
    });
    expect(safeHuge.length).toBeLessThanOrEqual(MAX_CREATOR_VIDEO_CAPTION_LEN);

    // Khi có excelTitle (kể cả chuỗi rỗng): TUYỆT ĐỐI KHÔNG lấy firstProductName hay defaultTitle
    expect(
      composeCreatorVideoCaption({
        excelTitle: 'Tiêu đề Excel',
        firstProductName: 'Tên sản phẩm KHÔNG ĐƯỢC LẤY',
        defaultTitle: 'Tiêu đề mặc định KHÔNG ĐƯỢC LẤY',
        hashtags: '#shop',
        useFirstProductNameAsTitle: true
      })
    ).toBe('Tiêu đề Excel #shop');

    expect(
      composeCreatorVideoCaption({
        excelTitle: '',
        firstProductName: 'Tên sản phẩm KHÔNG ĐƯỢC LẤY',
        defaultTitle: 'Tiêu đề mặc định KHÔNG ĐƯỢC LẤY',
        hashtags: '#shop',
        useFirstProductNameAsTitle: true
      })
    ).toBe('#shop');

    expect(
      composeCreatorVideoCaption({
        excelTitle: '',
        firstProductName: 'Tên sản phẩm KHÔNG ĐƯỢC LẤY',
        defaultTitle: 'Tiêu đề mặc định KHÔNG ĐƯỢC LẤY',
        hashtags: '',
        useFirstProductNameAsTitle: true
      })
    ).toBe('');
  });

  it('chunkFilesForCreatorUpload handles autoChainBatches false/true', () => {
    const files = makeFileEntries(35);
    const singleBatch = chunkFilesForCreatorUpload(files, false);
    expect(singleBatch).toHaveLength(1);
    expect(singleBatch[0]).toHaveLength(30);

    const multiBatch = chunkFilesForCreatorUpload(files, true);
    expect(multiBatch).toHaveLength(2);
    expect(multiBatch[0]).toHaveLength(30);
    expect(multiBatch[1]).toHaveLength(5);
  });
});

describe('product-man-live-video-flow orchestration', () => {
  it('runs single mode end-to-end: add products first -> fill caption -> accept terms -> publish', async () => {
    const order: string[] = [];
    const io = createMockIo({
      navigateToUploadPage: vi.fn(async () => {
        order.push('nav');
      }),
      selectVideoFiles: vi.fn(async () => {
        order.push('selectFiles');
        return { ok: true, method: 'fileChooser' };
      }),
      waitForUploadViewReady: vi.fn(async () => {
        order.push('waitReady');
        return { ok: true, mode: 'single' as const, failedFiles: [] };
      }),
      selectProductsInModal: vi.fn(async (keyword, maxProducts) => {
        order.push(`products:${keyword}:${maxProducts}`);
        return { ok: true, selectedCount: 5, firstProductName: 'Áo sơ mi lụa cao cấp' };
      }),
      fillCaption: vi.fn(async (caption) => {
        order.push(`caption:${caption}`);
        return { ok: true, captionApplied: caption };
      }),
      ensureTermsAccepted: vi.fn(async () => {
        order.push('terms');
        return { ok: true, alreadyChecked: false };
      }),
      clickPublishAndWait: vi.fn(async (count, mode) => {
        order.push(`publish:${mode}:${count}`);
        return { ok: true };
      })
    });

    const res = await runLiveVideoUploadForShop({
      target: { discoveredShopId: 1, rowKey: 'rk-1', shopId: 1001, label: 'Shop A' },
      files: makeFileEntries(1),
      defaultTitle: 'Dự phòng',
      hashtags: '#thoitrang',
      useFirstProductNameAsTitle: true,
      autoChainBatches: false,
      io,
      timings: { batchPauseMs: 0 }
    });

    expect(res.needsHuman).toBe(false);
    expect(res.aborted).toBe(false);
    expect(res.shopProgress.status).toBe('done');
    expect(res.shopProgress.publishedVideos).toBe(1);
    expect(res.shopProgress.failedVideos).toBe(0);
    expect(order).toEqual([
      'nav',
      'selectFiles',
      'waitReady',
      `products:N0001:${MAX_CREATOR_VIDEO_PRODUCTS}`,
      'caption:Áo sơ mi lụa cao cấp #thoitrang',
      'terms',
      'publish:single:1'
    ]);
    expect(io.openMultiRowDetail).not.toHaveBeenCalled();
    expect(io.saveDetailAndReturnToList).not.toHaveBeenCalled();
  });

  it('runs multi mode end-to-end, keeps already-checked terms unclicked, and publishes Đăng (N)', async () => {
    const io = createMockIo({
      ensureTermsAccepted: vi.fn(async () => ({ ok: true, alreadyChecked: true }))
    });

    const files = makeFileEntries(3);
    const res = await runLiveVideoUploadForShop({
      target: { discoveredShopId: 2, rowKey: 'rk-2', shopId: 1002, label: 'Shop B' },
      files,
      defaultTitle: 'Fallback',
      hashtags: 'sale, shopeevideo',
      useFirstProductNameAsTitle: true,
      autoChainBatches: false,
      io,
      timings: { batchPauseMs: 0 }
    });

    expect(res.shopProgress.status).toBe('done');
    expect(res.shopProgress.publishedVideos).toBe(3);
    expect(res.shopProgress.failedVideos).toBe(0);
    expect(io.openMultiRowDetail).toHaveBeenCalledTimes(3);
    expect(io.openMultiRowDetail).toHaveBeenNthCalledWith(1, 'N0001.mp4', undefined);
    expect(io.openMultiRowDetail).toHaveBeenNthCalledWith(2, 'N0002.mp4', undefined);
    expect(io.openMultiRowDetail).toHaveBeenNthCalledWith(3, 'N0003.mp4', undefined);
    expect(io.saveDetailAndReturnToList).toHaveBeenCalledTimes(3);
    expect(io.clickPublishAndWait).toHaveBeenCalledWith(3, 'multi', expect.any(Number), undefined);
  });

  it('cancels single upload and marks video failed when no matching products are found', async () => {
    const onBatchPublished = vi.fn();
    const onItemsFailed = vi.fn();
    const io = createMockIo({
      selectProductsInModal: vi.fn(async () => ({
        ok: true,
        selectedCount: 0,
        firstProductName: null,
        reason: 'Không tìm thấy sản phẩm'
      }))
    });

    const res = await runLiveVideoUploadForShop({
      target: { discoveredShopId: 3, rowKey: 'rk-3', shopId: 1003, label: 'Shop C' },
      files: makeFileEntries(1),
      defaultTitle: 'Video mới về shop',
      hashtags: '#new',
      useFirstProductNameAsTitle: true,
      autoChainBatches: false,
      io,
      onBatchPublished,
      onItemsFailed,
      timings: { batchPauseMs: 0 }
    });

    expect(res.shopProgress.status).toBe('failed');
    expect(res.shopProgress.publishedVideos).toBe(0);
    expect(res.shopProgress.failedVideos).toBe(1);
    expect(io.fillCaption).not.toHaveBeenCalled();
    expect(io.cancelDetailAndReturn).toHaveBeenCalledTimes(1);
    expect(io.cancelDetailAndReturn).toHaveBeenCalledWith('single', undefined);
    expect(io.ensureTermsAccepted).not.toHaveBeenCalled();
    expect(io.clickPublishAndWait).not.toHaveBeenCalled();
    expect(onBatchPublished).not.toHaveBeenCalled();
    expect(onItemsFailed).toHaveBeenCalledTimes(1);
    expect(onItemsFailed).toHaveBeenCalledWith([
      expect.objectContaining({ code: 'N0001', fileName: 'N0001.mp4', reason: 'Không tìm thấy sản phẩm' })
    ]);
  });

  it('cancels detail and removes row for zero-product video in multi mode while publishing others', async () => {
    const order: string[] = [];
    const onBatchPublished = vi.fn();
    const onItemsFailed = vi.fn();
    const io = createMockIo({
      openMultiRowDetail: vi.fn(async (fileName) => {
        order.push(`open:${fileName}`);
        return { ok: true };
      }),
      selectProductsInModal: vi.fn(async (keyword) => {
        order.push(`select:${keyword}`);
        if (keyword === 'N0002') {
          return {
            ok: true,
            selectedCount: 0,
            firstProductName: null,
            reason: 'Không tìm thấy sản phẩm nào khớp "N0002".'
          };
        }
        return { ok: true, selectedCount: 2, firstProductName: `SP ${keyword}` };
      }),
      fillCaption: vi.fn(async (caption) => {
        order.push(`caption:${caption}`);
        return { ok: true, captionApplied: caption };
      }),
      saveDetailAndReturnToList: vi.fn(async () => {
        order.push('save');
        return { ok: true };
      }),
      cancelDetailAndReturn: vi.fn(async (mode) => {
        order.push(`cancel:${mode}`);
        return { ok: true, returnedToList: true };
      }),
      removeFailedMultiRows: vi.fn(async (names) => {
        order.push(`remove:${names.join(',')}`);
        return { removed: names, remaining: [] };
      }),
      clickPublishAndWait: vi.fn(async (count, mode) => {
        order.push(`publish:${mode}:${count}`);
        return { ok: true };
      })
    });

    const res = await runLiveVideoUploadForShop({
      target: { discoveredShopId: 30, rowKey: 'rk-30', shopId: 1030, label: 'Shop Mixed' },
      files: makeFileEntries(3),
      defaultTitle: 'Fallback',
      hashtags: '#ok',
      useFirstProductNameAsTitle: true,
      autoChainBatches: false,
      io,
      onBatchPublished,
      onItemsFailed,
      timings: { batchPauseMs: 0 }
    });

    expect(res.shopProgress.status).toBe('done');
    expect(res.shopProgress.publishedVideos).toBe(2);
    expect(res.shopProgress.failedVideos).toBe(1);
    expect(order).toEqual([
      'open:N0001.mp4',
      'select:N0001',
      'caption:SP N0001 #ok',
      'save',
      'open:N0002.mp4',
      'select:N0002',
      'cancel:multi',
      'remove:N0002.mp4',
      'open:N0003.mp4',
      'select:N0003',
      'caption:SP N0003 #ok',
      'save',
      'publish:multi:2'
    ]);
    expect(io.saveDetailAndReturnToList).toHaveBeenCalledTimes(2);
    expect(io.clickPublishAndWait).toHaveBeenCalledWith(2, 'multi', expect.any(Number), undefined);
    expect(onBatchPublished).toHaveBeenCalledTimes(1);
    expect(onBatchPublished).toHaveBeenCalledWith([
      { code: 'N0001', fileName: 'N0001.mp4' },
      { code: 'N0003', fileName: 'N0003.mp4' }
    ]);
    expect(onItemsFailed).toHaveBeenCalledTimes(1);
    expect(onItemsFailed).toHaveBeenCalledWith([
      expect.objectContaining({ code: 'N0002', fileName: 'N0002.mp4' })
    ]);
  });

  it('in multi Excel mode with 0 products, fills caption first then cancels detail, deletes row, and skips save/publish', async () => {
    const order: string[] = [];
    const io = createMockIo({
      openMultiRowDetail: vi.fn(async (fileName) => {
        order.push(`open:${fileName}`);
        return { ok: true };
      }),
      fillCaption: vi.fn(async (caption) => {
        order.push(`caption:${caption}`);
        return { ok: true, captionApplied: caption };
      }),
      selectProductsInModal: vi.fn(async (keyword) => {
        order.push(`select:${keyword}`);
        return {
          ok: true,
          selectedCount: 0,
          firstProductName: null,
          reason: `Không tìm thấy sản phẩm nào khớp "${keyword}".`
        };
      }),
      cancelDetailAndReturn: vi.fn(async (mode) => {
        order.push(`cancel:${mode}`);
        return { ok: true, returnedToList: true };
      }),
      removeFailedMultiRows: vi.fn(async (names) => {
        order.push(`remove:${names.join(',')}`);
        return { removed: names, remaining: [] };
      })
    });

    const files = makeFileEntries(2).map((f) => ({ ...f, excelTitle: `Tiêu đề ${f.code}` }));
    const res = await runLiveVideoUploadForShop({
      target: { discoveredShopId: 31, rowKey: 'rk-31', shopId: 1031, label: 'Shop Excel 0' },
      files,
      usingExcel: true,
      hashtags: '#excel',
      useFirstProductNameAsTitle: false,
      autoChainBatches: false,
      io,
      timings: { batchPauseMs: 0 }
    });

    expect(order).toEqual([
      'open:N0001.mp4',
      'caption:Tiêu đề N0001 #excel',
      'select:N0001',
      'cancel:multi',
      'remove:N0001.mp4',
      'open:N0002.mp4',
      'caption:Tiêu đề N0002 #excel',
      'select:N0002',
      'cancel:multi',
      'remove:N0002.mp4'
    ]);
    expect(io.saveDetailAndReturnToList).not.toHaveBeenCalled();
    expect(io.ensureTermsAccepted).not.toHaveBeenCalled();
    expect(io.clickPublishAndWait).not.toHaveBeenCalled();
    expect(res.shopProgress.publishedVideos).toBe(0);
    expect(res.shopProgress.failedVideos).toBe(2);
  });

  it('closes batch 1 without publishing when all batch 1 videos are deleted and continues to batch 2', async () => {
    const io = createMockIo({
      selectProductsInModal: vi.fn(async (keyword) => {
        if (keyword === 'N0001' || keyword === 'N0002') {
          return {
            ok: true,
            selectedCount: 0,
            firstProductName: null,
            reason: `Không tìm thấy sản phẩm nào khớp "${keyword}".`
          };
        }
        return { ok: true, selectedCount: 3, firstProductName: `SP ${keyword}` };
      })
    });

    const res = await runLiveVideoUploadForShop({
      target: { discoveredShopId: 32, rowKey: 'rk-32', shopId: 1032, label: 'Shop Chain Skip' },
      files: makeFileEntries(4),
      batchSize: 2,
      defaultTitle: 'Fallback',
      hashtags: '#chain',
      useFirstProductNameAsTitle: true,
      autoChainBatches: true,
      io,
      timings: { batchPauseMs: 0 }
    });

    expect(io.navigateToUploadPage).toHaveBeenCalledTimes(2);
    expect(io.cancelDetailAndReturn).toHaveBeenCalledTimes(2);
    expect(io.removeFailedMultiRows).toHaveBeenCalledWith(['N0001.mp4'], undefined);
    expect(io.removeFailedMultiRows).toHaveBeenCalledWith(['N0002.mp4'], undefined);
    expect(io.ensureTermsAccepted).toHaveBeenCalledTimes(1);
    expect(io.clickPublishAndWait).toHaveBeenCalledTimes(1);
    expect(io.clickPublishAndWait).toHaveBeenCalledWith(2, 'multi', expect.any(Number), undefined);
    expect(res.shopProgress.batchesRun).toBe(2);
    expect(res.shopProgress.publishedVideos).toBe(2);
    expect(res.shopProgress.failedVideos).toBe(2);
    expect(res.shopProgress.status).toBe('done');
  });

  it('removes failed multi upload row and publishes remaining valid videos', async () => {
    const io = createMockIo({
      waitForUploadViewReady: vi.fn(async () => ({
        ok: true,
        mode: 'multi' as const,
        failedFiles: [{ fileName: 'N0002.mp4', reason: 'Thời lượng không hợp lệ' }]
      }))
    });

    const res = await runLiveVideoUploadForShop({
      target: { discoveredShopId: 4, rowKey: 'rk-4', shopId: 1004, label: 'Shop D' },
      files: makeFileEntries(3),
      defaultTitle: 'Fallback',
      hashtags: '#ok',
      useFirstProductNameAsTitle: true,
      autoChainBatches: false,
      io,
      timings: { batchPauseMs: 0 }
    });

    expect(io.removeFailedMultiRows).toHaveBeenCalledWith(['N0002.mp4'], undefined);
    expect(io.openMultiRowDetail).toHaveBeenCalledTimes(2);
    expect(io.openMultiRowDetail).toHaveBeenNthCalledWith(1, 'N0001.mp4', undefined);
    expect(io.openMultiRowDetail).toHaveBeenNthCalledWith(2, 'N0003.mp4', undefined);
    expect(io.clickPublishAndWait).toHaveBeenCalledWith(2, 'multi', expect.any(Number), undefined);
    expect(res.shopProgress.status).toBe('done');
    expect(res.shopProgress.publishedVideos).toBe(2);
    expect(res.shopProgress.failedVideos).toBe(1);
    expect(res.shopProgress.errorLines[0]).toContain('N0002.mp4');
  });

  it('chains 35 videos into 2 batches when autoChainBatches is enabled', async () => {
    const io = createMockIo();
    const res = await runLiveVideoUploadForShop({
      target: { discoveredShopId: 5, rowKey: 'rk-5', shopId: 1005, label: 'Shop E' },
      files: makeFileEntries(35),
      defaultTitle: 'Fallback',
      hashtags: '#chain',
      useFirstProductNameAsTitle: true,
      autoChainBatches: true,
      io,
      timings: { batchPauseMs: 0 }
    });

    expect(res.shopProgress.status).toBe('done');
    expect(res.shopProgress.batchesRun).toBe(2);
    expect(res.shopProgress.publishedVideos).toBe(35);
    expect(io.navigateToUploadPage).toHaveBeenCalledTimes(2);
    expect(io.clickPublishAndWait).toHaveBeenNthCalledWith(1, 30, 'multi', expect.any(Number), undefined);
    expect(io.clickPublishAndWait).toHaveBeenNthCalledWith(2, 5, 'multi', expect.any(Number), undefined);
  });

  it('halts with needsHuman and preserves shop tab when redirected to /verify', async () => {
    const closeOrReturnShop = vi.fn(async () => undefined);
    const io = createMockIo({
      getUrl: vi.fn(() => 'https://banhang.shopee.vn/verify/captcha?anti=1')
    });

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 9,
        targets: [{ discoveredShopId: 1, rowKey: 'rk-1', shopId: 1001, label: 'Shop Verify' }],
        videoDirectory: 'C:\\videos',
        useFirstProductNameAsTitle: true,
        autoChainBatches: false
      },
      files: makeFileEntries(2),
      openShop: async () => ({ ok: true, tabId: 'tab-v', sameTab: false, message: 'ok' }),
      createPageIo: () => ({ io }),
      closeOrReturnShop,
      timings: { batchPauseMs: 0 }
    });

    expect(res.ok).toBe(false);
    expect(res.needsHuman).toBe(true);
    expect(closeOrReturnShop).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-v', keepForHuman: true })
    );
  });

  it('stops immediately when AbortSignal is aborted mid-run', async () => {
    const ac = new AbortController();
    const io = createMockIo({
      selectProductsInModal: vi.fn(async () => {
        ac.abort();
        return { ok: true, selectedCount: 1, firstProductName: 'SP 1' };
      })
    });

    const res = await runLiveVideoUploadForShop({
      target: { discoveredShopId: 6, rowKey: 'rk-6', shopId: 1006, label: 'Shop Abort' },
      files: makeFileEntries(2),
      useFirstProductNameAsTitle: true,
      autoChainBatches: false,
      io,
      signal: ac.signal,
      timings: { batchPauseMs: 0 }
    });

    expect(res.aborted).toBe(true);
    expect(res.shopProgress.status).toBe('failed');
    expect(io.clickPublishAndWait).not.toHaveBeenCalled();
  });
});

describe('live-video Excel (.xlsx) reader & multi-shop batching', () => {
  it('normalizeLiveVideoBatchSize clamps to 1..30 and defaults to 30', () => {
    expect(normalizeLiveVideoBatchSize(undefined)).toBe(30);
    expect(normalizeLiveVideoBatchSize(null)).toBe(30);
    expect(normalizeLiveVideoBatchSize(0)).toBe(1);
    expect(normalizeLiveVideoBatchSize(-5)).toBe(1);
    expect(normalizeLiveVideoBatchSize(99)).toBe(30);
    expect(normalizeLiveVideoBatchSize(10.9)).toBe(10);
  });

  it('readLiveVideoExcelWorkbook parses multi-sheet xlsx, Vietnamese headers, inlineStr, XML entities, data descriptor, duplicates, and headerless sheets', () => {
    const dir = makeTempVideoDir([]);
    const xlsxPath = writeTestXlsx(dir, 'videos.xlsx', [
      {
        name: 'ShopA',
        dataDescriptor: true,
        rows: [
          ['SKU', 'Tiêu đề'],
          ['N0005.mp4', 'Áo "Lụa" & Cotton cao cấp'],
          [{ inline: 'N0002' }, { inline: 'Quần Jean ống rộng' }],
          ['n0005', 'Dòng trùng bị bỏ'],
          ['N0001', 'Váy hoa nhí mùa hè']
        ]
      },
      {
        name: 'NoHeader & B',
        rows: [
          ['N0010', 'Giày thể thao nam'],
          ['N0011', 'Túi xách nữ']
        ]
      }
    ]);

    const wb = readLiveVideoExcelWorkbook(xlsxPath);
    expect(wb.ok).toBe(true);
    expect(wb.sheets).toEqual(['ShopA', 'NoHeader & B']);

    const shopA = wb.bySheet.get('ShopA')!;
    expect(shopA.rows).toEqual([
      { rowNumber: 2, sku: 'N0005', title: 'Áo "Lụa" & Cotton cao cấp' },
      { rowNumber: 3, sku: 'N0002', title: 'Quần Jean ống rộng' },
      { rowNumber: 5, sku: 'N0001', title: 'Váy hoa nhí mùa hè' }
    ]);
    expect(shopA.duplicateSkus).toEqual(['n0005']);

    const shopB = wb.bySheet.get('NoHeader & B')!;
    expect(shopB.rows).toEqual([
      { rowNumber: 1, sku: 'N0010', title: 'Giày thể thao nam' },
      { rowNumber: 2, sku: 'N0011', title: 'Túi xách nữ' }
    ]);
    expect(shopB.duplicateSkus).toEqual([]);
  });

  it('scanLiveVideoFolder with excelFilePath preserves Excel row order, attaches excelTitle, computes batches, and lists sheets even when videoDirectory is empty', () => {
    const videoDir = makeTempVideoDir(['N0001.mp4', 'N0002.mp4', 'N0003.mp4', 'N0004.mp4', 'N0005.mp4']);
    const xlsxPath = writeTestXlsx(videoDir, 'plan.xlsx', [
      {
        name: 'ShopA',
        rows: [
          ['SKU', 'Tiêu đề'],
          ['N0005', 'Video số 5'],
          ['N0002', 'Video số 2'],
          ['N0001', 'Video số 1'],
          ['N0004', 'Video số 4'],
          ['N0003', 'Video số 3'],
          ['N9999', 'Video thiếu file']
        ]
      },
      {
        name: 'ShopB',
        rows: [
          ['SKU', 'Tiêu đề'],
          ['N0002', 'Shop B video 2'],
          ['N0001', 'Shop B video 1']
        ]
      }
    ]);

    // Empty videoDirectory still returns sheets & summaries
    const noDirScan = scanLiveVideoFolder({
      videoDirectory: '',
      excelFilePath: xlsxPath,
      batchSize: 2
    });
    expect(noDirScan.ok).toBe(false);
    expect(noDirScan.usingExcel).toBe(true);
    expect(noDirScan.excelSheets).toEqual(['ShopA', 'ShopB']);
    expect(noDirScan.excelSheetSummaries?.map((s) => ({ name: s.sheetName, rowCount: s.rowCount }))).toEqual([
      { name: 'ShopA', rowCount: 6 },
      { name: 'ShopB', rowCount: 2 }
    ]);

    // Full scan preserves exact Excel row order (NOT natural sort)
    const fullScan = scanLiveVideoFolder({
      videoDirectory: videoDir,
      excelFilePath: xlsxPath,
      excelSheetName: 'ShopA',
      batchSize: 2
    });
    expect(fullScan.ok).toBe(true);
    expect(fullScan.usingExcel).toBe(true);
    expect(fullScan.batchSize).toBe(2);
    expect(fullScan.totalBatches).toBe(3);
    expect(fullScan.willUploadCount).toBe(5);
    expect(fullScan.files.map((f) => f.code)).toEqual(['N0005', 'N0002', 'N0001', 'N0004', 'N0003']);
    expect(fullScan.files[0].excelTitle).toBe('Video số 5');
    expect(fullScan.missingCodes).toEqual(['N9999']);
    expect(fullScan.excelSheetSummaries).toHaveLength(2);
    expect(fullScan.excelSheetSummaries?.[1].matchedCount).toBe(2);
  });

  it('executeLiveVideoUploadMultiShop processes 2 shops with separate sheets, batchSize=2, Excel titles overriding firstProductName, and isolates missing-sheet shop', async () => {
    const videoDir = makeTempVideoDir(['N0001.mp4', 'N0002.mp4', 'N0003.mp4', 'N0004.mp4', 'N0005.mp4']);
    const xlsxPath = writeTestXlsx(videoDir, 'multi.xlsx', [
      {
        name: 'ShopA',
        rows: [
          ['SKU', 'Tiêu đề'],
          ['N0005', 'Tiêu đề A5'],
          ['N0002', 'Tiêu đề A2'],
          ['N0001', 'Tiêu đề A1'],
          ['N0004', 'Tiêu đề A4'],
          ['N0003', 'Tiêu đề A3']
        ]
      },
      {
        name: 'ShopB',
        rows: [
          ['SKU', 'Tiêu đề'],
          ['N0003', 'Tiêu đề B3'],
          ['N0001', 'Tiêu đề B1']
        ]
      }
    ]);

    const publishedCalls: Array<{ shop: string; mode: string; count: number }> = [];
    const filledByShop: Record<string, string[]> = {};
    const productKeywordsByShop: Record<string, string[]> = {};
    const openShop = vi.fn(async (target: { rowKey: string }) => ({
      ok: true,
      tabId: `tab-${target.rowKey}`,
      sameTab: false,
      message: 'ok'
    }));

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 12,
        targets: [
          { discoveredShopId: 1, rowKey: 'rk-a', shopId: 101, label: 'Shop A', sheet: 'ShopA' },
          { discoveredShopId: 2, rowKey: 'rk-miss', shopId: 102, label: 'Shop Missing', sheet: '' },
          { discoveredShopId: 3, rowKey: 'rk-b', shopId: 103, label: 'Shop B', sheet: 'ShopB' }
        ],
        videoDirectory: videoDir,
        excelFilePath: xlsxPath,
        batchSize: 2,
        defaultTitle: 'KHÔNG ĐƯỢC DÙNG',
        hashtags: '#excel',
        useFirstProductNameAsTitle: true,
        autoChainBatches: false
      },
      openShop,
      createPageIo: (_tabId, target) => {
        filledByShop[target.label] = [];
        productKeywordsByShop[target.label] = [];
        return {
          io: createMockIo({
            selectProductsInModal: vi.fn(async (keyword) => {
              productKeywordsByShop[target.label].push(keyword);
              return {
                ok: true,
                selectedCount: 6,
                firstProductName: `TÊN SP BỊ BỎ QUA ${keyword}`
              };
            }),
            fillCaption: vi.fn(async (caption) => {
              filledByShop[target.label].push(caption);
              return { ok: true, captionApplied: caption };
            }),
            clickPublishAndWait: vi.fn(async (count, mode) => {
              publishedCalls.push({ shop: target.label, mode, count });
              return { ok: true };
            })
          })
        };
      },
      closeOrReturnShop: vi.fn(async () => undefined),
      timings: { batchPauseMs: 0 }
    });

    expect(res.ok).toBe(false); // 1 shop failed due to missing sheet
    expect(res.completedShops).toBe(2);
    expect(res.failedShops).toBe(1);
    expect(res.totalPublished).toBe(7);

    // Missing sheet shop must not open browser
    expect(openShop).toHaveBeenCalledTimes(2);
    expect(res.shops[1].status).toBe('failed');
    expect(res.shops[1].summary).toContain('Chưa chọn Sheet Excel');

    // Shop A: 5 rows in Excel order -> 3 batches (2 multi, 2 multi, 1 single)
    expect(res.shops[0].status).toBe('done');
    expect(res.shops[0].sheet).toBe('ShopA');
    expect(res.shops[0].batchesRun).toBe(3);
    expect(productKeywordsByShop['Shop A']).toEqual(['N0005', 'N0002', 'N0001', 'N0004', 'N0003']);
    expect(filledByShop['Shop A']).toEqual([
      'Tiêu đề A5 #excel',
      'Tiêu đề A2 #excel',
      'Tiêu đề A1 #excel',
      'Tiêu đề A4 #excel',
      'Tiêu đề A3 #excel'
    ]);

    // Shop B: 2 rows -> 1 batch (2 multi)
    expect(res.shops[2].status).toBe('done');
    expect(res.shops[2].sheet).toBe('ShopB');
    expect(res.shops[2].batchesRun).toBe(1);
    expect(productKeywordsByShop['Shop B']).toEqual(['N0003', 'N0001']);
    expect(filledByShop['Shop B']).toEqual(['Tiêu đề B3 #excel', 'Tiêu đề B1 #excel']);

    expect(publishedCalls).toEqual([
      { shop: 'Shop A', mode: 'multi', count: 2 },
      { shop: 'Shop A', mode: 'multi', count: 2 },
      { shop: 'Shop A', mode: 'single', count: 1 },
      { shop: 'Shop B', mode: 'multi', count: 2 }
    ]);

    expect(res.summaryText).toContain('Shop A [ShopA]');
    expect(res.summaryText).toContain('Shop B [ShopB]');
  });

  it('sliceLiveVideoExcelSheetRows & scanLiveVideoFolder enforce [fromRow, toRow], protect header, deduplicate within range, and reject inverted ranges', () => {
    const videoDir = makeTempVideoDir([
      'N0001.mp4',
      'N0002.mp4',
      'N0003.mp4',
      'N0004.mp4',
      'N0005.mp4',
      'N0006.mp4'
    ]);
    const xlsxPath = writeTestXlsx(videoDir, 'range.xlsx', [
      {
        name: 'ShopA',
        rows: [
          ['SKU', 'Tiêu đề'], // row 1 (header)
          ['N0001', 'Dòng 2'], // row 2
          ['N0002', 'Dòng 3'], // row 3
          ['N0003', 'Dòng 4'], // row 4
          ['N0001', 'Dòng 5 trùng N0001'], // row 5 (same SKU as row 2)
          ['N0005', 'Dòng 6'], // row 6
          ['N0006', 'Dòng 7'] // row 7
        ]
      }
    ]);

    const wb = readLiveVideoExcelWorkbook(xlsxPath);
    expect(wb.ok).toBe(true);
    const sheetData = wb.bySheet.get('ShopA')!;
    expect(sheetData.allRows).toHaveLength(6);

    // fromRow: 2, toRow: 0 -> rows 2..7 (deduped N0001 at row 5)
    const from2 = sliceLiveVideoExcelSheetRows(sheetData, 2, 0);
    expect(from2.totalRowCount).toBe(6);
    expect(from2.rows.map((r) => r.rowNumber)).toEqual([2, 3, 4, 6, 7]);
    expect(from2.duplicateSkus).toEqual(['N0001']);

    // fromRow: 1, toRow: 0 -> header row 1 MUST NOT become data
    const from1 = sliceLiveVideoExcelSheetRows(sheetData, 1, 0);
    expect(from1.rows.map((r) => r.rowNumber)).toEqual([2, 3, 4, 6, 7]);

    // fromRow: 3, toRow: 5 -> header row 1 still recognized, only Excel rows 3..5 returned
    const range3to5 = sliceLiveVideoExcelSheetRows(sheetData, 3, 5);
    expect(range3to5.rows).toEqual([
      { rowNumber: 3, sku: 'N0002', title: 'Dòng 3' },
      { rowNumber: 4, sku: 'N0003', title: 'Dòng 4' },
      { rowNumber: 5, sku: 'N0001', title: 'Dòng 5 trùng N0001' }
    ]);
    expect(range3to5.duplicateSkus).toEqual([]);

    // Dedupe is scoped inside [fromRow, toRow]: N0001 at row 2 does NOT drop row 5 when fromRow=4
    const from4 = sliceLiveVideoExcelSheetRows(sheetData, 4, 0);
    expect(from4.rows.map((r) => `${r.rowNumber}:${r.sku}`)).toEqual([
      '4:N0003',
      '5:N0001',
      '6:N0005',
      '7:N0006'
    ]);
    expect(from4.duplicateSkus).toEqual([]);

    // scanLiveVideoFolder with valid range 3..5
    const scan35 = scanLiveVideoFolder({
      videoDirectory: videoDir,
      excelFilePath: xlsxPath,
      excelSheetName: 'ShopA',
      batchSize: 2,
      fromRow: 3,
      toRow: 5
    });
    expect(scan35.ok).toBe(true);
    expect(scan35.fromRow).toBe(3);
    expect(scan35.toRow).toBe(5);
    expect(scan35.files.map((f) => `${f.excelRow}:${f.code}`)).toEqual([
      '3:N0002',
      '4:N0003',
      '5:N0001'
    ]);
    expect(scan35.totalBatches).toBe(2);
    expect(scan35.excelSheetSummaries?.[0].totalRowCount).toBe(6);
    expect(scan35.excelSheetSummaries?.[0].rowCount).toBe(3);

    // Inverted range 6..3 rejected clearly
    expect(validateLiveVideoRowRange(6, 3).ok).toBe(false);
    const badScan = scanLiveVideoFolder({
      videoDirectory: videoDir,
      excelFilePath: xlsxPath,
      fromRow: 6,
      toRow: 3
    });
    expect(badScan.ok).toBe(false);
    expect(badScan.error).toContain('Dải dòng không hợp lệ');
    expect(badScan.excelSheets).toEqual(['ShopA']);
  });

  it('executeLiveVideoUploadMultiShop with fromRow=3, toRow=5, batchSize=2 only uploads rows 3..5 in 2 batches (2 multi + 1 single)', async () => {
    const videoDir = makeTempVideoDir([
      'N0001.mp4',
      'N0002.mp4',
      'N0003.mp4',
      'N0004.mp4',
      'N0005.mp4',
      'N0006.mp4'
    ]);
    const xlsxPath = writeTestXlsx(videoDir, 'range-run.xlsx', [
      {
        name: 'ShopA',
        rows: [
          ['SKU', 'Tiêu đề'], // row 1
          ['N0001', 'Bỏ qua dòng 2'], // row 2
          ['N0002', 'Đăng dòng 3'], // row 3
          ['N0003', 'Đăng dòng 4'], // row 4
          ['N0004', 'Đăng dòng 5'], // row 5
          ['N0005', 'Bỏ qua dòng 6'], // row 6
          ['N0006', 'Bỏ qua dòng 7'] // row 7
        ]
      }
    ]);

    const publishedCalls: Array<{ mode: string; count: number }> = [];
    const filledCaptions: string[] = [];
    const keywords: string[] = [];

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 15,
        targets: [
          { discoveredShopId: 1, rowKey: 'rk-a', shopId: 101, label: 'Shop A', sheet: 'ShopA' }
        ],
        videoDirectory: videoDir,
        excelFilePath: xlsxPath,
        batchSize: 2,
        fromRow: 3,
        toRow: 5,
        hashtags: '#range',
        useFirstProductNameAsTitle: false,
        autoChainBatches: true
      },
      openShop: async () => ({ ok: true, tabId: 'tab-r', sameTab: false, message: 'ok' }),
      createPageIo: () => ({
        io: createMockIo({
          selectProductsInModal: vi.fn(async (kw) => {
            keywords.push(kw);
            return { ok: true, selectedCount: 2, firstProductName: `IGNORED ${kw}` };
          }),
          fillCaption: vi.fn(async (caption) => {
            filledCaptions.push(caption);
            return { ok: true, captionApplied: caption };
          }),
          clickPublishAndWait: vi.fn(async (count, mode) => {
            publishedCalls.push({ mode, count });
            return { ok: true };
          })
        })
      }),
      closeOrReturnShop: async () => undefined,
      timings: { batchPauseMs: 0 }
    });

    expect(res.ok).toBe(true);
    expect(res.totalPublished).toBe(3);
    expect(res.shops[0].batchesRun).toBe(2);
    expect(keywords).toEqual(['N0002', 'N0003', 'N0004']);
    expect(filledCaptions).toEqual([
      'Đăng dòng 3 #range',
      'Đăng dòng 4 #range',
      'Đăng dòng 5 #range'
    ]);
    expect(publishedCalls).toEqual([
      { mode: 'multi', count: 2 },
      { mode: 'single', count: 1 }
    ]);
  });

  it('marks restricted shop (redirected / no dropzone on batch 1) without retrying later batches, closes tab cleanly, and continues to next shop', async () => {
    const videoDir = makeTempVideoDir([
      'N0001.mp4',
      'N0002.mp4',
      'N0003.mp4',
      'N0004.mp4',
      'N0005.mp4',
      'N0006.mp4'
    ]);
    const xlsxPath = writeTestXlsx(videoDir, 'restricted.xlsx', [
      {
        name: 'Shop1',
        rows: [
          ['SKU', 'Tiêu đề'],
          ['N0001', 'S1 V1'],
          ['N0002', 'S1 V2'],
          ['N0003', 'S1 V3'],
          ['N0004', 'S1 V4'],
          ['N0005', 'S1 V5'],
          ['N0006', 'S1 V6']
        ]
      },
      {
        name: 'Shop2',
        rows: [
          ['SKU', 'Tiêu đề'],
          ['N0001', 'S2 V1'],
          ['N0002', 'S2 V2']
        ]
      }
    ]);
    const onLog = vi.fn();
    const closeOrReturnShop = vi.fn(async () => undefined);
    const shop1Io = createMockIo({
      getUrl: vi.fn(() => 'https://banhang.shopee.vn/creator-center/insight/video'),
      waitForDropzone: vi.fn(async () => ({
        found: false,
        redirectedUrl: 'https://banhang.shopee.vn/creator-center/insight/video'
      }))
    });
    const shop2Io = createMockIo();

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 20,
        targets: [
          { discoveredShopId: 1, rowKey: 'rk-1', shopId: 201, label: 'Shop 1', sheet: 'Shop1' },
          { discoveredShopId: 2, rowKey: 'rk-2', shopId: 202, label: 'Shop 2', sheet: 'Shop2' }
        ],
        videoDirectory: videoDir,
        excelFilePath: xlsxPath,
        batchSize: 2,
        useFirstProductNameAsTitle: false,
        autoChainBatches: true
      },
      openShop: async (target) => ({
        ok: true,
        tabId: `tab-${target.rowKey}`,
        sameTab: false,
        message: 'ok'
      }),
      createPageIo: (_tabId, target) => ({
        io: target.rowKey === 'rk-1' ? shop1Io : shop2Io
      }),
      closeOrReturnShop,
      onLog,
      timings: { batchPauseMs: 0 }
    });

    // Shop 1: stopped right on batch 1 without trying batches 2 & 3
    expect(shop1Io.navigateToUploadPage).toHaveBeenCalledTimes(1);
    expect(shop1Io.waitForDropzone).toHaveBeenCalledTimes(1);
    expect(shop1Io.selectVideoFiles).toHaveBeenCalledTimes(0);
    expect(onLog).toHaveBeenCalledWith(
      'warn',
      'live-video',
      expect.stringMatching(/không upload được.*\/creator-center\/insight\/video/i)
    );
    expect(closeOrReturnShop).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-rk-1', keepForHuman: false })
    );

    expect(res.shops[0].status).toBe('restricted');
    expect(res.shops[0].stepLabel).toBe('Không upload được');
    expect(res.shops[0].failedVideos).toBe(0);
    expect(res.shops[0].batchesRun).toBe(0);
    expect(res.shops[0].errorLines).toHaveLength(1);

    expect(res.restrictedShops).toBe(1);
    expect(res.completedShops).toBe(1);
    expect(res.failedShops).toBe(0);
    expect(res.totalPublished).toBe(2);
    expect(res.ok).toBe(false);
    expect(res.shops[1].status).toBe('done');
    expect(res.summaryText).toContain('⊘ Shop 1');
    expect(res.summaryText).toContain('✓ Shop 2');
  });

  it('does not misclassify captcha/login redirect as restricted and preserves tab for human', async () => {
    const closeOrReturnShop = vi.fn(async () => undefined);
    const openShop = vi.fn(async (target: { rowKey: string }) => ({
      ok: true,
      tabId: `tab-${target.rowKey}`,
      sameTab: false,
      message: 'ok'
    }));
    const shop1Io = createMockIo({
      getUrl: vi.fn(() => 'https://banhang.shopee.vn/verify/captcha'),
      waitForDropzone: vi.fn(async () => false)
    });

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 21,
        targets: [
          { discoveredShopId: 1, rowKey: 'rk-cap', shopId: 301, label: 'Shop Captcha' },
          { discoveredShopId: 2, rowKey: 'rk-next', shopId: 302, label: 'Shop Next' }
        ],
        videoDirectory: 'C:\\videos',
        batchSize: 2,
        useFirstProductNameAsTitle: true,
        autoChainBatches: true
      },
      files: makeFileEntries(4),
      openShop,
      createPageIo: () => ({ io: shop1Io }),
      closeOrReturnShop,
      timings: { batchPauseMs: 0 }
    });

    expect(res.needsHuman).toBe(true);
    expect(res.restrictedShops).toBe(0);
    expect(res.shops[0].status).toBe('failed');
    expect(closeOrReturnShop).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-rk-cap', keepForHuman: true })
    );
    expect(openShop).toHaveBeenCalledTimes(1);
  });

  it('stops remaining batches and marks remaining files failed when dropzone disappears on batch 2 after batch 1 succeeded', async () => {
    let dzCalls = 0;
    const io = createMockIo({
      waitForDropzone: vi.fn(async () => {
        dzCalls += 1;
        return dzCalls === 1;
      })
    });

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 22,
        targets: [
          { discoveredShopId: 1, rowKey: 'rk-b2', shopId: 401, label: 'Shop Drop Batch 2' }
        ],
        videoDirectory: 'C:\\videos',
        batchSize: 2,
        useFirstProductNameAsTitle: true,
        autoChainBatches: true
      },
      files: makeFileEntries(6),
      openShop: async () => ({ ok: true, tabId: 'tab-b2', sameTab: false, message: 'ok' }),
      createPageIo: () => ({ io }),
      closeOrReturnShop: async () => undefined,
      timings: { batchPauseMs: 0 }
    });

    expect(io.navigateToUploadPage).toHaveBeenCalledTimes(2);
    expect(res.restrictedShops).toBe(0);
    expect(res.shops[0].status).toBe('done');
    expect(res.shops[0].publishedVideos).toBe(2);
    expect(res.shops[0].failedVideos).toBe(4);
  });

  it('marks Shop 1 restricted immediately when waitForDropzone returns locked: true and moves to Shop 2', async () => {
    const closeOrReturnShop = vi.fn(async () => undefined);
    const shop1Io = createMockIo({
      waitForDropzone: vi.fn(async () => ({
        found: false,
        locked: true,
        redirectedUrl: CREATOR_VIDEO_UPLOAD_URL,
        reason: 'nút "Chọn Video" bị vô hiệu hoá'
      }))
    });
    const shop2Io = createMockIo();

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 30,
        targets: [
          { discoveredShopId: 1, rowKey: 'rk-l1', shopId: 501, label: 'Shop Locked 1' },
          { discoveredShopId: 2, rowKey: 'rk-l2', shopId: 502, label: 'Shop OK 2' }
        ],
        videoDirectory: 'C:\\videos',
        batchSize: 2,
        useFirstProductNameAsTitle: true,
        autoChainBatches: true
      },
      files: makeFileEntries(6),
      openShop: async (target) => ({
        ok: true,
        tabId: `tab-${target.rowKey}`,
        sameTab: false,
        message: 'ok'
      }),
      createPageIo: (_tabId, target) => ({
        io: target.rowKey === 'rk-l1' ? shop1Io : shop2Io
      }),
      closeOrReturnShop,
      timings: { batchPauseMs: 0 }
    });

    expect(shop1Io.navigateToUploadPage).toHaveBeenCalledTimes(1);
    expect(shop1Io.selectVideoFiles).not.toHaveBeenCalled();
    expect(res.shops[0].status).toBe('restricted');
    expect(res.shops[0].batchesRun).toBe(0);
    expect(res.shops[0].failedVideos).toBe(0);
    expect(res.shops[0].summary).toContain('nút "Chọn Video" bị vô hiệu hoá');
    expect(closeOrReturnShop).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-rk-l1', keepForHuman: false })
    );
    expect(res.restrictedShops).toBe(1);
    expect(res.completedShops).toBe(1);
    expect(res.failedShops).toBe(0);
    expect(res.shops[1].status).toBe('done');
    expect(res.shops[1].publishedVideos).toBe(6);
  });

  it('marks Shop 1 restricted immediately when selectVideoFiles returns locked: true without retrying batches 2/3', async () => {
    const closeOrReturnShop = vi.fn(async () => undefined);
    const shop1Io = createMockIo({
      selectVideoFiles: vi.fn(async () => ({
        ok: false,
        locked: true,
        error: 'Shop đang bị Shopee khoá (không upload được video — không bấm được nút "Chọn Video").'
      }))
    });
    const shop2Io = createMockIo();

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 31,
        targets: [
          { discoveredShopId: 1, rowKey: 'rk-s1', shopId: 601, label: 'Shop Select Locked' },
          { discoveredShopId: 2, rowKey: 'rk-s2', shopId: 602, label: 'Shop Select OK' }
        ],
        videoDirectory: 'C:\\videos',
        batchSize: 2,
        useFirstProductNameAsTitle: true,
        autoChainBatches: true
      },
      files: makeFileEntries(6),
      openShop: async (target) => ({
        ok: true,
        tabId: `tab-${target.rowKey}`,
        sameTab: false,
        message: 'ok'
      }),
      createPageIo: (_tabId, target) => ({
        io: target.rowKey === 'rk-s1' ? shop1Io : shop2Io
      }),
      closeOrReturnShop,
      timings: { batchPauseMs: 0 }
    });

    expect(shop1Io.navigateToUploadPage).toHaveBeenCalledTimes(1);
    expect(shop1Io.selectVideoFiles).toHaveBeenCalledTimes(1);
    expect(res.shops[0].status).toBe('restricted');
    expect(res.shops[0].batchesRun).toBe(0);
    expect(res.shops[0].failedVideos).toBe(0);
    expect(closeOrReturnShop).toHaveBeenCalledWith(
      expect.objectContaining({ tabId: 'tab-rk-s1', keepForHuman: false })
    );
    expect(res.restrictedShops).toBe(1);
    expect(res.completedShops).toBe(1);
    expect(res.failedShops).toBe(0);
    expect(res.shops[1].status).toBe('done');
    expect(res.shops[1].publishedVideos).toBe(6);
  });
});

// ═════════════ Fake DOM & CDP tests for locked "Chọn Video" detection ═════════════

interface FakeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

interface FakeStyle {
  display?: string;
  visibility?: string;
  opacity?: string;
  pointerEvents?: string;
  cursor?: string;
}

interface FakeElSpec {
  tagName: string;
  className?: string;
  attrs?: Record<string, string | null>;
  disabled?: boolean;
  checked?: boolean;
  textContent?: string;
  outerHTML?: string;
  rect?: FakeRect;
  style?: FakeStyle;
  children?: FakeElSpec[];
  shadowChildren?: FakeElSpec[];
  hidden?: boolean;
}

interface FakeEl {
  tagName: string;
  className: string;
  disabled: boolean;
  checked: boolean;
  textContent: string;
  innerText: string;
  outerHTML: string;
  parentElement: FakeEl | null;
  children: FakeEl[];
  shadowRoot: {
    contains: (other: unknown) => boolean;
    querySelectorAll: (selector: string) => FakeEl[];
    querySelector: (selector: string) => FakeEl | null;
  } | null;
  getAttribute: (name: string) => string | null;
  getClientRects: () => FakeRect[];
  getBoundingClientRect: () => FakeRect;
  scrollIntoView: () => void;
  contains: (other: unknown) => boolean;
  closest: (selector: string) => FakeEl | null;
  querySelector: (selector: string) => FakeEl | null;
  querySelectorAll: (selector: string) => FakeEl[];
  _style: Required<FakeStyle>;
}

function matchesSimpleSelector(el: FakeEl, rawSel: string): boolean {
  const sel = rawSel.trim();
  if (!sel) return false;
  if (sel === '*') return true;
  let rest = sel;

  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest.startsWith('.')) {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m) return false;
      const cls = el.className.split(/\s+/).filter(Boolean);
      if (!cls.includes(m[1])) return false;
      rest = rest.slice(m[0].length);
      continue;
    }
    if (rest.startsWith('[')) {
      const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)"(\s+i)?)?\]/);
      if (!m) return false;
      const [, attrName, op, expected, caseInsensitive] = m;
      const val = el.getAttribute(attrName);
      if (!op) {
        if (val === null) return false;
      } else if (val === null) {
        return false;
      } else {
        const a = caseInsensitive ? val.toLowerCase() : val;
        const b = caseInsensitive ? expected.toLowerCase() : expected;
        if (op === '=' && a !== b) return false;
        if (op === '*=' && !a.includes(b)) return false;
      }
      rest = rest.slice(m[0].length);
      continue;
    }
    return false;
  }
  return true;
}

function matchesSelectorList(el: FakeEl, selectorList: string): boolean {
  return selectorList.split(',').some((part) => matchesSimpleSelector(el, part));
}

function buildFakeDom(
  roots: FakeElSpec[],
  opts: {
    href?: string;
    pathname?: string;
    readyState?: string;
    innerWidth?: number;
    hitTarget?: (cx: number, cy: number, all: FakeEl[]) => FakeEl | null;
  } = {}
) {
  const allEls: FakeEl[] = [];
  let scrollIntoViewCalls = 0;
  const docEl = { tagName: 'HTML', parentElement: null } as unknown as FakeEl;
  const bodyEl = { tagName: 'BODY', parentElement: docEl } as unknown as FakeEl;

  const makeEl = (spec: FakeElSpec, parent: FakeEl): FakeEl => {
    const attrs: Record<string, string | null> = { ...(spec.attrs ?? {}) };
    if (spec.className !== undefined && attrs.class === undefined) {
      attrs.class = spec.className;
    }
    const rect: FakeRect = spec.hidden
      ? { left: 0, top: 0, width: 0, height: 0 }
      : spec.rect ?? { left: 100, top: 200, width: 140, height: 40 };
    const style: Required<FakeStyle> = {
      display: spec.hidden ? 'none' : spec.style?.display ?? 'block',
      visibility: spec.style?.visibility ?? 'visible',
      opacity: spec.style?.opacity ?? '1',
      pointerEvents: spec.style?.pointerEvents ?? 'auto',
      cursor: spec.style?.cursor ?? 'pointer'
    };

    const el: FakeEl = {
      tagName: spec.tagName.toUpperCase(),
      className: spec.className ?? '',
      disabled: Boolean(spec.disabled),
      checked: Boolean(spec.checked),
      textContent: spec.textContent ?? '',
      innerText: spec.textContent ?? '',
      outerHTML: spec.outerHTML ?? '',
      parentElement: parent,
      children: [],
      shadowRoot: null,
      _style: style,
      getAttribute: (name: string) => {
        if (name === 'class') return el.className || null;
        if (name === 'disabled') {
          if (Object.prototype.hasOwnProperty.call(attrs, 'disabled')) return attrs.disabled;
          return spec.disabled ? '' : null;
        }
        return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
      },
      getClientRects: () => (spec.hidden || rect.width === 0 || rect.height === 0 ? [] : [rect]),
      getBoundingClientRect: () => rect,
      scrollIntoView: () => {
        scrollIntoViewCalls += 1;
      },
      contains: (other: unknown) => {
        let cur = other as FakeEl | null;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest: (selector: string) => {
        let cur: FakeEl | null = el;
        while (cur && cur !== bodyEl && cur !== docEl) {
          if (matchesSelectorList(cur, selector)) return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelectorAll: (selector: string) => {
        const out: FakeEl[] = [];
        const walk = (node: FakeEl) => {
          for (const ch of node.children) {
            if (matchesSelectorList(ch, selector)) out.push(ch);
            walk(ch);
          }
        };
        walk(el);
        return out;
      },
      querySelector: (selector: string) => el.querySelectorAll(selector)[0] ?? null
    };

    allEls.push(el);
    if (spec.children) {
      el.children = spec.children.map((c) => makeEl(c, el));
      if (!spec.textContent) {
        el.textContent = el.children.map((c) => c.textContent).join(' ');
        el.innerText = el.textContent;
      }
    }
    if (spec.shadowChildren) {
      const sChildren = spec.shadowChildren.map((c) => makeEl(c, el));
      const collectShadow = (nodes: FakeEl[], selector: string): FakeEl[] => {
        const out: FakeEl[] = [];
        for (const ch of nodes) {
          if (matchesSelectorList(ch, selector)) out.push(ch);
          out.push(...collectShadow(ch.children, selector));
        }
        return out;
      };
      el.shadowRoot = {
        contains: (other: unknown) => {
          let cur = other as FakeEl | null;
          while (cur && cur !== el) {
            if (sChildren.includes(cur)) return true;
            cur = cur.parentElement;
          }
          return false;
        },
        querySelectorAll: (selector: string) => collectShadow(sChildren, selector),
        querySelector: (selector: string) => collectShadow(sChildren, selector)[0] ?? null
      };
      if (!spec.textContent && !spec.children) {
        el.textContent = sChildren.map((c) => c.textContent).join(' ');
        el.innerText = el.textContent;
      }
    }
    if (!el.outerHTML) {
      const tag = el.tagName.toLowerCase();
      const cls = el.className ? ` class="${el.className}"` : '';
      const inner = el.children.length > 0 ? el.children.map((c) => c.outerHTML).join('') : el.textContent;
      el.outerHTML = `<${tag}${cls}>${inner}</${tag}>`;
    }
    return el;
  };

  const rootEls = roots.map((r) => makeEl(r, bodyEl));
  Object.assign(bodyEl, {
    children: rootEls,
    textContent: rootEls.map((r) => r.textContent).join(' '),
    innerText: rootEls.map((r) => r.innerText || r.textContent).join(' '),
    contains: (other: unknown) => {
      let cur = other as FakeEl | null;
      while (cur) {
        if (cur === bodyEl) return true;
        cur = cur.parentElement;
      }
      return false;
    },
    querySelectorAll: (selector: string) => allEls.filter((el) => matchesSelectorList(el, selector)),
    querySelector: (selector: string) => allEls.find((el) => matchesSelectorList(el, selector)) ?? null
  });
  const document = {
    readyState: opts.readyState ?? 'complete',
    documentElement: docEl,
    body: bodyEl,
    querySelectorAll: (selector: string) => allEls.filter((el) => matchesSelectorList(el, selector)),
    querySelector: (selector: string) => allEls.find((el) => matchesSelectorList(el, selector)) ?? null,
    elementFromPoint: (cx: number, cy: number) =>
      opts.hitTarget ? opts.hitTarget(cx, cy, allEls) : rootEls[0] ?? null
  };
  const window = {
    innerWidth: opts.innerWidth ?? 1280,
    location: {
      href: opts.href ?? CREATOR_VIDEO_UPLOAD_URL,
      pathname: opts.pathname ?? '/creator-center/video-upload/upload'
    }
  };
  const getComputedStyle = (el: FakeEl) =>
    el?._style ?? {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: 'auto',
      cursor: 'pointer'
    };

  return { window, document, getComputedStyle, allEls, getScrollCalls: () => scrollIntoViewCalls };
}

function runDomScriptWithMeta<T>(
  script: string,
  roots: FakeElSpec[],
  opts: Parameters<typeof buildFakeDom>[1] = {}
): { result: T; scrollCalls: number } {
  const ctx = buildFakeDom(roots, opts);
  const result = vm.runInNewContext(script, {
    window: ctx.window,
    document: ctx.document,
    getComputedStyle: ctx.getComputedStyle
  }) as T;
  return { result, scrollCalls: ctx.getScrollCalls() };
}

function runDomScript<T>(script: string, roots: FakeElSpec[], opts: Parameters<typeof buildFakeDom>[1] = {}): T {
  const ctx = buildFakeDom(roots, opts);
  return vm.runInNewContext(script, {
    window: ctx.window,
    document: ctx.document,
    getComputedStyle: ctx.getComputedStyle
  }) as T;
}

describe('SCRIPT_CHECK_DROPZONE & SCRIPT_INSPECT_CHOOSE_VIDEO_BTN', () => {
  it('detects enabled "Chọn Video" button as found & ready', () => {
    const dom: FakeElSpec[] = [
      { tagName: 'button', className: 'eds-button eds-button--primary', textContent: 'Chọn Video' },
      { tagName: 'input', attrs: { type: 'file', accept: 'video/mp4' }, hidden: true }
    ];
    expect(runDomScript(SCRIPT_CHECK_DROPZONE, dom)).toMatchObject({ found: true, locked: false });
    expect(runDomScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, dom)).toMatchObject({
      status: 'ready',
      rect: { left: 100, top: 200, width: 140, height: 40 }
    });
  });

  it('detects <button disabled>Chọn Video</button> as locked even when hidden <input type="file"> is enabled', () => {
    const dom: FakeElSpec[] = [
      { tagName: 'button', textContent: 'Chọn Video', disabled: true },
      { tagName: 'input', attrs: { type: 'file', accept: 'video/mp4' }, hidden: true }
    ];
    expect(runDomScript(SCRIPT_CHECK_DROPZONE, dom)).toMatchObject({ found: false, locked: true });
    expect(runDomScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, dom)).toMatchObject({ status: 'locked' });
  });

  it('detects disabled classes, ancestor wrapper disabled class, cursor not-allowed, pointer-events none, and opacity 0.5', () => {
    const cases: Array<{ label: string; dom: FakeElSpec[] }> = [
      {
        label: '.eds-button--disabled',
        dom: [{ tagName: 'button', className: 'eds-button eds-button--disabled', textContent: 'Chọn Video' }]
      },
      {
        label: '.is-disabled',
        dom: [{ tagName: 'button', className: 'upload-btn is-disabled', textContent: 'Chọn Video' }]
      },
      {
        label: 'wrapper .eds-upload--disabled',
        dom: [
          {
            tagName: 'div',
            className: 'eds-upload eds-upload--disabled',
            rect: { left: 80, top: 180, width: 420, height: 220 },
            children: [{ tagName: 'button', textContent: 'Chọn Video' }]
          }
        ]
      },
      {
        label: 'cursor: not-allowed',
        dom: [{ tagName: 'button', textContent: 'Chọn Video', style: { cursor: 'not-allowed' } }]
      },
      {
        label: 'pointer-events: none',
        dom: [{ tagName: 'button', textContent: 'Chọn Video', style: { pointerEvents: 'none' } }]
      },
      {
        label: 'opacity: 0.5',
        dom: [{ tagName: 'button', textContent: 'Chọn Video', style: { opacity: '0.5' } }]
      }
    ];

    for (const tc of cases) {
      expect(runDomScript(SCRIPT_CHECK_DROPZONE, tc.dom), tc.label).toMatchObject({
        found: false,
        locked: true
      });
      expect(runDomScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, tc.dom), tc.label).toMatchObject({
        status: 'locked'
      });
    }
  });

  it('supports non-button <div class="_hash_">Chọn Video</div> when enabled and when dimmed/locked', () => {
    const enabledDiv: FakeElSpec[] = [
      {
        tagName: 'div',
        className: '_hash_',
        rect: { left: 100, top: 200, width: 120, height: 36 },
        children: [
          {
            tagName: 'span',
            className: '_label_',
            rect: { left: 110, top: 208, width: 100, height: 20 },
            textContent: 'Chọn Video'
          }
        ]
      }
    ];
    expect(runDomScript(SCRIPT_CHECK_DROPZONE, enabledDiv)).toMatchObject({ found: true, locked: false });
    expect(runDomScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, enabledDiv)).toMatchObject({
      status: 'ready',
      rect: { width: 120, height: 36 }
    });

    const lockedDiv: FakeElSpec[] = [
      {
        tagName: 'div',
        className: '_hash_',
        style: { opacity: '0.45' },
        rect: { left: 100, top: 200, width: 120, height: 36 },
        textContent: 'Chọn Video'
      }
    ];
    expect(runDomScript(SCRIPT_CHECK_DROPZONE, lockedDiv)).toMatchObject({ found: false, locked: true });
    expect(runDomScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, lockedDiv)).toMatchObject({ status: 'locked' });
  });

  it('does not false-positive on Tailwind disabled:opacity-50 disabled:cursor-not-allowed on an enabled button', () => {
    const dom: FakeElSpec[] = [
      {
        tagName: 'button',
        className: 'px-4 py-2 disabled:opacity-50 disabled:cursor-not-allowed',
        textContent: 'Chọn Video'
      }
    ];
    expect(runDomScript(SCRIPT_CHECK_DROPZONE, dom)).toMatchObject({ found: true, locked: false });
    expect(runDomScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, dom)).toMatchObject({ status: 'ready' });
  });

  it('marks locked: true when button looks enabled but all video file inputs are disabled', () => {
    const dom: FakeElSpec[] = [
      { tagName: 'button', textContent: 'Chọn Video' },
      { tagName: 'input', attrs: { type: 'file', accept: 'video/mp4' }, disabled: true, hidden: true },
      { tagName: 'input', attrs: { type: 'file', accept: 'image/png' }, disabled: false, hidden: true }
    ];
    expect(runDomScript(SCRIPT_CHECK_DROPZONE, dom)).toMatchObject({ found: false, locked: true });
    expect(runDomScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, dom)).toMatchObject({ status: 'locked' });
  });
});

let nextMockWcId = 9000;

function createMockWebContents(opts: {
  url?: string;
  isLoading?: () => boolean;
  executeJavaScript?: (script: string) => Promise<unknown>;
  sendCommand?: (method: string, params?: Record<string, unknown>, dbg?: EventEmitter) => Promise<unknown>;
}) {
  const wcEmitter = new EventEmitter();
  const dbgEmitter = new EventEmitter();
  const commands: Array<{ method: string; params?: Record<string, unknown> }> = [];
  let attached = false;
  let currentUrl = opts.url ?? CREATOR_VIDEO_UPLOAD_URL;

  const dbg = Object.assign(dbgEmitter, {
    isAttached: () => attached,
    attach: () => {
      attached = true;
    },
    detach: () => {
      attached = false;
    },
    sendCommand: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      commands.push({ method, params });
      if (opts.sendCommand) {
        return opts.sendCommand(method, params, dbgEmitter);
      }
      return {};
    })
  });

  const wc = Object.assign(wcEmitter, {
    id: nextMockWcId++,
    isDestroyed: () => false,
    isLoading: opts.isLoading ?? (() => false),
    getURL: () => currentUrl,
    setURL: (u: string) => {
      currentUrl = u;
    },
    debugger: dbg,
    executeJavaScript: vi.fn(async (script: string) =>
      opts.executeJavaScript ? opts.executeJavaScript(script) : null
    )
  });

  return { wc: wc as unknown as WebContents, dbg: dbgEmitter, commands };
}

describe('selectCreatorVideoFilesViaCdp & createWebContentsLiveVideoPageIo', () => {
  it('calls Page.enable before Page.setInterceptFileChooserDialog and uploads via Page.fileChooserOpened', async () => {
    const { wc, commands } = createMockWebContents({
      executeJavaScript: async (script) => {
        if (script === SCRIPT_INSPECT_CHOOSE_VIDEO_BTN) {
          return {
            status: 'ready',
            rect: { left: 100, top: 200, width: 140, height: 40 },
            modalCloseRect: null
          };
        }
        return null;
      },
      sendCommand: async (method, params, dbg) => {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          dbg?.emit('message', {}, 'Page.fileChooserOpened', { backendNodeId: 777 });
        }
        return {};
      }
    });

    const files = ['C:\\videos\\N0001.mp4', 'C:\\videos\\N0002.mp4'];
    const res = await selectCreatorVideoFilesViaCdp(wc, files, 2_000);
    expect(res).toEqual({ ok: true, method: 'fileChooser' });

    const methods = commands.map((c) => c.method);
    const pageEnableIdx = methods.indexOf('Page.enable');
    const interceptEnableIdx = commands.findIndex(
      (c) => c.method === 'Page.setInterceptFileChooserDialog' && c.params?.enabled === true
    );
    expect(pageEnableIdx).toBeGreaterThanOrEqual(0);
    expect(interceptEnableIdx).toBeGreaterThan(pageEnableIdx);

    expect(commands).toContainEqual({
      method: 'DOM.setFileInputFiles',
      params: { backendNodeId: 777, files }
    });
    expect(commands).toContainEqual({
      method: 'Page.setInterceptFileChooserDialog',
      params: { enabled: false }
    });
  });

  it('returns locked: true after 2 failed chooser clicks and never falls back to DOM.setFileInputFiles/Runtime.evaluate/DOM.getDocument', async () => {
    let mouseReleasedCount = 0;
    const { wc, commands } = createMockWebContents({
      executeJavaScript: async (script) => {
        if (script === SCRIPT_INSPECT_CHOOSE_VIDEO_BTN) {
          return {
            status: 'ready',
            rect: { left: 100, top: 200, width: 140, height: 40 },
            modalCloseRect: null
          };
        }
        return null;
      },
      sendCommand: async (method, params) => {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          mouseReleasedCount += 1;
        }
        return {};
      }
    });

    const res = await selectCreatorVideoFilesViaCdp(wc, ['C:\\videos\\N0001.mp4'], 1_000);
    expect(res.ok).toBe(false);
    expect(res.locked).toBe(true);
    expect(mouseReleasedCount).toBe(2);

    const methods = commands.map((c) => c.method);
    expect(methods).not.toContain('DOM.setFileInputFiles');
    expect(methods).not.toContain('Runtime.evaluate');
    expect(methods).not.toContain('DOM.getDocument');
  });

  it('waitForDropzone returns locked: true early after 5 settled ticks, and returns found: true if unlocked on tick 3', async () => {
    const mockTabManager = {
      waitForTabFinishLoad: vi.fn(async () => undefined)
    } as never;

    // 5 consecutive locked ticks when readyState === 'complete' and !isLoading()
    let lockedChecks = 0;
    const lockedWc = createMockWebContents({
      executeJavaScript: async () => {
        lockedChecks += 1;
        return {
          found: false,
          locked: true,
          onUploadRoute: true,
          readyState: 'complete',
          pathname: '/creator-center/video-upload/upload',
          reason: 'nút "Chọn Video" bị vô hiệu hoá'
        };
      }
    });
    const lockedIo = createWebContentsLiveVideoPageIo(lockedWc.wc, mockTabManager, 't-1', {
      pollMs: 5
    });
    const started = Date.now();
    const lockedRes = await lockedIo.waitForDropzone(30_000);
    const elapsed = Date.now() - started;
    expect(lockedRes).toEqual({
      found: false,
      locked: true,
      redirectedUrl: CREATOR_VIDEO_UPLOAD_URL,
      reason: 'nút "Chọn Video" bị vô hiệu hoá'
    });
    expect(lockedChecks).toBe(5);
    expect(elapsed).toBeLessThan(2_000);

    // Locked on ticks 1 & 2, unlocked on tick 3 -> found: true
    let unlockChecks = 0;
    const unlockWc = createMockWebContents({
      executeJavaScript: async () => {
        unlockChecks += 1;
        if (unlockChecks < 3) {
          return {
            found: false,
            locked: true,
            onUploadRoute: true,
            readyState: 'complete',
            pathname: '/creator-center/video-upload/upload',
            reason: 'đang khởi tạo'
          };
        }
        return {
          found: true,
          locked: false,
          onUploadRoute: true,
          readyState: 'complete',
          pathname: '/creator-center/video-upload/upload'
        };
      }
    });
    const unlockIo = createWebContentsLiveVideoPageIo(unlockWc.wc, mockTabManager, 't-2', {
      pollMs: 5
    });
    const unlockRes = await unlockIo.waitForDropzone(30_000);
    expect(unlockRes).toEqual({ found: true });
    expect(unlockChecks).toBe(3);
  });

  it('openMultiRowDetail polls until "Thêm tiêu đề" appears on attempt 3 and opens detail', async () => {
    const mockTabManager = {
      waitForTabFinishLoad: vi.fn(async () => undefined)
    } as never;
    let findCalls = 0;
    const { wc, commands } = createMockWebContents({
      executeJavaScript: async (script) => {
        if (script.includes('Không tìm thấy link "Thêm tiêu đề"')) {
          findCalls += 1;
          if (findCalls < 3) {
            return {
              ok: false,
              reason: 'Không tìm thấy link "Thêm tiêu đề" ở cột Thao tác.'
            };
          }
          return {
            ok: true,
            rect: { left: 900, top: 320, width: 88, height: 22 }
          };
        }
        return true;
      }
    });

    const io = createWebContentsLiveVideoPageIo(wc, mockTabManager, 't-detail', {
      detailWaitMs: 3_000
    });
    const res = await io.openMultiRowDetail('N0001.mp4');
    expect(res).toEqual({ ok: true });
    expect(findCalls).toBe(3);
    expect(
      commands.some((c) => c.method === 'Input.dispatchMouseEvent' && c.params?.type === 'mouseReleased')
    ).toBe(true);
  });
});

describe('Multi-upload table detail link, delete button, and upload view readiness', () => {
  const make4RowDivTable = (): FakeElSpec[] => {
    const rows: FakeElSpec[] = ['N0001.mp4', 'N0002.mp4', 'N0003.mp4', 'N0004.mp4'].map(
      (name, idx) => ({
        tagName: 'tr',
        rect: { left: 0, top: 100 + idx * 80, width: 1000, height: 70 },
        children: [
          {
            tagName: 'td',
            rect: { left: 0, top: 100 + idx * 80, width: 320, height: 70 },
            textContent: `${name} Thời lượng 00:15`
          },
          {
            tagName: 'td',
            rect: { left: 320, top: 100 + idx * 80, width: 220, height: 70 },
            children: [
              { tagName: 'span', textContent: '0' },
              {
                tagName: 'div',
                rect: { left: 360, top: 120 + idx * 80, width: 50, height: 20 },
                textContent: 'Thêm'
              }
            ]
          },
          {
            tagName: 'td',
            rect: { left: 820, top: 100 + idx * 80, width: 180, height: 70 },
            children: [
              {
                tagName: 'div',
                rect: { left: 840, top: 110 + idx * 80, width: 96, height: 22 },
                textContent: idx === 1 ? 'Thêm\u200b tiêu đề' : 'Thêm tiêu đề'
              },
              {
                tagName: 'div',
                rect: { left: 840, top: 138 + idx * 80, width: 42, height: 20 },
                textContent: 'Xóa'
              }
            ]
          }
        ]
      })
    );
    return [
      {
        tagName: 'div',
        className: 'eds-table',
        rect: { left: 0, top: 60, width: 1000, height: 400 },
        children: [
          {
            tagName: 'table',
            className: 'eds-table__body',
            rect: { left: 0, top: 100, width: 1000, height: 320 },
            children: [
              {
                tagName: 'tbody',
                rect: { left: 0, top: 100, width: 1000, height: 320 },
                children: rows
              }
            ]
          }
        ]
      }
    ];
  };

  it('finds exact <div>Thêm tiêu đề</div> and <div>Xóa</div> rects in 4-row table without hitting "0 Thêm" or parent <td>', () => {
    const dom = make4RowDivTable();
    const detail = runDomScript<{ ok: boolean; rect: FakeRect }>(
      buildScriptFindMultiRowDetailLink('N0002.mp4'),
      dom
    );
    expect(detail).toEqual({
      ok: true,
      rect: { left: 840, top: 190, width: 96, height: 22 }
    });

    const del = runDomScript<FakeRect | null>(buildScriptFindMultiRowDeleteBtn('N0003.mp4'), dom);
    expect(del).toEqual({ left: 840, top: 298, width: 42, height: 20 });

    const viewState = runDomScript<{
      view: string;
      ready: boolean;
      rowCount: number;
      failedFiles: Array<{ fileName: string; reason: string }>;
    }>(buildScriptInspectUploadView(['N0001.mp4', 'N0002.mp4', 'N0003.mp4', 'N0004.mp4']), dom);
    expect(viewState).toMatchObject({
      view: 'multi',
      ready: true,
      rowCount: 4,
      failedFiles: []
    });
  });

  it('handles split eds-table with fixed-right tbody when main tbody action cell is visibility:hidden', () => {
    const dom: FakeElSpec[] = [
      {
        tagName: 'div',
        className: 'eds-table',
        rect: { left: 0, top: 0, width: 1100, height: 300 },
        children: [
          {
            tagName: 'div',
            className: 'eds-table__body-wrapper',
            rect: { left: 0, top: 0, width: 1100, height: 300 },
            children: [
              {
                tagName: 'table',
                className: 'eds-table__body',
                rect: { left: 0, top: 0, width: 1100, height: 200 },
                children: [
                  {
                    tagName: 'tbody',
                    rect: { left: 0, top: 0, width: 1100, height: 200 },
                    children: [
                      {
                        tagName: 'tr',
                        rect: { left: 0, top: 40, width: 1100, height: 70 },
                        children: [
                          { tagName: 'td', textContent: 'N0001.mp4 00:20' },
                          {
                            tagName: 'td',
                            style: { visibility: 'hidden' },
                            rect: { left: 900, top: 40, width: 160, height: 70 },
                            children: [
                              {
                                tagName: 'div',
                                rect: { left: 910, top: 50, width: 92, height: 22 },
                                textContent: 'Thêm tiêu đề'
                              }
                            ]
                          }
                        ]
                      },
                      {
                        tagName: 'tr',
                        rect: { left: 0, top: 110, width: 1100, height: 70 },
                        children: [
                          { tagName: 'td', textContent: 'N0002.mp4 00:25' },
                          {
                            tagName: 'td',
                            style: { visibility: 'hidden' },
                            rect: { left: 900, top: 110, width: 160, height: 70 },
                            children: [
                              {
                                tagName: 'div',
                                rect: { left: 910, top: 120, width: 92, height: 22 },
                                textContent: 'Thêm tiêu đề'
                              }
                            ]
                          }
                        ]
                      }
                    ]
                  }
                ]
              }
            ]
          },
          {
            tagName: 'div',
            className: 'eds-table__fixed-right',
            rect: { left: 900, top: 0, width: 200, height: 300 },
            children: [
              {
                tagName: 'table',
                className: 'eds-table__body',
                rect: { left: 900, top: 0, width: 200, height: 200 },
                children: [
                  {
                    tagName: 'tbody',
                    rect: { left: 900, top: 0, width: 200, height: 200 },
                    children: [
                      {
                        tagName: 'tr',
                        rect: { left: 900, top: 40, width: 200, height: 70 },
                        children: [
                          {
                            tagName: 'td',
                            rect: { left: 900, top: 40, width: 200, height: 70 },
                            children: [
                              {
                                tagName: 'div',
                                rect: { left: 920, top: 48, width: 98, height: 24 },
                                textContent: 'Thêm tiêu đề'
                              },
                              {
                                tagName: 'div',
                                rect: { left: 920, top: 76, width: 44, height: 20 },
                                textContent: 'Xóa'
                              }
                            ]
                          }
                        ]
                      },
                      {
                        tagName: 'tr',
                        rect: { left: 900, top: 110, width: 200, height: 70 },
                        children: [
                          {
                            tagName: 'td',
                            rect: { left: 900, top: 110, width: 200, height: 70 },
                            children: [
                              {
                                tagName: 'div',
                                rect: { left: 920, top: 118, width: 98, height: 24 },
                                textContent: 'Thêm tiêu đề'
                              },
                              {
                                tagName: 'div',
                                rect: { left: 920, top: 146, width: 44, height: 20 },
                                textContent: 'Xóa'
                              }
                            ]
                          }
                        ]
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      }
    ];

    const detail = runDomScript<{ ok: boolean; rect: FakeRect }>(
      buildScriptFindMultiRowDetailLink('N0002.mp4'),
      dom
    );
    expect(detail).toEqual({
      ok: true,
      rect: { left: 920, top: 118, width: 98, height: 24 }
    });

    const viewState = runDomScript<{ view: string; ready: boolean; rowCount: number }>(
      buildScriptInspectUploadView(['N0001.mp4', 'N0002.mp4']),
      dom
    );
    expect(viewState).toMatchObject({ view: 'multi', ready: true, rowCount: 2 });
  });

  it('finds "Thêm tiêu đề" (span and div) even when action column is not the last <td>', () => {
    const dom: FakeElSpec[] = [
      {
        tagName: 'table',
        children: [
          {
            tagName: 'tbody',
            children: [
              {
                tagName: 'tr',
                children: [
                  { tagName: 'td', textContent: 'N0001.mp4' },
                  {
                    tagName: 'td',
                    children: [
                      {
                        tagName: 'span',
                        rect: { left: 600, top: 110, width: 94, height: 20 },
                        textContent: 'Thêm tiêu đề'
                      }
                    ]
                  },
                  { tagName: 'td', textContent: 'Ghi chú phụ' }
                ]
              },
              {
                tagName: 'tr',
                children: [
                  { tagName: 'td', textContent: 'N0002.mp4' },
                  {
                    tagName: 'td',
                    children: [
                      {
                        tagName: 'div',
                        rect: { left: 600, top: 190, width: 96, height: 22 },
                        textContent: 'Thêm tiêu đề'
                      }
                    ]
                  },
                  { tagName: 'td', textContent: 'Ghi chú phụ' }
                ]
              }
            ]
          }
        ]
      }
    ];

    expect(runDomScript(buildScriptFindMultiRowDetailLink('N0001.mp4'), dom)).toEqual({
      ok: true,
      rect: { left: 600, top: 110, width: 94, height: 20 }
    });
    expect(runDomScript(buildScriptFindMultiRowDetailLink('N0002.mp4'), dom)).toEqual({
      ok: true,
      rect: { left: 600, top: 190, width: 96, height: 22 }
    });
  });

  it('buildScriptInspectUploadView waits on 100% or missing detail action, and succeeds when 1 row failed with retry while others have detail action', () => {
    const uploading100: FakeElSpec[] = [
      { tagName: 'div', textContent: 'Tải video lên Sản phẩm liên quan Thời gian đăng bài' },
      {
        tagName: 'table',
        children: [
          {
            tagName: 'tbody',
            children: [
              {
                tagName: 'tr',
                children: [
                  { tagName: 'td', textContent: 'N0001.mp4 100%' },
                  { tagName: 'td', textContent: 'Đang chờ' }
                ]
              }
            ]
          }
        ]
      }
    ];
    expect(runDomScript(buildScriptInspectUploadView(['N0001.mp4']), uploading100)).toMatchObject({
      view: 'multi',
      ready: false
    });

    const missingAction: FakeElSpec[] = [
      { tagName: 'div', textContent: 'Tải video lên Sản phẩm liên quan Thời gian đăng bài' },
      {
        tagName: 'table',
        children: [
          {
            tagName: 'tbody',
            children: [
              {
                tagName: 'tr',
                children: [
                  { tagName: 'td', textContent: 'N0001.mp4 00:15' },
                  { tagName: 'td', textContent: '0 Thêm' }
                ]
              }
            ]
          }
        ]
      }
    ];
    expect(runDomScript(buildScriptInspectUploadView(['N0001.mp4']), missingAction)).toMatchObject({
      view: 'multi',
      ready: false
    });

    const oneFailedThreeReady: FakeElSpec[] = [
      {
        tagName: 'table',
        children: [
          {
            tagName: 'tbody',
            children: ['N0001.mp4', 'N0002.mp4', 'N0003.mp4', 'N0004.mp4'].map((name, idx) =>
              idx === 1
                ? {
                    tagName: 'tr',
                    children: [
                      { tagName: 'td', textContent: `${name} Tải thất bại` },
                      {
                        tagName: 'td',
                        children: [{ tagName: 'div', textContent: 'Thử lại' }]
                      }
                    ]
                  }
                : {
                    tagName: 'tr',
                    children: [
                      { tagName: 'td', textContent: `${name} 00:12` },
                      {
                        tagName: 'td',
                        children: [{ tagName: 'div', textContent: 'Thêm tiêu đề' }]
                      }
                    ]
                  }
            )
          }
        ]
      }
    ];
    const mixedRes = runDomScript<{
      view: string;
      ready: boolean;
      rowCount: number;
      failedFiles: Array<{ fileName: string; reason: string }>;
    }>(buildScriptInspectUploadView(['N0001.mp4', 'N0002.mp4', 'N0003.mp4', 'N0004.mp4']), oneFailedThreeReady);
    expect(mixedRes.view).toBe('multi');
    expect(mixedRes.ready).toBe(true);
    expect(mixedRes.rowCount).toBe(4);
    expect(mixedRes.failedFiles).toHaveLength(1);
    expect(mixedRes.failedFiles[0].fileName).toBe('N0002.mp4');
  });

  it('does not treat disabled="false" attribute as disabled', () => {
    const dom: FakeElSpec[] = [
      {
        tagName: 'div',
        attrs: { role: 'button', disabled: 'false' },
        textContent: 'Chọn Video'
      }
    ];
    expect(runDomScript(SCRIPT_CHECK_DROPZONE, dom)).toMatchObject({ found: true, locked: false });
    expect(runDomScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, dom)).toMatchObject({ status: 'ready' });
  });

  it('traverses open shadowRoot in _pickInnermostAction to find <eds-link> "Thêm tiêu đề"', () => {
    const dom: FakeElSpec[] = [
      {
        tagName: 'table',
        children: [
          {
            tagName: 'tbody',
            children: [
              {
                tagName: 'tr',
                children: [
                  { tagName: 'td', textContent: 'N0001.mp4 00:15' },
                  {
                    tagName: 'td',
                    rect: { left: 820, top: 100, width: 180, height: 60 },
                    children: [
                      {
                        tagName: 'eds-link',
                        rect: { left: 830, top: 110, width: 120, height: 30 },
                        shadowChildren: [
                          {
                            tagName: 'div',
                            rect: { left: 835, top: 114, width: 92, height: 22 },
                            textContent: 'Thêm tiêu đề'
                          }
                        ]
                      }
                    ]
                  }
                ]
              }
            ]
          }
        ]
      }
    ];
    const res = runDomScript<{ ok: boolean; rect: FakeRect }>(
      buildScriptFindMultiRowDetailLink('N0001.mp4'),
      dom
    );
    expect(res).toEqual({
      ok: true,
      rect: { left: 835, top: 114, width: 92, height: 22 }
    });
  });

  it('returns sanitized debugHtml (strips svg, max 320 chars) and logs it from runLiveVideoUploadForShop when detail link is missing', async () => {
    const longFiller = 'x'.repeat(380);
    const dom: FakeElSpec[] = [
      {
        tagName: 'table',
        children: [
          {
            tagName: 'tbody',
            children: [
              {
                tagName: 'tr',
                children: [
                  { tagName: 'td', textContent: 'N0001.mp4' },
                  {
                    tagName: 'td',
                    outerHTML: `<td><button><svg><path d="M0 0h10v10z"/></svg>Chi tiết ${longFiller}</button></td>`,
                    textContent: `Chi tiết ${longFiller}`
                  }
                ]
              }
            ]
          }
        ]
      }
    ];
    const found = runDomScript<{ ok: boolean; reason: string; debugHtml?: string }>(
      buildScriptFindMultiRowDetailLink('N0001.mp4'),
      dom
    );
    expect(found.ok).toBe(false);
    expect(found.debugHtml).toBeTruthy();
    expect(found.debugHtml).toContain('<svg/>');
    expect(found.debugHtml).not.toContain('<path');
    expect(found.debugHtml!.length).toBeLessThanOrEqual(320);

    const onLog = vi.fn();
    const io = createMockIo({
      waitForUploadViewReady: vi.fn(async () => ({
        ok: true,
        mode: 'multi' as const,
        failedFiles: []
      })),
      openMultiRowDetail: vi.fn(async () => ({
        ok: false,
        reason: found.reason,
        debugHtml: found.debugHtml
      }))
    });

    await runLiveVideoUploadForShop({
      target: { discoveredShopId: 1, rowKey: 'rk-dbg', shopId: 901, label: 'Shop Debug' },
      files: makeFileEntries(1),
      useFirstProductNameAsTitle: false,
      autoChainBatches: false,
      io,
      onLog,
      timings: { batchPauseMs: 0 }
    });

    expect(onLog).toHaveBeenCalledWith(
      'warn',
      'live-video',
      expect.stringContaining('[HTML cột Thao tác N0001.mp4]')
    );
    expect(onLog).toHaveBeenCalledWith(
      'warn',
      'live-video',
      expect.stringContaining('<svg/>')
    );
  });

  it('ignores left sidebar nav links when finding "+ Thêm sản phẩm" and checking SCRIPT_IS_DETAIL_OPEN', () => {
    const listWithSidebar: FakeElSpec[] = [
      {
        tagName: 'aside',
        rect: { left: 0, top: 0, width: 220, height: 800 },
        children: [
          {
            tagName: 'a',
            attrs: { href: '/portal/product/new' },
            rect: { left: 10, top: 120, width: 180, height: 32 },
            textContent: 'Thêm Sản Phẩm'
          }
        ]
      },
      {
        tagName: 'div',
        className: '_hashed_sidebar_',
        rect: { left: 0, top: 0, width: 210, height: 800 },
        children: [
          { tagName: 'div', textContent: 'Quản Lý Sản Phẩm' },
          { tagName: 'div', textContent: 'Tất Cả Sản Phẩm' },
          {
            tagName: 'a',
            attrs: { href: '/portal/product/new' },
            rect: { left: 10, top: 220, width: 180, height: 32 },
            textContent: 'Thêm Sản Phẩm'
          }
        ]
      },
      {
        tagName: 'div',
        textContent: 'Tải video lên Sản phẩm liên quan Thời gian đăng bài'
      }
    ];
    expect(runDomScript(SCRIPT_IS_DETAIL_OPEN, listWithSidebar)).toBe(false);
    expect(runDomScript(SCRIPT_FIND_ADD_PRODUCT_BTN, listWithSidebar)).toBeNull();

    const detailWithSidebar: FakeElSpec[] = [
      ...listWithSidebar,
      {
        tagName: 'button',
        rect: { left: 320, top: 420, width: 160, height: 36 },
        textContent: '+ Thêm sản phẩm'
      }
    ];
    expect(runDomScript(SCRIPT_IS_DETAIL_OPEN, detailWithSidebar)).toBe(true);
    expect(runDomScript(SCRIPT_FIND_ADD_PRODUCT_BTN, detailWithSidebar)).toEqual({
      left: 320,
      top: 420,
      width: 160,
      height: 36
    });
  });

  it('SCRIPT_FIND_CAPTION_EDITOR matches <div contenteditable=""> and calls scrollIntoView exactly once', () => {
    const dom: FakeElSpec[] = [
      {
        tagName: 'span',
        rect: { left: 260, top: 140, width: 80, height: 22 },
        textContent: 'Tiêu đề'
      },
      {
        tagName: 'div',
        attrs: { contenteditable: '', placeholder: 'Thêm chú thích cho video' },
        rect: { left: 360, top: 180, width: 420, height: 96 }
      }
    ];
    const { result, scrollCalls } = runDomScriptWithMeta<{ editorRect: FakeRect }>(
      SCRIPT_FIND_CAPTION_EDITOR,
      dom
    );
    expect(result).toEqual({
      editorRect: { left: 360, top: 180, width: 420, height: 96 }
    });
    expect(scrollCalls).toBe(1);
  });

  it('SCRIPT_FIND_SAVE_AND_RETURN_BTN picks "Lưu và quay lại danh sách" instead of "Hủy"', () => {
    const dom: FakeElSpec[] = [
      {
        tagName: 'div',
        rect: { left: 240, top: 720, width: 900, height: 60 },
        children: [
          {
            tagName: 'button',
            rect: { left: 700, top: 730, width: 80, height: 36 },
            textContent: 'Hủy'
          },
          {
            tagName: 'button',
            rect: { left: 800, top: 730, width: 210, height: 36 },
            textContent: 'Lưu và quay lại danh sách'
          }
        ]
      }
    ];
    expect(runDomScript(SCRIPT_FIND_SAVE_AND_RETURN_BTN, dom)).toEqual({
      left: 800,
      top: 730,
      width: 210,
      height: 36
    });
  });

  it('does not block main content elements inside full-page wrappers with sidebar/sider/navbar class tokens', () => {
    const wrappers: Array<{ label: string; className: string; rect: FakeRect }> = [
      {
        label: 'app-container has-sidebar sidebar-collapsed',
        className: 'app-container has-sidebar sidebar-collapsed',
        rect: { left: 0, top: 0, width: 960, height: 900 }
      },
      {
        label: 'seller-layout with-sider sidebar-container navbar-fixed',
        className: 'seller-layout with-sider sidebar-container navbar-fixed',
        rect: { left: 0, top: 0, width: 1280, height: 800 }
      }
    ];

    for (const w of wrappers) {
      const dom: FakeElSpec[] = [
        {
          tagName: 'div',
          className: w.className,
          rect: w.rect,
          children: [
            {
              tagName: 'div',
              className: 'upload-card',
              rect: { left: 240, top: 100, width: 680, height: 500 },
              children: [
                {
                  tagName: 'button',
                  rect: { left: 420, top: 220, width: 140, height: 40 },
                  textContent: 'Chọn Video'
                },
                {
                  tagName: 'button',
                  rect: { left: 420, top: 320, width: 160, height: 36 },
                  textContent: '+ Thêm sản phẩm'
                },
                {
                  tagName: 'div',
                  attrs: { contenteditable: '', placeholder: 'Thêm chú thích' },
                  rect: { left: 420, top: 380, width: 420, height: 80 }
                },
                {
                  tagName: 'button',
                  rect: { left: 620, top: 500, width: 210, height: 36 },
                  textContent: 'Lưu và quay lại danh sách'
                }
              ]
            }
          ]
        }
      ];

      expect(runDomScript(SCRIPT_CHECK_DROPZONE, dom), w.label).toMatchObject({
        found: true,
        locked: false
      });
      expect(runDomScript(SCRIPT_INSPECT_CHOOSE_VIDEO_BTN, dom), w.label).toMatchObject({
        status: 'ready',
        rect: { left: 420, top: 220, width: 140, height: 40 }
      });
      expect(runDomScript(SCRIPT_FIND_ADD_PRODUCT_BTN, dom), w.label).toEqual({
        left: 420,
        top: 320,
        width: 160,
        height: 36
      });
      expect(runDomScript(SCRIPT_FIND_CAPTION_EDITOR, dom), w.label).toEqual({
        editorRect: { left: 420, top: 380, width: 420, height: 80 }
      });
      expect(runDomScript(SCRIPT_FIND_SAVE_AND_RETURN_BTN, dom), w.label).toEqual({
        left: 620,
        top: 500,
        width: 210,
        height: 36
      });
    }
  });

  it('still excludes real narrow sidebars and top navbars from action/editor detection', () => {
    const dom: FakeElSpec[] = [
      {
        tagName: 'aside',
        rect: { left: 0, top: 0, width: 220, height: 800 },
        children: [
          {
            tagName: 'button',
            rect: { left: 10, top: 100, width: 160, height: 36 },
            textContent: 'Chọn Video'
          }
        ]
      },
      {
        tagName: 'div',
        className: '_hashed_sidebar_',
        rect: { left: 0, top: 0, width: 210, height: 800 },
        children: [
          {
            tagName: 'button',
            rect: { left: 10, top: 180, width: 160, height: 36 },
            textContent: '+ Thêm sản phẩm'
          }
        ]
      },
      {
        tagName: 'div',
        className: 'eds-navbar',
        rect: { left: 0, top: 0, width: 1280, height: 56 },
        children: [
          {
            tagName: 'button',
            rect: { left: 900, top: 10, width: 200, height: 36 },
            textContent: 'Lưu và quay lại danh sách'
          }
        ]
      }
    ];

    expect(runDomScript(SCRIPT_CHECK_DROPZONE, dom)).toMatchObject({
      found: false,
      locked: false
    });
    expect(runDomScript(SCRIPT_FIND_ADD_PRODUCT_BTN, dom)).toBeNull();
    expect(runDomScript(SCRIPT_FIND_SAVE_AND_RETURN_BTN, dom)).toBeNull();
  });
});

describe('Live Video upload history deduplication & matchedCodes', () => {
  it('scanLiveVideoFolder populates matchedCodes on excelSheetSummaries', () => {
    const videoDir = makeTempVideoDir(['N0001.mp4', 'N0002.mp4', 'N0005.mp4']);
    const xlsxPath = writeTestXlsx(videoDir, 'hist-scan.xlsx', [
      {
        name: 'ShopA',
        rows: [
          ['SKU', 'Tiêu đề'],
          ['N0005', 'Video 5'],
          ['N0002', 'Video 2'],
          ['N9999', 'Thiếu']
        ]
      },
      {
        name: 'ShopB',
        rows: [
          ['SKU', 'Tiêu đề'],
          ['N0001', 'Video 1']
        ]
      }
    ]);

    const res = scanLiveVideoFolder({
      videoDirectory: videoDir,
      excelFilePath: xlsxPath,
      batchSize: 2
    });
    expect(res.ok).toBe(true);
    expect(res.excelSheetSummaries?.[0].matchedCodes).toEqual(['N0005', 'N0002']);
    expect(res.excelSheetSummaries?.[1].matchedCodes).toEqual(['N0001']);

    const noDirRes = scanLiveVideoFolder({
      videoDirectory: '',
      excelFilePath: xlsxPath,
      batchSize: 2
    });
    expect(noDirRes.ok).toBe(false);
    expect(noDirRes.excelSheetSummaries?.[0].matchedCodes).toEqual([]);
  });

  it('checkUploadHistory: true (default) skips N0001..N0003, uploads only N0004..N0005, and records only new items', async () => {
    const recorded: Array<{ shopId?: number | null; codes: string[] }> = [];
    const uploadedCodes = new Set<string>(['n0001', 'n0002', 'n0003']);
    const history = {
      getUploadedCodes: vi.fn(() => uploadedCodes),
      recordPublished: vi.fn((target, items) => {
        recorded.push({
          shopId: target.shopId,
          codes: items.map((i: { code: string }) => i.code)
        });
      })
    };
    const io = createMockIo();

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 40,
        targets: [{ discoveredShopId: 1, rowKey: 'rk-h1', shopId: 701, label: 'Shop H1' }],
        videoDirectory: 'C:\\videos',
        batchSize: 10,
        useFirstProductNameAsTitle: false,
        autoChainBatches: true
      },
      files: makeFileEntries(5),
      history,
      openShop: async () => ({ ok: true, tabId: 'tab-h1', sameTab: false, message: 'ok' }),
      createPageIo: () => ({ io }),
      closeOrReturnShop: async () => undefined,
      timings: { batchPauseMs: 0 }
    });

    expect(res.ok).toBe(true);
    expect(res.completedShops).toBe(1);
    expect(res.skippedShops).toBe(0);
    expect(res.totalPublished).toBe(2);
    expect(res.totalSkipped).toBe(3);
    expect(res.shops[0].skippedVideos).toBe(3);
    expect(res.shops[0].publishedVideos).toBe(2);
    expect(res.shops[0].totalVideos).toBe(5);
    expect(io.selectVideoFiles).toHaveBeenCalledWith(
      ['C:\\videos\\N0004.mp4', 'C:\\videos\\N0005.mp4'],
      undefined
    );
    expect(recorded).toEqual([{ shopId: 701, codes: ['N0004', 'N0005'] }]);
  });

  it('checkUploadHistory: true skips opening Shop 1 when 100% uploaded and continues to Shop 2', async () => {
    const openShop = vi.fn(async (target: { rowKey: string }) => ({
      ok: true,
      tabId: `tab-${target.rowKey}`,
      sameTab: false,
      message: 'ok'
    }));
    const history = {
      getUploadedCodes: vi.fn((target) =>
        target.shopId === 801
          ? new Set(['n0001', 'n0002', 'n0003'])
          : new Set<string>()
      ),
      recordPublished: vi.fn()
    };
    const shop2Io = createMockIo();

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 41,
        targets: [
          { discoveredShopId: 1, rowKey: 'rk-s1', shopId: 801, label: 'Shop Done' },
          { discoveredShopId: 2, rowKey: 'rk-s2', shopId: 802, label: 'Shop New' }
        ],
        videoDirectory: 'C:\\videos',
        batchSize: 10,
        useFirstProductNameAsTitle: false,
        autoChainBatches: true,
        checkUploadHistory: true
      },
      files: makeFileEntries(3),
      history,
      openShop,
      createPageIo: () => ({ io: shop2Io }),
      closeOrReturnShop: async () => undefined,
      timings: { batchPauseMs: 0 }
    });

    expect(res.ok).toBe(true);
    expect(res.skippedShops).toBe(1);
    expect(res.completedShops).toBe(1);
    expect(res.totalSkipped).toBe(3);
    expect(res.totalPublished).toBe(3);
    expect(res.shops[0].status).toBe('skipped');
    expect(res.shops[0].skippedVideos).toBe(3);
    expect(openShop).toHaveBeenCalledTimes(1);
    expect(openShop).toHaveBeenCalledWith(expect.objectContaining({ rowKey: 'rk-s2' }));
    expect(history.recordPublished).toHaveBeenCalledTimes(1);
  });

  it('checkUploadHistory: false re-uploads all videos and still records published items', async () => {
    const history = {
      getUploadedCodes: vi.fn(() => new Set(['n0001', 'n0002', 'n0003'])),
      recordPublished: vi.fn()
    };
    const io = createMockIo();

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 42,
        targets: [{ discoveredShopId: 1, rowKey: 'rk-re', shopId: 901, label: 'Shop Reupload' }],
        videoDirectory: 'C:\\videos',
        batchSize: 10,
        useFirstProductNameAsTitle: false,
        autoChainBatches: true,
        checkUploadHistory: false
      },
      files: makeFileEntries(3),
      history,
      openShop: async () => ({ ok: true, tabId: 'tab-re', sameTab: false, message: 'ok' }),
      createPageIo: () => ({ io }),
      closeOrReturnShop: async () => undefined,
      timings: { batchPauseMs: 0 }
    });

    expect(res.ok).toBe(true);
    expect(res.totalSkipped).toBe(0);
    expect(res.totalPublished).toBe(3);
    expect(res.shops[0].skippedVideos).toBe(0);
    expect(history.getUploadedCodes).not.toHaveBeenCalled();
    expect(history.recordPublished).toHaveBeenCalledTimes(1);
    expect(history.recordPublished).toHaveBeenCalledWith(
      expect.objectContaining({ shopId: 901 }),
      expect.arrayContaining([
        expect.objectContaining({ code: 'N0001' }),
        expect.objectContaining({ code: 'N0002' }),
        expect.objectContaining({ code: 'N0003' })
      ])
    );
  });

  it('does not call recordPublished on failed publish, and records only Batch 1 when Batch 1 succeeds and Batch 2 fails', async () => {
    const recordedBatches: string[][] = [];
    const history = {
      getUploadedCodes: vi.fn(() => new Set<string>()),
      recordPublished: vi.fn((_target, items) => {
        recordedBatches.push(items.map((i: { code: string }) => i.code));
      })
    };
    let pubAttempt = 0;
    const io = createMockIo({
      clickPublishAndWait: vi.fn(async () => {
        pubAttempt += 1;
        return pubAttempt === 1 ? { ok: true } : { ok: false, reason: 'Lỗi đăng đợt 2' };
      })
    });

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 43,
        targets: [{ discoveredShopId: 1, rowKey: 'rk-pf', shopId: 902, label: 'Shop Partial' }],
        videoDirectory: 'C:\\videos',
        batchSize: 2,
        useFirstProductNameAsTitle: false,
        autoChainBatches: true
      },
      files: makeFileEntries(4),
      history,
      openShop: async () => ({ ok: true, tabId: 'tab-pf', sameTab: false, message: 'ok' }),
      createPageIo: () => ({ io }),
      closeOrReturnShop: async () => undefined,
      timings: { batchPauseMs: 0 }
    });

    expect(res.ok).toBe(false);
    expect(res.totalPublished).toBe(2);
    expect(res.totalFailed).toBe(2);
    expect(recordedBatches).toEqual([['N0001', 'N0002']]);
  });
});

describe('Terms checkbox inspection & saveDetailAndReturnToList', () => {
  const makeTermsFooter = (opts: {
    inDetail: boolean;
    inputChecked?: boolean;
    ariaChecked?: string;
    labelCls?: string;
    indicatorRect: FakeRect;
    saveBtnDisabled?: boolean;
  }): FakeElSpec => ({
    tagName: 'div',
    rect: { left: 0, top: opts.inDetail ? 700 : 800, width: 1000, height: 64 },
    children: [
      {
        tagName: 'label',
        className: opts.labelCls ?? 'eds-checkbox',
        ...(opts.ariaChecked !== undefined ? { attrs: { 'aria-checked': opts.ariaChecked } } : {}),
        rect: { left: 20, top: opts.inDetail ? 718 : 818, width: 320, height: 24 },
        children: [
          {
            tagName: 'input',
            attrs: { type: 'checkbox' },
            checked: Boolean(opts.inputChecked),
            hidden: true
          },
          {
            tagName: 'span',
            className: 'eds-checkbox__indicator',
            rect: opts.indicatorRect
          },
          {
            tagName: 'span',
            rect: { left: 44, top: opts.inDetail ? 718 : 818, width: 290, height: 22 },
            children: [
              {
                tagName: 'span',
                textContent: 'Khi đăng bài, bạn chấp nhận với'
              },
              {
                tagName: 'a',
                attrs: { href: 'https://shopee.vn/terms' },
                rect: { left: 210, top: opts.inDetail ? 718 : 818, width: 160, height: 22 },
                textContent: 'Điều khoản dịch vụ Shopee Video'
              }
            ]
          }
        ]
      },
      ...(opts.inDetail
        ? [
            {
              tagName: 'button',
              rect: { left: 700, top: 714, width: 70, height: 36 },
              textContent: 'Hủy'
            },
            {
              tagName: 'button',
              disabled: Boolean(opts.saveBtnDisabled),
              rect: { left: 780, top: 714, width: 200, height: 36 },
              textContent: 'Lưu và quay lại danh sách'
            }
          ]
        : [
            {
              tagName: 'button',
              rect: { left: 820, top: 814, width: 120, height: 36 },
              textContent: 'Đăng (3)'
            }
          ])
    ]
  });

  it('buildScriptInspectTermsCheckbox(true) detects unchecked detail footer checkbox strictly outside <a> link', () => {
    const dom = [
      makeTermsFooter({
        inDetail: true,
        inputChecked: false,
        indicatorRect: { left: 22, top: 722, width: 16, height: 16 },
        saveBtnDisabled: true
      })
    ];
    const res = runDomScript<{ found: boolean; checked: boolean; rect: FakeRect }>(
      buildScriptInspectTermsCheckbox(true),
      dom,
      {
        hitTarget: (_cx, _cy, all) =>
          all.find((el) => el.className.includes('eds-checkbox__indicator')) ?? null
      }
    );
    expect(res.found).toBe(true);
    expect(res.checked).toBe(false);
    expect(res.rect).toEqual({ left: 29, top: 729, width: 2, height: 2 });
  });

  it('detects already checked states and avoids false-positives on checked:bg-orange-500 or eds-checkbox--unchecked', () => {
    const checkedCases: Array<{ label: string; spec: FakeElSpec }> = [
      {
        label: 'input.checked = true',
        spec: makeTermsFooter({
          inDetail: true,
          inputChecked: true,
          indicatorRect: { left: 22, top: 722, width: 16, height: 16 }
        })
      },
      {
        label: 'aria-checked = true',
        spec: makeTermsFooter({
          inDetail: true,
          ariaChecked: 'true',
          indicatorRect: { left: 22, top: 722, width: 16, height: 16 }
        })
      },
      {
        label: 'eds-checkbox--checked class',
        spec: makeTermsFooter({
          inDetail: true,
          labelCls: 'eds-checkbox eds-checkbox--checked',
          indicatorRect: { left: 22, top: 722, width: 16, height: 16 }
        })
      }
    ];
    for (const tc of checkedCases) {
      expect(
        runDomScript(buildScriptInspectTermsCheckbox(true), [tc.spec]),
        tc.label
      ).toEqual({ found: true, checked: true, rect: null });
    }

    const uncheckedCases: Array<{ label: string; cls: string }> = [
      { label: 'Tailwind checked:bg-orange-500', cls: 'eds-checkbox checked:bg-orange-500' },
      { label: 'eds-checkbox--unchecked', cls: 'eds-checkbox eds-checkbox--unchecked' }
    ];
    for (const tc of uncheckedCases) {
      const dom = [
        makeTermsFooter({
          inDetail: true,
          labelCls: tc.cls,
          indicatorRect: { left: 22, top: 722, width: 16, height: 16 }
        })
      ];
      expect(
        runDomScript(buildScriptInspectTermsCheckbox(true), dom, {
          hitTarget: (_cx, _cy, all) =>
            all.find((el) => el.className.includes('eds-checkbox__indicator')) ?? null
        }),
        tc.label
      ).toMatchObject({ found: true, checked: false });
    }
  });

  it('distinguishes detail footer checkbox (unchecked) from background list footer checkbox (checked)', () => {
    const dom = [
      makeTermsFooter({
        inDetail: false,
        inputChecked: true,
        indicatorRect: { left: 22, top: 822, width: 16, height: 16 }
      }),
      makeTermsFooter({
        inDetail: true,
        inputChecked: false,
        indicatorRect: { left: 22, top: 722, width: 16, height: 16 },
        saveBtnDisabled: true
      })
    ];
    const hitIndicator = (_cx: number, _cy: number, all: FakeEl[]) =>
      all.find((el) => el.className.includes('eds-checkbox__indicator') && el.getBoundingClientRect().top === 722) ??
      null;

    expect(
      runDomScript(buildScriptInspectTermsCheckbox(true), dom, { hitTarget: hitIndicator })
    ).toEqual({
      found: true,
      checked: false,
      rect: { left: 29, top: 729, width: 2, height: 2 }
    });
    expect(
      runDomScript(SCRIPT_INSPECT_TERMS_CHECKBOX, dom, { hitTarget: hitIndicator })
    ).toEqual({
      found: true,
      checked: true,
      rect: null
    });
  });

  it('saveDetailAndReturnToList ticks unchecked checkbox first, waits for save button to enable, and clicks save', async () => {
    const mockTabManager = {
      waitForTabFinishLoad: vi.fn(async () => undefined)
    } as never;
    let termsChecked = false;
    let saveChecks = 0;
    const clicks: Array<{ x: number; y: number }> = [];
    const detailTermsScript = buildScriptInspectTermsCheckbox(true);

    const { wc } = createMockWebContents({
      executeJavaScript: async (script) => {
        if (script === detailTermsScript) {
          return termsChecked
            ? { found: true, checked: true, rect: null }
            : { found: true, checked: false, rect: { left: 29, top: 729, width: 2, height: 2 } };
        }
        if (script === SCRIPT_FIND_SAVE_AND_RETURN_BTN) {
          saveChecks += 1;
          if (!termsChecked || saveChecks < 2) return null;
          return { left: 780, top: 714, width: 200, height: 36 };
        }
        if (script.includes('xac nhan roi khoi')) return null;
        return true;
      },
      sendCommand: async (method, params) => {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          const x = Number(params.x);
          const y = Number(params.y);
          clicks.push({ x, y });
          if (Math.abs(x - 30) <= 5 && Math.abs(y - 730) <= 5) {
            termsChecked = true;
          }
        }
        return {};
      }
    });

    const io = createWebContentsLiveVideoPageIo(wc, mockTabManager, 't-save-terms', {
      listReturnWaitMs: 3_000
    });
    const res = await io.saveDetailAndReturnToList();
    expect(res).toEqual({ ok: true });
    expect(clicks).toHaveLength(2);
    expect(clicks[0]).toEqual({ x: 30, y: 730 });
    expect(clicks[1]).toEqual({ x: 880, y: 732 });
  });

  it('saveDetailAndReturnToList skips clicking checkbox when already checked and clicks save directly', async () => {
    const mockTabManager = {
      waitForTabFinishLoad: vi.fn(async () => undefined)
    } as never;
    const clicks: Array<{ x: number; y: number }> = [];
    const detailTermsScript = buildScriptInspectTermsCheckbox(true);

    const { wc } = createMockWebContents({
      executeJavaScript: async (script) => {
        if (script === detailTermsScript) {
          return { found: true, checked: true, rect: null };
        }
        if (script === SCRIPT_FIND_SAVE_AND_RETURN_BTN) {
          return { left: 780, top: 714, width: 200, height: 36 };
        }
        if (script.includes('xac nhan roi khoi')) return null;
        return true;
      },
      sendCommand: async (method, params) => {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          clicks.push({ x: Number(params.x), y: Number(params.y) });
        }
        return {};
      }
    });

    const io = createWebContentsLiveVideoPageIo(wc, mockTabManager, 't-save-checked', {
      listReturnWaitMs: 3_000
    });
    const res = await io.saveDetailAndReturnToList();
    expect(res).toEqual({ ok: true });
    expect(clicks).toEqual([{ x: 880, y: 732 }]);
  });

  it('buildScriptInspectTermsCheckbox(true) returns obscured: true when elementFromPoint hits sidebar outside wrap', () => {
    const dom: FakeElSpec[] = [
      {
        tagName: 'aside',
        className: 'sidebar',
        rect: { left: 0, top: 0, width: 220, height: 900 },
        textContent: 'Menu shop'
      },
      makeTermsFooter({
        inDetail: true,
        inputChecked: false,
        indicatorRect: { left: 22, top: 722, width: 16, height: 16 },
        saveBtnDisabled: true
      })
    ];
    const res = runDomScript<{
      found: boolean;
      checked: boolean;
      rect: FakeRect | null;
      obscured?: boolean;
    }>(buildScriptInspectTermsCheckbox(true), dom, {
      hitTarget: (_cx, _cy, all) => all.find((el) => el.tagName === 'ASIDE') ?? null
    });
    expect(res).toEqual({
      found: true,
      checked: false,
      rect: null,
      obscured: true
    });
  });

  it('saveDetailAndReturnToList falls back to DOM click without clicking sidebar when terms checkbox is obscured', async () => {
    const mockTabManager = {
      waitForTabFinishLoad: vi.fn(async () => undefined)
    } as never;
    let termsChecked = false;
    let domClickCalls = 0;
    let saveChecks = 0;
    const clicks: Array<{ x: number; y: number }> = [];
    const detailTermsScript = buildScriptInspectTermsCheckbox(true);
    const domClickScript = buildScriptDomClickTermsCheckbox(true);

    const { wc } = createMockWebContents({
      executeJavaScript: async (script) => {
        if (script === detailTermsScript) {
          return termsChecked
            ? { found: true, checked: true, rect: null }
            : { found: true, checked: false, rect: null, obscured: true };
        }
        if (script === domClickScript) {
          domClickCalls += 1;
          termsChecked = true;
          return { ok: true, alreadyChecked: false };
        }
        if (script === SCRIPT_FIND_SAVE_AND_RETURN_BTN) {
          saveChecks += 1;
          if (!termsChecked || saveChecks < 2) return null;
          return { left: 780, top: 714, width: 200, height: 36 };
        }
        if (script.includes('xac nhan roi khoi')) return null;
        return true;
      },
      sendCommand: async (method, params) => {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          clicks.push({ x: Number(params.x), y: Number(params.y) });
        }
        return {};
      }
    });

    const io = createWebContentsLiveVideoPageIo(wc, mockTabManager, 't-save-obscured', {
      listReturnWaitMs: 3_000
    });
    const res = await io.saveDetailAndReturnToList();
    expect(res).toEqual({ ok: true });
    expect(domClickCalls).toBe(1);
    expect(clicks).toEqual([{ x: 880, y: 732 }]);
  });

  it('SCRIPT_FIND_LEAVE_MODAL_CANCEL_BTN and CONFIRM_BTN match "Huỷ và quay lại" and "Xác nhận rời khỏi"', () => {
    const cancelVideoModal: FakeElSpec[] = [
      {
        tagName: 'div',
        className: 'eds-modal__box',
        attrs: { role: 'dialog' },
        rect: { left: 400, top: 260, width: 420, height: 220 },
        children: [
          {
            tagName: 'div',
            textContent: 'Huỷ và quay lại — Bạn có chắc chắn muốn hủy đăng video không?'
          },
          {
            tagName: 'button',
            rect: { left: 560, top: 410, width: 80, height: 34 },
            textContent: 'Hủy'
          },
          {
            tagName: 'button',
            rect: { left: 660, top: 410, width: 110, height: 34 },
            textContent: 'Xác nhận'
          }
        ]
      }
    ];
    expect(runDomScript(SCRIPT_FIND_LEAVE_MODAL_CANCEL_BTN, cancelVideoModal)).toEqual({
      left: 560,
      top: 410,
      width: 80,
      height: 34
    });
    expect(runDomScript(SCRIPT_FIND_LEAVE_MODAL_CONFIRM_BTN, cancelVideoModal)).toEqual({
      left: 660,
      top: 410,
      width: 110,
      height: 34
    });

    const leavePageModal: FakeElSpec[] = [
      {
        tagName: 'div',
        className: 'eds-modal__box',
        attrs: { role: 'dialog' },
        rect: { left: 400, top: 260, width: 420, height: 220 },
        children: [
          {
            tagName: 'div',
            textContent: 'Xác nhận rời khỏi trang này?'
          },
          {
            tagName: 'button',
            rect: { left: 540, top: 410, width: 82, height: 34 },
            textContent: 'Hủy'
          },
          {
            tagName: 'button',
            rect: { left: 640, top: 410, width: 112, height: 34 },
            textContent: 'Xác nhận'
          }
        ]
      }
    ];
    expect(runDomScript(SCRIPT_FIND_LEAVE_MODAL_CANCEL_BTN, leavePageModal)).toEqual({
      left: 540,
      top: 410,
      width: 82,
      height: 34
    });
    expect(runDomScript(SCRIPT_FIND_LEAVE_MODAL_CONFIRM_BTN, leavePageModal)).toEqual({
      left: 640,
      top: 410,
      width: 112,
      height: 34
    });
  });

  it('SCRIPT_FIND_CONFIRM_DELETE_BTN matches delete confirmation modal and ignores add-product and leave modals', () => {
    const dom: FakeElSpec[] = [
      {
        tagName: 'div',
        className: 'eds-modal__box',
        attrs: { role: 'dialog' },
        rect: { left: 100, top: 100, width: 520, height: 420 },
        children: [
          { tagName: 'div', textContent: 'Thêm sản phẩm' },
          {
            tagName: 'button',
            className: 'eds-button--primary',
            rect: { left: 480, top: 460, width: 100, height: 34 },
            textContent: 'Xác nhận'
          }
        ]
      },
      {
        tagName: 'div',
        className: 'eds-modal__box',
        attrs: { role: 'dialog' },
        rect: { left: 200, top: 180, width: 420, height: 220 },
        children: [
          { tagName: 'div', textContent: 'Xác nhận rời khỏi trang này?' },
          {
            tagName: 'button',
            className: 'eds-button--primary',
            rect: { left: 490, top: 340, width: 100, height: 34 },
            textContent: 'Xác nhận'
          }
        ]
      },
      {
        tagName: 'div',
        className: 'eds-modal',
        rect: { left: 0, top: 0, width: 1280, height: 720 },
        children: [
          {
            tagName: 'div',
            className: 'eds-modal__box',
            attrs: { role: 'dialog' },
            rect: { left: 400, top: 240, width: 420, height: 220 },
            children: [
              {
                tagName: 'div',
                textContent: 'Xác nhận xóa video này? Video không thể khôi phục sau khi bị xóa'
              },
              {
                tagName: 'button',
                rect: { left: 560, top: 400, width: 80, height: 34 },
                textContent: 'Hủy'
              },
              {
                tagName: 'button',
                className: 'eds-button eds-button--primary',
                rect: { left: 660, top: 400, width: 110, height: 34 },
                textContent: 'Xác nhận'
              }
            ]
          }
        ]
      }
    ];

    expect(runDomScript(SCRIPT_FIND_CONFIRM_DELETE_BTN, dom)).toEqual({
      left: 660,
      top: 400,
      width: 110,
      height: 34
    });
  });

  it('SCRIPT_FIND_DETAIL_CANCEL_BTN finds "Hủy" on detail page outside modals and sidebar', () => {
    const dom: FakeElSpec[] = [
      {
        tagName: 'aside',
        className: 'sidebar',
        rect: { left: 0, top: 0, width: 220, height: 800 },
        children: [
          {
            tagName: 'button',
            rect: { left: 20, top: 100, width: 80, height: 32 },
            textContent: 'Hủy'
          }
        ]
      },
      {
        tagName: 'div',
        className: 'eds-modal__box',
        attrs: { role: 'dialog' },
        rect: { left: 400, top: 240, width: 420, height: 220 },
        children: [
          {
            tagName: 'button',
            rect: { left: 560, top: 400, width: 80, height: 34 },
            textContent: 'Hủy'
          }
        ]
      },
      {
        tagName: 'div',
        className: 'detail-footer',
        rect: { left: 260, top: 680, width: 920, height: 64 },
        children: [
          {
            tagName: 'button',
            rect: { left: 760, top: 696, width: 84, height: 34 },
            textContent: 'Hủy'
          },
          {
            tagName: 'button',
            rect: { left: 860, top: 696, width: 210, height: 34 },
            textContent: 'Lưu và quay lại danh sách'
          }
        ]
      }
    ];

    expect(runDomScript(SCRIPT_FIND_DETAIL_CANCEL_BTN, dom)).toEqual({
      left: 760,
      top: 696,
      width: 84,
      height: 34
    });
  });

  it('cancelDetailAndReturn("multi") clicks Hủy, confirms leave dialog, and waits for list visible', async () => {
    const mockTabManager = {
      waitForTabFinishLoad: vi.fn(async () => undefined)
    } as never;
    let phase: 'detail' | 'confirm' | 'list' = 'detail';
    const clicks: Array<{ x: number; y: number }> = [];

    const { wc } = createMockWebContents({
      executeJavaScript: async (script) => {
        if (script === SCRIPT_FIND_DETAIL_CANCEL_BTN) {
          return phase === 'detail' ? { left: 760, top: 696, width: 84, height: 34 } : null;
        }
        if (script === SCRIPT_FIND_LEAVE_MODAL_CONFIRM_BTN) {
          return phase === 'confirm' ? { left: 660, top: 410, width: 110, height: 34 } : null;
        }
        if (script.includes('_findCaptionEditors().length > 0') && script.includes('thoi gian dang bai')) {
          return phase === 'list';
        }
        return null;
      },
      sendCommand: async (method, params) => {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          const x = Number(params.x);
          const y = Number(params.y);
          clicks.push({ x, y });
          if (phase === 'detail' && x === 802 && y === 713) {
            phase = 'confirm';
          } else if (phase === 'confirm' && x === 715 && y === 427) {
            phase = 'list';
          }
        }
        return {};
      }
    });

    const io = createWebContentsLiveVideoPageIo(wc, mockTabManager, 't-cancel-multi', {
      listReturnWaitMs: 3_000
    });
    const res = await io.cancelDetailAndReturn('multi');
    expect(res).toEqual({ ok: true, returnedToList: true });
    expect(clicks).toEqual([
      { x: 802, y: 713 },
      { x: 715, y: 427 }
    ]);
  });

  it('removeFailedMultiRows clicks Xóa, waits for delete confirmation modal, confirms, and waits for row removal', async () => {
    const mockTabManager = {
      waitForTabFinishLoad: vi.fn(async () => undefined)
    } as never;
    let phase: 'present' | 'confirm' | 'deleted' = 'present';
    const clicks: Array<{ x: number; y: number }> = [];
    const deleteBtnScript = buildScriptFindMultiRowDeleteBtn('N0031.mp4');

    const { wc } = createMockWebContents({
      executeJavaScript: async (script) => {
        if (script === deleteBtnScript) {
          return phase === 'present' ? { left: 920, top: 146, width: 44, height: 20 } : null;
        }
        if (script === SCRIPT_FIND_CONFIRM_DELETE_BTN) {
          return phase === 'confirm' ? { left: 660, top: 400, width: 110, height: 34 } : null;
        }
        if (script.includes('querySelectorAll("tbody tr")') && script.includes('N0031.mp4')) {
          return phase !== 'deleted';
        }
        return null;
      },
      sendCommand: async (method, params) => {
        if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
          const x = Number(params.x);
          const y = Number(params.y);
          clicks.push({ x, y });
          if (phase === 'present' && x === 942 && y === 156) {
            phase = 'confirm';
          } else if (phase === 'confirm' && x === 715 && y === 417) {
            phase = 'deleted';
          }
        }
        return {};
      }
    });

    const io = createWebContentsLiveVideoPageIo(wc, mockTabManager, 't-remove-row', {
      listReturnWaitMs: 3_000,
      modalWaitMs: 3_000,
      modalCloseWaitMs: 3_000
    });
    const res = await io.removeFailedMultiRows(['N0031.mp4']);
    expect(res).toEqual({ removed: ['N0031.mp4'], remaining: [] });
    expect(clicks).toEqual([
      { x: 942, y: 156 },
      { x: 715, y: 417 }
    ]);
  });
});

describe('Step 5 ordering (Excel mode: fillCaption before selectProductsInModal)', () => {
  it('calls fillCaption before selectProductsInModal in both multi and single Excel modes', async () => {
    const makeOrderedIo = (order: string[]) =>
      createMockIo({
        openMultiRowDetail: vi.fn(async (fileName) => {
          order.push(`open:${fileName}`);
          return { ok: true };
        }),
        fillCaption: vi.fn(async (caption) => {
          order.push(`caption:${caption}`);
          return { ok: true, captionApplied: caption };
        }),
        selectProductsInModal: vi.fn(async (keyword) => {
          order.push(`products:${keyword}`);
          return { ok: true, selectedCount: 2, firstProductName: `IGNORED ${keyword}` };
        }),
        saveDetailAndReturnToList: vi.fn(async () => {
          order.push('save');
          return { ok: true };
        }),
        ensureTermsAccepted: vi.fn(async () => {
          order.push('terms');
          return { ok: true, alreadyChecked: false };
        }),
        clickPublishAndWait: vi.fn(async (count, mode) => {
          order.push(`publish:${mode}:${count}`);
          return { ok: true };
        })
      });

    // Multi mode
    const multiOrder: string[] = [];
    const multiRes = await runLiveVideoUploadForShop({
      target: { discoveredShopId: 1, rowKey: 'rk-ord-m', shopId: 1101, label: 'Shop Order Multi' },
      files: makeFileEntries(2).map((f, idx) => ({ ...f, excelTitle: `Tiêu đề Excel ${idx + 1}` })),
      usingExcel: true,
      useFirstProductNameAsTitle: false,
      autoChainBatches: false,
      io: makeOrderedIo(multiOrder),
      timings: { batchPauseMs: 0 }
    });
    expect(multiRes.shopProgress.status).toBe('done');
    expect(multiOrder).toEqual([
      'open:N0001.mp4',
      'caption:Tiêu đề Excel 1',
      'products:N0001',
      'save',
      'open:N0002.mp4',
      'caption:Tiêu đề Excel 2',
      'products:N0002',
      'save',
      'terms',
      'publish:multi:2'
    ]);

    // Single mode
    const singleOrder: string[] = [];
    const singleRes = await runLiveVideoUploadForShop({
      target: { discoveredShopId: 2, rowKey: 'rk-ord-s', shopId: 1102, label: 'Shop Order Single' },
      files: [{ ...makeFileEntries(1)[0], excelTitle: 'Tiêu đề đơn' }],
      usingExcel: true,
      useFirstProductNameAsTitle: false,
      autoChainBatches: false,
      io: makeOrderedIo(singleOrder),
      timings: { batchPauseMs: 0 }
    });
    expect(singleRes.shopProgress.status).toBe('done');
    expect(singleOrder).toEqual([
      'caption:Tiêu đề đơn',
      'products:N0001',
      'terms',
      'publish:single:1'
    ]);
  });
});

describe('failed video history adapter integration', () => {
  it('calls history.recordFailed with code, fileName, reason, and sheet on save/publish errors and ignores thrown errors', async () => {
    const recordFailed = vi.fn(() => {
      throw new Error('disk full');
    });
    const recordPublished = vi.fn();

    const io = createMockIo({
      saveDetailAndReturnToList: vi.fn(async () => ({
        ok: false,
        reason: 'Không tìm thấy nút Lưu chi tiết'
      })),
      clickPublishAndWait: vi.fn(async () => ({
        ok: false,
        reason: 'Timeout xác nhận Đăng'
      }))
    });

    // Case 1: saveDetailAndReturnToList fails on N0001, succeeds on N0002, publish fails on N0002
    let saveCalls = 0;
    io.saveDetailAndReturnToList = vi.fn(async () => {
      saveCalls += 1;
      return saveCalls === 1
        ? { ok: false, reason: 'Không tìm thấy nút Lưu chi tiết' }
        : { ok: true };
    });

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 12,
        targets: [
          {
            profileId: 12,
            profileName: 'Acc 12',
            discoveredShopId: 1,
            rowKey: 'rk-fail',
            shopId: 1201,
            label: 'Shop Fail',
            sheet: 'SheetF'
          }
        ],
        videoDirectory: 'C:\\videos',
        useFirstProductNameAsTitle: false,
        autoChainBatches: false
      },
      files: makeFileEntries(2),
      history: {
        getUploadedCodes: () => new Set<string>(),
        recordPublished,
        recordFailed
      },
      openShop: async () => ({ ok: true, tabId: 'tab-f', sameTab: false, message: 'ok' }),
      createPageIo: () => ({ io }),
      closeOrReturnShop: async () => undefined,
      timings: { batchPauseMs: 0 }
    });

    expect(res.totalFailed).toBe(2);
    expect(res.totalPublished).toBe(0);
    expect(recordPublished).not.toHaveBeenCalled();
    expect(recordFailed).toHaveBeenCalledTimes(2);
    expect(recordFailed).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        profileId: 12,
        rowKey: 'rk-fail',
        shopId: 1201,
        label: 'Shop Fail',
        sheet: 'SheetF'
      }),
      [
        {
          code: 'N0001',
          fileName: 'N0001.mp4',
          reason: 'Không tìm thấy nút Lưu chi tiết',
          sheet: 'SheetF'
        }
      ]
    );
    expect(recordFailed).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        profileId: 12,
        rowKey: 'rk-fail',
        shopId: 1201,
        label: 'Shop Fail',
        sheet: 'SheetF'
      }),
      [
        {
          code: 'N0002',
          fileName: 'N0002.mp4',
          reason: 'Timeout xác nhận Đăng',
          sheet: 'SheetF'
        }
      ]
    );
  });
});

describe('dropzone timeout retry and tab activation behavior', () => {
  it('retries reload once on timedOutOnUploadRoute and succeeds if retry finds dropzone', async () => {
    let navCalls = 0;
    let dzCalls = 0;
    const io = createMockIo({
      navigateToUploadPage: vi.fn(async () => {
        navCalls += 1;
      }),
      waitForDropzone: vi.fn(async () => {
        dzCalls += 1;
        return dzCalls === 1
          ? {
              found: false,
              redirectedUrl: 'https://banhang.shopee.vn/creator-center/video-upload/upload',
              timedOutOnUploadRoute: true,
              reason: 'Quá 30s chờ khung Chọn Video tải xong (readyState=interactive)'
            }
          : { found: true };
      })
    });

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 21,
        targets: [
          {
            profileId: 21,
            profileName: 'Acc 21',
            discoveredShopId: 1,
            rowKey: 'rk-dz-ok',
            shopId: 2101,
            label: 'Shop DZ Retry OK'
          }
        ],
        videoDirectory: 'C:\\videos',
        useFirstProductNameAsTitle: false,
        autoChainBatches: false
      },
      files: makeFileEntries(1),
      openShop: async () => ({ ok: true, tabId: 'tab-dz-ok', sameTab: false, message: 'ok' }),
      createPageIo: () => ({ io }),
      closeOrReturnShop: async () => undefined,
      timings: { batchPauseMs: 0 }
    });

    expect(navCalls).toBe(2);
    expect(dzCalls).toBe(2);
    expect(res.restrictedShops).toBe(0);
    expect(res.totalPublished).toBe(1);
    expect(res.shops[0].status).toBe('done');
  });

  it('marks shop failed (not restricted) when timedOutOnUploadRoute persists after reload retry', async () => {
    let navCalls = 0;
    let dzCalls = 0;
    const io = createMockIo({
      navigateToUploadPage: vi.fn(async () => {
        navCalls += 1;
      }),
      waitForDropzone: vi.fn(async () => {
        dzCalls += 1;
        return {
          found: false,
          redirectedUrl: 'https://banhang.shopee.vn/creator-center/video-upload/upload',
          timedOutOnUploadRoute: true,
          reason: 'Quá 30s chờ khung Chọn Video tải xong (readyState=complete)'
        };
      })
    });

    const res = await executeLiveVideoUploadMultiShop({
      input: {
        profileId: 22,
        targets: [
          {
            profileId: 22,
            profileName: 'Acc 22',
            discoveredShopId: 1,
            rowKey: 'rk-dz-fail',
            shopId: 2201,
            label: 'Shop DZ Retry Fail'
          }
        ],
        videoDirectory: 'C:\\videos',
        useFirstProductNameAsTitle: false,
        autoChainBatches: false
      },
      files: makeFileEntries(2),
      openShop: async () => ({ ok: true, tabId: 'tab-dz-fail', sameTab: false, message: 'ok' }),
      createPageIo: () => ({ io }),
      closeOrReturnShop: async () => undefined,
      timings: { batchPauseMs: 0 }
    });

    expect(navCalls).toBe(2);
    expect(dzCalls).toBe(2);
    expect(res.restrictedShops).toBe(0);
    expect(res.totalFailed).toBe(2);
    expect(res.shops[0].status).toBe('failed');
  });

  it('activates tab before selectVideoFiles when background is false/omitted and skips when background is true', async () => {
    const activateCallsFg: Array<[string, unknown]> = [];
    const mockTabManagerFg = {
      waitForTabFinishLoad: vi.fn(async () => undefined),
      activateTab: vi.fn((id: string, opts?: unknown) => {
        activateCallsFg.push([id, opts]);
      })
    } as never;
    const { wc: wcFg } = createMockWebContents({
      executeJavaScript: async () => ({ found: false }),
      sendCommand: async () => ({})
    });
    const ioFg = createWebContentsLiveVideoPageIo(wcFg, mockTabManagerFg, 'tab-fg', {
      fileChooserWaitMs: 50
    });
    await ioFg.selectVideoFiles(['C:\\videos\\N0001.mp4']).catch(() => undefined);
    expect(activateCallsFg).toEqual([['tab-fg', { force: true }]]);

    const activateCallsBg: Array<[string, unknown]> = [];
    const mockTabManagerBg = {
      waitForTabFinishLoad: vi.fn(async () => undefined),
      activateTab: vi.fn((id: string, opts?: unknown) => {
        activateCallsBg.push([id, opts]);
      })
    } as never;
    const { wc: wcBg } = createMockWebContents({
      executeJavaScript: async () => ({ found: false }),
      sendCommand: async () => ({})
    });
    const ioBg = createWebContentsLiveVideoPageIo(
      wcBg,
      mockTabManagerBg,
      'tab-bg',
      { fileChooserWaitMs: 50 },
      { background: true }
    );
    await ioBg.selectVideoFiles(['C:\\videos\\N0001.mp4']).catch(() => undefined);
    expect(activateCallsBg).toEqual([]);
  });
});
