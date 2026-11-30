// SPDX-License-Identifier: AGPL-3.0-or-later

import { withBase } from "vitepress";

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
}

const exampleCache = new Map<string, Promise<LanguageExampleItem | undefined>>();

export function loadLanguageExample(slug: string): Promise<LanguageExampleItem | undefined> {
  if (!slug || typeof window === "undefined") {
    return Promise.resolve(undefined);
  }
  const existing = exampleCache.get(slug);
  if (existing) return existing;

  const url = withBase(`/data/examples/${encodeURIComponent(slug)}.json`);
  const promise = fetch(url)
    .then(async (res) => {
      if (!res.ok) return undefined;
      return (await res.json()) as LanguageExampleItem;
    })
    .catch(() => undefined);

  exampleCache.set(slug, promise);
  return promise;
}
