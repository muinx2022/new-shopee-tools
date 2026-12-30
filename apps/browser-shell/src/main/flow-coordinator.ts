import { randomUUID } from 'node:crypto';
import type { FlowSlot, ProfileLane } from '@new-shopee-tools/shared-contracts';

export function slotToModuleLane(slot: FlowSlot): ProfileLane {
  switch (slot) {
    case 'xem':
    case 'xem_upload':
    case 'xem_video':
    case 'xem_live_video':
    case 'xem_price_auction':
      return 'xem';
    case 'orders':
      return 'orders';
    case 'marketing':
      return 'marketing';
    case 'harvest':
      return 'harvest';
  }
}

const SELLER_SUBACCOUNT_SLOTS: ReadonlySet<FlowSlot> = new Set<FlowSlot>([
  'xem',
  'xem_upload',
  'xem_video',
  'xem_live_video',
  'xem_price_auction',
  'marketing'
]);

export function normalizeSubaccountUser(user: string | null | undefined): string | null {
  const cleaned = (user ?? '').trim().toLowerCase();
  return cleaned || null;
}

export interface FlowRunHandle {
  readonly id: string;
  readonly lane: FlowSlot;
  readonly action: string;
  readonly signal: AbortSignal;
  readonly profileIds: ReadonlySet<number>;
  readonly subaccountUsers: ReadonlySet<string>;
  getProfileSignal: (profileId: number) => AbortSignal;
  getProfileAbortReason: (profileId: number) => 'verify' | 'login' | null;
}

export interface FlowStartOptions {
  lane: FlowSlot;
  action: string;
  profileIds?: Iterable<number>;
  subaccountUsers?: Iterable<string | null | undefined>;
}

export type FlowStartResult =
  | { ok: true; handle: FlowRunHandle }
  | { ok: false; message: string };

interface ProfileAbortEntry {
  controller: AbortController;
  reason: 'verify' | 'login' | null;
}

interface ActiveLaneEntry {
  handle: FlowRunHandle;
  abort: AbortController;
  abortReason: 'verify' | 'login' | null;
  profileAborts: Map<number, ProfileAbortEntry>;
}

export class FlowCoordinator {
  private readonly activeByLane = new Map<FlowSlot, ActiveLaneEntry>();

  isLaneBusy(slot: FlowSlot): boolean {
    return this.activeByLane.has(slot);
  }

  getLaneAction(slot: FlowSlot): string | null {
    return this.activeByLane.get(slot)?.handle.action ?? null;
  }

  laneHoldsProfile(slot: FlowSlot, profileId: number): boolean {
    return this.activeByLane.get(slot)?.handle.profileIds.has(profileId) ?? false;
  }

  isProfileBusy(profileId: number, moduleLane?: ProfileLane): boolean {
    for (const entry of this.activeByLane.values()) {
      if (moduleLane && slotToModuleLane(entry.handle.lane) !== moduleLane) continue;
      if (entry.handle.profileIds.has(profileId)) return true;
    }
    return false;
  }

  getActiveProfileIds(): number[] {
    const ids = new Set<number>();
    for (const entry of this.activeByLane.values()) {
      for (const pid of entry.handle.profileIds) {
        ids.add(pid);
      }
    }
    return [...ids].sort((a, b) => a - b);
  }

  getBusyProfileIdsByModule(): Record<ProfileLane, number[]> {
    const buckets: Record<ProfileLane, Set<number>> = {
      xem: new Set<number>(),
      orders: new Set<number>(),
      marketing: new Set<number>(),
      harvest: new Set<number>()
    };
    for (const entry of this.activeByLane.values()) {
      const target = buckets[slotToModuleLane(entry.handle.lane)];
      for (const pid of entry.handle.profileIds) {
        target.add(pid);
      }
    }
    return {
      xem: [...buckets.xem].sort((a, b) => a - b),
      orders: [...buckets.orders].sort((a, b) => a - b),
      marketing: [...buckets.marketing].sort((a, b) => a - b),
      harvest: [...buckets.harvest].sort((a, b) => a - b)
    };
  }

  getActiveSlots(): FlowSlot[] {
    return [...this.activeByLane.keys()];
  }

