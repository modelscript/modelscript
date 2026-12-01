// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import Spinner from "@modelscript/editor/internal/Spinner";
import { CheckIcon, CodeIcon, CopyIcon, DownloadIcon, GraphIcon, SyncIcon } from "@primer/octicons-react";
import { Button, IconButton, Text } from "@primer/react";
import DOMPurify from "dompurify";
import mermaid from "mermaid";
import React, { useEffect, useRef, useState } from "react";
import styled from "styled-components";
import { useTheme } from "../../theme";
import { getErrorMessage } from "../../util/error";
import { useWheelZoom, ZoomHintBadge } from "./useArtifactZoom";

export interface MermaidViewConfig {
  code?: string | undefined;
  codeUrl?: string | undefined;
  title?: string | undefined;
  [key: string]: unknown;
}

interface MermaidViewerProps {
  viewConfig?: MermaidViewConfig | null | undefined;
  isFullScreen?: boolean | undefined;
}

const Wrapper = styled.div<{ $isFullScreen?: boolean | undefined }>`
  width: 100%;
  height: ${(props) => (props.$isFullScreen ? "100%" : "440px")};
  background: var(--color-canvas-default, #0d1117);
  border: ${(props) => (props.$isFullScreen ? "none" : "1px solid var(--color-border-default, #30363d)")};
  border-radius: ${(props) => (props.$isFullScreen ? "0" : "8px")};
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: relative;
`;

const Toolbar = styled.div`
  height: 42px;
  min-height: 42px;
  background: var(--surface-hud, rgba(14, 20, 36, 0.7));
  border-bottom: 1px solid var(--color-border-default, #30363d);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
  gap: 8px;
  backdrop-filter: blur(12px);
  -webkit-backdrop-filter: blur(12px);
  z-index: 10;
`;

