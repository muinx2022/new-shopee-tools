import React, { useEffect, useMemo, useState } from 'react';
import {
  computeTomorrowDayKey,
  configDtoToDraft,
  draftToSaveConfigInput,
  formatComboNamePreview,
  formatDateTimeShort,
  formatKmNamePreview,
  kindToLoai,
  MKT_DAILY_CAP,
  MKT_TEN_COMBO_MAX,
  MKT_TEN_KM_MAX,
  parseDateInputLocal,
  validateMktConfigDraft,
  validateMktProgramDraft,
  type MktConfigDto,
  type MktConfigFormDraft,
  type MktOptionalRunFields,
  type MktProfileSummaryDto,
  type MktProgramKind,
  type MktResetProgressInput,
  type MktRunStatusDto,
  type MktSaveConfigInput
} from './types';

interface MarketingConfigSubTabProps {
  sidecarConnected: boolean;
  profiles: MktProfileSummaryDto[];
  selectedProfileId: number | null;
  runStatus: MktRunStatusDto;
  onSelectProfile: (profileId: number) => void;
  onSaveConfig: (input: MktSaveConfigInput) => Promise<MktConfigDto | null>;
  onClaimOwner: (profileId: number) => Promise<MktConfigDto | null>;
  onResetProgress: (input: MktResetProgressInput, label: string) => Promise<boolean>;
  onRunSingleProgram: (
    profileId: number,
    program: MktProgramKind,
    opts?: {
      diagnosticMode?: MktProgramKind | null;
      customTenKm?: string | null;
      customTenCombo?: string | null;
      customNgayBatDau?: string | null;
    }
  ) => Promise<void>;
}

const EMPTY_RUN_FIELDS: MktOptionalRunFields = {
  customTenKm: '',
  customTenCombo: '',
  customNgayBatDau: ''
};

