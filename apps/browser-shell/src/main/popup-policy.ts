export interface PopupDecision {
  mode: 'native-tab' | 'deny';
  response: { action: 'allow' } | { action: 'deny' };
}

const ABOUT_BLANK_RE = /^about:blank([?#].*)?$/i;
const BG_DOWNLOAD_PATH_RE = /\/download[_-]template\/?$/i;
const BG_MASS_DOWNLOAD_PATH_RE = /\/mass_product\/download_template\b/i;

/**
 * Nhận diện URL popup tải bản mẫu chạy nền (ví dụ Shopee download_template)
 * để không giật tab active của người dùng và tự đóng popup trắng khi tải xong.
 */
export function isBackgroundDownloadPopupUrl(rawUrl: string): boolean {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    return (
      BG_DOWNLOAD_PATH_RE.test(parsed.pathname) ||
      BG_MASS_DOWNLOAD_PATH_RE.test(parsed.pathname)
    );
  } catch {
    return (
      /^https?:\/\//i.test(trimmed) &&
      (/\/download[_-]template(?:[/?#]|$)/i.test(trimmed) ||
        /\/mass_product\/download_template\b/i.test(trimmed))
    );
  }
}

/**
 * Quyết định định tuyến cho window.open / target=_blank:
 * - '' / about:blank / http(s) -> cho phép Electron tạo WebContents gốc (bảo toàn
 *   Referer, POST body, window.opener cho SSO) và nhận nuôi thẳng vào WebContentsView.
 * - scheme lạ / nguy hiểm (javascript:, file:, data:, URL lỗi) -> chặn hoàn toàn.
 */
export function decidePopupAction(rawUrl: string): PopupDecision {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed || ABOUT_BLANK_RE.test(trimmed)) {
    return { mode: 'native-tab', response: { action: 'allow' } };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { mode: 'native-tab', response: { action: 'allow' } };
    }
  } catch {
    return { mode: 'deny', response: { action: 'deny' } };
  }
  return { mode: 'deny', response: { action: 'deny' } };
}
