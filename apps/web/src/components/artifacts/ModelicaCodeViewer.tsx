// SPDX-License-Identifier: AGPL-3.0-or-later
import Box from "@modelscript/editor/internal/Box";
import { ensureMonacoThemesDefined, getMonacoThemeName } from "@modelscript/editor/internal/monaco-theme";
import Spinner from "@modelscript/editor/internal/Spinner";
import { compressEditorPayload } from "@modelscript/editor/workbench/util/permalink";
import { CheckIcon, CodeIcon, CopyIcon, GraphIcon, StackIcon, WorkflowIcon } from "@primer/octicons-react";
import { Button, Text } from "@primer/react";
import React, { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import styled from "styled-components";
import { useTheme } from "../../theme";
import { DraftingTriangleIcon } from "../icons";
import { CompactTabStrip, FloatingToolBtn, FloatingTools, FooterTabs, useHasFooterSlot } from "./card/CardFooterSlot";
import { highlightPolyglotLine, InteractiveSvgStage, sanitizeSvgMarkup } from "./PolyglotArtifactViewer";

const MonacoEditor = React.lazy(() => import("@monaco-editor/react"));
const ModelScriptEditor = React.lazy(() => import("@modelscript/editor/workbench/ModelScriptEditor"));

export interface ModelicaCodeViewConfig {
  code?: string | undefined;
  content?: string | undefined;
  url?: string | undefined;
  model?: string | undefined;
  title?: string | undefined;
  dialect?: string | undefined;
  svg?: string | undefined;
  standalone?: boolean | undefined;
  artifactId?: string | number | undefined;
  [key: string]: unknown;
}

interface ModelicaCodeViewerProps {
  viewConfig?: ModelicaCodeViewConfig | null | undefined;
  isFullScreen?: boolean | undefined;
}

type CodeViewerTab = "code" | "diagram" | "simulate" | "3d" | "split";

const Wrapper = styled.div<{ $isFullScreen?: boolean | undefined }>`
  position: relative;
  width: 100%;
  height: ${(props) => (props.$isFullScreen ? "100%" : "360px")};
  background: var(--color-canvas-default);
  border: ${(props) => (props.$isFullScreen ? "none" : "1px solid var(--color-border-default)")};
  border-radius: ${(props) => (props.$isFullScreen ? "0" : "8px")};
  display: flex;
  flex-direction: column;
  overflow: hidden;
`;

const Toolbar = styled.div`
  height: 40px;
  min-height: 40px;
  background: var(--color-canvas-subtle);
  border-bottom: 1px solid var(--color-border-default);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
`;

const ModelicaCodeViewer: React.FC<ModelicaCodeViewerProps> = ({ viewConfig, isFullScreen }) => {
  const navigate = useNavigate();
  const { theme } = useTheme();
  const isDark = theme === "dark";
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [viewMode, setViewMode] = useState<CodeViewerTab>("code");
  const [isInteractiveDiagram, setIsInteractiveDiagram] = useState(false);
  const [fetchedCode, setFetchedCode] = useState<string | null>(null);
  const [isFetchingCode, setIsFetchingCode] = useState(false);

  const inlineCode = viewConfig?.code || viewConfig?.content || "";
  useEffect(() => {
    if (!inlineCode && viewConfig?.url) {
      const controller = new AbortController();
      setIsFetchingCode(true);
      fetch(viewConfig.url, { signal: controller.signal })
        .then((r) => (r.ok ? r.text() : ""))
        .then((txt) => {
          if (txt && !controller.signal.aborted) {
            setFetchedCode(txt);
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!controller.signal.aborted) {
            setIsFetchingCode(false);
          }
        });
      return () => controller.abort();
    }
    setIsFetchingCode(false);
    return undefined;
  }, [inlineCode, viewConfig?.url]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  const safeModelIdent = useMemo(() => {
    const raw = String(viewConfig?.model || "Model")
      .replace(/\.mo$/i, "")
      .replace(/[^A-Za-z0-9_]/g, "_")
      .replace(/^_+/, "");
    if (!raw) return "Model";
    return /^[0-9]/.test(raw) ? `M_${raw}` : raw;
  }, [viewConfig?.model]);

  const code = inlineCode || fetchedCode || `model ${safeModelIdent}\n  // Modelica source\nend ${safeModelIdent};`;

  useEffect(() => {
    if (!isFetchingCode && typeof window !== "undefined") {
      window.__ARTIFACT_READY = true;
    }
  }, [isFetchingCode, code]);

  const title = viewConfig?.title || (viewConfig?.model ? `${viewConfig.model}.mo` : "Modelica Source");
  const dialect = viewConfig?.dialect || "modelica";
  const pregenSvg = typeof viewConfig?.svg === "string" ? viewConfig.svg : "";

  const svgMarkup = useMemo(() => {
    if (pregenSvg) {
      return sanitizeSvgMarkup(pregenSvg, { isFullScreen, isDark });
    }
    return "";
  }, [pregenSvg, isFullScreen, isDark]);

  const handleCopy = () => {
    navigator.clipboard.writeText(code);
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
  };

  const codeLines = useMemo(() => code.split(/\r?\n/), [code]);
  const hasFooter = useHasFooterSlot();

  const usesModelScriptRuntime =
    viewMode === "simulate" ||
    viewMode === "3d" ||
    viewMode === "split" ||
    (viewMode === "diagram" && (!svgMarkup || isInteractiveDiagram || isFullScreen));

  const [hasActivatedModelScript, setHasActivatedModelScript] = useState(usesModelScriptRuntime);
  useEffect(() => {
    if (usesModelScriptRuntime) {
      setHasActivatedModelScript(true);
    }
  }, [usesModelScriptRuntime]);

  const modelscriptInitialView =
    viewMode === "simulate"
      ? "simulation"
      : viewMode === "3d"
        ? "3d"
        : viewMode === "split"
          ? "split-columns"
          : "diagram";

  const footerTabItems = useMemo(() => {
    const base = [
      { id: "code", label: "Code", icon: <CodeIcon size={14} /> },
      { id: "diagram", label: "Diagram", icon: <WorkflowIcon size={14} /> },
      { id: "simulate", label: "Simulate", icon: <GraphIcon size={14} /> },
      { id: "3d", label: "3D", icon: <StackIcon size={14} /> },
    ];
    if (isFullScreen) {
      base.push({ id: "split", label: "Split", icon: <WorkflowIcon size={14} /> });
    }
    return base;
  }, [isFullScreen]);

  return (
    <Wrapper $isFullScreen={isFullScreen}>
      {hasFooter && !isFullScreen ? (
        <>
          <FooterTabs>
            <CompactTabStrip
              ariaLabel="Modelica viewer mode"
              active={viewMode}
              onChange={(id) => setViewMode(id as typeof viewMode)}
              tabs={footerTabItems}
            />
          </FooterTabs>
          <FloatingTools>
            {viewMode === "diagram" && svgMarkup && !isInteractiveDiagram && (
              <FloatingToolBtn
                type="button"
                title="Open interactive canvas"
                onClick={() => setIsInteractiveDiagram(true)}
              >
                Interactive
              </FloatingToolBtn>
            )}
            <FloatingToolBtn
              type="button"
              $success={copied}
              title={copied ? "Copied" : "Copy source"}
              aria-label="Copy source"
              onClick={handleCopy}
            >
              {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
            </FloatingToolBtn>
          </FloatingTools>
        </>
      ) : (
        <Toolbar>
          <Box display="flex" alignItems="center" gap={2}>
            {!isFullScreen && (
              <>
                <CodeIcon size={16} fill="var(--color-accent-fg)" />
                <Text style={{ fontWeight: "bold", fontSize: "13px", color: "var(--color-text-primary)" }}>
                  {title}
                </Text>
              </>
            )}
            <Box
              display="flex"
              bg="var(--color-canvas-default)"
              borderRadius="6px"
              p="2px"
              border="1px solid var(--color-border-default)"
              role="tablist"
              aria-label="Modelica viewer mode"
            >
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "code"}
                onClick={() => setViewMode("code")}
                style={{
                  background: viewMode === "code" ? "rgba(6, 182, 212, 0.2)" : "transparent",
                  color: viewMode === "code" ? "var(--ms-accent-cyan)" : "var(--color-fg-muted)",
                  border: "none",
                  borderRadius: "4px",
                  padding: "2px 8px",
                  fontSize: "11px",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                }}
              >
                <CodeIcon size={12} /> Code
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "diagram"}
                onClick={() => setViewMode("diagram")}
                style={{
                  background: viewMode === "diagram" ? "rgba(6, 182, 212, 0.2)" : "transparent",
                  color: viewMode === "diagram" ? "var(--ms-accent-cyan)" : "var(--color-fg-muted)",
                  border: "none",
                  borderRadius: "4px",
                  padding: "2px 8px",
                  fontSize: "11px",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                }}
              >
                <WorkflowIcon size={12} /> Diagram
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "simulate"}
                onClick={() => setViewMode("simulate")}
                style={{
                  background: viewMode === "simulate" ? "rgba(6, 182, 212, 0.2)" : "transparent",
                  color: viewMode === "simulate" ? "var(--ms-accent-cyan)" : "var(--color-fg-muted)",
                  border: "none",
                  borderRadius: "4px",
                  padding: "2px 8px",
                  fontSize: "11px",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                }}
              >
                <GraphIcon size={12} /> Simulate
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "3d"}
                onClick={() => setViewMode("3d")}
                style={{
                  background: viewMode === "3d" ? "rgba(6, 182, 212, 0.2)" : "transparent",
                  color: viewMode === "3d" ? "var(--ms-accent-cyan)" : "var(--color-fg-muted)",
                  border: "none",
                  borderRadius: "4px",
                  padding: "2px 8px",
                  fontSize: "11px",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                }}
              >
                <StackIcon size={12} /> 3D
              </button>
              {isFullScreen && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={viewMode === "split"}
                  onClick={() => setViewMode("split")}
                  style={{
                    background: viewMode === "split" ? "rgba(6, 182, 212, 0.2)" : "transparent",
                    color: viewMode === "split" ? "var(--ms-accent-cyan)" : "var(--color-fg-muted)",
                    border: "none",
                    borderRadius: "4px",
                    padding: "2px 8px",
                    fontSize: "11px",
                    fontWeight: 600,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                  }}
                >
                  Split
                </button>
              )}
            </Box>
          </Box>
          <Box display="flex" alignItems="center" gap={2}>
            {viewMode === "diagram" && svgMarkup && !isInteractiveDiagram && !isFullScreen && (
              <Button size="small" onClick={() => setIsInteractiveDiagram(true)}>
                Interactive Canvas
              </Button>
            )}
            <Button size="small" leadingVisual={copied ? CheckIcon : CopyIcon} onClick={handleCopy}>
              {copied ? "Copied" : "Copy"}
            </Button>
            {Boolean(viewConfig?.standalone) && !isFullScreen && (
              <Button
                size="small"
                variant="primary"
                leadingVisual={DraftingTriangleIcon}
                onClick={() => {
                  const hash = compressEditorPayload({
                    v: 1,
                    lang: dialect,
                    code,
                    title,
                  });
                  const fromArtifact = viewConfig?.artifactId ? `?fromArtifact=${viewConfig.artifactId}` : "";
                  navigate(`/editor${fromArtifact}#m=${hash}`);
                }}
              >
                Open in ModelScript
              </Button>
            )}
          </Box>
        </Toolbar>
      )}

      <Box flex={1} style={{ minHeight: "220px", height: "100%", overflow: "auto", position: "relative" }}>
        {hasActivatedModelScript && (
          <div
            style={{
              width: "100%",
              height: "100%",
              display: usesModelScriptRuntime ? "block" : "none",
            }}
          >
            {isFetchingCode && !inlineCode && !fetchedCode ? (
              <Box display="flex" alignItems="center" justifyContent="center" height="100%" gap={2}>
                <Spinner size="small" />
                <Text fontSize="12px" color="var(--color-fg-muted)">
                  Loading model source…
                </Text>
              </Box>
            ) : (
              <Suspense
                fallback={
                  <Box display="flex" alignItems="center" justifyContent="center" height="100%" gap={2}>
                    <Spinner size="small" />
                    <Text fontSize="12px" color="var(--color-fg-muted)">
                      Initializing interactive runtime…
                    </Text>
                  </Box>
                }
              >
                <ModelScriptEditor
                  dataUrl={null}
                  initialCode={code}
                  embed={true}
                  initialDialect={dialect}
                  initialView={modelscriptInitialView}
                  simulateTriggerCount={viewMode === "simulate" || viewMode === "3d" ? 1 : undefined}
                  showParameterRibbon={true}
                  hideFloatingDock={true}
                  hideCenterFloatingToolbar={!isFullScreen}
                />
              </Suspense>
            )}
          </div>
        )}
        {!usesModelScriptRuntime &&
          (viewMode === "diagram" && svgMarkup ? (
            <InteractiveSvgStage svgMarkup={svgMarkup} isFullScreen={isFullScreen} />
          ) : !isFullScreen ? (
            <Box
              py={2}
              height="100%"
              overflow="auto"
              bg="var(--color-canvas-default)"
              style={{
                fontFamily: '"JetBrains Mono", "Fira Code", var(--font-mono, monospace)',
                fontSize: "12px",
                lineHeight: 1.55,
              }}
            >
              {codeLines.map((line, idx) => (
                <div key={idx} style={{ display: "flex", padding: "0 14px" }}>
                  <span
                    style={{
                      userSelect: "none",
                      width: "36px",
                      minWidth: "36px",
                      textAlign: "right",
                      paddingRight: "12px",
                      color: "var(--color-fg-subtle)",
                      fontSize: "11px",
                    }}
                  >
                    {idx + 1}
                  </span>
                  <span style={{ whiteSpace: "pre", color: "var(--color-fg-default)" }}>
                    {highlightPolyglotLine(line, dialect)}
                  </span>
                </div>
              ))}
            </Box>
          ) : (
            <Suspense
              fallback={
                <Box display="flex" alignItems="center" justifyContent="center" height="100%">
                  <Spinner size="small" />
                </Box>
              }
            >
              <MonacoEditor
                height="100%"
                language="modelica"
                theme={getMonacoThemeName(isDark ? "dark" : "light")}
                beforeMount={ensureMonacoThemesDefined}
                value={code}
                options={{
                  readOnly: true,
                  minimap: { enabled: false },
                  lineNumbers: "on",
                  scrollBeyondLastLine: false,
                  fontSize: 13,
                  wordWrap: "on",
                  padding: { top: 12, bottom: 12 },
                  automaticLayout: true,
                  tabSize: 2,
                }}
              />
            </Suspense>
          ))}
      </Box>
    </Wrapper>
  );
};

export default ModelicaCodeViewer;
