// SPDX-License-Identifier: AGPL-3.0-or-later

import { compressEmbedPayload, getLaunchUrl } from "./codec.js";
import type {
  EmbedDialect,
  EmbedToHostMessage,
  EmbedViewMode,
  HostToEmbedMessage,
  ModelElementAnchor,
  UniversalEmbedPayload,
  ZoomInterceptionMode,
} from "./protocol.js";

export const DEFAULT_EMBED_ORIGIN = "https://modelscript.net";
export const DEFAULT_IFRAME_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-downloads";
export const DEFAULT_READY_TIMEOUT_MS = 15000;
export const DEFAULT_SIMULATE_TIMEOUT_MS = 30000;
export const MIN_AUTO_RESIZE_HEIGHT = 200;
export const MAX_AUTO_RESIZE_HEIGHT = 2400;

export interface EmbedErrorInfo {
  code?: string | undefined;
  message: string;
  recoverable?: boolean | undefined;
}

export interface EmbedOptions {
  /** Target HTML container or CSS selector */
  container: HTMLElement | string;
  /** Language dialect */
  dialect: EmbedDialect;
  /** Initial source code */
  code: string;
  /** Presentation mode */
  view?: EmbedViewMode | undefined;
  /** Model element anchor to highlight */
  anchor?: ModelElementAnchor | undefined;
  /** Embed server base URL (defaults to "https://modelscript.net") */
  embedOrigin?: string | undefined;
  /** Theme preference */
  theme?: "dark" | "light" | "auto" | undefined;
  /** Initial parameter overrides */
  params?: Record<string, number> | undefined;
  /** Library dependencies */
  dependencies?: Record<string, string> | undefined;
  /** Whether artifact is multi-file (routes to IDE instead of ModelScript) */
  isMultiFile?: boolean | undefined;
  artifactId?: string | number | undefined;
  /** Server-side stored modelscript short ID for large models */
  snippetId?: string | undefined;
  /** Signed embed token for private intranet artifacts */
  embedToken?: string | undefined;
  /** Wheel / scroll zoom interception policy */
  zoomMode?: ZoomInterceptionMode | undefined;
  /** Accessible iframe title attribute */
  title?: string | undefined;
  /** Render the embedded editor in read-only mode */
  readOnly?: boolean | undefined;
  /** Toolbar/controls visibility mode (e.g. "none") */
  controls?: string | undefined;
  /** Automatically resize iframe height (clamped 200px..2400px) from embed RESIZE messages */
  autoResize?: boolean | undefined;
  /** Optional explicit iframe src override (http/https or relative path) */
  src?: string | undefined;
  /** Explicit CSS height for the iframe (defaults to "100%") */
  height?: string | undefined;
  /** Optional iframe sandbox attribute value */
  sandbox?: string | undefined;
  /** Timeout in ms to wait for EMBED_READY before emitting EMBED_ERROR (0 or Infinity disables) */
  readyTimeoutMs?: number | undefined;
  /** Optional callback invoked when EMBED_READY is received */
  onReady?: (() => void) | undefined;
  /** Optional callback invoked on EMBED_ERROR or ready timeout */
  onError?: ((error: EmbedErrorInfo) => void) | undefined;
}

export type ModelScriptEmbedOptions = EmbedOptions;

export type EmbedEventHandler<T = unknown> = (data: T) => void;

/**
 * High-level programmatic controller for embedded ModelScript artifact viewers.
 */
export class ModelScriptEmbed {
  public readonly ready: Promise<void>;
  private iframe: HTMLIFrameElement;
  private containerEl: HTMLElement;
  private options: EmbedOptions;
  private listeners: Map<string, Set<EmbedEventHandler<unknown>>> = new Map();
  private messageHandler: (e: MessageEvent) => void;
  private isReady = false;
  private isDestroyed = false;
  private readySettled = false;
  private readyResolve!: () => void;
  private readyReject!: (reason?: unknown) => void;
  private readyTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingMessages: HostToEmbedMessage[] = [];
  private targetOrigin: string;

