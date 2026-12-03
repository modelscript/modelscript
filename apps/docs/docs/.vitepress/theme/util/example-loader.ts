// SPDX-License-Identifier: AGPL-3.0-or-later

import { withBase } from "vitepress";

export interface LanguageExampleCompanionFile {
  filename: string;
  langSlug: string;
  code: string;
}

export interface LanguageExampleItem {
  slug: string;
  name: string;
  ext: string;
  filename: string;
  title: string;
  description: string;
  viewLabel: string;
  code: string;
  lineCount: number;
  highlightedLines?: string[];
  permalinkToken: string;
  svgDark: string;
  svgLight: string;
  companionFiles?: LanguageExampleCompanionFile[];
}

const exampleCache = new Map<string, Promise<LanguageExampleItem | undefined>>();

export function loadLanguageExample(slug: string): Promise<LanguageExampleItem | undefined> {
  if (!slug || typeof window === "undefined") {
    return Promise.resolve(undefined);
  }
  const existing = exampleCache.get(slug);
  if (existing) return existing;

  const url = withBase(`/data/examples/${encodeURIComponent(slug)}.json`);
  const fetchInit =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? { signal: AbortSignal.timeout(15000) }
      : undefined;
  const promise = fetch(url, fetchInit)
    .then(async (res) => {
      if (!res.ok) {
        exampleCache.delete(slug);
        return undefined;
      }
      return (await res.json()) as LanguageExampleItem;
    })
    .catch(() => {
      exampleCache.delete(slug);
      return undefined;
    });

  exampleCache.set(slug, promise);
  return promise;
}
