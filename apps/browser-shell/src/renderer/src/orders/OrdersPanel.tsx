import React, { useCallback, useState } from 'react';
import type { BrowserProfileDto } from '@new-shopee-tools/shared-contracts';
import type { OrdersAccShopSelectionState } from '../components/acc-shop-selection';
import { OrdersListSubTab } from './OrdersListSubTab';
import { OrdersRunSubTab } from './OrdersRunSubTab';
import { OrdersStatsSubTab } from './OrdersStatsSubTab';
import type { OrdersSubTabKey } from './types';

interface OrdersPanelProps {
  profiles: BrowserProfileDto[];
  selectedProfile: BrowserProfileDto | null;
  ordersSelection: OrdersAccShopSelectionState;
  onOrdersSelectionChange: React.Dispatch<React.SetStateAction<OrdersAccShopSelectionState>>;
  accountConfigVersion?: number;
  onOrdersSettingsChanged?: () => void;
  onOpenAccountConfig?: (section: 'profile' | 'orders' | 'marketing') => void;
  flowRunning?: boolean;
  busyProfileIds?: number[];
  sidecarConnected: boolean;
  onError: (msg: string | null) => void;
  onProfilesMutated?: () => void | Promise<void>;
}

const SUB_TABS: Array<{ id: OrdersSubTabKey; label: string }> = [
  { id: 'run', label: 'Chạy Check đơn' },
  { id: 'list', label: 'Danh sách đơn & trả hàng' },
  { id: 'stats', label: 'Thống kê' }
];

export function OrdersPanel({
  profiles,
  selectedProfile,
  ordersSelection,
  onOrdersSelectionChange,
  accountConfigVersion,
  onOrdersSettingsChanged,
  onOpenAccountConfig,
  flowRunning,
  busyProfileIds,
  sidecarConnected,
  onError,
  onProfilesMutated
}: OrdersPanelProps): React.ReactElement {
  const [activeSubTab, setActiveSubTab] = useState<OrdersSubTabKey>('run');
  const [visitedSubTabs, setVisitedSubTabs] = useState<Set<OrdersSubTabKey>>(
    () => new Set<OrdersSubTabKey>(['run'])
  );
  const [refreshToken, setRefreshToken] = useState(0);

  const selectSubTab = useCallback((tab: OrdersSubTabKey) => {
    setActiveSubTab(tab);
    setVisitedSubTabs((prev) => {
      if (prev.has(tab)) return prev;
      const next = new Set(prev);
      next.add(tab);
      return next;
    });
  }, []);

  const handleDataUpdated = useCallback(() => {
    setRefreshToken((n) => n + 1);
  }, []);

  return (
    <>
      <nav className="pm-subtabs" aria-label="Chức năng Check đơn">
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

      {visitedSubTabs.has('run') && (
        <div className={activeSubTab === 'run' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <OrdersRunSubTab
            profiles={profiles}
            selectedProfile={selectedProfile}
            ordersSelection={ordersSelection}
            onOrdersSelectionChange={onOrdersSelectionChange}
            accountConfigVersion={accountConfigVersion}
            onOrdersSettingsChanged={onOrdersSettingsChanged}
            onOpenAccountConfig={onOpenAccountConfig}
            flowRunning={flowRunning}
            busyProfileIds={busyProfileIds}
            sidecarConnected={sidecarConnected}
            onDataUpdated={handleDataUpdated}
            onError={onError}
            onProfilesMutated={onProfilesMutated}
          />
        </div>
      )}

      {visitedSubTabs.has('list') && (
        <div className={activeSubTab === 'list' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <OrdersListSubTab
            profiles={profiles}
            selectedProfile={selectedProfile}
            sidecarConnected={sidecarConnected}
            refreshToken={refreshToken}
            onError={onError}
          />
        </div>
      )}

      {visitedSubTabs.has('stats') && (
        <div className={activeSubTab === 'stats' ? 'pm-tab-pane' : 'pm-tab-pane is-hidden'}>
          <OrdersStatsSubTab
            sidecarConnected={sidecarConnected}
            refreshToken={refreshToken}
            onError={onError}
          />
        </div>
      )}
    </>
  );
}