  constructor(options: EmbedOptions) {
    this.options = options;
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // Prevent unhandled rejection crashes when callers do not await `embed.ready`
    this.ready.catch(() => {});

    if (typeof options.container === "string") {
      const el = document.querySelector<HTMLElement>(options.container);
      if (!el) throw new Error(`Container '${options.container}' not found`);
      this.containerEl = el;
    } else {
      this.containerEl = options.container;
    }

    const payload: UniversalEmbedPayload = {
      v: 1,
      lang: options.dialect,
      code: options.code,
      view: options.view ?? "diagram",
      ...(options.title ? { title: options.title } : {}),
      ...(options.anchor ? { anchor: options.anchor } : {}),
      ...(options.zoomMode ? { zoomMode: options.zoomMode } : {}),
      ...(options.params ? { params: options.params } : {}),
      ...(options.dependencies ? { dependencies: options.dependencies } : {}),
      ...(options.isMultiFile !== undefined ? { isMultiFile: options.isMultiFile } : {}),
      ...(options.artifactId ? { artifactId: options.artifactId } : {}),
      ...(options.snippetId ? { snippetId: options.snippetId } : {}),
    };

    let browserOrigin = "";
    if (typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null") {
      try {
        const parsedBrowser = new URL(window.location.origin);
        if (parsedBrowser.protocol === "http:" || parsedBrowser.protocol === "https:") {
          browserOrigin = parsedBrowser.origin;
        }
      } catch {
        // Ignore invalid window.location.origin
      }
    }

    const runtimeDefaultOrigin =
      typeof globalThis !== "undefined" &&
      typeof (globalThis as unknown as { __MODELSCRIPT_EMBED_ORIGIN__?: unknown }).__MODELSCRIPT_EMBED_ORIGIN__ ===
        "string"
        ? (globalThis as unknown as { __MODELSCRIPT_EMBED_ORIGIN__: string }).__MODELSCRIPT_EMBED_ORIGIN__
        : DEFAULT_EMBED_ORIGIN;
    const rawOrigin = options.embedOrigin ?? runtimeDefaultOrigin;
    let origin = rawOrigin.trim();
    if (/^\/[/\\]/.test(origin)) {
      throw new Error(`Invalid embedOrigin URL: ${origin}`);
    }
    while (origin.endsWith("/")) {
      origin = origin.slice(0, -1);
    }
    if (!origin) {
      this.targetOrigin = browserOrigin;
    } else {
      const parsed = browserOrigin ? new URL(origin, browserOrigin) : new URL(origin);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`Invalid embedOrigin protocol: ${parsed.protocol}`);
      }
      this.targetOrigin = parsed.origin;
    }

    const appendEmbedTokenToHash = (rawHash: string, tokenVal: string | undefined): string => {
      const cleaned = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
      const parts = cleaned ? cleaned.split("&").filter((p) => p && !p.startsWith("embed_token=")) : [];
      if (tokenVal) {
        parts.push(`embed_token=${encodeURIComponent(tokenVal)}`);
      }
      return parts.length > 0 ? `#${parts.join("&")}` : "";
    };

    let iframeSrc = "";
    const trimmedSrc = options.src?.trim();
    if (trimmedSrc) {
      if (/^\/[/\\]/.test(trimmedSrc)) {
        throw new Error(`Invalid embed src URL: ${trimmedSrc}`);
      }
      if (trimmedSrc.startsWith("/") && !browserOrigin) {
        const [beforeHash, hashSuffix] = trimmedSrc.split("#");
        const [pathOnly, rawQs] = (beforeHash ?? "").split("?");
        const sp = new URLSearchParams(rawQs ?? "");
        const srcQueryToken = sp.get("embed_token") ?? undefined;
        sp.delete("embed_token");
        if (options.theme && !sp.has("theme")) sp.set("theme", options.theme);
        if (options.controls && !sp.has("controls")) sp.set("controls", options.controls);
        if (options.readOnly && !sp.has("readOnly")) sp.set("readOnly", "1");
        if (options.autoResize && !sp.has("autoResize")) sp.set("autoResize", "1");
        const qsStr = sp.toString();
        const nextHash = appendEmbedTokenToHash(hashSuffix ?? "", options.embedToken ?? srcQueryToken);
        iframeSrc = `${pathOnly}${qsStr ? `?${qsStr}` : ""}${nextHash}`;
        this.targetOrigin = "";
      } else {
        const parsedSrc = browserOrigin ? new URL(trimmedSrc, browserOrigin) : new URL(trimmedSrc);
        if (parsedSrc.protocol !== "http:" && parsedSrc.protocol !== "https:") {
          throw new Error(`Invalid embed src protocol: ${parsedSrc.protocol}`);
        }
        const srcQueryToken = parsedSrc.searchParams.get("embed_token") ?? undefined;
        parsedSrc.searchParams.delete("embed_token");
        if (options.theme && !parsedSrc.searchParams.has("theme")) parsedSrc.searchParams.set("theme", options.theme);
        if (options.controls && !parsedSrc.searchParams.has("controls")) {
          parsedSrc.searchParams.set("controls", options.controls);
        }
        if (options.readOnly && !parsedSrc.searchParams.has("readOnly")) parsedSrc.searchParams.set("readOnly", "1");
        if (options.autoResize && !parsedSrc.searchParams.has("autoResize")) {
          parsedSrc.searchParams.set("autoResize", "1");
        }
        if (browserOrigin && !parsedSrc.searchParams.has("parentOrigin")) {
          parsedSrc.searchParams.set("parentOrigin", browserOrigin);
        }
        const resolvedToken = options.embedToken ?? srcQueryToken;
        if (resolvedToken || parsedSrc.hash.includes("embed_token=")) {
          parsedSrc.hash = appendEmbedTokenToHash(parsedSrc.hash, resolvedToken);
        }
        this.targetOrigin = parsedSrc.origin;
        iframeSrc = parsedSrc.toString();
      }
    } else {
      const queryParams = new URLSearchParams();
      if (options.snippetId) queryParams.set("modelscript", options.snippetId);
      if (options.artifactId) queryParams.set("fromArtifact", String(options.artifactId));
      if (options.theme) queryParams.set("theme", options.theme);
      if (options.controls) queryParams.set("controls", options.controls);
      if (options.readOnly) queryParams.set("readOnly", "1");
      if (options.autoResize) queryParams.set("autoResize", "1");
      if (browserOrigin) queryParams.set("parentOrigin", browserOrigin);
      const qs = queryParams.toString();

      const token = options.snippetId && !options.code ? "" : compressEmbedPayload(payload);
      const hashSegments: string[] = [];
      if (token) hashSegments.push(`m=${token}`);
      if (options.embedToken) hashSegments.push(`embed_token=${encodeURIComponent(options.embedToken)}`);
      const hashPart = hashSegments.length > 0 ? `#${hashSegments.join("&")}` : "";
      iframeSrc = `${origin}/embed/editor${qs ? `?${qs}` : ""}${hashPart}`;
    }

    this.iframe = document.createElement("iframe");
    this.iframe.src = iframeSrc;
    this.iframe.title = options.title ?? "ModelScript Embedded Editor";
    this.iframe.style.width = "100%";
    this.iframe.style.height = options.height ?? "100%";
    this.iframe.style.border = "none";
    this.iframe.setAttribute("loading", "lazy");
    this.iframe.setAttribute("allow", "clipboard-write; xr-spatial-tracking; fullscreen");
    this.iframe.setAttribute("sandbox", options.sandbox ?? DEFAULT_IFRAME_SANDBOX);

    this.messageHandler = (ev: MessageEvent) => {
      if (this.isDestroyed || !ev.data || typeof ev.data !== "object") return;
      if (!this.targetOrigin || ev.origin !== this.targetOrigin) {
        return;
      }
      if (!this.iframe.contentWindow || ev.source !== this.iframe.contentWindow) {
        return;
      }
      const msg = ev.data as EmbedToHostMessage;
      if (!msg.type) return;
      if (msg.type === "EMBED_READY") {
        this.clearReadyTimer();
        this.isReady = true;
        this.flushPendingMessages();
        if (!this.readySettled) {
          this.readySettled = true;
          this.readyResolve();
        }
        this.options.onReady?.();
      } else if (msg.type === "EMBED_ERROR") {
        this.clearReadyTimer();
        const errInfo: EmbedErrorInfo = {
          ...(msg.code !== undefined ? { code: msg.code } : {}),
          message: msg.message,
          ...(msg.recoverable !== undefined ? { recoverable: msg.recoverable } : {}),
        };
        if (!this.readySettled) {
          this.readySettled = true;
          this.readyReject(new Error(msg.message || "Embed error"));
        }
        this.options.onError?.(errInfo);
      } else if (
        msg.type === "RESIZE" &&
        this.options.autoResize &&
        typeof msg.height === "number" &&
        Number.isFinite(msg.height)
      ) {
        const clamped = Math.min(MAX_AUTO_RESIZE_HEIGHT, Math.max(MIN_AUTO_RESIZE_HEIGHT, Math.round(msg.height)));
        this.iframe.style.height = `${clamped}px`;
      }
      this.emit(msg.type, msg);
    };

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("message", this.messageHandler);
    }
    this.containerEl.appendChild(this.iframe);

    const timeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
      this.readyTimer = setTimeout(() => {
        this.readyTimer = null;
        if (this.isDestroyed || this.isReady) return;
        const timeoutErr: Extract<EmbedToHostMessage, { type: "EMBED_ERROR" }> = {
          namespace: "modelscript-embed",
          type: "EMBED_ERROR",
          code: "EMBED_READY_TIMEOUT",
          message: `Embed did not become ready within ${timeoutMs}ms`,
          recoverable: true,
        };
        if (!this.readySettled) {
          this.readySettled = true;
          this.readyReject(new Error(timeoutErr.message));
        }
        this.options.onError?.({
          code: timeoutErr.code,
          message: timeoutErr.message,
          recoverable: timeoutErr.recoverable,
        });
        this.emit("EMBED_ERROR", timeoutErr);
      }, timeoutMs);
      if (typeof this.readyTimer === "object" && this.readyTimer !== null && "unref" in this.readyTimer) {
        (this.readyTimer as { unref?: () => void }).unref?.();
      }
    }
  }

  private clearReadyTimer(): void {
    if (this.readyTimer !== null) {
      clearTimeout(this.readyTimer);
      this.readyTimer = null;
    }
  }

  public getIframe(): HTMLIFrameElement {
    return this.iframe;
  }

  private flushPendingMessages(): void {
    if (!this.iframe.contentWindow || !this.targetOrigin || this.pendingMessages.length === 0) return;
    const queue = this.pendingMessages.splice(0, this.pendingMessages.length);
    for (const msg of queue) {
      this.iframe.contentWindow.postMessage(msg, this.targetOrigin);
    }
  }

  public postMessage(msg: HostToEmbedMessage): void {
    if (!this.isReady) {
      this.pendingMessages.push(msg);
      return;
    }
    if (this.iframe.contentWindow && this.targetOrigin) {
      this.iframe.contentWindow.postMessage(msg, this.targetOrigin);
    }
  }

  public setCode(code: string): void {
    this.options.code = code;
    this.postMessage({ type: "SET_CODE", code });
  }

  public setView(view: EmbedViewMode): void {
    this.options.view = view;
    this.postMessage({ type: "SET_VIEW", view });
  }

  public setAnchor(anchor: ModelElementAnchor): void {
    this.options.anchor = anchor;
    this.postMessage({ type: "SET_ANCHOR", anchor });
  }

  public setZoomMode(zoomMode: ZoomInterceptionMode): void {
    this.options.zoomMode = zoomMode;
    this.postMessage({ type: "SET_ZOOM_MODE", zoomMode });
  }

  public setTheme(theme: "dark" | "light" | "auto"): void {
    this.options.theme = theme;
    this.postMessage({ type: "SET_THEME", theme });
  }

  public setParam(name: string, value: string | number | boolean): void {
    this.postMessage({ type: "SET_PARAM", name, value });
  }

  public setParameters(params: Record<string, string | number | boolean>): void {
    this.postMessage({ type: "SET_PARAMETERS", params });
  }

  public requestExportSvg(): void {
    this.postMessage({ type: "REQUEST_EXPORT_SVG" });
  }

  public triggerSimulate(options?: { stopTime?: number; stepSize?: number }): void {
    if (options !== undefined) {
      this.postMessage({ type: "TRIGGER_SIMULATE", options });
    } else {
      this.postMessage({ type: "TRIGGER_SIMULATE" });
    }
  }

  public getLaunchInfo(): { target: "modelscript" | "ide"; url: string } {
    const payload: UniversalEmbedPayload = {
      v: 1,
      lang: this.options.dialect,
      code: this.options.code,
      view: this.options.view,
      ...(this.options.anchor ? { anchor: this.options.anchor } : {}),
      ...(this.options.isMultiFile !== undefined ? { isMultiFile: this.options.isMultiFile } : {}),
      ...(this.options.artifactId ? { artifactId: this.options.artifactId } : {}),
    };
    return getLaunchUrl(payload);
  }

  public on<K extends EmbedToHostMessage["type"]>(
    event: K,
    handler: EmbedEventHandler<Extract<EmbedToHostMessage, { type: K }>>,
  ): () => void;
  public on<T = unknown>(event: string, handler: EmbedEventHandler<T>): () => void;
  public on<T = unknown>(event: string, handler: EmbedEventHandler<T>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const typedHandler = handler as EmbedEventHandler<unknown>;
    set.add(typedHandler);
    return () => this.listeners.get(event)?.delete(typedHandler);
  }

  private emit(event: string, data: unknown): void {
    const handlers = this.listeners.get(event);
    if (handlers) {
      for (const h of handlers) h(data);
    }
  }

  public destroy(): void {
    this.isDestroyed = true;
    this.clearReadyTimer();
    this.pendingMessages.length = 0;
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("message", this.messageHandler);
    }
    this.iframe.remove();
    this.listeners.clear();
  }
}

