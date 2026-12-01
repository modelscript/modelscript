// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { parseModelicaParameters } from "@modelscript/editor/internal/modelica-params";
import Spinner from "@modelscript/editor/internal/Spinner";
import { extractModelsFromCanvasDocument, type RotundaModelEntry } from "@modelscript/rotunda/types.js";
import React, { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import styled from "styled-components";
import { getArtifactView } from "../../api";
import { useFeatureFlag } from "../../FeatureFlagContext";
import { useTheme } from "../../theme";
import { buildEditorUrlForArtifact, isEditableCodeOrModelArtifact } from "../../util/editor-routing";
import { safeJsonParse } from "../../util/json";
import { cacheArtifact, getCachedArtifact } from "../../util/offline-storage";
import ArtifactPlaceholder from "./ArtifactPlaceholder";
import {
  type ArtifactViewCardProps,
  CardFooter,
  getViewerExpectedHeight,
  resolvePlaceholder,
  resolveThumbnailUrls,
  StudioHeader,
  StudioInspectorSidebar,
  ViewerDispatcher,
} from "./card";
import { CardFooterSlotDisabled, CardFooterSlotProvider } from "./card/CardFooterSlot";
import {
  buildArtifactRotundaDocument,
  parseRotundaEnvironmentId,
  resolveDefaultArtifactEnvironment,
} from "./rotunda-board-adapter";
import { buildLiveArtifactRotundaRenderer, useArtifactRotundaGeometry } from "./RotundaGeometryBridge";

const ArtifactDiffModal = React.lazy(() => import("./ArtifactDiffModal"));
const CloudSimulationModal = React.lazy(() => import("../cloud-sim/CloudSimulationModal"));
const EngineeringRotundaLazy = React.lazy(() => import("@modelscript/rotunda/EngineeringRotunda.js"));

const FullScreenBackdrop = styled.div`
  position: fixed;
  inset: 0;
  background-color: rgba(0, 0, 0, 0.72);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  z-index: 9999;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px 40px;
  box-sizing: border-box;

  @media (max-width: 768px) {
    padding: 16px 12px;
  }
`;

const FullScreenContainer = styled.div`
  width: 100%;
  max-width: 1400px;
  height: 100%;
  max-height: calc(100vh - 48px);
  background-color: var(--color-canvas-default, #090d16);
  border: 1px solid var(--color-border-default, #30363d);
  border-radius: 14px;
  box-shadow:
    0 24px 64px rgba(0, 0, 0, 0.65),
    0 0 0 1px rgba(255, 255, 255, 0.08);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  position: relative;

  @media (max-width: 768px) {
    max-height: calc(100vh - 32px);
    border-radius: 10px;
  }
`;

export const ArtifactViewCard: React.FC<ArtifactViewCardProps> = ({
  artifactId,
  initialArtifactView,
  forkedFromId,
  figureNumber,
  caption,
  onPinCreated,
  onThreadNodeSelected,
  isFullScreen: propIsFullScreen,
  onFullScreenChange: propOnFullScreenChange,
}) => {
  const validArtifactId =
    artifactId !== null && artifactId !== undefined && String(artifactId).trim() !== "" && String(artifactId) !== "0"
      ? String(artifactId)
      : null;
  const normalizedInitialArtifactView = (initialArtifactView ?? null) as import("./card").ArtifactCardRecord | null;
  const [artifact, setArtifact] = useState<import("./card").ArtifactCardRecord | null>(normalizedInitialArtifactView);
  const [loading, setLoading] = useState(Boolean(!initialArtifactView && validArtifactId));
  const [isLoaded] = useState(true);
  const [internalFullScreen, setInternalFullScreen] = useState(false);
  const isFullScreen = propIsFullScreen !== undefined ? propIsFullScreen : internalFullScreen;
  const setIsFullScreen = useCallback(
    (action: boolean | ((prev: boolean) => boolean)) => {
      const next = typeof action === "function" ? action(isFullScreen) : action;
      setInternalFullScreen(next);
      propOnFullScreenChange?.(next);
    },
    [isFullScreen, propOnFullScreenChange],
  );
  const [isStudioSidebarOpen, setIsStudioSidebarOpen] = useState(false);
  const [isVrRotundaMode, setIsVrRotundaMode] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [isDiffOpen, setIsDiffOpen] = useState(false);
  const [isHpcModalOpen, setIsHpcModalOpen] = useState(false);
  const hasCloudSolverFlag = useFeatureFlag("cae_cloud_solver");
  const hasVrRotunda = useFeatureFlag("vr_rotunda");
  const { theme } = useTheme();
  const isDark = theme === "dark";
  const navigate = useNavigate();

  useEffect(() => {
    if (!isFullScreen || !hasVrRotunda) {
      setIsVrRotundaMode(false);
    }
  }, [isFullScreen, hasVrRotunda]);

  const viewConfig: import("./card").ArtifactViewConfig = useMemo(
    () => ({
      ...(artifact?.title ? { title: artifact.title } : {}),
      ...(artifact?.thumbnail_url ? { thumbnail_url: artifact.thumbnail_url } : {}),
      ...safeJsonParse<Record<string, unknown>>(artifact?.view_config, {}),
      artifactId,
    }),
    [artifact, artifactId],
  );

  const rotundaDocument = useMemo(() => {
    if (!isVrRotundaMode || !artifact) return null;
    return buildArtifactRotundaDocument({
      title: artifact?.title || artifact?.name || viewConfig?.title,
      viewType: artifact?.view_type,
      viewConfig,
      artifactId,
    });
  }, [isVrRotundaMode, artifact, viewConfig, artifactId]);

  const geometryBridgeKey =
    validArtifactId ?? (typeof viewConfig?.url === "string" && viewConfig.url.trim() ? viewConfig.url.trim() : null);

  const liveRotundaGeometry = useArtifactRotundaGeometry(isVrRotundaMode ? geometryBridgeKey : null);

  const rotundaModels = useMemo<readonly RotundaModelEntry[] | undefined>(() => {
    if (!rotundaDocument) return undefined;
    const baseModels = extractModelsFromCanvasDocument(rotundaDocument);
    if (!liveRotundaGeometry || baseModels.length === 0) return baseModels;
    const primary = baseModels[0]!;
    return [
      {
        ...primary,
        renderCustomContent: buildLiveArtifactRotundaRenderer(liveRotundaGeometry),
      },
      ...baseModels.slice(1),
    ];
  }, [rotundaDocument, liveRotundaGeometry]);

  const handleCopyLink = useCallback(() => {
    const permalink = `${window.location.origin}/render-artifact/${artifactId}`;
    navigator.clipboard.writeText(permalink);
    setCopiedLink(true);
    setTimeout(() => setCopiedLink(false), 2000);
  }, [artifactId]);

  useEffect(() => {
    if (!isFullScreen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      const isEditable =
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        target?.isContentEditable ||
        Boolean(target?.closest(".monaco-editor, [contenteditable='true'], input, textarea, select"));

      if (e.key === "Escape") {
        if (isDiffOpen || isHpcModalOpen) return;
        if (!isEditable) {
          setIsFullScreen(false);
        }
        return;
      }

      if (isEditable || e.metaKey || e.ctrlKey || e.altKey) return;

      if (e.key === "i" || e.key === "I") {
        e.preventDefault();
        setIsStudioSidebarOpen((prev) => !prev);
      } else if (!isVrRotundaMode && (e.key === "r" || e.key === "R") && isEditableCodeOrModelArtifact(artifact)) {
        e.preventDefault();
        navigate(
          buildEditorUrlForArtifact({
            artifactId,
            viewType: artifact?.view_type,
            viewConfig,
            title: artifact?.title || artifact?.name || undefined,
          }),
        );
      } else if (e.key === "c" || e.key === "C") {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        handleCopyLink();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    isFullScreen,
    isVrRotundaMode,
    isDiffOpen,
    isHpcModalOpen,
    artifactId,
    artifact,
    viewConfig,
    navigate,
    handleCopyLink,
    setIsFullScreen,
  ]);

  useEffect(() => {
    if (!isFullScreen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isFullScreen]);

  useEffect(() => {
    if (normalizedInitialArtifactView) {
      setArtifact(normalizedInitialArtifactView);
      cacheArtifact(normalizedInitialArtifactView);
      setLoading(false);
    }
  }, [normalizedInitialArtifactView]);

  useEffect(() => {
    let cancelled = false;
    if (!validArtifactId) {
      if (normalizedInitialArtifactView) {
        setArtifact(normalizedInitialArtifactView);
        cacheArtifact(normalizedInitialArtifactView);
      }
      setLoading(false);
      return;
    }
    if (normalizedInitialArtifactView) {
      const initialIdStr = String(normalizedInitialArtifactView.id || "").trim();
      const validIdStr = String(validArtifactId).trim();
      let isSnowflakeClose = false;
      if (/^\d{16,}$/.test(initialIdStr) && /^\d{16,}$/.test(validIdStr)) {
        try {
          const a = BigInt(initialIdStr);
          const b = BigInt(validIdStr);
          isSnowflakeClose = (a >= b ? a - b : b - a) <= 128n;
        } catch {
          isSnowflakeClose = false;
        }
      }
      const isMatch = !validArtifactId || initialIdStr === validIdStr || isSnowflakeClose;

      if (isMatch) {
        setArtifact(normalizedInitialArtifactView);
        setLoading(false);
        cacheArtifact(normalizedInitialArtifactView);
        return;
      }
    }
    async function fetchArtifact() {
      if (!validArtifactId) {
        if (!cancelled) setLoading(false);
        return;
      }
      try {
        const data = (await getArtifactView(validArtifactId)) as import("./card").ArtifactCardRecord | undefined;
        if (cancelled) return;
        const resolved = data?.artifactView ?? data?.artifact_view ?? data;
        if (resolved && (resolved.view_type || resolved.view_config || resolved.title)) {
          setArtifact(resolved);
          cacheArtifact(resolved);
        }
      } catch (err) {
        if (cancelled) return;
        console.warn("[ArtifactViewCard] Network fetch failed, reading from offline cache:", err);
        const cached = (await getCachedArtifact(validArtifactId)) as import("./card").ArtifactCardRecord | null;
        if (!cancelled && cached) {
          setArtifact(cached);
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    fetchArtifact();
    return () => {
      cancelled = true;
    };
  }, [validArtifactId, normalizedInitialArtifactView]);

  const resolvedForkedFromId = useMemo<number | string | null>(() => {
    if (forkedFromId) return forkedFromId;
    if (viewConfig.forkedFromArtifactId) return viewConfig.forkedFromArtifactId;
    if (viewConfig.forked_from_artifact_id) return viewConfig.forked_from_artifact_id;
    if (viewConfig.upstreamArtifactId) return viewConfig.upstreamArtifactId;
    const meta: Record<string, unknown> = artifact?.metadata
      ? typeof artifact.metadata === "string"
        ? safeJsonParse<Record<string, unknown>>(artifact.metadata, {})
        : artifact.metadata
      : {};
    const metaForkId = meta.forkedFromArtifactId ?? meta.forked_from_artifact_id ?? meta.forked_from_post_id;
    if (typeof metaForkId === "string" || typeof metaForkId === "number") return metaForkId;
    if (artifact?.forked_from_id) return artifact.forked_from_id;
    if (artifact?.post?.forked_from_post_id) return artifact.post.forked_from_post_id;
    return null;
  }, [forkedFromId, viewConfig, artifact]);

  const [paramDeltaCount, setParamDeltaCount] = useState<number | null>(() => {
    if (typeof viewConfig.modifiedParametersCount === "number") return viewConfig.modifiedParametersCount;
    if (Array.isArray(viewConfig.parameterDeltas)) return viewConfig.parameterDeltas.length;
    return null;
  });

  useEffect(() => {
    if (typeof viewConfig.modifiedParametersCount === "number") {
      setParamDeltaCount(viewConfig.modifiedParametersCount);
    } else if (Array.isArray(viewConfig.parameterDeltas)) {
      setParamDeltaCount(viewConfig.parameterDeltas.length);
    } else {
      setParamDeltaCount(null);
    }
  }, [validArtifactId, viewConfig.modifiedParametersCount, viewConfig.parameterDeltas]);

  useEffect(() => {
    if (paramDeltaCount !== null || !resolvedForkedFromId) return;
    let active = true;

    async function loadDiffCount() {
      try {
        let parentArt = (await getCachedArtifact(resolvedForkedFromId!)) as
          import("./card").ArtifactCardRecord | null | undefined;
        if (!parentArt) {
          const res = (await getArtifactView(resolvedForkedFromId!)) as
            import("./card").ArtifactCardRecord | null | undefined;
          parentArt = res?.artifactView;
        }
        if (!active || !parentArt) return;

        const parentCfg: Record<string, unknown> =
          typeof parentArt.view_config === "string"
            ? safeJsonParse<Record<string, unknown>>(parentArt.view_config, {})
            : parentArt.view_config || {};
        const parentCode = typeof parentCfg.code === "string" ? parentCfg.code : "";
        const currentCode = viewConfig.code || "";

        if (parentCode && currentCode) {
          const parentParams = parseModelicaParameters(parentCode);
          const currentParams = parseModelicaParameters(currentCode);
          const allKeys = new Set([...Object.keys(parentParams), ...Object.keys(currentParams)]);
          let diffCount = 0;
          for (const k of allKeys) {
            if (parentParams[k] !== currentParams[k]) {
              diffCount++;
            }
          }
          if (active) {
            setParamDeltaCount(diffCount);
          }
        }
      } catch {
        // Silently ignore if upstream artifact cannot be loaded
      }
    }

    loadDiffCount();
    return () => {
      active = false;
    };
  }, [paramDeltaCount, resolvedForkedFromId, viewConfig.code]);

  if (loading) {
    const expectedViewerHeight = getViewerExpectedHeight(artifact?.view_type, viewConfig, false);
    const loadingCaption = caption && caption.trim() !== "" ? caption.trim() : undefined;
    return (
      <Box
        borderRadius="12px"
        border="1px solid var(--color-border-default)"
        background="var(--color-canvas-default)"
        overflow="hidden"
        position="relative"
        style={{
          width: "100%",
          maxWidth: "100%",
          minWidth: 0,
          boxSizing: "border-box",
          height: "100%",
          display: "flex",
          flexDirection: "column",
        }}
      >
        <Box
          p={3}
          display="flex"
          justifyContent="center"
          alignItems="center"
          height={expectedViewerHeight}
          minHeight={expectedViewerHeight}
          flex={1}
        >
          <Spinner size="small" />
        </Box>
        <Box
          height="40px"
          minHeight="40px"
          borderTop="1px solid var(--color-border-default)"
          backgroundColor="var(--color-canvas-subtle)"
          style={{ flexShrink: 0, marginTop: "auto" }}
        />
        {loadingCaption && (
          <div
            style={{
              padding: "6px 12px",
              fontSize: "12px",
              color: "var(--color-fg-muted)",
              borderTop: "1px solid var(--color-border-default)",
              background: "var(--color-canvas-default)",
              display: "flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {figureNumber !== undefined && (
              <span
                style={{
                  fontFamily: "var(--font-mono, monospace)",
                  fontWeight: 700,
                  color: "var(--ms-brand, #0e7490)",
                  fontSize: "11px",
                }}
              >
                Fig. {figureNumber}:
              </span>
            )}
            <span>{loadingCaption}</span>
          </div>
        )}
      </Box>
    );
  }

  if (!validArtifactId && !artifact) {
    return null;
  }

  if (!artifact) {
    return (
      <Box p={3} borderRadius="12px" border="1px dashed var(--color-border)" color="var(--color-fg-muted)">
        Artifact not available
      </Box>
    );
  }

  const numericArtifactId = typeof artifactId === "number" ? artifactId : Number(artifactId) || 0;

  const { resolvedThumbnailUrl, resolvedThumbnailUrlLight, resolvedThumbnailUrlDark } =
    resolveThumbnailUrls(viewConfig);

  const viewerContent = (
    <ViewerDispatcher
      artifact={artifact}
      artifactId={numericArtifactId}
      viewConfig={viewConfig}
      isFullScreen={isFullScreen}
      resolvedThumbnailUrl={resolvedThumbnailUrl}
      resolvedThumbnailUrlLight={resolvedThumbnailUrlLight}
      resolvedThumbnailUrlDark={resolvedThumbnailUrlDark}
      onPinCreated={onPinCreated}
      onThreadNodeSelected={onThreadNodeSelected}
    />
  );

  const normalizedViewType = String(artifact?.view_type || "").toLowerCase();
  const isNonSimulatableViewType = [
    "csv",
    "tsv",
    "dataset",
    "dataset-table",
    "json-table",
    "pdf",
    "picture",
    "video",
    "youtube_video",
    "audio",
    "tei-document",
    "link-preview",
    "mermaid",
    "mermaid-diagram",
    "vega",
    "vega-plot",
    "owl",
    "owl2",
    "training-recipe",
    "memory-shard",
    "dataset-pretrain",
    "dataset-posttrain",
  ].includes(normalizedViewType);

  const isSimulatableArtifact =
    hasCloudSolverFlag &&
    !isNonSimulatableViewType &&
    (Boolean(viewConfig?.code) ||
      [
        "modelica",
        "modelica-code",
        "modelica-diagram",
        "modelscript",
        "polyglot-modelscript",
        "modelscript",
        "msx",
        "simulation",
        "cad",
        "fea",
        "fea-deck",
        "fea-inp",
        "cfd",
        "cfd-config",
        "cfd-su2",
        "spice",
        "pscad",
        "pscx",
        "pslx",
        "simpack",
        "spck",
        "sim",
        "mbs",
        "gensys",
        "calc",
        "run",
        "sub",
        "fmu",
        "fmu-package",
        "fmu-simulator",
        "fmi",
        "ssp",
        "ssd",
        "diagram",
      ].includes(normalizedViewType));

  const hpcModalElement = isHpcModalOpen ? (
    <Suspense fallback={null}>
      <CloudSimulationModal
        isOpen={isHpcModalOpen}
        onClose={() => setIsHpcModalOpen(false)}
        artifactId={artifactId}
        artifactTitle={artifact?.title || artifact?.name || viewConfig?.title || `Artifact #${artifactId}`}
        fileContent={viewConfig?.code || ""}
        dialect={viewConfig?.dialect || artifact?.view_type || "modelica"}
      />
    </Suspense>
  ) : null;

  if (isFullScreen) {
    const currentThumbnailUrl = isDark
      ? resolvedThumbnailUrlDark || resolvedThumbnailUrl
      : resolvedThumbnailUrlLight || resolvedThumbnailUrl;

    const fullScreenOverlay = (
      <FullScreenBackdrop
        data-testid="artifact-fullscreen-backdrop"
        onClick={(e) => {
          e.stopPropagation();
          setIsFullScreen(false);
        }}
      >
        <FullScreenContainer data-testid="artifact-fullscreen-container" onClick={(e) => e.stopPropagation()}>
          <StudioHeader
            artifact={artifact}
            artifactId={numericArtifactId}
            viewConfig={viewConfig}
            resolvedForkedFromId={resolvedForkedFromId}
            paramDeltaCount={paramDeltaCount}
            copiedLink={copiedLink}
            isStudioSidebarOpen={isStudioSidebarOpen}
            isVrRotundaMode={hasVrRotunda ? isVrRotundaMode : false}
            {...(hasVrRotunda ? { onToggleVrRotunda: () => setIsVrRotundaMode((prev) => !prev) } : {})}
            onExitFullScreen={() => setIsFullScreen(false)}
            onCopyLink={handleCopyLink}
            onOpenDiff={() => setIsDiffOpen(true)}
            onToggleSidebar={() => setIsStudioSidebarOpen((prev) => !prev)}
            {...(isSimulatableArtifact ? { onRunOnHpc: () => setIsHpcModalOpen(true) } : {})}
          />

          <Box flex={1} display="flex" overflow="hidden" position="relative">
            <Box flex={1} height="100%" bg="var(--color-canvas-default)" overflow="auto" position="relative">
              {isVrRotundaMode && rotundaDocument ? (
                <Suspense
                  fallback={
                    <Box
                      display="flex"
                      alignItems="center"
                      justifyContent="center"
                      width="100%"
                      height="100%"
                      bg="#060b16"
                    >
                      <Spinner size="large" />
                    </Box>
                  }
                >
                  <EngineeringRotundaLazy
                    document={rotundaDocument}
                    models={rotundaModels}
                    mode="spatial-3d"
                    initialEnvironment={parseRotundaEnvironmentId(
                      viewConfig?.environment ?? viewConfig?.env,
                      resolveDefaultArtifactEnvironment(artifact?.view_type, viewConfig),
                    )}
                    onExitTo2D={() => setIsVrRotundaMode(false)}
                    title={String(artifact?.title || artifact?.name || viewConfig?.title || `Artifact #${artifactId}`)}
                  />
                </Suspense>
              ) : (
                <CardFooterSlotDisabled>{viewerContent}</CardFooterSlotDisabled>
              )}
            </Box>

            <StudioInspectorSidebar
              isOpen={isStudioSidebarOpen}
              artifact={artifact}
              artifactId={numericArtifactId}
              viewConfig={viewConfig}
              onClose={() => setIsStudioSidebarOpen(false)}
            />
          </Box>
        </FullScreenContainer>
      </FullScreenBackdrop>
    );

    const resolvedTitle = String(artifact?.title || artifact?.name || viewConfig?.title || "").trim();
    const distinctCaption =
      caption && caption.trim() !== "" && caption.trim() !== resolvedTitle ? caption.trim() : undefined;

    return (
      <>
        <Box
          borderRadius="12px"
          border="1px solid var(--color-border-default)"
          background="var(--color-canvas-default)"
          overflow="hidden"
          style={{ width: "100%", maxWidth: "100%", minWidth: 0, boxSizing: "border-box" }}
          onClick={(e) => {
            e.stopPropagation();
          }}
        >
          {currentThumbnailUrl ? (
            <img
              src={currentThumbnailUrl}
              style={{
                width: "100%",
                display: "block",
                objectFit: "contain",
                background: isDark
                  ? "radial-gradient(circle at center, #2b2e36 0%, #1f2229 55%, #14161b 100%)"
                  : "radial-gradient(circle at center, #cdced0 0%, #d6d7d9 50%, #e2e3e4 100%)",
              }}
              alt="thumbnail"
            />
          ) : (
            <ArtifactPlaceholder
              type={resolvePlaceholder(artifact.view_type)}
              title={artifact.name || artifact.view_type}
              aspectRatio="16 / 9"
            />
          )}
          <CardFooter
            artifact={artifact}
            artifactId={numericArtifactId}
            viewConfig={viewConfig}
            isLoaded={isLoaded}
            onOpenFullScreen={() => setIsFullScreen(true)}
            {...(isSimulatableArtifact ? { onRunOnHpc: () => setIsHpcModalOpen(true) } : {})}
          />
          {distinctCaption && (
            <div
              style={{
                padding: "6px 12px",
                fontSize: "12px",
                color: "var(--color-fg-muted)",
                borderTop: "1px solid var(--color-border-default)",
                background: "var(--color-canvas-default)",
                display: "flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {figureNumber !== undefined && (
                <span
                  style={{
                    fontFamily: "var(--font-mono, monospace)",
                    fontWeight: 700,
                    color: "var(--ms-brand, #0e7490)",
                    fontSize: "11px",
                  }}
                >
                  Fig. {figureNumber}:
                </span>
              )}
              <span>{distinctCaption}</span>
            </div>
          )}
        </Box>

        {typeof document !== "undefined" ? createPortal(fullScreenOverlay, document.body) : fullScreenOverlay}
        {hpcModalElement}
        {isDiffOpen && resolvedForkedFromId && (
          <Suspense fallback={null}>
            <ArtifactDiffModal
              isOpen={isDiffOpen}
              onClose={() => setIsDiffOpen(false)}
              currentArtifact={artifact}
              forkedFromArtifactId={resolvedForkedFromId}
            />
          </Suspense>
        )}
      </>
    );
  }

  const resolvedTitle = String(artifact?.title || artifact?.name || viewConfig?.title || "").trim();
  const distinctCaption =
    caption && caption.trim() !== "" && caption.trim() !== resolvedTitle ? caption.trim() : undefined;

  return (
    <CardFooterSlotProvider>
      <Box
        borderRadius="12px"
        border="1px solid var(--color-border-default)"
        background="var(--color-canvas-default)"
        overflow="hidden"
        position="relative"
        style={{
          width: "100%",
          maxWidth: "100%",
          minWidth: 0,
          boxSizing: "border-box",
          height: "100%",
          display: "flex",
          flexDirection: "column",
        }}
        onClick={(e) => {
          e.stopPropagation();
        }}
      >
        {viewerContent}
        <CardFooter
          artifact={artifact}
          artifactId={numericArtifactId}
          viewConfig={viewConfig}
          isLoaded={isLoaded}
          onOpenFullScreen={() => setIsFullScreen(true)}
          {...(isSimulatableArtifact ? { onRunOnHpc: () => setIsHpcModalOpen(true) } : {})}
        />
        {distinctCaption && (
          <div
            style={{
              padding: "6px 12px",
              fontSize: "12px",
              color: "var(--color-fg-muted)",
              borderTop: "1px solid var(--color-border-default)",
              background: "var(--color-canvas-default)",
              display: "flex",
              alignItems: "center",
              gap: "6px",
              flexShrink: 0,
            }}
          >
            {figureNumber !== undefined && (
              <span
                style={{
                  fontFamily: "var(--font-mono, monospace)",
                  fontWeight: 700,
                  color: "var(--ms-brand, #0e7490)",
                  fontSize: "11px",
                }}
              >
                Fig. {figureNumber}:
              </span>
            )}
            <span>{distinctCaption}</span>
          </div>
        )}
        {hpcModalElement}
        {isDiffOpen && resolvedForkedFromId && (
          <Suspense fallback={null}>
            <ArtifactDiffModal
              isOpen={isDiffOpen}
              onClose={() => setIsDiffOpen(false)}
              currentArtifact={artifact}
              forkedFromArtifactId={resolvedForkedFromId}
            />
          </Suspense>
        )}
      </Box>
    </CardFooterSlotProvider>
  );
};

const MemoizedArtifactViewCard = React.memo(ArtifactViewCard);
export default MemoizedArtifactViewCard;
