// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Spawns the LSP WebWorker and provides a typed protocol connection.
 *
 * Uses raw `vscode-languageserver-protocol/browser` — no `monaco-languageclient`
 * dependency. The connection is a standard JSON-RPC2 link over `postMessage`.
 */

import type { ProtocolConnection } from "vscode-languageserver-protocol/browser";
import { getActiveEditorLspHostConfig } from "../../host.js";
import type { EditorLspTransport } from "../../transport.js";
import { getCustomLspTransport } from "./lsp-transport";

export interface LspConnectionLike {
  sendRequest<R = unknown>(method: string, params?: unknown): Promise<R>;
  sendNotification(method: string, params?: unknown): void;
  onNotification<P = unknown>(method: string, handler: (params: P) => void): { dispose(): void };
  onRequest?<P = unknown, R = unknown>(method: string, handler: (params: P) => R): { dispose(): void };
  dispose?(): void;
}

function adaptTransportToConnection(transport: EditorLspTransport): LspConnectionLike {
  return {
    sendRequest: <R = unknown>(method: string, params?: unknown) => transport.sendRequest<R>(method, params),
    sendNotification: (method: string, params?: unknown) => transport.sendNotification(method, params),
    onNotification: <P = unknown>(method: string, handler: (params: P) => void) => {
      const sub = transport.onNotification?.(method, (params: unknown) => handler(params as P));
      if (typeof sub === "function") return { dispose: sub };
      return sub ?? { dispose: () => {} };
    },
    dispose: () => transport.dispose?.(),
  };
}

export function createMultiplexedConnection(rawConn: LspConnectionLike): LspConnectionLike {
  const listeners = new Map<string, Set<(params: unknown) => void>>();
  const boundMethods = new Set<string>();
  const lastDiagnosticsByUri = new Map<string, unknown>();

  const ensureBound = (method: string) => {
    if (boundMethods.has(method)) return;
    boundMethods.add(method);
    rawConn.onNotification(method, (params: unknown) => {
      if (method === "textDocument/publishDiagnostics") {
        const uri = (params as { uri?: string } | null | undefined)?.uri;
        if (uri) {
          lastDiagnosticsByUri.set(uri, params);
        }
      }
      const set = listeners.get(method);
      if (!set) return;
      for (const h of set) {
        try {
          h(params);
        } catch {
          // Isolate subscriber errors so one consumer never breaks others
        }
      }
    });
  };

  // Pre-bind publishDiagnostics so diagnostics emitted before late UI subscribers mount are cached
  ensureBound("textDocument/publishDiagnostics");

  return {
    sendRequest<R = unknown>(method: string, params?: unknown): Promise<R> {
      return rawConn.sendRequest<R>(method, params);
    },
    sendNotification(method: string, params?: unknown): void {
      if (method === "textDocument/didClose") {
        const uri = (params as { textDocument?: { uri?: string } } | null | undefined)?.textDocument?.uri;
        if (uri) {
          lastDiagnosticsByUri.delete(uri);
        }
      }
      rawConn.sendNotification(method, params);
    },
    onNotification<P = unknown>(method: string, handler: (params: P) => void): { dispose(): void } {
      ensureBound(method);
      let set = listeners.get(method);
      if (!set) {
        set = new Set();
        listeners.set(method, set);
      }
      const wrapped = (params: unknown) => handler(params as P);
      set.add(wrapped);
      let active = true;
      if (method === "textDocument/publishDiagnostics" && lastDiagnosticsByUri.size > 0) {
        queueMicrotask(() => {
          if (!active) return;
          for (const payload of lastDiagnosticsByUri.values()) {
            if (!active) return;
            try {
              handler(payload as P);
            } catch {
              // Isolate subscriber errors
            }
          }
        });
      }
      return {
        dispose() {
          active = false;
          set?.delete(wrapped);
        },
      };
    },
    ...(rawConn.onRequest
      ? {
          onRequest<P = unknown, R = unknown>(method: string, handler: (params: P) => R): { dispose(): void } {
            return rawConn.onRequest!(method, handler);
          },
        }
      : {}),
    dispose(): void {
      listeners.clear();
      boundMethods.clear();
      lastDiagnosticsByUri.clear();
      rawConn.dispose?.();
    },
  };
}

let connection: LspConnectionLike | null = null;
let worker: Worker | null = null;
let initPromise: Promise<LspConnectionLike> | null = null;
let hasEverConnected = false;
const reconnectListeners = new Set<(conn: LspConnectionLike) => void>();

/**
 * Subscribe to LSP worker reconnections after a crash or connection drop so callers
 * (such as `lsp-bridge.ts`) can replay open documents into the freshly spawned worker.
 */