  getActionForProfile(profileId: number, moduleLane?: ProfileLane): string | null {
    for (const entry of this.activeByLane.values()) {
      if (moduleLane && slotToModuleLane(entry.handle.lane) !== moduleLane) continue;
      if (entry.handle.profileIds.has(profileId)) {
        return entry.handle.action;
      }
    }
    return null;
  }

  isSubaccountBusyInLane(slot: FlowSlot, subaccountUser: string | null | undefined): boolean {
    const normalized = normalizeSubaccountUser(subaccountUser);
    if (!normalized) return false;
    return this.activeByLane.get(slot)?.handle.subaccountUsers.has(normalized) ?? false;
  }

  isSubaccountBusyInSlots(
    slots: Iterable<FlowSlot>,
    subaccountUser: string | null | undefined
  ): boolean {
    const normalized = normalizeSubaccountUser(subaccountUser);
    if (!normalized) return false;
    for (const slot of slots) {
      if (this.activeByLane.get(slot)?.handle.subaccountUsers.has(normalized)) {
        return true;
      }
    }
    return false;
  }

  isSubaccountBusyInOtherLane(
    mySlot: FlowSlot,
    subaccountUser: string | null | undefined
  ): boolean {
    const normalized = normalizeSubaccountUser(subaccountUser);
    if (!normalized) return false;
    for (const [slot, entry] of this.activeByLane.entries()) {
      if (slot === mySlot) continue;
      if (entry.handle.subaccountUsers.has(normalized)) return true;
    }
    return false;
  }

  tryStart(opts: FlowStartOptions): FlowStartResult {
    const existing = this.activeByLane.get(opts.lane);
    if (existing) {
      return {
        ok: false,
        message: `Luồng "${opts.lane}" đang chạy "${existing.handle.action}" — hãy đợi xong hoặc bấm Dừng.`
      };
    }

    const profileIds = new Set<number>();
    if (opts.profileIds) {
      for (const id of opts.profileIds) {
        if (Number.isFinite(id)) {
          profileIds.add(id);
        }
      }
    }

    const subaccountUsers = new Set<string>();
    if (opts.subaccountUsers) {
      for (const raw of opts.subaccountUsers) {
        const normalized = normalizeSubaccountUser(raw);
        if (normalized) subaccountUsers.add(normalized);
      }
    }

    const targetModuleLane = slotToModuleLane(opts.lane);
    for (const [otherLane, entry] of this.activeByLane.entries()) {
      if (slotToModuleLane(otherLane) !== targetModuleLane) continue;
      for (const pid of profileIds) {
        if (entry.handle.profileIds.has(pid)) {
          return {
            ok: false,
            message: `Hồ sơ #${pid} đang bận ở luồng "${otherLane}" (${entry.handle.action}) — hãy đợi xong hoặc bấm Dừng.`
          };
        }
      }
    }

    const checksSubaccountConflict = SELLER_SUBACCOUNT_SLOTS.has(opts.lane);
    for (const [otherLane, entry] of this.activeByLane.entries()) {
      if (!checksSubaccountConflict || !SELLER_SUBACCOUNT_SLOTS.has(otherLane)) {
        continue;
      }
      for (const sub of subaccountUsers) {
        if (entry.handle.subaccountUsers.has(sub)) {
          return {
            ok: false,
            message: `Tài khoản phụ "${sub}" đang bận ở luồng "${otherLane}" (${entry.handle.action}) — hãy đợi xong hoặc bấm Dừng.`
          };
        }
      }
    }

    const abort = new AbortController();
    const profileAborts = new Map<number, ProfileAbortEntry>();
    for (const pid of profileIds) {
      profileAborts.set(pid, { controller: new AbortController(), reason: null });
    }
    const entry: ActiveLaneEntry = {
      handle: undefined as unknown as FlowRunHandle,
      abort,
      abortReason: null,
      profileAborts
    };
    const getOrCreateProfileAbort = (profileId: number): ProfileAbortEntry => {
      let pa = entry.profileAborts.get(profileId);
      if (!pa) {
        pa = { controller: new AbortController(), reason: null };
        if (entry.abort.signal.aborted) {
          pa.reason = entry.abortReason;
          pa.controller.abort();
        }
        entry.profileAborts.set(profileId, pa);
      }
      return pa;
    };
    const handle: FlowRunHandle = {
      id: randomUUID(),
      lane: opts.lane,
      action: opts.action,
      signal: abort.signal,
      profileIds,
      subaccountUsers,
      getProfileSignal: (profileId) => getOrCreateProfileAbort(profileId).controller.signal,
      getProfileAbortReason: (profileId) => getOrCreateProfileAbort(profileId).reason
    };
    entry.handle = handle;
    this.activeByLane.set(opts.lane, entry);
    return { ok: true, handle };
  }

