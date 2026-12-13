// SPDX-License-Identifier: AGPL-3.0-or-later

import { inBrowser } from "vitepress";
import { computed, ref } from "vue";
import { arMessages } from "./ar.js";
import { enMessages, type I18nKey } from "./en.js";
import { isArabicRoutePath } from "./route-locale.js";

export { isArabicRoutePath };

export type SupportedLocale = "en" | "ar";

export interface LocaleMeta {
  code: SupportedLocale;
  label: string;
  short: string;
  dir: "ltr" | "rtl";
  dateLocale: string;
}

export const SUPPORTED_LOCALES: Record<SupportedLocale, LocaleMeta> = {
  en: { code: "en", label: "English", short: "EN", dir: "ltr", dateLocale: "en-US" },
  ar: { code: "ar", label: "العربية", short: "عربي", dir: "rtl", dateLocale: "ar-EG" },
};

const DICTIONARIES: Record<SupportedLocale, Partial<Record<I18nKey, string>>> = {
  en: enMessages,
  ar: arMessages,
};

const STORAGE_KEY = "ms-locale";
const currentLocale = ref<SupportedLocale>("en");
let initialized = false;

export function detectBrowserLocale(): SupportedLocale {
  if (!inBrowser || typeof navigator === "undefined") return "en";
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === "en" || saved === "ar") return saved;
  } catch {
    // ignore storage errors
  }
  const langs =
    Array.isArray(navigator.languages) && navigator.languages.length > 0 ? navigator.languages : [navigator.language];
  for (const l of langs) {
    if (typeof l === "string" && l.toLowerCase().startsWith("ar")) {
      return "ar";
    }
  }
  return "en";
}

export function resolveLocaleForPath(routePath?: string): SupportedLocale {
  if (isArabicRoutePath(routePath)) return "ar";
  return detectBrowserLocale();
}

export function applyDocumentDirection(loc: SupportedLocale): void {
  if (!inBrowser || typeof document === "undefined") return;
  const meta = SUPPORTED_LOCALES[loc];
  document.documentElement.lang = meta.code;
  document.documentElement.dir = meta.dir;
  document.documentElement.classList.toggle("ms-rtl", meta.dir === "rtl");
}

export function syncLocaleWithRoute(routePath?: string): SupportedLocale {
  const next = resolveLocaleForPath(routePath);
  if (currentLocale.value !== next) {
    currentLocale.value = next;
  }
  applyDocumentDirection(next);
  return next;
}

export function initI18n(routePath?: string): void {
  if (initialized) {
    if (routePath !== undefined) {
      syncLocaleWithRoute(routePath);
    }
    return;
  }
  initialized = true;
  const detected = resolveLocaleForPath(routePath);
  currentLocale.value = detected;
  applyDocumentDirection(detected);
}

export function setLocale(next: SupportedLocale): void {
  currentLocale.value = next;
  if (inBrowser) {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore
    }
    applyDocumentDirection(next);
    window.dispatchEvent(new CustomEvent("ms-locale-change", { detail: next }));
  }
}

export function useI18n() {
  if (inBrowser && !initialized) {
    initI18n();
  }
  const locale = computed(() => currentLocale.value);
  const meta = computed(() => SUPPORTED_LOCALES[currentLocale.value]);
  const isRtl = computed(() => meta.value.dir === "rtl");

  function t(key: I18nKey, params?: Record<string, string | number>): string {
    let text = DICTIONARIES[currentLocale.value]?.[key] ?? enMessages[key] ?? key;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replaceAll(`{{${k}}}`, String(v));
      }
    }
    return text;
  }

  return {
    locale,
    meta,
    isRtl,
    locales: SUPPORTED_LOCALES,
    setLocale,
    t,
  };
}
