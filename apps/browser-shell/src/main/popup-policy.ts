export interface PopupDecision {
  mode: 'native-tab' | 'deny';
  response: { action: 'allow' } | { action: 'deny' };
}

const ABOUT_BLANK_RE = /^about:blank([?#].*)?$/i;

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
