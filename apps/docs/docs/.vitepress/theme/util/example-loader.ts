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
const liveExampleCache = new Map<string, Promise<LanguageExampleItem | undefined>>();

export function hasCachedLanguageExample(slug: string): boolean {
  return Boolean(slug && (exampleCache.has(slug) || liveExampleCache.has(slug)));
}

async function fetchExampleJson(url: string): Promise<LanguageExampleItem | undefined> {
  const fetchInit =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? { signal: AbortSignal.timeout(15000) }
      : undefined;
  const res = await fetch(url, fetchInit);
  if (!res.ok) return undefined;
  return (await res.json()) as LanguageExampleItem;
}

export function loadLanguageExample(slug: string): Promise<LanguageExampleItem | undefined> {
  if (!slug || typeof window === "undefined") {
    return Promise.resolve(undefined);
  }
  const existing = exampleCache.get(slug);
  if (existing) return existing;

  const url = withBase(`/data/examples/${encodeURIComponent(slug)}.json`);
  const promise = fetchExampleJson(url)
    .then((item) => {
      if (!item) exampleCache.delete(slug);
      return item;
    })
    .catch(() => {
      exampleCache.delete(slug);
      return undefined;
    });

  exampleCache.set(slug, promise);
  return promise;
}

/**
 * Fetches the slim `.live.json` example payload (omitting pre-rendered SVG posters
 * and highlighted HTML lines) for fast live workbench switching, falling back to
 * the full `.json` payload if the `.live.json` artifact is unavailable.
 */
export function loadLiveLanguageExample(slug: string): Promise<LanguageExampleItem | undefined> {
  if (!slug || typeof window === "undefined") {
    return Promise.resolve(undefined);
  }
  const cachedFull = exampleCache.get(slug);
  if (cachedFull) return cachedFull;
  const existing = liveExampleCache.get(slug);
  if (existing) return existing;

  const liveUrl = withBase(`/data/examples/${encodeURIComponent(slug)}.live.json`);
  const promise = fetchExampleJson(liveUrl)
    .then((item) => {
      if (item) return item;
      return loadLanguageExample(slug);
    })
    .catch(() => loadLanguageExample(slug))
    .then((item) => {
      if (!item) liveExampleCache.delete(slug);
      return item;
    });

  liveExampleCache.set(slug, promise);
  return promise;
}
