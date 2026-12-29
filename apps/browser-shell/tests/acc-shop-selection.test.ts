import { describe, expect, it } from 'vitest';
import {
  buildOrdersCustomShopPayload,
  clampSplitPercent,
  computeSplitPercentFromClientX,
  createInitialOrdersSelectionState,
  DEFAULT_SPLIT_PERCENT,
  getEffectiveSelectedShopKeys,
  getExportProfileCheckMeta,
  getOrdersProfileCheckMeta,
  isSplitHalf,
  MAX_SPLIT_PERCENT,
  MIN_SPLIT_PERCENT,
  registerKnownShopsForProfile,
  resolveSplitPercent,
  setOrdersProfilesCheckedBulk,
  setOrdersProfileShopSelection,
  syncOrdersSelectionProfiles,
  toggleExportProfileShops,
  toggleOrdersProfileChecked
} from '../src/renderer/src/components/acc-shop-selection';

describe('resolveSplitPercent', () => {
  it('defaults to 50 when missing, empty, non-numeric, or legacy ratio string', () => {
    expect(resolveSplitPercent(null)).toBe(DEFAULT_SPLIT_PERCENT);
    expect(resolveSplitPercent(undefined)).toBe(DEFAULT_SPLIT_PERCENT);
    expect(resolveSplitPercent('')).toBe(DEFAULT_SPLIT_PERCENT);
    expect(resolveSplitPercent('   ')).toBe(DEFAULT_SPLIT_PERCENT);
    expect(resolveSplitPercent('abc')).toBe(DEFAULT_SPLIT_PERCENT);
    expect(resolveSplitPercent('NaN')).toBe(DEFAULT_SPLIT_PERCENT);
    expect(resolveSplitPercent('Infinity')).toBe(DEFAULT_SPLIT_PERCENT);
    expect(resolveSplitPercent('wide')).toBe(DEFAULT_SPLIT_PERCENT);
    expect(resolveSplitPercent('half')).toBe(DEFAULT_SPLIT_PERCENT);
    expect(resolveSplitPercent('third')).toBe(DEFAULT_SPLIT_PERCENT);
  });

  it('parses valid numeric strings and clamps out-of-range values', () => {
    expect(resolveSplitPercent('50')).toBe(50);
    expect(resolveSplitPercent(' 42.34 ')).toBe(42.3);
    expect(resolveSplitPercent('10')).toBe(MIN_SPLIT_PERCENT);
    expect(resolveSplitPercent('95')).toBe(MAX_SPLIT_PERCENT);
  });
});

describe('clampSplitPercent', () => {
  it('returns default for non-finite inputs', () => {
    expect(clampSplitPercent(Number.NaN)).toBe(DEFAULT_SPLIT_PERCENT);
    expect(clampSplitPercent(Number.POSITIVE_INFINITY)).toBe(DEFAULT_SPLIT_PERCENT);
    expect(clampSplitPercent(Number.NEGATIVE_INFINITY)).toBe(DEFAULT_SPLIT_PERCENT);
  });

  it('clamps to percentage bounds and rounds to 1 decimal place', () => {
    expect(clampSplitPercent(10)).toBe(MIN_SPLIT_PERCENT);
    expect(clampSplitPercent(99)).toBe(MAX_SPLIT_PERCENT);
    expect(clampSplitPercent(53.46)).toBe(53.5);
    expect(clampSplitPercent(53.44)).toBe(53.4);
  });

  it('enforces container pixel floor bounds for control panel and browser pane', () => {
    // At 1000px: min = max(25, 420/1000*100) = 42%; max = min(80, (1000-306)/1000*100) = 69.4%
    expect(clampSplitPercent(30, 1000)).toBe(42);
    expect(clampSplitPercent(75, 1000)).toBe(69.4);
    expect(clampSplitPercent(55, 1000)).toBe(55);
  });

  it('returns default when container is too narrow so minPct > maxPct', () => {
    expect(clampSplitPercent(40, 600)).toBe(DEFAULT_SPLIT_PERCENT);
  });
});

