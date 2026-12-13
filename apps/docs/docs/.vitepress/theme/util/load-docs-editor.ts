// SPDX-License-Identifier: AGPL-3.0-or-later

import type * as DocsEditorMountModule from "./docs-editor-mount.js";

declare const __DOCS_EDITOR_BUILD_ID__: string | undefined;

let cachedModulePromise: Promise<typeof DocsEditorMountModule> | null = null;
let cssInjected = false;
let lspWorkerPrewarmed = false;

function getBasePrefix(): string {
  const raw = ((import.meta as unknown as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/").replace(/\/$/, "");
  return raw;
}

function getBuildId(): string {
  return typeof __DOCS_EDITOR_BUILD_ID__ === "string" ? __DOCS_EDITOR_BUILD_ID__.trim() : "";
}

function getBuildQuery(): string {
  const id = getBuildId();
  return id ? `?v=${encodeURIComponent(id)}` : "";
}

function prewarmLspWorker(basePrefix: string, buildQuery: string): void {
  if (lspWorkerPrewarmed || typeof window === "undefined" || typeof Worker === "undefined") return;
  lspWorkerPrewarmed = true;
  try {
    const slot = globalThis as {
      __MODELSCRIPT_PREWARMED_LSP_WORKER__?: {
        url: string;
        useEsm: boolean;
        worker: Worker;
        failed?: boolean;
      };
    };
    if (slot.__MODELSCRIPT_PREWARMED_LSP_WORKER__) return;
    const workerPath = `${basePrefix}/lsp/server/dist/esm/browserServerMain.js${buildQuery}`;
    const workerUrl = new URL(workerPath, window.location.origin);
    if (workerUrl.origin !== window.location.origin) return;
    const worker = new Worker(workerUrl, { name: "modelscript-lsp", type: "module" });
    const entry: { url: string; useEsm: boolean; worker: Worker; failed?: boolean } = {
      url: workerUrl.href,
      useEsm: true,
      worker,
    };
    worker.onerror = () => {
      entry.failed = true;
      if (slot.__MODELSCRIPT_PREWARMED_LSP_WORKER__ === entry) {
        delete slot.__MODELSCRIPT_PREWARMED_LSP_WORKER__;
      }
    };
    slot.__MODELSCRIPT_PREWARMED_LSP_WORKER__ = entry;
  } catch {
    // Non-fatal: lsp-worker.ts will spawn its own worker normally.
  }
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
  const buildId = getBuildId();
  const buildQuery = getBuildQuery();
  if (buildId) {
    (globalThis as { __MODELSCRIPT_LSP_BUILD_ID__?: string }).__MODELSCRIPT_LSP_BUILD_ID__ = buildId;
  }
  ensureEditorCssLoaded(basePrefix, buildQuery);
  prewarmLspWorker(basePrefix, buildQuery);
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
