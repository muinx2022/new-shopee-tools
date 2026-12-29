import type {
  BrowserProfileDto,
  DiscoveredShopDto,
  FlowLogEntry
} from '@new-shopee-tools/shared-contracts';

export {
  DEFAULT_PICKUP_PROVINCE,
  isAllowedPickupProvince,
  PICKUP_PROVINCE_PRESETS,
  type PickupProvinceOption
} from '@new-shopee-tools/shared-contracts';

const ALLOWED_PROXY_SCHEMES = new Set(['http:', 'https:', 'socks4:', 'socks5:']);

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function computeLocalDayKey(now: Date = new Date()): string {
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

export function decideDayRollover(
  viewingDayKey: string,
  previousTodayKey: string,
  currentTodayKey: string
): { rollover: boolean; nextDayKey: string } {
  if (previousTodayKey !== currentTodayKey && viewingDayKey === previousTodayKey) {
    return { rollover: true, nextDayKey: currentTodayKey };
  }
  return { rollover: false, nextDayKey: viewingDayKey };
}

export function formatPinnedShopsText(shops: DiscoveredShopDto[]): {
  text: string;
  abnormal: boolean;
} {
  const seen = new Set<string>();
  const unique: Array<{ key: string; name: string }> = [];

  for (const s of shops) {
    const key =
      s.shopId !== null && s.shopId !== undefined && s.shopId > 0
        ? String(s.shopId)
        : (s.rowKey || s.shopLogin || String(s.id)).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push({
      key,
      name: (s.shopName ?? '').trim()
    });
  }

  const formatOne = (item: { key: string; name: string }): string =>
    item.name ? `${item.name} (id ${item.key})` : `id ${item.key}`;

  if (unique.length === 0) {
    return { text: '(chưa có)', abnormal: false };
  }
  if (unique.length === 1) {
    return { text: formatOne(unique[0]), abnormal: false };
  }
  return {
    text: `BẤT THƯỜNG — ${unique.map(formatOne).join('; ')} (bấm "Quên shop đã lưu" rồi chạy lại)`,
    abnormal: true
  };
}

export function previewProxyInput(rawProxy: string | null | undefined): {
  valid: boolean;
  mode: 'direct' | 'proxy';
  summary: string;
} {
  const trimmed = (rawProxy ?? '').trim();
  if (!trimmed) {
    return {
      valid: true,
      mode: 'direct',
      summary: 'IP trực tiếp (không dùng proxy)'
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      valid: false,
      mode: 'proxy',
      summary: 'URL proxy không hợp lệ (ví dụ: http://user:pass@ip:port hoặc socks5://ip:port).'
    };
  }

  const scheme = parsed.protocol.toLowerCase();
  if (!ALLOWED_PROXY_SCHEMES.has(scheme)) {
    return {
      valid: false,
      mode: 'proxy',
      summary: `Giao thức "${scheme}" không hỗ trợ (chỉ hỗ trợ http:, https:, socks4:, socks5:).`
    };
  }

  if (!parsed.hostname) {
    return {
      valid: false,
      mode: 'proxy',
      summary: 'URL proxy thiếu địa chỉ host/IP.'
    };
  }

  const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  const hasUser = parsed.username.length > 0;
  const hasPass = parsed.password.length > 0;
  const username = hasUser ? safeDecode(parsed.username) : '';

  const masked = hasUser
    ? hasPass
      ? `${scheme}//${username}:***@${hostPort}`
      : `${scheme}//${username}@${hostPort}`
    : hasPass
      ? `${scheme}//:***@${hostPort}`
      : `${scheme}//${hostPort}`;

  return {
    valid: true,
    mode: 'proxy',
    summary: `Proxy hợp lệ: ${masked}`
  };
}

export function formatAccountTimestamp(iso: string | null | undefined): string {
  const raw = (iso ?? '').trim();
  if (!raw) return '—';
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return '—';
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${d.getFullYear()} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

export function filterLogsForAccount(
  logs: FlowLogEntry[],
  profile: BrowserProfileDto | null,
  shops: DiscoveredShopDto[],
  clearedAfterIso?: string | null
): FlowLogEntry[] {
  const clearedMs = clearedAfterIso ? new Date(clearedAfterIso).getTime() : NaN;
  const hasCutoff = Number.isFinite(clearedMs);

  const timeFiltered = hasCutoff
    ? logs.filter((entry) => {
        const tsMs = new Date(entry.ts).getTime();
        return Number.isFinite(tsMs) && tsMs > clearedMs;
      })
    : logs;

  if (!profile) {
    return timeFiltered;
  }

  const needles = new Set<string>();
  const addNeedle = (val: string | null | undefined) => {
    const clean = (val ?? '').trim().toLowerCase();
    if (clean.length >= 3) {
      needles.add(clean);
    }
  };

  addNeedle(profile.name);
  addNeedle(profile.subaccountUser);
  for (const s of shops) {
    addNeedle(s.shopName);
    addNeedle(s.shopLogin);
  }

  if (needles.size === 0) {
    return [];
  }

  const needleList = Array.from(needles);
  return timeFiltered.filter((entry) => {
    const msgLower = entry.message.toLowerCase();
    return needleList.some((needle) => msgLower.includes(needle));
  });
}
