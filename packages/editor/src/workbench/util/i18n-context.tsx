// SPDX-License-Identifier: AGPL-3.0-or-later

import React, { createContext, useContext, useMemo } from "react";
import { getTranslations, type Translations } from "./i18n";

export interface EditorI18nContextValue {
  locale: string;
  isRtl: boolean;
  t: Translations;
}

const defaultLocale = typeof document !== "undefined" && document.documentElement.lang === "ar" ? "ar" : "en";

const EditorI18nContext = createContext<EditorI18nContextValue>({
  locale: defaultLocale,
  isRtl: defaultLocale === "ar",
  t: getTranslations(defaultLocale),
});

export interface EditorI18nProviderProps {
  language: string | null;
  children: React.ReactNode;
}

export const EditorI18nProvider: React.FC<EditorI18nProviderProps> = ({ language, children }) => {
  const value = useMemo<EditorI18nContextValue>(() => {
    const locale = language || "en";
    return {
      locale,
      isRtl: locale === "ar",
      t: getTranslations(locale),
    };
  }, [language]);

  return <EditorI18nContext.Provider value={value}>{children}</EditorI18nContext.Provider>;
};

export function useEditorI18n(): EditorI18nContextValue {
  return useContext(EditorI18nContext);
}
