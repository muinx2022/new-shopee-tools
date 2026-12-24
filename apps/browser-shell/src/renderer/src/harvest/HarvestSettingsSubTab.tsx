import React, { useEffect, useMemo, useState } from 'react';
import {
  formatMaskedProxyHv,
  parseStrictIntHv,
  type BrowserProfileDto,
  type HarvestSettingsDto
} from './types';

interface HarvestSettingsSubTabProps {
  sidecarConnected: boolean;
  profiles: BrowserProfileDto[];
  settings: HarvestSettingsDto;
  onSaveSettings: (
    next: HarvestSettingsDto,
    opts?: { rescan?: boolean; noticeText?: string }
  ) => Promise<HarvestSettingsDto | null>;
  onPickDirectory: (defaultPath?: string, title?: string) => Promise<string | null>;
}

export function HarvestSettingsSubTab({
  sidecarConnected,
  profiles,
  settings,
  onSaveSettings,
  onPickDirectory
}: HarvestSettingsSubTabProps): React.ReactElement {
  const [maxAgeDaysDraft, setMaxAgeDaysDraft] = useState(String(settings.maxAgeDays));
  const [rowsPerAccountDraft, setRowsPerAccountDraft] = useState(String(settings.rowsPerAccount));
  const [restMinDraft, setRestMinDraft] = useState(String(settings.restMinSeconds));
  const [restMaxDraft, setRestMaxDraft] = useState(String(settings.restMaxSeconds));
  const [autoSaveMedia, setAutoSaveMedia] = useState(settings.autoSaveMedia);
  const [pushSourceImagesToHub, setPushSourceImagesToHub] = useState(settings.pushSourceImagesToHub);
  const [localImagesDir, setLocalImagesDir] = useState(settings.localImagesDir);
  const [localVideosDir, setLocalVideosDir] = useState(settings.localVideosDir);

  const [validationErrors, setValidationErrors] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [localNotice, setLocalNotice] = useState<string | null>(null);

  useEffect(() => {
    setMaxAgeDaysDraft(String(settings.maxAgeDays));
    setRowsPerAccountDraft(String(settings.rowsPerAccount));
    setRestMinDraft(String(settings.restMinSeconds));
    setRestMaxDraft(String(settings.restMaxSeconds));
    setAutoSaveMedia(settings.autoSaveMedia);
    setPushSourceImagesToHub(settings.pushSourceImagesToHub);
    setLocalImagesDir(settings.localImagesDir);
    setLocalVideosDir(settings.localVideosDir);
  }, [settings]);

  const harvestProfiles = useMemo(
    () => profiles.filter((p) => p.lane === 'harvest'),
    [profiles]
  );

  const handlePickImagesDir = async () => {
    const picked = await onPickDirectory(localImagesDir || undefined, 'Chọn thư mục lưu ảnh gốc cục bộ');
    if (picked) {
      setLocalImagesDir(picked);
      setLocalNotice(null);
    }
  };

  const handlePickVideosDir = async () => {
    const picked = await onPickDirectory(localVideosDir || undefined, 'Chọn thư mục lưu video cục bộ');
    if (picked) {
      setLocalVideosDir(picked);
      setLocalNotice(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalNotice(null);

    const errors: string[] = [];
    const maxAgeDays = parseStrictIntHv(maxAgeDaysDraft);
    const rowsPerAccount = parseStrictIntHv(rowsPerAccountDraft);
    const restMinSeconds = parseStrictIntHv(restMinDraft);
    const restMaxSeconds = parseStrictIntHv(restMaxDraft);

    if (maxAgeDays === null || maxAgeDays < 1 || maxAgeDays > 3650) {
      errors.push('Hạn dùng dữ liệu (ngày) phải là số nguyên từ 1 đến 3650.');
    }
    if (rowsPerAccount === null || rowsPerAccount < 1) {
      errors.push('Số dòng mỗi tài khoản trước khi xoay phải là số nguyên >= 1.');
    }
    if (restMinSeconds === null || restMinSeconds < 0) {
      errors.push('Nghỉ tối thiểu giữa 2 SP (giây) phải là số nguyên >= 0.');
    }
    if (restMaxSeconds === null || restMaxSeconds < 0) {
      errors.push('Nghỉ tối đa giữa 2 SP (giây) phải là số nguyên >= 0.');
    } else if (restMinSeconds !== null && restMaxSeconds < restMinSeconds) {
      errors.push('Nghỉ tối đa phải >= Nghỉ tối thiểu.');
    }

    if (errors.length > 0) {
      setValidationErrors(errors);
      return;
    }

    setValidationErrors([]);
    setSaving(true);
    try {
      const next: HarvestSettingsDto = {
        ...settings,
        maxAgeDays: maxAgeDays!,
        rowsPerAccount: rowsPerAccount!,
        restMinSeconds: restMinSeconds!,
        restMaxSeconds: restMaxSeconds!,
        autoSaveMedia,
        pushSourceImagesToHub,
        localImagesDir: localImagesDir.trim(),
        localVideosDir: localVideosDir.trim()
      };
      const saved = await onSaveSettings(next, {
        rescan: next.maxAgeDays !== settings.maxAgeDays && Boolean(next.workbookPath),
        noticeText: 'Đã lưu cài đặt Harvest.'
      });
      if (saved) {
        setLocalNotice('Đã lưu cài đặt Harvest thành công.');
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="hv-settings-wrap">
      <form className="card" onSubmit={(e) => void handleSubmit(e)}>
        <div className="card-title">Tham số cào & xoay tài khoản</div>

        <div className="hv-cfg-grid">
          <div className="field">
            <label htmlFor="hv-max-age">Hạn dùng dữ liệu (ngày, maxAgeDays)</label>
            <input
              id="hv-max-age"
              type="number"
              min={1}
              max={3650}
              step={1}
              className="input hv-tabular"
              value={maxAgeDaysDraft}
              onChange={(e) => setMaxAgeDaysDraft(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="hv-rows-per-acc">Số dòng / tài khoản trước khi xoay (rowsPerAccount)</label>
            <input
              id="hv-rows-per-acc"
              type="number"
              min={1}
              step={1}
              className="input hv-tabular"
              value={rowsPerAccountDraft}
              onChange={(e) => setRowsPerAccountDraft(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="hv-rest-min">Nghỉ tối thiểu giữa 2 SP (giây, restMinSeconds)</label>
            <input
              id="hv-rest-min"
              type="number"
              min={0}
              step={1}
              className="input hv-tabular"
              value={restMinDraft}
              onChange={(e) => setRestMinDraft(e.target.value)}
            />
          </div>

          <div className="field">
            <label htmlFor="hv-rest-max">Nghỉ tối đa giữa 2 SP (giây, restMaxSeconds)</label>
            <input
              id="hv-rest-max"
              type="number"
              min={0}
              step={1}
              className="input hv-tabular"
              value={restMaxDraft}
              onChange={(e) => setRestMaxDraft(e.target.value)}
            />
          </div>
        </div>

        <div className="hv-toggle-group">
          <label className="checkbox-row hv-toggle-row">
            <input
              type="checkbox"
              checked={autoSaveMedia}
              onChange={(e) => setAutoSaveMedia(e.target.checked)}
            />
            <span>Tự động tải ảnh gốc cục bộ (autoSaveMedia)</span>
          </label>
          <label className="checkbox-row hv-toggle-row">
            <input
              type="checkbox"
              checked={pushSourceImagesToHub}
              onChange={(e) => setPushSourceImagesToHub(e.target.checked)}
            />
            <span>Đẩy ảnh gốc lên Hub (pushSourceImagesToHub)</span>
          </label>
        </div>

        <div className="field">
          <label htmlFor="hv-images-dir">Thư mục lưu ảnh cục bộ (localImagesDir)</label>
          <div className="hv-dir-row">
            <input
              id="hv-images-dir"
              className="input mono"
              value={localImagesDir}
              onChange={(e) => setLocalImagesDir(e.target.value)}
              placeholder="Để trống để dùng thư mục mặc định trong dataDir..."
            />
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected}
              onClick={() => void handlePickImagesDir()}
            >
              Chọn...
            </button>
          </div>
        </div>

        <div className="field">
          <label htmlFor="hv-videos-dir">Thư mục lưu video cục bộ (localVideosDir)</label>
          <div className="hv-dir-row">
            <input
              id="hv-videos-dir"
              className="input mono"
              value={localVideosDir}
              onChange={(e) => setLocalVideosDir(e.target.value)}
              placeholder="Để trống để dùng thư mục mặc định trong dataDir..."
            />
            <button
              type="button"
              className="btn btn-xs"
              disabled={!sidecarConnected}
              onClick={() => void handlePickVideosDir()}
            >
              Chọn...
            </button>
          </div>
        </div>

        {validationErrors.length > 0 && (
          <div className="hv-validation-box" role="alert">
            {validationErrors.map((err, idx) => (
              <div key={`${idx}-${err}`}>• {err}</div>
            ))}
          </div>
        )}

        {localNotice && (
          <div className="hv-notice hv-notice-ok">{localNotice}</div>
        )}

        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={!sidecarConnected || saving}
          >
            {saving ? 'Đang lưu...' : 'Lưu cài đặt'}
          </button>
        </div>
      </form>

      {/* Quick overview table of harvest profiles & masked proxy URLs */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">Tổng quan hồ sơ Harvest ({harvestProfiles.length})</span>
          <span className="muted">Quản lý chi tiết ở tab Hồ sơ & Shop</span>
        </div>

        {harvestProfiles.length === 0 ? (
          <div className="hv-empty-box">
            Chưa có hồ sơ <strong>lane = harvest</strong> nào. Hãy tạo hồ sơ mới ở tab{' '}
            <strong>Hồ sơ & Shop</strong>.
          </div>
        ) : (
          <div className="hv-table-wrap">
            <table className="hv-table">
              <thead>
                <tr>
                  <th>Tên hồ sơ</th>
                  <th>Kiểu đăng nhập</th>
                  <th>Proxy (đã che mật khẩu)</th>
                  <th>Ghi chú</th>
                </tr>
              </thead>
              <tbody>
                {harvestProfiles.map((p) => (
                  <tr key={p.id}>
                    <td style={{ fontWeight: 600 }}>{p.name}</td>
                    <td>{p.loginType === 'subaccount' ? 'Subaccount' : 'Đăng nhập thẳng'}</td>
                    <td className="mono">{formatMaskedProxyHv(p.proxyUrl)}</td>
                    <td className="muted">{p.notes?.trim() || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
