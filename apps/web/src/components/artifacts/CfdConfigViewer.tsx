// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  buildCaeSimulationModel,
  CaePostProcessDrawer,
  CaeSimulationTree,
  runLocalCfdStudyAsync,
  ScalarColorbarLegend,
  vtkBufferToAsciiXml,
  type CaeSimulationRunEntry,
  type LocalCfdRunResult,
} from "@modelscript/cad-viewer";
import Box from "@modelscript/editor/internal/Box";
import Spinner from "@modelscript/editor/internal/Spinner";
import { compressEditorPayload } from "@modelscript/editor/workbench/util/permalink";
import { CodeIcon, FlameIcon, WorkflowIcon } from "@primer/octicons-react";
import { Button } from "@primer/react";
import React, { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import styled from "styled-components";
import { useTheme } from "../../theme";
import { parseVtu } from "../../util/vtu-parser";
import { DraftingTriangleIcon } from "../icons";
import { createDefaultCadStudyParameters, solveCadStudySync } from "./cad-study-solver";
import {
  highlightPolyglotLine,
  InteractiveSvgStage,
  renderSourceToDiagramSvg,
  sanitizeSvgMarkup,
} from "./PolyglotArtifactViewer";
import SimulationResultViewer from "./SimulationResultViewer";

export interface CfdConfigViewerProps {
  artifactId?: number | undefined;
  viewConfig: {
    artifactId?: string | number | undefined;
    url?: string | undefined;
    code?: string | undefined;
    svg?: string | undefined;
    title?: string | undefined;
    configName?: string | undefined;
    machNumber?: number | undefined;
    aoaDeg?: number | undefined;
    aoa?: number | undefined;
    reynoldsNumber?: number | undefined;
    flowModel?: string | undefined;
    solver?: string | undefined;
    turbulenceModel?: string | undefined;
    markerCount?: number | undefined;
    markersEuler?: string[] | undefined;
    markersFar?: string[] | undefined;
    markersHeatflux?: string[] | undefined;
    geometryHash?: string | undefined;
    [key: string]: unknown;
  };
  isFullScreen?: boolean | undefined;
}

const CardWrapper = styled.div<{ $isFullScreen: boolean }>`
  position: relative;
  width: 100%;
  height: ${(props) => (props.$isFullScreen ? "100%" : "440px")};
  background: var(--color-canvas-default);
  border-radius: ${(props) => (props.$isFullScreen ? "0" : "8px")};
  border: ${(props) => (props.$isFullScreen ? "none" : "1px solid var(--color-border-default)")};
  overflow: hidden;
  display: flex;
  flex-direction: column;
  font-family: inherit;
`;

const Toolbar = styled.div<{ $isFullScreen?: boolean | undefined }>`
  height: 38px;
  min-height: 38px;
  background: var(--color-canvas-subtle);
  border-bottom: 1px solid var(--color-border-default);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 12px;
  gap: 8px;
  z-index: 10;
  overflow: hidden;
`;

const HeaderLeft = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  flex: 1;
  overflow: hidden;
`;

const ModelTitle = styled.div`
  font-size: 13px;
  font-weight: 700;
  color: var(--color-fg-default);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
`;

const PillBadge = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  font-family: var(--font-mono, monospace);
  padding: 2px 7px;
  border-radius: 9999px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
  background: rgba(249, 115, 22, 0.15);
  color: #fb923c;
  border: 1px solid rgba(249, 115, 22, 0.35);
`;

const ContentArea = styled.div`
  flex: 1;
  display: flex;
  overflow: hidden;
  position: relative;
`;

function parseSu2Client(text: string) {
  let solver: string | undefined;
  let turbModel: string | undefined;
  let machNumber: number | undefined;
  let aoaDeg: number | undefined;
  let reynoldsNumber: number | undefined;
  const markers: string[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/%.*$/, "").trim();
    if (!line) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx === -1) continue;
    const key = line.slice(0, eqIdx).trim().toUpperCase();
    const val = line.slice(eqIdx + 1).trim();
    if (key === "SOLVER" || key === "PHYSICAL_PROBLEM") solver = val;
    else if (key === "KIND_TURB_MODEL") turbModel = val;
    else if (key === "MACH_NUMBER") {
      const n = Number(val);
      if (Number.isFinite(n)) machNumber = n;
    } else if (key === "AOA") {
      const n = Number(val);
      if (Number.isFinite(n)) aoaDeg = n;
    } else if (key === "REYNOLDS_NUMBER") {
      const n = Number(val);
      if (Number.isFinite(n)) reynoldsNumber = n;
    } else if (key.startsWith("MARKER_")) {
      const inner = val
        .replace(/[()]/g, "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      for (const m of inner) {
        if (!markers.includes(m) && Number.isNaN(Number(m))) markers.push(m);
      }
    }
  }
  return { solver, turbModel, machNumber, aoaDeg, reynoldsNumber, markers };
}

