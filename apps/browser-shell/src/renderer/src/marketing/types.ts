import type {
  FlowLogEntry,
  MktConfigDto,
  MktGlobalSettingsDto,
  MktImportProfilesResultDto,
  MktListShopResultsByDayInput,
  MktLoaiNumber,
  MktProfileSummaryDto,
  MktProgramKind,
  MktResetProgressInput,
  MktResetProgressResponseDto,
  MktRunInput,
  MktRunStatusDto,
  MktSaveConfigInput,
  MktShopDayRowDto,
  MktShopProgramCellDto,
  MktSyncHubResultDto
} from '@new-shopee-tools/shared-contracts';

export type {
  FlowLogEntry,
  MktConfigDto,
  MktGlobalSettingsDto,
  MktImportProfilesResultDto,
  MktListShopResultsByDayInput,
  MktLoaiNumber,
  MktProfileSummaryDto,
  MktProgramKind,
  MktResetProgressInput,
  MktResetProgressResponseDto,
  MktRunInput,
  MktRunStatusDto,
  MktSaveConfigInput,
  MktShopDayRowDto,
  MktShopProgramCellDto,
  MktSyncHubResultDto
};

export type MktSubTabKey = 'accounts' | 'config';

export const MKT_PRIORITY_ORDER: readonly MktProgramKind[] = ['flash', 'km', 'combo'];

export const MKT_PROGRAM_LABELS: Record<MktProgramKind, string> = {
  flash: 'Flash Sale',
  km: 'KM của Shop',
  combo: 'Combo KM'
};

export const MKT_PROGRAM_FULL_LABELS: Record<MktProgramKind, string> = {
  flash: 'Flash Sale Của Shop',
  km: 'KM của Shop (Chương Trình Của Shop)',
  combo: 'Combo Khuyến Mãi'
};

export const MKT_DAILY_CAP: Record<MktProgramKind, number> = {
  flash: 10,
  km: 5,
  combo: 5
};

export const MKT_TEN_KM_MAX = 150;
export const MKT_TEN_COMBO_MAX = 25;

export const DEFAULT_MKT_GLOBAL_SETTINGS: MktGlobalSettingsDto = {
  parallelCount: 1,
  restMinSeconds: 5,
  restMaxSeconds: 15,
  autoScheduleEnabled: false,
  autoScheduleProfileIds: []
};

export const IDLE_MKT_RUN_STATUS: MktRunStatusDto = {
  running: false,
  runId: null,
  manual: true,
  currentProfileId: null,
  currentProfileName: null,
  currentProgram: null,
  currentShop: null,
  currentShopIndex: 0,
  totalShops: 0,
  completedShops: 0,
  skippedShops: 0,
  failedShops: 0,
  captcha: false,
  phaseText: 'Sẵn sàng',
  summaryText: '',
  ok: true,
  message: 'Sẵn sàng'
};

export function loaiToKind(loai: MktLoaiNumber | number): MktProgramKind {
  if (loai === 0) return 'km';
  if (loai === 1) return 'combo';
  return 'flash';
}

export function kindToLoai(kind: MktProgramKind): MktLoaiNumber {
  if (kind === 'km') return 0;
  if (kind === 'combo') return 1;
  return 2;
}

