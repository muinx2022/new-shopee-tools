// Node ESM adapter for shared/util.js — supports hooks.sleepOverride in tests.

import { getMarketingAdapterHooks } from "../core.js";

export const sleep = (ms) => {
  const hooks = getMarketingAdapterHooks();
  if (hooks && typeof hooks.sleepOverride === "function") {
    return Promise.resolve(hooks.sleepOverride(ms));
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
};

export const rand = (min, max) => min + Math.random() * (max - min);

export const randInt = (min, max) => Math.floor(min + Math.random() * (max - min + 1));

export const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const pacedSleep = (paceGetter) => (ms) =>
  sleep(Math.round(ms * (paceGetter() || 1)));