  finish(handle: FlowRunHandle): void {
    const entry = this.activeByLane.get(handle.lane);
    if (entry && entry.handle.id === handle.id) {
      this.activeByLane.delete(handle.lane);
    }
  }

  abortLane(slot: FlowSlot, reason?: 'verify' | 'login'): boolean {
    const entry = this.activeByLane.get(slot);
    if (!entry) return false;
    let aborted = false;
    if (!entry.abort.signal.aborted) {
      if (reason) entry.abortReason = reason;
      entry.abort.abort();
      aborted = true;
    }
    for (const pa of entry.profileAborts.values()) {
      if (!pa.controller.signal.aborted) {
        if (reason) pa.reason = reason;
        pa.controller.abort();
        aborted = true;
      }
    }
    return aborted;
  }

  abortProfile(
    profileId: number,
    reason?: 'verify' | 'login',
    moduleLane?: ProfileLane
  ): boolean {
    let aborted = false;
    for (const entry of this.activeByLane.values()) {
      if (moduleLane && slotToModuleLane(entry.handle.lane) !== moduleLane) continue;
      if (!entry.handle.profileIds.has(profileId)) continue;
      let pa = entry.profileAborts.get(profileId);
      if (!pa) {
        pa = { controller: new AbortController(), reason: null };
        entry.profileAborts.set(profileId, pa);
      }
      if (!pa.controller.signal.aborted) {
        if (reason) pa.reason = reason;
        pa.controller.abort();
        aborted = true;
      }

      const allProfilesAborted =
        entry.handle.profileIds.size <= 1 ||
        [...entry.handle.profileIds].every(
          (pid) => entry.profileAborts.get(pid)?.controller.signal.aborted === true
        );
      if (allProfilesAborted && !entry.abort.signal.aborted) {
        if (reason) entry.abortReason = reason;
        entry.abort.abort();
        aborted = true;
      }
    }
    return aborted;
  }

  abortSubaccount(subaccountUser: string | null | undefined, reason?: 'verify' | 'login'): boolean {
    const normalized = normalizeSubaccountUser(subaccountUser);
    if (!normalized) return false;
    let aborted = false;
    for (const entry of this.activeByLane.values()) {
      if (!entry.handle.subaccountUsers.has(normalized)) continue;
      if (!entry.abort.signal.aborted) {
        if (reason) entry.abortReason = reason;
        entry.abort.abort();
        aborted = true;
      }
      for (const pa of entry.profileAborts.values()) {
        if (!pa.controller.signal.aborted) {
          if (reason) pa.reason = reason;
          pa.controller.abort();
          aborted = true;
        }
      }
    }
    return aborted;
  }

  abortAll(reason?: 'verify' | 'login'): void {
    for (const entry of this.activeByLane.values()) {
      if (!entry.abort.signal.aborted) {
        if (reason) entry.abortReason = reason;
        entry.abort.abort();
      }
      for (const pa of entry.profileAborts.values()) {
        if (!pa.controller.signal.aborted) {
          if (reason) pa.reason = reason;
          pa.controller.abort();
        }
      }
    }
  }

  getAbortReason(handle: FlowRunHandle): 'verify' | 'login' | null {
    const entry = this.activeByLane.get(handle.lane);
    if (!entry || entry.handle.id !== handle.id) return null;
    return entry.abortReason;
  }

  hasAnyRunning(): boolean {
    return this.activeByLane.size > 0;
  }

  listActive(): Array<{
    lane: FlowSlot;
    action: string;
    profileIds: number[];
    subaccountUsers: string[];
  }> {
    return [...this.activeByLane.values()].map((entry) => ({
      lane: entry.handle.lane,
      action: entry.handle.action,
      profileIds: [...entry.handle.profileIds],
      subaccountUsers: [...entry.handle.subaccountUsers]
    }));
  }
}
