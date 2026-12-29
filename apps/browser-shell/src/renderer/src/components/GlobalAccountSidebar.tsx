import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { BrowserProfileDto } from '@new-shopee-tools/shared-contracts';

export interface SidebarCheckMeta {
  checked: boolean;
  indeterminate?: boolean;
  badgeText?: string;
  isCustomSubset?: boolean;
}

export type SidebarCheckMode =
  | { enabled: false }
  | {
      enabled: true;
      moduleLabel: string;
      getMeta: (profile: BrowserProfileDto) => SidebarCheckMeta;
      isCheckboxDisabled?: (profile: BrowserProfileDto) => boolean;
      onToggle: (profileId: number) => void;
      onBulkSet: (visibleProfileIds: number[], checked: boolean) => void;
    };

interface GlobalAccountSidebarProps {
  profiles: BrowserProfileDto[];
  selectedProfileId: number | null;
  activeConfigProfileId: number | null;
  isCreatingProfile?: boolean;
  sidecarConnected: boolean;
  disabled?: boolean;
  busyProfileIds?: ReadonlySet<number>;
  attentionByProfile?: ReadonlyMap<number, 'verify' | 'login'>;
  warningProfileIds?: ReadonlySet<number>;
  warningLabel?: string;
  checkMode: SidebarCheckMode;
  onSelectProfile: (profileId: number) => void;
  onOpenCreateProfile: () => void;
  onOpenEditProfile: (profileId: number) => void;
}

function IndeterminateCheckbox({
  checked,
  indeterminate,
  disabled,
  ariaLabel,
  onChange
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel: string;
  onChange: () => void;
}): React.ReactElement {
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (ref.current) {
      ref.current.indeterminate = Boolean(indeterminate);
    }
  }, [indeterminate]);

  return (
    <input
      ref={ref}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onChange={onChange}
      onClick={(e) => e.stopPropagation()}
    />
  );
}

