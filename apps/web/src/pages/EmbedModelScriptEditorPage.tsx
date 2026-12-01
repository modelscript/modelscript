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

const EmbedContainer = styled.div`
  width: 100%;
  height: 100vh;
  height: 100dvh;
  position: relative;
  overflow: hidden;
  background-color: var(--ms-bg-canvas, var(--color-canvas-default));
  --ms-embed-hud-bottom: 44px;
`;

const WatermarkPill = styled.a`
  position: fixed;
  bottom: 12px;
  right: 12px;
  display: flex;
  align-items: center;
  gap: 6px;
  background: rgba(13, 17, 23, 0.85);
  border: 1px solid var(--ms-border-default, var(--color-border-default));
  padding: 4px 10px;
  border-radius: 999px;
  color: var(--color-fg-muted, #8b949e);
  font-size: 11px;
  font-family: var(--font-mono, monospace);
  text-decoration: none;
  backdrop-filter: blur(8px);
  z-index: 100;
  transition: all 0.2s ease;

  &:hover {
    color: var(--color-accent-cyan, #06b6d4);
    border-color: rgba(6, 182, 212, 0.4);
    text-decoration: none;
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
  files?: Record<string, string> | undefined;
  activeFile?: string | undefined;
  isMultiFile?: boolean | undefined;
  artifactId?: string | number | undefined;
}

interface EmbedErrorBoundaryProps {
  children: React.ReactNode;
  onRetry?: (() => void) | undefined;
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
  if (search) {
    const parentOriginParam = new URLSearchParams(search).get("parentOrigin");
    if (parentOriginParam) {
      try {
        const parsed = new URL(parentOriginParam);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return parsed.origin;
        }
      } catch {
        // invalid parentOrigin query param
      }
    }
  }
  if (typeof document !== "undefined" && document.referrer) {
    try {
      const refUrl = new URL(document.referrer);
      if (refUrl.protocol === "http:" || refUrl.protocol === "https:") {
        return refUrl.origin;
      }
    } catch {
      // invalid referrer URL
    }
  }
  return null;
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
    initialLangParam ? getLanguageInfo(initialLangParam).defaultCode : "model Example\n\nend Example;",
  );
  const [targetInfo, setTargetInfo] = useState<{ target: "modelscript" | "ide"; url: string }>({
    target: "modelscript",
    url: `/editor${location.search}${location.hash}`,
  });

  const [payload, setPayload] = useState<EmbedPayload | null>(null);
  const embedTitle =
    payload?.title ||
    initialSearchParams.get("title") ||
    (payload?.lang ? `${payload.lang.toUpperCase()} Simulation` : "Interactive Engineering Model");
  usePageTitle(embedTitle);
  useOembedDiscovery(typeof window !== "undefined" ? window.location.href : undefined, embedTitle);

  const [showScrollHint, setShowScrollHint] = useState<boolean>(false);
  const [simulateTriggerCount, setSimulateTriggerCount] = useState<number>(0);
  const [editorRetryCount, setEditorRetryCount] = useState<number>(0);
  const initialThemeParam = initialSearchParams.get("theme");
  const [embedTheme, setEmbedTheme] = useState<"dark" | "light" | undefined>(
    initialThemeParam === "dark" || initialThemeParam === "light" ? initialThemeParam : undefined,
  );
  const [externalParams, setExternalParams] = useState<Record<string, string | number | boolean> | undefined>(
    undefined,
  );
  const scrollHintTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const codeChangedPostTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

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
    if (themeParam === "dark" || themeParam === "light") {
      setEmbedTheme(themeParam);
      if (typeof document !== "undefined") {
        document.documentElement.setAttribute("data-color-mode", themeParam);
        document.documentElement.setAttribute("data-theme", themeParam);
      }
    }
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
          if (msg.theme === "dark" || msg.theme === "light") {
            setEmbedTheme(msg.theme);
            document.documentElement.setAttribute("data-color-mode", msg.theme);
            document.documentElement.setAttribute("data-theme", msg.theme);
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
        case "TRIGGER_SIMULATE":
          setSimulateTriggerCount((c) => c + 1);
          break;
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
        default:
          break;
      }
    };

    window.addEventListener("message", handleMessage);

    if (targetOrigin && window.parent && window.parent !== window) {
      window.parent.postMessage(
        {
          namespace: "modelscript-embed",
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

  const handleAnchorClick = (anchor: { elementId: string; kind: "component" }) => {
    const targetOrigin = getTargetOrigin(location.search);
    if (targetOrigin && typeof window !== "undefined" && window.parent && window.parent !== window) {
      window.parent.postMessage({ namespace: "modelscript-embed", type: "ANCHOR_CLICKED", anchor }, targetOrigin);
    }
  };

  const handleSimulationStatus = (status: string, data?: unknown) => {
    const targetOrigin = getTargetOrigin(location.search);
    if (targetOrigin && typeof window !== "undefined" && window.parent && window.parent !== window) {
      window.parent.postMessage({ namespace: "modelscript-embed", type: "SIMULATION_STATUS", status }, targetOrigin);
      if (status === "completed" && data) {
        window.parent.postMessage(
          { namespace: "modelscript-embed", type: "SIMULATION_RESULTS", results: data },
          targetOrigin,
        );
      }
    }
  };

  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams(location.search);
    let fromArtifact = params.get("fromArtifact");
    const embedToken = params.get("embed_token");
    const snippetId = params.get("modelscript");
    const sourceParam = params.get("source") ?? params.get("code");
    const langParam = params.get("lang") || params.get("dialect") || params.get("language");
    const titleParam = params.get("title");

    // Support #m=artifact-<id> emitted by oEmbed for social post embeds
    if (!fromArtifact && location.hash) {
      const artifactHashMatch = location.hash.match(/m=artifact-([a-zA-Z0-9_-]+)/);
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
        if (cancelled || !resolved) return;
        setCurrentCode(resolved.code);
        setPayload(resolved);
        setTargetInfo({
          target: "modelscript",
          url: `/editor?modelscript=${encodeURIComponent(snippetId)}`,
        });
      })();
      return () => {
        cancelled = true;
      };
    }

    // 1. Check URL hash (#m=...)
    if (location.hash && location.hash.length > 1 && !location.hash.includes("m=artifact-")) {
      const p = decompressEditorPayload(location.hash);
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
          setTargetInfo({ target: "modelscript", url: `/editor${location.search}${location.hash}` });
        }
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
      return;
    }

    // 3. Check ?fromArtifact=<id> (or #m=artifact-<id>)
    if (fromArtifact) {
      (async () => {
        try {
          const res = await getArtifactView(fromArtifact, embedToken);
          if (cancelled) return;
          const art = (res?.artifactView || res?.artifact_view || res) as ArtifactViewRecord | undefined;
          if (!art) return;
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
        } catch {
          // Ignore error in embed fallback
        }
      })();
      return () => {
        cancelled = true;
      };
    }

    // 4. If only ?lang= or ?title= was passed
    if (langParam || titleParam) {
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
        url: `/editor${location.search}${location.hash}`,
      });
    }

    return () => {
      cancelled = true;
    };
  }, [location.hash, location.search]);

  const isMac = typeof navigator !== "undefined" && navigator.platform.toUpperCase().indexOf("MAC") >= 0;
  const searchParams = new URLSearchParams(location.search);
  const showRibbon = searchParams.get("controls") !== "none";
  const readOnlyParam = searchParams.get("readOnly");
  const isReadOnly = readOnlyParam === "1" || readOnlyParam === "true";
  const singleLangLocked =
    searchParams.get("single") === "1" || searchParams.get("single") === "true" || searchParams.get("lockLang") === "1";
  const resolvedDialect =
    payload?.lang ||
    searchParams.get("lang") ||
    searchParams.get("dialect") ||
    searchParams.get("language") ||
    undefined;

  const editorNode = (
    <EmbedErrorBoundary onRetry={() => setEditorRetryCount((c) => c + 1)}>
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
        simulateTriggerCount={simulateTriggerCount}
        externalParams={externalParams ?? payload?.params}
        onCodeChange={handleCodeChange}
        onUpdateProjectFile={handleUpdateProjectFile}
        onAnchorClick={handleAnchorClick}
        onSimulationStatus={handleSimulationStatus}
      />
    </EmbedErrorBoundary>
  );

  return (
    <EmbedContainer
      ref={containerRef}
      onWheel={handleWheel}
      data-single-lang={singleLangLocked ? resolvedDialect : undefined}
    >
      {editorNode}
      <ScrollHintBadge $visible={showScrollHint} role="status" aria-live="polite">
        {isMac ? "Hold ⌘ to zoom" : "Hold Ctrl to zoom"}
      </ScrollHintBadge>
      <WatermarkPill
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
