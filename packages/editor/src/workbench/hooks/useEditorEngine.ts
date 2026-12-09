// SPDX-License-Identifier: AGPL-3.0-or-later

import { type AmplSolveResultData } from "@modelscript/ampl/ui/AmplOptimizationResults";
import {
  type CadDynamicProperty,
  type GdtOverlayPayload,
  parseMachiningSource,
  simulateMachiningTelemetry,
} from "@modelscript/cad";
import { type CadComponent, type CalloutPin3D, type CameraTour } from "@modelscript/cad-viewer";
import type { AnimationController } from "@modelscript/cad-viewer/animation-controller";
import type { extractCadComponents as ExtractCadComponentsFn } from "@modelscript/cad-viewer/parse-cad-annotations";
import type { PcbDetailLevel, PcbSolderMaskColor } from "@modelscript/eda/ecad";
import type { EnsembleConfig, EnsembleResult } from "@modelscript/simulate";
import type { editor } from "monaco-editor";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getActiveEditorLspHostConfig, useEditorModelingPreferences as useModelingPreferences } from "../../host";
import { extractParametersFromCode } from "../../internal/modelica-params";
import { type HistorianSession } from "../CosimPanel";
import type { EditorView } from "../panels/types";
import { type ExperimentOverrides, type ParameterInfo, type SweepState } from "../SimulationParameters";
import { extractTrackedFramesFromCadComponents } from "../util/ensemble-helpers";
import { getInitialSnapshot } from "../util/initial-snapshot-store";
import {
  compileStepFromSourcesInEditor,
  didOpen,
  executeLspAction,
  getCadComponents,
  getPrimaryClassName,
  getStepMeshesInEditor,
  onSimulationProgress,
  simulate,
} from "../util/lsp-bridge";
import type { CachedEditorStepCompilation } from "../util/step-pairing";
import {
  attachScadKinematicController,
  extractExperimentFromCode,
  hasModelicaClassDeclaration,
  isMillingDialect,
} from "./engine-helpers";
import {
  buildBinaryStlBuffer,
  buildGlbDataUri,
  buildGlbObjectUrl,
  buildVtkXmlBuffer,
  extractStepFilename,
  isStepSource,
  tessellateStepSource,
} from "./step-tessellation";
import { useCadWriteback } from "./useCadWriteback";
export { extractTrackedFramesFromCadComponents };

export {
  buildBinaryStlBuffer,
  buildGlbDataUri,
  buildGlbObjectUrl,
  buildVtkXmlBuffer,
  extractExperimentFromCode,
  extractStepFilename,
  isStepSource,
  tessellateStepSource,
};

export interface SimulationStatusState {
  status: "pending" | "processing" | "completed" | "failed" | "running" | "error" | "idle";
  error?: string | null | undefined;
  progress?: number | undefined;
  message?: string | undefined;
  phase?: string | undefined;
  completedRuns?: number | undefined;
  totalRuns?: number | undefined;
  jobId?: string | undefined;
}

export interface ExperimentMetaState {
  StartTime: number;
  StopTime: number;
  Tolerance: number;
  Interval: number;
  startTime: number;
  stopTime: number;
  tolerance: number;
  interval: number;
  numberOfIntervals: number;
  solver: string;
  flattenerBackend: string;
  diagramAutoLayout: boolean;
  enableExperimentalFeatures: boolean;
}

export interface CachedSimulatorState {
  experiment: ExperimentMetaState;
  dae: {
    experiment: ExperimentMetaState;
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface UseEditorEngineProps {
  dialect?: string | undefined;
  documentUri: string;
  selectedTreeClassName: string | null;
  contextVersion: number;
  content: string;
  editor: editor.ICodeEditor | null;
  showResultsView: boolean;
  setShowResultsView: (v: boolean) => void;
  showCadView?: boolean | undefined;
  isNarrow: boolean;
  setTreeVisible: (v: boolean) => void;
  setView: (v: EditorView) => void;
  currentView?: EditorView | undefined;
  viewDiagramEnum: EditorView;
  viewCodeEnum?: EditorView | undefined;
  initialSimulationVariables?: string[] | undefined;
  initialStartTime?: number | undefined;
  initialStopTime?: number | undefined;
  projectFiles?: Record<string, string> | undefined;
  activeFileName?: string | undefined;
  onUpdateProjectFile?: ((fileName: string, content: string) => void) | undefined;
  /** Optional non-destructive OpenSCAD source with feature-tree modifiers (`*`, `!`, `#`) applied. */
  scadOverrideCode?: string | undefined;
  /** When true, parameter overrides automatically trigger debounced lightweight re-simulation. */
  liveSimulate?: boolean | undefined;
  /** Optional feature timeline rollback index for live CAD truncation. */
  cadRollbackIndex?: number | undefined;
}

function markReadOnlyCadComponents(comps: CadComponent[], lockReason: string): CadComponent[] {
  return comps.map((c) => ({
    ...c,
    transformCapabilities: c.transformCapabilities ?? {
      translate: false,
      rotate: false,
      scale: false,
      lockReason,
    },
  }));
}

export function useEditorEngine({
  dialect = "modelica",
  documentUri,
  selectedTreeClassName,
  contextVersion,
  content,
  editor,
  showResultsView,
  setShowResultsView,
  showCadView = false,
  isNarrow,
  setTreeVisible,
  setView,
  currentView,
  viewDiagramEnum,
  viewCodeEnum,
  initialSimulationVariables,
  initialStartTime,
  initialStopTime,
  projectFiles,
  activeFileName,
  onUpdateProjectFile,
  scadOverrideCode,
  liveSimulate = false,
  cadRollbackIndex,
}: UseEditorEngineProps) {
  const { preferences: modelingPrefs } = useModelingPreferences();
  const liveViewStateRef = useRef({ currentView, showCadView });
  liveViewStateRef.current = { currentView, showCadView };
  const shouldRevealResultsView = () =>
    !liveViewStateRef.current.showCadView &&
    !(viewCodeEnum !== undefined && liveViewStateRef.current.currentView === viewCodeEnum);
  const defaultStopTimeForDialect = dialect === "psse" ? 3.0 : 10;
  const prefStopTime =
    typeof modelingPrefs.defaultStopTime === "number" ? modelingPrefs.defaultStopTime : defaultStopTimeForDialect;
  const prefIntervals =
    typeof modelingPrefs.defaultNumberOfIntervals === "number" ? modelingPrefs.defaultNumberOfIntervals : 500;
  const prefTolerance =
    typeof modelingPrefs.solverTolerance === "number"
      ? modelingPrefs.solverTolerance
      : typeof modelingPrefs.defaultRelativeTolerance === "number"
        ? modelingPrefs.defaultRelativeTolerance
        : 1e-4;
  const prefSolver = typeof modelingPrefs.defaultSolver === "string" ? modelingPrefs.defaultSolver : "cvode";
  const rawFlattenerBackend = modelingPrefs.flattenerBackend;
  const prefFlattenerBackend: "wasm" | "hybrid" | "ts" | "diff" =
    rawFlattenerBackend === "wasm" ||
    rawFlattenerBackend === "hybrid" ||
    rawFlattenerBackend === "ts" ||
    rawFlattenerBackend === "diff"
      ? rawFlattenerBackend
      : "hybrid";
  const prefDiagramAutoLayout =
    typeof modelingPrefs.diagramAutoLayout === "boolean" ? modelingPrefs.diagramAutoLayout : true;
  const prefExperimentalFeatures =
    typeof modelingPrefs.enableExperimentalFeatures === "boolean" ? modelingPrefs.enableExperimentalFeatures : false;

  // ── Live Editor Value Tracking ──
  const [editorValue, setEditorValue] = useState<string>(content);
  const [amplSolveResult, setAmplSolveResult] = useState<AmplSolveResultData | null>(null);
  useEffect(() => {
    setAmplSolveResult(null);
  }, [dialect, documentUri]);
  useEffect(() => {
    setEditorValue(content || editor?.getValue() || "");
  }, [content, editor, contextVersion]);

  useEffect(() => {
    if (!editor) return;
    setEditorValue(editor.getValue());
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const disposable = editor.onDidChangeModelContent(() => {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        setEditorValue(editor.getValue());
      }, 250);
    });
    return () => {
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      disposable.dispose();
    };
  }, [editor]);

  const buildExperimentMeta = useCallback(
    (rawExp?: Record<string, unknown> | null): ExperimentMetaState => {
      const parsedFromSource = extractExperimentFromCode(editorValue);
      const startTime = Number(
        rawExp?.startTime ??
          rawExp?.StartTime ??
          (rawExp ? undefined : initialStartTime) ??
          parsedFromSource?.startTime ??
          0,
      );
      const stopTime = Number(
        rawExp?.stopTime ??
          rawExp?.StopTime ??
          (rawExp ? undefined : initialStopTime) ??
          parsedFromSource?.stopTime ??
          prefStopTime,
      );
      const numberOfIntervals = Number(
        rawExp?.numberOfIntervals ?? rawExp?.NumberOfIntervals ?? parsedFromSource?.numberOfIntervals ?? prefIntervals,
      );
      const interval = Number(
        rawExp?.interval ??
          rawExp?.Interval ??
          parsedFromSource?.interval ??
          (stopTime - startTime) / Math.max(1, numberOfIntervals),
      );
      const tolerance = Number(rawExp?.tolerance ?? rawExp?.Tolerance ?? parsedFromSource?.tolerance ?? prefTolerance);
      const solver = String(rawExp?.solver ?? rawExp?.Solver ?? parsedFromSource?.solver ?? prefSolver);
      return {
        StartTime: startTime,
        StopTime: stopTime,
        Tolerance: tolerance,
        Interval: interval,
        startTime,
        stopTime,
        tolerance,
        interval,
        numberOfIntervals,
        solver,
        flattenerBackend: prefFlattenerBackend,
        diagramAutoLayout: prefDiagramAutoLayout,
        enableExperimentalFeatures: prefExperimentalFeatures,
      };
    },
    [
      editorValue,
      initialStartTime,
      initialStopTime,
      prefStopTime,
      prefIntervals,
      prefTolerance,
      prefSolver,
      prefFlattenerBackend,
      prefDiagramAutoLayout,
      prefExperimentalFeatures,
    ],
  );

  // ── Simulation State ──
  const userSelectionMadeRef = useRef<boolean>(false);
  const [simulationVariables, setSimulationVariables] = useState<string[]>([]);
  const [selectedSimulationVariables, setSelectedSimulationVariables] = useState<string[]>(
    () => initialSimulationVariables ?? [],
  );

  useEffect(() => {
    if (!userSelectionMadeRef.current && initialSimulationVariables && initialSimulationVariables.length > 0) {
      setSelectedSimulationVariables(initialSimulationVariables);
    }
  }, [initialSimulationVariables]);

  const [simulationParameters, setSimulationParameters] = useState<ParameterInfo[]>([]);
  const [parameterOverrides, setParameterOverrides] = useState<Map<string, number>>(new Map());
  const [sweepState, setSweepState] = useState<SweepState | null>(null);
  const [sweepResults, setSweepResults] = useState<{ value: number; y: number[][] }[] | null>(null);
  const [ensembleConfig, setEnsembleConfig] = useState<EnsembleConfig | null>(null);
  const [ensembleResult, setEnsembleResult] = useState<EnsembleResult | null>(null);
  const [syncedSimTime, setSyncedSimTime] = useState<number | null>(null);
  const [simExperiment, setSimExperiment] = useState(() => buildExperimentMeta(null));
  const [experimentOverrides, setExperimentOverrides] = useState<ExperimentOverrides>(() => ({
    equidistant: true,
    ...(initialStartTime !== undefined ? { startTime: initialStartTime } : {}),
    ...(initialStopTime !== undefined ? { stopTime: initialStopTime } : {}),
  }));

