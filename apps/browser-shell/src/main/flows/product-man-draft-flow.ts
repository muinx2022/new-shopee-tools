import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type {
  BrowserProfileDto,
  DraftActionResultDto,
  FlowActionResult,
  FlowProgressState,
  LogLevel,
  PerShopDraftSummaryDto,
  ProductManDraftAction,
  PublishQuotaDto
} from '@new-shopee-tools/shared-contracts';
import type { SessionManager } from '../session-manager';
import type { SidecarClient } from '../sidecar-client';
import type { TabManager } from '../tab-manager';
import { classifyShopeeTabAlert, isBanhangUrl } from '../shopee-url-classifier';
import { loadUrlSafe, raceWithAbort } from './flow-common';
import {
  ensureSyncCoreInjected,
  parseExpectedShopId,
  readShopInfoOnly,
  syncShopProductsReadOnly,
  type SyncShopReadOnlyResult
} from './seller-sync-runner';
import { getSellerReturnUrl } from './subaccount-entry-flow';

export const DRAFT_LIST_URL = 'https://banhang.shopee.vn/portal/product/list/unpublished/draft';
export const MAX_RELOAD_RESUMES = 60;
const DRAFT_LIST_ORIGIN = 'https://banhang.shopee.vn';
const DRAFT_LIST_PATH = '/portal/product/list/unpublished/draft';

/**
 * Self-contained patch injected after vendor/seller-sync-core.js (without modifying vendor file).
 * Fixes:
 * 1) Case-insensitive / nested / tab-badge / empty-page draft total detection.
 * 2) Unicode NFC/NFD "Xoá" / "Xóa" fallback for row action, footer delete, and modal buttons.
 * 3) Multi-page delete progress when Shopee hides or leaves the total badge stale until empty.
 */
