import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  PmExportBatchDto,
  PmExportSettingsDto,
  PmHubStorageStatsDto,
  PmUnblockPreviewDto
} from '@new-shopee-tools/shared-contracts';
import {
  areExportSettingsEqual,
  formatBytes,
  mergeImportedSettingsPreservingCurrent
} from './export-utils';

interface SettingsSubTabProps {
  sharedSettings: PmExportSettingsDto | null;
  onSettingsUpdated: (next: PmExportSettingsDto) => void;
  onError: (msg: string | null) => void;
}

const DEFAULT_SETTINGS: PmExportSettingsDto = {
  sizeChartImagePath: '',
  exportDirectory: '',
  skipMissingHubImages: false,
  sharedWorkbookPath: '',
  sharedSheetMode: 'match',
  sharedSheet: '',
  sharedFromRow: 0,
  sharedToRow: 0,
  sharedTemplatePaths: [],
  dropOutOfStock: false,
  allowDuplicateLinks: false,
  localVideoDirectory: '',
  videoSourcePath: '',
  videoSourceSheet: ''
};

type BatchConfirmState =
  | { kind: 'clearBatch'; batch: PmExportBatchDto }
  | { kind: 'clearAll' }
  | { kind: 'unblock'; batch: PmExportBatchDto; preview: PmUnblockPreviewDto }
  | null;

