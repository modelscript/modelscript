// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  AmplGeomInfo,
  AmplOptimizationResults as AmplOptimizationResultsComponent,
} from "@modelscript/ampl/ui/AmplOptimizationResults";
import type { AnimationController } from "@modelscript/cad-viewer/animation-controller";
import type {
  ModalityPerturbationBudgets,
  ZonotopePendingOverride,
  ZonotopeWorkbenchState,
} from "@modelscript/cad-viewer/zonotope-workbench-state";
import type { PcbSolderMaskColor } from "@modelscript/eda/ecad";
import type { EnsembleResult } from "@modelscript/simulate";
import type { editor } from "monaco-editor";
import React, { Suspense } from "react";
import { useEditorFeatureFlag } from "../../../host";
import { PrimerSelectMenu } from "../../components/PrimerSelectMenu";
import { CosimPanel, type HistorianSession } from "../../CosimPanel";
import { SimulationProgressCard } from "../../simulation-results/components/SimulationProgressCard";
import type { SimulationResultsProps } from "../../simulation-results/types";
import type { EditorXRayTokenHeat } from "../../util/hypergraph-overlay";
import { executeLspAction, type EditorRelationalHypergraphRecord } from "../../util/lsp-bridge";
import { EditorCalibrationPanel } from "../EditorCalibrationPanel";
import { EditorDigitalThreadPanel } from "../EditorDigitalThreadPanel";
import { EditorProjectionParityPanel } from "../EditorProjectionParityPanel";
import type { InspectorSubtabId } from "../inspector-capabilities";
import { InspectorErrorBoundary, InspectorLoadingSkeleton } from "../InspectorErrorBoundary";
import type { TrainingStudioContextInfo } from "../ModelScriptLifecycleStudioSections";
import type { ComputeDialPreset } from "../ModelScriptTrainingStudioPanel";
import type { RlvrRolloutReplaySectionProps } from "../RlvrRolloutReplaySection";
import { EditorView } from "../types";
const SimulationResults = React.lazy(() =>
  import("../../SimulationResults").then((m) => ({ default: m.SimulationResults })),
);
const AmplOptimizationResults = React.lazy(() =>
  import("@modelscript/ampl/ui/AmplOptimizationResults").then((m) => ({ default: m.AmplOptimizationResults })),
);
const AmplConstraints2D = React.lazy(() =>
  import("../ampl-viz/AmplConstraints2D").then((m) => ({ default: m.AmplConstraints2D })),
);
const AmplFitnessLandscape = React.lazy(() =>
  import("../ampl-viz/AmplFitnessLandscape").then((m) => ({ default: m.AmplFitnessLandscape })),
);
const AmplParetoFront = React.lazy(() =>
  import("../ampl-viz/AmplParetoFront").then((m) => ({ default: m.AmplParetoFront })),
);
const PolyglotDomainPanel = React.lazy(() =>
  import("../PolyglotDomainPanel").then((m) => ({ default: m.PolyglotDomainPanel })),
);
const EdaTapeoutPanel = React.lazy(() =>
  import("../../../internal/EdaTapeoutPanel").then((m) => ({ default: m.EdaTapeoutPanel })),
);
const PcbTapeoutPanel = React.lazy(() =>
  import("../../../internal/PcbTapeoutPanel").then((m) => ({ default: m.PcbTapeoutPanel })),
);

const AmplConstraints3D = React.lazy(() =>
  import("../ampl-viz/AmplConstraints3D").then((m) => ({ default: m.AmplConstraints3D })),
);
const EditorRtmContractsPanel = React.lazy(() =>
  import("../EditorRtmContractsPanel").then((m) => ({ default: m.EditorRtmContractsPanel })),
);
const EditorOptimizationUqPanel = React.lazy(() =>
  import("../EditorOptimizationUqPanel").then((m) => ({ default: m.EditorOptimizationUqPanel })),
);
const EditorReplPanel = React.lazy(() => import("../EditorReplPanel").then((m) => ({ default: m.EditorReplPanel })));
const ModelScriptTrainingStudioPanel = React.lazy(() =>
  import("../ModelScriptTrainingStudioPanel").then((m) => ({ default: m.ModelScriptTrainingStudioPanel })),
);
const ModelScriptRlvrSandboxPanel = React.lazy(() =>
  import("../ModelScriptRlvrSandboxPanel").then((m) => ({ default: m.ModelScriptRlvrSandboxPanel })),
);

