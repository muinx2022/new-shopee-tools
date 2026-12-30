import React, { useCallback, useEffect, useState } from 'react';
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
import { LiveVideoUploadSubTab } from './LiveVideoUploadSubTab';
import { MultiUploadSubTab } from './MultiUploadSubTab';
import { PriceAuctionSubTab } from './PriceAuctionSubTab';
import { SettingsSubTab } from './SettingsSubTab';
import { SyncDeleteSubTab } from './SyncDeleteSubTab';
import type { PmProfileShopPool } from '../components/acc-shop-selection';
import type { ProductManSubTab } from './types';

interface ProductManPanelProps {
  profiles: BrowserProfileDto[];
  profilesVersion?: number;
  selectedProfile: BrowserProfileDto | null;
  onSelectProfileId: (profileId: number | null) => void;
  shops: DiscoveredShopDto[];
  allShops?: DiscoveredShopDto[];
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
  onProfilesMutated?: () => void | Promise<void>;
  onRunUiAction: (label: string, fn: () => Promise<unknown>) => Promise<void>;
  onError: (msg: string | null) => void;
  onSubTabChange?: (tab: ProductManSubTab) => void;
  syncCheckedShopIds?: Set<number>;
  onSyncCheckedShopIdsChange?: React.Dispatch<React.SetStateAction<Set<number>>>;
  exportCheckedShopIds?: Set<number>;
  onExportCheckedShopIdsChange?: React.Dispatch<React.SetStateAction<Set<number>>>;
  onExportShopsByProfileChange?: (map: Map<number, number[]>) => void;
  multiUploadCheckedShopIds?: Set<number>;
  onMultiUploadCheckedShopIdsChange?: React.Dispatch<React.SetStateAction<Set<number>>>;
  onMultiUploadPoolByProfileChange?: (map: Map<number, PmProfileShopPool>) => void;
  attachVideoCheckedShopIds?: Set<number>;
  onAttachVideoCheckedShopIdsChange?: React.Dispatch<React.SetStateAction<Set<number>>>;
  onAttachVideoPoolByProfileChange?: (map: Map<number, PmProfileShopPool>) => void;
  liveVideoCheckedShopIds?: Set<number>;
  onLiveVideoCheckedShopIdsChange?: React.Dispatch<React.SetStateAction<Set<number>>>;
  onLiveVideoPoolByProfileChange?: (map: Map<number, PmProfileShopPool>) => void;
  priceAuctionCheckedShopIds?: Set<number>;
  onPriceAuctionCheckedShopIdsChange?: React.Dispatch<React.SetStateAction<Set<number>>>;
  onPriceAuctionPoolByProfileChange?: (map: Map<number, PmProfileShopPool>) => void;
}

const SUB_TABS: Array<{ id: ProductManSubTab; label: string }> = [
  { id: 'syncDelete', label: 'Đồng bộ & Xoá SP' },
  { id: 'exportExcel', label: 'Xuất Excel' },
  { id: 'multiUpload', label: 'Upload nhiều shop' },
  { id: 'attachVideo', label: 'Gắn video' },
  { id: 'liveVideoUpload', label: 'Upload Video (Live & Video)' },
  { id: 'priceAuction', label: 'Tham gia Đấu Giá Rẻ Vô Địch' },
  { id: 'settings', label: 'Cấu hình' }
];