  useEffect(() => {
    if (initialStartTime !== undefined || initialStopTime !== undefined) {
      setExperimentOverrides((prev) => ({
        ...prev,
        ...(initialStartTime !== undefined ? { startTime: initialStartTime } : {}),
        ...(initialStopTime !== undefined ? { stopTime: initialStopTime } : {}),
      }));
    }
  }, [initialStartTime, initialStopTime]);

  const [cachedSimulator, setCachedSimulator] = useState<CachedSimulatorState>(() => {
    const initialExp = buildExperimentMeta(null);
    return { experiment: initialExp, dae: { experiment: initialExp } };
  });
  const [simulationStatus, setSimulationStatus] = useState<SimulationStatusState | null>(null);
  const [localSimulationData, setLocalSimulationData] = useState<Record<string, number | string>[] | null>(null);
  const [pscadComplianceReport, setPscadComplianceReport] = useState<unknown>(null);
  const [pscadExports, setPscadExports] = useState<Awaited<ReturnType<typeof simulate>>["pscadExports"] | null>(null);
  const prevSimContextKeyRef = useRef(`${dialect}\0${documentUri}`);
  const simRunIdRef = useRef(0);

  const sameExperimentMeta = useCallback(
    (a: ExperimentMetaState | null | undefined, b: ExperimentMetaState) =>
      Boolean(a) &&
      a?.startTime === b.startTime &&
      a?.stopTime === b.stopTime &&
      a?.numberOfIntervals === b.numberOfIntervals &&
      a?.interval === b.interval &&
      a?.tolerance === b.tolerance &&
      a?.solver === b.solver,
    [],
  );

  // Keep simExperiment & cachedSimulator synced with source @experiment(...) annotations and user preferences
  useEffect(() => {
    const nextExp = buildExperimentMeta(null);
    setSimExperiment((prev) => (sameExperimentMeta(prev, nextExp) ? prev : nextExp));
    setCachedSimulator((prev) => {
      if (sameExperimentMeta(prev?.experiment, nextExp)) {
        return prev;
      }
      return {
        ...(prev ?? {}),
        experiment: nextExp,
        dae: {
          ...(prev?.dae ?? {}),
          experiment: nextExp,
        },
      };
    });
  }, [buildExperimentMeta, sameExperimentMeta]);

