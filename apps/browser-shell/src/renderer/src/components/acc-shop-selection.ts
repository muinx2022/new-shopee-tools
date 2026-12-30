export const DEFAULT_SPLIT_PERCENT = 50;
export const MIN_SPLIT_PERCENT = 25;
export const MAX_SPLIT_PERCENT = 80;
export const MIN_CONTROL_PANEL_PX = 420;
export const MIN_BROWSER_PANE_PX = 300;
export const SPLIT_RESIZER_WIDTH_PX = 6;
export const SPLIT_COMPACT_THRESHOLD_PERCENT = 44;

export const SPLIT_PERCENT_STORAGE_KEY = 'nst.layout.splitPercent.v4';

export function clampSplitPercent(value: number, containerWidthPx?: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SPLIT_PERCENT;
  let minPct = MIN_SPLIT_PERCENT;
  let maxPct = MAX_SPLIT_PERCENT;
  if (containerWidthPx !== undefined && Number.isFinite(containerWidthPx) && containerWidthPx > 0) {
    minPct = Math.max(minPct, (MIN_CONTROL_PANEL_PX / containerWidthPx) * 100);
    maxPct = Math.min(
      maxPct,
      ((containerWidthPx - MIN_BROWSER_PANE_PX - SPLIT_RESIZER_WIDTH_PX) / containerWidthPx) * 100
    );
  }
  if (minPct > maxPct) return DEFAULT_SPLIT_PERCENT;
  const clamped = Math.min(maxPct, Math.max(minPct, value));
  return Math.round(clamped * 10) / 10;
}

export function resolveSplitPercent(raw: string | null | undefined): number {
  if (raw == null || raw.trim() === '') return DEFAULT_SPLIT_PERCENT;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed)) return DEFAULT_SPLIT_PERCENT;
  return clampSplitPercent(parsed);
}

export function computeSplitPercentFromClientX(
  clientX: number,
  shellLeft: number,
  shellWidth: number
): number {
  if (
    !Number.isFinite(clientX) ||
    !Number.isFinite(shellLeft) ||
    !Number.isFinite(shellWidth) ||
    shellWidth <= 0
  ) {
    return DEFAULT_SPLIT_PERCENT;
  }
  return clampSplitPercent(((clientX - shellLeft) / shellWidth) * 100, shellWidth);
}

export function isSplitHalf(percent: number): boolean {
  return Math.abs(percent - DEFAULT_SPLIT_PERCENT) < 0.5;
}

export interface OrdersAccShopSelectionState {
  initialized: boolean;
  checkedProfileIds: number[];
  knownShopKeysByProfile: Record<number, string[]>;
  customShopKeysByProfile: Record<number, string[]>;
}

