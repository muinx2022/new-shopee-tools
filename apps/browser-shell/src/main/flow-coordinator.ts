import { randomUUID } from 'node:crypto';
import type { ProfileLane } from '@new-shopee-tools/shared-contracts';

export function normalizeSubaccountUser(user: string | null | undefined): string | null {
  const cleaned = (user ?? '').trim().toLowerCase();
  return cleaned || null;
}

export interface FlowRunHandle {
  readonly id: string;
  readonly lane: ProfileLane;
  readonly action: string;
  readonly signal: AbortSignal;
  readonly profileIds: ReadonlySet<number>;
  readonly subaccountUsers: ReadonlySet<string>;
}

export interface FlowStartOptions {
  lane: ProfileLane;
  action: string;
  profileIds?: Iterable<number>;
  subaccountUsers?: Iterable<string | null | undefined>;
}

export type FlowStartResult =
  | { ok: true; handle: FlowRunHandle }
  | { ok: false; message: string };

interface ActiveLaneEntry {
  handle: FlowRunHandle;
  abort: AbortController;
  abortReason: 'verify' | 'login' | null;
}

export class FlowCoordinator {
  private readonly activeByLane = new Map<ProfileLane, ActiveLaneEntry>();

  isLaneBusy(lane: ProfileLane): boolean {
    return this.activeByLane.has(lane);
  }

  getLaneAction(lane: ProfileLane): string | null {
    return this.activeByLane.get(lane)?.handle.action ?? null;
  }

  laneHoldsProfile(lane: ProfileLane, profileId: number): boolean {
    return this.activeByLane.get(lane)?.handle.profileIds.has(profileId) ?? false;
  }

  isProfileBusy(profileId: number): boolean {
    for (const entry of this.activeByLane.values()) {
      if (entry.handle.profileIds.has(profileId)) return true;
    }
    return false;
  }

  isSubaccountBusyInLane(lane: ProfileLane, subaccountUser: string | null | undefined): boolean {
    const normalized = normalizeSubaccountUser(subaccountUser);
    if (!normalized) return false;
    return this.activeByLane.get(lane)?.handle.subaccountUsers.has(normalized) ?? false;
  }

  isSubaccountBusyInOtherLane(
    myLane: ProfileLane,
    subaccountUser: string | null | undefined
  ): boolean {
    const normalized = normalizeSubaccountUser(subaccountUser);
    if (!normalized) return false;
    for (const [lane, entry] of this.activeByLane.entries()) {
      if (lane === myLane) continue;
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

    for (const [otherLane, entry] of this.activeByLane.entries()) {
      for (const pid of profileIds) {
        if (entry.handle.profileIds.has(pid)) {
          return {
            ok: false,
            message: `Hồ sơ #${pid} đang bận ở luồng "${otherLane}" (${entry.handle.action}) — hãy đợi xong hoặc bấm Dừng.`
          };
        }
      }
    }

    const checksSubaccountConflict = opts.lane === 'xem' || opts.lane === 'marketing';
    for (const [otherLane, entry] of this.activeByLane.entries()) {
      if (!checksSubaccountConflict && otherLane !== 'xem' && otherLane !== 'marketing') {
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
    const handle: FlowRunHandle = {
      id: randomUUID(),
      lane: opts.lane,
      action: opts.action,
      signal: abort.signal,
      profileIds,
      subaccountUsers
    };
    this.activeByLane.set(opts.lane, { handle, abort, abortReason: null });
    return { ok: true, handle };
  }

  finish(handle: FlowRunHandle): void {
    const entry = this.activeByLane.get(handle.lane);
    if (entry && entry.handle.id === handle.id) {
      this.activeByLane.delete(handle.lane);
    }
  }

  abortLane(lane: ProfileLane, reason?: 'verify' | 'login'): boolean {
    const entry = this.activeByLane.get(lane);
    if (!entry) return false;
    if (reason) entry.abortReason = reason;
    if (!entry.abort.signal.aborted) {
      entry.abort.abort();
      return true;
    }
    return false;
  }

  abortProfile(profileId: number, reason?: 'verify' | 'login'): boolean {
    let aborted = false;
    for (const entry of this.activeByLane.values()) {
      if (!entry.handle.profileIds.has(profileId)) continue;
      if (reason) entry.abortReason = reason;
      if (!entry.abort.signal.aborted) {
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
      if (reason) entry.abortReason = reason;
      if (!entry.abort.signal.aborted) {
        entry.abort.abort();
        aborted = true;
      }
    }
    return aborted;
  }

  abortAll(reason?: 'verify' | 'login'): void {
    for (const entry of this.activeByLane.values()) {
      if (reason) entry.abortReason = reason;
      if (!entry.abort.signal.aborted) {
        entry.abort.abort();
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
    lane: ProfileLane;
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
