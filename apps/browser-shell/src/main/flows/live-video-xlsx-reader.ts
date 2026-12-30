import { existsSync, readFileSync, statSync } from 'node:fs';
import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

export interface LiveVideoExcelRow {
  rowNumber: number;
  sku: string;
  title: string;
}

export interface LiveVideoExcelSheetData {
  sheetName: string;
  allRows: LiveVideoExcelRow[];
  rows: LiveVideoExcelRow[];
  duplicateSkus: string[];
}

export function normalizeLiveVideoRowBound(raw?: number | null): number {
  if (raw == null || !Number.isFinite(raw)) return 0;
  return Math.max(0, Math.floor(raw));
}

export function validateLiveVideoRowRange(
  fromRow?: number | null,
  toRow?: number | null
): { ok: boolean; fromRow: number; toRow: number; error?: string } {
  const from = normalizeLiveVideoRowBound(fromRow);
  const to = normalizeLiveVideoRowBound(toRow);
  if (to > 0 && from > 0 && to < from) {
    return {
      ok: false,
      fromRow: from,
      toRow: to,
      error: `Dải dòng không hợp lệ: đến dòng (${to}) nhỏ hơn từ dòng (${from}).`
    };
  }
  return { ok: true, fromRow: from, toRow: to };
}

export function sliceLiveVideoExcelSheetRows(
  sheetData: LiveVideoExcelSheetData,
  fromRow?: number | null,
  toRow?: number | null
): { rows: LiveVideoExcelRow[]; duplicateSkus: string[]; totalRowCount: number } {
  const normFrom = normalizeLiveVideoRowBound(fromRow);
  const normTo = normalizeLiveVideoRowBound(toRow);
  const sourceRows = sheetData.allRows;

  const rows: LiveVideoExcelRow[] = [];
  const seenSku = new Set<string>();
  const seenDup = new Set<string>();
  const duplicateSkus: string[] = [];

  for (const r of sourceRows) {
    if (normFrom > 0 && r.rowNumber < normFrom) continue;
    if (normTo > 0 && r.rowNumber > normTo) continue;

    const skuKey = r.sku.toLowerCase();
    if (seenSku.has(skuKey)) {
      if (!seenDup.has(skuKey)) {
        seenDup.add(skuKey);
        duplicateSkus.push(r.sku);
      }
      continue;
    }
    seenSku.add(skuKey);
    rows.push(r);
  }

  return {
    rows,
    duplicateSkus,
    totalRowCount: sourceRows.length
  };
}

export interface LiveVideoExcelWorkbookResult {
  ok: boolean;
  sheets: string[];
  bySheet: Map<string, LiveVideoExcelSheetData>;
  error?: string;
}

interface ZipCentralEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

function normalizeZipPath(raw: string): string {
  const parts = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.join('/');
}

/**
 * Đọc bảng mục lục Central Directory của file ZIP/XLSX.
 * Luôn lấy `compressedSize` / `uncompressedSize` / `localHeaderOffset` từ Central Directory
 * để đọc chính xác cả khi Local File Header bật Data Descriptor bit 3.
 */
function parseZipCentralDirectory(buf: Buffer): Map<string, ZipCentralEntry> {
  if (buf.length < 22) {
    throw new Error('File Excel (.xlsx) quá nhỏ hoặc không hợp lệ.');
  }

  const minOffset = Math.max(0, buf.length - 65535 - 22);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('Không tìm thấy cấu trúc ZIP (EOCD) trong file .xlsx.');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    throw new Error('File .xlsx dạng ZIP64 chưa được hỗ trợ.');
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error('Central Directory của file .xlsx bị lỗi hoặc bị cắt cụt.');
  }

  const entries = new Map<string, ZipCentralEntry>();
  let pos = cdOffset;
  const end = cdOffset + cdSize;

  for (let i = 0; i < totalEntries && pos + 46 <= end; i++) {
    if (buf.readUInt32LE(pos) !== CD_SIG) {
      throw new Error('Chữ ký Central Directory không hợp lệ trong file .xlsx.');
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const fileNameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const nameStart = pos + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > buf.length) {
      throw new Error('Tên entry trong file .xlsx vượt quá kích thước buffer.');
    }
    const rawName = buf.subarray(nameStart, nameEnd).toString('utf8');
    const normalized = normalizeZipPath(rawName);
    if (normalized) {
      entries.set(normalized.toLowerCase(), {
        name: normalized,
        method,
        compressedSize,
        uncompressedSize,
        localHeaderOffset
      });
    }
    pos = nameEnd + extraLen + commentLen;
  }

  return entries;
}

