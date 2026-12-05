// SPDX-License-Identifier: AGPL-3.0-or-later

import { getLanguageInfo } from "@modelscript/editor/workbench/constants";
import ModelScriptEditor from "@modelscript/editor/workbench/ModelScriptEditor";
import { decompressEditorPayload, resolveEditorShortlink } from "@modelscript/editor/workbench/util/permalink";
import { LinkExternalIcon } from "@primer/octicons-react";
import React, { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import styled from "styled-components";
import { getArtifactView, type ArtifactViewRecord } from "../api";
import { useInstanceBranding } from "../InstanceBrandingContext";
import {
  buildEditorUrlForArtifact,
  inferDialectFromArtifact,
  inferDialectFromFilename,
  isMultiFileArtifact,
} from "../util/editor-routing";
import { isModelScriptOrgHost } from "../util/host-mode";
import { safeJsonParse } from "../util/json";
import { useOembedDiscovery, usePageTitle } from "../util/title";

const DEFAULT_HERO_MODELICA_CODE = [
  "model DampedOscillator",
  '  parameter Real k = 100.0 "Spring constant [N/m]";',
  '  parameter Real c = 1.5 "Damping coefficient [N.s/m]";',
  '  Real x(start = 1.0, fixed = true) "Position [m]";',
  '  Real v(start = 0.0, fixed = true) "Velocity [m/s]";',
  "equation",
  "  der(x) = v;",
  "  der(v) = -k * x - c * v;",
  "end DampedOscillator;",
].join("\n");

const EmbedContainer = styled.div<{ $autoResize?: boolean | undefined }>`
  width: 100%;
  ${(props) =>
    props.$autoResize
      ? `
    min-height: 200px;
    height: auto;
    overflow: visible;
  `
      : `
    height: 100vh;
    height: 100dvh;
    overflow: hidden;
  `}
  position: relative;
  background-color: var(--ms-bg-canvas, var(--color-canvas-default));
  --ms-embed-hud-bottom: 44px;
`;

const WatermarkPill = styled.a<{ $theme?: "dark" | "light" | undefined }>`
  position: fixed;
  top: 12px;
  right: 16px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  background: ${(props) => (props.$theme === "light" ? "rgba(255, 255, 255, 0.94)" : "rgba(15, 23, 42, 0.92)")};
  border: 1px solid ${(props) => (props.$theme === "light" ? "rgba(15, 23, 42, 0.18)" : "rgba(148, 163, 184, 0.36)")};
  box-shadow: ${(props) =>
    props.$theme === "light" ? "0 4px 14px rgba(15, 23, 42, 0.12)" : "0 4px 14px rgba(0, 0, 0, 0.35)"};
  padding: 5px 11px;
  border-radius: 999px;
  color: ${(props) => (props.$theme === "light" ? "#0f172a" : "#f1f5f9")};
  font-size: 11px;
  font-weight: 600;
  line-height: 1.2;
  font-family: var(--font-mono, monospace);
  text-decoration: none;
  backdrop-filter: blur(10px);
  -webkit-backdrop-filter: blur(10px);
  z-index: 100;
  transition: all 0.2s ease;

  html[data-color-mode="light"] &,
  html[data-theme="light"] & {
    background: rgba(255, 255, 255, 0.94);
    border-color: rgba(15, 23, 42, 0.18);
    box-shadow: 0 4px 14px rgba(15, 23, 42, 0.12);
    color: #0f172a;
  }

  html[data-color-mode="dark"] &,
  html[data-theme="dark"] & {
    background: rgba(15, 23, 42, 0.92);
    border-color: rgba(148, 163, 184, 0.36);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
    color: #f1f5f9;
  }

  &:hover {
    color: ${(props) => (props.$theme === "light" ? "#0369a1" : "#38bdf8")};
    border-color: ${(props) => (props.$theme === "light" ? "rgba(3, 105, 161, 0.45)" : "rgba(56, 189, 248, 0.65)")};
    background: ${(props) => (props.$theme === "light" ? "rgba(255, 255, 255, 0.98)" : "rgba(15, 23, 42, 0.98)")};
    text-decoration: none;
  }

  html[data-color-mode="light"] &:hover,
  html[data-theme="light"] &:hover {
    color: #0369a1;
    border-color: rgba(3, 105, 161, 0.45);
    background: rgba(255, 255, 255, 0.98);
  }

  html[data-color-mode="dark"] &:hover,
  html[data-theme="dark"] &:hover {
    color: #38bdf8;
    border-color: rgba(56, 189, 248, 0.65);
    background: rgba(15, 23, 42, 0.98);
  }

  @media (max-width: 767px) {
    top: 10px;
    right: 10px;
    bottom: auto;
    left: auto;
    padding: 4px 9px;
    font-size: 10.5px;
  }
`;

const ScrollHintBadge = styled.div<{ $visible: boolean }>`
  position: fixed;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  background: rgba(13, 17, 23, 0.92);
  color: var(--ms-text-1);
  border: 1px solid rgba(6, 182, 212, 0.4);
  box-shadow:
    0 8px 24px rgba(0, 0, 0, 0.5),
    0 0 16px rgba(6, 182, 212, 0.2);
  padding: 8px 18px;
  border-radius: 8px;
  font-size: 13px;
  font-weight: 500;
  font-family: var(--font-mono, monospace);
  pointer-events: none;
  backdrop-filter: blur(8px);
  z-index: 200;
  opacity: ${(props) => (props.$visible ? 1 : 0)};
  transition: opacity 0.2s ease;
`;

interface EmbedPayload {
  v?: number | undefined;
  lang?: string | undefined;
  code?: string | undefined;
  title?: string | undefined;
  view?: string | undefined;
  zoomMode?: string | undefined;
  anchor?:
    | {
        elementId?: string | undefined;
        kind?: string | undefined;
        line?: number | undefined;
        column?: number | undefined;
      }
    | undefined;
  params?: Record<string, string | number | boolean> | undefined;
  sim?:
    | {
        stopTime?: number | undefined;
        stepSize?: number | undefined;
        tolerance?: number | undefined;
      }
    | undefined;
  files?: Record<string, string> | undefined;
  activeFile?: string | undefined;
  isMultiFile?: boolean | undefined;
  artifactId?: string | number | undefined;
}

interface EmbedErrorBoundaryProps {
  children: React.ReactNode;
  onRetry?: (() => void) | undefined;
  onError?: ((error: Error) => void) | undefined;
}

interface EmbedErrorBoundaryState {
  hasError: boolean;
  message: string;
}

class EmbedErrorBoundary extends React.Component<EmbedErrorBoundaryProps, EmbedErrorBoundaryState> {
  constructor(props: EmbedErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: unknown): EmbedErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : "Failed to render embedded model.",
    };
  }

  override componentDidCatch(error: Error): void {
    this.props.onError?.(error);
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div
          role="alert"
          style={{
            width: "100%",
            height: "100%",
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            gap: 10,
            padding: 16,
            textAlign: "center",
            backgroundColor: "var(--ms-bg-canvas, #0d1117)",
            color: "var(--ms-text-1, #e6edf3)",
            fontFamily: "var(--font-sans, system-ui, sans-serif)",
          }}
        >
          <div style={{ fontSize: 14, fontWeight: 600 }}>Unable to load embedded model</div>
          <div style={{ fontSize: 12, opacity: 0.8, maxWidth: 420 }}>{this.state.message}</div>
          <button
            type="button"
            onClick={() => {
              this.setState({ hasError: false, message: "" });
              this.props.onRetry?.();
            }}
            style={{
              padding: "6px 14px",
              borderRadius: 6,
              border: "1px solid rgba(6, 182, 212, 0.5)",
              background: "rgba(6, 182, 212, 0.16)",
              color: "inherit",
              fontSize: 12,
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function getTargetOrigin(search: string): string | null {
  let referrerOrigin: string | null = null;
  if (typeof document !== "undefined" && document.referrer) {
    try {
      const refUrl = new URL(document.referrer);
      if (refUrl.protocol === "http:" || refUrl.protocol === "https:") {
        referrerOrigin = refUrl.origin;
      }
    } catch {
      // invalid referrer URL
    }
  }

  const currentOrigin =
    typeof window !== "undefined" && window.location?.origin && window.location.origin !== "null"
      ? window.location.origin
      : null;

  if (search) {
    const parentOriginParam = new URLSearchParams(search).get("parentOrigin");
    if (parentOriginParam) {
      try {
        const parsed = new URL(parentOriginParam);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          const isSameOrigin = currentOrigin !== null && parsed.origin === currentOrigin;
          if (!referrerOrigin || parsed.origin === referrerOrigin || isSameOrigin) {
            return parsed.origin;
          }
          return referrerOrigin;
        }
      } catch {
        // invalid parentOrigin query param
      }
    }
  }

  return referrerOrigin;
}

function parseEmbedHash(rawHash: string): { payloadHash: string; embedToken: string | null } {
  if (!rawHash || rawHash.length <= 1) {
    return { payloadHash: rawHash, embedToken: null };
  }
  const cleaned = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
  if (cleaned.startsWith("data:") || !cleaned.includes("embed_token=")) {
    return { payloadHash: rawHash, embedToken: null };
  }
  const parts = cleaned.split("&");
  let embedToken: string | null = null;
  const remainingParts: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    if (part.startsWith("embed_token=")) {
      const rawVal = part.slice("embed_token=".length);
      if (rawVal) {
        try {
          embedToken = decodeURIComponent(rawVal);
        } catch {
          embedToken = rawVal;
        }
      }
    } else {
      remainingParts.push(part);
    }
  }
  const payloadHash = remainingParts.length > 0 ? `#${remainingParts.join("&")}` : "";
  return { payloadHash, embedToken };
}

function scrubLegacyQueryEmbedToken(): string | null {
  if (typeof window === "undefined" || !window.location) return null;
  const urlParams = new URLSearchParams(window.location.search);
  const token = urlParams.get("embed_token");
  if (urlParams.has("embed_token")) {
    urlParams.delete("embed_token");
    const nextSearch = urlParams.toString();
    const scrubbedUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ""}${window.location.hash}`;
    if (typeof window.history?.replaceState === "function") {
      try {
        window.history.replaceState(window.history.state, "", scrubbedUrl);
      } catch {
        // Ignore history errors in restricted sandboxed contexts
      }
    }
  }
  return token;
}

function buildSafeEditorLaunchUrl(search: string, hash: string): string {
  const params = new URLSearchParams(search);
  params.delete("embed_token");
  params.delete("parentOrigin");
  params.delete("readonly");
  params.delete("readOnly");
  params.delete("autoResize");
  params.delete("controls");
  params.delete("single");
  const qs = params.toString();
  const { payloadHash } = parseEmbedHash(hash);
  return `/editor${qs ? `?${qs}` : ""}${payloadHash}`;
}

function postEmbedMessage(search: string, payload: Record<string, unknown>): void {
  const targetOrigin = getTargetOrigin(search);
  if (targetOrigin && typeof window !== "undefined" && window.parent && window.parent !== window) {
    window.parent.postMessage({ namespace: "modelscript-embed", ...payload }, targetOrigin);
  }
}

export const EmbedModelScriptEditorPage: React.FC = () => {
  const location = useLocation();
  const branding = useInstanceBranding();
  const isStandaloneModelScript = isModelScriptOrgHost();
  const brandName = isStandaloneModelScript ? "ModelScript" : branding.instanceName || "ModelScript";
  const initialSearchParams = new URLSearchParams(location.search);
  const initialLangParam =
    initialSearchParams.get("lang") || initialSearchParams.get("dialect") || initialSearchParams.get("language");
  const [currentCode, setCurrentCode] = useState<string>(
    initialLangParam ? getLanguageInfo(initialLangParam).defaultCode : DEFAULT_HERO_MODELICA_CODE,
  );
  const [targetInfo, setTargetInfo] = useState<{ target: "modelscript" | "ide"; url: string }>({
    target: "modelscript",
    url: buildSafeEditorLaunchUrl(location.search, location.hash),
  });
  const [loadError, setLoadError] = useState<{ code: string; message: string } | null>(null);

  const [payload, setPayload] = useState<EmbedPayload | null>(null);
  const embedTitle =
    payload?.title ||
    initialSearchParams.get("title") ||
    (payload?.lang ? `${payload.lang.toUpperCase()} Simulation` : "Interactive Engineering Model");
  usePageTitle(embedTitle);
  useOembedDiscovery(typeof window !== "undefined" ? window.location.href : undefined, embedTitle);

  const [showScrollHint, setShowScrollHint] = useState<boolean>(false);
  const [simulateTriggerCount, setSimulateTriggerCount] = useState<number>(0);
  const [simOptions, setSimOptions] = useState<{ stopTime?: number; stepSize?: number } | undefined>(undefined);
  const [editorRetryCount, setEditorRetryCount] = useState<number>(0);
  const initialThemeParam = initialSearchParams.get("theme");
  const initialThemeMode: "dark" | "light" | "auto" | undefined =
    initialThemeParam === "dark" || initialThemeParam === "light" || initialThemeParam === "auto"
      ? initialThemeParam
      : undefined;
  const resolveSystemTheme = (): "dark" | "light" =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light"
      : "dark";

  const [themeMode, setThemeMode] = useState<"dark" | "light" | "auto" | undefined>(initialThemeMode);
  const [embedTheme, setEmbedTheme] = useState<"dark" | "light" | undefined>(
    initialThemeMode === "auto" ? resolveSystemTheme() : initialThemeMode,
  );
  const [externalParams, setExternalParams] = useState<Record<string, string | number | boolean> | undefined>(
    undefined,
  );
  const scrollHintTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const codeChangedPostTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const lastSentHeightRef = useRef<number | null>(null);
  const embedTokenRef = useRef<string | null>(null);
  const [runtimeEmbedToken, setRuntimeEmbedToken] = useState<string | null>(null);

  const zoomMode = payload?.zoomMode || initialSearchParams.get("zoomMode") || "ctrl-wheel";

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (zoomMode === "always") return;
    if (!e.ctrlKey && !e.metaKey) {
      setShowScrollHint(true);
      if (scrollHintTimeoutRef.current) {
        clearTimeout(scrollHintTimeoutRef.current);
      }
      scrollHintTimeoutRef.current = setTimeout(() => {
        setShowScrollHint(false);
      }, 1500);
    }
  };

  useEffect(() => {
    return () => {
      if (scrollHintTimeoutRef.current) {
        clearTimeout(scrollHintTimeoutRef.current);
      }
      if (codeChangedPostTimerRef.current) {
        clearTimeout(codeChangedPostTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    const themeParam = new URLSearchParams(location.search).get("theme");
    if (themeParam === "dark" || themeParam === "light" || themeParam === "auto") {
      setThemeMode(themeParam);
    }
  }, [location.search]);

  useEffect(() => {
    const applyTheme = (resolved: "dark" | "light") => {
      setEmbedTheme(resolved);
      if (typeof document !== "undefined") {
        document.documentElement.setAttribute("data-color-mode", resolved);
        document.documentElement.setAttribute("data-theme", resolved);
      }
    };

    if (themeMode === "dark" || themeMode === "light") {
      applyTheme(themeMode);
      return undefined;
    }

    if (themeMode === "auto") {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
        applyTheme("dark");
        return undefined;
      }
      const mql = window.matchMedia("(prefers-color-scheme: dark)");
      applyTheme(mql.matches ? "dark" : "light");
      const handleChange = (ev: MediaQueryListEvent) => {
        applyTheme(ev.matches ? "dark" : "light");
      };
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", handleChange);
        return () => mql.removeEventListener("change", handleChange);
      }
      mql.addListener?.(handleChange);
      return () => mql.removeListener?.(handleChange);
    }

    return undefined;
  }, [themeMode]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof ResizeObserver === "undefined") return;
    const params = new URLSearchParams(location.search);
    const autoResizeParam = params.get("autoResize");
    if (autoResizeParam !== "1" && autoResizeParam !== "true") return;

    const el = containerRef.current;
    if (!el) return;

    let throttleTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingHeight: number | null = null;

    const flushHeight = (height: number) => {
      const normalized = Math.round(height);
      if (!Number.isFinite(normalized) || normalized <= 0) return;
      if (lastSentHeightRef.current === normalized) return;
      lastSentHeightRef.current = normalized;
      postEmbedMessage(location.search, { type: "RESIZE", height: normalized });
    };

    const scheduleResize = (measured: number) => {
      pendingHeight = measured;
      if (throttleTimer !== null) return;
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (pendingHeight !== null) {
          flushHeight(pendingHeight);
        }
      }, 100);
    };

    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      const rectHeight = entry?.contentRect?.height ?? el.getBoundingClientRect().height;
      const measured = Math.max(el.scrollHeight, rectHeight);
      scheduleResize(measured);
    });

    observer.observe(el);
    flushHeight(Math.max(el.scrollHeight, el.getBoundingClientRect().height));

    return () => {
      observer.disconnect();
      if (throttleTimer !== null) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
    };
  }, [location.search]);

  // Bidirectional postMessage RPC bridge with parent host page (@modelscript/embed)
  useEffect(() => {
    if (typeof window === "undefined") return;

    const targetOrigin = getTargetOrigin(location.search);

    const handleMessage = (ev: MessageEvent) => {
      if (!targetOrigin) return;
      if (ev.source !== window.parent) return;
      if (ev.origin !== targetOrigin) return;
      if (!ev.data || typeof ev.data !== "object" || typeof ev.data.type !== "string") return;
      const msg = ev.data as Record<string, unknown>;
      switch (msg.type) {
        case "SET_CODE":
          if (typeof msg.code === "string") {
            setCurrentCode(msg.code);
          }
          break;
        case "SET_VIEW":
          if (typeof msg.view === "string") {
            const view = msg.view;
            setPayload((prev) => ({ ...(prev || { v: 1 }), view }));
          }
          break;
        case "SET_ANCHOR":
          if (msg.anchor && typeof msg.anchor === "object") {
            const anchor = msg.anchor as NonNullable<EmbedPayload["anchor"]>;
            setPayload((prev) => ({ ...(prev || { v: 1 }), anchor }));
          }
          break;
        case "SET_ZOOM_MODE":
          if (typeof msg.zoomMode === "string") {
            const nextZoomMode = msg.zoomMode;
            setPayload((prev) => ({ ...(prev || { v: 1 }), zoomMode: nextZoomMode }));
          }
          break;
        case "SET_THEME":
          if (msg.theme === "dark" || msg.theme === "light" || msg.theme === "auto") {
            setThemeMode(msg.theme);
          }
          break;
        case "SET_PARAM":
          if (
            typeof msg.name === "string" &&
            !["__proto__", "constructor", "prototype"].includes(msg.name) &&
            (typeof msg.value === "string" || typeof msg.value === "number" || typeof msg.value === "boolean")
          ) {
            const paramName = msg.name;
            const paramVal = msg.value;
            setExternalParams((prev) => ({ ...(prev || {}), [paramName]: paramVal }));
          }
          break;
        case "SET_PARAMETERS":
          if (msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)) {
            const sanitizedParams: Record<string, string | number | boolean> = {};
            for (const [k, v] of Object.entries(msg.params as Record<string, unknown>)) {
              if (
                !["__proto__", "constructor", "prototype"].includes(k) &&
                (typeof v === "string" || typeof v === "number" || typeof v === "boolean")
              ) {
                sanitizedParams[k] = v;
              }
            }
            setExternalParams((prev) => ({ ...(prev || {}), ...sanitizedParams }));
            setPayload((prev) => ({ ...(prev || { v: 1 }), params: sanitizedParams }));
          }
          break;
        case "TRIGGER_SIMULATE": {
          const rawOpts =
            msg.options && typeof msg.options === "object" && !Array.isArray(msg.options)
              ? (msg.options as Record<string, unknown>)
              : undefined;
          const stopTime =
            rawOpts && typeof rawOpts.stopTime === "number" && Number.isFinite(rawOpts.stopTime) && rawOpts.stopTime > 0
              ? rawOpts.stopTime
              : undefined;
          const stepSize =
            rawOpts && typeof rawOpts.stepSize === "number" && Number.isFinite(rawOpts.stepSize) && rawOpts.stepSize > 0
              ? rawOpts.stepSize
              : undefined;
          if (stopTime !== undefined || stepSize !== undefined) {
            setSimOptions((prev) => ({
              ...(prev ?? {}),
              ...(stopTime !== undefined ? { stopTime } : {}),
              ...(stepSize !== undefined ? { stepSize } : {}),
            }));
            setPayload((prev) => ({
              ...(prev || { v: 1 }),
              sim: {
                ...(prev?.sim ?? {}),
                ...(stopTime !== undefined ? { stopTime } : {}),
                ...(stepSize !== undefined ? { stepSize } : {}),
              },
            }));
            setTimeout(() => {
              setSimulateTriggerCount((c) => c + 1);
            }, 0);
          } else {
            setSimulateTriggerCount((c) => c + 1);
          }
          break;
        }
        case "REQUEST_EXPORT_SVG": {
          const svgEl = containerRef.current?.querySelector("svg");
          if (svgEl && targetOrigin && window.parent && window.parent !== window) {
            window.parent.postMessage(
              { namespace: "modelscript-embed", type: "EXPORTED_SVG", svg: svgEl.outerHTML },
              targetOrigin,
            );
          }
          break;
        }
        case "SET_EMBED_TOKEN": {
          const nextToken =
            typeof msg.embedToken === "string"
              ? msg.embedToken.trim()
              : typeof msg.token === "string"
                ? msg.token.trim()
                : "";
          if (nextToken) {
            embedTokenRef.current = nextToken;
            setRuntimeEmbedToken(nextToken);
          }
          break;
        }
        default:
          break;
      }
    };

    window.addEventListener("message", handleMessage);

    if (targetOrigin && window.parent && window.parent !== window) {
      window.parent.postMessage(
        {
          namespace: "modelscript-embed",
          protocolVersion: 1,
          type: "EMBED_READY",
          capabilities: [
            "SET_CODE",
            "SET_VIEW",
            "SET_THEME",
            "SET_ANCHOR",
            "SET_ZOOM_MODE",
            "SET_PARAM",
            "SET_PARAMETERS",
            "TRIGGER_SIMULATE",
            "REQUEST_EXPORT_SVG",
            "SET_EMBED_TOKEN",
          ],
        },
        targetOrigin,
      );
    }

    return () => {
      window.removeEventListener("message", handleMessage);
    };
  }, [location.search]);

  const handleCodeChange = (nextCode: string) => {
    setCurrentCode(nextCode);
    setPayload((prev) => {
      if (!prev?.files) return prev;
      const targetKey =
        prev.activeFile && prev.files[prev.activeFile] !== undefined ? prev.activeFile : Object.keys(prev.files)[0];
      if (!targetKey || prev.files[targetKey] === nextCode) return prev;
      return {
        ...prev,
        files: { ...prev.files, [targetKey]: nextCode },
      };
    });
    const targetOrigin = getTargetOrigin(location.search);
    if (targetOrigin && typeof window !== "undefined" && window.parent && window.parent !== window) {
      if (codeChangedPostTimerRef.current) {
        clearTimeout(codeChangedPostTimerRef.current);
      }
      codeChangedPostTimerRef.current = setTimeout(() => {
        codeChangedPostTimerRef.current = null;
        window.parent.postMessage(
          { namespace: "modelscript-embed", type: "CODE_CHANGED", code: nextCode },
          targetOrigin,
        );
      }, 180);
    }
  };

  const handleUpdateProjectFile = (fileName: string, nextContent: string) => {
    setPayload((prev) => {
      const nextFiles = { ...(prev?.files ?? {}), [fileName]: nextContent };
      if (prev?.files?.[fileName] === nextContent) return prev;
      return { ...(prev ?? { v: 1 }), files: nextFiles };
    });
    const targetOrigin = getTargetOrigin(location.search);
    if (targetOrigin && typeof window !== "undefined" && window.parent && window.parent !== window) {
      window.parent.postMessage(
        { namespace: "modelscript-embed", type: "PROJECT_FILES_CHANGED", fileName, content: nextContent },
        targetOrigin,
      );
    }
  };

  const handleSelectProjectFile = (fileName: string) => {
    const files = payload?.files;
    if (!files || !(fileName in files)) return;
    const nextCode = files[fileName] ?? "";
    setPayload((prev) => (prev ? { ...prev, activeFile: fileName } : prev));
    setCurrentCode(nextCode);
  };

  const handleAnchorClick = (anchor: { elementId: string; kind: "component" }) => {
    const targetOrigin = getTargetOrigin(location.search);
    if (targetOrigin && typeof window !== "undefined" && window.parent && window.parent !== window) {
      window.parent.postMessage({ namespace: "modelscript-embed", type: "ANCHOR_CLICKED", anchor }, targetOrigin);
    }
  };

  const handleSimulationStatus = (status: string, data?: unknown) => {
    const targetOrigin = getTargetOrigin(location.search);
    if (targetOrigin && typeof window !== "undefined" && window.parent && window.parent !== window) {
      const normalizedStatus =
        status === "failed" || status === "error"
          ? "error"
          : status === "pending" || status === "processing" || status === "running"
            ? "running"
            : status;
      const errorMessage =
        normalizedStatus === "error"
          ? typeof data === "string"
            ? data
            : data && typeof data === "object"
              ? typeof (data as Record<string, unknown>).error === "string"
                ? ((data as Record<string, unknown>).error as string)
                : typeof (data as Record<string, unknown>).message === "string"
                  ? ((data as Record<string, unknown>).message as string)
                  : undefined
              : undefined
          : undefined;
      window.parent.postMessage(
        {
          namespace: "modelscript-embed",
          type: "SIMULATION_STATUS",
          status: normalizedStatus,
          ...(errorMessage ? { error: errorMessage } : {}),
        },
        targetOrigin,
      );
      if (normalizedStatus === "completed" && data) {
        window.parent.postMessage(
          { namespace: "modelscript-embed", type: "SIMULATION_RESULTS", results: data },
          targetOrigin,
        );
      }
    }
  };

  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    const params = new URLSearchParams(location.search);
    let fromArtifact = params.get("fromArtifact");
    const { payloadHash, embedToken: hashEmbedToken } = parseEmbedHash(location.hash);
    const scrubbedLegacyToken = scrubLegacyQueryEmbedToken();
    const legacyQueryToken = params.get("embed_token") || scrubbedLegacyToken;
    const embedToken = hashEmbedToken || runtimeEmbedToken || legacyQueryToken || embedTokenRef.current;
    if (embedToken) {
      embedTokenRef.current = embedToken;
    }
    const snippetId = params.get("modelscript");
    const sourceParam = params.get("source") ?? params.get("code");
    const langParam = params.get("lang") || params.get("dialect") || params.get("language");
    const titleParam = params.get("title");

    // Support #m=artifact-<id> emitted by oEmbed for social post embeds
    if (!fromArtifact && payloadHash) {
      const artifactHashMatch = payloadHash.match(/m=artifact-([a-zA-Z0-9_-]+)/);
      if (artifactHashMatch?.[1]) {
        fromArtifact = artifactHashMatch[1];
      }
    }

    // 0. Check ?modelscript=<id> server-side short-link snippet storage
    if (snippetId) {
      (async () => {
        const resolved = await resolveEditorShortlink(snippetId, {
          fallbackDialect: langParam,
          fallbackTitle: titleParam,
          fallbackView: params.get("view"),
        });
        if (cancelled) return;
        if (!resolved) {
          const message = `Unable to load embedded snippet '${snippetId}'. It may have expired or been removed.`;
          setLoadError({ code: "SNIPPET_NOT_FOUND", message });
          postEmbedMessage(location.search, {
            type: "EMBED_ERROR",
            code: "SNIPPET_NOT_FOUND",
            message,
            recoverable: true,
          });
          return;
        }
        setCurrentCode(resolved.code);
        setPayload(resolved);
        setTargetInfo({
          target: "modelscript",
          url: `/editor?modelscript=${encodeURIComponent(snippetId)}`,
        });
        postEmbedMessage(location.search, {
          type: "EMBED_LOADED",
          source: "snippet",
          title: resolved.title,
          dialect: resolved.lang,
        });
      })();
      return () => {
        cancelled = true;
      };
    }

    // 1. Check URL hash (#m=...)
    if (payloadHash && payloadHash.length > 1 && !payloadHash.includes("m=artifact-")) {
      const p = decompressEditorPayload(payloadHash);
      if (p && p.code) {
        const detectedLang = p.lang || langParam || inferDialectFromFilename(p.title || titleParam) || "modelica";
        const resolvedTitle = p.title || titleParam;
        setPayload({
          ...p,
          lang: detectedLang,
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
        });
        setCurrentCode(p.code);
        if (p.isMultiFile && (p.artifactId || fromArtifact)) {
          const artId = p.artifactId || fromArtifact;
          const anchorQuery = p.anchor?.elementId ? `&anchor=${encodeURIComponent(p.anchor.elementId)}` : "";
          const ideUrl = `/ide?fromArtifact=${encodeURIComponent(String(artId))}${anchorQuery}#memfs:artifact-${artId}`;
          setTargetInfo({ target: "ide", url: ideUrl });
        } else {
          setTargetInfo({ target: "modelscript", url: buildSafeEditorLaunchUrl(location.search, payloadHash) });
        }
        postEmbedMessage(location.search, {
          type: "EMBED_LOADED",
          source: "hash",
          ...(resolvedTitle ? { title: resolvedTitle } : {}),
          dialect: detectedLang,
        });
        return;
      }
      if (!sourceParam && !fromArtifact) {
        const message = "The embedded model permalink is invalid or exceeds the supported size limit.";
        setLoadError({ code: "INVALID_PAYLOAD", message });
        postEmbedMessage(location.search, {
          type: "EMBED_ERROR",
          code: "INVALID_PAYLOAD",
          message,
          recoverable: false,
        });
        return;
      }
    }

    // 2. Check ?source=... query parameter
    if (sourceParam) {
      const resolvedTitle = titleParam || "Custom Model";
      const detectedLang = langParam || inferDialectFromFilename(resolvedTitle) || "modelica";
      setCurrentCode(sourceParam);
      setPayload({
        v: 1,
        lang: detectedLang,
        code: sourceParam,
        title: resolvedTitle,
      });
      const editorUrl = buildEditorUrlForArtifact({
        artifactId: fromArtifact || undefined,
        code: sourceParam,
        title: resolvedTitle,
        dialect: detectedLang,
      });
      setTargetInfo({
        target: "modelscript",
        url: editorUrl,
      });
      postEmbedMessage(location.search, {
        type: "EMBED_LOADED",
        source: "query",
        title: resolvedTitle,
        dialect: detectedLang,
      });
      return;
    }

    // 3. Check ?fromArtifact=<id> (or #m=artifact-<id>)
    if (fromArtifact) {
      (async () => {
        try {
          const res = await getArtifactView(fromArtifact, embedToken);
          if (cancelled) return;
          const art = (res?.artifactView || res?.artifact_view || res) as ArtifactViewRecord | undefined;
          if (!art) {
            const message = `Artifact #${fromArtifact} could not be found or is unavailable.`;
            setLoadError({ code: "ARTIFACT_NOT_FOUND", message });
            postEmbedMessage(location.search, {
              type: "EMBED_ERROR",
              code: "ARTIFACT_NOT_FOUND",
              message,
              recoverable: true,
            });
            return;
          }
          const cfg =
            typeof art.view_config === "string"
              ? safeJsonParse<Record<string, unknown>>(art.view_config, {})
              : ((art.view_config as Record<string, unknown> | undefined) ?? {});
          let code: string =
            (typeof cfg.code === "string" ? cfg.code : "") ||
            (typeof cfg.modelicaCode === "string" ? cfg.modelicaCode : "") ||
            (typeof cfg.source === "string" ? cfg.source : "") ||
            (typeof cfg.content === "string" ? cfg.content : "");

          const artifactFiles =
            cfg.files && typeof cfg.files === "object" && !Array.isArray(cfg.files)
              ? (cfg.files as Record<string, string>)
              : undefined;
          const resolvedActiveFile = artifactFiles
            ? typeof cfg.activeFile === "string" && typeof artifactFiles[cfg.activeFile] === "string"
              ? cfg.activeFile
              : Object.keys(artifactFiles)[0]
            : typeof cfg.activeFile === "string"
              ? cfg.activeFile
              : undefined;

          if (!code && artifactFiles && resolvedActiveFile && typeof artifactFiles[resolvedActiveFile] === "string") {
            code = artifactFiles[resolvedActiveFile];
          }

          if (!code && typeof cfg.url === "string" && cfg.url.trim()) {
            try {
              const fileRes = await fetch(cfg.url);
              if (fileRes.ok) {
                code = await fileRes.text();
              }
            } catch {
              // Ignore fetch failure for external URL
            }
          }

          if (cancelled) return;

          const resolvedTitle =
            titleParam ||
            art.title ||
            (typeof cfg.title === "string" ? cfg.title : "") ||
            (typeof cfg.modelName === "string" ? cfg.modelName : "") ||
            (typeof cfg.projectTitle === "string" ? cfg.projectTitle : "") ||
            `Artifact #${fromArtifact}`;
          const dialect = langParam || inferDialectFromArtifact(art, resolvedTitle);
          if (code) {
            setCurrentCode(code);
          }
          setPayload({
            title: resolvedTitle,
            lang: dialect,
            ...(artifactFiles ? { files: artifactFiles } : {}),
            ...(resolvedActiveFile ? { activeFile: resolvedActiveFile } : {}),
          });
          const editorUrl = buildEditorUrlForArtifact({
            artifactId: fromArtifact,
            viewType: art.view_type,
            viewConfig: cfg,
            code,
            title: resolvedTitle,
            dialect,
          });
          setTargetInfo({
            target: isMultiFileArtifact(art) ? "ide" : "modelscript",
            url: editorUrl,
          });
          postEmbedMessage(location.search, {
            type: "EMBED_LOADED",
            source: "artifact",
            title: resolvedTitle,
            dialect,
          });
        } catch (err) {
          if (cancelled) return;
          const message =
            err instanceof Error && err.message
              ? err.message
              : `Unable to load artifact #${fromArtifact}. You may not have access or the artifact does not exist.`;
          setLoadError({ code: "ARTIFACT_LOAD_FAILED", message });
          postEmbedMessage(location.search, {
            type: "EMBED_ERROR",
            code: "ARTIFACT_LOAD_FAILED",
            message,
            recoverable: true,
          });
        }
      })();
      return () => {
        cancelled = true;
      };
    }

    // 4. Default load (with optional ?lang= or ?title=)
    const detectedLang = langParam || inferDialectFromFilename(titleParam) || "modelica";
    const langInfo = getLanguageInfo(detectedLang);
    if (langParam && langInfo.defaultCode) {
      setCurrentCode(langInfo.defaultCode);
    }
    setPayload((prev) => ({
      ...(prev || { v: 1 }),
      lang: detectedLang,
      ...(titleParam ? { title: titleParam } : {}),
    }));
    setTargetInfo({
      target: "modelscript",
      url: buildSafeEditorLaunchUrl(location.search, payloadHash),
    });
    postEmbedMessage(location.search, {
      type: "EMBED_LOADED",
      source: "default",
      ...(titleParam ? { title: titleParam } : {}),
      dialect: detectedLang,
    });

    return () => {
      cancelled = true;
    };
  }, [location.hash, location.search, editorRetryCount, runtimeEmbedToken]);

  const isMac = typeof navigator !== "undefined" && navigator.platform.toUpperCase().indexOf("MAC") >= 0;
  const searchParams = new URLSearchParams(location.search);
  const showRibbon = searchParams.get("controls") !== "none";
  const readOnlyParam = searchParams.get("readOnly") ?? searchParams.get("readonly");
  const isReadOnly = readOnlyParam === "1" || readOnlyParam === "true";
  const autoResizeParam = searchParams.get("autoResize");
  const isAutoResize = autoResizeParam === "1" || autoResizeParam === "true";
  const singleLangLocked =
    searchParams.get("single") === "1" || searchParams.get("single") === "true" || searchParams.get("lockLang") === "1";
  const resolvedDialect =
    payload?.lang ||
    searchParams.get("lang") ||
    searchParams.get("dialect") ||
    searchParams.get("language") ||
    undefined;

  const editorNode = loadError ? (
    <div
      role="alert"
      data-testid="embed-load-error"
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        gap: 10,
        padding: 20,
        boxSizing: "border-box",
        textAlign: "center",
        backgroundColor: embedTheme === "light" ? "#ffffff" : "var(--ms-bg-canvas, #0d1117)",
        color: embedTheme === "light" ? "#0f172a" : "var(--ms-text-1, #f1f5f9)",
        fontFamily: "var(--font-sans, system-ui, sans-serif)",
      }}
    >
      <div style={{ fontSize: 14, fontWeight: 600 }}>Unable to load embedded model</div>
      <div style={{ fontSize: 12, opacity: 0.85, maxWidth: 440 }}>{loadError.message}</div>
      <button
        type="button"
        onClick={() => {
          setLoadError(null);
          setEditorRetryCount((c) => c + 1);
        }}
        style={{
          padding: "6px 14px",
          borderRadius: 6,
          border: embedTheme === "light" ? "1px solid rgba(3, 105, 161, 0.45)" : "1px solid rgba(56, 189, 248, 0.5)",
          background: embedTheme === "light" ? "rgba(3, 105, 161, 0.1)" : "rgba(56, 189, 248, 0.16)",
          color: "inherit",
          fontSize: 12,
          fontWeight: 600,
          cursor: "pointer",
        }}
      >
        Retry
      </button>
    </div>
  ) : (
    <EmbedErrorBoundary
      onRetry={() => setEditorRetryCount((c) => c + 1)}
      onError={(error) => {
        postEmbedMessage(location.search, {
          type: "EMBED_ERROR",
          code: "EMBED_RENDER_ERROR",
          message: error.message || "Failed to render embedded model.",
          recoverable: true,
        });
      }}
    >
      <ModelScriptEditor
        key={editorRetryCount}
        dataUrl={null}
        initialCode={currentCode}
        projectFiles={payload?.files}
        activeFileName={payload?.activeFile}
        embed={true}
        readOnly={isReadOnly}
        colorMode={embedTheme}
        showParameterRibbon={showRibbon}
        initialDialect={resolvedDialect}
        initialView={payload?.view || searchParams.get("view") || "diagram"}
        initialAnchor={payload?.anchor}
        initialStopTime={simOptions?.stopTime ?? payload?.sim?.stopTime}
        simulateTriggerCount={simulateTriggerCount}
        externalParams={externalParams ?? payload?.params}
        onCodeChange={handleCodeChange}
        onUpdateProjectFile={handleUpdateProjectFile}
        onSelectProjectFile={handleSelectProjectFile}
        onAnchorClick={handleAnchorClick}
        onSimulationStatus={handleSimulationStatus}
      />
    </EmbedErrorBoundary>
  );

  return (
    <EmbedContainer
      ref={containerRef}
      $autoResize={isAutoResize}
      onWheel={handleWheel}
      data-single-lang={singleLangLocked ? resolvedDialect : undefined}
    >
      {editorNode}
      <ScrollHintBadge $visible={showScrollHint} role="status" aria-live="polite">
        {isMac ? "Hold ⌘ to zoom" : "Hold Ctrl to zoom"}
      </ScrollHintBadge>
      <WatermarkPill
        $theme={embedTheme}
        href={targetInfo.url}
        target="_blank"
        rel="noopener noreferrer"
        title={
          targetInfo.target === "ide"
            ? `Open full project in ${brandName} Studio`
            : `Open interactive model in ModelScript Editor`
        }
      >
        <span>{targetInfo.target === "ide" ? `${brandName} Studio 🛠️` : "ModelScript Editor ⚡"}</span>
        <LinkExternalIcon size={12} />
      </WatermarkPill>
    </EmbedContainer>
  );
};

export default EmbedModelScriptEditorPage;
