// SPDX-License-Identifier: AGPL-3.0-or-later

import { inject, onMounted, ref, type InjectionKey, type Ref } from "vue";

export const DOCS_ORIGIN_KEY: InjectionKey<Ref<string>> = Symbol("ms-docs-origin");

const DEFAULT_DOCS_ORIGIN: Ref<string> = ref("");

/**
 * Returns the base origin for docs links (`""` on `apps/docs` so links stay
 * SPA-relative; `"https://modelscript.org"` or local dev origin on `apps/blog`).
 */
export function useDocsOrigin(): Ref<string> {
  return inject(DOCS_ORIGIN_KEY, DEFAULT_DOCS_ORIGIN);
}

/**
 * Resolves a root-relative docs path against `docsOrigin` when rendered outside
 * `apps/docs` (e.g., on `apps/blog` whose VitePress `base` is `/blog/`).
 */
export function resolveDocsHref(href: string, docsOrigin: string): string {
  if (!docsOrigin) return href;
  if (href.startsWith("/") && !href.startsWith("//")) {
    return `${docsOrigin.replace(/\/$/, "")}${href}`;
  }
  return href;
}

/**
 * Reactive docs origin for sibling VitePress sites (e.g. `apps/blog`).
 * Defaults to `https://modelscript.org` for SSR/production and resolves to the
 * local docs dev server (`http://docs.localhost` or `http://localhost:5173`)
 * when running locally in the browser.
 */
export function useSiblingDocsOrigin(): Ref<string> {
  const docsOrigin = ref("https://modelscript.org");

  onMounted(() => {
    if (typeof window === "undefined") return;
    const { hostname, port, protocol } = window.location;
    const isLocal =
      hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]" || hostname.endsWith(".localhost");
    if (!isLocal) return;

    if ((hostname === "docs.localhost" || hostname === "blog.localhost") && !port) {
      docsOrigin.value = `${protocol}//docs.localhost`;
    } else if (port === "5174" || port === "4174") {
      docsOrigin.value = `${protocol}//${hostname}:5173`;
    } else {
      docsOrigin.value = `${protocol}//${hostname}${port ? `:${port}` : ""}`;
    }
  });

  return docsOrigin;
}