function readZipEntryText(buf: Buffer, entry: ZipCentralEntry): string {
  if (entry.compressedSize === 0xffffffff || entry.localHeaderOffset === 0xffffffff) {
    throw new Error(`Entry "${entry.name}" dạng ZIP64 chưa được hỗ trợ.`);
  }
  const lfh = entry.localHeaderOffset;
  if (lfh + 30 > buf.length) {
    throw new Error(`Local File Header của "${entry.name}" vượt quá kích thước file.`);
  }
  if (buf.readUInt32LE(lfh) !== LFH_SIG) {
    throw new Error(`Chữ ký Local File Header của "${entry.name}" không hợp lệ.`);
  }
  const localNameLen = buf.readUInt16LE(lfh + 26);
  const localExtraLen = buf.readUInt16LE(lfh + 28);
  const dataStart = lfh + 30 + localNameLen + localExtraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) {
    throw new Error(`Dữ liệu của "${entry.name}" bị cắt cụt.`);
  }

  const slice = buf.subarray(dataStart, dataEnd);
  if (entry.method === 0) {
    return slice.toString('utf8');
  }
  if (entry.method === 8) {
    return inflateRawSync(slice).toString('utf8');
  }
  throw new Error(`Phương thức nén ZIP (${entry.method}) của "${entry.name}" không được hỗ trợ.`);
}

function decodeXmlEntities(text: string): string {
  if (!text || !text.includes('&')) return text;
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|quot|apos|lt|gt|amp);/g, (full, ent: string) => {
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'amp') return '&';
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const code = Number.parseInt(ent.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    if (ent.startsWith('#')) {
      const code = Number.parseInt(ent.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    return full;
  });
}

function decodeExcelEscapes(text: string): string {
  if (!text || !text.includes('_x')) return text;
  return text.replace(/_x([0-9A-Fa-f]{4})_/g, (_full, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16))
  );
}

function decodeCellText(raw: string): string {
  return decodeExcelEscapes(decodeXmlEntities(raw));
}

function parseXmlAttributes(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z0-9_.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = attrRe.exec(attrSource)) !== null) {
    const key = m[1];
    const val = m[2] !== undefined ? m[2] : (m[3] ?? '');
    attrs[key] = val;
  }
  return attrs;
}

function extractTagTexts(xmlFragment: string, localName: string): string[] {
  const out: string[] = [];
  const tagRe = new RegExp(
    `<(?:[A-Za-z0-9_.-]+:)?${localName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_.-]+:)?${localName}>`,
    'g'
  );
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(xmlFragment)) !== null) {
    out.push(decodeCellText(m[1] ?? ''));
  }
  return out;
}

function stripPhoneticRuns(xmlFragment: string): string {
  return xmlFragment.replace(
    /<(?:[A-Za-z0-9_.-]+:)?rPh\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9_.-]+:)?rPh>/g,
    ''
  );
}

function parseSharedStrings(xml: string): string[] {
  const items: string[] = [];
  const siRe = /<(?:[A-Za-z0-9_.-]+:)?si\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?si>)/g;
  let m: RegExpExecArray | null;
  while ((m = siRe.exec(xml)) !== null) {
    const body = m[1];
    if (body === undefined) {
      items.push('');
      continue;
    }
    const cleanBody = stripPhoneticRuns(body);
    const texts = extractTagTexts(cleanBody, 't');
    items.push(texts.join(''));
  }
  return items;
}

