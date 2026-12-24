// Node ESM adapter for shared/dbg-input.js — delegates to Electron trusted-input hooks.

import { getMarketingAdapterHooks } from "../core.js";
import { sleep } from "./util.js";

export function dbgSend(target, method, params) {
  const hooks = getMarketingAdapterHooks();
  if (!hooks || typeof hooks.dbgSend !== "function") {
    return Promise.reject(new Error("Marketing adapter dbgSend is not configured"));
  }
  return Promise.resolve(hooks.dbgSend(target, method, params || {}));
}

export function dbgAttach(target) {
  const hooks = getMarketingAdapterHooks();
  if (!hooks || typeof hooks.ensureDbg !== "function") {
    return Promise.reject(new Error("Marketing adapter ensureDbg is not configured"));
  }
  return Promise.resolve(hooks.ensureDbg(target && target.tabId));
}

export function dbgDetach(target) {
  const hooks = getMarketingAdapterHooks();
  if (hooks && typeof hooks.dbgDetach === "function") {
    return Promise.resolve(hooks.dbgDetach(target)).catch(() => undefined);
  }
  return Promise.resolve();
}

export async function dbgClick(target, x, y, opts = {}) {
  const { moveDelayMs = 70, pressDelayMs = 50 } = opts;
  await dbgSend(target, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y, buttons: 0 });
  await sleep(moveDelayMs);
  await dbgSend(target, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await sleep(pressDelayMs);
  await dbgSend(target, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
}

export async function ensureDbg(tabId) {
  const hooks = getMarketingAdapterHooks();
  if (!hooks || typeof hooks.ensureDbg !== "function") {
    throw new Error("Marketing adapter ensureDbg is not configured");
  }
  await hooks.ensureDbg(tabId);
}

export async function trustedClick(tabId, x, y) {
  const hooks = getMarketingAdapterHooks();
  if (hooks && typeof hooks.trustedClick === "function") {
    await hooks.trustedClick(tabId, x, y);
    return;
  }
  await ensureDbg(tabId);
  await dbgClick({ tabId }, x, y);
}