describe('computeSplitPercentFromClientX', () => {
  it('returns default for invalid or non-positive shell width', () => {
    expect(computeSplitPercentFromClientX(500, 0, 0)).toBe(DEFAULT_SPLIT_PERCENT);
    expect(computeSplitPercentFromClientX(500, 0, -100)).toBe(DEFAULT_SPLIT_PERCENT);
    expect(computeSplitPercentFromClientX(Number.NaN, 0, 1200)).toBe(DEFAULT_SPLIT_PERCENT);
    expect(computeSplitPercentFromClientX(500, Number.NaN, 1200)).toBe(DEFAULT_SPLIT_PERCENT);
  });

  it('computes percentage with shellLeft offset and clamps at edges', () => {
    expect(computeSplitPercentFromClientX(700, 100, 1200)).toBe(50);
    expect(computeSplitPercentFromClientX(100, 100, 1200)).toBe(35); // 420/1200 = 35%
    expect(computeSplitPercentFromClientX(1300, 100, 1200)).toBe(74.5); // (1200-306)/1200 = 74.5%
  });
});

describe('isSplitHalf', () => {
  it('returns true only when within 0.5 of 50%', () => {
    expect(isSplitHalf(50)).toBe(true);
    expect(isSplitHalf(49.6)).toBe(true);
    expect(isSplitHalf(50.4)).toBe(true);
    expect(isSplitHalf(49.4)).toBe(false);
    expect(isSplitHalf(50.6)).toBe(false);
  });
});

describe('OrdersAccShopSelectionState', () => {
  it('initializes with all profiles checked and prunes deleted profiles without overwriting new ones', () => {
    const empty = createInitialOrdersSelectionState();
    expect(syncOrdersSelectionProfiles(empty, [])).toBe(empty);

    let state = syncOrdersSelectionProfiles(empty, [1, 2]);
    expect(state.initialized).toBe(true);
    expect(state.checkedProfileIds).toEqual([1, 2]);

    state = registerKnownShopsForProfile(state, 1, ['a', 'b', 'c']);
    state = setOrdersProfileShopSelection(state, 1, ['a', 'b', 'c'], ['a', 'c']);

    // Adding profile 3 does not auto-reset user selection; deleting profile 2 prunes it
    state = syncOrdersSelectionProfiles(state, [1, 3]);
    expect(state.checkedProfileIds).toEqual([1]);
    expect(state.customShopKeysByProfile[1]).toEqual(['a', 'c']);

    // Deleting profile 1 prunes known & custom maps
    state = syncOrdersSelectionProfiles(state, [3]);
    expect(state.checkedProfileIds).toEqual([]);
    expect(state.knownShopKeysByProfile[1]).toBeUndefined();
    expect(state.customShopKeysByProfile[1]).toBeUndefined();
  });

  it('supports 2-way Account <-> Shop selection and emits custom payload only for checked subsets', () => {
    let state = syncOrdersSelectionProfiles(createInitialOrdersSelectionState(), [10, 20, 30]);
    state = registerKnownShopsForProfile(state, 10, ['s1', 's2', 's3']);
    state = registerKnownShopsForProfile(state, 20, ['t1', 't2']);

    // Subset selection marks indeterminate & isCustomSubset and preserves across profile switch
    state = setOrdersProfileShopSelection(state, 10, ['s1', 's2', 's3'], ['s3', 's1']);
    expect(getEffectiveSelectedShopKeys(state, 10)).toEqual(['s1', 's3']);
    expect(getOrdersProfileCheckMeta(state, 10, 3)).toEqual({
      checked: true,
      indeterminate: true,
      selectedCount: 2,
      totalCount: 3,
      isCustomSubset: true
    });
    expect(buildOrdersCustomShopPayload(state)).toEqual({
      10: ['s1', 's3']
    });

    // Unchecking all shops unchecks profile and clears custom subset
    state = setOrdersProfileShopSelection(state, 10, ['s1', 's2', 's3'], []);
    expect(state.checkedProfileIds).not.toContain(10);
    expect(state.customShopKeysByProfile[10]).toBeUndefined();
    expect(getEffectiveSelectedShopKeys(state, 10)).toEqual([]);
    expect(getOrdersProfileCheckMeta(state, 10, 3)).toEqual({
      checked: false,
      indeterminate: false,
      selectedCount: 0,
      totalCount: 3,
      isCustomSubset: false
    });
    expect(buildOrdersCustomShopPayload(state)).toBeUndefined();

    // Checking 1 shop on an unchecked profile re-checks the profile as a custom subset
    state = setOrdersProfileShopSelection(state, 10, ['s1', 's2', 's3'], ['s2']);
    expect(state.checkedProfileIds).toContain(10);
    expect(getOrdersProfileCheckMeta(state, 10, 3).indeterminate).toBe(true);
    expect(buildOrdersCustomShopPayload(state)).toEqual({ 10: ['s2'] });

    // Toggling profile off clears subset and yields 0 effective shops
    state = toggleOrdersProfileChecked(state, 10);
    expect(state.checkedProfileIds).not.toContain(10);
    expect(state.customShopKeysByProfile[10]).toBeUndefined();
    expect(getEffectiveSelectedShopKeys(state, 10)).toEqual([]);

    // Toggling profile back on selects all shops (indeterminate: false)
    state = toggleOrdersProfileChecked(state, 10);
    expect(state.checkedProfileIds).toContain(10);
    expect(getEffectiveSelectedShopKeys(state, 10)).toEqual(['s1', 's2', 's3']);
    expect(getOrdersProfileCheckMeta(state, 10, 3)).toEqual({
      checked: true,
      indeterminate: false,
      selectedCount: 3,
      totalCount: 3,
      isCustomSubset: false
    });
    expect(buildOrdersCustomShopPayload(state)).toBeUndefined();

    // Bulk toggle clears custom subsets for target profiles
    state = setOrdersProfileShopSelection(state, 20, ['t1', 't2'], ['t1']);
    state = setOrdersProfilesCheckedBulk(state, [20, 30], false);
    expect(state.checkedProfileIds).toEqual([10]);
    expect(state.customShopKeysByProfile[20]).toBeUndefined();
    expect(buildOrdersCustomShopPayload(state)).toBeUndefined();
  });

  it('keeps a profile with 0 discovered shops checked on registerKnownShopsForProfile', () => {
    let state = syncOrdersSelectionProfiles(createInitialOrdersSelectionState(), [7]);
    expect(state.checkedProfileIds).toEqual([7]);

    state = registerKnownShopsForProfile(state, 7, []);
    expect(state.checkedProfileIds).toEqual([7]);
    expect(getOrdersProfileCheckMeta(state, 7, 0)).toEqual({
      checked: true,
      indeterminate: false,
      selectedCount: 0,
      totalCount: 0,
      isCustomSubset: false
    });
  });

  it('drops custom subset when re-registering shops makes intersection empty or full', () => {
    let state = syncOrdersSelectionProfiles(createInitialOrdersSelectionState(), [5]);
    state = registerKnownShopsForProfile(state, 5, ['a', 'b', 'c']);
    state = setOrdersProfileShopSelection(state, 5, ['a', 'b', 'c'], ['a']);
    expect(state.customShopKeysByProfile[5]).toEqual(['a']);

    // If only 'a' remains, custom subset equals full list -> delete custom entry
    state = registerKnownShopsForProfile(state, 5, ['a']);
    expect(state.customShopKeysByProfile[5]).toBeUndefined();

    // If 'b' is added back and only 'b' selected, then 'b' removed -> intersection empty -> delete custom entry
    state = registerKnownShopsForProfile(state, 5, ['a', 'b']);
    state = setOrdersProfileShopSelection(state, 5, ['a', 'b'], ['b']);
    state = registerKnownShopsForProfile(state, 5, ['a', 'c']);
    expect(state.customShopKeysByProfile[5]).toBeUndefined();
    expect(getEffectiveSelectedShopKeys(state, 5)).toEqual(['a', 'c']);
  });
});