function parseWorkbookRels(xml: string): Map<string, string> {
  const rels = new Map<string, string>();
  const relRe = /<(?:[A-Za-z0-9_.-]+:)?Relationship\b([^>]*?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = relRe.exec(xml)) !== null) {
    const attrs = parseXmlAttributes(m[1] ?? '');
    const id = attrs.Id || attrs.id;
    const target = attrs.Target || attrs.target;
    if (!id || !target) continue;
    const type = (attrs.Type || attrs.type || '').toLowerCase();
    if (type && !type.endsWith('/worksheet') && !type.includes('worksheet')) {
      continue;
    }
    const rawTarget = decodeXmlEntities(target).replace(/\\/g, '/');
    let resolved: string;
    if (rawTarget.startsWith('/')) {
      resolved = normalizeZipPath(rawTarget);
    } else if (rawTarget.toLowerCase().startsWith('xl/')) {
      resolved = normalizeZipPath(rawTarget);
    } else {
      resolved = normalizeZipPath(`xl/${rawTarget}`);
    }
    if (resolved) {
      rels.set(id, resolved);
    }
  }
  return rels;
}

function parseWorkbookSheets(
  workbookXml: string,
  rels: Map<string, string>
): Array<{ name: string; targetPath: string }> {
  const out: Array<{ name: string; targetPath: string }> = [];
  const sheetRe = /<(?:[A-Za-z0-9_.-]+:)?sheet\b([^>]*?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = sheetRe.exec(workbookXml)) !== null) {
    const attrs = parseXmlAttributes(m[1] ?? '');
    const rawName = attrs.name;
    const rid =
      attrs['r:id'] ??
      Object.entries(attrs).find(([k]) => k.endsWith(':id') || k === 'id')?.[1];
    if (!rawName || !rid) continue;
    const targetPath = rels.get(rid);
    if (!targetPath) continue;
    const name = decodeXmlEntities(rawName);
    out.push({ name, targetPath });
  }
  return out;
}

function columnLettersToIndex(letters: string): number {
  let col = 0;
  const upper = letters.toUpperCase();
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt(i);
    if (code < 65 || code > 90) break;
    col = col * 26 + (code - 64);
  }
  return col - 1;
}

interface ParsedWorksheetRow {
  rowNumber: number;
  cells: Map<number, string>;
}

function parseWorksheetRows(xml: string, sharedStrings: string[]): ParsedWorksheetRow[] {
  const rows: ParsedWorksheetRow[] = [];
  const rowRe = /<(?:[A-Za-z0-9_.-]+:)?row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?row>)/g;
  let rm: RegExpExecArray | null;
  let seqRow = 0;

  while ((rm = rowRe.exec(xml)) !== null) {
    const rowAttrs = parseXmlAttributes(rm[1] ?? '');
    const rowBody = rm[2];
    const parsedNum = rowAttrs.r ? Number.parseInt(rowAttrs.r, 10) : NaN;
    const rowNumber = Number.isFinite(parsedNum) && parsedNum > 0 ? parsedNum : seqRow + 1;
    seqRow = rowNumber;
    if (!rowBody) continue;

    const cells = new Map<number, string>();
    const cellRe = /<(?:[A-Za-z0-9_.-]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?c>)/g;
    let cm: RegExpExecArray | null;
    let prevCol = -1;

    while ((cm = cellRe.exec(rowBody)) !== null) {
      const attrs = parseXmlAttributes(cm[1] ?? '');
      const cellBody = cm[2] ?? '';
      const ref = attrs.r ?? '';
      const refMatch = /^([A-Za-z]+)/.exec(ref);
      const colIdx = refMatch ? columnLettersToIndex(refMatch[1]) : prevCol + 1;
      if (colIdx < 0) continue;
      prevCol = colIdx;

      if (!cellBody) continue;
      const cellType = attrs.t ?? '';
      let value = '';

      if (cellType === 's') {
        const vTexts = extractTagTexts(cellBody, 'v');
        const idx = vTexts.length > 0 ? Number.parseInt(vTexts[0].trim(), 10) : NaN;
        if (Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length) {
          value = sharedStrings[idx];
        }
      } else if (cellType === 'inlineStr') {
        const isMatch =
          /<(?:[A-Za-z0-9_.-]+:)?is\b[^>]*>([\s\S]*?)<\/(?:[A-Za-z0-9_.-]+:)?is>/.exec(cellBody);
        const isBody = isMatch ? stripPhoneticRuns(isMatch[1] ?? '') : stripPhoneticRuns(cellBody);
        value = extractTagTexts(isBody, 't').join('');
      } else if (cellType === 'b') {
        const vTexts = extractTagTexts(cellBody, 'v');
        const raw = (vTexts[0] ?? '').trim();
        value = raw === '1' ? 'TRUE' : raw === '0' ? 'FALSE' : raw;
      } else {
        const vTexts = extractTagTexts(cellBody, 'v');
        if (vTexts.length > 0) {
          value = vTexts[0];
        }
      }

      if (value.trim() !== '') {
        cells.set(colIdx, value);
      }
    }

    if (cells.size > 0) {
      rows.push({ rowNumber, cells });
    }
  }

  return rows;
}

