import type { BrowserProfileDto, ProfileLane } from '@new-shopee-tools/shared-contracts';

export function resolvePartitionKeyForLane(profileId: number, lane: ProfileLane): string {
  return lane === 'xem' ? `persist:profile-${profileId}` : `persist:profile-${profileId}-${lane}`;
}

export function toRuntimeProfile(profile: BrowserProfileDto, lane: ProfileLane): BrowserProfileDto {
  return {
    ...profile,
    lane,
    partitionKey: resolvePartitionKeyForLane(profile.id, lane)
  };
}