export function ProductManPanel(props: ProductManPanelProps): React.ReactElement {
  const [activeSubTab, setActiveSubTab] = useState<ProductManSubTab>('syncDelete');
  const [visitedSubTabs, setVisitedSubTabs] = useState<Set<ProductManSubTab>>(
    () => new Set<ProductManSubTab>(['syncDelete'])
  );
  const [sharedSettings, setSharedSettings] = useState<PmExportSettingsDto | null>(null);

  useEffect(() => {
    props.onSubTabChange?.(activeSubTab);
  }, [activeSubTab, props.onSubTabChange]);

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
              <div className="empty-profile-notice">
                {props.profiles.length === 0
                  ? 'Chưa có tài khoản nào. Bấm "+ Thêm" ở cột trái để tạo tài khoản mới.'
                  : 'Chọn một tài khoản ở cột bên trái để đồng bộ và quản lý sản phẩm.'}
              </div>
            </section>
          ) : (
            <SyncDeleteSubTab
              profiles={props.profiles}
              allLocalShops={props.allShops ?? props.shops}
              selectedProfile={props.selectedProfile}
              shops={props.shops}
              shopSearch={props.shopSearch}
              onShopSearchChange={props.onShopSearchChange}
              selectedRowKeys={props.selectedRowKeys}
              onSelectedRowKeysChange={props.onSelectedRowKeysChange}
              syncCheckedShopIds={props.syncCheckedShopIds}
              onSyncCheckedShopIdsChange={props.onSyncCheckedShopIdsChange}
              pushToHub={props.pushToHub}
              onPushToHubChange={props.onPushToHubChange}
              inspectedShop={props.inspectedShop}
              onInspectLocalShop={props.onInspectLocalShop}
              inspectedSnapshot={props.inspectedSnapshot}
              progress={props.progress}
              onRefreshShops={props.onRefreshShops}
              onSelectProfileId={props.onSelectProfileId}
              onProfilesMutated={props.onProfilesMutated}
              onRunUiAction={props.onRunUiAction}
              onError={props.onError}
            />
          )}
        </div>
      )}

      {visitedSubTabs.has('exportExcel') && (
        <div className={activeSubTab === 'exportExcel' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <ExportExcelSubTab
            selectedProfile={props.selectedProfile}
            profilesVersion={props.profilesVersion}
            isTabActive={activeSubTab === 'exportExcel'}
            sharedSettings={sharedSettings}
            onSettingsUpdated={handleSettingsUpdated}
            onOpenSettings={handleOpenSettings}
            checkedShopIds={props.exportCheckedShopIds}
            onCheckedShopIdsChange={props.onExportCheckedShopIdsChange}
            onShopsByProfileChange={props.onExportShopsByProfileChange}
            onError={props.onError}
          />
        </div>
      )}

      {visitedSubTabs.has('multiUpload') && (
        <div className={activeSubTab === 'multiUpload' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <MultiUploadSubTab
            profiles={props.profiles}
            selectedProfile={props.selectedProfile}
            profilesVersion={props.profilesVersion}
            isTabActive={activeSubTab === 'multiUpload'}
            sharedSettings={sharedSettings}
            onSettingsUpdated={handleSettingsUpdated}
            onOpenSettings={handleOpenSettings}
            checkedShopIds={props.multiUploadCheckedShopIds}
            onCheckedShopIdsChange={props.onMultiUploadCheckedShopIdsChange}
            onPoolByProfileChange={props.onMultiUploadPoolByProfileChange}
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
            allShops={props.allShops}
            selectedProfile={props.selectedProfile}
            profilesVersion={props.profilesVersion}
            sharedSettings={sharedSettings}
            onSettingsUpdated={handleSettingsUpdated}
            onOpenSettings={handleOpenSettings}
            checkedShopIds={props.attachVideoCheckedShopIds}
            onCheckedShopIdsChange={props.onAttachVideoCheckedShopIdsChange}
            onPoolByProfileChange={props.onAttachVideoPoolByProfileChange}
            onError={props.onError}
          />
        </div>
      )}

      {visitedSubTabs.has('liveVideoUpload') && (
        <div className={activeSubTab === 'liveVideoUpload' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <LiveVideoUploadSubTab
            profiles={props.profiles}
            allShops={props.allShops}
            selectedProfile={props.selectedProfile}
            profilesVersion={props.profilesVersion}
            sharedSettings={sharedSettings}
            onSettingsUpdated={handleSettingsUpdated}
            checkedShopIds={props.liveVideoCheckedShopIds}
            onCheckedShopIdsChange={props.onLiveVideoCheckedShopIdsChange}
            onPoolByProfileChange={props.onLiveVideoPoolByProfileChange}
            onError={props.onError}
          />
        </div>
      )}

      {visitedSubTabs.has('priceAuction') && (
        <div className={activeSubTab === 'priceAuction' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <PriceAuctionSubTab
            profiles={props.profiles}
            allShops={props.allShops}
            selectedProfile={props.selectedProfile}
            profilesVersion={props.profilesVersion}
            checkedShopIds={props.priceAuctionCheckedShopIds}
            onCheckedShopIdsChange={props.onPriceAuctionCheckedShopIdsChange}
            onPoolByProfileChange={props.onPriceAuctionPoolByProfileChange}
            onError={props.onError}
          />
        </div>
      )}
    </>
  );
}
