import type { FlowProgressState, FlowSlot, ProfileLane } from '@new-shopee-tools/shared-contracts';

export const IDLE_FLOW_PROGRESS: FlowProgressState = {
  running: false,
  action: null,
  profileId: null,
  message: 'Sẵn sàng'
};

export function resolveProfileScopedXemProgress(
  progress: FlowProgressState,
  selectedProfileId: number | null | undefined
): FlowProgressState {
  if (progress.running) {
    return progress;
  }
  if (
    selectedProfileId != null &&
    progress.profileId != null &&
    progress.profileId !== selectedProfileId
  ) {
    return IDLE_FLOW_PROGRESS;
  }
  return progress;
}

export const FLOW_SLOT_LABELS: Record<FlowSlot, string> = {
  xem: 'Product Man',
  xem_upload: 'Auto Upload',
  xem_video: 'Gắn video',
  xem_live_video: 'Upload Video (Live & Video)',
  xem_price_auction: 'Đấu Giá Rẻ Vô Địch',
  orders: 'Check đơn',
  marketing: 'Marketing',
  harvest: 'Scrape Data'
};

function slotToLaneKey(slot: FlowSlot): ProfileLane {
  if (
    slot === 'xem' ||
    slot === 'xem_upload' ||
    slot === 'xem_video' ||
    slot === 'xem_live_video' ||
    slot === 'xem_price_auction'
  ) {
    return 'xem';
  }
  return slot;
}

export function hasActiveFlows(progress: FlowProgressState | null | undefined): boolean {
  return Boolean(progress && (progress.running || (progress.activeSlots?.length ?? 0) > 0));
}

export function formatActiveFlowSummary(progress: FlowProgressState | null | undefined): string {
  if (!hasActiveFlows(progress) || !progress) return '';

  const formatSlot = (slot: FlowSlot): string => {
    const label = FLOW_SLOT_LABELS[slot] ?? slot;
    const count = progress.busyModuleProfiles?.[slotToLaneKey(slot)]?.length ?? 0;
    return count > 0 ? `${label} (${count} TK)` : label;
  };

  const activeSlots = progress.activeSlots ?? [];
  if (progress.running && progress.message.trim()) {
    const base = `${progress.message.trim()}${progress.total ? ` (${progress.currentIndex ?? 0}/${progress.total})` : ''}`;
    const otherSlots = activeSlots.filter((s) => s !== 'xem');
    return otherSlots.length > 0
      ? `${base} · Cùng chạy: ${otherSlots.map(formatSlot).join(', ')}`
      : base;
  }

  return `Đang chạy: ${activeSlots.map(formatSlot).join(', ')}`;
}