const inspectAmplGeometry = async (params: {
  documentUri: string;
  documentText: string;
  dataText?: string;
  projectFiles?: Record<string, string>;
}): Promise<AmplGeomInfo | null> => {
  const geo = await executeLspAction("ampl_inspect_geometry", "ampl", params.documentUri, {
    documentText: params.documentText,
    ...(params.dataText ? { dataText: params.dataText } : {}),
    ...(params.projectFiles ? { projectFiles: params.projectFiles } : {}),
  });
  return (geo as unknown as AmplGeomInfo | null | undefined) ?? null;
};

export interface VisualizerInspectorSectionProps {
  dialect: string;
  view: EditorView;
  splitRatio: number;
  isFloatingLayout: boolean;
  isFullScreenSplitCanvas: boolean;
  floatingLeftOffset: number;
  diagnosticsBottomOffset: number;
  embed?: boolean | undefined;
  topInset?: number | undefined;
  hideCenterFloatingToolbar?: boolean | undefined;
  showResultsView: boolean;
  setShowResultsView: (v: boolean) => void;
  showCadView: boolean;
  setShowCadView: (v: boolean) => void;
  showAnalysisView: boolean;
  setShowAnalysisView: (v: boolean) => void;
  showVrRotunda: boolean;
  setShowVrRotunda: (v: boolean) => void;
  showCosimSection: boolean;
  cosimDataSource: "local" | "mqtt-live" | "historian-replay";
  setCosimDataSource: (ds: "local" | "mqtt-live" | "historian-replay") => void;
  handleReplaySession: (session: HistorianSession, speed: number) => void;
  animationControllerRef: React.RefObject<AnimationController | null>;
  simulationVariables: string[];
  selectedSimulationVariables: string[];
  handleVariablesLoaded: (vars: string[]) => void;
  onToggleSimulationVariable?: ((variable: string) => void) | undefined;
  recordedSessions: HistorianSession[];
  selectedTreeClassName: string | null;
  nestedModels: Array<{ name: string; kind?: string }>;
  selectedModelIndex: number;
  colorMode: "dark" | "light";
  amplSolveResult?: React.ComponentProps<typeof AmplOptimizationResultsComponent>["result"];
  simulationStatus: {
    status: "pending" | "processing" | "completed" | "failed" | "running" | "error" | "idle";
    error?: string | null | undefined;
    progress?: number | undefined;
    message?: string | undefined;
    phase?: string | undefined;
    completedRuns?: number | undefined;
    totalRuns?: number | undefined;
    jobId?: string | undefined;
  } | null;
  documentUri?: string | undefined;
  editorValue: string;
  editor: editor.ICodeEditor | null;
  editorRef: React.RefObject<editor.ICodeEditor | null>;
  projectFiles?: Record<string, string> | undefined;
  activeFileName?: string | undefined;
  onSelectProjectFile?: ((fileName: string) => void) | undefined;
  onUpdateProjectFile?: ((fileName: string, content: string, options?: { select?: boolean }) => void) | undefined;
  onSimulate?: (() => void) | undefined;
  localSimulationData: Record<string, number | string>[] | null;
  pscadComplianceReport?: unknown;
  pscadExports?: Record<string, unknown> | null | undefined;
  sweepResults: { value: number; y: number[][] }[] | null;
  ensembleResult?: EnsembleResult | null | undefined;
  syncedTime?: number | null | undefined;
  onSelectTime?: ((time: number) => void) | undefined;
  onApplyWorstParams?: ((params: Record<string, number>) => void) | undefined;
  availableInspectorSubtabs: Array<{ id: InspectorSubtabId; label: string }>;
  inspectorSubtab: InspectorSubtabId;
  setInspectorSubtab: (tab: InspectorSubtabId) => void;
  hasMultiFileProject: boolean;
  onRevealLine?: ((line: number, identifier?: string) => void) | undefined;
  diagnostics?:
    | readonly {
        readonly severity: "error" | "warning" | "info";
        readonly line: number;
        readonly message: string;
      }[]
    | undefined;
  showHypergraphOverlay?: boolean | undefined;
  onToggleHypergraphOverlay?: ((enabled: boolean) => void) | undefined;
  computeDial?: ComputeDialPreset | undefined;
  onChangeComputeDial?: ((dial: ComputeDialPreset) => void) | undefined;
  onXRayTokenHeatChange?: ((heat: EditorXRayTokenHeat[] | null) => void) | undefined;
  onLoadExampleSource?: ((source: string, dialect: string, uri?: string) => void) | undefined;
  zonotopeWorkbenchState?: ZonotopeWorkbenchState | undefined;
  hypergraphRecord?: EditorRelationalHypergraphRecord | null | undefined;
  onUpdateZonotopeBudgets?: ((patch: Partial<ModalityPerturbationBudgets>) => void) | undefined;
  onAddZonotopeOverride?: ((override: ZonotopePendingOverride) => void) | undefined;
  onSelectZonotopeGroup?: ((groupId: number | null) => void) | undefined;
  onClearPendingOverrides?: (() => void) | undefined;
  onWorstCaseXiChange?: ((xiMap: Record<number, number>) => void) | undefined;
  trainingStudioContext?: TrainingStudioContextInfo | undefined;
  onPreview3dRollout?: RlvrRolloutReplaySectionProps["onPreview3dRollout"];
  pcbSolderMaskColor?: PcbSolderMaskColor | undefined;
  onChangePcbSolderMaskColor?: ((color: PcbSolderMaskColor) => void) | undefined;
  pcbAnalysisMode?: "transient" | "ac" | undefined;
  onChangePcbAnalysisMode?: ((mode: "transient" | "ac") => void) | undefined;
  pcbTargetNets?: string[] | undefined;
  onChangePcbTargetNets?: ((nets: string[]) => void) | undefined;
  pcbAvailableNets?:
    Array<{ net: string; role: "signal" | "power"; totalLengthMm: number; nominalZ0Ohm: number }> | undefined;
}