describe('Export Excel multi-account helpers', () => {
  it('computes checked/indeterminate counts and toggles all shops of a profile', () => {
    const shopsByProfile = new Map<number, number[]>([
      [1, [101, 102, 103]],
      [2, [201, 202]]
    ]);

    let checked = new Set<number>([101]);
    expect(getExportProfileCheckMeta(1, shopsByProfile, checked, 3)).toEqual({
      checked: true,
      indeterminate: true,
      selectedCount: 1,
      totalCount: 3
    });
    expect(getExportProfileCheckMeta(2, shopsByProfile, checked, 2)).toEqual({
      checked: false,
      indeterminate: false,
      selectedCount: 0,
      totalCount: 2
    });
    expect(getExportProfileCheckMeta(99, shopsByProfile, checked, 4)).toEqual({
      checked: false,
      indeterminate: false,
      selectedCount: 0,
      totalCount: 4
    });

    // Partial -> check all shops of profile 1
    checked = toggleExportProfileShops(1, shopsByProfile, checked);
    expect([...checked].sort((a, b) => a - b)).toEqual([101, 102, 103]);
    expect(getExportProfileCheckMeta(1, shopsByProfile, checked, 3).indeterminate).toBe(false);

    // All checked -> uncheck all shops of profile 1
    checked = toggleExportProfileShops(1, shopsByProfile, checked);
    expect([...checked]).toEqual([]);

    // None checked -> check all shops of profile 2
    checked = toggleExportProfileShops(2, shopsByProfile, checked);
    expect([...checked].sort((a, b) => a - b)).toEqual([201, 202]);
  });
});