  // ── CAD & 3D Animation State ──
  const [cadComponents, setCadComponents] = useState<CadComponent[]>([]);
  const [isCadLoading, setIsCadLoading] = useState<boolean>(false);
  const [cadCameraTour, setCadCameraTour] = useState<CameraTour | null>(null);
  const [cadCallouts, setCadCallouts] = useState<CalloutPin3D[] | null>(null);
  const [pcbSolderMaskColor, setPcbSolderMaskColor] = useState<PcbSolderMaskColor>("green");
  const [pcbDetailLevel, setPcbDetailLevel] = useState<PcbDetailLevel>("high");
  const [pcbHeatmapEnabled, setPcbHeatmapEnabled] = useState<boolean>(false);
  const [pcbAnalysisMode, setPcbAnalysisMode] = useState<"transient" | "ac">("transient");
  const [pcbTargetNets, setPcbTargetNets] = useState<string[]>([]);
  const [pcbAvailableNets, setPcbAvailableNets] = useState<
    Array<{ net: string; role: "signal" | "power"; totalLengthMm: number; nominalZ0Ohm: number }>
  >([]);
  const [gdtOverlay, setGdtOverlay] = useState<GdtOverlayPayload | null>(null);
  const lastCompiledStepRef = useRef<CachedEditorStepCompilation | null>(null);
  const lastScadCadSigRef = useRef<string | null>(null);
  const lastNonScadCadSigRef = useRef<string | null>(null);
  const [vtkBuffer, setVtkBuffer] = useState<Uint8Array | null>(null);
  const animationControllerRef = useRef<AnimationController | null>(null);
  const lastSimTrajectoryRef = useRef<{ t: number[]; y: number[][]; states: string[] } | null>(null);
  const activeCadBlobUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const nextUrls = new Set<string>();
    for (const comp of cadComponents) {
      const uri = comp.cad?.uri;
      if (typeof uri === "string" && uri.startsWith("blob:")) {
        nextUrls.add(uri);
      }
    }
    const prevUrls = activeCadBlobUrlsRef.current;
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      for (const oldUrl of prevUrls) {
        if (!nextUrls.has(oldUrl)) {
          try {
            URL.revokeObjectURL(oldUrl);
          } catch {
            // Ignore revoke errors
          }
        }
      }
    }
    activeCadBlobUrlsRef.current = nextUrls;
  }, [cadComponents]);

  useEffect(() => {
    return () => {
      if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        for (const url of activeCadBlobUrlsRef.current) {
          try {
            URL.revokeObjectURL(url);
          } catch {
            // Ignore revoke errors
          }
        }
      }
      activeCadBlobUrlsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    const nextKey = `${dialect}\0${documentUri}`;
    if (prevSimContextKeyRef.current === nextKey) return;
    prevSimContextKeyRef.current = nextKey;
    simRunIdRef.current += 1;
    userSelectionMadeRef.current = false;
    lastSimTrajectoryRef.current = null;
    setSimulationVariables([]);
    setSelectedSimulationVariables([]);
    setLocalSimulationData(null);
    setSimulationStatus(null);
    setAmplSolveResult(null);
    setSweepResults(null);
    setSweepState(null);
    setEnsembleResult(null);
    setEnsembleConfig(null);
    setSyncedSimTime(null);
    setExperimentOverrides({
      equidistant: true,
      ...(initialStartTime !== undefined ? { startTime: initialStartTime } : {}),
      ...(initialStopTime !== undefined ? { stopTime: initialStopTime } : {}),
    });
    setPscadComplianceReport(null);
    setPscadExports(null);
    setSimulationParameters([]);
    setParameterOverrides(new Map());
    if (animationControllerRef.current) {
      animationControllerRef.current.stop();
      animationControllerRef.current = null;
      setAnimationMode("stopped");
    }
  }, [dialect, documentUri]);
  const [animationMode, setAnimationMode] = useState<"stopped" | "playing" | "paused" | "live">("stopped");
  const [cosimDataSource, setCosimDataSource] = useState<"local" | "mqtt-live" | "historian-replay">("local");
  const mqttSessionId = selectedTreeClassName ? `live-${dialect}-${selectedTreeClassName}` : `live-${dialect}-default`;
  const [mqttLatestValues, setMqttLatestValues] = useState<Map<string, number>>(() => new Map());

  // ── Ribbon Parameters ──
  const ribbonParams = useMemo(() => {
    if (simulationParameters.length > 0) return simulationParameters;
    return extractParametersFromCode(editorValue);
  }, [simulationParameters, editorValue]);

  const handleParameterChange = useCallback((name: string, value: number) => {
    setParameterOverrides((prev) => {
      if (prev.get(name) === value) return prev;
      const next = new Map(prev);
      next.set(name, value);
      return next;
    });
  }, []);

  const handleParameterReset = useCallback((name: string) => {
    setParameterOverrides((prev) => {
      if (!prev.has(name)) return prev;
      const next = new Map(prev);
      next.delete(name);
      return next;
    });
  }, []);

  const handleRibbonParamChange = handleParameterChange;
  const handleRibbonParamReset = handleParameterReset;

  const handleExperimentOverrideChange = useCallback(
    <K extends keyof ExperimentOverrides>(name: K, value: ExperimentOverrides[K]) => {
      setExperimentOverrides((prev) => {
        if (prev[name] === value) return prev;
        return {
          ...prev,
          [name]: value,
        };
      });
    },
    [],
  );

  const handleExperimentOverrideReset = useCallback((name: keyof ExperimentOverrides) => {
    setExperimentOverrides((prev) => {
      if (!(name in prev)) return prev;
      const { [name]: _omitted, ...rest } = prev;
      return rest;
    });
  }, []);

  const setUserSelectedSimulationVariables = useCallback((action: React.SetStateAction<string[]>) => {
    // Programmatic resets pass [] explicitly; only treat non-empty or functional updates as user selections
    if (Array.isArray(action) && action.length === 0) {
      userSelectionMadeRef.current = false;
    } else {
      userSelectionMadeRef.current = true;
    }
    setSelectedSimulationVariables(action);
  }, []);

  const handleToggleSimulationVariable = useCallback((variable: string) => {
    userSelectionMadeRef.current = true;
    setSelectedSimulationVariables((prev) =>
      prev.includes(variable) ? prev.filter((v) => v !== variable) : [...prev, variable],
    );
  }, []);

  const handleVariablesLoaded = useCallback((variables: string[]) => {
    setSimulationVariables((prev) =>
      prev.length === variables.length && prev.every((v, i) => v === variables[i]) ? prev : variables,
    );
    setSelectedSimulationVariables((prev) => {
      if (prev.length > 0 || userSelectionMadeRef.current || variables.length === 0) return prev;
      return variables.slice(0, 3);
    });
  }, []);

  // Listen for variable selection events from CosimPanel in EditorVisualizerPane
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onCosimVariableToggle = (e: Event) => {
      const detail = (e as CustomEvent<{ participantId?: string; variable?: string }>).detail;
      const variable = detail?.variable;
      if (!variable) return;
      userSelectionMadeRef.current = true;
      setSimulationVariables((prev) => (prev.includes(variable) ? prev : [...prev, variable]));
      setSelectedSimulationVariables((prev) =>
        prev.includes(variable) ? prev.filter((v) => v !== variable) : [...prev, variable],
      );
      setShowResultsView(true);
    };
    window.addEventListener("msnet:toggle-simulation-variable", onCosimVariableToggle);
    return () => window.removeEventListener("msnet:toggle-simulation-variable", onCosimVariableToggle);
  }, [setShowResultsView]);

  // ── Live MQTT sync (dynamically loads mqtt only when live streaming is enabled) ──
  useEffect(() => {
    if (cosimDataSource !== "mqtt-live") {
      setMqttLatestValues((prev) => (prev.size > 0 ? new Map() : prev));
      return;
    }
    let cancelled = false;
    let cleanup: (() => void) | undefined;

    void import("../util/mqtt-client")
      .then(({ getEditorMqttClient }) => {
        if (cancelled) return;
        const client = getEditorMqttClient();
        const ctrl = animationControllerRef.current;
        if (ctrl) {
          ctrl.goLive();
        }
        const pids = Array.from(client.participants.keys());
        for (const pid of pids) {
          client.subscribeParticipant(mqttSessionId, pid);
        }
        const unsub = client.onVariableUpdate((participantId, variable, value) => {
          const now = Date.now() / 1000;
          const controller = animationControllerRef.current;
          if (controller) {
            if (controller.mode !== "live") controller.goLive();
            controller.pushLiveValue(variable, value, now);
            controller.pushLiveValue(`${participantId}.${variable}`, value, now);
          }
          setMqttLatestValues((prev) => {
            const next = new Map(prev);
            next.set(`${participantId}/${variable}`, value);
            return next;
          });
          setLocalSimulationData((prev) => {
            const last = prev && prev.length > 0 ? prev[prev.length - 1] : {};
            const row: Record<string, number | string> = {
              ...last,
              time: now,
              [variable]: value,
              [`${participantId}.${variable}`]: value,
            };
            const next = prev ? [...prev, row] : [row];
            return next.length > 1500 ? next.slice(next.length - 1500) : next;
          });
        });
        cleanup = () => {
          unsub();
          for (const pid of pids) {
            client.unsubscribeParticipant(mqttSessionId, pid);
          }
        };
      })
      .catch(() => {
        // Non-fatal if MQTT client fails to load dynamically
      });

    return () => {
      cancelled = true;
      cleanup?.();
    };
  }, [cosimDataSource, mqttSessionId]);

  // ── Historian Session Replay ──
  const handleReplaySession = useCallback(
    (session: HistorianSession, speed: number) => {
      const sessionExt = session as HistorianSession & {
        chartData?: Record<string, number>[];
        rows?: Record<string, number>[];
      };
      const rawRows: Record<string, number>[] =
        sessionExt.chartData ?? sessionExt.rows ?? (localSimulationData as Record<string, number>[] | null) ?? [];

      if (!rawRows || rawRows.length === 0) {
        return;
      }

      const t = rawRows.map((r, i) => (typeof r["time"] === "number" ? r["time"] : Number(r["time"]) || i * 0.1));
      const stateNames = Object.keys(rawRows[0] ?? {}).filter((k) => k !== "time");
      if (stateNames.length === 0) return;

      const y: number[][] = rawRows.map((row) => stateNames.map((name) => Number(row[name]) || 0));

      void import("@modelscript/cad-viewer/animation-controller")
        .then(({ AnimationController }) => {
          let controller = animationControllerRef.current;
          if (!controller) {
            controller = new AnimationController();
            controller.onStateChange((s) => setAnimationMode(s.mode));
            animationControllerRef.current = controller;
          }
          controller.loadTimeseries(t, y, stateNames);
          controller.setSpeed(speed);
          controller.play();
        })
        .catch(() => {
          // Non-fatal if animation controller fails to load dynamically
        });

      setLocalSimulationData(rawRows);
      setSimulationStatus({ status: "completed", error: null });
    },
    [localSimulationData, setAnimationMode],
  );

  const {
    handleSaveCadBindings,
    handleCommitCadGizmoDelta,
    handleCommitCadDimensionDelta,
    handleCommitCadFaceTag,
    handleCommitCadAssemblyJoint,
    handleCommitCadPushPull,
    handleCommitCadEdgeBlend,
    handleCommitCadShell,
    handleCommitCadDeleteFace,
    handlePromoteStepToMsx,
    handleCommitCadSketch,
    handleCommitCadPattern,
    handleToggleSuppressCadFeature,
    handleUpdateCadParameter,
    handleEditCadFeature,
    handleCommitCadMate,
    handleCommitCadHole,
    handleCommitCadMirror,
    handleCommitCadDraft,
  } = useCadWriteback({
    editor,
    editorValue,
    documentUri,
    dialect,
    setCadComponents,
    onSourceUpdated: (nextSource) => {
      setEditorValue(nextSource);
      if (activeFileName) {
        onUpdateProjectFile?.(activeFileName, nextSource);
      }
    },
    onPromotedOverlayFile: (fileName, content) => {
      onUpdateProjectFile?.(fileName, content);
    },
  });

  const prevCadTargetRef = useRef<string>(`${dialect}\0${documentUri}`);
  useEffect(() => {
    const target = `${dialect}\0${documentUri}`;
    if (prevCadTargetRef.current !== target) {
      prevCadTargetRef.current = target;
      lastNonScadCadSigRef.current = null;
      lastScadCadSigRef.current = null;
      setCadComponents([]);
      setIsCadLoading(dialect !== "sysml2" && dialect !== "sysml");
      setCadCameraTour(null);
      setCadCallouts(null);
      setGdtOverlay(null);
      setVtkBuffer(null);
    }
  }, [dialect, documentUri]);

  // ── Fetch CAD annotations or tessellate direct STEP / OpenSCAD 3D geometry ──
  useEffect(() => {
    if (dialect === "sysml2" || dialect === "sysml") {
      setIsCadLoading(false);
      return;
    }
    if (
      !showCadView &&
      dialect !== "step" &&
      dialect !== "scad" &&
      dialect !== "qif" &&
      dialect !== "urdf" &&
      dialect !== "usd" &&
      dialect !== "three-mf" &&
      dialect !== "obj" &&
      dialect !== "stl" &&
      dialect !== "gdsii"
    ) {
      setIsCadLoading(false);
      return;
    }
    let cancelled = false;

    const runClassicCad = (onSettled?: () => void) => {
      const stepFileDirective = extractStepFilename(editorValue);
      if (stepFileDirective && !selectedTreeClassName) {
        setVtkBuffer(null);
        getStepMeshesInEditor(documentUri, editorValue)
          .then(async (meshes) => {
            if (cancelled) return;
            const occtComps =
              Array.isArray(meshes) && meshes.length > 0
                ? (await import("../util/step-pairing")).stepMeshesToCadComponents(meshes, "step://occt")
                : [];
            if (cancelled) return;
            if (occtComps.length > 0) {
              setCadComponents(markReadOnlyCadComponents(occtComps, "STEP B-Rep meshes are read-only."));
            } else {
              const { components: stepComps } = tessellateStepSource(editorValue);
              setCadComponents(markReadOnlyCadComponents(stepComps, "STEP B-Rep meshes are read-only."));
            }
            onSettled?.();
          })
          .catch(() => {
            if (cancelled) return;
            const { components: stepComps } = tessellateStepSource(editorValue);
            setCadComponents(markReadOnlyCadComponents(stepComps, "STEP B-Rep meshes are read-only."));
            onSettled?.();
          });
        return;
      }

      setVtkBuffer(null);

      getCadComponents(documentUri, selectedTreeClassName || "", editorValue, { rollbackIndex: cadRollbackIndex })
        .then(async (components) => {
          if (cancelled) return;
          let parsed: CadComponent[] =
            Array.isArray(components) && components.length > 0
              ? (await import("@modelscript/cad-viewer/parse-cad-annotations")).extractCadComponents(
                  components as unknown as Parameters<typeof ExtractCadComponentsFn>[0],
                )
              : [];
          if (cancelled) return;
          if ((!parsed || parsed.length === 0) && stepFileDirective) {
            const { components: stepComps } = tessellateStepSource(editorValue);
            setVtkBuffer(null);
            parsed = markReadOnlyCadComponents(stepComps, "STEP B-Rep meshes are read-only.");
          }
          setCadComponents(parsed);
          onSettled?.();

          let ctrl = animationControllerRef.current;
          if (!ctrl && parsed.length > 0) {
            const { AnimationController } = await import("@modelscript/cad-viewer/animation-controller");
            if (cancelled) return;
            ctrl = animationControllerRef.current;
            if (!ctrl) {
              ctrl = new AnimationController();
              ctrl.onStateChange((s) => setAnimationMode(s.mode));
              animationControllerRef.current = ctrl;
            }
          }

          if (ctrl && parsed.length > 0) {
            ctrl.setBindings(
              parsed
                .filter((c) => c.dynamicBindings && c.dynamicBindings.length > 0)
                .map((c) => ({
                  componentName: c.name,
                  bindings: c.dynamicBindings!.map((b) => {
                    const ext = b as {
                      property: string;
                      index?: number;
                      variable: string;
                      unit?: string;
                      scaleFactor?: number;
                      scale?: number;
                    };
                    return {
                      property: ext.property as CadDynamicProperty,
                      index: ext.index,
                      variable: ext.variable,
                      unit: ext.unit,
                      scaleFactor: ext.scaleFactor ?? ext.scale,
                    };
                  }),
                })),
            );
            for (const comp of parsed) {
              const cadObj: {
                position?: [number, number, number];
                rotation?: [number, number, number];
                scale?: [number, number, number];
              } = typeof comp.cad === "object" && comp.cad ? comp.cad : {};
              ctrl.setDefault(comp.name, {
                position: cadObj.position ?? [0, 0, 0],
                rotation: cadObj.rotation ?? [0, 0, 0],
                scale: cadObj.scale ?? [1, 1, 1],
                ...(comp.defaults ?? {}),
              });
            }
            if (lastSimTrajectoryRef.current && !ctrl.hasData) {
              ctrl.loadTimeseries(
                lastSimTrajectoryRef.current.t,
                lastSimTrajectoryRef.current.y,
                lastSimTrajectoryRef.current.states,
              );
              if (parsed.some((c) => c.dynamicBindings && c.dynamicBindings.length > 0)) {
                ctrl.play();
              }
            }
          }
        })
        .catch((e: unknown) => {
          if (!cancelled) {
            console.error("Failed to fetch CAD components:", e);
            onSettled?.();
          }
        });
    };

    let scadTimerId: ReturnType<typeof setTimeout> | undefined;
    const isStepText = isStepSource(editorValue, dialect);

    const runCadPipeline = async (): Promise<void> => {
      const { buildEditorEffectiveFileMap, compileEditorOptionAAssembly, stepMeshesToCadComponents } =
        await import("../util/step-pairing");
      if (cancelled) return;
      const { files: effectiveFiles, activePath } = buildEditorEffectiveFileMap(
        projectFiles,
        activeFileName,
        documentUri,
        dialect,
        editorValue,
      );

      const runScadLspFallback = (clearOnEmpty = false, onSettled?: () => void, sourceOverride?: string) => {
        const targetSource = sourceOverride ?? editorValue;
        getCadComponents(documentUri, undefined, targetSource)
          .then(async (components) => {
            if (cancelled) return;
            if (!Array.isArray(components) || components.length === 0) {
              if (clearOnEmpty) {
                setVtkBuffer(null);
                setCadComponents([]);
              }
              onSettled?.();
              return;
            }
            const mapped: CadComponent[] = components.map((c, idx: number) => {
              const cadObj =
                typeof c.cad === "object" && c.cad
                  ? c.cad
                  : { uri: typeof c.cad === "string" ? c.cad : `scad://part_${idx}` };
              return {
                name: c.name || `part_${idx + 1}`,
                cad: cadObj,
                proceduralMesh: c.proceduralMesh,
                ports: Array.isArray(c.ports) ? (c.ports as CadComponent["ports"]) : [],
                dynamicBindings: Array.isArray(c.dynamicBindings) ? c.dynamicBindings : [],
                defaults: c.defaults,
                shapeType: c.shapeType,
                sourceMetadata: c.sourceMetadata as CadComponent["sourceMetadata"],
              };
            });
            setVtkBuffer(null);
            const attached = await attachScadKinematicController(
              targetSource,
              mapped,
              animationControllerRef,
              setAnimationMode,
            );
            if (cancelled) return;
            setCadComponents(attached);
            onSettled?.();
          })
          .catch(() => {
            if (cancelled) return;
            onSettled?.();
          });
      };

      if (dialect === "scad") {
        lastNonScadCadSigRef.current = null;
        if (!editorValue.trim()) {
          lastScadCadSigRef.current = null;
          setIsCadLoading(false);
          return;
        }
        const pairedNonScadPaths = Object.keys(effectiveFiles)
          .filter((p) => p !== activePath && /\.(qif|step|stp|p21|mo)$/i.test(p))
          .sort();
        const hasPairedNonScadArtifacts = pairedNonScadPaths.length > 0;
        const pairedSig = pairedNonScadPaths
          .map((p) => {
            const val = effectiveFiles[p] ?? "";
            // Ignore writebacks of our own compiled STEP artifact to avoid re-triggering compilation
            if (/\.(step|stp|p21)$/i.test(p) && lastCompiledStepRef.current?.result.stepText === val) {
              return `${p}:<compiled>`;
            }
            return `${p}:${val.length}:${val.slice(0, 64)}`;
          })
          .join("\0");
        const effectiveScadCode = scadOverrideCode ?? editorValue;
        const hasFeatureOverride = Boolean(scadOverrideCode && scadOverrideCode !== editorValue);
        const scadSig = `${documentUri}\0${effectiveScadCode}\0${pairedSig}\0${hasFeatureOverride ? "ov" : "base"}`;
        if (lastScadCadSigRef.current === scadSig) {
          setIsCadLoading(false);
          return;
        }
        setIsCadLoading(true);
        const wasFeatureOverride = Boolean(lastScadCadSigRef.current?.endsWith("\0ov"));
        const markScadSettled = () => {
          if (!cancelled) {
            lastScadCadSigRef.current = scadSig;
            setIsCadLoading(false);
          }
        };

        if (hasFeatureOverride) {
          setGdtOverlay(null);
          runScadLspFallback(true, markScadSettled, effectiveScadCode);
          return;
        }

        const isInitialScadRender = lastScadCadSigRef.current === null || wasFeatureOverride;
        const debounceMs = isInitialScadRender ? 0 : 450;

        scadTimerId = setTimeout(() => {
          if (cancelled) return;
          setCadCameraTour(null);

          if (!hasPairedNonScadArtifacts) {
            setGdtOverlay(null);
            runScadLspFallback(false, markScadSettled, editorValue);
            return;
          }

          void compileEditorOptionAAssembly({
            files: effectiveFiles,
            activePath,
            dialect,
            documentUri,
            isStepText: false,
            cachedCompilation: lastCompiledStepRef.current,
            compileStepFromSources: compileStepFromSourcesInEditor,
            getStepMeshes: getStepMeshesInEditor,
          })
            .then(async (outcome) => {
              if (cancelled) return;
              if (outcome) {
                if (outcome.cachedCompilation) {
                  lastCompiledStepRef.current = outcome.cachedCompilation;
                }
                setGdtOverlay(outcome.gdtOverlay);
                if (outcome.updatedStepArtifact && outcome.stepPath && outcome.stepText !== undefined) {
                  onUpdateProjectFile?.(outcome.stepPath, outcome.stepText);
                }
                if (outcome.components.length > 0) {
                  const scadCode =
                    (outcome.pairing?.scadPath ? effectiveFiles[outcome.pairing.scadPath] : undefined) ?? editorValue;
                  const annotatedComps = outcome.components.map((c) =>
                    c.sourceMetadata
                      ? c
                      : {
                          ...c,
                          transformCapabilities: c.transformCapabilities ?? {
                            translate: false,
                            rotate: false,
                            scale: false,
                            lockReason: "Compiled STEP B-Rep meshes without source offsets are read-only.",
                          },
                        },
                  );
                  setVtkBuffer(null);
                  const attached = await attachScadKinematicController(
                    scadCode,
                    annotatedComps,
                    animationControllerRef,
                    setAnimationMode,
                    outcome.spools,
                    outcome.telemetry,
                  );
                  if (cancelled) return;
                  setCadComponents(attached);
                  markScadSettled();
                  return;
                }
              } else {
                setGdtOverlay(null);
              }
              runScadLspFallback(true, markScadSettled);
            })
            .catch(() => {
              if (cancelled) return;
              setGdtOverlay(null);
              runScadLspFallback(true, markScadSettled);
            });
        }, debounceMs);

        return;
      }

      lastScadCadSigRef.current = null;

      const pairedCadPaths = Object.keys(effectiveFiles)
        .filter((p) => p !== activePath && /\.(scad|qif|step|stp|p21|mo)$/i.test(p))
        .sort();
      const pairedNonScadSig = pairedCadPaths
        .map((p) => {
          const val = effectiveFiles[p] ?? "";
          if (/\.(step|stp|p21)$/i.test(p) && lastCompiledStepRef.current?.result.stepText === val) {
            return `${p}:<compiled>`;
          }
          return `${p}:${val.length}:${val.slice(0, 64)}`;
        })
        .join("\0");
      const nonScadSig = `${documentUri}\0${dialect}\0${selectedTreeClassName ?? ""}\0${activePath}\0${pcbSolderMaskColor}\0${pcbDetailLevel}\0${pcbHeatmapEnabled ? "1" : "0"}\0${cadRollbackIndex ?? "all"}\0${editorValue}\0${pairedNonScadSig}`;
      if (lastNonScadCadSigRef.current === nonScadSig) {
        setIsCadLoading(false);
        return;
      }
      setIsCadLoading(true);
      const markNonScadSettled = () => {
        if (!cancelled) {
          lastNonScadCadSigRef.current = nonScadSig;
          setIsCadLoading(false);
        }
      };

      if (
        dialect !== "gdsii" &&
        dialect !== "psse" &&
        dialect !== "verilog" &&
        dialect !== "vhdl" &&
        dialect !== "urdf" &&
        dialect !== "usd" &&
        dialect !== "kicad" &&
        dialect !== "atopile" &&
        dialect !== "gerber"
      ) {
        setCadCameraTour(null);
      }
      if (dialect !== "kicad" && dialect !== "atopile" && dialect !== "gerber") {
        setCadCallouts(null);
      }

      if (isStepText) {
        const [{ resolveStepPairingFromFileMap }, { extractQifGdtOverlay, extractStepGdtOverlay }] = await Promise.all([
          import("@modelscript/cad/step-provenance"),
          import("@modelscript/cad/gdt-overlay"),
        ]);
        if (cancelled) return;
        const stepPairing = resolveStepPairingFromFileMap(effectiveFiles, activePath);
        const pairedQifText = stepPairing?.qifPath ? effectiveFiles[stepPairing.qifPath] : undefined;
        const stepOverlay = extractStepGdtOverlay(editorValue, pairedQifText);
        const rawOverlay =
          stepOverlay.callouts.length > 0 || stepOverlay.datums.length > 0
            ? stepOverlay
            : pairedQifText
              ? extractQifGdtOverlay(pairedQifText)
              : stepOverlay;
        setGdtOverlay(rawOverlay.callouts.length > 0 || rawOverlay.datums.length > 0 ? rawOverlay : null);
        setVtkBuffer(null);
        void getStepMeshesInEditor(documentUri, editorValue)
          .then((meshes) => {
            if (cancelled) return;
            const occtComps =
              Array.isArray(meshes) && meshes.length > 0 ? stepMeshesToCadComponents(meshes, "step://occt") : [];
            if (occtComps.length > 0) {
              setCadComponents(markReadOnlyCadComponents(occtComps, "STEP B-Rep meshes are read-only."));
            } else {
              const { components: stepComps } = tessellateStepSource(editorValue);
              setCadComponents(markReadOnlyCadComponents(stepComps, "STEP B-Rep meshes are read-only."));
            }
            markNonScadSettled();
          })
          .catch(() => {
            if (cancelled) return;
            const { components: stepComps } = tessellateStepSource(editorValue);
            setCadComponents(markReadOnlyCadComponents(stepComps, "STEP B-Rep meshes are read-only."));
            markNonScadSettled();
          });
        return;
      } else if (dialect === "usd") {
        void import("@modelscript/usd/cad")
          .then(({ extractUsdCadComponents, extractUsdCameraTour }) => {
            if (cancelled) return;
            const usdComps = extractUsdCadComponents(editorValue);
            const usdTour = extractUsdCameraTour(usdComps, activeFileName || "USD Stage");
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents(markReadOnlyCadComponents(usdComps as CadComponent[], "USD stage meshes are read-only."));
            setCadCameraTour(usdTour);
            markNonScadSettled();
          })
          .catch(() => {
            if (cancelled) return;
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents([]);
            setCadCameraTour(null);
            setIsCadLoading(false);
          });
        return;
      } else if (dialect === "urdf") {
        void Promise.all([import("@modelscript/urdf"), import("@modelscript/cad")])
          .then(([{ parseUrdf, urdfToCadShapes, urdfToCameraTour }, cad]) => {
            if (cancelled) return;
            const robot = parseUrdf(editorValue);
            const shapes = urdfToCadShapes(robot);
            const urdfTour = urdfToCameraTour(robot);
            const visIdxByLink = new Map<string, number>();
            const urdfComps: CadComponent[] = shapes.map((s) => {
              const visIdx = visIdxByLink.get(s.linkName) ?? 0;
              visIdxByLink.set(s.linkName, visIdx + 1);
              let vertices: number[] | null = null;
              let indices: number[] | null = null;
              let normals: number[] | null = null;

              if (s.type === "mesh" && s.meshFilename) {
                const cleanName = s.meshFilename.replace(/^package:\/\/[^/]+\//, "").replace(/^file:\/\//, "");
                const baseName = cleanName.split("/").pop()?.toLowerCase() ?? "";
                const matchedEntry = Object.entries(effectiveFiles).find(([p]) => {
                  const lower = p.toLowerCase();
                  return lower.endsWith(cleanName.toLowerCase()) || (baseName && lower.endsWith(`/${baseName}`));
                });
                if (matchedEntry) {
                  try {
                    const raw = matchedEntry[1];
                    const loaded = baseName.endsWith(".stl")
                      ? cad.parseStlMesh(raw)
                      : baseName.endsWith(".obj")
                        ? cad.parseObjMesh(raw)
                        : baseName.endsWith(".dae")
                          ? cad.parseColladaMesh(raw)
                          : null;
                    if (loaded && loaded.vertices.length > 0) {
                      const sx = s.dimensions.x || 1;
                      const sy = s.dimensions.y || 1;
                      const sz = s.dimensions.z || 1;
                      vertices = new Array<number>(loaded.vertices.length);
                      for (let i = 0; i < loaded.vertices.length; i += 3) {
                        vertices[i] = loaded.vertices[i]! * sx;
                        vertices[i + 1] = loaded.vertices[i + 1]! * sy;
                        vertices[i + 2] = loaded.vertices[i + 2]! * sz;
                      }
                      indices = Array.from(loaded.indices);
                      normals = Array.from(loaded.normals);
                    }
                  } catch {
                    // Fall back to primitive solid below
                  }
                }
              }

              if (!vertices || !indices || !normals) {
                const solid =
                  s.type === "cylinder"
                    ? cad.cylinder({
                        radius: Math.max(1e-4, s.dimensions.x / 2),
                        height: Math.max(1e-4, s.dimensions.z),
                      })
                    : s.type === "sphere"
                      ? cad.sphere({ radius: Math.max(1e-4, s.dimensions.x / 2) })
                      : cad.box({
                          width: Math.max(1e-4, s.dimensions.x),
                          height: Math.max(1e-4, s.dimensions.y),
                          depth: Math.max(1e-4, s.dimensions.z),
                        });
                const mesh = cad.ManifoldWorker.evaluateSolid(solid);
                vertices = Array.from(mesh.vertices);
                indices = Array.from(mesh.indices);
                normals = Array.from(mesh.normals);
              }

              // Convert URDF Z-up (x, y, z) -> Three.js Y-up (x, z, -y) via R_x(-pi/2)
              const cx = Math.cos(s.rotation.x);
              const sx = Math.sin(s.rotation.x);
              const cy = Math.cos(s.rotation.y);
              const sy = Math.sin(s.rotation.y);
              const cz = Math.cos(s.rotation.z);
              const sz = Math.sin(s.rotation.z);
              // Intrinsic XYZ matrix R = R_x * R_y * R_z (only entries needed after R_x(-pi/2) * R)
              const r00 = cy * cz;
              const r01 = -cy * sz;
              const r02 = sy;
              const r11 = cx * cz - sx * sy * sz;
              const r12 = -sx * cy;
              const r21 = sx * cz + cx * sy * sz;
              const r22 = cx * cy;
              // Multiply by R_x(-pi/2) = [[1,0,0],[0,0,1],[0,-1,0]] -> rows: [r0, r2, -r1]
              const y00 = r00;
              const y01 = r01;
              const y02 = r02;
              const y11 = r21;
              const y12 = r22;
              const y21 = -r11;
              const y22 = -r12;
              const syY = Math.max(-1, Math.min(1, y02));
              const ey = Math.asin(syY);
              const ex = Math.abs(syY) < 0.999999 ? Math.atan2(-y12, y22) : Math.atan2(y21, y11);
              const ez = Math.abs(syY) < 0.999999 ? Math.atan2(-y01, y00) : 0;

              let urdfPbr: { metallic: number; roughness: number } | undefined;
              if (s.color) {
                const maxC = Math.max(s.color.r, s.color.g, s.color.b);
                const minC = Math.min(s.color.r, s.color.g, s.color.b);
                const isDarkLens = maxC < 0.34;
                const isSatinServo = !isDarkLens && maxC - minC < 0.06 && maxC < 0.72;
                urdfPbr = isDarkLens
                  ? { metallic: 0.15, roughness: 0.1 }
                  : isSatinServo
                    ? { metallic: 0.28, roughness: 0.42 }
                    : { metallic: 0.03, roughness: 0.5 };
              }
              const RAD2DEG = 180 / Math.PI;
              return {
                name: `${s.linkName}#${visIdx}`,
                shapeType: s.type,
                cad: {
                  uri: s.meshFilename ?? documentUri ?? "urdf://robot",
                  position: [s.origin.x, s.origin.z, -s.origin.y],
                  rotation: [ex * RAD2DEG, ey * RAD2DEG, ez * RAD2DEG],
                },
                ports: [],
                sourceMetadata: {
                  linkName: s.linkName,
                  visualIndex: visIdx,
                },
                transformCapabilities: {
                  translate: true,
                  rotate: true,
                  scale: false,
                  lockReason: "URDF link scaling is not supported via gizmo.",
                },
                proceduralMesh: {
                  vertices,
                  indices,
                  normals,
                  ...(s.color ? { color: [s.color.r, s.color.g, s.color.b, s.color.a], ...urdfPbr } : {}),
                },
              };
            });
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents(urdfComps);
            setCadCameraTour(urdfTour);
            markNonScadSettled();
          })
          .catch((err) => {
            if (cancelled) return;
            console.warn("[useEditorEngine] URDF 3D extraction failed:", err);
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents([]);
            setCadCameraTour(null);
            setIsCadLoading(false);
          });
        return;
      } else if (dialect === "three-mf") {
        void import("@modelscript/three-mf/cad")
          .then(({ extractThreeMfCadComponents }) => {
            if (cancelled) return;
            const threeMfComps = extractThreeMfCadComponents(editorValue) as CadComponent[];
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents(markReadOnlyCadComponents(threeMfComps, "3MF meshes are read-only."));
            markNonScadSettled();
          })
          .catch(() => {
            if (cancelled) return;
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents([]);
            setIsCadLoading(false);
          });
        return;
      } else if (dialect === "obj") {
        void import("@modelscript/cad")
          .then(({ extractObjMtllibNames, parseObjMeshGroups }) => {
            if (cancelled) return;
            const mtllibNames = extractObjMtllibNames(editorValue);
            const mtlChunks: string[] = [];
            if (mtllibNames.length > 0) {
              for (const libName of mtllibNames) {
                const cleanLib = libName.replace(/\\/g, "/").toLowerCase();
                const baseLib = cleanLib.split("/").pop() ?? cleanLib;
                const matched = Object.entries(effectiveFiles).find(([p]) => {
                  const lower = p.replace(/\\/g, "/").toLowerCase();
                  return (
                    lower === cleanLib ||
                    lower.endsWith(`/${cleanLib}`) ||
                    (baseLib && lower.endsWith(`/${baseLib}`)) ||
                    lower === baseLib
                  );
                });
                if (matched?.[1]) {
                  mtlChunks.push(matched[1]);
                }
              }
            }
            const mtlText = mtlChunks.length > 0 ? mtlChunks.join("\n") : undefined;
            const defaultName = (activePath.split("/").pop() ?? "ObjMesh").replace(/\.(obj|mtl)$/i, "") || "ObjMesh";
            const groups = parseObjMeshGroups(editorValue, { defaultName, mtlText });
            const seenNames = new Map<string, number>();
            const objComps: CadComponent[] = groups.map((g) => {
              const count = (seenNames.get(g.name) ?? 0) + 1;
              seenNames.set(g.name, count);
              const uniqueName = count === 1 ? g.name : `${g.name}#${count}`;
              return {
                name: uniqueName,
                shapeType: "mesh",
                cad: {
                  uri: documentUri || `obj://${uniqueName}`,
                  position: [0, 0, 0],
                },
                ports: [],
                proceduralMesh: {
                  vertices: Array.from(g.vertices),
                  indices: Array.from(g.indices),
                  normals: Array.from(g.normals),
                  color: g.color ?? [0.66, 0.72, 0.8, 1],
                  metallic: 0.25,
                  roughness: 0.42,
                },
              };
            });
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents(markReadOnlyCadComponents(objComps, "Wavefront OBJ meshes are read-only."));
            markNonScadSettled();
          })
          .catch(() => {
            if (cancelled) return;
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents([]);
            setIsCadLoading(false);
          });
        return;
      } else if (dialect === "stl") {
        void import("@modelscript/cad")
          .then(({ parseStlMesh }) => {
            if (cancelled) return;
            const mesh = parseStlMesh(editorValue);
            const stlName = (activePath.split("/").pop() ?? "StlMesh").replace(/\.stl$/i, "") || "StlMesh";
            const stlComps: CadComponent[] =
              mesh.vertices.length >= 9 && mesh.indices.length >= 3
                ? [
                    {
                      name: stlName,
                      shapeType: "mesh",
                      cad: {
                        uri: documentUri || `stl://${stlName}`,
                        position: [0, 0, 0],
                      },
                      ports: [],
                      proceduralMesh: {
                        vertices: Array.from(mesh.vertices),
                        indices: Array.from(mesh.indices),
                        normals: Array.from(mesh.normals),
                        color: [0.66, 0.72, 0.8, 1],
                        metallic: 0.25,
                        roughness: 0.42,
                      },
                    },
                  ]
                : [];
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents(markReadOnlyCadComponents(stlComps, "STL meshes are read-only."));
            markNonScadSettled();
          })
          .catch(() => {
            if (cancelled) return;
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents([]);
            setIsCadLoading(false);
          });
        return;
      } else if (dialect === "gdsii") {
        void import("@modelscript/gdsii/cad")
          .then(({ extractGdsiiCadScene }) => {
            if (cancelled) return;
            const scene = extractGdsiiCadScene(editorValue);
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents(
              markReadOnlyCadComponents(scene.components as CadComponent[], "GDSII 3D stackup meshes are read-only."),
            );
            setCadCameraTour(scene.tour);
            markNonScadSettled();
          })
          .catch(() => {
            if (cancelled) return;
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents([]);
            setCadCameraTour(null);
            setIsCadLoading(false);
          });
        return;
      } else if (dialect === "psse") {
        const hostCfg = getActiveEditorLspHostConfig();
        const basePath = (hostCfg?.lspBasePath || "/lsp").replace(/\/+$/, "");
        const wasmUrl = `${basePath}/server/dist/release.wasm`;
        const rawPsseTablesUrl = `${basePath}/server/dist/psse.tables.bin`;
        const psseTablesUrl =
          typeof window !== "undefined" && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPsseTablesUrl)
            ? new URL(rawPsseTablesUrl, window.location.href).href
            : rawPsseTablesUrl;
        void Promise.all([
          import("@modelscript/psse"),
          import("@modelscript/psse/cad"),
          import("@modelscript/diagram").then((d) => d.hydrateDiagramWasm(wasmUrl)),
        ])
          .then(async ([{ ensurePsseWasmParser }, { extractPsse3dScene }]) => {
            await ensurePsseWasmParser(psseTablesUrl);
            if (cancelled) return;
            let scene = extractPsse3dScene(editorValue);
            if (scene.components.length === 0) {
              const rawFallbackEntry = Object.entries(effectiveFiles)
                .filter(([p, txt]) => p !== activePath && /\.raw$/i.test(p) && txt.trim().length > 0)
                .sort(([a], [b]) => a.localeCompare(b))[0];
              if (rawFallbackEntry) {
                scene = extractPsse3dScene(rawFallbackEntry[1]);
              }
            }
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents(
              markReadOnlyCadComponents(scene.components as CadComponent[], "PSS/E 3D scene meshes are read-only."),
            );
            setCadCameraTour(scene.tour);
            markNonScadSettled();
          })
          .catch((err) => {
            if (cancelled) return;
            console.warn("[useEditorEngine] PSS/E 3D extraction failed:", err);
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents([]);
            setCadCameraTour(null);
            setIsCadLoading(false);
          });
        return;
      } else if (dialect === "verilog" || dialect === "vhdl") {
        const extraSources = Object.entries(effectiveFiles)
          .filter(([p, txt]) => p !== activePath && /\.(v|sv|vhd|vhdl)$/i.test(p) && txt.trim().length > 0)
          .map(([, txt]) => txt);
        scadTimerId = setTimeout(() => {
          if (cancelled) return;
          void import("../util/eda-tapeout-client")
            .then(({ runTapeout3dSceneInWorker }) =>
              runTapeout3dSceneInWorker({
                rtlSource: editorValue,
                language: dialect,
                extraSources: extraSources.length > 0 ? extraSources : undefined,
                clockPeriodNs: 2.5,
              }),
            )
            .then(({ components: comps, tour }) => {
              if (cancelled) return;
              setGdtOverlay(null);
              setVtkBuffer(null);
              setCadComponents(markReadOnlyCadComponents(comps, "Synthesized RTL 3D chip meshes are read-only."));
              setCadCameraTour(tour);
              markNonScadSettled();
            })
            .catch((err) => {
              if (cancelled) return;
              if (err instanceof Error && err.name === "QueryCancelledError") return;
              setGdtOverlay(null);
              setVtkBuffer(null);
              setCadComponents([]);
              setCadCameraTour(null);
              setIsCadLoading(false);
            });
        }, 150);
        return;
      } else if (dialect === "kicad" || dialect === "atopile" || dialect === "gerber") {
        scadTimerId = setTimeout(() => {
          if (cancelled) return;
          void import("../util/pcb-tapeout-runner")
            .then(({ runPcbDialectPipeline }) =>
              runPcbDialectPipeline(dialect, editorValue, {
                projectFiles: effectiveFiles,
                activeFileName: activePath,
                autoRoute: true,
                solderMaskColor: pcbSolderMaskColor,
                detailLevel: pcbDetailLevel,
                heatmapEnabled: pcbHeatmapEnabled,
                includeVrSignoffOverlays: false,
                sceneOnly: true,
              }),
            )
            .then(({ components: comps, tour, callouts }) => {
              if (cancelled) return;
              const gatedComps = comps.map((c) =>
                c.sourceMetadata?.refdes
                  ? c
                  : {
                      ...c,
                      transformCapabilities: c.transformCapabilities ?? {
                        translate: false,
                        rotate: false,
                        scale: false,
                        lockReason: "Merged PCB substrate and layer meshes are read-only.",
                      },
                    },
              );
              setGdtOverlay(null);
              setVtkBuffer(null);
              setCadComponents(gatedComps);
              setCadCameraTour(tour);
              setCadCallouts(callouts);
              markNonScadSettled();
            })
            .catch((err) => {
              if (cancelled) return;
              console.warn(`[useEditorEngine] ${dialect} 3D PCB extraction failed:`, err);
              setGdtOverlay(null);
              setVtkBuffer(null);
              setCadComponents([]);
              setCadCameraTour(null);
              setCadCallouts(null);
              setIsCadLoading(false);
            });
        }, 120);
        return;
      } else if (dialect === "cfd" || dialect === "fea") {
        void import("../util/cae-3d-mesh")
          .then(({ buildCfdAirfoilCadComponents, buildFeaBracketCadComponents }) => {
            if (cancelled) return;
            const previewComps =
              dialect === "cfd" ? buildCfdAirfoilCadComponents(editorValue) : buildFeaBracketCadComponents(editorValue);
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadCameraTour(null);
            setCadCallouts(null);
            setCadComponents(previewComps);
            markNonScadSettled();
          })
          .catch(() => {
            if (cancelled) return;
            setGdtOverlay(null);
            setVtkBuffer(null);
            setCadComponents([]);
            setIsCadLoading(false);
          });
        return;
      }

      const hasPairedCadArtifacts = Object.keys(effectiveFiles).some((p) => /\.(scad|qif|step|stp|p21)$/i.test(p));
      const shouldTryOptionA = dialect === "qif" || isStepText || hasPairedCadArtifacts;

      if (!shouldTryOptionA) {
        setGdtOverlay(null);
        runClassicCad(markNonScadSettled);
      } else {
        void compileEditorOptionAAssembly({
          files: effectiveFiles,
          activePath,
          dialect,
          documentUri,
          isStepText,
          cachedCompilation: lastCompiledStepRef.current,
          compileStepFromSources: compileStepFromSourcesInEditor,
          getStepMeshes: getStepMeshesInEditor,
        })
          .then(async (outcome) => {
            if (cancelled) return;
            if (outcome) {
              if (outcome.cachedCompilation) {
                lastCompiledStepRef.current = outcome.cachedCompilation;
              }
              setGdtOverlay(outcome.gdtOverlay);
              if (outcome.updatedStepArtifact && outcome.stepPath && outcome.stepText !== undefined) {
                onUpdateProjectFile?.(outcome.stepPath, outcome.stepText);
              }
              if (outcome.components.length > 0) {
                const scadCode =
                  (outcome.pairing?.scadPath ? effectiveFiles[outcome.pairing.scadPath] : undefined) ?? "";
                const annotatedComps = outcome.components.map((c) =>
                  c.sourceMetadata
                    ? c
                    : {
                        ...c,
                        transformCapabilities: c.transformCapabilities ?? {
                          translate: false,
                          rotate: false,
                          scale: false,
                          lockReason: "Compiled STEP B-Rep meshes without source offsets are read-only.",
                        },
                      },
                );
                setVtkBuffer(null);
                const attached = await attachScadKinematicController(
                  scadCode,
                  annotatedComps,
                  animationControllerRef,
                  setAnimationMode,
                  outcome.spools,
                  outcome.telemetry,
                );
                if (cancelled) return;
                setCadComponents(attached);
                markNonScadSettled();
                return;
              }
              if (isStepText) {
                setVtkBuffer(null);
                setCadComponents([]);
                markNonScadSettled();
                return;
              }
            } else {
              setGdtOverlay(null);
              if (isStepText) {
                setVtkBuffer(null);
                setCadComponents([]);
                markNonScadSettled();
                return;
              }
            }

            if (!isStepText) {
              runClassicCad(markNonScadSettled);
            }
          })
          .catch(() => {
            if (cancelled) return;
            setGdtOverlay(null);
            if (!isStepText) {
              runClassicCad(markNonScadSettled);
            } else {
              setVtkBuffer(null);
              setCadComponents([]);
              markNonScadSettled();
            }
          });
      }
    };

    void runCadPipeline();

    return () => {
      cancelled = true;
      if (scadTimerId !== undefined) clearTimeout(scadTimerId);
    };
  }, [
    selectedTreeClassName,
    contextVersion,
    editorValue,
    dialect,
    documentUri,
    projectFiles,
    activeFileName,
    onUpdateProjectFile,
    showCadView,
    scadOverrideCode,
    pcbSolderMaskColor,
    pcbDetailLevel,
    pcbHeatmapEnabled,
    cadRollbackIndex,
  ]);

  // ── Live MQTT data bridge ──
  useEffect(() => {
    const ctrl = animationControllerRef.current;
    if (!ctrl || cosimDataSource !== "mqtt-live") {
      if (ctrl && ctrl.mode === "live") {
        ctrl.stop();
      }
      return;
    }

    if (ctrl.mode !== "live") {
      ctrl.goLive();
    }

    if (mqttLatestValues.size > 0) {
      ctrl.pushLiveBatch(mqttLatestValues, Date.now() / 1000);
    }
  }, [mqttLatestValues, cosimDataSource]);

  const effectiveEnsembleConfig = useMemo<EnsembleConfig | undefined>(() => {
    const base: EnsembleConfig | undefined =
      ensembleConfig && ensembleConfig.parameters.length > 0
        ? ensembleConfig
        : sweepState
          ? {
              mode: "deterministic",
              preferGpu: true,
              parameters: [
                {
                  name: sweepState.parameterName,
                  start: sweepState.start,
                  end: sweepState.end,
                  steps: sweepState.steps,
                },
              ],
            }
          : undefined;
    if (!base) return undefined;
    if (base.trackedFrames3D && base.trackedFrames3D.length > 0) return base;
    const autoFrames = extractTrackedFramesFromCadComponents(cadComponents);
    return autoFrames.length > 0 ? { ...base, trackedFrames3D: autoFrames } : base;
  }, [ensembleConfig, sweepState, cadComponents]);

  const handleSelectEnsembleTime = useCallback((time: number) => {
    setSyncedSimTime(time);
    animationControllerRef.current?.seek(time);
  }, []);

  const handleApplyWorstParams = useCallback((worstParams: Record<string, number>) => {
    setParameterOverrides((prev) => {
      const next = new Map(prev);
      for (const [k, v] of Object.entries(worstParams)) {
        next.set(k, v);
      }
      return next;
    });
    setEnsembleConfig(null);
    setSweepState(null);
  }, []);

  // ── Lightweight re-simulate when parameter overrides change ──
  const hadOverridesRef = useRef(false);
  useEffect(() => {
    if (parameterOverrides.size > 0) {
      hadOverridesRef.current = true;
    }
    if (!liveSimulate || (!showResultsView && !showCadView)) {
      if (parameterOverrides.size === 0) {
        hadOverridesRef.current = false;
      }
      return;
    }
    if (parameterOverrides.size === 0 && !hadOverridesRef.current) return;

    let cancelled = false;
    const timer = setTimeout(async () => {
      if (parameterOverrides.size === 0) {
        hadOverridesRef.current = false;
      }
      try {
        const isModelicaFamily = !dialect || dialect === "modelica" || dialect === "modelscript";
        const targetClass =
          selectedTreeClassName ||
          (isModelicaFamily
            ? await getPrimaryClassName(documentUri, editorValue || content).catch(() => null)
            : null) ||
          undefined;
        if (cancelled || !targetClass) return;
        const overrideObj = Object.fromEntries(parameterOverrides);
        const loadedSnap = getInitialSnapshot();
        const result = await simulate(documentUri, {
          className: targetClass,
          parameterOverrides: overrideObj,
          sweepConfig: sweepState ?? undefined,
          ensembleConfig: effectiveEnsembleConfig,
          startTime: experimentOverrides.startTime ?? simExperiment.startTime,
          stopTime: experimentOverrides.stopTime ?? simExperiment.stopTime,
          interval: experimentOverrides.interval ?? simExperiment.interval,
          solver: experimentOverrides.solver ?? simExperiment.solver ?? prefSolver,
          numberOfIntervals: experimentOverrides.numberOfIntervals ?? simExperiment.numberOfIntervals ?? prefIntervals,
          rtol: experimentOverrides.tolerance ?? simExperiment.tolerance ?? prefTolerance,
          atol: experimentOverrides.atol,
          equidistant: experimentOverrides.equidistant,
          steadyStateOnly: experimentOverrides.steadyStateOnly,
          flattenerBackend: prefFlattenerBackend,
          ...(loadedSnap ? { initialSnapshot: loadedSnap } : {}),
        });

        if (cancelled || !result) return;
        if (result.error) throw new Error(result.error);

        if (result.experiment) {
          const updatedExp = buildExperimentMeta(result.experiment as Record<string, unknown>);
          setSimExperiment((prev) => (sameExperimentMeta(prev, updatedExp) ? prev : updatedExp));
          setCachedSimulator((prev) => {
            if (sameExperimentMeta(prev?.experiment, updatedExp)) {
              return prev;
            }
            return {
              ...(prev ?? {}),
              experiment: updatedExp,
              dae: {
                ...(prev?.dae ?? {}),
                experiment: updatedExp,
              },
            };
          });
        }

        const states = result.states ?? [];
        setEnsembleResult(result.ensembleResult ?? null);
        if (result.sweepResults) {
          setSweepResults(result.sweepResults);
          setLocalSimulationData(
            result.t.map((t: number, i: number) => {
              const rowObj: Record<string, number | string> = { time: t };
              result.sweepResults!.forEach((sweep) => {
                states.forEach((state: string, vIndex: number) => {
                  rowObj[`${state} (${sweep.value})`] = sweep.y[i]?.[vIndex] ?? 0;
                });
              });
              states.forEach((state: string, vIndex: number) => {
                rowObj[state] = result.sweepResults![0]?.y[i]?.[vIndex] ?? 0;
              });
              return rowObj;
            }),
          );
          lastSimTrajectoryRef.current = {
            t: result.t,
            y: result.sweepResults[0]?.y ?? result.y ?? [],
            states,
          };
          if (animationControllerRef.current && cadComponents.length > 0) {
            animationControllerRef.current.loadTimeseries(
              result.t,
              result.sweepResults[0]?.y ?? result.y ?? [],
              states,
            );
          }
        } else {
          setSweepResults(null);
          const chartData = result.t.map((t: number, i: number) => {
            const row: Record<string, number | string> = { time: t };
            states.forEach((state: string, vIndex: number) => {
              row[state] = result.y[i]?.[vIndex] ?? 0;
            });
            return row;
          });
          setLocalSimulationData(chartData);
          lastSimTrajectoryRef.current = { t: result.t, y: result.y, states };
          if (animationControllerRef.current && cadComponents.length > 0) {
            animationControllerRef.current.loadTimeseries(result.t, result.y, states);
          }
        }
        setSimulationStatus({ status: "completed", error: null });
      } catch (e) {
        if (cancelled) return;
        if ((e as Error).name === "AbortError" || (e as Error).message === "Simulation aborted") return;
        const errMsg = e instanceof Error ? e.message : String(e);
        setSimulationStatus({ status: "failed", error: errMsg });
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    liveSimulate,
    parameterOverrides,
    sweepState,
    effectiveEnsembleConfig,
    showResultsView,
    showCadView,
    cadComponents.length,
    experimentOverrides,
    simExperiment,
    prefSolver,
    prefIntervals,
    prefTolerance,
    prefFlattenerBackend,
    buildExperimentMeta,
    sameExperimentMeta,
    selectedTreeClassName,
    documentUri,
    editorValue,
    content,
  ]);

  // ── Full Simulation Execution ──
  const handleSimulateImpl = async () => {
    const runId = ++simRunIdRef.current;
    setSimulationStatus({
      status: "pending",
      error: null,
      progress: 8,
      phase: "flattening",
      message: "Preparing simulation…",
    });
    if (!liveSimulate) {
      setLocalSimulationData(null);
      setSimulationVariables([]);
      setSelectedSimulationVariables([]);
    }
    setPscadComplianceReport(null);
    setPscadExports(null);

    try {
      if (dialect === "ampl") {
        const liveText = editor?.getValue() ?? editorValue ?? content;
        const effectiveFiles: Record<string, string> = {
          ...(projectFiles ?? {}),
          ...(activeFileName ? { [activeFileName]: liveText } : {}),
        };
        const companionDatText = Object.entries(effectiveFiles)
          .filter(([name]) => name.toLowerCase().endsWith(".dat"))
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([, txt]) => txt.trim())
          .filter(Boolean)
          .join("\n\n");
        const solveRes = await executeLspAction<AmplSolveResultData & { error?: string }>(
          "ampl_solve",
          "ampl",
          documentUri,
          {
            documentText: liveText,
            ...(companionDatText ? { dataText: companionDatText } : {}),
            ...(Object.keys(effectiveFiles).length > 0
              ? { projectFiles: effectiveFiles, virtualFiles: effectiveFiles }
              : {}),
            options: {
              solver: experimentOverrides.solver ?? "auto",
              tolerance: experimentOverrides.tolerance,
              maxIterations: experimentOverrides.maxIterations,
              presolve: experimentOverrides.presolve,
            },
          },
        );
        if (runId !== simRunIdRef.current) return;
        if (!solveRes) {
          throw new Error("AMPL solver returned no result.");
        }
        if (solveRes.error) {
          throw new Error(String(solveRes.error));
        }
        setAmplSolveResult(solveRes);
        setSimulationStatus({ status: "completed" });
        if (shouldRevealResultsView()) {
          setShowResultsView(true);
          if (isNarrow) {
            setTreeVisible(false);
            setView(viewDiagramEnum);
          }
        }
        return;
      }

      const liveCode = editor?.getValue() ?? editorValue ?? content;
      if (isMillingDialect(dialect ?? "", liveCode)) {
        const program = parseMachiningSource(liveCode, dialect);
        const points = simulateMachiningTelemetry(program);
        const rows: Record<string, number>[] = points.map((pt) => ({
          time: pt.time,
          x_mm: pt.x_mm,
          y_mm: pt.y_mm,
          z_mm: pt.z_mm,
          feedrate_mm_min: pt.feedrate_mm_min,
          spindle_rpm: pt.spindle_rpm,
          mrr_cm3_min: pt.mrr_cm3_min,
          cutting_power_kW: pt.cutting_power_kW,
          removed_volume_pct: pt.removed_volume_pct,
        }));
        if (runId !== simRunIdRef.current) return;
        setLocalSimulationData(rows);
        setSimulationVariables([
          "x_mm",
          "y_mm",
          "z_mm",
          "feedrate_mm_min",
          "spindle_rpm",
          "mrr_cm3_min",
          "cutting_power_kW",
          "removed_volume_pct",
        ]);
        setSelectedSimulationVariables(["z_mm", "mrr_cm3_min", "cutting_power_kW", "removed_volume_pct"]);
        setSimulationStatus({ status: "completed" });
        if (shouldRevealResultsView()) {
          setShowResultsView(true);
          if (isNarrow) {
            setTreeVisible(false);
            setView(viewDiagramEnum);
          }
        }
        return;
      }

      const overrideObj = Object.fromEntries(parameterOverrides);
      const isModelicaFamily = !dialect || dialect === "modelica" || dialect === "modelscript";
      const extractedPrimary = isModelicaFamily
        ? await getPrimaryClassName(documentUri, liveCode).catch(() => null)
        : null;
      if (runId !== simRunIdRef.current) return;
      const hasSelectedInCode =
        selectedTreeClassName &&
        (selectedTreeClassName.includes(".") || hasModelicaClassDeclaration(liveCode, selectedTreeClassName));
      const targetClass = (hasSelectedInCode ? selectedTreeClassName : extractedPrimary) || undefined;

      let progressSub: { dispose: () => void } | null = null;
      progressSub = await onSimulationProgress((frame) => {
        if (runId !== simRunIdRef.current || frame.uri !== documentUri) return;
        if (dialect === "pscad" && frame.voltages && typeof frame.timeSec === "number") {
          const voltages = frame.voltages;
          const timeSec = frame.timeSec;
          setLocalSimulationData((prev) => {
            const row: Record<string, number | string> = { time: timeSec, ...voltages };
            const next = prev ? [...prev, row] : [row];
            return next.length > 2000 ? next.slice(next.length - 2000) : next;
          });
          if (shouldRevealResultsView()) setShowResultsView(true);
        }
        if (typeof frame.percent === "number" || frame.message || frame.phase) {
          setSimulationStatus((prev) => ({
            ...(prev ?? { status: "processing" }),
            status: "processing",
            error: null,
            ...(typeof frame.percent === "number" ? { progress: frame.percent } : {}),
            ...(frame.message !== undefined ? { message: frame.message } : {}),
            ...(frame.phase !== undefined ? { phase: frame.phase } : {}),
            ...(frame.completedRuns !== undefined ? { completedRuns: frame.completedRuns } : {}),
            ...(frame.totalRuns !== undefined ? { totalRuns: frame.totalRuns } : {}),
          }));
        }
      });

      const isPcbSimDialect = dialect === "kicad" || dialect === "atopile";
      const isPscadSimDialect = dialect === "pscad";
      if (isPcbSimDialect || isPscadSimDialect) {
        const docSyncs: Promise<void>[] = [];
        if (liveCode.trim().length > 0) {
          docSyncs.push(didOpen(documentUri, liveCode, dialect));
        }
        if (projectFiles) {
          const docSlash = documentUri.lastIndexOf("/");
          const uriPrefix = docSlash >= 0 ? documentUri.slice(0, docSlash) : "inmemory://model";
          for (const [fileName, text] of Object.entries(projectFiles)) {
            if (fileName === activeFileName || !text.trim()) continue;
            const lower = fileName.toLowerCase();
            if (isPcbSimDialect) {
              if (!lower.endsWith(".kicad_pcb") && !lower.endsWith(".kicad_sch") && !lower.endsWith(".ato")) continue;
              const cleanName = fileName.replace(/^\/+/, "");
              const companionUri = `${uriPrefix}/${cleanName}`;
              const companionLang = lower.endsWith(".ato") ? "atopile" : "kicad";
              docSyncs.push(didOpen(companionUri, text, companionLang));
            } else if (isPscadSimDialect) {
              if (!/\.(pscx|pslx|pswx|psmx|f90|f95|f03|f08|f77|for|f)$/i.test(lower)) continue;
              const cleanName = fileName.replace(/^\/+/, "");
              const companionUri = `${uriPrefix}/${cleanName}`;
              const companionLang = /\.(f90|f95|f03|f08|f77|for|f)$/i.test(lower) ? "fortran" : "pscad";
              docSyncs.push(didOpen(companionUri, text, companionLang));
            }
          }
        }
        if (docSyncs.length > 0) {
          await Promise.all(docSyncs);
        }
      }
      const loadedSnap = getInitialSnapshot();
      const omitDefaultExperiment = isPcbSimDialect || isPscadSimDialect;
      let result: Awaited<ReturnType<typeof simulate>>;
      try {
        result = await simulate(documentUri, {
          className: targetClass,
          parameterOverrides: overrideObj,
          sweepConfig: sweepState ?? undefined,
          ensembleConfig: effectiveEnsembleConfig,
          startTime: experimentOverrides.startTime ?? (omitDefaultExperiment ? undefined : simExperiment.startTime),
          stopTime: experimentOverrides.stopTime ?? (omitDefaultExperiment ? undefined : simExperiment.stopTime),
          interval: experimentOverrides.interval ?? (omitDefaultExperiment ? undefined : simExperiment.interval),
          solver: experimentOverrides.solver ?? simExperiment.solver ?? prefSolver,
          numberOfIntervals: experimentOverrides.numberOfIntervals ?? simExperiment.numberOfIntervals ?? prefIntervals,
          rtol: experimentOverrides.tolerance ?? simExperiment.tolerance ?? prefTolerance,
          atol: experimentOverrides.atol,
          equidistant: experimentOverrides.equidistant,
          steadyStateOnly: experimentOverrides.steadyStateOnly,
          flattenerBackend: prefFlattenerBackend,
          ...(dialect === "kicad"
            ? {
                pcbAnalysisMode,
                targetNets: pcbTargetNets.length > 0 ? pcbTargetNets : undefined,
              }
            : {}),
          ...(loadedSnap ? { initialSnapshot: loadedSnap } : {}),
        } as Parameters<typeof simulate>[1]);
      } finally {
        progressSub?.dispose();
      }

      if (runId !== simRunIdRef.current) return;

      if (!result) {
        throw new Error("Simulation returned no result (handler not available for this language).");
      }
      if (result.error) {
        throw new Error(result.error);
      }

      if (result.experiment) {
        const updatedExp = buildExperimentMeta(result.experiment as Record<string, unknown>);
        setSimExperiment((prev) => (sameExperimentMeta(prev, updatedExp) ? prev : updatedExp));
        setCachedSimulator((prev) => {
          if (sameExperimentMeta(prev?.experiment, updatedExp)) {
            return prev;
          }
          return {
            ...(prev ?? {}),
            experiment: updatedExp,
            dae: {
              ...(prev?.dae ?? {}),
              experiment: updatedExp,
            },
          };
        });
      }

      setSimulationParameters((result.parameters as ParameterInfo[] | undefined) ?? []);
      if (Array.isArray(result.pcbAvailableNets)) {
        setPcbAvailableNets(result.pcbAvailableNets);
      }

      const states = result.states ?? [];
      setEnsembleResult(result.ensembleResult ?? null);
      setSimulationVariables(states);
      setSelectedSimulationVariables((prev) => {
        // 1. If user already has active selections that exist in the newly simulated states, preserve them!
        if (prev.length > 0) {
          const matchedPrev = prev.filter((v) => states.includes(v));
          if (matchedPrev.length > 0) return matchedPrev;
        }
        // 2. If user explicitly cleared selection, preserve empty selection
        if (userSelectionMadeRef.current && prev.length === 0) {
          return prev;
        }
        // 3. Prioritize GraphFrame curves if declared in the PSCAD schematic
        const frameCurves = (result.pscadExports?.graphFrames ?? [])
          .flatMap((gf) => gf.curves)
          .filter((v, idx, arr) => states.includes(v) && arr.indexOf(v) === idx);
        if (!userSelectionMadeRef.current && frameCurves.length > 0) {
          return frameCurves;
        }
        // 4. Fall back to initialSimulationVariables if valid and user hasn't made a custom selection
        if (!userSelectionMadeRef.current && initialSimulationVariables && initialSimulationVariables.length > 0) {
          const matchedInitial = initialSimulationVariables.filter((v) => states.includes(v));
          if (matchedInitial.length > 0) return matchedInitial;
        }
        // 5. For PSS/E transient simulations, default to key bus voltage magnitudes (fault + swing + remote buses)
        if (dialect === "psse") {
          const busVoltages = states.filter((v) => /^Vm_Bus\d+_pu$/i.test(v));
          if (busVoltages.length > 0) {
            const preferredOrder = ["Vm_Bus108_pu", "Vm_Bus101_pu", "Vm_Bus109_pu", "Vm_Bus217_pu"];
            const picked = preferredOrder.filter((name) => busVoltages.includes(name));
            for (const v of busVoltages) {
              if (picked.length >= 3) break;
              if (!picked.includes(v)) picked.push(v);
            }
            return picked.slice(0, 3);
          }
        }
        // 6. For PSCAD EMT simulations, default to 3-phase voltages at the primary POI / grid bus
        if (dialect === "pscad" || Boolean(result.pscadExports)) {
          const stateSet = new Set(states);
          const phaseBuses: string[] = [];
          for (const v of states) {
            if (v.startsWith("V_") && v.endsWith("_a")) {
              const bus = v.slice(2, -2);
              if (stateSet.has(`V_${bus}_b`) && stateSet.has(`V_${bus}_c`)) {
                phaseBuses.push(bus);
              }
            }
          }
          if (phaseBuses.length > 0) {
            const preferredBus =
              phaseBuses.find((b) => !b.startsWith("Node_") && /poi|palmyra|pcc|grid|main|400/i.test(b)) ??
              phaseBuses.find((b) => !b.startsWith("Node_")) ??
              phaseBuses[0]!;
            return [`V_${preferredBus}_a`, `V_${preferredBus}_b`, `V_${preferredBus}_c`];
          }
        }
        // 6. Default: first 3 non-derivative states
        const candidates = states.filter((v) => !v.startsWith("der(") && v !== "time");
        return candidates.length > 0 ? candidates.slice(0, 3) : states.slice(0, 3);
      });

      if (result.sweepResults) {
        setSweepResults(result.sweepResults);
        setLocalSimulationData(
          result.t.map((t: number, i: number) => {
            const rowObj: Record<string, number | string> = { time: t };
            result.sweepResults!.forEach((sweep) => {
              states.forEach((state: string, vIndex: number) => {
                rowObj[`${state} (${sweep.value})`] = sweep.y[i]?.[vIndex] ?? 0;
              });
            });
            states.forEach((state: string, vIndex: number) => {
              rowObj[state] = result.sweepResults![0]?.y[i]?.[vIndex] ?? 0;
            });
            return rowObj;
          }),
        );
        lastSimTrajectoryRef.current = {
          t: result.t,
          y: result.sweepResults[0]?.y ?? result.y ?? [],
          states,
        };
        if (animationControllerRef.current && cadComponents.length > 0) {
          animationControllerRef.current.loadTimeseries(result.t, result.sweepResults[0]?.y ?? result.y ?? [], states);
        }
      } else {
        setSweepResults(null);
        const chartData = result.t.map((t: number, i: number) => {
          const row: Record<string, number | string> = { time: t };
          states.forEach((state: string, vIndex: number) => {
            row[state] = result.y[i]?.[vIndex] ?? 0;
          });
          return row;
        });
        setLocalSimulationData(chartData);
        lastSimTrajectoryRef.current = { t: result.t, y: result.y, states };
      }
      setPscadComplianceReport(result.complianceReport ?? null);
      setPscadExports(result.pscadExports ?? null);
      setSimulationStatus({ status: "completed" });
      if (shouldRevealResultsView()) {
        setShowResultsView(true);
        if (isNarrow) {
          setTreeVisible(false);
          setView(viewDiagramEnum);
        }
      }

      // ── Animation setup ──
      if (cadComponents.length > 0) {
        let controller = animationControllerRef.current;
        if (!controller) {
          const { AnimationController } = await import("@modelscript/cad-viewer/animation-controller");
          controller = animationControllerRef.current;
          if (!controller) {
            controller = new AnimationController();
            controller.onStateChange((s) => {
              setAnimationMode(s.mode);
              setSyncedSimTime(s.currentTime);
            });
            animationControllerRef.current = controller;
          }
        }
        controller.setBindings(
          cadComponents
            .filter((c) => c.dynamicBindings && c.dynamicBindings.length > 0)
            .map((c) => ({
              componentName: c.name,
              bindings: c.dynamicBindings!.map((b) => {
                const ext = b as {
                  property: string;
                  index?: number;
                  variable: string;
                  unit?: string;
                  scaleFactor?: number;
                  scale?: number;
                  offset?: number;
                  format?: string;
                };
                return {
                  property: ext.property as CadDynamicProperty,
                  index: ext.index,
                  variable: ext.variable,
                  unit: ext.unit,
                  scaleFactor: ext.scaleFactor ?? ext.scale,
                  offset: ext.offset,
                  format: ext.format,
                };
              }),
            })),
        );
        for (const comp of cadComponents) {
          controller.setDefault(comp.name, {
            position: comp.cad.position ?? [0, 0, 0],
            rotation: comp.cad.rotation ?? [0, 0, 0],
            scale: comp.cad.scale ?? [1, 1, 1],
            ...(comp.defaults ?? {}),
          });
        }
        controller.loadTimeseries(result.t, result.y, result.states);
        const hasDynamic = cadComponents.some((c) => c.dynamicBindings && c.dynamicBindings.length > 0);
        if (hasDynamic) {
          controller.play();
        }
      }
    } catch (e: unknown) {
      if (runId !== simRunIdRef.current) return;
      if (e instanceof Error && e.message === "Simulation aborted") {
        return;
      }
      setSimulationStatus({ status: "failed", error: e instanceof Error ? e.message : String(e) });
      if (shouldRevealResultsView()) {
        setShowResultsView(true);
        if (isNarrow) {
          setTreeVisible(false);
          setView(viewDiagramEnum);
        }
      }
    }
  };

  const handleSimulateImplRef = useRef(handleSimulateImpl);
  handleSimulateImplRef.current = handleSimulateImpl;
  const handleSimulate = useCallback(() => handleSimulateImplRef.current(), []);

  // Re-simulate KiCad PCB only on user-initiated analysis mode or probe net changes while viewing results
  const pcbUserInteractionRef = useRef(false);
  const setUserPcbAnalysisMode = useCallback((mode: "transient" | "ac") => {
    pcbUserInteractionRef.current = true;
    userSelectionMadeRef.current = false;
    setPcbAnalysisMode(mode);
  }, []);
  const setUserPcbTargetNets = useCallback((nets: string[]) => {
    pcbUserInteractionRef.current = true;
    userSelectionMadeRef.current = false;
    setPcbTargetNets(nets);
  }, []);

  useEffect(() => {
    if (!pcbUserInteractionRef.current) return;
    pcbUserInteractionRef.current = false;
    if (dialect === "kicad" && showResultsView) {
      void handleSimulateImplRef.current();
    }
  }, [dialect, pcbAnalysisMode, pcbTargetNets, showResultsView]);

  // Reset PCB simulation selectors & variable selection lock when switching files or dialects
  useEffect(() => {
    pcbUserInteractionRef.current = false;
    userSelectionMadeRef.current = false;
    setPcbTargetNets([]);
    setPcbAvailableNets([]);
    setPcbAnalysisMode("transient");
  }, [documentUri, dialect]);

  return {
    simulationVariables,
    setSimulationVariables,
    selectedSimulationVariables,
    setSelectedSimulationVariables: setUserSelectedSimulationVariables,
    handleToggleSimulationVariable,
    handleVariablesLoaded,
    simulationParameters,
    setSimulationParameters,
    parameterOverrides,
    setParameterOverrides,
    handleParameterChange,
    handleParameterReset,
    sweepState,
    setSweepState,
    sweepResults,
    setSweepResults,
    ensembleConfig,
    setEnsembleConfig,
    ensembleResult,
    setEnsembleResult,
    syncedSimTime,
    handleSelectEnsembleTime,
    handleApplyWorstParams,
    simExperiment,
    setSimExperiment,
    experimentOverrides,
    setExperimentOverrides,
    handleExperimentOverrideChange,
    handleExperimentOverrideReset,
    cachedSimulator,
    setCachedSimulator,
    simulationStatus,
    setSimulationStatus,
    localSimulationData,
    setLocalSimulationData,
    pscadComplianceReport,
    pscadExports,
    cadComponents,
    isCadLoading,
    setCadComponents,
    cadCameraTour,
    cadCallouts,
    pcbSolderMaskColor,
    setPcbSolderMaskColor,
    pcbDetailLevel,
    setPcbDetailLevel,
    pcbHeatmapEnabled,
    setPcbHeatmapEnabled,
    pcbAnalysisMode,
    setPcbAnalysisMode: setUserPcbAnalysisMode,
    pcbTargetNets,
    setPcbTargetNets: setUserPcbTargetNets,
    pcbAvailableNets,
    gdtOverlay,
    setGdtOverlay,
    vtkBuffer,
    setVtkBuffer,
    editorValue,
    animationControllerRef,
    animationMode,
    setAnimationMode,
    cosimDataSource,
    setCosimDataSource,
    ribbonParams,
    handleRibbonParamChange,
    handleRibbonParamReset,
    handleReplaySession,
    handleSaveCadBindings,
    handleCommitCadGizmoDelta,
    handleCommitCadDimensionDelta,
    handleCommitCadFaceTag,
    handleCommitCadAssemblyJoint,
    handleCommitCadPushPull,
    handleCommitCadEdgeBlend,
    handleCommitCadShell,
    handleCommitCadDeleteFace,
    handlePromoteStepToMsx,
    handleCommitCadSketch,
    handleCommitCadPattern,
    handleToggleSuppressCadFeature,
    handleUpdateCadParameter,
    handleEditCadFeature,
    handleCommitCadMate,
    handleCommitCadHole,
    handleCommitCadMirror,
    handleCommitCadDraft,
    handleSimulate,
    amplSolveResult,
  };
}