export function GlobalAccountSidebar({
  profiles,
  selectedProfileId,
  activeConfigProfileId,
  isCreatingProfile = false,
  sidecarConnected,
  disabled = false,
  busyProfileIds,
  attentionByProfile,
  warningProfileIds,
  warningLabel = 'Cần login',
  checkMode,
  onSelectProfile,
  onOpenCreateProfile,
  onOpenEditProfile
}: GlobalAccountSidebarProps): React.ReactElement {
  const [search, setSearch] = useState('');

  const sortedProfiles = useMemo(() => {
    return [...profiles].sort((a, b) => a.name.localeCompare(b.name, 'vi'));
  }, [profiles]);

  const visibleProfiles = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return sortedProfiles;
    return sortedProfiles.filter((p) => {
      const hay = `${p.name} ${p.subaccountUser ?? ''} ${p.notes ?? ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [sortedProfiles, search]);

  const visibleIds = useMemo(() => visibleProfiles.map((p) => p.id), [visibleProfiles]);

  const checkedTotal = useMemo(() => {
    if (!checkMode.enabled) return 0;
    let count = 0;
    for (const p of sortedProfiles) {
      if (checkMode.getMeta(p).checked) count += 1;
    }
    return count;
  }, [checkMode, sortedProfiles]);

  return (
    <aside className="global-acc-sidebar" aria-label="Danh sách tài khoản">
      <div className="global-acc-head">
        <span className="global-acc-title">Tài khoản ({profiles.length})</span>
        <button
          type="button"
          className={`btn btn-xs ${isCreatingProfile ? 'btn-primary is-creating' : 'btn-primary'}`}
          disabled={!sidecarConnected}
          aria-pressed={isCreatingProfile}
          onClick={onOpenCreateProfile}
          title="Thêm tài khoản mới"
        >
          + Thêm
        </button>
      </div>

      <div className="global-acc-search-wrap">
        <input
          type="search"
          className="input global-acc-search"
          placeholder="Tìm tên acc, subacc…"
          aria-label="Tìm tài khoản"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>

      {checkMode.enabled && (
        <div className="global-acc-bulk">
          <span className="global-acc-bulk-label" title={`Danh sách tick của ${checkMode.moduleLabel}`}>
            Tick ({checkedTotal}/{profiles.length})
          </span>
          <div className="global-acc-bulk-actions">
            <button
              type="button"
              className="btn btn-xs btn-ghost global-acc-bulk-btn"
              disabled={disabled || visibleIds.length === 0}
              onClick={() => checkMode.onBulkSet(visibleIds, true)}
            >
              Tất cả
            </button>
            <button
              type="button"
              className="btn btn-xs btn-ghost global-acc-bulk-btn"
              disabled={disabled || visibleIds.length === 0}
              onClick={() => checkMode.onBulkSet(visibleIds, false)}
            >
              Bỏ chọn
            </button>
          </div>
        </div>
      )}

      <div className="global-acc-list" role="list">
        {profiles.length === 0 ? (
          <div className="global-acc-empty">
            Chưa có tài khoản nào. Bấm <strong>+ Thêm</strong> để tạo.
          </div>
        ) : visibleProfiles.length === 0 ? (
          <div className="global-acc-empty">Không có tài khoản khớp &ldquo;{search.trim()}&rdquo;.</div>
        ) : (
          visibleProfiles.map((p) => {
            const isActive = selectedProfileId === p.id;
            const isConfiguring = activeConfigProfileId === p.id;
            const isBusy = busyProfileIds?.has(p.id) ?? false;
            const attention = attentionByProfile?.get(p.id) ?? null;
            const hasWarning = !attention && (warningProfileIds?.has(p.id) ?? false);
            const hasProxy = Boolean(p.proxyUrl?.trim());
            const meta = checkMode.enabled ? checkMode.getMeta(p) : null;
            const badgeText = meta?.badgeText ?? `${p.shopCount} shop`;

            const checkboxDisabled =
              disabled || (checkMode.enabled && checkMode.isCheckboxDisabled?.(p) ? true : false);

            return (
              <div
                key={p.id}
                role="listitem"
                tabIndex={0}
                className={`global-acc-item ${isActive ? 'is-active' : ''} ${
                  isConfiguring ? 'is-configuring' : ''
                }`}
                onClick={() => onSelectProfile(p.id)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectProfile(p.id);
                  }
                }}
              >
                {checkMode.enabled && meta && (
                  <div className="global-acc-check">
                    <IndeterminateCheckbox
                      checked={meta.checked}
                      indeterminate={meta.indeterminate}
                      disabled={checkboxDisabled}
                      ariaLabel={`Chọn ${p.name} cho ${checkMode.moduleLabel}`}
                      onChange={() => checkMode.onToggle(p.id)}
                    />
                  </div>
                )}

                <div className="global-acc-content">
                  <div className="global-acc-row1">
                    <span className="global-acc-name" title={p.name}>
                      {p.name}
                    </span>
                    <button
                      type="button"
                      className="btn-acc-cfg"
                      title={`Cấu hình acc ${p.name}`}
                      aria-label={`Cấu hình acc ${p.name}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenEditProfile(p.id);
                      }}
                    >
                      ⚙
                    </button>
                  </div>

                  <div className="global-acc-meta">
                    {p.subaccountUser && (
                      <span className="global-acc-sub mono" title={p.subaccountUser}>
                        {p.subaccountUser}
                      </span>
                    )}
                    <span
                      className={`global-acc-pill ${
                        meta?.isCustomSubset ? 'global-acc-subset is-subset' : ''
                      }`}
                      title={
                        meta?.isCustomSubset
                          ? 'Đang chọn một phần danh sách shop của acc này'
                          : 'Số shop của tài khoản'
                      }
                    >
                      {badgeText}
                    </span>
                    {p.loginType === 'direct' && (
                      <span
                        className="global-acc-pill is-direct"
                        title="Đăng nhập trực tiếp Kênh Người Bán (banhang.shopee.vn)"
                      >
                        Vào thẳng
                      </span>
                    )}
                    {hasProxy && (
                      <span className="global-acc-pill is-proxy" title={p.proxyUrl ?? ''}>
                        Proxy
                      </span>
                    )}
                    {isBusy && <span className="global-acc-pill is-busy">Bận</span>}
                    {attention === 'verify' && (
                      <span className="global-acc-pill is-warn">⚠ Xác minh</span>
                    )}
                    {attention === 'login' && (
                      <span className="global-acc-pill is-warn">⚠ Cần login</span>
                    )}
                    {hasWarning && <span className="global-acc-pill is-warn">{warningLabel}</span>}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </div>
    </aside>
  );
}
