export interface StopWaitingForNewTabOptions {
  openerTabId: string | null;
  hasLiveOpener: boolean;
  hasLiveNewTab: boolean;
  profileTabCount: number;
}

/**
 * Chờ ngắn có thể huỷ ngay lập tức khi AbortSignal được kích hoạt.
 */
export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Đã dừng bởi người dùng'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Đã dừng bởi người dùng'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Quyết định dừng sớm vòng chờ tab banhang mới khi opener đã đóng và không còn tab mới nào
 * hoặc profile không còn bất kỳ tab nào đang sống.
 */
export function shouldStopWaitingForNewTab(opts: StopWaitingForNewTabOptions): boolean {
  return (
    (opts.openerTabId !== null && !opts.hasLiveOpener && !opts.hasLiveNewTab) ||
    opts.profileTabCount === 0
  );
}