export const DRAFT_UI_PATCH_SCRIPT = `(() => {
  if (globalThis.__nstDraftUiPatch) return;
  const core = globalThis.__shopeeSellerSyncCore;
  if (!core) return;

  const DRAFT_UI = core.DRAFT_UI;
  const PUBLISH_UI = core.PUBLISH_UI;
  const DELETE_DELAY_MIN_MS = core.LIMITS?.publishDelayMinMs ?? 5000;
  const DELETE_DELAY_MAX_MS = core.LIMITS?.publishDelayMaxMs ?? 10000;
  const DELETE_SAY = "xoá bản nháp (giao diện)";
  const EXCLUDED_CLASS_TOKENS = [
    "fix-footer",
    "eds-modal",
    "eds-popover",
    "eds-toast",
    "eds-message",
    "eds-notification",
    "eds-pagination",
    "draft-product-list-table-row",
    "draft-product-list-table-header"
  ];
  const HEADER_COUNT_RE = /^(?:tổng(?:\\s+cộng)?\\s*:?\\s*)?(\\d[\\d.,]*)\\s+(?:sản\\s+phẩm|products?)$/i;
  const TAB_BADGE_RE = /^(?:bản\\s+nháp|drafts?)\\s*\\(\\s*(\\d[\\d.,]*)\\s*\\)$/i;
  const DELETE_LABEL_RE = /^(?:xóa|xoá)$/i;
  const CONFIRM_LABEL_RE = /^xác\\s+nhận$/i;
  const RESULT_LABEL_RE = /^(?:đóng|ok|đã\\s+hiểu|xong)$/i;

  const norm = (s) => String(s ?? "").normalize("NFC").replace(/\\s+/g, " ").trim();
  const isDeleteLabel = (txt) => DELETE_LABEL_RE.test(norm(txt));
  const classes = (el) => String(el?.className ?? "").split(/\\s+/).filter(Boolean);
  const all = (root, sel) => [...(root?.querySelectorAll?.(sel) ?? [])];
  const one = (root, sel) => root?.querySelector?.(sel) ?? null;

  const parseCountNum = (raw) => {
    const n = Number(String(raw ?? "").replace(/[.,]/g, ""));
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  };

  const isVisible = (doc, el) => {
    if (!el) return false;
    const baseVis = typeof el.getClientRects === "function" ? el.getClientRects().length > 0 : !el.hidden;
    if (!baseVis) return false;
    if (typeof el.getBoundingClientRect === "function") {
      const r = el.getBoundingClientRect();
      if (!(r && r.width > 0 && r.height > 0)) return false;
    }
    try {
      const gcs = doc?.defaultView?.getComputedStyle?.bind(doc.defaultView);
      if (typeof gcs === "function") {
        const cs = gcs(el);
        if (cs && (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0)) {
          return false;
        }
      }
    } catch (_) {}
    return true;
  };

  const isDisabled = (el) =>
    el.disabled === true ||
    classes(el).includes("disabled") ||
    classes(el).includes("eds-button--disabled") ||
    classes(el).includes("eds-checkbox--disabled") ||
    (typeof el.getAttribute === "function" &&
      el.getAttribute("disabled") !== null &&
      el.getAttribute("disabled") !== undefined) ||
    (typeof el.getAttribute === "function" && el.getAttribute("aria-disabled") === "true");

  const LOADING_SEL =
    ".eds-table__loading, .eds-react-table-loading, .eds-react-spin-spinning, .eds-loading-indicator, .eds-skeleton, .skeleton-item, .eds-loading, .eds-spinner";
  const PREV_PAGER_SELS = [
    DRAFT_UI.pagerPrev,
    ".eds-pager button.eds-pager__button-prev",
    "li.eds-pager__prev button",
    "button.eds-react-pagination-pager__button-prev"
  ];
  const NEXT_PAGER_SELS = [
    DRAFT_UI.pagerNext,
    ".eds-pager button.eds-pager__button-next",
    "li.eds-pager__next button",
    "button.eds-react-pagination-pager__button-next"
  ];
  const ACTIVE_PAGE_SEL = "li.eds-pager__page.active, li.eds-react-pagination-pager__page.active";
  const PAGE_ITEM_SEL = "li.eds-pager__page, li.eds-react-pagination-pager__page";

  const isPagerElDisabled = (el) =>
    !el ||
    isDisabled(el) ||
    Boolean(
      el.parentElement &&
        String(el.parentElement.tagName ?? "").toUpperCase() === "LI" &&
        isDisabled(el.parentElement)
    );

  const findPageOneButton = (doc) => {
    const active = one(doc, ACTIVE_PAGE_SEL);
    if (!active || !isVisible(doc, active)) return null;
    const activeNum = Number.parseInt(norm(active.textContent), 10);
    if (!Number.isFinite(activeNum) || activeNum <= 1) return null;
    for (const el of all(doc, PAGE_ITEM_SEL)) {
      if (isVisible(doc, el) && !isPagerElDisabled(el) && norm(el.textContent) === "1") {
        return el;
      }
    }
    return null;
  };

  const canClickPrevPage = (doc) => {
    for (const sel of PREV_PAGER_SELS) {
      for (const el of all(doc, sel)) {
        if (isVisible(doc, el) && !isPagerElDisabled(el)) return true;
      }
    }
    return Boolean(findPageOneButton(doc));
  };

  const isExcludedNode = (el) => {
    for (let cur = el; cur; cur = cur.parentElement ?? null) {
      const tag = String(cur.tagName ?? "").toUpperCase();
      if (tag === "BUTTON" || tag === "A") return true;
      const clsList = classes(cur);
      if (clsList.some((c) => EXCLUDED_CLASS_TOKENS.some((tok) => c.includes(tok)))) {
        return true;
      }
    }
    return false;
  };

  const reasonOf = (btn) => {
    let pop = null;
    try {
      pop = typeof btn.closest === "function" ? btn.closest(DRAFT_UI.popover) : null;
    } catch (_) {
      pop = null;
    }
    if (!pop) return null;
    for (const c of all(pop, DRAFT_UI.popoverContent)) {
      const t = norm(c.textContent);
      if (t) return t;
    }
    return null;
  };

  const actionOf = (btn) => ({ el: btn, enabled: !isDisabled(btn), reason: reasonOf(btn) });

  const readDraftTotal = (doc, baseUi, uiRef) => {
    try {
      // Priority 1: table header count (case-insensitive, leaf preferred, small wrapper <= 4 children)
      let best = null;
      for (const el of all(doc, "*")) {
        const childCount = el.children?.length ?? 0;
        if (childCount > 4) continue;
        if (!isVisible(doc, el) || isExcludedNode(el)) continue;
        const t = norm(el.textContent);
        if (!t || t.length > 60) continue;
        const m = HEADER_COUNT_RE.exec(t);
        if (!m) continue;
        const n = parseCountNum(m[1]);
        if (n === null) continue;
        if (!best || childCount < best.childCount) {
          best = { total: n, childCount };
          if (childCount === 0) break;
        }
      }
      if (best) return { total: best.total, source: "table-header" };
    } catch (_) {}

    try {
      // Priority 2: vendor core draftCount()
      const baseTotal = baseUi.draftCount().total;
      if (typeof baseTotal === "number" && Number.isSafeInteger(baseTotal) && baseTotal >= 0) {
        return { total: baseTotal, source: "base" };
      }
    } catch (_) {}

    try {
      // Priority 3: empty page 1 (cannot go back) -> overrides stale tab badge only
      if (!uiRef.loading() && uiRef.rows().length === 0 && uiRef.empty() && !canClickPrevPage(doc)) {
        return { total: 0, source: "empty" };
      }
    } catch (_) {}

    try {
      // Priority 4: tab badge fallback
      const activeTabs = all(doc, ".eds-tabs__nav-tab.active, [role='tab'][aria-selected='true']");
      const otherTabs = all(doc, ".eds-tabs__nav-tab");
      const seen = new Set();
      for (const el of [...activeTabs, ...otherTabs]) {
        if (seen.has(el)) continue;
        seen.add(el);
        if (!isVisible(doc, el)) continue;
        const t = norm(el.textContent);
        const m = TAB_BADGE_RE.exec(t);
        if (!m) continue;
        const n = parseCountNum(m[1]);
        if (n !== null) return { total: n, source: "tab-badge" };
      }
    } catch (_) {}

    return { total: null, source: "none" };
  };

  const makeDraftListUi = (env) => {
    const doc = env.document;
    const baseUi = core.makeDraftListUi(env);
    const ui = {
      ...baseUi,
      loading: () =>
        baseUi.loading() ||
        all(doc, LOADING_SEL).some(
          (el) => !(typeof el.closest === "function" && el.closest(".eds-modal")) && isVisible(doc, el)
        ),
      empty: () => !ui.loading() && all(doc, DRAFT_UI.empty).some((el) => isVisible(doc, el)),
      rows: () =>
        baseUi.rows().map((r) => {
          if (r.deleteAction) return r;
          const delAct =
            all(r.row, DRAFT_UI.rowAction).find((b) => isVisible(doc, b) && isDeleteLabel(b.textContent)) ?? null;
          return delAct ? { ...r, deleteAction: actionOf(delAct) } : r;
        }),
      draftCount: () => ({
        total: readDraftTotal(doc, baseUi, ui).total,
        rows: baseUi.rows().length
      }),
      draftCountDetailed: () => {
        const detail = readDraftTotal(doc, baseUi, ui);
        return { ...detail, rows: baseUi.rows().length };
      },
      footerDelete: () => {
        const base = baseUi.footerDelete();
        if (base.button) return base;
        const f = one(doc, DRAFT_UI.footer);
        const shown = Boolean(f) && isVisible(doc, f);
        if (!shown) return base;
        const btn =
          all(doc, DRAFT_UI.footerButtons).find((b) => isVisible(doc, b) && isDeleteLabel(b.textContent)) ?? null;
        return btn ? { ...base, shown: true, button: actionOf(btn) } : base;
      },
      clickFooterDelete: () => {
        const f = ui.footerDelete();
        if (!f.button || !f.button.enabled) return false;
        f.button.el.click();
        return true;
      },
      prevPage: () => {
        const basePrev = one(doc, DRAFT_UI.pagerPrev);
        if (basePrev && isVisible(doc, basePrev) && !isPagerElDisabled(basePrev) && baseUi.prevPage()) {
          return true;
        }
        for (const sel of PREV_PAGER_SELS) {
          for (const el of all(doc, sel)) {
            if (isVisible(doc, el) && !isPagerElDisabled(el)) {
              el.click();
              return true;
            }
          }
        }
        const pageOne = findPageOneButton(doc);
        if (pageOne) {
          pageOne.click();
          return true;
        }
        return false;
      },
      nextPage: () => {
        const baseNext = one(doc, DRAFT_UI.pagerNext);
        if (baseNext && isVisible(doc, baseNext) && !isPagerElDisabled(baseNext) && baseUi.nextPage()) {
          return true;
        }
        for (const sel of NEXT_PAGER_SELS) {
          for (const el of all(doc, sel)) {
            if (isVisible(doc, el) && !isPagerElDisabled(el)) {
              el.click();
              return true;
            }
          }
        }
        return false;
      }
    };
    return ui;
  };

  const pickDeleteModalButton = (m) => {
    const live = (m?.buttons ?? []).filter((b) => b && b.disabled !== true);
    const xoa = live.find((b) => DELETE_LABEL_RE.test(norm(b.text))) ?? null;
    if (xoa) return { stop: false, btn: xoa };
    const xn = live.find((b) => CONFIRM_LABEL_RE.test(norm(b.text))) ?? null;
    if (xn) return { stop: false, btn: xn };
    const close = live.find((b) => RESULT_LABEL_RE.test(norm(b.text))) ?? null;
    if (close) return { stop: false, btn: close };
    return { stop: true, btn: null };
  };

  const pollUntil = async (deps, fn, timeoutMs) => {
    const t0 = deps.now();
    for (;;) {
      if (deps.aborted?.()) return null;
      const v = await fn();
      if (v) return v;
      if (deps.now() - t0 >= timeoutMs) return null;
      await deps.sleep(PUBLISH_UI.pollMs);
    }
  };

  const sleepAbortable = async (deps, ms) => {
    for (let left = ms; left > 0 && !deps.aborted?.(); left -= 500) {
      await deps.sleep(Math.min(500, left));
    }
  };

  const waitListReady = (deps, timeoutMs) =>
    pollUntil(
      deps,
      () => {
        if (deps.ui.loading()) return null;
        if (deps.ui.rows().length > 0) return "rows";
        return deps.ui.empty() ? "empty" : null;
      },
      timeoutMs
    );

  const touchRun = (deps, run) => {
    run.updatedAt = deps.now();
    deps.save?.(run);
  };

  const sayDelete = (deps, run, text) => {
    run.log.push(new Date(deps.now()).toISOString().slice(11, 19) + " " + text);
    if (run.log.length > PUBLISH_UI.logTail) {
      run.log.splice(0, run.log.length - PUBLISH_UI.logTail);
    }
    deps.log?.(DELETE_SAY + ": " + text);
    deps.progress?.(text);
    touchRun(deps, run);
  };

  const finish = (ok, reason, extra = {}) => ({
    end: { ok, reason, stopped: false, ...extra }
  });

  const setAllChecked = async (deps, want) => {
    const state = () => {
      const rs = deps.ui.rows();
      return rs.length > 0 && rs.every((r) => r.checked === want);
    };
    for (let i = 0; i < 3; i++) {
      if (deps.aborted?.()) return false;
      const rs = deps.ui.rows();
      if (rs.length === 0) return false;
      if (want ? rs.every((r) => r.checked) : rs.every((r) => !r.checked)) return true;
      if (!deps.ui.clickHeader()) return false;
      if (await pollUntil(deps, state, PUBLISH_UI.selectTimeoutMs)) return true;
    }
    const rs = deps.ui.rows();
    return rs.length > 0 && (want ? rs.every((r) => r.checked) : rs.every((r) => !r.checked));
  };

  const handleDeleteModals = async (deps, run) => {
    let waitMs = PUBLISH_UI.modalWaitMs;
    let lastText = null;
    for (let handled = 0; handled < PUBLISH_UI.maxModals; handled++) {
      const m = await pollUntil(deps, () => deps.ui.modal(), waitMs);
      if (!m) return { stop: false };
      if (m.text === lastText) {
        sayDelete(deps, run, "Hộp thoại vẫn còn sau khi bấm — bỏ qua.");
        return { stop: false };
      }
      lastText = m.text;
      run.lastNote = m.text.length > 300 ? m.text.slice(0, 300) : m.text;
      sayDelete(deps, run, "Hộp thoại: " + run.lastNote);
      const pick = pickDeleteModalButton(m);
      if (pick.stop || !pick.btn) {
        sayDelete(deps, run, "Hộp thoại không có nút Xóa hoặc Xác nhận — dừng, không bấm.");
        return { stop: true };
      }
      sayDelete(deps, run, 'Bấm "' + pick.btn.text + '" trong hộp thoại.');
      deps.ui.clickModalButton(pick.btn);
      await deps.sleep(PUBLISH_UI.settleMs);
      waitMs = PUBLISH_UI.modalNextMs;
    }
    return { stop: false };
  };

  const waitEmptySettled = async (deps, settleMs) => {
    const steps = Math.max(1, Math.ceil(settleMs / PUBLISH_UI.pollMs));
    for (let i = 0; i < steps; i++) {
      if (deps.aborted?.()) return "aborted";
      if (deps.ui.loading()) return "loading";
      if (deps.ui.rows().length > 0) return "rows";
      if (!deps.ui.empty()) return "not-empty";
      await deps.sleep(PUBLISH_UI.pollMs);
    }
    if (deps.aborted?.()) return "aborted";
    if (deps.ui.loading()) return "loading";
    if (deps.ui.rows().length > 0) return "rows";
    return deps.ui.empty() ? "empty" : "not-empty";
  };

  const waitRefreshed = async (deps, sigBefore, timeoutMs) => {
    let sawLoading = false;
    const t0 = deps.now();
    for (;;) {
      if (deps.aborted?.()) return false;
      if (deps.ui.loading()) {
        sawLoading = true;
      } else {
        const sig = deps.ui.signature();
        if (sig !== "") {
          if (sig !== sigBefore || sawLoading) {
            await deps.sleep(PUBLISH_UI.settleMs);
            return true;
          }
        } else {
          const detail = deps.ui.draftCountDetailed();
          const headerStillPositive =
            (detail.source === "table-header" || detail.source === "base") &&
            typeof detail.total === "number" &&
            detail.total > 0;
          if (!headerStillPositive && deps.ui.empty()) {
            const settled = await waitEmptySettled(deps, 2400);
            if (settled === "aborted") return false;
            if (settled === "loading") {
              sawLoading = true;
            } else if (settled === "rows") {
              await deps.sleep(PUBLISH_UI.settleMs);
              return true;
            } else if (settled === "empty") {
              const afterDetail = deps.ui.draftCountDetailed();
              const afterPositive =
                (afterDetail.source === "table-header" || afterDetail.source === "base") &&
                typeof afterDetail.total === "number" &&
                afterDetail.total > 0;
              if (!afterPositive) return true;
            }
          }
        }
      }
      if (deps.now() - t0 >= timeoutMs) return false;
      await deps.sleep(PUBLISH_UI.pollMs);
    }
  };

  const deleteUiStep = async (deps, run) => {
    const { ui } = deps;
    const say = (text) => sayDelete(deps, run, text);

    const leftCount = () => {
      const asked = run.lastIds;
      if (asked.length === 0) return 0;
      const currentRows = ui.rows();
      const present = new Set(currentRows.map((r) => r.id).filter((id) => id !== null));
      const still = asked.filter((id) => present.has(id));
      const gone = asked.filter((id) => !present.has(id));
      const before = typeof run.countBefore === "number" ? run.countBefore : null;
      run.lastIds = [];
      run.countBefore = null;
      if (still.length > 0) return gone.length;

      const nowTotal = ui.draftCount().total;
      if (before !== null && typeof nowTotal === "number" && nowTotal < before) {
        return Math.min(before - nowTotal, asked.length);
      }
      if (currentRows.length === 0 && ui.empty()) {
        return asked.length;
      }
      if (present.size > 0) {
        const allPreviouslyClicked = [...present].every((id) => (run.clicked?.[id] ?? 0) > 0);
        if (!allPreviouslyClicked) return gone.length;
      }
      return 0;
    };

    const stopped = () => {
      if (run.lastIds.length > 0 && !ui.loading() && (ui.rows().length > 0 || ui.empty())) {
        const n = leftCount();
        if (n > 0) run.removed += n;
      }
      return { end: { ok: true, reason: "đã dừng theo yêu cầu", stopped: true } };
    };
    const halted = () => deps.aborted?.() === true || run.stopRequested === true;

    if (halted()) return stopped();
    if (run.round >= PUBLISH_UI.maxRounds) {
      return finish(false, "đã đạt trần " + PUBLISH_UI.maxRounds + " vòng — dừng");
    }
    const ready = await waitListReady(deps, PUBLISH_UI.readyTimeoutMs);
    if (halted()) return stopped();
    if (ready === null) {
      return finish(false, "danh sách bản nháp không tải xong sau " + PUBLISH_UI.readyTimeoutMs / 1000 + " giây");
    }
    if (run.before === null) {
      run.before = ui.draftCount();
      touchRun(deps, run);
    }

    if (run.lastIds.length > 0) {
      const asked = run.lastIds.length;
      const n = leftCount();
      if (n > 0) {
        run.noProgress = 0;
        run.removed += n;
        say(n + "/" + asked + " SP vừa chọn đã rời danh sách bản nháp.");
      } else {
        run.noProgress++;
        say("Không SP nào rời danh sách sau lần bấm (lần " + run.noProgress + "/" + PUBLISH_UI.noProgressStop + ").");
        if (run.noProgress >= PUBLISH_UI.noProgressStop) {
          return finish(
            false,
            run.noProgress +
              " vòng liền không SP nào rời danh sách bản nháp" +
              (run.lastNote ? " — Shopee báo: " + run.lastNote : "")
          );
        }
      }
    }

    const onEmptyPage = async () => {
      const settled = await waitEmptySettled(deps, 2700);
      if (settled === "aborted") return stopped();
      if (settled === "rows") return { end: null };
      if (settled === "loading") {
        const loaded = await waitListReady(deps, PUBLISH_UI.readyTimeoutMs);
        if (halted()) return stopped();
        if (loaded === null) {
          return finish(false, "danh sách bản nháp không tải xong sau " + PUBLISH_UI.readyTimeoutMs / 1000 + " giây");
        }
        if (ui.rows().length > 0) return { end: null };
      }

      const detail = ui.draftCountDetailed();
      const total = detail.total;
      const known = typeof total === "number";
      if (known && total <= 0) return finish(true, "đã hết bản nháp");
      const sig0 = ui.signature();
      if (ui.prevPage()) {
        say(
          known
            ? "Trang đang hiện trống nhưng còn " + total + " sản phẩm — bấm trang trước."
            : "Trang đang hiện trống, không đọc được tổng — bấm trang trước."
        );
        const moved = await pollUntil(
          deps,
          () => {
            if (ui.loading()) return null;
            return ui.signature() !== sig0 || ui.rows().length > 0 ? true : null;
          },
          PUBLISH_UI.pageTimeoutMs
        );
        if (moved) await deps.sleep(PUBLISH_UI.settleMs);
        if (halted()) return stopped();
        if (!moved) {
          return finish(
            false,
            known
              ? "bấm trang trước mà danh sách không đổi — còn " + total + " sản phẩm trong bản nháp"
              : "bấm trang trước mà danh sách không đổi — không kết luận được đã hết bản nháp"
          );
        }
        const rdy = await waitListReady(deps, PUBLISH_UI.readyTimeoutMs);
        if (halted()) return stopped();
        if (rdy === null) {
          return finish(false, "danh sách bản nháp không tải xong sau " + PUBLISH_UI.readyTimeoutMs / 1000 + " giây");
        }
        return { end: null };
      }

      if (!known) return finish(true, "đã hết bản nháp");
      const extraSteps = Math.max(1, Math.ceil(3000 / PUBLISH_UI.pollMs));
      for (let i = 0; i < extraSteps; i++) {
        if (halted()) return stopped();
        if (ui.rows().length > 0) return { end: null };
        await deps.sleep(PUBLISH_UI.pollMs);
      }
      if (ui.rows().length > 0) return { end: null };
      return finish(false, "trang đang hiện trống nhưng còn " + total + " sản phẩm trong bản nháp");
    };

    if (ready === "empty" || ui.rows().length === 0) return onEmptyPage();

    if (run.clicks > 0) {
      const wait =
        DELETE_DELAY_MIN_MS +
        Math.floor((deps.random ?? Math.random)() * (DELETE_DELAY_MAX_MS - DELETE_DELAY_MIN_MS + 1));
      say("Nghỉ " + Math.round(wait / 1000) + " giây trước vòng sau…");
      await sleepAbortable(deps, wait);
      if (halted()) return stopped();
      const again = await waitListReady(deps, PUBLISH_UI.readyTimeoutMs);
      if (halted()) return stopped();
      if (again === null) {
        return finish(false, "danh sách bản nháp không tải xong sau " + PUBLISH_UI.readyTimeoutMs / 1000 + " giây");
      }
      if (again === "empty") return onEmptyPage();
    }

    let seenReason = null;
    const rowOf = (id) => ui.rows().find((r) => r.id === id) ?? null;
    const footerOn = () => ui.footerDelete().button?.enabled === true;
    const footerSettledOn = async () => {
      await deps.sleep(PUBLISH_UI.walkSettleMs);
      if (!(await pollUntil(deps, footerOn, PUBLISH_UI.buttonTimeoutMs))) return false;
      await deps.sleep(PUBLISH_UI.confirmMs);
      return footerOn();
    };
    const untick = async (id) => {
      const r = rowOf(id);
      if (r?.checked) ui.clickRow(r);
      return Boolean(await pollUntil(deps, () => rowOf(id)?.checked !== true, PUBLISH_UI.selectTimeoutMs));
    };
    const rowDeletable = (r) => r.id !== null && !(r.deleteAction && r.deleteAction.enabled !== true);
    const backOff = async (picked) => {
      let on = await footerSettledOn();
      while (!on && picked.length > 0) {
        if (halted()) return stopped();
        const why = ui.footerDelete().button?.reason;
        if (why) {
          seenReason = why;
          run.lastNote = why;
        }
        if (!(await untick(picked.pop()))) {
          return finish(false, 'không bỏ tick được dòng vừa làm nút "Xóa" mờ');
        }
        if (picked.length > 0) on = await footerSettledOn();
      }
      if (picked.length === 0) {
        return finish(false, "Shopee không cho xoá" + (seenReason ? ": " + seenReason : ' (nút "Xóa" vẫn mờ)'));
      }
      return null;
    };

    for (;;) {
      if (halted()) return stopped();
      if (!(await setAllChecked(deps, true))) {
        return finish(false, 'không tick được "Chọn tất cả" trên trang Bản nháp');
      }
      for (const r of ui.rows()) {
        if (halted()) return stopped();
        if (r.checked && r.deleteAction && r.deleteAction.enabled !== true) {
          if (!(await untick(r.id))) {
            return finish(false, 'không bỏ tick được dòng có nút "Xóa" đang mờ');
          }
        }
      }
      await pollUntil(deps, () => ui.footerDelete().button, PUBLISH_UI.selectTimeoutMs);
      const f = ui.footerDelete();
      if (!f.button && ui.rows().some((r) => r.checked)) {
        return finish(false, 'không thấy nút "Xóa" ở thanh dưới sau khi tick "Chọn tất cả"');
      }
      if (!f.button || !f.button.enabled) {
        seenReason = f.button?.reason ?? seenReason;
        if (f.button?.reason) run.lastNote = f.button.reason;
        say(
          "Nút Xóa " +
            (f.button ? "bị mờ" : "chưa hiện") +
            (f.button?.reason ? " (" + f.button.reason + ")" : "") +
            " — chọn dần từng SP."
        );
        if (!(await setAllChecked(deps, false))) {
          return finish(false, 'không bỏ tick được "Chọn tất cả"');
        }
        const can = ui.rows().filter(rowDeletable).map((r) => r.id);
        if (can.length === 0) {
          const rowReason = ui.rows().map((r) => r.deleteAction?.reason).find(Boolean) ?? null;
          seenReason = seenReason ?? rowReason;
          const sig0 = ui.signature();
          if (ui.nextPage()) {
            say("Trang này không có SP nào xoá được — sang trang sau.");
            const moved = await waitRefreshed(deps, sig0, PUBLISH_UI.pageTimeoutMs);
            if (halted()) return stopped();
            if (!moved) return finish(false, "bấm trang sau mà danh sách không đổi");
            const rdy = await waitListReady(deps, PUBLISH_UI.readyTimeoutMs);
            if (rdy === null) {
              return finish(false, "danh sách bản nháp không tải xong sau " + PUBLISH_UI.readyTimeoutMs / 1000 + " giây");
            }
            continue;
          }
          return finish(false, "Shopee không cho xoá" + (seenReason ? ": " + seenReason : ' (nút "Xóa" vẫn mờ)'));
        }
        const picked = [];
        for (const id of can) {
          if (halted()) return stopped();
          const r0 = rowOf(id);
          if (!r0 || (r0.deleteAction && r0.deleteAction.enabled !== true)) continue;
          if (!r0.checked) ui.clickRow(r0);
          if (!(await pollUntil(deps, () => rowOf(id)?.checked === true, PUBLISH_UI.selectTimeoutMs))) {
            return finish(false, "không tick được dòng để chọn dần");
          }
          picked.push(id);
          await deps.sleep(PUBLISH_UI.walkSettleMs);
          if (await pollUntil(deps, footerOn, PUBLISH_UI.buttonTimeoutMs)) continue;
          const why = ui.footerDelete().button?.reason ?? seenReason;
          if (why) {
            seenReason = why;
            run.lastNote = why;
          }
          picked.pop();
          if (!(await untick(id))) {
            return finish(false, 'không bỏ tick được dòng vừa làm nút "Xóa" mờ');
          }
          if (picked.length > 0 && !(await pollUntil(deps, footerOn, PUBLISH_UI.buttonTimeoutMs))) {
            const bo = await backOff(picked);
            if (bo) return bo;
          }
        }
        if (picked.length === 0) {
          return finish(false, "Shopee không cho xoá" + (seenReason ? ": " + seenReason : ' (nút "Xóa" vẫn mờ)'));
        }
        const bo = await backOff(picked);
        if (bo) return bo;
        say("Chọn dần: giữ " + picked.length + "/" + can.length + " dòng.");
      }
      break;
    }

    const ids = ui.rows().filter((r) => r.checked && r.id !== null).map((r) => r.id);
    if (ids.length === 0) return finish(false, "không có dòng nào được tick");
    if (ids.every((id) => (run.clicked[id] ?? 0) >= PUBLISH_UI.repeatLimit)) {
      return finish(
        false,
        ids.length +
          " SP đã bị bấm Xóa " +
          PUBLISH_UI.repeatLimit +
          " lần mà vẫn còn ở bản nháp" +
          (run.lastNote ? " — Shopee báo: " + run.lastNote : "")
      );
    }
    if (ui.rows().some((r) => r.checked && r.deleteAction && r.deleteAction.enabled !== true)) {
      return finish(false, 'còn dòng đang tick mà nút "Xóa" riêng đang mờ — không bấm');
    }
    for (const id of ids) run.clicked[id] = (run.clicked[id] ?? 0) + 1;
    const sigBefore = ui.signature();
    run.countBefore = ui.draftCount().total;
    run.lastIds = ids;
    run.round++;
    run.clicks++;
    say("Vòng " + run.round + ": bấm Xóa cho " + ids.length + " SP.");
    if (!ui.clickFooterDelete()) return finish(false, 'không bấm được nút "Xóa" ở thanh dưới');

    const m = await handleDeleteModals(deps, run);
    if (m.stop) {
      return finish(
        false,
        'hộp thoại không có nút "Xóa" hoặc "Xác nhận" — dừng, không bấm' +
          (run.lastNote ? " (" + run.lastNote + ")" : "")
      );
    }
    const toast = ui.notice();
    if (toast) {
      run.lastNote = toast.length > 300 ? toast.slice(0, 300) : toast;
      say("Thông báo: " + run.lastNote);
    }

    const refreshed = await waitRefreshed(deps, sigBefore, PUBLISH_UI.refreshTimeoutMs);
    if (halted()) return stopped();
    if (!refreshed) {
      say(
        "Chưa thấy danh sách làm mới sau " +
          PUBLISH_UI.refreshTimeoutMs / 1000 +
          " giây — tính là vòng không tiến triển nếu SP còn nguyên."
      );
    }
    return { end: null };
  };

  const runDeleteUi = async (deps, run) => {
    for (;;) {
      const r = await deleteUiStep(deps, run);
      if (r.end) return r.end;
    }
  };

  Object.defineProperty(globalThis, "__nstDraftUiPatch", {
    value: Object.freeze({
      readDraftTotal,
      makeDraftListUi,
      pickDeleteModalButton,
      deleteUiStep,
      runDeleteUi
    })
  });
})();`;

