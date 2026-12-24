import React, { useCallback, useState } from 'react';
import type {
  BrowserProfileDto,
  DiscoveredShopDto,
  FlowProgressState,
  PmExportSettingsDto,
  SyncLatestSnapshotResultDto
} from '@new-shopee-tools/shared-contracts';
import { AttachVideoSubTab } from './AttachVideoSubTab';
import { areExportSettingsEqual } from './export-utils';
import { ExportExcelSubTab } from './ExportExcelSubTab';
import { MultiUploadSubTab } from './MultiUploadSubTab';
import { SettingsSubTab } from './SettingsSubTab';
import { SyncDeleteSubTab } from './SyncDeleteSubTab';
import type { ProductManSubTab } from './types';

interface ProductManPanelProps {
  profiles: BrowserProfileDto[];
  selectedProfile: BrowserProfileDto | null;
  onSelectProfileId: (profileId: number | null) => void;
  shops: DiscoveredShopDto[];
  shopSearch: string;
  onShopSearchChange: (val: string) => void;
  selectedRowKeys: Set<string>;
  onSelectedRowKeysChange: React.Dispatch<React.SetStateAction<Set<string>>>;
  pushToHub: boolean;
  onPushToHubChange: (val: boolean) => void;
  inspectedShop: DiscoveredShopDto | null;
  onInspectLocalShop: (shop: DiscoveredShopDto | null) => void;
  inspectedSnapshot: SyncLatestSnapshotResultDto | null;
  progress: FlowProgressState;
  onRefreshShops: (profileId: number) => Promise<void>;
  onRunUiAction: (label: string, fn: () => Promise<unknown>) => Promise<void>;
  onError: (msg: string | null) => void;
}

const SUB_TABS: Array<{ id: ProductManSubTab; label: string }> = [
  { id: 'syncDelete', label: 'Đồng bộ & Xoá SP' },
  { id: 'exportExcel', label: 'Xuất Excel' },
  { id: 'multiUpload', label: 'Upload nhiều shop' },
  { id: 'attachVideo', label: 'Gắn video' },
  { id: 'settings', label: 'Cấu hình' }
];

export function ProductManPanel(props: ProductManPanelProps): React.ReactElement {
  const [activeSubTab, setActiveSubTab] = useState<ProductManSubTab>('syncDelete');
  const [visitedSubTabs, setVisitedSubTabs] = useState<Set<ProductManSubTab>>(
    () => new Set<ProductManSubTab>(['syncDelete'])
  );
  const [sharedSettings, setSharedSettings] = useState<PmExportSettingsDto | null>(null);

  const selectSubTab = useCallback((tab: ProductManSubTab) => {
    setActiveSubTab(tab);
    setVisitedSubTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  }, []);

  const handleSettingsUpdated = useCallback((next: PmExportSettingsDto) => {
    setSharedSettings((prev) => (prev && areExportSettingsEqual(prev, next) ? prev : next));
  }, []);

  const handleOpenSettings = useCallback(() => {
    selectSubTab('settings');
  }, [selectSubTab]);

  return (
    <>
      <nav className="pm-subtabs" aria-label="Chức năng Product Man">
        {SUB_TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`pm-subtab ${activeSubTab === tab.id ? 'active' : ''}`}
            onClick={() => selectSubTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      {visitedSubTabs.has('syncDelete') && (
        <div className={activeSubTab === 'syncDelete' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          {!props.selectedProfile ? (
            <section className="card empty-profile-card">
              <div className="empty-profile-notice">Vui lòng chọn acc trước.</div>
              <select
                className="select"
                aria-label="Chọn acc"
                value=""
                onChange={(e) =>
                  props.onSelectProfileId(e.target.value ? Number(e.target.value) : null)
                }
              >
                <option value="">
                  {props.profiles.length === 0 ? '(Chưa có hồ sơ)' : '-- Vui lòng chọn acc --'}
                </option>
                {props.profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} [{p.lane}] ({p.shopCount} shop)
                  </option>
                ))}
              </select>
            </section>
          ) : (
            <SyncDeleteSubTab
              profiles={props.profiles}
              selectedProfile={props.selectedProfile}
              onSelectProfileId={props.onSelectProfileId}
              shops={props.shops}
              shopSearch={props.shopSearch}
              onShopSearchChange={props.onShopSearchChange}
              selectedRowKeys={props.selectedRowKeys}
              onSelectedRowKeysChange={props.onSelectedRowKeysChange}
              pushToHub={props.pushToHub}
              onPushToHubChange={props.onPushToHubChange}
              inspectedShop={props.inspectedShop}
              onInspectLocalShop={props.onInspectLocalShop}
              inspectedSnapshot={props.inspectedSnapshot}
              progress={props.progress}
              onRefreshShops={props.onRefreshShops}
              onRunUiAction={props.onRunUiAction}
              onError={props.onError}
            />
          )}
        </div>
      )}

      {visitedSubTabs.has('exportExcel') && (
        <div className={activeSubTab === 'exportExcel' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <ExportExcelSubTab
            profiles={props.profiles}
            selectedProfile={props.selectedProfile}
            sharedSettings={sharedSettings}
            onSettingsUpdated={handleSettingsUpdated}
            onOpenSettings={handleOpenSettings}
            onError={props.onError}
          />
        </div>
      )}

      {visitedSubTabs.has('multiUpload') && (
        <div className={activeSubTab === 'multiUpload' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <MultiUploadSubTab
            profiles={props.profiles}
            selectedProfile={props.selectedProfile}
            onSelectProfileId={props.onSelectProfileId}
            sharedSettings={sharedSettings}
            onSettingsUpdated={handleSettingsUpdated}
            onOpenSettings={handleOpenSettings}
            onError={props.onError}
          />
        </div>
      )}

      {visitedSubTabs.has('settings') && (
        <div className={activeSubTab === 'settings' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <SettingsSubTab
            sharedSettings={sharedSettings}
            onSettingsUpdated={handleSettingsUpdated}
            onError={props.onError}
          />
        </div>
      )}

      {visitedSubTabs.has('attachVideo') && (
        <div className={activeSubTab === 'attachVideo' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <AttachVideoSubTab
            profiles={props.profiles}
            selectedProfile={props.selectedProfile}
            onSelectProfileId={props.onSelectProfileId}
            sharedSettings={sharedSettings}
            onSettingsUpdated={handleSettingsUpdated}
            onOpenSettings={handleOpenSettings}
            onError={props.onError}
          />
        </div>
      )}
    </>
  );
}