export interface ModelScriptEmbedProject {
  dialect: EmbedDialect;
  code: string;
  view?: EmbedViewMode | undefined;
  title?: string | undefined;
  anchor?: ModelElementAnchor | undefined;
  params?: Record<string, number> | undefined;
  dependencies?: Record<string, string> | undefined;
  isMultiFile?: boolean | undefined;
  artifactId?: string | number | undefined;
  snippetId?: string | undefined;
  embedToken?: string | undefined;
}

export type ModelScriptEmbedVmOptions = Omit<ModelScriptEmbedOptions, "container" | "dialect" | "code"> & {
  /** Timeout in ms for vm.simulate() before rejecting (default: 30000; 0 or Infinity disables) */
  simulateTimeoutMs?: number | undefined;
};

export interface ModelScriptEmbedVm {
  readonly embed: ModelScriptEmbed;
  getIframe(): HTMLIFrameElement;
  setCode(code: string): void;
  setView(view: EmbedViewMode): void;
  setAnchor(anchor: ModelElementAnchor): void;
  setZoomMode(zoomMode: ZoomInterceptionMode): void;
  setParam(name: string, value: string | number | boolean): void;
  setParameters(params: Record<string, string | number | boolean>): void;
  simulate(options?: { stopTime?: number; stepSize?: number; timeoutMs?: number }): Promise<unknown>;
  setTheme(theme: "dark" | "light" | "auto"): void;
  requestExportSvg(): void;
  getLaunchInfo(): { target: "modelscript" | "ide"; url: string };
  on: ModelScriptEmbed["on"];
  destroy(): void;
}

