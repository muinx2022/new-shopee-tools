// Node ESM adapter for execInTab — delegates to hooks.execInWebContents.

import { getMarketingAdapterHooks } from "./core.js";

export function pageInstallHelpers() {
  window._na = function (s) {
    const nf = (s || "").replace(/\s+/g, " ").trim().toLowerCase().normalize("NFD");
    let out = "";
    for (const ch of nf) {
      const c = ch.charCodeAt(0);
      if (c >= 0x300 && c <= 0x36f) continue;
      out += ch === "đ" ? "d" : ch;
    }
    return out;
  };
  window._provCore = function (p) {
    let s = window._na(p);
    const prefixes = ["thanh pho ", "tinh ", "tp.", "tp "];
    for (const pre of prefixes) {
      if (s.indexOf(pre) === 0) { s = s.substring(pre.length).trim(); break; }
    }
    return s;
  };
}

export async function execInTab(tabId, func, args) {
  const hooks = getMarketingAdapterHooks();
  if (!hooks || typeof hooks.execInWebContents !== "function") {
    throw new Error("Marketing adapter execInWebContents is not configured");
  }
  return hooks.execInWebContents(tabId, func, args || []);
}