export function onLspReconnect(listener: (conn: LspConnectionLike) => void): () => void {
  reconnectListeners.add(listener);
  return () => {
    reconnectListeners.delete(listener);
  };
}

function isDebugLsp(): boolean {
  return (
    typeof window !== "undefined" &&
    (("__DEBUG_LSP__" in window && Boolean(window.__DEBUG_LSP__)) ||
      window.localStorage?.getItem("DEBUG_LSP") === "true")
  );
}

/**
 * Returns true when `url` has a different origin from `currentOrigin` (defaulting to
 * `globalThis.location?.origin`).
 */
export function isCrossOriginWorkerUrl(
  url: URL,
  currentOrigin: string | undefined = typeof globalThis.location?.origin === "string"
    ? globalThis.location.origin
    : undefined,
): boolean {
  if (typeof currentOrigin !== "string" || currentOrigin.length === 0) {
    return false;
  }
  return url.origin !== currentOrigin;
}

/**
 * Generates a same-origin Blob worker bootstrap script that loads the cross-origin
 * worker entrypoint using ESM `import` (for `type: "module"`) or `importScripts`.
 */
export function buildCrossOriginWorkerBootstrap(url: URL, options?: WorkerOptions): string {
  const targetHref = JSON.stringify(url.href);
  if (options?.type === "module") {
    return `import ${targetHref};`;
  }
  return `importScripts(${targetHref});`;
}

/**
 * Spawns a WebWorker, wrapping cross-origin entrypoints in a same-origin Blob
 * bootstrap when `Blob` and `URL.createObjectURL` are available and revoking the
 * object URL after worker startup, error, or termination.
 */
export function createCrossOriginSafeWorker(url: URL, options?: WorkerOptions): Worker {
  if (isCrossOriginWorkerUrl(url) && typeof Blob !== "undefined" && typeof URL.createObjectURL === "function") {
    const bootstrap = buildCrossOriginWorkerBootstrap(url, options);
    const blob = new Blob([bootstrap], { type: "text/javascript" });
    const blobUrl = URL.createObjectURL(blob);
    let revoked = false;
    const revokeBlobUrl = () => {
      if (revoked) return;
      revoked = true;
      try {
        URL.revokeObjectURL?.(blobUrl);
      } catch {
        // Ignore object URL revocation errors
      }
    };

    let spawned: Worker;
    try {
      spawned = new Worker(blobUrl, options);
    } catch (err) {
      revokeBlobUrl();
      throw err;
    }

    if (typeof spawned.addEventListener === "function") {
      spawned.addEventListener("message", revokeBlobUrl, { once: true });
      spawned.addEventListener("error", revokeBlobUrl, { once: true });
    }
    const origTerminate = spawned.terminate?.bind(spawned);
    if (origTerminate) {
      spawned.terminate = () => {
        revokeBlobUrl();
        origTerminate();
      };
    }
    return spawned;
  }
  return new Worker(url, options);
}

/**
 * Start the LSP WebWorker and send `initialize` + `initialized`.
 * Resolves once the server has acknowledged `initialize`.
 *
 * If the worker is already running (or a custom `EditorLspTransport` is active),
 * the existing connection is returned.
 */