export function SettingsSubTab({
  sharedSettings,
  onSettingsUpdated,
  onError
}: SettingsSubTabProps): React.ReactElement {
  const api = window.shopeeApp;

  const [settings, setSettings] = useState<PmExportSettingsDto>(DEFAULT_SETTINGS);
  const [legacyAvailable, setLegacyAvailable] = useState(false);
  const [legacyPath, setLegacyPath] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  const [importingLegacy, setImportingLegacy] = useState(false);

  const hydratedRef = useRef(false);
  const lastSavedSettingsRef = useRef<PmExportSettingsDto | null>(null);

  const [batches, setBatches] = useState<PmExportBatchDto[]>([]);
  const [loadingBatches, setLoadingBatches] = useState(false);
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchConfirm, setBatchConfirm] = useState<BatchConfirmState>(null);

  const [storage, setStorage] = useState<PmHubStorageStatsDto | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);
  const [loadingStorage, setLoadingStorage] = useState(false);
  const [showDeleteAllConfirm, setShowDeleteAllConfirm] = useState(false);
  const [deleteConfirmWord, setDeleteConfirmWord] = useState('');
  const [deletingAllSources, setDeletingAllSources] = useState(false);

  const [notice, setNotice] = useState<{ level: 'ok' | 'warn'; text: string } | null>(null);

  const loadConfig = useCallback(async () => {
    try {
      const bundle = await api.productMan.getExportConfig();
      setSettings(bundle.settings);
      setLegacyAvailable(bundle.legacyConfigAvailable);
      setLegacyPath(bundle.legacyConfigPath);
      lastSavedSettingsRef.current = bundle.settings;
      hydratedRef.current = true;
      onSettingsUpdated(bundle.settings);
      onError(null);
      return bundle;
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
      return null;
    }
  }, [api, onError, onSettingsUpdated]);

  useEffect(() => {
    if (!sharedSettings || !hydratedRef.current) return;
    if (
      lastSavedSettingsRef.current &&
      areExportSettingsEqual(sharedSettings, lastSavedSettingsRef.current)
    ) {
      return;
    }
    lastSavedSettingsRef.current = sharedSettings;
    setSettings(sharedSettings);
  }, [sharedSettings]);

  const loadBatches = useCallback(async () => {
    setLoadingBatches(true);
    try {
      const list = await api.productMan.listBatches();
      setBatches(list);
      setSelectedBatchId((prev) => {
        if (prev && list.some((b) => b.batchId === prev)) return prev;
        return list[0]?.batchId ?? null;
      });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingBatches(false);
    }
  }, [api, onError]);

  const loadStorage = useCallback(async () => {
    setLoadingStorage(true);
    try {
      const stats = await api.productMan.getHubStorage();
      setStorage(stats);
      setStorageError(null);
    } catch (err) {
      setStorage(null);
      setStorageError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingStorage(false);
    }
  }, [api]);

  useEffect(() => {
    void loadConfig();
    void loadBatches();
    void loadStorage();
  }, [loadConfig, loadBatches, loadStorage]);

  const selectedBatch = useMemo(
    () => batches.find((b) => b.batchId === selectedBatchId) ?? null,
    [batches, selectedBatchId]
  );

  const saveSettingsNow = useCallback(
    async (nextSettings: PmExportSettingsDto, successText?: string) => {
      setSavingSettings(true);
      try {
        const res = await api.productMan.saveExportSettings(nextSettings);
        lastSavedSettingsRef.current = res.settings;
        setSettings(res.settings);
        onSettingsUpdated(res.settings);
        if (successText) {
          setNotice({ level: 'ok', text: successText });
        }
        onError(null);
        return res.settings;
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
        return null;
      } finally {
        setSavingSettings(false);
      }
    },
    [api, onError, onSettingsUpdated]
  );

  const handleSaveSettings = async () => {
    const next: PmExportSettingsDto = {
      ...settings,
      localVideoDirectory: (settings.localVideoDirectory ?? '').trim(),
      videoSourcePath: settings.videoSourcePath ?? '',
      videoSourceSheet: settings.videoSourceSheet ?? ''
    };
    await saveSettingsNow(next, 'Đã lưu cấu hình xuất Excel.');
  };

  const handleImportLegacy = async () => {
    setImportingLegacy(true);
    try {
      const currentSnapshot = settings;
      const res = await api.productMan.importLegacyConfig();
      const bundle = await api.productMan.getExportConfig();
      setLegacyAvailable(bundle.legacyConfigAvailable);
      setLegacyPath(bundle.legacyConfigPath);
      const merged = mergeImportedSettingsPreservingCurrent(bundle.settings, currentSnapshot);
      if (!areExportSettingsEqual(merged, bundle.settings)) {
        await saveSettingsNow(merged);
      } else {
        lastSavedSettingsRef.current = bundle.settings;
        setSettings(bundle.settings);
        onSettingsUpdated(bundle.settings);
      }
      setNotice({ level: 'ok', text: res.message });
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setImportingLegacy(false);
    }
  };

  const handlePickSizeChart = async () => {
    try {
      const picked = await api.productMan.pickSizeChart(settings.sizeChartImagePath || undefined);
      if (picked) {
        const next = { ...settings, sizeChartImagePath: picked };
        setSettings(next);
        await saveSettingsNow(next);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickExportFolder = async () => {
    try {
      const picked = await api.productMan.pickExportFolder(settings.exportDirectory || undefined);
      if (picked) {
        const next = { ...settings, exportDirectory: picked };
        setSettings(next);
        await saveSettingsNow(next);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePickVideoFolder = async () => {
    try {
      const picked = await api.productMan.pickVideoFolder(
        (settings.localVideoDirectory ?? '').trim() || undefined
      );
      if (picked) {
        const next = { ...settings, localVideoDirectory: picked };
        setSettings(next);
        await saveSettingsNow(next);
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOpenFolder = async (folderPath: string) => {
    try {
      const res = await api.productMan.openFolder(folderPath);
      if (!res.ok) onError(res.error || 'Không mở được thư mục.');
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleStartUnblockPreview = async () => {
    if (!selectedBatch) return;
    setBatchBusy(true);
    try {
      const preview = await api.productMan.previewUnblockBatch(selectedBatch.batchId);
      setBatchConfirm({ kind: 'unblock', batch: selectedBatch, preview });
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleConfirmBatchAction = async () => {
    if (!batchConfirm) return;
    setBatchBusy(true);
    try {
      if (batchConfirm.kind === 'clearBatch') {
        const res = await api.productMan.clearBatch(batchConfirm.batch.batchId);
        setNotice({ level: res.failed > 0 ? 'warn' : 'ok', text: res.message });
      } else if (batchConfirm.kind === 'clearAll') {
        const res = await api.productMan.clearAllBatches();
        setNotice({
          level: res.errorBatches > 0 || res.failed > 0 ? 'warn' : 'ok',
          text: res.message
        });
      } else {
        const res = await api.productMan.unblockBatch(batchConfirm.batch.batchId);
        setNotice({ level: 'ok', text: res.message });
      }
      setBatchConfirm(null);
      await Promise.all([loadBatches(), loadStorage()]);
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBatchBusy(false);
    }
  };

  const handleDeleteAllSourceImages = async () => {
    if (deleteConfirmWord.trim() !== 'XOA') return;
    setDeletingAllSources(true);
    try {
      const res = await api.productMan.deleteAllSourceImages('XOA');
      setNotice({ level: res.remaining > 0 ? 'warn' : 'ok', text: res.message });
      setShowDeleteAllConfirm(false);
      setDeleteConfirmWord('');
      await Promise.all([loadStorage(), loadBatches()]);
      onError(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeletingAllSources(false);
    }
  };

  return (
    <div className="pm-export-grid">
      {notice && (
        <div
          className={`progress-banner ${notice.level === 'warn' ? 'human' : ''}`}
          style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}
        >
          <span>{notice.text}</span>
          <button
            type="button"
            className="btn btn-xs btn-ghost"
            onClick={() => setNotice(null)}
          >
            Đóng
          </button>
        </div>
      )}

      {/* 1. Global Export Settings Card */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">Cấu hình xuất Excel chung</span>
          <span
            className={`badge ${legacyAvailable ? 'badge-live' : 'badge-draft'}`}
            title={legacyPath}
          >
            {legacyAvailable ? 'Có cấu hình cũ' : 'Không thấy cấu hình cũ'}
          </span>
        </div>

        <div className="field">
          <label>Ảnh bảng size dùng chung</label>
          <div className="row">
            <input
              className="input mono"
              value={settings.sizeChartImagePath}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, sizeChartImagePath: e.target.value }))
              }
              placeholder="Đường dẫn ảnh (.jpg / .png)…"
            />
            <button type="button" className="btn btn-xs" onClick={() => void handlePickSizeChart()}>
              Chọn…
            </button>
          </div>
        </div>

        <div className="field">
          <label>Thư mục ghi file xuất</label>
          <div className="row">
            <input
              className="input mono"
              value={settings.exportDirectory}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, exportDirectory: e.target.value }))
              }
              placeholder="Thư mục lưu file xlsx…"
            />
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => void handlePickExportFolder()}
            >
              Chọn…
            </button>
            {settings.exportDirectory.trim() && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => void handleOpenFolder(settings.exportDirectory)}
              >
                Mở thư mục
              </button>
            )}
          </div>
        </div>

        <div className="field">
          <label>Thư mục video cục bộ (Harvest)</label>
          <div className="row">
            <input
              className="input mono"
              value={settings.localVideoDirectory ?? ''}
              onChange={(e) =>
                setSettings((prev) => ({ ...prev, localVideoDirectory: e.target.value }))
              }
              placeholder="Mặc định: D:\\shopee-videos"
            />
            <button
              type="button"
              className="btn btn-xs"
              onClick={() => void handlePickVideoFolder()}
            >
              Chọn thư mục…
            </button>
            {(settings.localVideoDirectory ?? '').trim() && (
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => void handleOpenFolder((settings.localVideoDirectory ?? '').trim())}
              >
                Mở thư mục
              </button>
            )}
          </div>
          <span className="muted">
            Để trống sẽ dùng mặc định <span className="mono">D:\shopee-videos</span> và tự tải từ Hub nếu máy không có ổ video.
          </span>
        </div>

        <div className="field">
          <label>Ảnh chưa có trên Hub</label>
          <div className="row-wrap" style={{ gap: 12 }}>
            <label className="checkbox-row">
              <input
                type="radio"
                name="pmSettingsMissingHubImages"
                checked={!settings.skipMissingHubImages}
                onChange={() => {
                  const next = { ...settings, skipMissingHubImages: false };
                  setSettings(next);
                  void saveSettingsNow(next);
                }}
              />
              Tải từ CDN
            </label>
            <label className="checkbox-row">
              <input
                type="radio"
                name="pmSettingsMissingHubImages"
                checked={settings.skipMissingHubImages}
                onChange={() => {
                  const next = { ...settings, skipMissingHubImages: true };
                  setSettings(next);
                  void saveSettingsNow(next);
                }}
              />
              Bỏ SP
            </label>
          </div>
        </div>

        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-primary"
            disabled={savingSettings}
            onClick={() => void handleSaveSettings()}
          >
            {savingSettings ? 'Đang lưu…' : 'Lưu cấu hình'}
          </button>
          <button
            type="button"
            className="btn"
            disabled={importingLegacy || !legacyAvailable}
            title={legacyPath || 'Đường dẫn cấu hình Shopee Tools cũ'}
            onClick={() => void handleImportLegacy()}
          >
            {importingLegacy ? 'Đang nhập…' : 'Nhập cấu hình từ Shopee Tools cũ'}
          </button>
        </div>
      </section>

      {/* 2. Batches Card */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">Ảnh tạm theo lượt ({batches.length})</span>
          <button
            type="button"
            className="btn btn-xs"
            disabled={loadingBatches}
            onClick={() => {
              void loadBatches();
              void loadStorage();
            }}
          >
            {loadingBatches ? 'Đang tải…' : 'Làm mới'}
          </button>
        </div>

        <div className="pm-warning-box">
          Chỉ xoá ảnh tạm của một lượt <strong>sau khi đã upload file xlsx lên Shopee xong</strong>.
          Nếu xoá sớm, Shopee có thể tải thiếu ảnh khi xử lý Mass Upload.
        </div>

        <div className="shop-list-wrap" style={{ maxHeight: 220 }}>
          <table className="shop-table pm-batch-table">
            <thead>
              <tr>
                <th>Ngày</th>
                <th>Shop</th>
                <th>Trạng thái</th>
                <th>Ảnh</th>
                <th>Đã xoá?</th>
              </tr>
            </thead>
            <tbody>
              {batches.length === 0 ? (
                <tr>
                  <td colSpan={5} className="muted" style={{ textAlign: 'center', padding: 12 }}>
                    Chưa có lượt xuất nào trong sổ upload.db.
                  </td>
                </tr>
              ) : (
                batches.map((b) => (
                  <tr
                    key={b.batchId}
                    className={`shop-row ${b.batchId === selectedBatchId ? 'selected' : ''}`}
                    onClick={() => {
                      setSelectedBatchId(b.batchId);
                      setBatchConfirm(null);
                    }}
                  >
                    <td className="mono">{b.whenText}</td>
                    <td>
                      <div className="shop-name" title={b.shopLabel}>
                        {b.shopLabel}
                      </div>
                      <div className="shop-sub">
                        {b.products} SP · {b.files} file
                      </div>
                    </td>
                    <td>{b.stateText}</td>
                    <td title={`${b.hubImages} Hub / ${b.cdnImages} CDN`}>{b.images}</td>
                    <td>
                      <span className={`badge ${b.cleared ? 'badge-live' : 'badge-draft'}`}>
                        {b.clearedText}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {selectedBatch && (
          <div className="pm-section">
            <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
              <span className="muted">
                <strong>{selectedBatch.shopLabel}</strong> · {selectedBatch.whenText}
              </span>
              <span className="mono muted">{selectedBatch.batchId}</span>
            </div>
            <div className="muted">
              Hết hạn ảnh: <strong>{selectedBatch.expiryText}</strong> · Nguồn: {selectedBatch.hubImages} Hub / {selectedBatch.cdnImages} CDN
            </div>
            {selectedBatch.outputDir && (
              <div className="row" style={{ justifyContent: 'space-between' }}>
                <span className="mono muted" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={selectedBatch.outputDir}>
                  {selectedBatch.outputDir}
                </span>
                <button
                  type="button"
                  className="btn btn-xs"
                  onClick={() => void handleOpenFolder(selectedBatch.outputDir!)}
                >
                  Mở thư mục
                </button>
              </div>
            )}
          </div>
        )}

        <div className="row-wrap">
          <button
            type="button"
            className="btn btn-xs btn-danger"
            disabled={!selectedBatch || selectedBatch.cleared || batchBusy}
            onClick={() =>
              selectedBatch && setBatchConfirm({ kind: 'clearBatch', batch: selectedBatch })
            }
          >
            Xoá ảnh tạm của lượt
          </button>
          <button
            type="button"
            className="btn btn-xs btn-danger"
            disabled={batches.every((b) => b.cleared) || batchBusy}
            onClick={() => setBatchConfirm({ kind: 'clearAll' })}
          >
            Xoá tất cả ảnh tạm
          </button>
          <button
            type="button"
            className="btn btn-xs"
            disabled={!selectedBatch || batchBusy}
            onClick={() => void handleStartUnblockPreview()}
          >
            Lượt này không đẩy lên Shopee
          </button>
        </div>

        {batchConfirm && (
          <div className="confirm-box danger">
            {batchConfirm.kind === 'clearBatch' && (
              <div style={{ fontSize: 12 }}>
                Xoá ảnh tạm của lượt <strong>{batchConfirm.batch.shopLabel}</strong> ({batchConfirm.batch.whenText}, {batchConfirm.batch.images} ảnh)?
              </div>
            )}
            {batchConfirm.kind === 'clearAll' && (
              <div style={{ fontSize: 12 }}>
                Xoá ảnh tạm cho <strong>tất cả các lượt chưa xoá</strong>? Hãy chắc chắn các file xlsx đã được upload lên Shopee.
              </div>
            )}
            {batchConfirm.kind === 'unblock' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 12 }}>
                <div style={{ fontWeight: 700 }}>
                  Gỡ sổ lượt {batchConfirm.batch.shopLabel} ({batchConfirm.batch.whenText})?
                </div>
                <div>{batchConfirm.preview.message}</div>
                <div className="muted" style={{ color: 'var(--fg-danger)' }}>
                  SKU: {batchConfirm.preview.skuCount}/{batchConfirm.preview.total} · Đã thấy trên Shopee:{' '}
                  {batchConfirm.preview.seenOnShopee} · Còn ở lượt khác:{' '}
                  {batchConfirm.preview.inOtherBatches} · Đã gỡ: {batchConfirm.preview.unblocked}
                </div>
                {batchConfirm.preview.notSyncedSinceExport && (
                  <div style={{ color: 'var(--fg-warn)' }}>
                    Shop chưa đồng bộ lại kể từ lúc xuất lượt này.
                  </div>
                )}
                {batchConfirm.preview.hubError && (
                  <div style={{ color: 'var(--fg-warn)' }}>
                    Lỗi Hub khi kiểm tra: {batchConfirm.preview.hubError}
                  </div>
                )}
              </div>
            )}
            <div className="row">
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={batchBusy}
                onClick={() => void handleConfirmBatchAction()}
              >
                {batchBusy ? 'Đang xử lý…' : 'Xác nhận'}
              </button>
              <button
                type="button"
                className="btn btn-xs"
                disabled={batchBusy}
                onClick={() => setBatchConfirm(null)}
              >
                Huỷ
              </button>
            </div>
          </div>
        )}
      </section>

      {/* 3. Hub Storage Card */}
      <section className="card">
        <div className="card-title-row">
          <span className="card-title">Dung lượng kho ảnh Hub</span>
          <button
            type="button"
            className="btn btn-xs"
            disabled={loadingStorage}
            onClick={() => void loadStorage()}
          >
            {loadingStorage ? 'Đang tải…' : 'Làm mới'}
          </button>
        </div>

        {storageError ? (
          <div className="muted" style={{ color: 'var(--fg-warn)' }}>
            Chưa đọc được dung lượng Hub: {storageError}
          </div>
        ) : !storage ? (
          <div className="muted">Đang tải thông số dung lượng Hub…</div>
        ) : (
          <>
            <div className="pm-storage-grid">
              <div className="pm-storage-card">
                <div className="muted">Ổ đĩa Hub</div>
                <div className="kpi-val" style={{ fontSize: 14 }}>
                  {formatBytes(storage.diskFreeBytes)}
                </div>
                <div className="kpi-label">
                  trống / {formatBytes(storage.diskTotalBytes)}
                </div>
              </div>
              <div className="pm-storage-card">
                <div className="muted">Kho ảnh gốc (Harvest)</div>
                <div className="kpi-val" style={{ fontSize: 14 }}>
                  {storage.sourceCount.toLocaleString('vi-VN')} ảnh
                </div>
                <div className="kpi-label">
                  {formatBytes(storage.sourceBytes)} / {formatBytes(storage.sourceMaxBytes)}
                </div>
              </div>
              <div className="pm-storage-card">
                <div className="muted">Kho ảnh tạm công khai</div>
                <div className="kpi-val" style={{ fontSize: 14 }}>
                  {storage.mediaCount.toLocaleString('vi-VN')} ảnh
                </div>
                <div className="kpi-label">
                  {formatBytes(storage.mediaBytes)} / {formatBytes(storage.mediaMaxBytes)}
                </div>
              </div>
            </div>
            <div className="muted">
              Số lượt cục bộ đang dùng link ảnh gốc từ Hub:{' '}
              <strong>{storage.localBatchesUsingHubSources}</strong>
            </div>
          </>
        )}

        <div className="row">
          <button
            type="button"
            className="btn btn-xs btn-danger"
            disabled={deletingAllSources}
            onClick={() => {
              setShowDeleteAllConfirm((v) => !v);
              setDeleteConfirmWord('');
            }}
          >
            Xoá sạch kho ảnh gốc trên Hub
          </button>
        </div>

        {showDeleteAllConfirm && (
          <div className="pm-typed-confirm">
            <div style={{ fontWeight: 700, fontSize: 12 }}>
              Cảnh báo: thao tác này xoá vĩnh viễn toàn bộ ảnh gốc (Harvest) trên Hub.
            </div>
            {storage && storage.localBatchesUsingHubSources > 0 && (
              <div style={{ fontSize: 11, color: 'var(--fg-warn)' }}>
                Hiện có {storage.localBatchesUsingHubSources} lượt cục bộ đang tham chiếu kho ảnh gốc này.
              </div>
            )}
            <div style={{ fontSize: 11 }}>
              Nhập chính xác chữ <strong>XOA</strong> để xác nhận:
            </div>
            <div className="row">
              <input
                className="input mono"
                style={{ maxWidth: 140 }}
                value={deleteConfirmWord}
                onChange={(e) => setDeleteConfirmWord(e.target.value)}
                placeholder="XOA"
                autoFocus
              />
              <button
                type="button"
                className="btn btn-xs btn-danger"
                disabled={deletingAllSources || deleteConfirmWord.trim() !== 'XOA'}
                onClick={() => void handleDeleteAllSourceImages()}
              >
                {deletingAllSources ? 'Đang xoá…' : 'Xác nhận xoá sạch'}
              </button>
              <button
                type="button"
                className="btn btn-xs"
                disabled={deletingAllSources}
                onClick={() => {
                  setShowDeleteAllConfirm(false);
                  setDeleteConfirmWord('');
                }}
              >
                Huỷ
              </button>
            </div>
          </div>
        )}
      </section>
    </div>
  );
}