function normHeaderVi(raw: string): string {
  return String(raw ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'd')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const SKU_HEADER_EXACT = new Set([
  'sku',
  'ma sku',
  'ma sp',
  'ma san pham',
  'ma video',
  'file',
  'file video',
  'ten file',
  'code',
  'ma'
]);

const TITLE_HEADER_EXACT = new Set([
  'tieu de',
  'tieu de video',
  'title',
  'ten',
  'ten sp',
  'ten san pham',
  'caption',
  'chu thich',
  'mo ta'
]);

function isSkuHeader(norm: string): boolean {
  if (!norm) return false;
  return SKU_HEADER_EXACT.has(norm) || norm.includes('sku');
}

function isTitleHeader(norm: string): boolean {
  if (!norm) return false;
  return (
    TITLE_HEADER_EXACT.has(norm) ||
    norm.includes('tieu de') ||
    norm.includes('title') ||
    norm.includes('caption')
  );
}

function collectPopulatedColumns(rows: ParsedWorksheetRow[], startIdx: number): number[] {
  const cols = new Set<number>();
  for (let i = startIdx; i < rows.length; i++) {
    for (const col of rows[i].cells.keys()) {
      cols.add(col);
    }
  }
  return [...cols].sort((a, b) => a - b);
}

function detectColumnsAndDataStart(rows: ParsedWorksheetRow[]): {
  dataStartIdx: number;
  skuCol: number;
  titleCol: number;
} {
  const scanLimit = Math.min(rows.length, 10);

  // Ưu tiên dòng khớp cả SKU và Tiêu đề
  for (let i = 0; i < scanLimit; i++) {
    const entries = [...rows[i].cells.entries()].sort((a, b) => a[0] - b[0]);
    let skuCol = -1;
    let titleCol = -1;
    for (const [col, raw] of entries) {
      const n = normHeaderVi(raw);
      if (skuCol < 0 && isSkuHeader(n)) {
        skuCol = col;
      } else if (titleCol < 0 && isTitleHeader(n)) {
        titleCol = col;
      }
    }
    if (skuCol >= 0 && titleCol >= 0) {
      return { dataStartIdx: i + 1, skuCol, titleCol };
    }
  }

  // Nếu chỉ khớp 1 trong 2 cột header thì ghép cột có dữ liệu kế bên
  for (let i = 0; i < scanLimit; i++) {
    const entries = [...rows[i].cells.entries()].sort((a, b) => a[0] - b[0]);
    let skuCol = -1;
    let titleCol = -1;
    for (const [col, raw] of entries) {
      const n = normHeaderVi(raw);
      if (skuCol < 0 && isSkuHeader(n)) {
        skuCol = col;
      } else if (titleCol < 0 && isTitleHeader(n)) {
        titleCol = col;
      }
    }
    if (skuCol >= 0) {
      const dataCols = collectPopulatedColumns(rows, i + 1).filter((c) => c !== skuCol);
      const rightCol = dataCols.find((c) => c > skuCol);
      const fallbackCol = rightCol ?? dataCols[0] ?? -1;
      return { dataStartIdx: i + 1, skuCol, titleCol: fallbackCol };
    }
    if (titleCol >= 0) {
      const dataCols = collectPopulatedColumns(rows, i + 1).filter((c) => c !== titleCol);
      const leftCols = dataCols.filter((c) => c < titleCol);
      const leftCol = leftCols.length > 0 ? leftCols[leftCols.length - 1] : undefined;
      const fallbackCol = leftCol ?? dataCols[0] ?? -1;
      if (fallbackCol >= 0) {
        return { dataStartIdx: i + 1, skuCol: fallbackCol, titleCol };
      }
    }
  }

  // Không có header: lấy 2 cột đầu tiên có dữ liệu làm SKU và Tiêu đề
  const allCols = collectPopulatedColumns(rows, 0);
  return {
    dataStartIdx: 0,
    skuCol: allCols[0] ?? 0,
    titleCol: allCols[1] ?? -1
  };
}

function buildSheetData(sheetName: string, parsedRows: ParsedWorksheetRow[]): LiveVideoExcelSheetData {
  if (parsedRows.length === 0) {
    return { sheetName, allRows: [], rows: [], duplicateSkus: [] };
  }

  const { dataStartIdx, skuCol, titleCol } = detectColumnsAndDataStart(parsedRows);
  const allRows: LiveVideoExcelRow[] = [];

  for (let i = dataStartIdx; i < parsedRows.length; i++) {
    const r = parsedRows[i];
    const rawSku = r.cells.get(skuCol) ?? '';
    const sku = rawSku.trim().replace(/\.mp4$/i, '').trim();
    if (!sku) continue;

    const rawTitle = titleCol >= 0 ? (r.cells.get(titleCol) ?? '') : '';
    const title = rawTitle.replace(/\s+/g, ' ').trim();
    allRows.push({
      rowNumber: r.rowNumber,
      sku,
      title
    });
  }

  const base: LiveVideoExcelSheetData = { sheetName, allRows, rows: [], duplicateSkus: [] };
  const sliced = sliceLiveVideoExcelSheetRows(base, 0, 0);
  return {
    sheetName,
    allRows,
    rows: sliced.rows,
    duplicateSkus: sliced.duplicateSkus
  };
}

function normalizeSheetLookupKey(raw: string): string {
  return raw.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function findExcelSheetKey(
  sheets: readonly string[],
  requested?: string | null
): string | null {
  if (sheets.length === 0) return null;
  const trimmed = (requested ?? '').trim();
  if (!trimmed) return sheets[0];
  if (sheets.includes(trimmed)) return trimmed;
  const targetNorm = normalizeSheetLookupKey(trimmed);
  const hit = sheets.find((s) => normalizeSheetLookupKey(s) === targetNorm);
  return hit ?? null;
}

/**
 * Đọc toàn bộ các sheet trong file `.xlsx` (chỉ dùng Node.js built-in `fs` + `zlib`).
 */
export function readLiveVideoExcelWorkbook(filePath: string): LiveVideoExcelWorkbookResult {
  const trimmedPath = String(filePath ?? '').trim();
  if (!trimmedPath) {
    return { ok: false, sheets: [], bySheet: new Map(), error: 'Chưa chọn file Excel (.xlsx).' };
  }
  if (!existsSync(trimmedPath)) {
    return {
      ok: false,
      sheets: [],
      bySheet: new Map(),
      error: `File Excel không tồn tại: ${trimmedPath}`
    };
  }

  try {
    const st = statSync(trimmedPath);
    if (!st.isFile()) {
      return {
        ok: false,
        sheets: [],
        bySheet: new Map(),
        error: `Đường dẫn không phải file: ${trimmedPath}`
      };
    }
  } catch (err) {
    return {
      ok: false,
      sheets: [],
      bySheet: new Map(),
      error: `Không đọc được file Excel: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  let buf: Buffer;
  try {
    buf = readFileSync(trimmedPath);
  } catch (err) {
    return {
      ok: false,
      sheets: [],
      bySheet: new Map(),
      error: `Không mở được file Excel: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  try {
    const entries = parseZipCentralDirectory(buf);
    const workbookEntry = entries.get('xl/workbook.xml');
    const relsEntry = entries.get('xl/_rels/workbook.xml.rels');
    if (!workbookEntry || !relsEntry) {
      return {
        ok: false,
        sheets: [],
        bySheet: new Map(),
        error: 'File .xlsx thiếu xl/workbook.xml hoặc xl/_rels/workbook.xml.rels.'
      };
    }

    const workbookXml = readZipEntryText(buf, workbookEntry);
    const relsXml = readZipEntryText(buf, relsEntry);
    const rels = parseWorkbookRels(relsXml);
    const sheetDefs = parseWorkbookSheets(workbookXml, rels);
    if (sheetDefs.length === 0) {
      return {
        ok: false,
        sheets: [],
        bySheet: new Map(),
        error: 'Không tìm thấy sheet nào trong file Excel.'
      };
    }

    const sharedStringsEntry = entries.get('xl/sharedstrings.xml');
    const sharedStrings = sharedStringsEntry
      ? parseSharedStrings(readZipEntryText(buf, sharedStringsEntry))
      : [];

    const sheets: string[] = [];
    const bySheet = new Map<string, LiveVideoExcelSheetData>();

    for (const def of sheetDefs) {
      const wsEntry = entries.get(def.targetPath.toLowerCase());
      if (!wsEntry) continue;
      const wsXml = readZipEntryText(buf, wsEntry);
      const parsedRows = parseWorksheetRows(wsXml, sharedStrings);
      const sheetData = buildSheetData(def.name, parsedRows);
      sheets.push(def.name);
      bySheet.set(def.name, sheetData);
    }

    if (sheets.length === 0) {
      return {
        ok: false,
        sheets: [],
        bySheet: new Map(),
        error: 'Không đọc được nội dung worksheet nào trong file Excel.'
      };
    }

    return { ok: true, sheets, bySheet };
  } catch (err) {
    return {
      ok: false,
      sheets: [],
      bySheet: new Map(),
      error: `Lỗi đọc file .xlsx: ${err instanceof Error ? err.message : String(err)}`
    };
  }
}

export function readLiveVideoExcelSheet(opts: {
  filePath: string;
  sheetName?: string | null;
}): {
  ok: boolean;
  sheets: string[];
  selectedSheet: string;
  rows: LiveVideoExcelRow[];
  duplicateSkus: string[];
  error?: string;
} {
  const wb = readLiveVideoExcelWorkbook(opts.filePath);
  if (!wb.ok) {
    return {
      ok: false,
      sheets: [],
      selectedSheet: '',
      rows: [],
      duplicateSkus: [],
      error: wb.error
    };
  }

  const matchedSheet = findExcelSheetKey(wb.sheets, opts.sheetName);
  if (!matchedSheet) {
    return {
      ok: false,
      sheets: wb.sheets,
      selectedSheet: '',
      rows: [],
      duplicateSkus: [],
      error: `Không tìm thấy sheet "${(opts.sheetName ?? '').trim()}" trong file Excel.`
    };
  }

  const data = wb.bySheet.get(matchedSheet)!;
  return {
    ok: true,
    sheets: wb.sheets,
    selectedSheet: matchedSheet,
    rows: data.rows,
    duplicateSkus: data.duplicateSkus
  };
}
