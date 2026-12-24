import type {
  OrdersAutoLoopSettingsDto,
  OrdersAutoLoopStatusDto,
  OrdersCheckRunStatusDto,
  OrdersDashboardStatsDto,
  OrdersDashboardStatsInput,
  OrdersPickupAddressStatus,
  OrdersReturnSotLyDo,
  OrdersRowDto,
  OrdersShopStatisticRowDto,
  OrdersStatisticBreakdownDto,
  OrdersStatusFilter,
  OrdersSyncDirectoryResultDto
} from '@new-shopee-tools/shared-contracts';

export type {
  OrdersAutoLoopSettingsDto,
  OrdersAutoLoopStatusDto,
  OrdersDashboardStatsDto,
  OrdersDashboardStatsInput,
  OrdersShopStatisticRowDto,
  OrdersStatisticBreakdownDto,
  OrdersSyncDirectoryResultDto
};

export type OrdersSubTabKey = 'run' | 'list' | 'stats';
export type OrdersListViewMode = 'orders' | 'returns';

export const ORDERS_STATUS_FILTER_OPTIONS: ReadonlyArray<{
  value: OrdersStatusFilter;
  label: string;
}> = [
  { value: 'all', label: 'Tất cả' },
  { value: 'prepare', label: 'Chuẩn bị hàng' },
  { value: 'cancelled', label: 'Đã hủy' },
  { value: 'delivered', label: 'Đã giao' },
  { value: 'has_return', label: 'Có trả hàng' },
  { value: 'missing_final', label: 'Thiếu tiền cuối' }
];

export const ORDERS_SOT_LY_DO_LABELS: Record<OrdersReturnSotLyDo, string> = {
  tran: 'Chạm trần trang/dòng',
  sap_xep: 'Không xác nhận sắp xếp',
  lat_truot: 'Lật trang trượt',
  doc_hong: 'Lỗi đọc trang'
};

export const IDLE_ORDERS_CHECK_STATUS: OrdersCheckRunStatusDto = {
  running: false,
  runId: null,
  profileId: null,
  phaseText: 'Sẵn sàng',
  message: 'Sẵn sàng chạy Check đơn.',
  currentShopIndex: 0,
  totalShops: 0,
  currentShopName: null,
  results: [],
  startedAt: null,
  finishedAt: null,
  error: null
};

export function formatSotLyDo(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return 'Không rõ nguyên nhân';
  const parts = trimmed
    .split(/[,\s;|]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return trimmed;
  return parts
    .map((key) => ORDERS_SOT_LY_DO_LABELS[key as OrdersReturnSotLyDo] ?? key)
    .join(', ');
}

export function formatVnd(
  amount: number | null | undefined,
  fallbackText?: string | null
): string {
  if (typeof amount === 'number' && Number.isFinite(amount)) {
    return `${Math.round(amount).toLocaleString('vi-VN')}₫`;
  }
  const fb = (fallbackText ?? '').trim();
  return fb || '—';
}

export function formatOrdersDateTime(iso: string | null | undefined): string {
  const trimmed = (iso ?? '').trim();
  if (!trimmed) return '—';
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return trimmed;
  return d.toLocaleString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
}

export function formatOrdersDate(iso: string | null | undefined): string {
  const trimmed = (iso ?? '').trim();
  if (!trimmed) return '—';
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return trimmed;
  return d.toLocaleDateString('vi-VN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric'
  });
}

export function orderStatusMeta(status: string | null | undefined): {
  label: string;
  className: string;
} {
  const raw = (status ?? '').trim();
  const s = raw.toLowerCase();
  if (!raw) return { label: 'Không rõ', className: 'ord-badge ord-badge-muted' };

  if (
    s.includes('chuẩn bị') ||
    s.includes('prepare') ||
    s.includes('to_ship') ||
    s.includes('chờ lấy') ||
    s.includes('ready_to_ship') ||
    s.includes('processed')
  ) {
    return { label: raw, className: 'ord-badge ord-badge-warn' };
  }
  if (s.includes('hủy') || s.includes('huỷ') || s.includes('cancel')) {
    return { label: raw, className: 'ord-badge ord-badge-danger' };
  }
  if (
    s.includes('đã giao') ||
    s.includes('hoàn thành') ||
    s.includes('completed') ||
    s.includes('delivered')
  ) {
    return { label: raw, className: 'ord-badge ord-badge-ok' };
  }
  if (s.includes('đang giao') || s.includes('shipping') || s.includes('in_transit')) {
    return { label: raw, className: 'ord-badge ord-badge-info' };
  }
  return { label: raw, className: 'ord-badge ord-badge-muted' };
}

export function returnStatusMeta(status: string | null | undefined): {
  label: string;
  className: string;
} {
  const raw = (status ?? '').trim();
  const s = raw.toLowerCase();
  if (!raw) return { label: 'Không rõ', className: 'ord-badge ord-badge-muted' };
  if (s.includes('hoàn tiền') || s.includes('đã hoàn') || s.includes('chấp nhận') || s.includes('accepted')) {
    return { label: raw, className: 'ord-badge ord-badge-ok' };
  }
  if (s.includes('từ chối') || s.includes('hủy') || s.includes('huỷ') || s.includes('cancel') || s.includes('reject')) {
    return { label: raw, className: 'ord-badge ord-badge-muted' };
  }
  return { label: raw, className: 'ord-badge ord-badge-warn' };
}

export function pickupAddressStatusMeta(
  status?: OrdersPickupAddressStatus | null
): { label: string; className: string } {
  switch (status) {
    case 'ok':
      return { label: 'ĐC OK', className: 'ord-badge ord-badge-ok' };
    case 'failed':
      return { label: 'Lỗi ĐC', className: 'ord-badge ord-badge-danger' };
    case 'retry_ok':
      return { label: 'Gỡ CB', className: 'ord-badge ord-badge-ok' };
    case 'retry_failed':
      return { label: 'Vẫn lỗi ĐC', className: 'ord-badge ord-badge-danger' };
    case 'skipped':
      return { label: 'Bỏ qua', className: 'ord-badge ord-badge-muted' };
    case 'captcha':
      return { label: 'Captcha', className: 'ord-badge ord-badge-warn' };
    default:
      return { label: '—', className: 'ord-badge ord-badge-muted' };
  }
}

export function isMissingSlipEligible(order: OrdersRowDto): boolean {
  return (
    Boolean(order.trackingNumber?.trim()) &&
    !order.hasValidSlip &&
    !order.cancelReason?.trim() &&
    !/hủy|huỷ|cancel/i.test(order.status ?? '')
  );
}

export function clampInt(raw: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(min, Math.min(max, Math.round(raw)));
}
