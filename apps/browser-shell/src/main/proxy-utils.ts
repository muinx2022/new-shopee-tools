export type ParsedProxyResult =
  | {
      ok: true;
      mode: 'direct' | 'fixed_servers';
      proxyRules: string | null;
      username: string | null;
      password: string | null;
      masked: string;
    }
  | {
      ok: false;
      error: string;
    };

const ALLOWED_PROXY_SCHEMES = new Set(['http:', 'https:', 'socks4:', 'socks5:']);

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Phân tích URL proxy (http/https/socks4/socks5) tách riêng thông tin đăng nhập
 * khỏi proxyRules cho Chromium, đồng thời tạo chuỗi masked không lộ mật khẩu.
 */
export function parseProxyUrl(raw: string | null | undefined): ParsedProxyResult {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) {
    return {
      ok: true,
      mode: 'direct',
      proxyRules: null,
      username: null,
      password: null,
      masked: ''
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      ok: false,
      error: 'URL proxy không hợp lệ (ví dụ đúng: http://user:pass@ip:port hoặc socks5://ip:port).'
    };
  }

  const scheme = parsed.protocol.toLowerCase();
  if (!ALLOWED_PROXY_SCHEMES.has(scheme)) {
    return {
      ok: false,
      error: `Giao thức proxy "${scheme}" không được hỗ trợ (chỉ hỗ trợ http://, https://, socks4://, socks5://).`
    };
  }

  if (!parsed.hostname) {
    return {
      ok: false,
      error: 'URL proxy thiếu địa chỉ host/IP.'
    };
  }

  const hostPort = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  const proxyRules = `${scheme}//${hostPort}`;
  const hasUser = parsed.username.length > 0;
  const hasPass = parsed.password.length > 0;
  const username = hasUser ? safeDecode(parsed.username) : null;
  const password = hasPass ? safeDecode(parsed.password) : hasUser ? '' : null;
  const masked = username !== null
    ? `${scheme}//${username}:***@${hostPort}`
    : hasPass
      ? `${scheme}//:***@${hostPort}`
      : proxyRules;

  return {
    ok: true,
    mode: 'fixed_servers',
    proxyRules,
    username,
    password,
    masked
  };
}

export function maskProxyUrl(raw: string | null | undefined): string {
  const parsed = parseProxyUrl(raw);
  if (!parsed.ok) return '(proxy không hợp lệ)';
  return parsed.masked;
}
