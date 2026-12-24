import { describe, expect, it } from 'vitest';
import {
  shouldStopWaitingForNewTab,
  sleepAbortable
} from '../src/main/tab-wait-helpers';

describe('tab-wait-helpers', () => {
  describe('shouldStopWaitingForNewTab', () => {
    it('returns true when opener closed and no new tab exists', () => {
      expect(
        shouldStopWaitingForNewTab({
          openerTabId: 'tab-opener',
          hasLiveOpener: false,
          hasLiveNewTab: false,
          profileTabCount: 1
        })
      ).toBe(true);
    });

    it('returns false when opener closed but a live new tab exists', () => {
      expect(
        shouldStopWaitingForNewTab({
          openerTabId: 'tab-opener',
          hasLiveOpener: false,
          hasLiveNewTab: true,
          profileTabCount: 1
        })
      ).toBe(false);
    });

    it('returns true when profile has zero live tabs', () => {
      expect(
        shouldStopWaitingForNewTab({
          openerTabId: null,
          hasLiveOpener: false,
          hasLiveNewTab: false,
          profileTabCount: 0
        })
      ).toBe(true);
    });

    it('returns false when opener is still alive', () => {
      expect(
        shouldStopWaitingForNewTab({
          openerTabId: 'tab-opener',
          hasLiveOpener: true,
          hasLiveNewTab: false,
          profileTabCount: 1
        })
      ).toBe(false);
    });

    it('returns false when openerTabId is null and profile still has live tabs', () => {
      expect(
        shouldStopWaitingForNewTab({
          openerTabId: null,
          hasLiveOpener: false,
          hasLiveNewTab: false,
          profileTabCount: 2
        })
      ).toBe(false);
    });
  });

  describe('sleepAbortable', () => {
    it('rejects immediately when aborted mid-wait', async () => {
      const abort = new AbortController();
      const start = Date.now();
      const promise = sleepAbortable(5_000, abort.signal);
      setTimeout(() => abort.abort(), 20);
      await expect(promise).rejects.toThrow('Đã dừng bởi người dùng');
      expect(Date.now() - start).toBeLessThan(200);
    });

    it('rejects immediately when signal is already aborted', async () => {
      const abort = new AbortController();
      abort.abort();
      const start = Date.now();
      await expect(sleepAbortable(5_000, abort.signal)).rejects.toThrow(
        'Đã dừng bởi người dùng'
      );
      expect(Date.now() - start).toBeLessThan(200);
    });

    it('resolves normally when wait completes without abort', async () => {
      const start = Date.now();
      await expect(sleepAbortable(15)).resolves.toBeUndefined();
      expect(Date.now() - start).toBeGreaterThanOrEqual(10);
    });
  });
});