export async function startLsp(initialLanguageId?: string): Promise<LspConnectionLike> {
  const custom = getCustomLspTransport();
  if (custom) return adaptTransportToConnection(custom);
  if (connection) return connection;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const { BrowserMessageReader, BrowserMessageWriter, createProtocolConnection } =
      await import("vscode-languageserver-protocol/browser");

    const origin =
      (typeof globalThis.location !== "undefined" &&
        globalThis.location.origin &&
        globalThis.location.origin !== "null" &&
        globalThis.location.origin) ||
      (typeof globalThis.location !== "undefined" && globalThis.location.href) ||
      "http://localhost";

    const trySpawn = async (basePath: string, useEsm = true): Promise<LspConnectionLike> => {
      const workerPath = useEsm
        ? `${basePath}/server/dist/esm/browserServerMain.js`
        : `${basePath}/server/dist/browserServerMain.js`;
      const workerUrl = new URL(workerPath, origin);
      const prewarmSlot = globalThis as {
        __MODELSCRIPT_PREWARMED_LSP_WORKER__?: {
          url: string;
          useEsm: boolean;
          worker: Worker;
          failed?: boolean;
        };
      };
      const prewarmed = prewarmSlot.__MODELSCRIPT_PREWARMED_LSP_WORKER__;
      let candidateWorker: Worker;
      if (prewarmed && !prewarmed.failed && prewarmed.useEsm === useEsm && prewarmed.url === workerUrl.href) {
        delete prewarmSlot.__MODELSCRIPT_PREWARMED_LSP_WORKER__;
        candidateWorker = prewarmed.worker;
      } else {
        candidateWorker = createCrossOriginSafeWorker(workerUrl, {
          name: "modelscript-lsp",
          ...(useEsm ? { type: "module" as const } : {}),
        });
      }
      worker = candidateWorker;

      let rejectStartup: ((reason: Error) => void) | null = null;
      const startupErrorPromise = new Promise<never>((_resolve, reject) => {
        rejectStartup = reject;
      });

      candidateWorker.onerror = (err) => {
        if (rejectStartup) {
          const msg = err.message || `Failed to load LSP worker from ${basePath}`;
          rejectStartup(new Error(msg));
          return;
        }
        console.error("[lsp-worker] Worker onerror:", err.message, err.filename, err.lineno, err);
        connection = null;
        initPromise = null;
        worker = null;
      };
      candidateWorker.onmessageerror = (err) => {
        console.error("[lsp-worker] Worker onmessageerror:", err);
      };

      const reader = new BrowserMessageReader(candidateWorker);
      const writer = new BrowserMessageWriter(candidateWorker);
      const rawConn: ProtocolConnection = createProtocolConnection(reader, writer);
      rawConn.onClose(() => {
        console.warn("[lsp-worker] Connection closed. Resetting connection handle.");
        connection = null;
        initPromise = null;
        worker = null;
      });
      rawConn.listen();
      const conn = createMultiplexedConnection(rawConn);

      conn.onRequest?.("window/workDoneProgress/create", () => null);
      conn.onNotification("$/progress", (params: unknown) => {
        if (isDebugLsp()) {
          console.debug("[LSP-progress]", params);
        }
      });
      conn.onNotification("window/showMessage", (params: { type?: number; message?: string } | null) => {
        if (!params) return;
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("modelscript:lsp-message", { detail: params }));
        }
        if (params.type === 1) {
          console.error(`[LSP-message] ${params.message}`);
        } else if (params.type === 2) {
          console.warn(`[LSP-message] ${params.message}`);
        } else if (isDebugLsp()) {
          console.debug(`[LSP-message] [type=${params.type}] ${params.message}`);
        }
      });
      conn.onNotification("window/logMessage", (params: { type?: number; message?: string }) => {
        if (params.type === 1) {
          console.error(`[LSP-server] ${params.message}`);
        } else if (params.type === 2) {
          console.warn(`[LSP-server] ${params.message}`);
        } else if (isDebugLsp()) {
          console.debug(`[LSP-server] [type=${params.type}] ${params.message}`);
        }
      });
      conn.onNotification("modelscript/status", (params: { state?: string; message?: string }) => {
        if (isDebugLsp()) {
          console.debug(`[LSP-status] state=${params.state} message=${params.message}`);
        }
      });

      if (isDebugLsp()) {
        console.debug("[lsp-worker] Connection listening. Sending initialize request...");
      }

      try {
        let initTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
        const initTimeoutPromise = new Promise<never>((_resolve, reject) => {
          initTimeoutHandle = setTimeout(() => {
            reject(new Error(`LSP worker initialize timed out after 25s (${workerPath})`));
          }, 25_000);
        });
        const initResponse = await Promise.race([
          conn.sendRequest("initialize", {
            processId: null,
            rootUri: null,
            capabilities: {
              textDocument: {
                publishDiagnostics: { relatedInformation: true },
                completion: {
                  completionItem: {
                    snippetSupport: true,
                    documentationFormat: ["markdown", "plaintext"],
                  },
                },
                hover: {
                  contentFormat: ["markdown", "plaintext"],
                },
                semanticTokens: {
                  requests: { full: true },
                  tokenTypes: [],
                  tokenModifiers: [],
                  formats: ["relative"],
                },
                formatting: {},
                rangeFormatting: {},
                colorProvider: {},
                signatureHelp: {
                  signatureInformation: {
                    documentationFormat: ["markdown", "plaintext"],
                    parameterInformation: { labelOffsetSupport: true },
                  },
                },
                documentSymbol: { hierarchicalDocumentSymbolSupport: true },
                codeLens: {},
                documentHighlight: {},
                codeAction: {},
                definition: {},
                typeDefinition: {},
                references: {},
                rename: { prepareSupport: true },
                inlayHint: {},
                foldingRange: {},
                selectionRange: {},
              },
              workspace: {
                symbol: {},
                configuration: true,
              },
              window: {
                workDoneProgress: true,
              },
            },
            initializationOptions: (() => {
              const hostCfg = getActiveEditorLspHostConfig();
              const disableRemoteLookups = Boolean(hostCfg?.disableRemoteLookups);
              const useLocalStdlibs = hostCfg?.enableLocalStdlibs ?? !disableRemoteLookups;
              const norm = (initialLanguageId || "modelica").toLowerCase();
              const projectDependencies = !useLocalStdlibs
                ? []
                : norm === "sysml" || norm === "sysml2"
                  ? [{ name: "SysML", version: "2026.3.0" }]
                  : norm === "modelica" || norm === "modelscript"
                    ? [{ name: "Modelica", version: "4.1.0" }]
                    : [];
              return {
                extensionUri: origin.replace(/\/$/, "") + basePath,
                registryUrl: disableRemoteLookups ? "" : origin.replace(/\/$/, ""),
                useLocalMsl: useLocalStdlibs,
                lazyLoadParsers: true,
                disableRemoteLookups,
                initialLanguageId: initialLanguageId ?? "modelica",
                projectDependencies,
              };
            })(),
          }),
          startupErrorPromise,
          initTimeoutPromise,
        ]).finally(() => {
          if (initTimeoutHandle !== null) clearTimeout(initTimeoutHandle);
        });
        rejectStartup = null;
        if (isDebugLsp()) {
          console.debug("[lsp-worker] Initialize response received:", initResponse);
        }

        conn.sendNotification("initialized", {});
        connection = conn;
        if (hasEverConnected) {
          for (const listener of reconnectListeners) {
            try {
              listener(conn);
            } catch {
              // Ignore listener errors during reconnect replay
            }
          }
        }
        hasEverConnected = true;
        return conn;
      } catch (err) {
        rejectStartup = null;
        try {
          conn.dispose?.();
        } catch {
          // ignore
        }
        try {
          candidateWorker.terminate();
        } catch {
          // ignore
        }
        if (worker === candidateWorker) {
          worker = null;
        }
        throw err;
      }
    };

    const rawBasePath = getActiveEditorLspHostConfig()?.lspBasePath?.trim();
    const configuredBasePath = rawBasePath
      ? rawBasePath.startsWith("http://") || rawBasePath.startsWith("https://")
        ? rawBasePath.replace(/\/+$/, "")
        : `/${rawBasePath.replace(/^\/+|\/+$/g, "")}`.replace(/^\/$/, "") || "/lsp"
      : "/lsp";

    try {
      return await trySpawn(configuredBasePath, true);
    } catch {
      try {
        return await trySpawn(configuredBasePath, false);
      } catch {
        return await trySpawn("/static/devextensions", false);
      }
    }
  })();

  try {
    return await initPromise;
  } catch (err) {
    initPromise = null;
    throw err;
  }
}

