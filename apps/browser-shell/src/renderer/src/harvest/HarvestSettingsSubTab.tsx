import React, { useEffect, useMemo, useState } from 'react';
import {
  parseStrictIntHv,
  type HarvestAccountsBundleDto,
  type HarvestSettingsDto
} from './types';

interface HarvestSettingsSubTabProps {
  sidecarConnected: boolean;
  accountsBundle: HarvestAccountsBundleDto;
  settings: HarvestSettingsDto;
  onSaveSettings: (
    next: HarvestSettingsDto,
    opts?: { rescan?: boolean; noticeText?: string }
  ) => Promise<HarvestSettingsDto | null>;
  onPickDirectory: (defaultPath?: string, title?: string) => Promise<string | null>;
  onNavigateToAccounts: () => void;
}

export function HarvestSettingsSubTab({
  sidecarConnected,
  accountsBundle,
  settings,
  onSaveSettings,
  onPickDirectory,
  onNavigateToAccounts
}: HarvestSettingsSubTabProps): React.ReactElement {
  const [maxAgeDaysDraft, setMaxAgeDaysDraft] = useState(String(settings.maxAgeDays));
  const [rowsPerAccountDraft, setRowsPerAccountDraft] = useState(String(settings.rowsPerAccount));
  const [parallelCountDraft, setParallelCountDraft] = useState(String(settings.parallelCount ?? 1));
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
    setParallelCountDraft(String(settings.parallelCount ?? 1));
    setRestMinDraft(String(settings.restMinSeconds));
    setRestMaxDraft(String(settings.restMaxSeconds));
    setAutoSaveMedia(settings.autoSaveMedia);
    setPushSourceImagesToHub(settings.pushSourceImagesToHub);
    setLocalImagesDir(settings.localImagesDir);
    setLocalVideosDir(settings.localVideosDir);
  }, [settings]);

  const summary = useMemo(() => {
    let usable = 0;
    let errored = 0;
    for (const acc of accountsBundle.accounts) {
      if (acc.disabled || acc.lastError || acc.captchaUrl) errored++;
      else usable++;
    }
    return {
      usable,
      errored,
      total: accountsBundle.accounts.length
    };
  }, [accountsBundle.accounts]);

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
    const parallelCount = parseStrictIntHv(parallelCountDraft);
    const restMinSeconds = parseStrictIntHv(restMinDraft);
    const restMaxSeconds = parseStrictIntHv(restMaxDraft);

    if (maxAgeDays === null || maxAgeDays < 1 || maxAgeDays > 3650) {
      errors.push('Hạn dùng dữ liệu (ngày) phải là số nguyên từ 1 đến 3650.');
    }
    if (rowsPerAccount === null || rowsPerAccount < 1) {
      errors.push('Số dòng mỗi tài khoản trước khi xoay phải là số nguyên >= 1.');
    }
    if (parallelCount === null || parallelCount < 1 || parallelCount > 5) {
      errors.push('Số tiến trình chạy song song phải là số nguyên từ 1 đến 5.');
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
        parallelCount: parallelCount!,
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
        <div className="card-title">Tham số cào &amp; xoay tài khoản</div>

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
            <label htmlFor="hv-parallel-count">Số tiến trình chạy song song (1–5, parallelCount)</label>
            <input
              id="hv-parallel-count"
              type="number"
              min={1}
              max={5}
              step={1}
              className="input hv-tabular"
              value={parallelCountDraft}
              onChange={(e) => setParallelCountDraft(e.target.value)}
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

      {/* Summary card of isolated Harvest Buyer accounts & KiotProxy pool */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">Kho Tài khoản Shopee Buyer &amp; KiotProxy</span>
          <button
            type="button"
            className="btn btn-xs btn-primary"
            onClick={onNavigateToAccounts}
          >
            Mở Tài khoản &amp; KiotProxy
          </button>
        </div>

        <div className="hv-stats-grid">
          <div className="hv-stat-card">
            <div className="hv-stat-label">Acc Buyer khả dụng</div>
            <div className="hv-stat-value hv-tone-ok-text">{summary.usable}</div>
            <div className="hv-stat-sub">Tổng {summary.total} acc</div>
          </div>
          <div className="hv-stat-card">
            <div className="hv-stat-label">Lỗi / Captcha</div>
            <div className={`hv-stat-value ${summary.errored > 0 ? 'hv-tone-warn-text' : ''}`}>
              {summary.errored}
            </div>
            <div className="hv-stat-sub">Tách riêng khỏi hồ sơ Seller</div>
          </div>
          <div className="hv-stat-card">
            <div className="hv-stat-label">Kho KiotProxy chung</div>
            <div className="hv-stat-value hv-tone-info-text">
              {accountsBundle.proxyPool.entries.length}
            </div>
            <div className="hv-stat-sub">
              {accountsBundle.proxyPool.overrideAccountProxy
                ? 'Xoay vòng cho mọi acc'
                : 'Chỉ cấp cho acc chưa gắn'}
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}