export function MarketingConfigSubTab({
  sidecarConnected,
  profiles,
  selectedProfileId,
  runStatus,
  onSelectProfile,
  onSaveConfig,
  onClaimOwner,
  onResetProgress,
  onRunSingleProgram
}: MarketingConfigSubTabProps): React.ReactElement {
  const activeProfile = useMemo(
    () => profiles.find((p) => p.profileId === selectedProfileId) ?? null,
    [profiles, selectedProfileId]
  );

  const [draft, setDraft] = useState<MktConfigFormDraft | null>(() =>
    activeProfile ? configDtoToDraft(activeProfile.config) : null
  );
  const [runFields, setRunFields] = useState<MktOptionalRunFields>(EMPTY_RUN_FIELDS);
  const [dirty, setDirty] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);
  const [actionErrors, setActionErrors] = useState<string[]>([]);

  // Reset form when switching profile or when saved config changes cleanly
  useEffect(() => {
    if (!activeProfile) {
      setDraft(null);
      setDirty(false);
      setLocalNotice(null);
      setActionErrors([]);
      return;
    }
    setDraft(configDtoToDraft(activeProfile.config));
    setDirty(false);
    setActionErrors([]);
  }, [activeProfile?.profileId, activeProfile?.config.cfgUpdatedAt]);

  const updateDraft = <K extends keyof MktConfigFormDraft>(
    key: K,
    value: MktConfigFormDraft[K]
  ) => {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
    setDirty(true);
    setLocalNotice(null);
    setActionErrors([]);
  };

  const validationErrors = useMemo(() => {
    if (!draft) return [];
    return validateMktConfigDraft(draft, runFields);
  }, [draft, runFields]);

  const previewDate = useMemo(() => {
    const custom = parseDateInputLocal(runFields.customNgayBatDau);
    if (custom) return custom;
    return parseDateInputLocal(computeTomorrowDayKey()) ?? new Date();
  }, [runFields.customNgayBatDau]);

  const kmPreview = useMemo(
    () => (draft ? formatKmNamePreview(previewDate, draft.gioBatDau) : ''),
    [previewDate, draft?.gioBatDau]
  );
  const comboPreview = useMemo(() => formatComboNamePreview(previewDate), [previewDate]);

  const ownerMachine = (activeProfile?.config.ownerMachine ?? '').trim();

  const handleSave = async () => {
    if (!activeProfile || !draft) return;
    const errs = validateMktConfigDraft(draft);
    if (errs.length > 0) {
      setActionErrors(errs);
      return;
    }
    setBusyAction('save');
    setActionErrors([]);
    setLocalNotice(null);
    try {
      const saved = await onSaveConfig(draftToSaveConfigInput(activeProfile.profileId, draft));
      if (saved) {
        setDraft(configDtoToDraft(saved));
        setDirty(false);
        setLocalNotice({ level: 'ok', text: `Đã lưu cấu hình cho "${activeProfile.name}".` });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleClaimOwner = async () => {
    if (!activeProfile) return;
    if (
      dirty &&
      !window.confirm(
        'Bạn có thay đổi chưa lưu. Nhận máy chủ trì sẽ dùng cấu hình đã lưu hiện tại — tiếp tục?'
      )
    ) {
      return;
    }
    setBusyAction('claim');
    setLocalNotice(null);
    try {
      const saved = await onClaimOwner(activeProfile.profileId);
      if (saved) {
        setLocalNotice({
          level: 'ok',
          text: saved.ownerMachine
            ? `Đã nhận máy chủ trì: ${saved.ownerMachine}`
            : 'Đã gửi yêu cầu nhận máy chủ trì (chưa có Machine Code trong Hub).'
        });
      }
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunProgram = async (
    program: MktProgramKind,
    diagnosticMode: MktProgramKind | null = null
  ) => {
    if (!activeProfile || !draft) return;
    if (dirty) {
      const proceed = window.confirm(
        'Cấu hình có thay đổi chưa lưu. Vui lòng lưu trước khi chạy để dùng thông số mới — bấm OK để tiếp tục chạy với cấu hình đang lưu, Huỷ để quay lại lưu.'
      );
      if (!proceed) return;
    }
    const errs = validateMktProgramDraft(program, draft, runFields);
    if (errs.length > 0) {
      setActionErrors(errs);
      return;
    }
    setBusyAction(`run-${program}-${diagnosticMode ?? 'live'}`);
    setActionErrors([]);
    setLocalNotice(null);
    try {
      await onRunSingleProgram(activeProfile.profileId, program, {
        diagnosticMode,
        customTenKm: program === 'km' ? runFields.customTenKm.trim() || null : null,
        customTenCombo: program === 'combo' ? runFields.customTenCombo.trim() || null : null,
        customNgayBatDau:
          program === 'km' || program === 'combo'
            ? runFields.customNgayBatDau.trim() || null
            : null
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleReset = async (input: MktResetProgressInput, label: string, confirmMsg: string) => {
    if (!activeProfile) return;
    if (!window.confirm(confirmMsg)) return;
    setBusyAction(`reset-${label}`);
    setLocalNotice(null);
    try {
      const ok = await onResetProgress(input, label);
      if (ok) {
        setLocalNotice({ level: 'ok', text: `Đã ${label.toLowerCase()} cho "${activeProfile.name}".` });
      }
    } finally {
      setBusyAction(null);
    }
  };

  if (profiles.length === 0) {
    return (
      <section className="card">
        <div className="mkt-empty-box">
          Chưa có hồ sơ Marketing nào. Hãy sang sub-tab <strong>Tài khoản &amp; Tiến độ</strong> để
          nhập từ Check đơn / Xem hoặc đồng bộ Hub.
        </div>
      </section>
    );
  }

  return (
    <div className="mkt-config-wrap">
      {/* Profile Picker & Owner Machine */}
      <section className="card">
        <div className="mkt-config-top">
          <div className="field" style={{ flex: 1, minWidth: 180 }}>
            <label>Chọn hồ sơ Marketing</label>
            <select
              className="select"
              value={selectedProfileId ?? ''}
              onChange={(e) => {
                const val = Number(e.target.value);
                if (Number.isFinite(val) && val > 0) {
                  onSelectProfile(val);
                }
              }}
            >
              {profiles.map((p) => (
                <option key={p.profileId} value={p.profileId}>
                  {p.name}
                  {p.subaccountUser ? ` (${p.subaccountUser})` : ''} — {p.shopCount} shop
                </option>
              ))}
            </select>
          </div>
          <div className="mkt-owner-box">
            <span className="field-label">Máy chủ trì</span>
            <div className="row-wrap" style={{ alignItems: 'center' }}>
              <span className={`mkt-owner-badge ${ownerMachine ? 'has-owner' : 'no-owner'}`}>
                {ownerMachine || 'Chưa có máy chủ trì'}
              </span>
              <button
                type="button"
                className="btn btn-xs"
                disabled={!sidecarConnected || !activeProfile || busyAction !== null}
                onClick={() => void handleClaimOwner()}
              >
                {busyAction === 'claim' ? 'Đang nhận...' : 'Nhận máy chủ trì'}
              </button>
            </div>
          </div>
        </div>
        {activeProfile && (
          <div className="row-wrap muted">
            <span>Cập nhật cấu hình: {formatDateTimeShort(activeProfile.config.cfgUpdatedAt)}</span>
            {dirty && <span className="mkt-dirty-badge">● Chưa lưu thay đổi</span>}
          </div>
        )}
      </section>

      {!activeProfile || !draft ? (
        <section className="card">
          <div className="mkt-empty-box">Vui lòng chọn một hồ sơ ở trên để xem và sửa cấu hình.</div>
        </section>
      ) : (
        <>
          {/* Common Settings */}
          <section className="card">
            <div className="card-title">Thiết lập chung</div>
            <div className="mkt-cfg-grid">
              <div className="field">
                <label>Chu kỳ tự động (ngày, ≥ 1)</label>
                <input
                  type="number"
                  min={1}
                  step={1}
                  className="input"
                  value={draft.soNgay}
                  onChange={(e) => updateDraft('soNgay', e.target.value)}
                />
              </div>
              <div className="field">
                <label>Chọn sẵn chương trình (UI)</label>
                <div className="row-wrap" style={{ paddingTop: 5, gap: 12 }}>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={draft.chonFlash}
                      onChange={(e) => updateDraft('chonFlash', e.target.checked)}
                    />
                    <span>Flash Sale</span>
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={draft.chonKm}
                      onChange={(e) => updateDraft('chonKm', e.target.checked)}
                    />
                    <span>KM</span>
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      checked={draft.chonCombo}
                      onChange={(e) => updateDraft('chonCombo', e.target.checked)}
                    />
                    <span>Combo</span>
                  </label>
                </div>
              </div>
            </div>
          </section>

          {/* Section 1: Flash Sale */}
          <section className="card mkt-cfg-section">
            <div className="card-title-row">
              <span className="card-title">1. Flash Sale Của Shop</span>
              <span className="muted">
                Lượt thử hôm nay: {activeProfile.config.autoAttemptsFlash}/{MKT_DAILY_CAP.flash}
              </span>
            </div>

            <label className="checkbox-row mkt-toggle-row">
              <input
                type="checkbox"
                checked={draft.flashBat}
                onChange={(e) => updateDraft('flashBat', e.target.checked)}
              />
              <span>Tự động cả ngày [0,23) (hạn shop mới 22:15)</span>
            </label>

            <div className="mkt-cfg-grid">
              <div className="field">
                <label>% giảm hàng loạt (1–99)</label>
                <input
                  type="number"
                  min={1}
                  max={99}
                  step={1}
                  className="input"
                  value={draft.flashPhanTramGiam}
                  onChange={(e) => updateDraft('flashPhanTramGiam', e.target.value)}
                />
              </div>
              <div className="field">
                <label>SL SP tham gia/SP (1–9999)</label>
                <input
                  type="number"
                  min={1}
                  max={9999}
                  step={1}
                  className="input"
                  value={draft.flashSoLuongThamGia}
                  onChange={(e) => updateDraft('flashSoLuongThamGia', e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <label>Chế độ chọn SP</label>
              <div className="mkt-radio-group">
                <label className="mkt-radio-item">
                  <input
                    type="radio"
                    name={`flashCheDo-${activeProfile.profileId}`}
                    checked={draft.flashCheDo === 0}
                    onChange={() => updateDraft('flashCheDo', 0)}
                  />
                  <span>Theo doanh số (0)</span>
                </label>
                <label className="mkt-radio-item">
                  <input
                    type="radio"
                    name={`flashCheDo-${activeProfile.profileId}`}
                    checked={draft.flashCheDo === 1}
                    onChange={() => updateDraft('flashCheDo', 1)}
                  />
                  <span>Theo SKU (1 — không trùng SKU, quay vòng)</span>
                </label>
              </div>
            </div>

            <div className="mkt-ts-row">
              <span>Lần chạy cuối: {formatDateTimeShort(activeProfile.config.flashLanChayCuoi)}</span>
              <span>Lần thử tự động: {formatDateTimeShort(activeProfile.config.flashLanThuTuDong)}</span>
            </div>

            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-xs btn-shopee"
                disabled={!sidecarConnected || runStatus.running || busyAction !== null}
                onClick={() => void handleRunProgram('flash', null)}
              >
                Chạy Flash ngay
              </button>
              <button
                type="button"
                className="btn btn-xs"
                disabled={!sidecarConnected || runStatus.running || busyAction !== null}
                onClick={() => void handleRunProgram('flash', 'flash')}
              >
                Dò DOM Flash (Chỉ đọc)
              </button>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={!sidecarConnected || busyAction !== null}
                onClick={() =>
                  void handleReset(
                    { profileId: activeProfile.profileId, loai: kindToLoai('flash') },
                    'Xoá tiến độ Flash',
                    `Xoá tiến độ Flash Sale dở dang của "${activeProfile.name}"?`
                  )
                }
              >
                Xoá tiến độ Flash
              </button>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={!sidecarConnected || busyAction !== null}
                onClick={() =>
                  void handleReset(
                    {
                      profileId: activeProfile.profileId,
                      loai: kindToLoai('flash'),
                      resetFlashSku: true
                    },
                    'Xoá tiến độ SKU',
                    `Xoá toàn bộ lịch sử quay vòng SKU Flash của "${activeProfile.name}"?`
                  )
                }
              >
                Xoá tiến độ SKU
              </button>
            </div>
          </section>

          {/* Section 2: KM của Shop */}
          <section className="card mkt-cfg-section">
            <div className="card-title-row">
              <span className="card-title">2. KM của Shop (Chương Trình Của Shop)</span>
              <span className="muted">
                Lượt thử hôm nay: {activeProfile.config.autoAttemptsKm}/{MKT_DAILY_CAP.km}
              </span>
            </div>

            <label className="checkbox-row mkt-toggle-row">
              <input
                type="checkbox"
                checked={draft.tuDong}
                onChange={(e) => updateDraft('tuDong', e.target.checked)}
              />
              <span>Tự động cả ngày [0,24) (D+1 → D+1+180)</span>
            </label>

            <div className="mkt-cfg-grid-3">
              <div className="field">
                <label>Giờ bắt đầu (HH:mm)</label>
                <input
                  type="text"
                  className="input mono"
                  placeholder="09:30"
                  value={draft.gioBatDau}
                  onChange={(e) => updateDraft('gioBatDau', e.target.value)}
                />
              </div>
              <div className="field">
                <label>Giờ kết thúc (HH:mm)</label>
                <input
                  type="text"
                  className="input mono"
                  placeholder="23:59"
                  value={draft.gioKetThuc}
                  onChange={(e) => updateDraft('gioKetThuc', e.target.value)}
                />
              </div>
              <div className="field">
                <label>% giảm (1–99)</label>
                <input
                  type="number"
                  min={1}
                  max={99}
                  step={1}
                  className="input"
                  value={draft.phanTram}
                  onChange={(e) => updateDraft('phanTram', e.target.value)}
                />
              </div>
            </div>

            <div className="mkt-cfg-grid">
              <div className="field">
                <label>
                  Tên KM tuỳ chỉnh (chỉ lần chạy ngay, {runFields.customTenKm.length}/{MKT_TEN_KM_MAX})
                </label>
                <input
                  type="text"
                  maxLength={MKT_TEN_KM_MAX}
                  className="input"
                  placeholder={kmPreview}
                  value={runFields.customTenKm}
                  onChange={(e) =>
                    setRunFields((prev) => ({ ...prev, customTenKm: e.target.value }))
                  }
                />
              </div>
              <div className="field">
                <label>Ngày bắt đầu tuỳ chỉnh (tuỳ chọn, dùng chung KM/Combo)</label>
                <input
                  type="date"
                  className="input"
                  value={runFields.customNgayBatDau}
                  onChange={(e) =>
                    setRunFields((prev) => ({ ...prev, customNgayBatDau: e.target.value }))
                  }
                />
              </div>
            </div>
            <div className="mkt-preview-line">
              Xem trước tên mặc định: <strong className="mono">{kmPreview}</strong>
            </div>

            <div className="mkt-ts-row">
              <span>Lần chạy cuối: {formatDateTimeShort(activeProfile.config.lanChayCuoi)}</span>
              <span>Lần thử tự động: {formatDateTimeShort(activeProfile.config.lanThuTuDong)}</span>
            </div>

            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-xs btn-shopee"
                disabled={!sidecarConnected || runStatus.running || busyAction !== null}
                onClick={() => void handleRunProgram('km', null)}
              >
                Chạy KM ngay
              </button>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={!sidecarConnected || busyAction !== null}
                onClick={() =>
                  void handleReset(
                    { profileId: activeProfile.profileId, loai: kindToLoai('km') },
                    'Xoá tiến độ KM',
                    `Xoá tiến độ KM của Shop dở dang của "${activeProfile.name}"?`
                  )
                }
              >
                Xoá tiến độ KM
              </button>
            </div>
          </section>

          {/* Section 3: Combo Khuyến Mãi */}
          <section className="card mkt-cfg-section">
            <div className="card-title-row">
              <span className="card-title">3. Combo Khuyến Mãi</span>
              <span className="muted">
                Lượt thử hôm nay: {activeProfile.config.autoAttemptsCombo}/{MKT_DAILY_CAP.combo}
              </span>
            </div>

            <label className="checkbox-row mkt-toggle-row">
              <input
                type="checkbox"
                checked={draft.comboBat}
                onChange={(e) => updateDraft('comboBat', e.target.checked)}
              />
              <span>Tự động cả ngày [0,24) (D+1 → D+1+180)</span>
            </label>

            <div className="mkt-cfg-grid">
              <div className="field">
                <label>Giờ bắt đầu (HH:mm)</label>
                <input
                  type="text"
                  className="input mono"
                  placeholder="11:00"
                  value={draft.comboGioBatDau}
                  onChange={(e) => updateDraft('comboGioBatDau', e.target.value)}
                />
              </div>
              <div className="field">
                <label>Giờ kết thúc (HH:mm)</label>
                <input
                  type="text"
                  className="input mono"
                  placeholder="23:59"
                  value={draft.comboGioKetThuc}
                  onChange={(e) => updateDraft('comboGioKetThuc', e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <label>Loại combo (chỉ hỗ trợ 2 &amp; 3; không hỗ trợ loại 1)</label>
              <div className="mkt-radio-group">
                <label className="mkt-radio-item">
                  <input
                    type="radio"
                    name={`comboLoai-${activeProfile.profileId}`}
                    checked={draft.comboLoai === 3}
                    onChange={() => updateDraft('comboLoai', 3)}
                  />
                  <span>Giảm theo số tiền (3)</span>
                </label>
                <label className="mkt-radio-item">
                  <input
                    type="radio"
                    name={`comboLoai-${activeProfile.profileId}`}
                    checked={draft.comboLoai === 2}
                    onChange={() => updateDraft('comboLoai', 2)}
                  />
                  <span>Giảm theo % (2)</span>
                </label>
              </div>
            </div>

            <div className="mkt-cfg-grid-3">
              <div className="field">
                <label>Mua tối thiểu (SP, ≥ 2)</label>
                <input
                  type="number"
                  min={2}
                  step={1}
                  className="input"
                  value={draft.comboMuaSl}
                  onChange={(e) => updateDraft('comboMuaSl', e.target.value)}
                />
              </div>
              <div className="field">
                <label>
                  Mức giảm ({draft.comboLoai === 2 ? '1–99%' : '≥ 1đ'})
                </label>
                <input
                  type="number"
                  min={1}
                  max={draft.comboLoai === 2 ? 99 : undefined}
                  step={1}
                  className="input"
                  value={draft.comboGiam}
                  onChange={(e) => updateDraft('comboGiam', e.target.value)}
                />
              </div>
              <div className="field">
                <label>Giới hạn đặt hàng (≥ 1)</label>
                <input
                  type="number"
                  min={1}
                  step={1}
                  className="input"
                  value={draft.comboGioiHan}
                  onChange={(e) => updateDraft('comboGioiHan', e.target.value)}
                />
              </div>
            </div>

            <div className="field">
              <label>
                Tên Combo tuỳ chỉnh (chỉ lần chạy ngay, tối đa {MKT_TEN_COMBO_MAX} ký tự:{' '}
                <strong className={runFields.customTenCombo.length > MKT_TEN_COMBO_MAX ? 'mkt-err-text' : ''}>
                  {runFields.customTenCombo.length}/{MKT_TEN_COMBO_MAX}
                </strong>
                )
              </label>
              <input
                type="text"
                maxLength={MKT_TEN_COMBO_MAX}
                className="input"
                placeholder={comboPreview}
                value={runFields.customTenCombo}
                onChange={(e) =>
                  setRunFields((prev) => ({ ...prev, customTenCombo: e.target.value }))
                }
              />
            </div>
            <div className="mkt-preview-line">
              Xem trước tên mặc định:{' '}
              <strong className="mono">
                {comboPreview} ({comboPreview.length} ký tự)
              </strong>
            </div>

            <div className="mkt-ts-row">
              <span>Lần chạy cuối: {formatDateTimeShort(activeProfile.config.comboLanChayCuoi)}</span>
              <span>Lần thử tự động: {formatDateTimeShort(activeProfile.config.comboLanThuTuDong)}</span>
            </div>

            <div className="row-wrap">
              <button
                type="button"
                className="btn btn-xs btn-shopee"
                disabled={!sidecarConnected || runStatus.running || busyAction !== null}
                onClick={() => void handleRunProgram('combo', null)}
              >
                Chạy Combo ngay
              </button>
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={!sidecarConnected || busyAction !== null}
                onClick={() =>
                  void handleReset(
                    { profileId: activeProfile.profileId, loai: kindToLoai('combo') },
                    'Xoá tiến độ Combo',
                    `Xoá tiến độ Combo KM dở dang của "${activeProfile.name}"?`
                  )
                }
              >
                Xoá tiến độ Combo
              </button>
            </div>
          </section>

          {/* Sticky Footer */}
          <div className="mkt-sticky-footer">
            {(validationErrors.length > 0 || actionErrors.length > 0) && (
              <div className="mkt-validation-box" role="alert">
                {Array.from(new Set([...validationErrors, ...actionErrors])).map((msg) => (
                  <div key={msg}>• {msg}</div>
                ))}
              </div>
            )}
            {localNotice && (
              <div className={`mkt-notice ${localNotice.level === 'ok' ? 'is-ok' : 'is-warn'}`}>
                {localNotice.text}
              </div>
            )}
            <div className="mkt-footer-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={
                  !sidecarConnected ||
                  busyAction !== null ||
                  validationErrors.length > 0
                }
                onClick={() => void handleSave()}
              >
                {busyAction === 'save' ? 'Đang lưu...' : 'Lưu cấu hình'}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={!sidecarConnected || busyAction !== null}
                onClick={() =>
                  void handleReset(
                    { profileId: activeProfile.profileId },
                    'Xoá toàn bộ tiến độ dở',
                    `Xoá TOÀN BỘ tiến độ dở (Flash, KM, Combo) của "${activeProfile.name}"?`
                  )
                }
              >
                Xoá toàn bộ tiến độ dở
              </button>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