/** Returns the active connection, or null if not started. */
export function getLsp(): LspConnectionLike | null {
  const custom = getCustomLspTransport();
  if (custom) return adaptTransportToConnection(custom);
  return connection;
}

/**
 * Passes an OffscreenCanvas directly to the LSP worker via the side-channel.
 * This is used for Zero-Copy WebGPU visualization where the worker simulates and renders.
 */
export function passCanvasToLsp(canvas: HTMLCanvasElement | OffscreenCanvas, uri: string, className: string): void {
  if (!worker) {
    console.error("LSP Worker not running. Cannot pass canvas.");
    return;
  }
  const offscreen =
    typeof (canvas as HTMLCanvasElement).transferControlToOffscreen === "function"
      ? (canvas as HTMLCanvasElement).transferControlToOffscreen()
      : (canvas as OffscreenCanvas);
  worker.postMessage({ type: "START_ZERO_COPY", canvas: offscreen, uri, className }, [offscreen]);
}

/** Shut down the LSP worker gracefully. */
export async function stopLsp(): Promise<void> {
  if (connection) {
    try {
      await connection.sendRequest("shutdown");
      connection.sendNotification("exit");
    } catch {
      // ignore — worker may already be dead
    }
    connection.dispose?.();
    connection = null;
  }
  if (worker) {
    worker.terminate();
    worker = null;
  }
  initPromise = null;
}

if (typeof window !== "undefined") {
  window.addEventListener("START_ZERO_COPY_LSP", (e: Event) => {
    const detail = (e as CustomEvent<{ canvas?: OffscreenCanvas; uri?: string; className?: string }>).detail;
    if (detail && detail.canvas) {
      passCanvasToLsp(detail.canvas, detail.uri ?? "", detail.className ?? "");
    }
  });
}