const Badge = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  font-family: var(--font-mono, monospace);
  padding: 2px 7px;
  border-radius: 4px;
  background: rgba(6, 182, 212, 0.12);
  color: var(--color-accent-cyan, #06b6d4);
  border: 1px solid rgba(6, 182, 212, 0.25);
  font-weight: 600;
`;

const ZoomBadge = styled.span`
  font-size: 11px;
  font-family: var(--font-mono, monospace);
  color: var(--color-fg-muted, #8b949e);
  background: var(--color-canvas-subtle, rgba(255, 255, 255, 0.05));
  padding: 2px 6px;
  border-radius: 4px;
`;

const CanvasViewport = styled.div<{ $isDragging: boolean }>`
  flex: 1;
  width: 100%;
  height: 100%;
  overflow: hidden;
  position: relative;
  background: var(--color-canvas-default, #0d1117);
  cursor: ${(props) => (props.$isDragging ? "grabbing" : "grab")};
  user-select: none;
`;

const SvgTransformLayer = styled.div<{ $zoom: number; $panX: number; $panY: number }>`
  width: 100%;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  transform: translate(${(props) => props.$panX}px, ${(props) => props.$panY}px) scale(${(props) => props.$zoom});
  transform-origin: center center;
  transition: ${(props) =>
    props.$zoom === 1 && props.$panX === 0 && props.$panY === 0 ? "transform 0.2s ease" : "none"};

  svg {
    max-width: 95%;
    max-height: 95%;
    height: auto;
    filter: drop-shadow(0 4px 12px rgba(0, 0, 0, 0.35));
  }
`;

const MermaidViewer: React.FC<MermaidViewerProps> = ({ viewConfig, isFullScreen }) => {
  const { theme } = useTheme();
  const containerRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);

  const [code, setCode] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [svgString, setSvgString] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showCode, setShowCode] = useState(false);

  // Pan & Zoom State
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const dragStartRef = useRef({ x: 0, y: 0 });
  const panStartRef = useRef({ x: 0, y: 0 });

  const { showHint } = useWheelZoom({
    containerRef: viewportRef,
    zoom,
    setZoom,
    pan,
    setPan,
    isFullScreen,
    minZoom: 0.3,
    maxZoom: 4.0,
  });

  const [copiedSvg, setCopiedSvg] = useState(false);
  const [copiedCode, setCopiedCode] = useState(false);

  const title = viewConfig?.title || "Architecture Diagram";

  useEffect(() => {
    let cancelled = false;
    const abortController = new AbortController();
    setError(null);
    setSvgString(null);

    async function fetchCode() {
      if (viewConfig?.codeUrl) {
        setLoading(true);
        try {
          const res = await fetch(viewConfig.codeUrl, { signal: abortController.signal });
          if (!res.ok) throw new Error(`HTTP ${res.status}: Failed to fetch Mermaid code`);
          const text = await res.text();
          if (!cancelled && !abortController.signal.aborted) {
            setCode(text);
          }
        } catch (err: unknown) {
          const isAbort = err instanceof Error && err.name === "AbortError";
          if (!cancelled && !abortController.signal.aborted && !isAbort) {
            setError(getErrorMessage(err, "Failed to fetch Mermaid code"));
          }
        } finally {
          if (!cancelled && !abortController.signal.aborted) {
            setLoading(false);
          }
        }
      } else if (viewConfig?.code) {
        setLoading(false);
        setCode(viewConfig.code);
      } else {
        setLoading(false);
        setCode(null);
      }
    }

    void fetchCode();

    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [viewConfig]);

  useEffect(() => {
    if (!code) return;

    let cancelled = false;
    const isDark = theme === "dark";

    mermaid.initialize({
      startOnLoad: false,
      theme: isDark ? "dark" : "default",
      themeVariables: isDark
        ? {
            darkMode: true,
            background: "transparent",
            primaryColor: "#1e293b",
            primaryBorderColor: "#38bdf8",
            primaryTextColor: "#f1f5f9",
            lineColor: "#64748b",
            secondaryColor: "#0f172a",
            tertiaryColor: "#1e293b",
            mainBkg: "#161b22",
            nodeBorder: "#38bdf8",
            clusterBkg: "#0d1117",
            clusterBorder: "#30363d",
            titleColor: "#f1f5f9",
            edgeLabelBackground: "#161b22",
          }
        : {
            darkMode: false,
            background: "transparent",
            primaryColor: "#f8fafc",
            primaryBorderColor: "#0284c7",
            primaryTextColor: "#0f172a",
            lineColor: "#475569",
            secondaryColor: "#f1f5f9",
            tertiaryColor: "#e2e8f0",
            mainBkg: "#ffffff",
            nodeBorder: "#0284c7",
            clusterBkg: "#f8fafc",
            clusterBorder: "#cbd5e1",
            titleColor: "#0f172a",
            edgeLabelBackground: "#ffffff",
          },
      securityLevel: "strict",
    });

    const cleanupOrphanedNode = (renderId: string) => {
      if (typeof document !== "undefined") {
        document.getElementById(renderId)?.remove();
        document.getElementById(`d${renderId}`)?.remove();
      }
    };

    const renderMermaid = async () => {
      const id = `mermaid-${Math.random().toString(36).substring(2, 9)}`;
      try {
        setError(null);
        const { svg } = await mermaid.render(id, code);
        if (cancelled) {
          cleanupOrphanedNode(id);
          return;
        }
        const cleanSvg = DOMPurify.sanitize(svg, {
          USE_PROFILES: { svg: true, svgFilters: true, html: true },
          ADD_TAGS: ["foreignObject", "div", "span", "p", "br", "b", "i", "strong", "em", "style"],
          ADD_ATTR: ["style", "class", "id", "xmlns"],
        });
        setSvgString(cleanSvg);
        if (typeof window !== "undefined") {
          window.__ARTIFACT_READY = true;
        }
      } catch (err: unknown) {
        cleanupOrphanedNode(id);
        if (cancelled) return;
        console.error("Mermaid rendering failed:", err);
        setError(getErrorMessage(err, "Failed to render Mermaid diagram"));
        if (typeof window !== "undefined") {
          window.__ARTIFACT_READY = true;
        }
      }
    };

    void renderMermaid();

    return () => {
      cancelled = true;
    };
  }, [code, theme]);

  // Pan / Drag Handlers
  const isDraggingRef = useRef(false);
  const cleanupDragListenersRef = useRef<(() => void) | null>(null);

  const endDrag = React.useCallback(() => {
    isDraggingRef.current = false;
    setIsDragging(false);
    if (cleanupDragListenersRef.current) {
      cleanupDragListenersRef.current();
      cleanupDragListenersRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (cleanupDragListenersRef.current) {
        cleanupDragListenersRef.current();
        cleanupDragListenersRef.current = null;
      }
    };
  }, []);

  const handleMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return; // Left mouse button only
    if ((e.target as HTMLElement | null)?.closest("button, a, input, select, textarea, [role='button']")) return;
    e.preventDefault();
    if (cleanupDragListenersRef.current) {
      cleanupDragListenersRef.current();
      cleanupDragListenersRef.current = null;
    }
    isDraggingRef.current = true;
    setIsDragging(true);
    dragStartRef.current = { x: e.clientX, y: e.clientY };
    panStartRef.current = { ...pan };

    const handleWindowMouseMove = (ev: MouseEvent) => {
      if (!isDraggingRef.current) return;
      if (typeof ev.buttons === "number" && (ev.buttons & 1) === 0) {
        endDrag();
        return;
      }
      const dx = ev.clientX - dragStartRef.current.x;
      const dy = ev.clientY - dragStartRef.current.y;
      setPan({
        x: panStartRef.current.x + dx,
        y: panStartRef.current.y + dy,
      });
    };

    const handleWindowMouseUp = () => {
      endDrag();
    };

    window.addEventListener("mousemove", handleWindowMouseMove);
    window.addEventListener("mouseup", handleWindowMouseUp);
    window.addEventListener("pointerup", handleWindowMouseUp);
    window.addEventListener("pointercancel", handleWindowMouseUp);
    window.addEventListener("blur", handleWindowMouseUp);
    window.addEventListener("dragend", handleWindowMouseUp);

    cleanupDragListenersRef.current = () => {
      window.removeEventListener("mousemove", handleWindowMouseMove);
      window.removeEventListener("mouseup", handleWindowMouseUp);
      window.removeEventListener("pointerup", handleWindowMouseUp);
      window.removeEventListener("pointercancel", handleWindowMouseUp);
      window.removeEventListener("blur", handleWindowMouseUp);
      window.removeEventListener("dragend", handleWindowMouseUp);
    };
  };

  const handleMouseUp = () => {
    endDrag();
  };

  const handleResetZoom = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  const handleCopySvg = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!svgString) return;
    navigator.clipboard.writeText(svgString);
    setCopiedSvg(true);
    setTimeout(() => setCopiedSvg(false), 2000);
  };

  const handleCopyCode = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!code) return;
    navigator.clipboard.writeText(code);
    setCopiedCode(true);
    setTimeout(() => setCopiedCode(false), 2000);
  };

  const handleDownloadSvg = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (!svgString) return;
    const blob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.setAttribute("download", `${title.replace(/\s+/g, "_").toLowerCase()}.svg`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  if (!viewConfig || (!viewConfig.code && !viewConfig.codeUrl)) {
    return (
      <Box p={3} backgroundColor="var(--color-canvas-subtle)" borderRadius="6px">
        <Text color="var(--color-danger-fg)">Invalid Mermaid configuration: no code or codeUrl provided.</Text>
      </Box>
    );
  }

  return (
    <Wrapper $isFullScreen={isFullScreen}>
      <Toolbar>
        <Box display="flex" alignItems="center" gap={2} overflow="hidden">
          <Badge>
            <GraphIcon size={13} />
            MERMAID
          </Badge>
          <Text
            fontWeight="bold"
            fontSize="12.5px"
            color="var(--color-fg-default)"
            style={{ textOverflow: "ellipsis", overflow: "hidden", whiteSpace: "nowrap" }}
          >
            {title}
          </Text>
          <ZoomBadge>{Math.round(zoom * 100)}%</ZoomBadge>
        </Box>

        <Box display="flex" alignItems="center" gap={1}>
          <Button
            size="small"
            onClick={() => setZoom((z) => Math.max(0.3, z * 0.85))}
            title="Zoom Out"
            style={{ padding: "3px 8px" }}
          >
            −
          </Button>
          <Button
            size="small"
            onClick={() => setZoom((z) => Math.min(4.0, z * 1.15))}
            title="Zoom In"
            style={{ padding: "3px 8px" }}
          >
            +
          </Button>
          {(zoom !== 1 || pan.x !== 0 || pan.y !== 0) && (
            <IconButton
              size="small"
              icon={SyncIcon}
              aria-label="Reset View"
              title="Reset Zoom & Pan"
              onClick={handleResetZoom}
            />
          )}
          <Button
            size="small"
            variant={showCode ? "primary" : "default"}
            leadingVisual={CodeIcon}
            onClick={() => setShowCode((s) => !s)}
            title="Toggle Mermaid source view"
          >
            Source
          </Button>
          <Button
            size="small"
            leadingVisual={copiedSvg ? CheckIcon : CopyIcon}
            onClick={handleCopySvg}
            title="Copy SVG XML to clipboard"
          >
            {copiedSvg ? "Copied" : "SVG"}
          </Button>
          <Button
            size="small"
            leadingVisual={copiedCode ? CheckIcon : CopyIcon}
            onClick={handleCopyCode}
            title="Copy Mermaid source syntax"
          >
            {copiedCode ? "Copied" : "Code"}
          </Button>
          <IconButton
            size="small"
            icon={DownloadIcon}
            aria-label="Download SVG"
            title="Download SVG file"
            onClick={handleDownloadSvg}
          />
        </Box>
      </Toolbar>

      {loading ? (
        <Box flex={1} display="flex" alignItems="center" justifyContent="center" p={4}>
          <Spinner size="medium" />
        </Box>
      ) : error ? (
        <Box p={4} display="flex" flexDirection="column" gap={3} bg="var(--color-canvas-subtle)" flex={1}>
          <Box p={3} bg="rgba(239, 68, 68, 0.1)" border="1px solid rgba(239, 68, 68, 0.3)" borderRadius="6px">
            <Text color="var(--color-danger-fg)" fontWeight="bold" fontSize="13px">
              Mermaid Parsing Error:
            </Text>
            <Text color="var(--color-fg-muted)" fontSize="12px" display="block" mt={1}>
              {error}
            </Text>
          </Box>
          <Box>
            <Button size="small" onClick={() => setShowCode(!showCode)}>
              {showCode ? "Hide Source Code" : "Show Mermaid Source"}
            </Button>
            {showCode && code && (
              <Box mt={2} p={3} bg="var(--color-canvas-default)" borderRadius="6px" overflow="auto" maxHeight="200px">
                <pre
                  style={{
                    margin: 0,
                    fontFamily: "var(--font-mono)",
                    fontSize: "11.5px",
                    color: "var(--color-fg-default)",
                  }}
                >
                  {code}
                </pre>
              </Box>
            )}
          </Box>
        </Box>
      ) : showCode && code ? (
        <Box p={3} bg="var(--color-canvas-subtle)" flex={1} overflow="auto">
          <pre
            style={{
              margin: 0,
              fontFamily: "var(--font-mono, monospace)",
              fontSize: "12px",
              color: "var(--color-fg-default)",
              whiteSpace: "pre-wrap",
            }}
          >
            {code}
          </pre>
        </Box>
      ) : (
        <CanvasViewport
          ref={viewportRef}
          $isDragging={isDragging}
          onMouseDown={handleMouseDown}
          onMouseUp={handleMouseUp}
          onDragStart={(e) => e.preventDefault()}
        >
          <SvgTransformLayer $zoom={zoom} $panX={pan.x} $panY={pan.y}>
            <div
              ref={containerRef}
              style={{ width: "100%", height: "100%", display: "flex", justifyContent: "center", alignItems: "center" }}
              dangerouslySetInnerHTML={svgString ? { __html: svgString } : undefined}
            />
          </SvgTransformLayer>
          <ZoomHintBadge show={showHint && !isFullScreen} label="💡 Hold ⌘/Ctrl to zoom diagram" />
        </CanvasViewport>
      )}
    </Wrapper>
  );
};

export default MermaidViewer;