export const VisualizerInspectorSection: React.FC<VisualizerInspectorSectionProps> = ({
  dialect,
  view,
  splitRatio,
  isFloatingLayout,
  isFullScreenSplitCanvas,
  floatingLeftOffset,
  diagnosticsBottomOffset,
  embed = false,
  topInset,
  hideCenterFloatingToolbar,
  showResultsView,
  setShowResultsView,
  setShowCadView,
  showAnalysisView,
  setShowAnalysisView,
  showVrRotunda,
  setShowVrRotunda,
  showCosimSection,
  cosimDataSource,
  setCosimDataSource,
  handleReplaySession,
  animationControllerRef,
  simulationVariables,
  selectedSimulationVariables,
  handleVariablesLoaded,
  onToggleSimulationVariable,
  recordedSessions,
  selectedTreeClassName,
  nestedModels,
  selectedModelIndex,
  colorMode,
  amplSolveResult,
  simulationStatus,
  documentUri,
  editorValue,
  editor,
  editorRef,
  projectFiles,
  activeFileName,
  onSelectProjectFile,
  onUpdateProjectFile,
  onSimulate,
  localSimulationData,
  pscadComplianceReport,
  pscadExports,
  sweepResults,
  ensembleResult,
  syncedTime,
  onSelectTime,
  onApplyWorstParams,
  availableInspectorSubtabs,
  inspectorSubtab,
  setInspectorSubtab,
  hasMultiFileProject,
  onRevealLine,
  diagnostics,
  showHypergraphOverlay,
  onToggleHypergraphOverlay,
  computeDial,
  onChangeComputeDial,
  onXRayTokenHeatChange,
  onLoadExampleSource,
  zonotopeWorkbenchState,
  hypergraphRecord,
  onUpdateZonotopeBudgets,
  onAddZonotopeOverride,
  onSelectZonotopeGroup,
  onClearPendingOverrides,
  onWorstCaseXiChange,
  trainingStudioContext,
  onPreview3dRollout,
  pcbSolderMaskColor = "green",
  onChangePcbSolderMaskColor,
  pcbAnalysisMode = "transient",
  onChangePcbAnalysisMode,
  pcbTargetNets = [],
  onChangePcbTargetNets,
  pcbAvailableNets = [],
}) => {
  const hasMlArena = useEditorFeatureFlag(["ml_arena", "editor_labs"]);
  const hasVrRotunda = useEditorFeatureFlag(["vr_rotunda", "editor_labs"]);
  const hasDigitalThread = useEditorFeatureFlag(["digital_thread_explorer", "editor_labs"]);
  const hasInspectorRtm = useEditorFeatureFlag(["inspector_rtm_contracts", "editor_labs"]);
  const effectiveShowVrRotunda = hasVrRotunda && showVrRotunda;
  return (
    <>
      {/* Simulation Results and Cosimulation Pane */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          paddingTop: isFloatingLayout ? 70 : hideCenterFloatingToolbar ? 0 : 56,
          paddingLeft: isFloatingLayout ? floatingLeftOffset : 0,
          paddingRight:
            isFullScreenSplitCanvas && view === EditorView.SPLIT_COLUMNS
              ? `calc(${(1 - splitRatio) * 100}% + 12px)`
              : isFloatingLayout
                ? 12
                : 0,
          paddingBottom:
            isFullScreenSplitCanvas && view === EditorView.SPLIT_ROWS
              ? `calc(${(1 - splitRatio) * 100}% + 12px)`
              : isFloatingLayout
                ? Math.max(12, diagnosticsBottomOffset)
                : 0,
          boxSizing: "border-box",
          display: showResultsView && !showAnalysisView && !effectiveShowVrRotunda ? "flex" : "none",
          flexDirection: "column",
          overflow: "hidden",
          minHeight: 0,
          zIndex: showResultsView && !showAnalysisView && !effectiveShowVrRotunda ? 2 : 0,
          backgroundColor: "var(--color-canvas-default)",
        }}
      >
        {!hideCenterFloatingToolbar && showCosimSection && (
          <CosimPanel
            dataSource={cosimDataSource}
            onDataSourceChange={setCosimDataSource}
            colorMode={colorMode}
            onReplaySession={handleReplaySession}
            onPauseReplay={() => animationControllerRef.current?.pause()}
            onVariableSelected={(participantId, variable) => {
              const candidate = simulationVariables.includes(variable)
                ? variable
                : simulationVariables.includes(`${participantId}.${variable}`)
                  ? `${participantId}.${variable}`
                  : variable;
              if (!simulationVariables.includes(candidate)) {
                handleVariablesLoaded([...simulationVariables, candidate]);
              }
              onToggleSimulationVariable?.(candidate);
              if (typeof window !== "undefined") {
                window.dispatchEvent(
                  new CustomEvent("msnet:toggle-simulation-variable", {
                    detail: { participantId, variable: candidate },
                  }),
                );
              }
              setShowVrRotunda(false);
              setShowResultsView(true);
              setShowCadView(false);
              setShowAnalysisView(false);
            }}
            sessions={recordedSessions}
            sessionId={selectedTreeClassName ? `live-${dialect}-${selectedTreeClassName}` : `live-${dialect}-default`}
          />
        )}
        {dialect.toLowerCase() === "ampl" ? (
          <div style={{ flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column" }}>
            <Suspense fallback={null}>
              <AmplOptimizationResults
                result={amplSolveResult ?? null}
                status={simulationStatus}
                documentUri={documentUri}
                documentText={editorValue}
                projectFiles={projectFiles}
                activeFileName={activeFileName}
                onSolve={() => onSimulate?.()}
                onBackToInspector={() => setShowResultsView(false)}
                inspectGeometry={inspectAmplGeometry}
                Constraints2DComponent={AmplConstraints2D}
                Constraints3DComponent={AmplConstraints3D}
                FitnessLandscapeComponent={AmplFitnessLandscape}
                ParetoFrontComponent={AmplParetoFront}
              />
            </Suspense>
          </div>
        ) : localSimulationData || simulationStatus?.status === "failed" ? (
          <InspectorErrorBoundary panelName="Simulation Results" resetKey={`${dialect}:${documentUri ?? ""}`}>
            <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, height: "100%" }}>
              {dialect === "kicad" &&
                !activeFileName?.toLowerCase().endsWith(".kicad_sch") &&
                !editorValue.trimStart().startsWith("(kicad_sch") &&
                (onChangePcbAnalysisMode || pcbAvailableNets.length > 0) && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: "8px",
                      padding: "6px 12px",
                      borderBottom: "1px solid var(--borderColor-default, rgba(128,128,128,0.22))",
                      backgroundColor: colorMode === "dark" ? "rgba(22, 27, 34, 0.72)" : "rgba(246, 248, 250, 0.9)",
                      fontSize: "12px",
                      flexShrink: 0,
                    }}
                  >
                    {onChangePcbAnalysisMode && (
                      <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                        <button
                          type="button"
                          onClick={() => onChangePcbAnalysisMode("transient")}
                          style={{
                            padding: "3px 9px",
                            borderRadius: "6px",
                            fontSize: "11px",
                            fontWeight: pcbAnalysisMode === "transient" ? 600 : 500,
                            border:
                              pcbAnalysisMode === "transient"
                                ? "1px solid var(--color-accent, #2f81f7)"
                                : "1px solid var(--borderColor-default, rgba(128,128,128,0.28))",
                            backgroundColor:
                              pcbAnalysisMode === "transient" ? "rgba(47, 129, 247, 0.16)" : "transparent",
                            color: "inherit",
                            cursor: "pointer",
                          }}
                        >
                          Transient SI/PI
                        </button>
                        <button
                          type="button"
                          onClick={() => onChangePcbAnalysisMode("ac")}
                          style={{
                            padding: "3px 9px",
                            borderRadius: "6px",
                            fontSize: "11px",
                            fontWeight: pcbAnalysisMode === "ac" ? 600 : 500,
                            border:
                              pcbAnalysisMode === "ac"
                                ? "1px solid var(--color-accent, #2f81f7)"
                                : "1px solid var(--borderColor-default, rgba(128,128,128,0.28))",
                            backgroundColor: pcbAnalysisMode === "ac" ? "rgba(47, 129, 247, 0.16)" : "transparent",
                            color: "inherit",
                            cursor: "pointer",
                          }}
                        >
                          AC / PDN Z(f)
                        </button>
                      </div>
                    )}
                    {onChangePcbTargetNets && pcbAvailableNets.length > 0 && (
                      <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "11px" }}>
                        <span style={{ opacity: 0.75 }}>Probe Net:</span>
                        <PrimerSelectMenu
                          ariaLabel="Probe Net"
                          value={pcbTargetNets[0] ?? ""}
                          options={[
                            { value: "", label: "Auto (Top Nets)" },
                            ...pcbAvailableNets.map((n) => ({
                              value: n.net,
                              label: `${n.net} [${n.role === "power" ? "PWR" : "SIG"} · ${n.totalLengthMm.toFixed(1)}mm · Z0≈${n.nominalZ0Ohm.toFixed(0)}Ω]`,
                            })),
                          ]}
                          onChange={(v) => onChangePcbTargetNets(v ? [v] : [])}
                          style={{ maxWidth: "240px", height: 24, fontSize: "11px" }}
                        />
                      </div>
                    )}
                  </div>
                )}
              <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
                <Suspense fallback={null}>
                  <SimulationResults
                    key={`${dialect}\0${documentUri}`}
                    localData={localSimulationData}
                    complianceReport={pscadComplianceReport}
                    pscadExports={(pscadExports ?? undefined) as unknown as SimulationResultsProps["pscadExports"]}
                    sweepResults={sweepResults}
                    ensembleResult={ensembleResult}
                    syncedTime={syncedTime}
                    onSelectTime={onSelectTime}
                    onApplyWorstParams={onApplyWorstParams}
                    simulationVariables={simulationVariables}
                    simulationStatus={simulationStatus}
                    selectedVariables={selectedSimulationVariables}
                    onToggleVariable={onToggleSimulationVariable}
                    onVariablesLoaded={handleVariablesLoaded}
                    error={simulationStatus?.status === "failed" ? simulationStatus.error : null}
                    colorMode={colorMode === "dark" ? "dark" : "light"}
                    compact={Boolean(embed || hideCenterFloatingToolbar)}
                    dialect={dialect}
                    xAxisLabel={
                      dialect === "epanet"
                        ? "time (h)"
                        : dialect === "kicad" &&
                            pcbAnalysisMode === "ac" &&
                            !activeFileName?.toLowerCase().endsWith(".kicad_sch") &&
                            !editorValue.trimStart().startsWith("(kicad_sch")
                          ? "Frequency (Hz)"
                          : undefined
                    }
                    modelName={selectedTreeClassName ?? activeFileName ?? documentUri}
                    onRetry={onSimulate}
                  />
                </Suspense>
              </div>
            </div>
          </InspectorErrorBoundary>
        ) : (
          <div
            style={{
              padding: "32px",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              height: "100%",
              color: "var(--color-fg-muted)",
              gap: "12px",
            }}
          >
            {simulationStatus?.status === "pending" || simulationStatus?.status === "processing" ? (
              <SimulationProgressCard status={simulationStatus} colorMode={colorMode === "dark" ? "dark" : "light"} />
            ) : (
              <>
                <div>Ready to simulate transient response.</div>
                {onSimulate && (
                  <button
                    type="button"
                    onClick={onSimulate}
                    style={{
                      background: "var(--ms-brand, #0e7490)",
                      color: "#ffffff",
                      border: "1px solid var(--ms-brand, #0e7490)",
                      borderRadius: "6px",
                      padding: "6px 14px",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    ▶ Run Simulation
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>

      {/* Secondary Domain Analytical Inspector Pane */}
      <div
        style={{
          position: "absolute",
          inset: 0,
          paddingTop:
            topInset !== undefined
              ? topInset
              : isFloatingLayout
                ? embed
                  ? nestedModels.length > 1
                    ? 88
                    : 56
                  : nestedModels.length > 1
                    ? 104
                    : 68
                : hideCenterFloatingToolbar
                  ? 0
                  : nestedModels.length > 1
                    ? 96
                    : 64,
          paddingLeft: isFloatingLayout ? floatingLeftOffset : 0,
          paddingRight:
            isFullScreenSplitCanvas && view === EditorView.SPLIT_COLUMNS
              ? `calc(${(1 - splitRatio) * 100}% + 12px)`
              : isFloatingLayout
                ? 12
                : 0,
          paddingBottom:
            isFullScreenSplitCanvas && view === EditorView.SPLIT_ROWS
              ? `calc(${(1 - splitRatio) * 100}% + 12px)`
              : isFloatingLayout
                ? Math.max(embed && !hideCenterFloatingToolbar ? 44 : 12, diagnosticsBottomOffset)
                : embed && !hideCenterFloatingToolbar
                  ? Math.max(44, diagnosticsBottomOffset)
                  : diagnosticsBottomOffset,
          boxSizing: "border-box",
          display: showAnalysisView && !effectiveShowVrRotunda ? "flex" : "none",
          flexDirection: "column",
          overflow: "hidden",
          minHeight: 0,
          zIndex: showAnalysisView && !effectiveShowVrRotunda ? 2 : 0,
          backgroundColor: "var(--color-canvas-default)",
        }}
      >
        {availableInspectorSubtabs.length > 1 && (
          <div
            role="tablist"
            aria-label="Inspector Mode"
            style={{
              display: "flex",
              alignItems: "center",
              gap: 2,
              padding: "0 12px",
              borderBottom: "1px solid var(--ms-border, var(--color-border-default, rgba(15,23,42,0.12)))",
              background: "var(--ms-bg-alt, var(--color-canvas-subtle, transparent))",
              overflowX: "auto",
              scrollbarWidth: "thin",
              flexShrink: 0,
            }}
          >
            {availableInspectorSubtabs.map((tab) => {
              const isSelected = inspectorSubtab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => setInspectorSubtab(tab.id)}
                  style={{
                    appearance: "none",
                    background: "transparent",
                    border: "none",
                    borderBottom: isSelected
                      ? "2px solid var(--ms-brand, var(--color-accent-fg, #0891b2))"
                      : "2px solid transparent",
                    color: isSelected
                      ? "var(--ms-text-heading, var(--color-fg-default, inherit))"
                      : "var(--ms-text-2, var(--color-fg-muted, #64748b))",
                    fontWeight: isSelected ? 600 : 500,
                    fontSize: "12.5px",
                    padding: "7px 10px",
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    flexShrink: 0,
                    transition: "color 120ms ease",
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        )}
        <div style={{ flex: 1, minHeight: 0, overflow: "hidden", display: "flex", flexDirection: "column" }}>
          {showAnalysisView && !effectiveShowVrRotunda ? (
            <InspectorErrorBoundary
              panelName={availableInspectorSubtabs.find((t) => t.id === inspectorSubtab)?.label ?? "Inspector"}
              resetKey={`${dialect}:${documentUri ?? ""}:${inspectorSubtab}`}
            >
              {hasMultiFileProject && hasDigitalThread && inspectorSubtab === "thread" ? (
                <EditorDigitalThreadPanel
                  projectFiles={projectFiles}
                  activeFileName={activeFileName}
                  documentUri={documentUri}
                  colorMode={colorMode}
                  onSelectProjectFile={onSelectProjectFile}
                  onUpdateProjectFile={onUpdateProjectFile}
                  onRevealLine={onRevealLine}
                />
              ) : inspectorSubtab === "parity" ? (
                <EditorProjectionParityPanel
                  dialect={dialect}
                  activeFileName={activeFileName}
                  documentUri={documentUri}
                  code={editorValue}
                  projectFiles={projectFiles}
                  colorMode={colorMode}
                  onSelectProjectFile={onSelectProjectFile}
                  onUpdateProjectFile={onUpdateProjectFile}
                  onRevealLine={onRevealLine}
                />
              ) : inspectorSubtab === "calibrate" ? (
                <EditorCalibrationPanel
                  projectFiles={projectFiles}
                  activeFileName={activeFileName}
                  activeCode={editorValue}
                  documentUri={documentUri}
                  colorMode={colorMode}
                  onUpdateProjectFile={onUpdateProjectFile}
                  onCodeChange={(nextCode) => {
                    const targetEditor = editorRef.current ?? editor;
                    const model = targetEditor?.getModel?.();
                    if (targetEditor && model && targetEditor.getValue() !== nextCode) {
                      targetEditor.pushUndoStop();
                      targetEditor.executeEdits("calibration-apply", [
                        { range: model.getFullModelRange(), text: nextCode, forceMoveMarkers: true },
                      ]);
                      targetEditor.pushUndoStop();
                    }
                  }}
                />
              ) : hasInspectorRtm && inspectorSubtab === "rtm" ? (
                <Suspense fallback={<InspectorLoadingSkeleton label="Loading RTM & Contracts…" />}>
                  <EditorRtmContractsPanel
                    documentUri={documentUri ?? "file:///document.mo"}
                    code={editorValue}
                    colorMode={colorMode}
                    onRevealLine={onRevealLine}
                  />
                </Suspense>
              ) : inspectorSubtab === "uq" ? (
                <Suspense fallback={<InspectorLoadingSkeleton label="Loading Optimization & UQ…" />}>
                  <EditorOptimizationUqPanel
                    documentUri={documentUri ?? "file:///document.mo"}
                    dialect={dialect}
                    selectedClassName={selectedTreeClassName ?? nestedModels[selectedModelIndex]?.name ?? undefined}
                    colorMode={colorMode}
                  />
                </Suspense>
              ) : inspectorSubtab === "repl" ? (
                <Suspense fallback={<InspectorLoadingSkeleton label="Loading REPL…" />}>
                  <EditorReplPanel
                    documentUri={documentUri ?? "file:///document.mo"}
                    dialect={dialect}
                    colorMode={colorMode}
                  />
                </Suspense>
              ) : hasMlArena && inspectorSubtab === "studio" ? (
                <Suspense fallback={<InspectorLoadingSkeleton label="Loading RLVR & Zonotope Studio…" />}>
                  <ModelScriptTrainingStudioPanel
                    documentUri={documentUri ?? "file:///document.mo"}
                    dialect={dialect}
                    sourceCode={editorValue}
                    colorMode={colorMode}
                    showHypergraphOverlay={showHypergraphOverlay}
                    onToggleHypergraphOverlay={onToggleHypergraphOverlay}
                    computeDial={computeDial}
                    onChangeComputeDial={onChangeComputeDial}
                    onXRayTokenHeatChange={onXRayTokenHeatChange}
                    onLoadExampleSource={onLoadExampleSource}
                    zonotopeState={zonotopeWorkbenchState}
                    hypergraphRecord={hypergraphRecord}
                    onUpdateZonotopeBudgets={onUpdateZonotopeBudgets}
                    onAddZonotopeOverride={onAddZonotopeOverride}
                    onSelectZonotopeGroup={onSelectZonotopeGroup}
                    onClearPendingOverrides={onClearPendingOverrides}
                    onWorstCaseXiChange={onWorstCaseXiChange}
                    trainingStudioContext={trainingStudioContext}
                    onPreview3dRollout={onPreview3dRollout}
                  />
                </Suspense>
              ) : hasMlArena && inspectorSubtab === "rlvr-sandbox" ? (
                <Suspense fallback={<InspectorLoadingSkeleton label="Loading RLVR Sandbox…" />}>
                  <ModelScriptRlvrSandboxPanel
                    documentUri={documentUri ?? "file:///document.mo"}
                    dialect={dialect}
                    sourceCode={editorValue}
                    activeFileName={activeFileName}
                    diagnostics={diagnostics}
                    localSimulationData={localSimulationData}
                    simulationVariables={simulationVariables}
                    simulationStatus={simulationStatus}
                    onSimulate={onSimulate}
                    onRevealLine={onRevealLine}
                    colorMode={colorMode}
                    {...(onLoadExampleSource ? { onLoadSource: onLoadExampleSource } : {})}
                  />
                </Suspense>
              ) : dialect === "verilog" || dialect === "vhdl" ? (
                <Suspense fallback={<InspectorLoadingSkeleton />}>
                  <EdaTapeoutPanel
                    verilogSource={editorValue}
                    dialect={dialect}
                    projectFiles={projectFiles}
                    activeFileName={activeFileName}
                    colorMode={colorMode}
                  />
                </Suspense>
              ) : dialect === "kicad" || dialect === "atopile" || dialect === "gerber" ? (
                <Suspense fallback={<InspectorLoadingSkeleton />}>
                  <PcbTapeoutPanel
                    source={editorValue}
                    dialect={dialect}
                    projectFiles={projectFiles}
                    activeFileName={activeFileName}
                    colorMode={colorMode}
                    solderMaskColor={pcbSolderMaskColor}
                    onChangeSolderMaskColor={onChangePcbSolderMaskColor}
                    onUpdateProjectFile={onUpdateProjectFile}
                    onOpenInVr={embed || !hasVrRotunda ? undefined : () => setShowVrRotunda(true)}
                    onSourceChange={(nextCode) => {
                      const targetEditor = editorRef.current ?? editor;
                      const model = targetEditor?.getModel?.();
                      if (targetEditor && model && targetEditor.getValue() !== nextCode) {
                        targetEditor.pushUndoStop();
                        targetEditor.executeEdits("kicad-interactive-editor", [
                          { range: model.getFullModelRange(), text: nextCode, forceMoveMarkers: true },
                        ]);
                        targetEditor.pushUndoStop();
                      } else if (activeFileName && onUpdateProjectFile) {
                        onUpdateProjectFile(activeFileName, nextCode);
                      }
                    }}
                  />
                </Suspense>
              ) : (
                <Suspense fallback={<InspectorLoadingSkeleton />}>
                  <PolyglotDomainPanel
                    dialect={dialect}
                    code={editorValue}
                    colorMode={colorMode}
                    isVisible={showAnalysisView && !effectiveShowVrRotunda && inspectorSubtab === "domain"}
                    documentUri={documentUri}
                    activeClassName={selectedTreeClassName ?? nestedModels[selectedModelIndex]?.name ?? undefined}
                    projectFiles={projectFiles}
                    activeFileName={activeFileName}
                    onUpdateProjectFile={onUpdateProjectFile}
                    onRevealLine={onRevealLine}
                    onCodeChange={(nextCode) => {
                      const targetEditor = editorRef.current ?? editor;
                      const model = targetEditor?.getModel?.();
                      if (targetEditor && model && targetEditor.getValue() !== nextCode) {
                        targetEditor.pushUndoStop();
                        targetEditor.executeEdits("pscad-authoring", [
                          { range: model.getFullModelRange(), text: nextCode, forceMoveMarkers: true },
                        ]);
                        targetEditor.pushUndoStop();
                      } else if (activeFileName && onUpdateProjectFile) {
                        onUpdateProjectFile(activeFileName, nextCode);
                      }
                    }}
                  />
                </Suspense>
              )}
            </InspectorErrorBoundary>
          ) : null}
        </div>
      </div>
    </>
  );
};
