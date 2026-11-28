// SPDX-License-Identifier: AGPL-3.0-or-later

import type * as DocsEditorMountModule from "./docs-editor-mount.js";

let cachedModulePromise: Promise<typeof DocsEditorMountModule> | null = null;
let cssInjected = false;

function getBasePrefix(): string {
  const raw = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(/\/$/, "");
  return raw;
}

function ensureEditorCssLoaded(basePrefix: string): void {
  if (cssInjected || typeof document === "undefined") return;
  cssInjected = true;
  const id = "ms-docs-editor-css";
  if (document.getElementById(id)) return;
  const link = document.createElement("link");
  link.id = id;
  link.rel = "stylesheet";
  link.href = `${basePrefix}/assets/docs-editor/docs-editor-mount.css`;
  document.head.appendChild(link);
}

export function loadDocsEditorModule(): Promise<typeof DocsEditorMountModule> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("Docs editor can only be loaded in the browser"));
  }
  const basePrefix = getBasePrefix();
  ensureEditorCssLoaded(basePrefix);
  if (!cachedModulePromise) {
    const entryUrl = `${basePrefix}/assets/docs-editor/docs-editor-mount.js`;
    cachedModulePromise = import(/* @vite-ignore */ entryUrl) as Promise<typeof DocsEditorMountModule>;
  }
  return cachedModulePromise;
}
