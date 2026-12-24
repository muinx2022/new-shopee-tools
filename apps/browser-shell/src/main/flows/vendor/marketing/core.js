// Node ESM adapter for vendored marketing flows (Electron Main process only).
// Installs a minimal globalThis.chrome shim in Node.js — NEVER inside any browser WebContents.

import { AsyncLocalStorage } from "node:async_hooks";

export function createDefaultMarketingCtx() {
  return {
    listTabId: null,
    shopTabId: null,
    lastTabUrls: [],
    theHeTabShop: 0,
    shopPageMap: {},
    workerShopTabs: {},
    theHeWorkerTabs: 0,
  };
}

const defaultCtx = createDefaultMarketingCtx();
const als = new AsyncLocalStorage();

function currentCtx() {
  const store = als.getStore();
  return store && store.ctx ? store.ctx : defaultCtx;
}

export const ctx = new Proxy(defaultCtx, {
  get(_target, prop) {
    const c = currentCtx();
    const val = Reflect.get(c, prop, c);
    return typeof val === "function" ? val.bind(c) : val;
  },
  set(_target, prop, value) {
    return Reflect.set(currentCtx(), prop, value);
  },
  has(_target, prop) {
    return Reflect.has(currentCtx(), prop);
  },
  ownKeys() {
    return Reflect.ownKeys(currentCtx());
  },
  getOwnPropertyDescriptor(_target, prop) {
    return Reflect.getOwnPropertyDescriptor(currentCtx(), prop);
  },
  deleteProperty(_target, prop) {
    return Reflect.deleteProperty(currentCtx(), prop);
  },
});

let adapterHooks = null;
let installedChromeShim = false;
let hadPrevChrome = false;
let prevChrome = undefined;
const detachListeners = new Set();

function installChromeShim() {
  if (installedChromeShim) return;
  hadPrevChrome = Object.prototype.hasOwnProperty.call(globalThis, "chrome");
  prevChrome = globalThis.chrome;
  installedChromeShim = true;

  globalThis.chrome = {
    runtime: {
      lastError: null,
    },
    tabs: {
      get: async (tabId) => {
        const hooks = getMarketingAdapterHooks();
        if (!hooks || typeof hooks.getTabInfo !== "function") {
          throw new Error("Marketing adapter getTabInfo is not configured");
        }
        const info = await hooks.getTabInfo(tabId);
        if (!info) {
          throw new Error("Tab not found: " + String(tabId));
        }
        return {
          id: info.id ?? tabId,
          url: info.url || "",
          status: info.status || "complete",
          discarded: info.discarded === true,
        };
      },
    },
    cookies: {
      get: async (details) => {
        const hooks = getMarketingAdapterHooks();
        if (!hooks || typeof hooks.getCookie !== "function") {
          return null;
        }
        const name = details && details.name ? String(details.name) : "";
        if (!name) return null;
        const val = await hooks.getCookie(ctx.shopTabId, name);
        if (!val) return null;
        if (typeof val === "object" && "value" in val) {
          return val;
        }
        return { name, value: String(val) };
      },
    },
    debugger: {
      attach: (target, _version, cb) => {
        Promise.resolve()
          .then(() => getMarketingAdapterHooks()?.ensureDbg?.(target?.tabId))
          .then(() => cb && cb())
          .catch(() => cb && cb());
      },
      detach: (target, cb) => {
        Promise.resolve()
          .then(() => getMarketingAdapterHooks()?.dbgDetach?.(target))
          .then(() => cb && cb())
          .catch(() => cb && cb());
      },
      sendCommand: (target, method, params, cb) => {
        Promise.resolve()
          .then(() => {
            const hooks = getMarketingAdapterHooks();
            if (!hooks || typeof hooks.dbgSend !== "function") {
              throw new Error("Marketing adapter dbgSend is not configured");
            }
            return hooks.dbgSend(target, method, params || {});
          })
          .then((result) => cb && cb(result))
          .catch(() => cb && cb(undefined));
      },
      onDetach: {
        addListener: (fn) => {
          if (typeof fn === "function") detachListeners.add(fn);
        },
        removeListener: (fn) => {
          detachListeners.delete(fn);
        },
      },
    },
  };
}

function restoreChromeShim() {
  if (!installedChromeShim) return;
  if (hadPrevChrome) {
    globalThis.chrome = prevChrome;
  } else {
    delete globalThis.chrome;
  }
  installedChromeShim = false;
  hadPrevChrome = false;
  prevChrome = undefined;
  detachListeners.clear();
}

export function configureMarketingAdapter(hooks) {
  adapterHooks = hooks || null;
  installChromeShim();
}

export function getMarketingAdapterHooks() {
  const store = als.getStore();
  return store && "hooks" in store ? store.hooks : adapterHooks;
}

export function runWithMarketingContext(store, fn) {
  installChromeShim();
  const normalized = {
    ctx: store && store.ctx ? store.ctx : createDefaultMarketingCtx(),
    hooks: store && "hooks" in store ? store.hooks : null,
  };
  return als.run(normalized, fn);
}

export function resetMarketingAdapter() {
  adapterHooks = null;
  defaultCtx.listTabId = null;
  defaultCtx.shopTabId = null;
  defaultCtx.lastTabUrls = [];
  defaultCtx.theHeTabShop = 0;
  defaultCtx.shopPageMap = {};
  defaultCtx.workerShopTabs = {};
  defaultCtx.theHeWorkerTabs = 0;
  restoreChromeShim();
}

export function send(obj) {
  const hooks = getMarketingAdapterHooks();
  if (hooks && typeof hooks.onMessage === "function") {
    hooks.onMessage(obj);
  }
}
