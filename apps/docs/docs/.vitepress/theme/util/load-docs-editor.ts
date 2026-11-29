// SPDX-License-Identifier: AGPL-3.0-or-later

import type * as DocsEditorMountModule from "./docs-editor-mount.js";

declare const __DOCS_EDITOR_BUILD_ID__: string | undefined;

let cachedModulePromise: Promise<typeof DocsEditorMountModule> | null = null;
let cssInjected = false;

function getBasePrefix(): string {
  const raw = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(/\/$/, "");
  return raw;
}

function getBuildQuery(): string {
  const id = typeof __DOCS_EDITOR_BUILD_ID__ === "string" ? __DOCS_EDITOR_BUILD_ID__.trim() : "";
  return id ? `?v=${encodeURIComponent(id)}` : "";
}

function ensureEditorCssLoaded(basePrefix: string, buildQuery: string): void {
  if (cssInjected || typeof document === "undefined") return;
  cssInjected = true;
  const id = "ms-docs-editor-css";
  const href = `${basePrefix}/assets/docs-editor/docs-editor-mount.css${buildQuery}`;
  const existing = document.getElementById(id) as HTMLLinkElement | null;
  if (existing) {
    if (existing.getAttribute("href") !== href) {
      existing.href = href;
    }
    return;
  }
  const link = document.createElement("link");
  link.id = id;
  link.rel = "stylesheet";
  link.href = href;
  document.head.appendChild(link);
}

export function loadDocsEditorModule(): Promise<typeof DocsEditorMountModule> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Docs editor can only be loaded in the browser"));
  }
  const basePrefix = getBasePrefix();
  const buildQuery = getBuildQuery();
  ensureEditorCssLoaded(basePrefix, buildQuery);
  if (!cachedModulePromise) {
    const entryUrl = `${basePrefix}/assets/docs-editor/docs-editor-mount.js${buildQuery}`;
    cachedModulePromise = (import(/* @vite-ignore */ entryUrl) as Promise<typeof DocsEditorMountModule>).catch(
      (err) => {
        cachedModulePromise = null;
        throw err;
      },
    );
  }
  return cachedModulePromise;
}