/**
 * StackBlitz-style async VM factory that mounts an embed, awaits `EMBED_READY`,
 * and returns a typed controller handle with promise-based `simulate()`.
 */
export async function embedModelScript(
  container: HTMLElement | string,
  project: ModelScriptEmbedProject,
  options: ModelScriptEmbedVmOptions = {},
): Promise<ModelScriptEmbedVm> {
  const { simulateTimeoutMs, ...embedRest } = options;
  const embed = new ModelScriptEmbed({
    ...embedRest,
    ...project,
    container,
  });

  try {
    await embed.ready;
  } catch (err) {
    embed.destroy();
    throw err;
  }

  let destroyed = false;
  let simTail: Promise<void> | null = null;
  const activeSimWaiters = new Set<{ reject: (err: Error) => void; cleanup: () => void }>();

  const runSimulationOnce = (simOpts?: {
    stopTime?: number;
    stepSize?: number;
    timeoutMs?: number;
  }): Promise<unknown> => {
    if (destroyed) {
      return Promise.reject(new Error("Embed VM has been destroyed"));
    }
    const timeoutMs = simOpts?.timeoutMs ?? simulateTimeoutMs ?? DEFAULT_SIMULATE_TIMEOUT_MS;

    return new Promise<unknown>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let offResults: (() => void) | null = null;
      let offStatus: (() => void) | null = null;
      let offError: (() => void) | null = null;

      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        offResults?.();
        offStatus?.();
        offError?.();
        activeSimWaiters.delete(waiter);
      };

      const settleResolve = (val: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };

      const settleReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const waiter = { reject: settleReject, cleanup };
      activeSimWaiters.add(waiter);

      offResults = embed.on("SIMULATION_RESULTS", (msg) => {
        settleResolve(msg.results ?? msg.data ?? msg);
      });

      offStatus = embed.on("SIMULATION_STATUS", (msg) => {
        const status = msg.status as string;
        if (status === "error" || status === "failed") {
          settleReject(new Error(msg.error || "Simulation failed"));
        }
      });

      offError = embed.on("EMBED_ERROR", (msg) => {
        settleReject(new Error(msg.message || "Embed simulation error"));
      });

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          settleReject(new Error(`Simulation timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        if (typeof timer === "object" && timer !== null && "unref" in timer) {
          (timer as { unref?: () => void }).unref?.();
        }
      }

      const triggerOpts =
        simOpts && (simOpts.stopTime !== undefined || simOpts.stepSize !== undefined)
          ? {
              ...(simOpts.stopTime !== undefined ? { stopTime: simOpts.stopTime } : {}),
              ...(simOpts.stepSize !== undefined ? { stepSize: simOpts.stepSize } : {}),
            }
          : undefined;
      embed.triggerSimulate(triggerOpts);
    });
  };

  const vm: ModelScriptEmbedVm = {
    embed,
    getIframe: () => embed.getIframe(),
    setCode: (code) => embed.setCode(code),
    setView: (view) => embed.setView(view),
    setAnchor: (anchor) => embed.setAnchor(anchor),
    setZoomMode: (zoomMode) => embed.setZoomMode(zoomMode),
    setParam: (name, value) => embed.setParam(name, value),
    setParameters: (params) => embed.setParameters(params),
    setTheme: (theme) => embed.setTheme(theme),
    requestExportSvg: () => embed.requestExportSvg(),
    getLaunchInfo: () => embed.getLaunchInfo(),
    on: embed.on.bind(embed) as ModelScriptEmbed["on"],
    simulate: (simOpts) => {
      if (destroyed) {
        return Promise.reject(new Error("Embed VM has been destroyed"));
      }
      const nextSim = simTail
        ? simTail.then(
            () => runSimulationOnce(simOpts),
            () => runSimulationOnce(simOpts),
          )
        : runSimulationOnce(simOpts);
      const nextTail = nextSim.then(
        () => {
          if (simTail === nextTail) simTail = null;
        },
        () => {
          if (simTail === nextTail) simTail = null;
        },
      );
      simTail = nextTail;
      return nextSim;
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      for (const waiter of Array.from(activeSimWaiters)) {
        waiter.reject(new Error("Embed destroyed before simulation completed"));
      }
      activeSimWaiters.clear();
      embed.destroy();
    },
  };

  return vm;
}