export function sortProgramsByPriority(programs: readonly MktProgramKind[]): MktProgramKind[] {
  const active = new Set(programs);
  return MKT_PRIORITY_ORDER.filter((p) => active.has(p));
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function computeDefaultDayKey(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

export function computeTomorrowDayKey(now: Date = new Date()): string {
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return computeDefaultDayKey(next);
}

export function parseDateInputLocal(dayKey: string | null | undefined): Date | null {
  const trimmed = (dayKey ?? '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const d = new Date(year, month - 1, day);
  if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) {
    return null;
  }
  return d;
}

export function formatDateDdMmYyyy(date: Date): string {
  return `${pad2(date.getDate())}-${pad2(date.getMonth() + 1)}-${date.getFullYear()}`;
}

export function formatKmNamePreview(startDate: Date, gio: string): string {
  const raw = `KM ${formatDateDdMmYyyy(startDate)} ${gio.trim()}`;
  return raw.length <= MKT_TEN_KM_MAX ? raw : raw.slice(0, MKT_TEN_KM_MAX);
}

export function formatComboNamePreview(startDate: Date): string {
  const raw = `Combo ${formatDateDdMmYyyy(startDate)}`;
  return raw.length <= MKT_TEN_COMBO_MAX ? raw : raw.slice(0, MKT_TEN_COMBO_MAX);
}

export function formatDateTimeShort(iso: string | null | undefined): string {
  const trimmed = (iso ?? '').trim();
  if (!trimmed) return '—';
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return trimmed;
  return d.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

export function formatLogTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('vi-VN', { hour12: false });
  } catch {
    return iso;
  }
}

export function formatMaskedProxyMkt(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'IP trực tiếp';
  try {
    const parsed = new URL(trimmed);
    const scheme = parsed.protocol.toLowerCase();
    const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    if (parsed.username) {
      let user = parsed.username;
      try {
        user = decodeURIComponent(user);
      } catch {
        // keep encoded
      }
      return `${scheme}//${user}:***@${hostPort}`;
    }
    if (parsed.password) {
      return `${scheme}//:***@${hostPort}`;
    }
    return `${scheme}//${hostPort}`;
  } catch {
    return 'Proxy lỗi';
  }
}

export type MktCellTone = 'ok' | 'skipped' | 'error' | 'captcha' | 'idle';

export interface MktFormattedCell {
  badgeLabel: string;
  tone: MktCellTone;
  metaParts: string[];
  skipReason: string | null;
  errorSnippet: string | null;
  warnings: string[];
  ngayMaiKhongDo: boolean;
  tooltip: string;
}

export function formatMktCell(cell: MktShopProgramCellDto | null | undefined): MktFormattedCell {
  if (!cell) {
    return {
      badgeLabel: 'Chưa chạy',
      tone: 'idle',
      metaParts: [],
      skipReason: null,
      errorSnippet: null,
      warnings: [],
      ngayMaiKhongDo: false,
      tooltip: 'Chưa chạy chương trình này trong ngày'
    };
  }

  const normalizedStatus = (cell.status ?? '').trim().toLowerCase();
  const warnings = Array.isArray(cell.canhBao)
    ? cell.canhBao.map((w) => w.trim()).filter(Boolean)
    : [];
  const skipReason = (cell.boQua ?? '').trim() || null;
  const rawError = (cell.loi ?? '').trim() || null;

  let badgeLabel = 'Chưa chạy';
  let tone: MktCellTone = 'idle';

  if (normalizedStatus === 'captcha') {
    badgeLabel = 'Captcha';
    tone = 'captcha';
  } else if (cell.daTao || normalizedStatus === 'ok') {
    badgeLabel = 'Đã tạo';
    tone = 'ok';
  } else if (normalizedStatus === 'error' || rawError) {
    badgeLabel = 'Lỗi';
    tone = 'error';
  } else if (normalizedStatus === 'skipped' || skipReason) {
    badgeLabel = 'Bỏ qua';
    tone = 'skipped';
  }

  const metaParts: string[] = [];
  if (cell.soSanPham > 0) {
    metaParts.push(`${cell.soSanPham} SP`);
  }
  if (cell.soKhungDaTao > 0) {
    metaParts.push(`${cell.soKhungDaTao} khung`);
  }
  if (cell.soTaiChe > 0) {
    metaParts.push(`tái chế ${cell.soTaiChe}`);
  }

  const errorSnippet =
    rawError && rawError.length > 72 ? `${rawError.slice(0, 72)}…` : rawError;

  const tooltipLines: string[] = [`Trạng thái: ${badgeLabel}`];
  if (metaParts.length > 0) {
    tooltipLines.push(`Kết quả: ${metaParts.join(' · ')}`);
  }
  if (skipReason) {
    tooltipLines.push(`Bỏ qua: ${skipReason}`);
  }
  if (cell.ngayMaiKhongDo) {
    tooltipLines.push('Ghi chú: Ngày mai không dò được khung Flash');
  }
  if (rawError) {
    tooltipLines.push(`Lỗi: ${rawError}`);
  }
  if (warnings.length > 0) {
    tooltipLines.push('Cảnh báo:');
    for (const w of warnings) {
      tooltipLines.push(`- ${w}`);
    }
  }
  if (cell.updatedAt) {
    tooltipLines.push(`Cập nhật: ${formatDateTimeShort(cell.updatedAt)}`);
  }

  return {
    badgeLabel,
    tone,
    metaParts,
    skipReason,
    errorSnippet,
    warnings,
    ngayMaiKhongDo: Boolean(cell.ngayMaiKhongDo),
    tooltip: tooltipLines.join('\n')
  };
}

export interface MktConfigFormDraft {
  soNgay: string;
  chonKm: boolean;
  chonCombo: boolean;
  chonFlash: boolean;
  flashBat: boolean;
  flashPhanTramGiam: string;
  flashSoLuongThamGia: string;
  flashCheDo: number;
  tuDong: boolean;
  gioBatDau: string;
  gioKetThuc: string;
  phanTram: string;
  comboBat: boolean;
  comboGioBatDau: string;
  comboGioKetThuc: string;
  comboLoai: number;
  comboMuaSl: string;
  comboGiam: string;
  comboGioiHan: string;
}

export function configDtoToDraft(cfg: MktConfigDto): MktConfigFormDraft {
  return {
    soNgay: String(cfg.soNgay),
    chonKm: cfg.chonKm,
    chonCombo: cfg.chonCombo,
    chonFlash: cfg.chonFlash,
    flashBat: cfg.flashBat,
    flashPhanTramGiam: String(cfg.flashPhanTramGiam),
    flashSoLuongThamGia: String(cfg.flashSoLuongThamGia),
    flashCheDo: cfg.flashCheDo,
    tuDong: cfg.tuDong,
    gioBatDau: cfg.gioBatDau,
    gioKetThuc: cfg.gioKetThuc,
    phanTram: String(cfg.phanTram),
    comboBat: cfg.comboBat,
    comboGioBatDau: cfg.comboGioBatDau,
    comboGioKetThuc: cfg.comboGioKetThuc,
    comboLoai: cfg.comboLoai,
    comboMuaSl: String(cfg.comboMuaSl),
    comboGiam: String(cfg.comboGiam),
    comboGioiHan: String(cfg.comboGioiHan)
  };
}

export function parseStrictInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

export function isValidTimeHhMm(raw: string): boolean {
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(raw.trim());
}

export interface MktOptionalRunFields {
  customTenKm: string;
  customTenCombo: string;
  customNgayBatDau: string;
}

export function validateFlashDraft(draft: MktConfigFormDraft): string[] {
  const errors: string[] = [];
  const pct = parseStrictInt(draft.flashPhanTramGiam);
  if (pct === null || pct < 1 || pct > 99) {
    errors.push('Flash Sale: % giảm phải là số nguyên từ 1 đến 99.');
  }
  const qty = parseStrictInt(draft.flashSoLuongThamGia);
  if (qty === null || qty < 1 || qty > 9999) {
    errors.push('Flash Sale: SL SP tham gia/SP phải là số nguyên từ 1 đến 9999.');
  }
  if (draft.flashCheDo !== 0 && draft.flashCheDo !== 1) {
    errors.push('Flash Sale: Chế độ chọn SP không hợp lệ (chỉ nhận 0=Theo doanh số hoặc 1=Theo SKU).');
  }
  return errors;
}

export function validateKmDraft(
  draft: MktConfigFormDraft,
  runFields?: Pick<MktOptionalRunFields, 'customTenKm' | 'customNgayBatDau'>
): string[] {
  const errors: string[] = [];
  if (!isValidTimeHhMm(draft.gioBatDau)) {
    errors.push('KM của Shop: Giờ bắt đầu không hợp lệ — định dạng HH:mm (ví dụ 09:30).');
  }
  if (!isValidTimeHhMm(draft.gioKetThuc)) {
    errors.push('KM của Shop: Giờ kết thúc không hợp lệ — định dạng HH:mm (ví dụ 23:59).');
  }
  const pct = parseStrictInt(draft.phanTram);
  if (pct === null || pct < 1 || pct > 99) {
    errors.push('KM của Shop: % giảm phải là số nguyên từ 1 đến 99.');
  }
  const soNgay = parseStrictInt(draft.soNgay);
  if (soNgay === null || soNgay < 1) {
    errors.push('Chu kỳ tự động (ngày) phải là số nguyên ≥ 1.');
  }
  if (runFields) {
    const customName = runFields.customTenKm.trim();
    if (customName.length > MKT_TEN_KM_MAX) {
      errors.push(`KM của Shop: Tên tuỳ chỉnh tối đa ${MKT_TEN_KM_MAX} ký tự (đang ${customName.length}).`);
    }
    const customDate = runFields.customNgayBatDau.trim();
    if (customDate && !parseDateInputLocal(customDate)) {
      errors.push('KM của Shop: Ngày bắt đầu tuỳ chỉnh không hợp lệ (yyyy-MM-dd).');
    }
  }
  return errors;
}

export function validateComboDraft(
  draft: MktConfigFormDraft,
  runFields?: Pick<MktOptionalRunFields, 'customTenCombo' | 'customNgayBatDau'>
): string[] {
  const errors: string[] = [];
  if (!isValidTimeHhMm(draft.comboGioBatDau)) {
    errors.push('Combo KM: Giờ bắt đầu không hợp lệ — định dạng HH:mm (ví dụ 11:00).');
  }
  if (!isValidTimeHhMm(draft.comboGioKetThuc)) {
    errors.push('Combo KM: Giờ kết thúc không hợp lệ — định dạng HH:mm (ví dụ 23:59).');
  }
  if (draft.comboLoai !== 2 && draft.comboLoai !== 3) {
    errors.push(
      `Combo KM: Loại combo '${draft.comboLoai}' không hợp lệ — chỉ hỗ trợ 2 (giảm %) hoặc 3 (giảm số tiền); loại 1 chưa hỗ trợ DOM.`
    );
  }
  const muaSl = parseStrictInt(draft.comboMuaSl);
  if (muaSl === null || muaSl < 2) {
    errors.push('Combo KM: Mua tối thiểu phải là số nguyên ≥ 2 sản phẩm.');
  }
  const giam = parseStrictInt(draft.comboGiam);
  if (giam === null || giam < 1) {
    errors.push('Combo KM: Mức giảm phải là số nguyên ≥ 1.');
  } else if (draft.comboLoai === 2 && giam > 99) {
    errors.push('Combo KM: Khi giảm theo %, mức giảm phải là số nguyên từ 1 đến 99.');
  }
  const gioiHan = parseStrictInt(draft.comboGioiHan);
  if (gioiHan === null || gioiHan < 1) {
    errors.push('Combo KM: Giới hạn đặt hàng phải là số nguyên ≥ 1.');
  }
  if (runFields) {
    const customName = runFields.customTenCombo.trim();
    if (customName.length > MKT_TEN_COMBO_MAX) {
      errors.push(`Combo KM: Tên tuỳ chỉnh tối đa ${MKT_TEN_COMBO_MAX} ký tự (đang ${customName.length}).`);
    }
    const customDate = runFields.customNgayBatDau.trim();
    if (customDate && !parseDateInputLocal(customDate)) {
      errors.push('Combo KM: Ngày bắt đầu tuỳ chỉnh không hợp lệ (yyyy-MM-dd).');
    }
  }
  return errors;
}

export function validateMktConfigDraft(
  draft: MktConfigFormDraft,
  runFields?: MktOptionalRunFields
): string[] {
  const errors = [
    ...validateFlashDraft(draft),
    ...validateKmDraft(draft, runFields),
    ...validateComboDraft(draft, runFields)
  ];
  return Array.from(new Set(errors));
}

export function validateMktProgramDraft(
  program: MktProgramKind,
  draft: MktConfigFormDraft,
  runFields?: MktOptionalRunFields
): string[] {
  if (program === 'flash') return validateFlashDraft(draft);
  if (program === 'km') return validateKmDraft(draft, runFields);
  return validateComboDraft(draft, runFields);
}

export function draftToSaveConfigInput(
  profileId: number,
  draft: MktConfigFormDraft
): MktSaveConfigInput {
  return {
    profileId,
    soNgay: parseStrictInt(draft.soNgay) ?? 1,
    chonKm: draft.chonKm,
    chonCombo: draft.chonCombo,
    chonFlash: draft.chonFlash,
    flashBat: draft.flashBat,
    flashPhanTramGiam: parseStrictInt(draft.flashPhanTramGiam) ?? 1,
    flashSoLuongThamGia: parseStrictInt(draft.flashSoLuongThamGia) ?? 1,
    flashCheDo: draft.flashCheDo,
    tuDong: draft.tuDong,
    gioBatDau: draft.gioBatDau.trim(),
    gioKetThuc: draft.gioKetThuc.trim(),
    phanTram: parseStrictInt(draft.phanTram) ?? 1,
    comboBat: draft.comboBat,
    comboGioBatDau: draft.comboGioBatDau.trim(),
    comboGioKetThuc: draft.comboGioKetThuc.trim(),
    comboLoai: draft.comboLoai,
    comboMuaSl: parseStrictInt(draft.comboMuaSl) ?? 2,
    comboGiam: parseStrictInt(draft.comboGiam) ?? 1,
    comboGioiHan: parseStrictInt(draft.comboGioiHan) ?? 1
  };
}