export function createInitialOrdersSelectionState(): OrdersAccShopSelectionState {
  return {
    initialized: false,
    checkedProfileIds: [],
    knownShopKeysByProfile: {},
    customShopKeysByProfile: {}
  };
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function dedupeInOrder(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export function syncOrdersSelectionProfiles(
  state: OrdersAccShopSelectionState,
  profileIds: readonly number[]
): OrdersAccShopSelectionState {
  if (!state.initialized) {
    if (profileIds.length === 0) return state;
    const uniqueIds: number[] = [];
    const seen = new Set<number>();
    for (const id of profileIds) {
      if (!seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }
    return {
      initialized: true,
      checkedProfileIds: uniqueIds,
      knownShopKeysByProfile: state.knownShopKeysByProfile,
      customShopKeysByProfile: state.customShopKeysByProfile
    };
  }

  const valid = new Set(profileIds);
  const nextChecked = state.checkedProfileIds.filter((id) => valid.has(id));
  let changed = nextChecked.length !== state.checkedProfileIds.length;

  let nextKnown = state.knownShopKeysByProfile;
  for (const key of Object.keys(state.knownShopKeysByProfile)) {
    const pid = Number(key);
    if (!valid.has(pid)) {
      if (nextKnown === state.knownShopKeysByProfile) {
        nextKnown = { ...state.knownShopKeysByProfile };
      }
      delete nextKnown[pid];
      changed = true;
    }
  }

  let nextCustom = state.customShopKeysByProfile;
  for (const key of Object.keys(state.customShopKeysByProfile)) {
    const pid = Number(key);
    if (!valid.has(pid)) {
      if (nextCustom === state.customShopKeysByProfile) {
        nextCustom = { ...state.customShopKeysByProfile };
      }
      delete nextCustom[pid];
      changed = true;
    }
  }

  if (!changed) return state;
  return {
    initialized: true,
    checkedProfileIds: nextChecked,
    knownShopKeysByProfile: nextKnown,
    customShopKeysByProfile: nextCustom
  };
}

export function registerKnownShopsForProfile(
  state: OrdersAccShopSelectionState,
  profileId: number,
  shopKeys: readonly string[]
): OrdersAccShopSelectionState {
  const dedupedKeys = dedupeInOrder(shopKeys);
  const prevKnown = state.knownShopKeysByProfile[profileId];
  const knownChanged = !prevKnown || !areStringArraysEqual(prevKnown, dedupedKeys);

  let nextCustom = state.customShopKeysByProfile;
  let customChanged = false;
  const existingCustom = state.customShopKeysByProfile[profileId];
  if (existingCustom !== undefined) {
    const validSet = new Set(dedupedKeys);
    const intersected = dedupeInOrder(existingCustom).filter((k) => validSet.has(k));
    if (intersected.length === 0 || intersected.length === dedupedKeys.length) {
      nextCustom = { ...state.customShopKeysByProfile };
      delete nextCustom[profileId];
      customChanged = true;
    } else if (!areStringArraysEqual(existingCustom, intersected)) {
      nextCustom = { ...state.customShopKeysByProfile, [profileId]: intersected };
      customChanged = true;
    }
  }

  if (!knownChanged && !customChanged) return state;

  // Intentionally do NOT remove profileId from checkedProfileIds when shopKeys.length === 0,
  // because startOrdersMultiCheckInternal auto-opens /portal/shop and discovers shops on first run.
  return {
    initialized: state.initialized,
    checkedProfileIds: state.checkedProfileIds,
    knownShopKeysByProfile: knownChanged
      ? { ...state.knownShopKeysByProfile, [profileId]: dedupedKeys }
      : state.knownShopKeysByProfile,
    customShopKeysByProfile: nextCustom
  };
}

export function getEffectiveSelectedShopKeys(
  state: OrdersAccShopSelectionState,
  profileId: number,
  currentShopKeys?: readonly string[]
): string[] {
  const allKeys = currentShopKeys ?? state.knownShopKeysByProfile[profileId] ?? [];
  if (!state.checkedProfileIds.includes(profileId)) {
    return [];
  }
  const custom = state.customShopKeysByProfile[profileId];
  if (!custom || custom.length === 0) {
    return [...allKeys];
  }
  const allowed = new Set(custom);
  const filtered = allKeys.filter((k) => allowed.has(k));
  return filtered.length > 0 ? filtered : [...allKeys];
}

export function getOrdersProfileCheckMeta(
  state: OrdersAccShopSelectionState,
  profileId: number,
  fallbackShopCount: number
): {
  checked: boolean;
  indeterminate: boolean;
  selectedCount: number;
  totalCount: number;
  isCustomSubset: boolean;
} {
  const known = state.knownShopKeysByProfile[profileId];
  const totalCount = known ? known.length : Math.max(0, fallbackShopCount);
  if (!state.checkedProfileIds.includes(profileId)) {
    return {
      checked: false,
      indeterminate: false,
      selectedCount: 0,
      totalCount,
      isCustomSubset: false
    };
  }
  if (known) {
    const selectedCount = getEffectiveSelectedShopKeys(state, profileId, known).length;
    const isCustomSubset = selectedCount > 0 && selectedCount < known.length;
    return {
      checked: true,
      indeterminate: isCustomSubset,
      selectedCount,
      totalCount: known.length,
      isCustomSubset
    };
  }
  return {
    checked: true,
    indeterminate: false,
    selectedCount: totalCount,
    totalCount,
    isCustomSubset: false
  };
}

export function toggleOrdersProfileChecked(
  state: OrdersAccShopSelectionState,
  profileId: number
): OrdersAccShopSelectionState {
  const isChecked = state.checkedProfileIds.includes(profileId);
  const nextChecked = isChecked
    ? state.checkedProfileIds.filter((id) => id !== profileId)
    : [...state.checkedProfileIds, profileId];

  let nextCustom = state.customShopKeysByProfile;
  if (profileId in state.customShopKeysByProfile) {
    nextCustom = { ...state.customShopKeysByProfile };
    delete nextCustom[profileId];
  }

  return {
    initialized: true,
    checkedProfileIds: nextChecked,
    knownShopKeysByProfile: state.knownShopKeysByProfile,
    customShopKeysByProfile: nextCustom
  };
}

export function setOrdersProfilesCheckedBulk(
  state: OrdersAccShopSelectionState,
  targetProfileIds: readonly number[],
  checked: boolean
): OrdersAccShopSelectionState {
  if (targetProfileIds.length === 0) return state;

  const targets = new Set(targetProfileIds);
  let nextChecked: number[];
  if (checked) {
    const existing = new Set(state.checkedProfileIds);
    nextChecked = [...state.checkedProfileIds];
    for (const id of targetProfileIds) {
      if (!existing.has(id)) {
        existing.add(id);
        nextChecked.push(id);
      }
    }
  } else {
    nextChecked = state.checkedProfileIds.filter((id) => !targets.has(id));
  }

  let nextCustom = state.customShopKeysByProfile;
  let customChanged = false;
  for (const id of targetProfileIds) {
    if (id in nextCustom) {
      if (!customChanged) {
        nextCustom = { ...state.customShopKeysByProfile };
        customChanged = true;
      }
      delete nextCustom[id];
    }
  }

  const checkedChanged =
    nextChecked.length !== state.checkedProfileIds.length ||
    nextChecked.some((id, idx) => id !== state.checkedProfileIds[idx]);

  if (!checkedChanged && !customChanged && state.initialized) return state;
  return {
    initialized: true,
    checkedProfileIds: nextChecked,
    knownShopKeysByProfile: state.knownShopKeysByProfile,
    customShopKeysByProfile: nextCustom
  };
}

export function setOrdersProfileShopSelection(
  state: OrdersAccShopSelectionState,
  profileId: number,
  allShopKeys: readonly string[],
  nextSelectedKeys: readonly string[]
): OrdersAccShopSelectionState {
  const dedupedAll = dedupeInOrder(allShopKeys);
  const validNextSet = new Set(nextSelectedKeys);
  const validNext = dedupedAll.filter((k) => validNextSet.has(k));

  const nextKnown = {
    ...state.knownShopKeysByProfile,
    [profileId]: dedupedAll
  };

  let nextChecked = state.checkedProfileIds;
  let nextCustom = state.customShopKeysByProfile;

  if (dedupedAll.length > 0 && validNext.length === 0) {
    if (state.checkedProfileIds.includes(profileId)) {
      nextChecked = state.checkedProfileIds.filter((id) => id !== profileId);
    }
    if (profileId in state.customShopKeysByProfile) {
      nextCustom = { ...state.customShopKeysByProfile };
      delete nextCustom[profileId];
    }
  } else if (validNext.length > 0) {
    if (!state.checkedProfileIds.includes(profileId)) {
      nextChecked = [...state.checkedProfileIds, profileId];
    }
    if (validNext.length >= dedupedAll.length) {
      if (profileId in state.customShopKeysByProfile) {
        nextCustom = { ...state.customShopKeysByProfile };
        delete nextCustom[profileId];
      }
    } else {
      nextCustom = {
        ...state.customShopKeysByProfile,
        [profileId]: validNext
      };
    }
  }

  return {
    initialized: true,
    checkedProfileIds: nextChecked,
    knownShopKeysByProfile: nextKnown,
    customShopKeysByProfile: nextCustom
  };
}

export function buildOrdersCustomShopPayload(
  state: OrdersAccShopSelectionState
): Record<number, string[]> | undefined {
  const result: Record<number, string[]> = {};
  for (const pid of state.checkedProfileIds) {
    const custom = state.customShopKeysByProfile[pid];
    if (Array.isArray(custom) && custom.length > 0) {
      result[pid] = [...custom];
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

export function getExportProfileCheckMeta(
  profileId: number,
  shopsByProfile: ReadonlyMap<number, readonly number[]>,
  checkedShopIds: ReadonlySet<number>,
  fallbackShopCount: number
): {
  checked: boolean;
  indeterminate: boolean;
  selectedCount: number;
  totalCount: number;
} {
  const shopIds = shopsByProfile.get(profileId);
  if (!shopIds) {
    return {
      checked: false,
      indeterminate: false,
      selectedCount: 0,
      totalCount: Math.max(0, fallbackShopCount)
    };
  }
  const totalCount = shopIds.length;
  let selectedCount = 0;
  for (const id of shopIds) {
    if (checkedShopIds.has(id)) selectedCount += 1;
  }
  return {
    checked: selectedCount > 0,
    indeterminate: selectedCount > 0 && selectedCount < totalCount,
    selectedCount,
    totalCount
  };
}

export function toggleExportProfileShops(
  profileId: number,
  shopsByProfile: ReadonlyMap<number, readonly number[]>,
  checkedShopIds: ReadonlySet<number>
): Set<number> {
  const shopIds = shopsByProfile.get(profileId) ?? [];
  const next = new Set(checkedShopIds);
  if (shopIds.length === 0) return next;
  const allChecked = shopIds.every((id) => checkedShopIds.has(id));
  if (allChecked) {
    for (const id of shopIds) next.delete(id);
  } else {
    for (const id of shopIds) next.add(id);
  }
  return next;
}

export interface PmProfileShopPool {
  allIds: number[];
  defaultIds?: number[];
}

export function getPmProfileCheckMeta(
  profileId: number,
  poolByProfile: ReadonlyMap<number, PmProfileShopPool>,
  checkedShopIds: ReadonlySet<number>,
  fallbackShopCount: number
): {
  checked: boolean;
  indeterminate: boolean;
  selectedCount: number;
  totalCount: number;
  isCustomSubset: boolean;
} {
  const pool = poolByProfile.get(profileId);
  if (!pool) {
    return {
      checked: false,
      indeterminate: false,
      selectedCount: 0,
      totalCount: Math.max(0, fallbackShopCount),
      isCustomSubset: false
    };
  }
  const totalCount = pool.allIds.length;
  let selectedCount = 0;
  for (const id of pool.allIds) {
    if (checkedShopIds.has(id)) selectedCount += 1;
  }
  const checked = selectedCount > 0;
  const indeterminate = selectedCount > 0 && selectedCount < totalCount;
  return {
    checked,
    indeterminate,
    selectedCount,
    totalCount,
    isCustomSubset: indeterminate
  };
}

export function isPmProfileCheckboxDisabled(
  profileId: number,
  poolByProfile: ReadonlyMap<number, PmProfileShopPool>,
  checkedShopIds: ReadonlySet<number>
): boolean {
  const pool = poolByProfile.get(profileId);
  if (!pool || pool.allIds.length === 0) return true;
  const targetIds = pool.defaultIds ?? pool.allIds;
  if (targetIds.length === 0 && !pool.allIds.some((id) => checkedShopIds.has(id))) {
    return true;
  }
  return false;
}

export function togglePmProfileShops(
  profileId: number,
  poolByProfile: ReadonlyMap<number, PmProfileShopPool>,
  checkedShopIds: ReadonlySet<number>
): Set<number> {
  const next = new Set(checkedShopIds);
  const pool = poolByProfile.get(profileId);
  if (!pool || pool.allIds.length === 0) return next;
  const targetIds = pool.defaultIds ?? pool.allIds;
  if (targetIds.length === 0) {
    for (const id of pool.allIds) next.delete(id);
    return next;
  }
  const allTargetsChecked = targetIds.every((id) => checkedShopIds.has(id));
  if (allTargetsChecked) {
    for (const id of pool.allIds) next.delete(id);
  } else {
    for (const id of targetIds) next.add(id);
  }
  return next;
}

export function setPmProfilesShopsBulk(
  profileIds: readonly number[],
  checked: boolean,
  poolByProfile: ReadonlyMap<number, PmProfileShopPool>,
  checkedShopIds: ReadonlySet<number>
): Set<number> {
  const next = new Set(checkedShopIds);
  for (const pid of profileIds) {
    const pool = poolByProfile.get(pid);
    if (!pool || pool.allIds.length === 0) continue;
    if (checked) {
      const targetIds = pool.defaultIds ?? pool.allIds;
      for (const id of targetIds) next.add(id);
    } else {
      for (const id of pool.allIds) next.delete(id);
    }
  }
  return next;
}

export function setSingleProfileCheckedShops(
  checkedShopIds: ReadonlySet<number>,
  profileAllShopIds: readonly number[],
  nextProfileCheckedIds: readonly number[]
): Set<number> {
  const allSet = new Set(profileAllShopIds);
  const next = new Set(checkedShopIds);
  for (const id of allSet) next.delete(id);
  for (const id of nextProfileCheckedIds) {
    if (allSet.has(id)) next.add(id);
  }
  return next;
}