export async function ensureDraftUiPatchInjected(wc: WebContents): Promise<void> {
  const already = await wc.executeJavaScript('Boolean(globalThis.__nstDraftUiPatch)', true);
  if (!already) {
    await wc.executeJavaScript(DRAFT_UI_PATCH_SCRIPT, true);
  }
}

export function isDraftListUrl(url: string): boolean {
  try {
    const parsed = new URL(String(url));
    return (
      parsed.origin === DRAFT_LIST_ORIGIN &&
      parsed.pathname.replace(/\/+$/, '') === DRAFT_LIST_PATH
    );
  } catch {
    return false;
  }
}

export interface DraftRunEnd {
  ok: boolean;
  reason: string;
  stopped: boolean;
}

export interface DraftRunCounters {
  round: number;
  clicks: number;
  removed: number;
}

export type DraftPageSegmentResult =
  | { finished: true; lostRun: true }
  | {
      finished: true;
      lostRun?: false;
      end: DraftRunEnd;
      run: DraftRunCounters;
      summaryText: string;
    };

export interface DraftUiLoopIo {
  isDestroyed: () => boolean;
  getUrl: () => string;
  navigate: (url: string) => Promise<void>;
  waitForFinishLoad: (timeoutMs: number, signal?: AbortSignal) => Promise<void>;
  readPublishQuota: () => Promise<PublishQuotaDto>;
  hasPersistedRun: (action: ProductManDraftAction) => Promise<boolean>;
  runPageSegment: (params: {
    action: ProductManDraftAction;
    shopId: number | null;
    quota: PublishQuotaDto | null;
    resuming: boolean;
    signal?: AbortSignal;
  }) => Promise<DraftPageSegmentResult>;
  reloadAndCheckRemainingDrafts?: (
    signal?: AbortSignal
  ) => Promise<{ rows: number; total: number | null }>;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface RunDraftUiLoopOptions {
  action: ProductManDraftAction;
  shopId: number | null;
  io: DraftUiLoopIo;
  signal?: AbortSignal;
  onLog?: (level: LogLevel, source: string, message: string) => void;
  onProgress?: (text: string) => void;
  logPrefix?: string;
  maxReloadResumes?: number;
}

function defaultSleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isHumanAuthErrorMessage(errorText: string): boolean {
  const lower = errorText.toLowerCase();
  return (
    lower.includes('opaqueredirect') ||
    lower.includes('chuyển hướng') ||
    lower.includes('cần đăng nhập') ||
    lower.includes('xác minh') ||
    lower.includes('http 401') ||
    lower.includes('spc_cds') ||
    lower.includes('/verify') ||
    lower.includes('/login') ||
    lower.includes('/signin')
  );
}

function alertMessage(alert: 'verify' | 'login'): string {
  return alert === 'verify'
    ? 'Tab shop đang ở trang xác minh (/verify) — hãy hoàn tất trực tiếp rồi thử lại.'
    : 'Tab shop yêu cầu đăng nhập — hãy đăng nhập trực tiếp rồi thử lại.';
}

function actionLabel(action: ProductManDraftAction): string {
  return action === 'publish' ? 'hiển thị' : 'xoá';
}

export async function runDraftUiWithReloadLoop(
  opts: RunDraftUiLoopOptions
): Promise<DraftActionResultDto> {
  const {
    action,
    shopId,
    io,
    signal,
    onLog,
    onProgress,
    logPrefix = '',
    maxReloadResumes = MAX_RELOAD_RESUMES
  } = opts;
  const sleepFn = io.sleep ?? defaultSleepAbortable;
  let quota: PublishQuotaDto | null = null;

  const checkStopOrAlert = (): DraftActionResultDto | null => {
    if (io.isDestroyed() || signal?.aborted) {
      return {
        ok: false,
        action,
        quota,
        message: 'Đã dừng bởi người dùng'
      };
    }
    const alert = classifyShopeeTabAlert(io.getUrl());
    if (alert) {
      return {
        ok: false,
        action,
        quota,
        needsHuman: true,
        message: alertMessage(alert)
      };
    }
    return null;
  };

  const initialGuard = checkStopOrAlert();
  if (initialGuard) return initialGuard;

  if (action === 'publish') {
    quota = await io.readPublishQuota();
    onLog?.('info', 'product-man', `${logPrefix}${quota.text}`);
    if (quota.ok && typeof quota.left === 'number' && quota.left <= 0) {
      return {
        ok: true,
        action,
        rounds: 0,
        clicks: 0,
        removed: 0,
        quota,
        summaryText: quota.text,
        message: quota.text
      };
    }
  }

  if (!isDraftListUrl(io.getUrl())) {
    onProgress?.(`Đang mở trang Bản nháp...`);
    await io.navigate(DRAFT_LIST_URL);
    await io.waitForFinishLoad(25_000, signal);
    const afterNavGuard = checkStopOrAlert();
    if (afterNavGuard) return afterNavGuard;
  }

  const MAX_EMPTY_VERIFY_PASSES = 15;
  let accRounds = 0;
  let accClicks = 0;
  let accRemoved = 0;
  let emptyVerifyPasses = 0;
  let forceFreshRun = false;

  for (let reloadCount = 0; reloadCount <= maxReloadResumes; reloadCount++) {
    const guard = checkStopOrAlert();
    if (guard) return guard;

    if (!isDraftListUrl(io.getUrl())) {
      return {
        ok: false,
        action,
        quota,
        message: 'Tab đã rời trang Bản nháp — dừng an toàn.'
      };
    }

    try {
      const resuming = reloadCount > 0 && !forceFreshRun;
      forceFreshRun = false;
      const seg = await io.runPageSegment({
        action,
        shopId,
        quota,
        resuming,
        signal
      });
      if ('lostRun' in seg && seg.lostRun) {
        return {
          ok: false,
          action,
          quota,
          message: 'Mất trạng thái lượt chạy sau khi trang tải lại.'
        };
      }
      const totalRounds = accRounds + seg.run.round;
      const totalClicks = accClicks + seg.run.clicks;
      const totalRemoved = accRemoved + seg.run.removed;
      const shouldReloadVerify =
        action === 'delete' &&
        !seg.end.stopped &&
        Boolean(io.reloadAndCheckRemainingDrafts) &&
        emptyVerifyPasses < MAX_EMPTY_VERIFY_PASSES &&
        seg.run.clicks > 0 &&
        (seg.end.ok || /trang đang hiện trống nhưng còn/i.test(seg.end.reason));

      if (shouldReloadVerify) {
        emptyVerifyPasses++;
        onProgress?.('Đang tải lại trang Bản nháp để kiểm tra còn sót SP nháp không...');
        const check = await raceWithAbort(io.reloadAndCheckRemainingDrafts!(signal), signal);
        const afterCheckGuard = checkStopOrAlert();
        if (afterCheckGuard) return afterCheckGuard;
        if (check.rows > 0 || (typeof check.total === 'number' && check.total > 0)) {
          accRounds = totalRounds;
          accClicks = totalClicks;
          accRemoved = totalRemoved;
          forceFreshRun = true;
          onLog?.(
            'info',
            'product-man',
            `${logPrefix}Tải lại trang Bản nháp thấy vẫn còn ${check.total ?? check.rows} SP — tiếp tục xoá...`
          );
          reloadCount--;
          continue;
        }
      }

      const finalSummaryText =
        accClicks > 0
          ? seg.summaryText.replace(
              /^\d+ vòng, \d+ lần bấm (Xóa|Hiển thị), \d+ SP đã rời bản nháp/m,
              `${totalRounds} vòng, ${totalClicks} lần bấm $1, ${totalRemoved} SP đã rời bản nháp`
            )
          : seg.summaryText;
      return {
        ok: seg.end.ok && !seg.end.stopped,
        action,
        rounds: totalRounds,
        clicks: totalClicks,
        removed: totalRemoved,
        quota,
        summaryText: finalSummaryText,
        message: finalSummaryText
      };
    } catch (err) {
      if (signal?.aborted || io.isDestroyed()) {
        return {
          ok: false,
          action,
          quota,
          message: 'Đã dừng bởi người dùng'
        };
      }

      await io.waitForFinishLoad(25_000, signal).catch(() => undefined);
      await sleepFn(500, signal);

      const postErrGuard = checkStopOrAlert();
      if (postErrGuard) return postErrGuard;

      const canResume =
        isDraftListUrl(io.getUrl()) && (await io.hasPersistedRun(action).catch(() => false));
      if (canResume) {
        if (reloadCount < maxReloadResumes) {
          onLog?.('info', 'product-man', `${logPrefix}Trang Bản nháp đã tải lại — tiếp tục chạy lượt...`);
          continue;
        }
        break;
      }

      return {
        ok: false,
        action,
        quota,
        message: `Lỗi chạy ${actionLabel(action)} bản nháp: ${err instanceof Error ? err.message : String(err)}`
      };
    }
  }

  return {
    ok: false,
    action,
    quota,
    message: `Vượt giới hạn ${maxReloadResumes} lần tải lại trang — dừng an toàn.`
  };
}

function waitForWcFinishLoad(
  wc: WebContents,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<void> {
  return new Promise((resolve) => {
    if (wc.isDestroyed() || signal?.aborted || !wc.isLoading()) {
      resolve();
      return;
    }

    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wc.removeListener('did-finish-load', onDone);
      wc.removeListener('did-stop-loading', onDone);
      wc.removeListener('did-fail-load', onDone);
      wc.removeListener('destroyed', onDone);
      signal?.removeEventListener('abort', onDone);
      resolve();
    };
    const onDone = () => cleanup();
    const timer = setTimeout(cleanup, timeoutMs);

    wc.once('did-finish-load', onDone);
    wc.once('did-stop-loading', onDone);
    wc.once('did-fail-load', onDone);
    wc.once('destroyed', onDone);
    signal?.addEventListener('abort', onDone, { once: true });
  });
}

export function createWebContentsDraftIo(
  wc: WebContents,
  sessionManager: SessionManager,
  partitionKey: string,
  onLog?: (level: LogLevel, source: string, message: string) => void,
  onProgress?: (text: string) => void,
  logPrefix = ''
): DraftUiLoopIo {
  return {
    isDestroyed: () => wc.isDestroyed(),
    getUrl: () => (wc.isDestroyed() ? '' : wc.getURL()),
    navigate: async (url: string) => {
      if (wc.isDestroyed()) return;
      await wc.loadURL(url);
    },
    waitForFinishLoad: (timeoutMs: number, signal?: AbortSignal) =>
      waitForWcFinishLoad(wc, timeoutMs, signal),
    readPublishQuota: async (): Promise<PublishQuotaDto> => {
      if (wc.isDestroyed()) {
        return {
          ok: false,
          reason: 'Tab đã đóng',
          text: '(không đọc được giới hạn shop — tab đã đóng)'
        };
      }
      await ensureSyncCoreInjected(wc);
      const cds = await sessionManager.readShopeeCookie(partitionKey, 'SPC_CDS');
      const script = `(async () => {
        const core = globalThis.__shopeeSellerSyncCore;
        if (!core) return { ok: false, reason: "Chưa nạp được seller-sync-core.js", text: "(không đọc được giới hạn shop — chưa nạp được core)" };
        let cds = ${JSON.stringify(cds)};
        if (!cds) {
          const m = (document.cookie || "").match(/(?:^|;\\s*)SPC_CDS=([^;]*)/);
          if (m) { try { cds = decodeURIComponent(m[1]); } catch { cds = m[1]; } }
        }
        const fetchJson = async (targetUrl) => {
          if (!targetUrl.startsWith(core.ORIGIN + "/")) throw new Error("URL ngoài Seller Centre");
          const res = await fetch(targetUrl, {
            method: "GET",
            credentials: "include",
            redirect: "manual",
            headers: { accept: "application/json, text/plain, */*", "caller-source": "local_pc", locale: "vi" }
          });
          if (res.type === "opaqueredirect") throw new Error("Shopee chuyển hướng (cần đăng nhập/xác minh)");
          if (res.status === 401) throw core.tagApiPath(new Error("HTTP 401 (cần đăng nhập lại)"), targetUrl);
          if (res.status === 429) throw core.tagApiPath(new Error(core.RATE_LIMIT_MSG), targetUrl);
          if (res.status === 403) throw core.tagApiPath(new Error(core.FORBIDDEN_MSG), targetUrl);
          if (!res.ok) throw core.tagApiPath(new Error("HTTP " + res.status), targetUrl);
          return await res.json();
        };
        const q = await core.readPublishQuota(fetchJson, cds);
        return { ...q, text: core.publishQuotaText(q) };
      })()`;
      return (await wc.executeJavaScript(script, true)) as PublishQuotaDto;
    },
    hasPersistedRun: async (action: ProductManDraftAction): Promise<boolean> => {
      if (wc.isDestroyed()) return false;
      await ensureSyncCoreInjected(wc);
      const script = `(() => {
        const core = globalThis.__shopeeSellerSyncCore;
        if (!core) return false;
        const action = ${JSON.stringify(action)};
        const key = action === "publish" ? core.PUBLISH_RUN_KEY : core.DELETE_RUN_KEY;
        let raw = null;
        try { raw = globalThis.sessionStorage.getItem(key); } catch { raw = null; }
        if (!raw) return false;
        const parsed = action === "publish"
          ? core.parsePublishRun(raw, Date.now())
          : core.parseDeleteRun(raw, Date.now());
        return Boolean(parsed);
      })()`;
      return Boolean(await wc.executeJavaScript(script, true));
    },
    runPageSegment: async ({ action, shopId, quota, resuming, signal }) => {
      if (wc.isDestroyed()) {
        throw new Error('Tab đã đóng');
      }
      await ensureSyncCoreInjected(wc);
      await ensureDraftUiPatchInjected(wc);
      const runId = randomUUID();

      const drainLogs = async () => {
        if (wc.isDestroyed()) return;
        try {
          const drained = (await wc.executeJavaScript(
            `(() => {
              const st = globalThis.__nstDraftRuns?.[${JSON.stringify(runId)}];
              if (!st) return null;
              const logs = st.logs.splice(0, st.logs.length);
              const progress = st.progress;
              st.progress = null;
              return { logs, progress };
            })()`,
            true
          )) as { logs: string[]; progress: string | null } | null;
          if (!drained) return;
          for (const line of drained.logs) {
            onLog?.('info', 'product-man', `${logPrefix}${line}`);
          }
          if (drained.progress) {
            onProgress?.(drained.progress);
          }
        } catch {
          // Ignore transient errors while the page is reloading/navigating
        }
      };

      const drainTimer = setInterval(() => {
        void drainLogs();
      }, 1200);

      const triggerStop = () => {
        if (wc.isDestroyed()) return;
        void wc
          .executeJavaScript(
            `(() => {
              const st = globalThis.__nstDraftRuns?.[${JSON.stringify(runId)}];
              if (!st) return;
              st.stopping = true;
              const waiters = st.stopResolvers.splice(0, st.stopResolvers.length);
              for (const resolve of waiters) {
                try { resolve(); } catch {}
              }
            })()`,
            true
          )
          .catch(() => undefined);
      };

      const onAbort = () => triggerStop();
      if (signal) {
        if (signal.aborted) {
          triggerStop();
        } else {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      const script = `(async () => {
        const core = globalThis.__shopeeSellerSyncCore;
        if (!core) throw new Error("Chưa nạp được seller-sync-core.js");
        const runId = ${JSON.stringify(runId)};
        const action = ${JSON.stringify(action)};
        const shopId = ${JSON.stringify(shopId)};
        const quota = ${JSON.stringify(quota)};
        const resuming = ${JSON.stringify(resuming)};
        const runKey = action === "publish" ? core.PUBLISH_RUN_KEY : core.DELETE_RUN_KEY;

        globalThis.__nstDraftRuns = globalThis.__nstDraftRuns || {};
        const runState = {
          logs: [],
          progress: null,
          stopping: false,
          stopResolvers: []
        };
        globalThis.__nstDraftRuns[runId] = runState;

        const abortableSleep = (ms) => new Promise((resolve) => {
          if (runState.stopping || !(ms > 0)) {
            resolve();
            return;
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            const idx = runState.stopResolvers.indexOf(finish);
            if (idx >= 0) runState.stopResolvers.splice(idx, 1);
            resolve();
          };
          const timer = setTimeout(finish, ms);
          runState.stopResolvers.push(finish);
        });

        const saveRun = (r) => {
          try {
            globalThis.sessionStorage.setItem(runKey, JSON.stringify(r));
          } catch {}
        };

        try {
          let run = null;
          if (!resuming) {
            if (action === "publish") {
              run = core.newPublishRun(Date.now(), shopId);
              if (
                quota &&
                quota.ok &&
                typeof quota.limit === "number" &&
                typeof quota.used === "number" &&
                typeof quota.left === "number"
              ) {
                run.quota = { limit: quota.limit, used: quota.used, left: quota.left, at: Date.now() };
                run.quotaBase = 0;
              }
            } else {
              run = core.newDeleteRun(Date.now(), shopId);
            }
            saveRun(run);
          } else {
            let raw = null;
            try { raw = globalThis.sessionStorage.getItem(runKey); } catch { raw = null; }
            run = action === "publish"
              ? core.parsePublishRun(raw, Date.now())
              : core.parseDeleteRun(raw, Date.now());
            if (!run) {
              return { finished: true, lostRun: true };
            }
          }

          const patch = globalThis.__nstDraftUiPatch;
          const ui = patch
            ? patch.makeDraftListUi({ document: globalThis.document })
            : core.makeDraftListUi({ document: globalThis.document });
          const deps = {
            ui,
            sleep: abortableSleep,
            now: () => Date.now(),
            random: Math.random,
            aborted: () => runState.stopping,
            save: saveRun,
            log: (line) => { runState.logs.push(String(line)); },
            progress: (text) => { runState.progress = String(text); }
          };

          const end = action === "publish"
            ? await core.runPublishUi(deps, run)
            : patch
              ? await patch.runDeleteUi(deps, run)
              : await core.runDeleteUi(deps, run);

          try {
            globalThis.sessionStorage.removeItem(runKey);
          } catch {}

          const after = ui.draftCount();
          const summaryText = action === "publish"
            ? core.buildPublishUiSummary(run, end, after)
            : core.buildDeleteUiSummary(run, end, after);

          return {
            finished: true,
            end: { ok: Boolean(end.ok), reason: String(end.reason ?? ""), stopped: Boolean(end.stopped) },
            run: { round: Number(run.round ?? 0), clicks: Number(run.clicks ?? 0), removed: Number(run.removed ?? 0) },
            summaryText
          };
        } finally {
          if (globalThis.__nstDraftRuns) {
            delete globalThis.__nstDraftRuns[runId];
          }
        }
      })()`;

      try {
        return (await wc.executeJavaScript(script, true)) as DraftPageSegmentResult;
      } finally {
        clearInterval(drainTimer);
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
        await drainLogs();
      }
    },
    reloadAndCheckRemainingDrafts: async (signal?: AbortSignal) => {
      await defaultSleepAbortable(1500, signal);
      if (wc.isDestroyed() || signal?.aborted) {
        return { rows: 0, total: 0 };
      }
      await loadUrlSafe(wc, DRAFT_LIST_URL, { timeoutMs: 25_000, signal }).catch(() => undefined);
      await waitForWcFinishLoad(wc, 25_000, signal);
      if (wc.isDestroyed() || signal?.aborted || !isDraftListUrl(wc.getURL())) {
        return { rows: 0, total: null };
      }
      await ensureSyncCoreInjected(wc);
      await ensureDraftUiPatchInjected(wc);
      const script = `(async () => {
        const patch = globalThis.__nstDraftUiPatch;
        if (!patch) return { rows: 0, total: null };
        const ui = patch.makeDraftListUi({ document: globalThis.document });
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const deadline = Date.now() + 15000;
        let emptySince = null;
        while (Date.now() < deadline) {
          if (ui.loading()) {
            emptySince = null;
            await sleep(300);
            continue;
          }
          const rows = ui.rows().length;
          if (rows > 0) {
            const d = ui.draftCountDetailed();
            return { rows, total: d.source === "table-header" || d.source === "base" ? d.total : null };
          }
          if (ui.empty()) {
            if (emptySince === null) emptySince = Date.now();
            if (Date.now() - emptySince >= 2100) {
              const d = ui.draftCountDetailed();
              return { rows: 0, total: d.source === "table-header" || d.source === "base" ? d.total : null };
            }
          } else {
            emptySince = null;
          }
          await sleep(300);
        }
        const d = ui.draftCountDetailed();
        return {
          rows: ui.rows().length,
          total: d.source === "table-header" || d.source === "base" ? d.total : null
        };
      })()`;
      const res = (await wc.executeJavaScript(script, true)) as {
        rows?: number;
        total?: number | null;
      } | null;
      return {
        rows: typeof res?.rows === 'number' && Number.isFinite(res.rows) ? res.rows : 0,
        total: typeof res?.total === 'number' && Number.isFinite(res.total) ? res.total : null
      };
    }
  };
}

export interface RunProductManDraftActionForShopOptions {
  action: ProductManDraftAction;
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  shopTabId: string;
  rowKey?: string;
  pushToHub?: boolean;
  syncAfter?: boolean;
  onLog: (level: LogLevel, source: string, message: string) => void;
  onProgress?: (text: string) => void;
  signal?: AbortSignal;
  runUiLoopImpl?: typeof runDraftUiWithReloadLoop;
  syncShopImpl?: typeof syncShopProductsReadOnly;
}

export async function runProductManDraftActionForShop(
  opts: RunProductManDraftActionForShopOptions
): Promise<DraftActionResultDto> {
  const {
    action,
    sidecar,
    sessionManager,
    tabManager,
    profile,
    shopTabId,
    rowKey,
    pushToHub = false,
    syncAfter = true,
    onLog,
    onProgress,
    signal
  } = opts;

  if (signal?.aborted) {
    return { ok: false, action, message: 'Đã dừng bởi người dùng' };
  }

  const wc = tabManager.getWebContents(shopTabId);
  if (!wc) {
    return { ok: false, action, message: 'Tab shop không tồn tại hoặc đã đóng' };
  }

  const url = wc.getURL();
  const alert = classifyShopeeTabAlert(url);
  if (alert) {
    tabManager.activateTab(shopTabId);
    return {
      ok: false,
      action,
      needsHuman: true,
      tabId: shopTabId,
      message: alertMessage(alert)
    };
  }

  if (!isBanhangUrl(url)) {
    return {
      ok: false,
      action,
      tabId: shopTabId,
      message: `Tab hiện không ở banhang.shopee.vn: ${url}`
    };
  }

  const logPrefix = `[${profile.name}${rowKey ? ` · ${rowKey}` : ''}] `;
  const expectedShopId = parseExpectedShopId(rowKey);
  const info = await readShopInfoOnly(wc, sessionManager, profile.partitionKey, {
    expectedShopId,
    signal,
    onLog,
    logPrefix
  });
  if (!info.ok || !info.shopId) {
    const errText = info.error || 'Không đọc được thông tin shop trước khi thao tác bản nháp.';
    const needsHuman = isHumanAuthErrorMessage(errText);
    if (needsHuman) {
      tabManager.activateTab(shopTabId);
    }
    onLog(needsHuman ? 'warn' : 'error', 'product-man', `${logPrefix}${errText}`);
    return {
      ok: false,
      action,
      needsHuman: needsHuman || undefined,
      tabId: shopTabId,
      message: errText
    };
  }

  const shopLabel = info.shopName ? `${info.shopName} (#${info.shopId})` : `#${info.shopId}`;
  onLog(
    'info',
    'product-man',
    `${logPrefix}Bắt đầu ${actionLabel(action)} bản nháp cho ${shopLabel}...`
  );

  const io = createWebContentsDraftIo(
    wc,
    sessionManager,
    profile.partitionKey,
    onLog,
    onProgress,
    logPrefix
  );

  const runUiLoopFn = opts.runUiLoopImpl ?? runDraftUiWithReloadLoop;
  const syncShopFn = opts.syncShopImpl ?? syncShopProductsReadOnly;
  const MAX_SYNC_VERIFY_RETRIES = 2;

  let lastUiRes = await runUiLoopFn({
    action,
    shopId: info.shopId,
    io,
    signal,
    onLog,
    onProgress,
    logPrefix
  });

  let aggRounds = lastUiRes.rounds ?? 0;
  let aggClicks = lastUiRes.clicks ?? 0;
  let aggRemoved = lastUiRes.removed ?? 0;
  let finalSummary = lastUiRes.summaryText ?? lastUiRes.message;
  let finalOk = lastUiRes.ok;
  let needsHuman = lastUiRes.needsHuman;
  let synced: SyncShopReadOnlyResult | null = null;

  if (
    syncAfter &&
    (aggClicks > 0 || (action === 'delete' && lastUiRes.ok)) &&
    !lastUiRes.needsHuman &&
    !signal?.aborted
  ) {
    for (let retryIdx = 0; retryIdx <= MAX_SYNC_VERIFY_RETRIES; retryIdx++) {
      onLog(
        'info',
        'product-man',
        `${logPrefix}Đang đồng bộ lại SP sau khi ${actionLabel(action)} bản nháp...`
      );
      synced = await syncShopFn({
        sidecar,
        sessionManager,
        tabManager,
        profile,
        shopTabId,
        rowKey,
        pushToHub,
        includeExtraLists: true,
        onLog,
        signal
      });
      if (synced.needsHuman || !synced.ok || signal?.aborted) {
        break;
      }
      if (
        action === 'delete' &&
        lastUiRes.ok &&
        typeof synced.draftCount === 'number' &&
        synced.draftCount > 0 &&
        retryIdx < MAX_SYNC_VERIFY_RETRIES &&
        (retryIdx === 0 ? aggRemoved > 0 || aggClicks === 0 : (lastUiRes.removed ?? 0) > 0)
      ) {
        onLog(
          'info',
          'product-man',
          `${logPrefix}Đồng bộ kiểm tra thấy vẫn còn ${synced.draftCount} bản nháp trên Shopee — quay lại trang Bản nháp xoá tiếp (lần ${retryIdx + 1}/${MAX_SYNC_VERIFY_RETRIES})...`
        );
        lastUiRes = await runUiLoopFn({
          action,
          shopId: info.shopId,
          io,
          signal,
          onLog,
          onProgress,
          logPrefix
        });
        aggRounds += lastUiRes.rounds ?? 0;
        aggClicks += lastUiRes.clicks ?? 0;
        aggRemoved += lastUiRes.removed ?? 0;
        finalSummary = lastUiRes.summaryText ?? lastUiRes.message;
        finalOk = lastUiRes.ok;
        if (lastUiRes.needsHuman) {
          needsHuman = true;
          finalOk = false;
          break;
        }
        if (signal?.aborted) {
          finalOk = false;
          break;
        }
        continue;
      }
      break;
    }

    if (synced) {
      if (synced.needsHuman) {
        needsHuman = true;
        finalOk = false;
      }
      if (
        action === 'delete' &&
        !needsHuman &&
        synced.ok &&
        typeof synced.draftCount === 'number' &&
        synced.draftCount > 0
      ) {
        finalOk = false;
        finalSummary = `✗ Chưa xoá hết: trên Shopee vẫn còn ${synced.draftCount} bản nháp (đã bấm Xóa ${aggClicks} lần, ${aggRemoved} SP rời bản nháp).\nĐồng bộ lại: ${synced.message}`;
      } else {
        finalSummary = `${finalSummary}\nĐồng bộ lại: ${synced.message}`;
      }
    }
  }

  if (needsHuman) {
    tabManager.activateTab(shopTabId);
  }

  return {
    ...lastUiRes,
    ok: finalOk,
    rounds: aggRounds,
    clicks: aggClicks,
    removed: aggRemoved,
    needsHuman,
    tabId: shopTabId,
    shopId: info.shopId,
    shopName: info.shopName ?? null,
    summaryText: finalSummary,
    message: finalSummary
  };
}

export interface RunProductManDraftActionBatchOptions {
  action: ProductManDraftAction;
  sidecar: SidecarClient;
  sessionManager: SessionManager;
  tabManager: TabManager;
  profile: BrowserProfileDto;
  rowKeys: string[];
  pushToHub?: boolean;
  syncAfter?: boolean;
  delayMs?: number;
  openShopFn: (rowKey: string) => Promise<FlowActionResult>;
  onProgress: (state: FlowProgressState) => void;
  onLog: (level: LogLevel, source: string, message: string) => void;
  onShopsChanged: (profileId: number) => void;
  signal: AbortSignal;
}

export async function runProductManDraftActionBatch(
  opts: RunProductManDraftActionBatchOptions
): Promise<DraftActionResultDto> {
  const {
    action,
    rowKeys,
    pushToHub = false,
    syncAfter = true,
    delayMs = 3000,
    openShopFn,
    onProgress,
    onLog,
    onShopsChanged,
    signal
  } = opts;
  const flowName = action === 'publish' ? 'productMan:publishDrafts' : 'productMan:deleteDrafts';
  const verbCap = action === 'publish' ? 'Hiển thị' : 'Xoá';

  const uniqueKeys = [...new Set(rowKeys.map((k) => k.trim()).filter(Boolean))];
  if (uniqueKeys.length === 0) {
    return {
      ok: false,
      action,
      completedShops: 0,
      failedShops: 0,
      perShopSummaries: [],
      message: `Chưa chọn shop nào để ${actionLabel(action)} bản nháp.`
    };
  }

  const perShopSummaries: PerShopDraftSummaryDto[] = [];
  let totalRounds = 0;
  let totalClicks = 0;
  let totalRemoved = 0;
  let completedShops = 0;
  let failedShops = 0;

  const buildCombinedSummary = (headline: string): string => {
    const lines = [headline];
    for (const s of perShopSummaries) {
      const label = s.shopName ? `${s.shopName}${s.shopId ? ` (#${s.shopId})` : ''}` : s.rowKey;
      const detailLines = s.summaryText
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean);
      const firstLine = detailLines[0] || s.summaryText;
      lines.push(`${s.ok ? '✓' : '✗'} ${label}: ${firstLine}`);
      const syncLine = detailLines.find((l) => l.startsWith('Đồng bộ lại:'));
      if (syncLine) {
        lines.push(`  ${syncLine}`);
      }
    }
    return lines.join('\n');
  };

  for (let i = 0; i < uniqueKeys.length; i++) {
    if (signal.aborted) {
      const summaryText = buildCombinedSummary(
        `Đã dừng ${actionLabel(action)} bản nháp sau ${completedShops}/${uniqueKeys.length} shop.`
      );
      return {
        ok: false,
        action,
        rounds: totalRounds,
        clicks: totalClicks,
        removed: totalRemoved,
        completedShops,
        failedShops,
        perShopSummaries,
        summaryText,
        message: summaryText
      };
    }

    const rowKey = uniqueKeys[i];
    onProgress({
      running: true,
      action: flowName,
      message: `Đang mở shop ${i + 1}/${uniqueKeys.length} (${rowKey})...`,
      currentShop: rowKey,
      currentIndex: i + 1,
      total: uniqueKeys.length
    });

    const opened = await openShopFn(rowKey);
    if (!opened.ok || !opened.tabId) {
      if (opened.needsHuman) {
        onProgress({
          running: false,
          action: flowName,
          needsHuman: true,
          message: opened.message,
          currentShop: rowKey,
          currentIndex: i + 1,
          total: uniqueKeys.length
        });
        perShopSummaries.push({
          rowKey,
          shopId: opened.shopId ?? null,
          shopName: opened.shopName ?? null,
          ok: false,
          summaryText: opened.message
        });
        const summaryText = buildCombinedSummary(opened.message);
        return {
          ok: false,
          action,
          needsHuman: true,
          tabId: opened.tabId,
          rounds: totalRounds,
          clicks: totalClicks,
          removed: totalRemoved,
          completedShops,
          failedShops,
          perShopSummaries,
          summaryText,
          message: summaryText
        };
      }

      failedShops++;
      perShopSummaries.push({
        rowKey,
        shopId: opened.shopId ?? null,
        shopName: opened.shopName ?? null,
        ok: false,
        summaryText: `Không mở được shop: ${opened.message}`
      });
      onLog('error', 'product-man', `Không mở được shop ${rowKey}: ${opened.message}`);
      continue;
    }

    const openedTabId = opened.tabId;
    const isSameTab = opened.sameTab === true;
    const shopLabel = opened.shopName ?? rowKey;

    onProgress({
      running: true,
      action: flowName,
      message: `${verbCap} bản nháp shop ${shopLabel} (${i + 1}/${uniqueKeys.length})...`,
      currentShop: shopLabel,
      currentIndex: i + 1,
      total: uniqueKeys.length
    });

    let keepTabForHuman = false;
    try {
      const shopRes = await runProductManDraftActionForShop({
        action,
        sidecar: opts.sidecar,
        sessionManager: opts.sessionManager,
        tabManager: opts.tabManager,
        profile: opts.profile,
        shopTabId: openedTabId,
        rowKey,
        pushToHub,
        syncAfter,
        onLog,
        onProgress: (text) =>
          onProgress({
            running: true,
            action: flowName,
            message: `[${shopLabel}] ${text}`,
            currentShop: shopLabel,
            currentIndex: i + 1,
            total: uniqueKeys.length
          }),
        signal
      });

      totalRounds += shopRes.rounds ?? 0;
      totalClicks += shopRes.clicks ?? 0;
      totalRemoved += shopRes.removed ?? 0;
      perShopSummaries.push({
        rowKey,
        shopId: shopRes.shopId ?? opened.shopId ?? null,
        shopName: shopRes.shopName ?? opened.shopName ?? null,
        ok: shopRes.ok,
        clicks: shopRes.clicks,
        removed: shopRes.removed,
        summaryText: shopRes.summaryText ?? shopRes.message
      });

      if (shopRes.needsHuman) {
        keepTabForHuman = true;
        failedShops++;
        const summaryText = buildCombinedSummary(shopRes.message);
        return {
          ok: false,
          action,
          needsHuman: true,
          tabId: openedTabId,
          rounds: totalRounds,
          clicks: totalClicks,
          removed: totalRemoved,
          completedShops,
          failedShops,
          perShopSummaries,
          summaryText,
          message: summaryText
        };
      }

      if (shopRes.ok) {
        completedShops++;
      } else {
        failedShops++;
      }

      if (signal.aborted) {
        const summaryText = buildCombinedSummary(
          `Đã dừng ${actionLabel(action)} bản nháp sau ${completedShops}/${uniqueKeys.length} shop.`
        );
        return {
          ok: false,
          action,
          rounds: totalRounds,
          clicks: totalClicks,
          removed: totalRemoved,
          completedShops,
          failedShops,
          perShopSummaries,
          summaryText,
          message: summaryText
        };
      }
    } finally {
      const tab = opts.tabManager.getTab(openedTabId);
      if (tab && !keepTabForHuman && !tab.state.attentionRequired) {
        if (isSameTab) {
          const wc = opts.tabManager.getWebContents(openedTabId);
          if (wc && !wc.isDestroyed() && !signal.aborted) {
            await wc.loadURL(getSellerReturnUrl(opts.profile.loginType)).catch(() => undefined);
            await opts.tabManager.waitForTabFinishLoad(openedTabId, 20_000, signal).catch(() => undefined);
          }
        } else if (tab.state.role !== 'picker') {
          opts.tabManager.closeTab(openedTabId);
        }
      }
      onShopsChanged(opts.profile.id);
    }

    if (i < uniqueKeys.length - 1 && delayMs > 0) {
      onProgress({
        running: true,
        action: flowName,
        message: `Nghỉ ${(delayMs / 1000).toFixed(1)}s trước khi sang shop tiếp theo...`,
        currentIndex: i + 1,
        total: uniqueKeys.length
      });
      await defaultSleepAbortable(delayMs, signal);
    }
  }

  let headline: string;
  if (failedShops === 0) {
    headline = `Hoàn tất ${actionLabel(action)} bản nháp: ${completedShops}/${uniqueKeys.length} shop xong · ${totalClicks} lần bấm · ${totalRemoved} SP rời bản nháp.`;
  } else {
    const firstFailed = perShopSummaries.find((s) => !s.ok);
    const rawFirstFailLine = firstFailed
      ? (firstFailed.summaryText.split('\n')[0] || firstFailed.summaryText).trim()
      : '';
    const firstFailLine = rawFirstFailLine.replace(/^✗\s*/, '').trim();
    headline = `${verbCap} bản nháp chưa hoàn tất: ${completedShops}/${uniqueKeys.length} shop xong (${failedShops} lỗi) · ${totalClicks} lần bấm · ${totalRemoved} SP rời bản nháp${
      firstFailLine ? ` — ${firstFailLine}` : ''
    }`;
  }
  const summaryText = buildCombinedSummary(headline);
  return {
    ok: failedShops === 0,
    action,
    rounds: totalRounds,
    clicks: totalClicks,
    removed: totalRemoved,
    completedShops,
    failedShops,
    perShopSummaries,
    summaryText,
    message: summaryText
  };
}