export const CfdConfigViewer: React.FC<CfdConfigViewerProps> = ({ artifactId, viewConfig, isFullScreen = false }) => {
  const navigate = useNavigate();
  const { theme } = useTheme();
  const isDark = theme === "dark";
  const [loading, setLoading] = useState(false);
  const [rawText, setRawText] = useState(viewConfig.code || "");
  const [viewMode, setViewMode] = useState<"3d" | "diagram" | "code">("3d");
  const [showSimTree, setShowSimTree] = useState<boolean>(Boolean(isFullScreen));
  const [selectedTreeId, setSelectedTreeId] = useState<string | null>(null);
  const [postView, setPostView] = useState<{ mode: "convergence" | "log"; runId: string } | null>(null);
  const [activeField, setActiveField] = useState<string>("PressureCoefficient");
  const [caeRuns, setCaeRuns] = useState<CaeSimulationRunEntry[]>([]);
  const [solvedRunResult, setSolvedRunResult] = useState<LocalCfdRunResult | null>(null);
  const [solvedVtuXml, setSolvedVtuXml] = useState<string | null>(null);
  const [isSolving, setIsSolving] = useState(false);
  const [jobStatus, setJobStatus] = useState<{
    state: "idle" | "meshing" | "solving" | "finished" | "error";
    label: string;
    progress?: number;
  }>({ state: "idle", label: "Not Solved" });
  const caeModel = useMemo(() => buildCaeSimulationModel(rawText), [rawText]);
  const title = viewConfig.title || viewConfig.configName || "SU2 Aerodynamic Config (.cfg)";

  useEffect(() => {
    setSolvedRunResult(null);
    setSolvedVtuXml(null);
    setCaeRuns([]);
    setPostView(null);
    setJobStatus({ state: "idle", label: "Not Solved" });
  }, [rawText]);

  useEffect(() => {
    if (viewConfig.code) {
      setRawText(viewConfig.code);
      return;
    }
    if (viewConfig.url) {
      setLoading(true);
      const targetUrl =
        viewConfig.url.startsWith("http") || viewConfig.url.startsWith("/api")
          ? viewConfig.url
          : `/api${viewConfig.url}`;
      fetch(targetUrl)
        .then((r) => (r.ok ? r.text() : ""))
        .then((txt) => setRawText(txt))
        .catch((err) => console.warn("[CfdConfigViewer] Failed to fetch source:", err))
        .finally(() => setLoading(false));
    }
  }, [viewConfig.code, viewConfig.url]);

  useEffect(() => {
    if (!loading) {
      window.__ARTIFACT_READY = true;
    }
  }, [loading]);

  const parsedCfg = useMemo(() => parseSu2Client(rawText), [rawText]);

  const machNumber = viewConfig.machNumber ?? parsedCfg.machNumber;
  const aoaDeg = viewConfig.aoaDeg ?? viewConfig.aoa ?? parsedCfg.aoaDeg;
  const solverLabel = viewConfig.solver || parsedCfg.solver || "RANS";
  const turbLabel = viewConfig.turbulenceModel || parsedCfg.turbModel || "SA";

  const isAnalyticalPreview = !viewConfig.vtuInline && !solvedVtuXml;

  const default3dResultConfig = useMemo(() => {
    const effectiveMach = machNumber ?? 0.82;
    const effectiveAoa = aoaDeg ?? 2.75;
    if (solvedVtuXml) {
      return {
        vtuInline: solvedVtuXml,
        title: `${title} (M=${effectiveMach}, α=${effectiveAoa}°)`,
        scalarField: activeField.includes("Pressure")
          ? "Pressure"
          : activeField.includes("Temperature")
            ? "Temperature"
            : "Velocity",
        fieldUnits: { Velocity: "m/s", Pressure: "Pa", Temperature: "K" },
        solverInfo: {
          name: `Local LBM CFD (Solved) · ${solverLabel} (${turbLabel})`,
        },
        height: "100%",
      };
    }
    if (viewConfig.vtuInline) {
      return {
        ...viewConfig,
        title: `${title} (M=${effectiveMach}, α=${effectiveAoa}°)`,
        scalarField: (viewConfig.scalarField as string) || "PressureCoefficient",
        height: "100%",
      };
    }
    const params = createDefaultCadStudyParameters(title);
    params.freestreamVelocityMs = Math.max(5, +(effectiveMach * 340.3).toFixed(1));
    params.angleOfAttackDeg = effectiveAoa;
    const solved = solveCadStudySync([], "steady-state-cfd", params, title);
    return {
      vtuInline: solved.vtuInline,
      title: `${title} (M=${effectiveMach}, α=${effectiveAoa}°)`,
      scalarField: "PressureCoefficient",
      fieldUnits: solved.fieldUnits,
      solverInfo: {
        name: `${solved.solverName} · M=${effectiveMach} · α=${effectiveAoa}°`,
      },
      height: "100%",
    };
  }, [viewConfig, solvedVtuXml, activeField, title, machNumber, aoaDeg, solverLabel, turbLabel]);

  const activeLegendStats = useMemo(() => {
    const vtuXml = typeof default3dResultConfig.vtuInline === "string" ? default3dResultConfig.vtuInline : null;
    if (vtuXml) {
      try {
        const parsed = parseVtu(vtuXml);
        const normalizedTarget = activeField.toLowerCase().replace(/\s+/g, "");
        const matched =
          parsed.fields.find(
            (f) =>
              f.association === "point" &&
              (f.name.toLowerCase().replace(/\s+/g, "") === normalizedTarget ||
                f.name.toLowerCase().includes(normalizedTarget) ||
                normalizedTarget.includes(f.name.toLowerCase())),
          ) ?? parsed.fields.find((f) => f.association === "point");
        if (matched) {
          const unit =
            (default3dResultConfig.fieldUnits as Record<string, string> | undefined)?.[matched.name] ??
            (matched.name.toLowerCase().includes("velocity")
              ? "m/s"
              : matched.name.toLowerCase().includes("pressurecoeff")
                ? "Cp"
                : matched.name.toLowerCase().includes("pressure")
                  ? "Pa"
                  : matched.name.toLowerCase().includes("temp")
                    ? "K"
                    : "");
          return {
            title: matched.name,
            unit,
            minLabel: matched.range[0].toFixed(2),
            maxLabel: matched.range[1].toFixed(2),
          };
        }
      } catch {
        // Ignore VTU parse failure for legend fallback
      }
    }
    if (solvedRunResult) {
      if (activeField.includes("Pressure")) {
        return {
          title: "Pressure",
          unit: "Pa",
          minLabel: solvedRunResult.minPressure.toFixed(1),
          maxLabel: solvedRunResult.maxPressure.toFixed(1),
        };
      }
      return {
        title: "Velocity Magnitude",
        unit: "m/s",
        minLabel: solvedRunResult.minVelocity.toFixed(2),
        maxLabel: solvedRunResult.maxVelocity.toFixed(2),
      };
    }
    return {
      title: activeField,
      unit: activeField.includes("Velocity") ? "m/s" : activeField.includes("Pressure") ? "Pa" : "",
      minLabel: "—",
      maxLabel: "—",
    };
  }, [default3dResultConfig, activeField, solvedRunResult]);

  const sanitizedSvg = useMemo(() => {
    if (typeof viewConfig.svg === "string" && viewConfig.svg.includes("<svg")) {
      return sanitizeSvgMarkup(viewConfig.svg, { isFullScreen, isDark });
    }
    if (rawText.trim()) {
      try {
        const fallback = renderSourceToDiagramSvg(rawText, "cfd", title, isDark, isFullScreen);
        if (fallback.svg) {
          return fallback.svg;
        }
      } catch (err) {
        console.warn("[CfdConfigViewer] Client-side schematic synthesis failed:", err);
      }
    }
    return "";
  }, [viewConfig.svg, rawText, title, isFullScreen, isDark]);

  const effectiveViewMode: "3d" | "diagram" | "code" =
    viewMode === "3d" ? "3d" : viewMode === "diagram" && sanitizedSvg ? "diagram" : "code";

  const codeLines = rawText ? rawText.split(/\r?\n/) : [];
  const active3dConfig = default3dResultConfig;

  return (
    <CardWrapper $isFullScreen={isFullScreen}>
      <Toolbar $isFullScreen={isFullScreen}>
        <HeaderLeft>
          <FlameIcon size={15} fill="var(--color-attention-fg, currentColor)" />
          <PillBadge>SU2 CFD</PillBadge>
          {!isFullScreen && <ModelTitle title={title}>{title}</ModelTitle>}
        </HeaderLeft>

        <Box display="flex" alignItems="center" gap={2} style={{ flexShrink: 0 }}>
          <Box
            display="flex"
            bg="var(--color-canvas-default)"
            borderRadius="6px"
            p="2px"
            border="1px solid var(--color-border-default)"
          >
            <button
              type="button"
              onClick={() => setViewMode("3d")}
              style={{
                background: effectiveViewMode === "3d" ? "rgba(249, 115, 22, 0.18)" : "transparent",
                color:
                  effectiveViewMode === "3d"
                    ? "var(--color-attention-fg, var(--color-fg-default))"
                    : "var(--color-fg-muted)",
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
              <FlameIcon size={12} /> 3D Flow
            </button>
            {sanitizedSvg && (
              <button
                type="button"
                onClick={() => setViewMode("diagram")}
                style={{
                  background: effectiveViewMode === "diagram" ? "rgba(249, 115, 22, 0.18)" : "transparent",
                  color:
                    effectiveViewMode === "diagram"
                      ? "var(--color-attention-fg, var(--color-fg-default))"
                      : "var(--color-fg-muted)",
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
                <WorkflowIcon size={12} /> Domain
              </button>
            )}
            <button
              type="button"
              onClick={() => setViewMode("code")}
              style={{
                background: effectiveViewMode === "code" ? "rgba(249, 115, 22, 0.18)" : "transparent",
                color:
                  effectiveViewMode === "code"
                    ? "var(--color-attention-fg, var(--color-fg-default))"
                    : "var(--color-fg-muted)",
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
              <CodeIcon size={12} /> Config
            </button>
            {effectiveViewMode === "3d" && (
              <button
                type="button"
                onClick={() => setShowSimTree((s) => !s)}
                style={{
                  background: showSimTree ? "rgba(6, 182, 212, 0.18)" : "transparent",
                  color: showSimTree ? "#06b6d4" : "var(--color-fg-muted)",
                  border: "none",
                  borderRadius: "4px",
                  padding: "2px 8px",
                  fontSize: "11px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
                title="Toggle SimScale-style Simulation Tree"
              >
                Sim Tree
              </button>
            )}
          </Box>
          {Boolean(viewConfig?.standalone) && !isFullScreen && (
            <Button
              size="small"
              variant="primary"
              leadingVisual={DraftingTriangleIcon}
              onClick={() => {
                const hash = compressEditorPayload({
                  v: 1,
                  lang: "cfd",
                  code: rawText || `% ${title}\nSOLVER= EULER\n`,
                  title,
                });
                const resolvedId = artifactId ?? viewConfig.artifactId;
                const fromArtifact = resolvedId ? `?fromArtifact=${resolvedId}` : "";
                navigate(`/editor${fromArtifact}#m=${hash}`);
              }}
            >
              Open in ModelScript
            </Button>
          )}
        </Box>
      </Toolbar>

      <ContentArea>
        {effectiveViewMode === "3d" && active3dConfig ? (
          <Box flex={1} width="100%" height="100%" position="relative" overflow="hidden">
            <SimulationResultViewer artifactId={artifactId} viewConfig={active3dConfig} isFullScreen={isFullScreen} />
            {isAnalyticalPreview && (
              <div
                style={{
                  position: "absolute",
                  top: 34,
                  left: showSimTree ? 276 : 14,
                  zIndex: 11,
                  background: "rgba(120, 53, 15, 0.88)",
                  backdropFilter: "blur(8px)",
                  color: "#fef3c7",
                  border: "1px solid rgba(245, 158, 11, 0.55)",
                  borderRadius: 999,
                  padding: "3px 10px",
                  fontSize: 10.5,
                  fontWeight: 600,
                  fontFamily: "var(--font-mono, monospace)",
                  whiteSpace: "nowrap",
                  pointerEvents: "none",
                }}
              >
                Analytical Screening Estimate — Not Solved
              </div>
            )}
            {showSimTree && (
              <div
                style={{
                  position: "absolute",
                  top: 12,
                  left: 12,
                  bottom: 12,
                  zIndex: 12,
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 10,
                  pointerEvents: "none",
                }}
              >
                <CaeSimulationTree
                  model={caeModel}
                  runs={caeRuns}
                  dark={isDark}
                  selectedItemId={selectedTreeId}
                  activeField={activeField}
                  jobStatus={jobStatus}
                  onSelectItem={(item) => {
                    setSelectedTreeId(item.id);
                    if (item.line) setViewMode("code");
                  }}
                  onInsertSnippet={(_section, snippet) => {
                    setRawText((prev) => `${prev.trimEnd()}\n${snippet.trimStart()}`);
                  }}
                  onTriggerRun={async () => {
                    if (isSolving) return;
                    const nextNum = caeRuns.length + 1;
                    const runId = `run-${nextNum}`;
                    const runName = `Run ${nextNum}`;
                    setIsSolving(true);
                    setJobStatus({ state: "solving", label: "Solving D3Q19 LBM CFD...", progress: 0.05 });
                    try {
                      const result = await runLocalCfdStudyAsync(
                        rawText,
                        runId,
                        runName,
                        (ev) => {
                          setJobStatus({ state: ev.state, label: ev.label, progress: ev.progress });
                        },
                        12,
                      );
                      const vtkXml = vtkBufferToAsciiXml(result.vtkBuffer);
                      setCaeRuns((prev) => [...prev, result.runEntry]);
                      setSolvedRunResult(result);
                      setSolvedVtuXml(vtkXml);
                      setJobStatus({ state: "finished", label: "Solved (Local LBM CFD)", progress: 1 });
                      setPostView({ mode: "convergence", runId: result.runEntry.id });
                    } catch (err) {
                      const msg = err instanceof Error ? err.message : String(err);
                      setJobStatus({ state: "error", label: `Solve failed: ${msg}` });
                    } finally {
                      setIsSolving(false);
                    }
                  }}
                  onSelectField={(field) => setActiveField(field)}
                  onOpenPostView={(view, runId) => {
                    if (view === "fields") {
                      setActiveField("Velocity Magnitude");
                    } else {
                      setPostView((prev) =>
                        prev && prev.mode === view && prev.runId === runId ? null : { mode: view, runId },
                      );
                    }
                  }}
                />
                {postView && (caeRuns.find((r) => r.id === postView.runId) ?? caeRuns[0]) && (
                  <CaePostProcessDrawer
                    mode={postView.mode}
                    run={(caeRuns.find((r) => r.id === postView.runId) ?? caeRuns[0])!}
                    dark={isDark}
                    onClose={() => setPostView(null)}
                  />
                )}
              </div>
            )}
            <div style={{ position: "absolute", bottom: 14, right: 14, zIndex: 11 }}>
              <ScalarColorbarLegend
                title={activeLegendStats.title}
                unit={activeLegendStats.unit}
                minLabel={activeLegendStats.minLabel}
                maxLabel={activeLegendStats.maxLabel}
                dark={isDark}
              />
            </div>
          </Box>
        ) : loading ? (
          <Box flex={1} display="flex" justifyContent="center" alignItems="center">
            <Spinner size="medium" />
          </Box>
        ) : effectiveViewMode === "diagram" && sanitizedSvg ? (
          <InteractiveSvgStage svgHtml={sanitizedSvg} />
        ) : (
          <Box
            flex={1}
            py={2}
            overflow="auto"
            bg="var(--color-canvas-default)"
            style={{ fontFamily: "var(--font-mono, monospace)", fontSize: "12px", lineHeight: 1.55 }}
          >
            {codeLines.length > 0 ? (
              codeLines.map((line, idx) => (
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
                    {highlightPolyglotLine(line, "cfd")}
                  </span>
                </div>
              ))
            ) : (
              <Box p={4} color="var(--color-fg-muted)" textAlign="center">
                No CFD configuration source available.
              </Box>
            )}
          </Box>
        )}
      </ContentArea>
    </CardWrapper>
  );
};

export default CfdConfigViewer;
