// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Represents a single reachability flowpipe enclosure envelope over time.
 */
export interface FlowpipeEnvelope {
  /** Display name of the reachability enclosure. */
  name: string;
  /** Abstract domain geometry kind used to compute the enclosure. */
  kind: "zonotope" | "interval" | "octagon" | "affine";
  /** Stroke color for rendering the envelope boundary. */
  color: string;
  /** Optional translucent fill color for the envelope ribbon. */
  fillColor?: string | undefined;
  /** Optional SVG/Canvas stroke dash pattern. */
  borderDash?: number[] | undefined;
  /** Optional stroke line width in pixels. */
  lineWidth?: number | undefined;
  /** Lower bound trajectory array aligned with time steps. */
  lo: number[];
  /** Upper bound trajectory array aligned with time steps. */
  hi: number[];
  /** Peak extreme value reached across the time horizon. */
  peakVal?: number | undefined;
  /** First timestamp at which a safety requirement limit was breached. */
  breachTime?: number | undefined;
  /** Whether this envelope violates the safety requirement. */
  isViolation?: boolean | undefined;
}

/**
 * Per-variable reachability profile containing flowpipe envelopes, requirement bounds, and status badges.
 */
export interface VariableReachabilityProfile {
  /** Monitored state or variable identifier. */
  variable: string;
  /** Nominal center trajectory values across time steps. */
  nominalTrajectory: number[];
  /** Flowpipe over-approximation envelopes. */
  envelopes: FlowpipeEnvelope[];
  /** Numerical safety threshold from the requirement specification or variable bounds. */
  requirementLimit?: number | undefined;
  /** Direction of the safety threshold ("max" for upper bound, "min" for lower bound). */
  requirementDirection?: "max" | "min" | undefined;
  /** Human-readable label for the safety requirement threshold. */
  requirementLabel?: string | undefined;
  /** Whether all primary flowpipe envelopes remain strictly within the requirement limit. */
  isCertifiedSafe: boolean;
  /** Optional status badges summarizing pass/warn/fail verification gates. */
  statusBadges?: { text: string; kind: "pass" | "warn" | "fail" }[] | undefined;
  /** Optional Y-axis display range `[min, max]`. */
  yRange?: [number, number] | undefined;
}

/**
 * Reachability verification dataset containing nominal trajectories, flowpipe envelopes, and safety limits.
 */
export interface ReachabilityData {
  /** Time step array in seconds. */
  t: number[];
  /** Primary monitored state or variable identifier. */
  variable: string;
  /** Nominal center trajectory values across time steps for the primary variable. */
  nominalTrajectory: number[];
  /** Flowpipe over-approximation envelopes for the primary variable. */
  envelopes: FlowpipeEnvelope[];
  /** Numerical safety threshold from the requirement specification. */
  requirementLimit: number;
  /** Human-readable label for the safety requirement threshold. */
  requirementLabel: string;
  /** Whether all flowpipe envelopes remain strictly within the requirement limit. */
  isCertifiedSafe: boolean;
  /** Optional status badges summarizing pass/warn/fail verification gates. */
  statusBadges?: { text: string; kind: "pass" | "warn" | "fail" }[] | undefined;
  /** Optional Y-axis display range `[min, max]`. */
  yRange?: [number, number] | undefined;
  /** Per-variable reachability profiles keyed by variable name. */
  variables?: Record<string, VariableReachabilityProfile> | undefined;
  /** Ordered list of all model state/algebraic variable names. */
  states?: string[] | undefined;
  /** Full nominal trajectory matrix (`y[timeIndex][varIndex]`). */
  y?: number[][] | undefined;
  /** Tunable model parameters discovered for interactive sliders and sweeps. */
  parameters?: SimulationResult["parameters"] | undefined;
  /** Experiment configuration metadata extracted from model annotations. */
  experiment?: SimulationResult["experiment"] | undefined;
  /** Solver execution telemetry metrics. */
  telemetry?: SimulationResult["telemetry"] | undefined;
  /** Resolved Modelica class name. */
  modelName?: string | undefined;
  /** Human-readable summary of the reachability analysis. */
  summary?: string | undefined;
  /** Optional error message if reachability analysis failed. */
  error?: string | undefined;
}
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Manages the simulation results webview panel lifecycle.
// Sends simulation requests to the LSP server and displays results as a chart.
// Supports both batch (one-shot) and live (MQTT streaming) simulation modes.

import { generateParquetBuffer } from "@modelscript/editor/internal/binary-export.js";
import * as vscode from "vscode";
import { LanguageClient } from "vscode-languageclient/browser";
import { CadViewerPanel } from "./cad-viewer-panel";
import { MultiBodyAnimationPanel } from "./multibody-animation-panel";
import { getNonce } from "./utils/nonce.js";
import {
  attachExtensionWebviewBridge,
  type AttachExtensionWebviewBridgeOptions,
} from "./webview/shared/extension-lsp-bridge.js";

/** Summary statistics computed for a single simulated time-series signal. */
export interface SignalStatistics {
  min: number;
  max: number;
  peakToPeak: number;
  mean: number;
  rms: number;
  finalVal: number;
  /** Time when the signal enters and remains within ±2% of its final value (`null` if unsettled). */
  settlingTime: number | null;
  /** Optional mean signed delta (`current - baseline`) when comparing against a baseline run. */
  baselineDeltaMean?: number | undefined;
  /** Optional root-mean-square deviation against a baseline run. */
  baselineRmse?: number | undefined;
}

/** Single engineering threshold check for a water/hydraulics simulation channel. */
export interface WaterComplianceMetric {
  name: string;
  variable: string;
  value: number;
  limit: number;
  direction: "min" | "max" | "range";
  limitMax?: number | undefined;
  unit?: string | undefined;
  pass: boolean;
  clause?: string | undefined;
}

/** Domain compliance report for water distribution / open-channel hydraulics simulations. */
export interface WaterComplianceReport {
  standard: string;
  overallPass: boolean;
  summary: string;
  metrics: WaterComplianceMetric[];
}

/**
 * Computes signal statistics (min, max, peak-to-peak, mean, RMS, final value, 2% settling time)
 * and optional baseline comparison deltas for a trajectory.
 */
export function computeSignalStatistics(
  t: readonly number[],
  values: readonly number[],
  baselineValues?: readonly number[],
): SignalStatistics {
  const n = Math.min(t.length, values.length);
  if (n === 0) {
    return {
      min: 0,
      max: 0,
      peakToPeak: 0,
      mean: 0,
      rms: 0,
      finalVal: 0,
      settlingTime: null,
    };
  }

  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let sumSq = 0;
  let validCount = 0;
  let lastValid = 0;

  for (let i = 0; i < n; i++) {
    const v = values[i]!;
    if (!Number.isFinite(v)) continue;
    if (v < min) min = v;
    if (v > max) max = v;
    sum += v;
    sumSq += v * v;
    validCount++;
    lastValid = v;
  }

  if (validCount === 0) {
    return {
      min: 0,
      max: 0,
      peakToPeak: 0,
      mean: 0,
      rms: 0,
      finalVal: 0,
      settlingTime: null,
    };
  }

  const peakToPeak = max - min;
  const mean = sum / validCount;
  const rms = Math.sqrt(sumSq / validCount);
  const finalVal = lastValid;

  // 2% settling time: earliest time after which signal stays within ±2% of final value / span
  let settlingTime: number | null = null;
  if (n >= 2) {
    const band = Math.max(0.02 * Math.abs(finalVal), 0.02 * peakToPeak, 1e-9);
    let lastOutside = -1;
    for (let i = n - 1; i >= 0; i--) {
      const v = values[i]!;
      if (Number.isFinite(v) && Math.abs(v - finalVal) > band) {
        lastOutside = i;
        break;
      }
    }
    if (lastOutside === -1) {
      settlingTime = t[0] ?? 0;
    } else if (lastOutside + 1 < n) {
      settlingTime = t[lastOutside + 1] ?? null;
    }
  }

  let baselineDeltaMean: number | undefined;
  let baselineRmse: number | undefined;
  if (baselineValues && baselineValues.length > 0) {
    const bn = Math.min(n, baselineValues.length);
    let deltaSum = 0;
    let sqErrSum = 0;
    let cmpCount = 0;
    for (let i = 0; i < bn; i++) {
      const v = values[i]!;
      const bv = baselineValues[i]!;
      if (Number.isFinite(v) && Number.isFinite(bv)) {
        const diff = v - bv;
        deltaSum += diff;
        sqErrSum += diff * diff;
        cmpCount++;
      }
    }
    if (cmpCount > 0) {
      baselineDeltaMean = deltaSum / cmpCount;
      baselineRmse = Math.sqrt(sqErrSum / cmpCount);
    }
  }

  return {
    min,
    max,
    peakToPeak,
    mean,
    rms,
    finalVal,
    settlingTime,
    ...(baselineDeltaMean !== undefined ? { baselineDeltaMean } : {}),
    ...(baselineRmse !== undefined ? { baselineRmse } : {}),
  };
}

/**
 * Evaluates standard EPA / AWWA / USACE water distribution and open-channel hydraulic
 * compliance checks when water-domain channels are present in the simulation output.
 */
export function evaluateWaterCompliance(
  t: readonly number[],
  y: readonly (readonly number[])[],
  states: readonly string[],
): WaterComplianceReport | undefined {
  if (t.length === 0 || states.length === 0) return undefined;

  const metrics: WaterComplianceMetric[] = [];
  for (let vi = 0; vi < states.length; vi++) {
    const name = states[vi]!;
    const col: number[] = [];
    for (let ti = 0; ti < t.length; ti++) {
      const v = y[ti]?.[vi];
      if (v !== undefined && Number.isFinite(v)) col.push(v);
    }
    if (col.length === 0) continue;
    const minVal = Math.min(...col);
    const maxVal = Math.max(...col);

    if (/(?:^|\.)(?:pressure|p_node|junction.*pressure|node.*pressure)/i.test(name)) {
      metrics.push({
        name: "Min Distribution Pressure",
        variable: name,
        value: minVal,
        limit: 20,
        direction: "min",
        unit: "psi",
        pass: minVal >= 20,
        clause: "AWWA M32 / Ten States Standards",
      });
    } else if (/(?:chlorine|cl2|residual_cl|water_quality)/i.test(name)) {
      metrics.push({
        name: "Chlorine Residual",
        variable: name,
        value: minVal,
        limit: 0.2,
        limitMax: 4.0,
        direction: "range",
        unit: "mg/L",
        pass: minVal >= 0.2 && maxVal <= 4.0,
        clause: "EPA SWTR / MRDL",
      });
    } else if (/(?:pipe.*velocity|flow_velocity|link.*velocity|channel.*velocity)/i.test(name)) {
      metrics.push({
        name: "Max Pipe / Channel Velocity",
        variable: name,
        value: maxVal,
        limit: 3.0,
        direction: "max",
        unit: "m/s",
        pass: maxVal <= 3.0,
        clause: "AWWA M32 Scour Limit",
      });
    }
  }

  if (metrics.length === 0) return undefined;
  const passed = metrics.filter((m) => m.pass).length;
  return {
    standard: "EPA / AWWA Water & Hydraulics Compliance",
    overallPass: passed === metrics.length,
    summary: `${passed} of ${metrics.length} hydraulic & water quality checks passed.`,
    metrics,
  };
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
  }
  return btoa(binary);
}

/**
 * Serializes simulation trajectories into an Apache Parquet binary payload encoded as Base64
 * for transfer via `attachExtensionWebviewBridge` (`exportFile` with `encoding: "base64"`).
 */
export function encodeSimulationParquetBase64(
  t: readonly number[],
  y: readonly (readonly number[])[],
  states: readonly string[],
  visibleStates?: readonly string[],
): string {
  const selectedIndices: number[] = [];
  const filterSet = visibleStates ? new Set(visibleStates) : null;
  for (let vi = 0; vi < states.length; vi++) {
    if (!filterSet || filterSet.has(states[vi]!)) {
      selectedIndices.push(vi);
    }
  }
  const columns = ["time", ...selectedIndices.map((vi) => states[vi]!)];
  const records: Record<string, number | string>[] = new Array(t.length);
  for (let ti = 0; ti < t.length; ti++) {
    const row: Record<string, number | string> = { time: t[ti]! };
    for (const vi of selectedIndices) {
      row[states[vi]!] = y[ti]?.[vi] ?? 0;
    }
    records[ti] = row;
  }
  const parquetBytes = generateParquetBuffer(records, columns);
  return uint8ArrayToBase64(parquetBytes);
}

/**
 * Time-series simulation result payload returned by the language server or client-side solver.
 */
interface SimulationResult {
  /** Array of simulation time points in seconds. */
  t: number[];
  /** 2D array of state/variable trajectories (`y[timeIndex][varIndex]`). */
  y: number[][];
  /** Ordered list of state and algebraic variable names corresponding to columns in `y`. */
  states: string[];
  /** Optional per-variable metadata (unit and description). */
  variableMetadata?: Record<string, { unit?: string | undefined; description?: string | undefined }> | undefined;
  /** Tunable model parameters discovered for interactive sliders and sweeps. */
  parameters?:
    | {
        name: string;
        type: "real" | "integer" | "boolean" | "enumeration";
        defaultValue: number;
        min?: number | undefined;
        max?: number | undefined;
        step: number;
        unit?: string | undefined;
        description?: string | undefined;
        enumLiterals?: { ordinal: number; label: string }[] | undefined;
      }[]
    | undefined;
  /** Experiment configuration metadata extracted from model annotations or simulation runner. */
  experiment?:
    | {
        startTime?: number | undefined;
        stopTime?: number | undefined;
        interval?: number | undefined;
        tolerance?: number | undefined;
        solver?: string | undefined;
      }
    | undefined;
  /** Optional error message if the simulation failed. */
  error?: string | undefined;
  /** Optional multi-run parameter sweep trajectories. */
  sweepResults?: { value: number; y: number[][] }[] | undefined;
  /** Solver execution telemetry metrics. */
  telemetry?: { executionTimeMs: number; stepCount: number } | undefined;
  /** Optional IEEE C37.111 COMTRADE export artifacts (.cfg and .dat). */
  comtrade?: { cfg: string; dat: string } | undefined;
  /** Optional PSCAD output export artifacts (.inf and .out files). */
  pscadOut?: { inf: string; out: { suffix: string; content: string }[] } | undefined;
  /** Optional PSCAD V5+ binary waveform (.psout) payload (Uint8Array or Base64 string). */
  pscadPsout?: Uint8Array | string | undefined;
  /** Optional IEEE 2800-2022 or domain compliance report payload. */
  complianceReport?: unknown | undefined;
  /** Optional water/hydraulics domain compliance report payload. */
  waterCompliance?: WaterComplianceReport | undefined;
  /** Optional structured PSCAD exports & graphFrames for `@modelscript/editor` `SimulationResults`. */
  pscadExports?:
    | {
        projectName?: string | undefined;
        psoutBase64?: string | undefined;
        comtrade?: { cfg: string; dat: string } | undefined;
        pscadOut?: { inf: string; files: { name: string; content: string }[] } | undefined;
        snapshot?: string | undefined;
        graphFrames?:
          | Array<{
              id: string;
              title: string;
              kind: "graphframe" | "overlay" | "poly" | "xy";
              curves: string[];
              min?: number | undefined;
              max?: number | undefined;
            }>
          | undefined;
        nominalFreqHz?: number | undefined;
      }
    | undefined;
  /** Model or project name for export file naming. */
  projectName?: string | undefined;
}

/**
 * Webview panel controller for interactive plotting of batch simulations, parameter sweeps,
 * Monte Carlo fan charts, reachability flowpipes, and live streaming telemetry.
 */
export class SimulationPanel {
  /** Singleton instance of the currently active simulation panel. */
  static currentPanel: SimulationPanel | undefined;
  /** VS Code webview view type identifier. */
  static readonly viewType = "modelscript.simulation";

  /** Underlying VS Code webview panel instance. */
  private readonly panel: vscode.WebviewPanel;
  /** Root URI of the extension used to resolve bundled scripts. */
  private readonly extensionUri: vscode.Uri;
  /** Whether the panel is operating in live streaming mode rather than batch mode. */
  private readonly liveMode: boolean;
  /** URI of the source model document associated with the simulation. */
  public sourceUri?: string | undefined;
  /** Target class name associated with this simulation panel. */
  public targetClassName?: string | undefined;
  /** Backing language client used to dispatch re-simulation requests with parameter overrides. */
  private _client?: LanguageClient | undefined;
  /** Mutable options object shared with `attachExtensionWebviewBridge` so late `client` assignment is seen. */
  private readonly bridgeOptions: AttachExtensionWebviewBridgeOptions = {
    title: "Simulation Results",
  };
  /** Language client used to dispatch re-simulation requests with parameter overrides. */
  public get client(): LanguageClient | undefined {
    return this._client;
  }
  public set client(value: LanguageClient | undefined) {
    this._client = value;
    this.bridgeOptions.client = value;
  }
  /** Whether the webview frontend has finished initializing and sent its `ready` signal. */
  public isReady = false;
  /** Most recent batch simulation result cached for webview reloads. */
  private lastResult?: SimulationResult | undefined;
  /** Most recent reachability result cached for webview reloads. */
  private lastReachabilityData?: ReachabilityData | undefined;
  /** Most recent live streaming configuration cached for webview reloads. */
  private lastLiveConfig?:
    | {
        type: "live" | "liveLocal";
        mqttWsUrl?: string | undefined;
        sessionId?: string | undefined;
        participantId?: string | undefined;
      }
    | undefined;
  /** Subscriptions to dispose when the panel is closed. */
  private disposables: vscode.Disposable[] = [];

  /**
   * Executes a simulation for the active text editor document via the LSP server
   * and opens or updates the simulation results webview panel.
   */
  static async createOrShow(extensionUri: vscode.Uri, client: LanguageClient, targetClassName?: string) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      vscode.window.showWarningMessage("Open a model file to run a simulation.");
      return;
    }

    // Send simulate request to LSP
    const uri = editor.document.uri.toString();

    let className = targetClassName;
    if (!className) {
      const docText = editor.document.getText();
      const wm = docText.match(/^\s*within\s*([a-zA-Z0-9_.]+)\s*;/m);
      const pkg = wm?.[1]?.trim();
      const m = docText.match(/\b(?:model|block|class|record)\s+([A-Za-z0-9_]+)/);
      if (m?.[1]) {
        className = pkg ? `${pkg}.${m[1]}` : m[1];
      }
    }

    // Show progress
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Running simulation...",
        cancellable: false,
      },
      async () => {
        const result: SimulationResult = await client.sendRequest("modelscript/simulate", {
          uri,
          ...(className ? { className } : {}),
        });

        if (result.error) {
          vscode.window.showErrorMessage(`Simulation failed: ${result.error}`);
          return;
        }

        if (result.t.length === 0) {
          vscode.window.showWarningMessage("Simulation produced no data.");
          return;
        }

        // Create or reuse panel
        if (SimulationPanel.currentPanel) {
          SimulationPanel.currentPanel.sourceUri = uri;
          SimulationPanel.currentPanel.targetClassName = className;
          SimulationPanel.currentPanel.panel.reveal(vscode.ViewColumn.Beside);
          SimulationPanel.currentPanel.postResults(result);
          return;
        }

        const panel = vscode.window.createWebviewPanel(
          SimulationPanel.viewType,
          "Simulation Results",
          vscode.ViewColumn.Beside,
          {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
          },
        );

        SimulationPanel.currentPanel = new SimulationPanel(panel, extensionUri, false);
        SimulationPanel.currentPanel.client = client;
        SimulationPanel.currentPanel.sourceUri = uri;
        SimulationPanel.currentPanel.targetClassName = className;
        SimulationPanel.currentPanel.postResults(result);
      },
    );
  }

  /**
   * Executes dynamic reachability flowpipe analysis for the target model via the LSP server
   * and opens or updates the simulation results webview panel in reachability mode.
   */
  static async createOrShowReachability(
    extensionUri: vscode.Uri,
    client: LanguageClient,
    targetUri?: string,
    className?: string,
  ): Promise<ReachabilityData | undefined> {
    const uri = targetUri || vscode.window.activeTextEditor?.document.uri.toString();
    if (!uri) {
      vscode.window.showWarningMessage("Open a model file to run reachability analysis.");
      return undefined;
    }

    return vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "Computing reachability flowpipes...",
        cancellable: false,
      },
      async () => {
        const reachResult: ReachabilityData = await client.sendRequest("modelscript/computeReachability", {
          uri,
          className,
        });

        if (reachResult.error) {
          vscode.window.showErrorMessage(`Reachability analysis failed: ${reachResult.error}`);
          return reachResult;
        }

        if (!reachResult.t || reachResult.t.length === 0) {
          vscode.window.showWarningMessage("Reachability analysis produced no data.");
          return reachResult;
        }

        if (SimulationPanel.currentPanel) {
          SimulationPanel.currentPanel.sourceUri = uri;
          SimulationPanel.currentPanel.client = client;
          SimulationPanel.currentPanel.panel.reveal(vscode.ViewColumn.Beside);
          SimulationPanel.postReachabilityData(reachResult);
          return reachResult;
        }

        const panel = vscode.window.createWebviewPanel(
          SimulationPanel.viewType,
          "Simulation Results",
          vscode.ViewColumn.Beside,
          {
            enableScripts: true,
            retainContextWhenHidden: true,
            localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
          },
        );

        SimulationPanel.currentPanel = new SimulationPanel(panel, extensionUri, false);
        SimulationPanel.currentPanel.client = client;
        SimulationPanel.currentPanel.sourceUri = uri;
        SimulationPanel.postReachabilityData(reachResult);
        return reachResult;
      },
    );
  }

  /**
   * Render a plot for externally generated data (like client-side FMU JS evaluations).
   */
  static createOrShowWithData(
    extensionUri: vscode.Uri,
    result: SimulationResult,
    uri: string,
    client?: LanguageClient,
    targetClassName?: string,
  ): void {
    const clsName = targetClassName || result.projectName;
    if (SimulationPanel.currentPanel) {
      SimulationPanel.currentPanel.sourceUri = uri;
      if (clsName) SimulationPanel.currentPanel.targetClassName = clsName;
      if (client) SimulationPanel.currentPanel.client = client;
      SimulationPanel.currentPanel.panel.reveal(vscode.ViewColumn.Beside);
      SimulationPanel.currentPanel.postResults(result);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      SimulationPanel.viewType,
      "Simulation Results",
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
      },
    );

    SimulationPanel.currentPanel = new SimulationPanel(panel, extensionUri, false);
    SimulationPanel.currentPanel.sourceUri = uri;
    if (clsName) SimulationPanel.currentPanel.targetClassName = clsName;
    if (client) SimulationPanel.currentPanel.client = client;
    SimulationPanel.currentPanel.postResults(result);
  }

  /**
   * Open the simulation webview in live MQTT streaming mode.
   * Connects to the MQTT broker via WebSocket and plots incoming data in real-time.
   */
  static createOrShowLive(extensionUri: vscode.Uri, sessionId?: string, participantId?: string): void {
    const mqttWsUrl =
      vscode.workspace.getConfiguration("modelscript.cosim").get<string>("mqttWsUrl") ?? "wss://modelscript.net/mqtt";

    // Always create a new panel for live mode (don't reuse batch panels)
    if (SimulationPanel.currentPanel?.liveMode) {
      SimulationPanel.currentPanel.panel.reveal(vscode.ViewColumn.Beside);
      SimulationPanel.currentPanel.postLiveConfig(mqttWsUrl, sessionId, participantId);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      SimulationPanel.viewType,
      "Live Simulation",
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
      },
    );

    SimulationPanel.currentPanel = new SimulationPanel(panel, extensionUri, true);
    SimulationPanel.currentPanel.postLiveConfig(mqttWsUrl, sessionId, participantId);
  }

  /** Open a live-plot panel in browser-local mode (no WebSocket, data via postMessage). */
  static createOrShowLiveLocal(extensionUri: vscode.Uri, sessionId?: string): SimulationPanel {
    if (SimulationPanel.currentPanel?.liveMode) {
      SimulationPanel.currentPanel.panel.reveal(vscode.ViewColumn.Beside);
      SimulationPanel.currentPanel.postLiveLocalConfig(sessionId);
      return SimulationPanel.currentPanel;
    }

    const panel = vscode.window.createWebviewPanel(
      SimulationPanel.viewType,
      "Live Simulation (Local)",
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist")],
      },
    );

    SimulationPanel.currentPanel = new SimulationPanel(panel, extensionUri, true);
    SimulationPanel.currentPanel.postLiveLocalConfig(sessionId);
    return SimulationPanel.currentPanel;
  }

  /** Push a single data point to a live local webview. */
  static postLiveDataPoint(variable: string, time: number, value: number): void {
    if (SimulationPanel.currentPanel?.liveMode) {
      SimulationPanel.currentPanel.panel.webview.postMessage({
        type: "liveDataPoint",
        variable,
        time,
        value,
      });
    }

    // Forward live values to the 3D CAD viewer for animation
    if (CadViewerPanel.currentPanel) {
      CadViewerPanel.currentPanel.sendLiveValues({ [variable]: value }, time);
    }
    if (MultiBodyAnimationPanel.currentPanel) {
      MultiBodyAnimationPanel.currentPanel.sendLiveValues({ [variable]: value }, time);
    }
  }

  /**
   * Initializes the simulation webview panel and binds message listeners for interactive parameter sweeps and 3D animation.
   */
  private constructor(panel: vscode.WebviewPanel, extensionUri: vscode.Uri, liveMode: boolean) {
    this.panel = panel;
    this.extensionUri = extensionUri;
    this.liveMode = liveMode;
    this.panel.webview.html = this.getHtmlForWebview();
    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    this.bridgeOptions.client = this._client;
    this.bridgeOptions.getDocument = () => {
      if (this.sourceUri) {
        const match = vscode.workspace.textDocuments?.find((d) => d.uri.toString() === this.sourceUri);
        if (match) return match;
      }
      return vscode.window.activeTextEditor?.document;
    };
    this.bridgeOptions.onUnhandledMessage = async (rawMsg) => {
      type SimulationWebviewMessage =
        | { type: "ready" }
        | {
            type: "simulateRequest";
            payload?: {
              reachabilityMode?: boolean;
              sweepConfig?: unknown;
              startTime?: number;
              stopTime?: number;
              interval?: number;
              tolerance?: number;
              solver?: string;
              rtol?: number;
              atol?: number;
              numberOfIntervals?: number;
              maxStep?: number;
              steadyStateOnly?: boolean;
              parameterOverrides?: Record<string, number>;
            };
          }
        | {
            type: "open3dAnimation";
            payload: { simulationData: { t: number[]; y: number[][]; states: string[] } };
          };
      const msg = rawMsg as SimulationWebviewMessage;
      if (msg.type === "ready") {
        this.isReady = true;
        if (this.lastReachabilityData) {
          SimulationPanel.postReachabilityData(this.lastReachabilityData);
        } else if (this.lastResult) {
          this.postResults(this.lastResult);
        } else if (this.lastLiveConfig) {
          if (this.lastLiveConfig.type === "live") {
            this.postLiveConfig(
              this.lastLiveConfig.mqttWsUrl || "",
              this.lastLiveConfig.sessionId,
              this.lastLiveConfig.participantId,
            );
          } else {
            this.postLiveLocalConfig(this.lastLiveConfig.sessionId);
          }
        }
      } else if (msg.type === "simulateRequest" && this.client) {
        const uri = this.sourceUri;
        if (!uri) return;

        if (msg.payload?.reachabilityMode && !msg.payload?.sweepConfig) {
          await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: "Recomputing reachability flowpipes...",
              cancellable: false,
            },
            async () => {
              if (!this.client) return;
              const reachResult: ReachabilityData = await this.client.sendRequest("modelscript/computeReachability", {
                uri,
                startTime: msg.payload?.startTime,
                stopTime: msg.payload?.stopTime,
                interval: msg.payload?.interval,
                solver: msg.payload?.solver,
                rtol: msg.payload?.rtol,
                atol: msg.payload?.atol,
                numberOfIntervals: msg.payload?.numberOfIntervals,
                maxStep: msg.payload?.maxStep,
                parameterOverrides: msg.payload?.parameterOverrides,
              });
              if (reachResult.error) {
                vscode.window.showErrorMessage(`Reachability analysis failed: ${reachResult.error}`);
                return;
              }
              if (reachResult.experiment) {
                if (msg.payload?.startTime !== undefined) reachResult.experiment.startTime = msg.payload.startTime;
                if (msg.payload?.stopTime !== undefined) reachResult.experiment.stopTime = msg.payload.stopTime;
                if (msg.payload?.interval !== undefined) reachResult.experiment.interval = msg.payload.interval;
                if (msg.payload?.tolerance !== undefined) reachResult.experiment.tolerance = msg.payload.tolerance;
              }
              if (reachResult.parameters && msg.payload?.parameterOverrides) {
                for (const p of reachResult.parameters) {
                  const overrideVal = msg.payload.parameterOverrides[p.name];
                  if (overrideVal !== undefined) {
                    p.defaultValue = overrideVal;
                  }
                }
              }
              SimulationPanel.postReachabilityData(reachResult);
            },
          );
          return;
        }

        await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: "Simulating with new parameters...",
            cancellable: false,
          },
          async () => {
            if (!this.client) return;
            let result: SimulationResult;
            const isPscad = /\.(pscx|pslx|pswx|psmx)$/i.test(uri);

            if (isPscad) {
              let docText: string | undefined;
              try {
                const activeDoc = vscode.window.activeTextEditor?.document;
                if (activeDoc && activeDoc.uri.toString() === uri) {
                  docText = activeDoc.getText();
                } else {
                  const bytes = await vscode.workspace.fs.readFile(vscode.Uri.parse(uri));
                  docText = new TextDecoder().decode(bytes);
                }
              } catch {
                // Fall back if cannot read directly
              }

              interface PhaseMapEntry {
                a?: ArrayLike<number> | undefined;
                b?: ArrayLike<number> | undefined;
                c?: ArrayLike<number> | undefined;
              }
              interface PscadSimulationData {
                time?: number[] | Float64Array | ArrayLike<number> | undefined;
                t?: number[] | ArrayLike<number> | undefined;
                busPhaseVoltages?: Map<string, PhaseMapEntry> | Record<string, PhaseMapEntry> | undefined;
                busVoltages?: Map<string, ArrayLike<number>> | Record<string, ArrayLike<number>> | undefined;
                branchPhaseCurrents?: Map<string, PhaseMapEntry> | Record<string, PhaseMapEntry> | undefined;
                branchCurrents?: Map<string, ArrayLike<number>> | Record<string, ArrayLike<number>> | undefined;
                comtrade?: { cfg: string; dat: string } | undefined;
                pscadOut?: { inf: string; out: { suffix: string; content: string }[] } | undefined;
                pscadPsout?: Uint8Array | string | undefined;
              }
              interface PscadActionResponse extends PscadSimulationData {
                simulationResult?: PscadSimulationData | undefined;
                settings?: { timeStepUs?: number | undefined; durationSec?: number | undefined } | undefined;
                error?: string | undefined;
                project?: string | undefined;
              }

              const res = await this.client.sendRequest<PscadActionResponse>("modelscript/executeAction", {
                actionId: "simulate_hybrid_emt",
                languageId: "pscad",
                uri,
                inputs: {
                  documentText: docText,
                  durationSec: msg.payload?.stopTime,
                  timeStepSec: msg.payload?.interval,
                  exportPsout: true,
                },
              });

              const simRes: PscadSimulationData | undefined = res?.simulationResult ?? res;
              const timeArr: number[] = Array.isArray(simRes?.time)
                ? simRes.time
                : simRes?.time instanceof Float64Array || ArrayBuffer.isView(simRes?.time)
                  ? Array.from(simRes.time as unknown as ArrayLike<number>)
                  : simRes?.t
                    ? Array.isArray(simRes.t)
                      ? simRes.t
                      : Array.from(simRes.t as unknown as ArrayLike<number>)
                    : [];

              const stateNames: string[] = [];
              const yRows: number[][] = [];

              if (simRes?.busPhaseVoltages) {
                const mapEntries: [string, PhaseMapEntry][] =
                  simRes.busPhaseVoltages instanceof Map
                    ? Array.from(simRes.busPhaseVoltages.entries())
                    : Object.entries(simRes.busPhaseVoltages);
                for (const [bus, phases] of mapEntries) {
                  for (const ph of ["a", "b", "c"] as const) {
                    if (phases?.[ph]) {
                      stateNames.push(`v_${bus}_${ph}`);
                      yRows.push(Array.from(phases[ph]));
                    }
                  }
                }
              } else if (simRes?.busVoltages) {
                const mapEntries: [string, ArrayLike<number>][] =
                  simRes.busVoltages instanceof Map
                    ? Array.from(simRes.busVoltages.entries())
                    : Object.entries(simRes.busVoltages);
                for (const [bus, arr] of mapEntries) {
                  stateNames.push(`v_${bus}`);
                  yRows.push(Array.from(arr));
                }
              }

              if (simRes?.branchPhaseCurrents) {
                const mapEntries: [string, PhaseMapEntry][] =
                  simRes.branchPhaseCurrents instanceof Map
                    ? Array.from(simRes.branchPhaseCurrents.entries())
                    : Object.entries(simRes.branchPhaseCurrents);
                for (const [branch, phases] of mapEntries) {
                  for (const ph of ["a", "b", "c"] as const) {
                    if (phases?.[ph]) {
                      stateNames.push(`i_${branch}_${ph}`);
                      yRows.push(Array.from(phases[ph]));
                    }
                  }
                }
              } else if (simRes?.branchCurrents) {
                const mapEntries: [string, ArrayLike<number>][] =
                  simRes.branchCurrents instanceof Map
                    ? Array.from(simRes.branchCurrents.entries())
                    : Object.entries(simRes.branchCurrents);
                for (const [branch, arr] of mapEntries) {
                  stateNames.push(`i_${branch}`);
                  yRows.push(Array.from(arr));
                }
              }

              let yMatrix: number[][] = [];
              if (yRows.length > 0 && timeArr.length > 0) {
                const nSteps = timeArr.length;
                const nVars = yRows.length;
                yMatrix = new Array(nSteps);
                for (let ti = 0; ti < nSteps; ti++) {
                  const row = new Array(nVars);
                  for (let vi = 0; vi < nVars; vi++) {
                    row[vi] = yRows[vi]![ti] ?? 0;
                  }
                  yMatrix[ti] = row;
                }
              }

              const dt = timeArr.length > 1 ? timeArr[1]! - timeArr[0]! : (res?.settings?.timeStepUs ?? 50) * 1e-6;
              const tStop = timeArr[timeArr.length - 1] ?? res?.settings?.durationSec ?? 0.25;

              interface PscadActionResponseWithReport extends PscadActionResponse {
                simulationReport?: {
                  status?: "ok" | "degraded" | "rejected" | undefined;
                  fidelitySummary?: string | undefined;
                };
                diagnostics?: { code?: string; message?: string; severity?: string }[];
              }
              const typedRes = res as PscadActionResponseWithReport | undefined;
              const fidelityErr =
                typedRes?.simulationReport?.status === "rejected"
                  ? (typedRes.simulationReport.fidelitySummary ??
                    typedRes.diagnostics?.find((d) => d.code === "P6100" || d.severity === "error")?.message ??
                    "PSCAD netlist rejected by strict fidelity gate.")
                  : undefined;

              result = {
                t: timeArr,
                y: yMatrix,
                states: stateNames,
                parameters: [],
                experiment: {
                  startTime: timeArr[0] ?? 0,
                  stopTime: tStop,
                  interval: dt,
                  tolerance: 1e-4,
                  solver: "Dommel Companion (EMT)",
                },
                error: res?.error ?? fidelityErr,
                comtrade: res?.comtrade ?? simRes?.comtrade,
                pscadOut: res?.pscadOut ?? simRes?.pscadOut,
                pscadPsout: res?.pscadPsout ?? simRes?.pscadPsout,
                projectName: res?.project ?? "pscad_model",
              };
            } else {
              let className = this.targetClassName;
              if (!className) {
                const docText = vscode.window.activeTextEditor?.document.getText();
                if (docText) {
                  const wm = docText.match(/^\s*within\s*([a-zA-Z0-9_.]+)\s*;/m);
                  const pkg = wm?.[1]?.trim();
                  const m = docText.match(/\b(?:model|block|class|record)\s+([A-Za-z0-9_]+)/);
                  if (m?.[1]) {
                    className = pkg ? `${pkg}.${m[1]}` : m[1];
                    this.targetClassName = className;
                  }
                }
              }
              try {
                const simulateRes = await this.client.sendRequest<SimulationResult>("modelscript/simulate", {
                  uri,
                  ...(className ? { className } : {}),
                  startTime: msg.payload?.startTime,
                  stopTime: msg.payload?.stopTime,
                  interval: msg.payload?.interval,
                  solver: msg.payload?.solver,
                  rtol: msg.payload?.rtol,
                  atol: msg.payload?.atol,
                  numberOfIntervals: msg.payload?.numberOfIntervals,
                  maxStep: msg.payload?.maxStep,
                  steadyStateOnly: msg.payload?.steadyStateOnly,
                  parameterOverrides: msg.payload?.parameterOverrides,
                  sweepConfig: msg.payload?.sweepConfig,
                });
                if (simulateRes?.error) {
                  throw new Error(simulateRes.error);
                }
                result = simulateRes;
              } catch {
                const activeDoc = vscode.window.activeTextEditor?.document;
                const res = await this.client.sendRequest<
                  Partial<SimulationResult> & {
                    t?: number[] | Record<string, number> | undefined;
                    y?: number[][] | Record<string, number[] | Record<string, number>> | undefined;
                  }
                >("modelscript/executeAction", {
                  actionId: "simulate",
                  languageId: activeDoc?.languageId ?? "modelica",
                  uri,
                  inputs: {
                    ...(className ? { name: className } : {}),
                    documentText: activeDoc?.getText(),
                    startTime: msg.payload?.startTime,
                    stopTime: msg.payload?.stopTime,
                    interval: msg.payload?.interval,
                    solver: msg.payload?.solver,
                    rtol: msg.payload?.rtol,
                    atol: msg.payload?.atol,
                    numberOfIntervals: msg.payload?.numberOfIntervals,
                    maxStep: msg.payload?.maxStep,
                    steadyStateOnly: msg.payload?.steadyStateOnly,
                    parameterOverrides: msg.payload?.parameterOverrides,
                    sweepConfig: msg.payload?.sweepConfig,
                  },
                });
                const rawResY: (number[] | Record<string, number>)[] = Array.isArray(res?.y)
                  ? res.y
                  : (Object.values(res?.y || {}) as (number[] | Record<string, number>)[]);
                result = {
                  t: Array.isArray(res?.t) ? res.t : Object.values(res?.t || {}),
                  y: rawResY.map((row: number[] | Record<string, number>) =>
                    Array.isArray(row) ? row : Object.values(row),
                  ),
                  states: res?.states || [],
                  parameters: res?.parameters,
                  experiment: res?.experiment,
                  error: res?.error,
                  sweepResults: res?.sweepResults,
                  telemetry: res?.telemetry,
                };
              }
            }

            if (result && result.t) {
              result.t = Array.isArray(result.t) ? result.t : Object.values(result.t);
            }
            if (result && result.y) {
              const rawY = Array.isArray(result.y)
                ? result.y
                : (Object.values(result.y) as (number[] | Record<string, number>)[]);
              result.y = rawY.map((row: number[] | Record<string, number>) =>
                Array.isArray(row) ? row : Object.values(row),
              );
            }

            if (result.error) {
              vscode.window.showErrorMessage(`Simulation failed: ${result.error}`);
              return;
            }
            if (!result.t || result.t.length === 0) {
              vscode.window.showWarningMessage("Simulation produced no data.");
              return;
            }

            // Inject user requested overrides back into the result so the webview preserves them
            if (result.experiment) {
              if (msg.payload?.startTime !== undefined) result.experiment.startTime = msg.payload.startTime;
              if (msg.payload?.stopTime !== undefined) result.experiment.stopTime = msg.payload.stopTime;
              if (msg.payload?.interval !== undefined) result.experiment.interval = msg.payload.interval;
              if (msg.payload?.tolerance !== undefined) result.experiment.tolerance = msg.payload.tolerance;
              if (msg.payload?.solver !== undefined) result.experiment.solver = msg.payload.solver;
            } else {
              result.experiment = {
                startTime: msg.payload?.startTime,
                stopTime: msg.payload?.stopTime,
                interval: msg.payload?.interval,
                tolerance: msg.payload?.tolerance,
                solver: msg.payload?.solver,
              };
            }

            if (result.parameters && msg.payload?.parameterOverrides) {
              for (const p of result.parameters) {
                const overrideVal = msg.payload.parameterOverrides[p.name];
                if (overrideVal !== undefined) {
                  p.defaultValue = overrideVal;
                }
              }
            }

            this.postResults(result);
          },
        );
      } else if (msg.type === "open3dAnimation" && this.client && this.sourceUri) {
        // Launch the 3D Multi-Body Animation viewer
        MultiBodyAnimationPanel.createOrShow(
          this.extensionUri,
          this.client,
          msg.payload.simulationData,
          this.sourceUri,
        );
      }
    };
    this.disposables.push(attachExtensionWebviewBridge(this.panel.webview, this.bridgeOptions));
  }

  /**
   * Posts batch simulation results to the webview chart and forwards trajectory data
   * to any open 3D CAD or Multi-Body animation panels.
   */
  public postResults(result: SimulationResult) {
    const enriched: SimulationResult = { ...result };
    if (!enriched.waterCompliance && enriched.t?.length && enriched.y?.length && enriched.states?.length) {
      const waterReport = evaluateWaterCompliance(enriched.t, enriched.y, enriched.states);
      if (waterReport) {
        enriched.waterCompliance = waterReport;
      }
    }
    if (!enriched.pscadExports && (enriched.comtrade || enriched.pscadOut || enriched.pscadPsout)) {
      const psoutBase64 =
        typeof enriched.pscadPsout === "string"
          ? enriched.pscadPsout
          : enriched.pscadPsout instanceof Uint8Array
            ? uint8ArrayToBase64(enriched.pscadPsout)
            : undefined;
      enriched.pscadExports = {
        projectName: enriched.projectName,
        psoutBase64,
        comtrade: enriched.comtrade,
        pscadOut: enriched.pscadOut
          ? {
              inf: enriched.pscadOut.inf,
              files: enriched.pscadOut.out.map((f) => ({ name: f.suffix, content: f.content })),
            }
          : undefined,
      };
    }

    this.lastResult = enriched;
    this.lastReachabilityData = undefined;
    const isDark =
      vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark ||
      vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast;
    this.panel.webview.postMessage({ type: "simulationData", data: enriched, isDark });

    // Also forward simulation data to the 3D CAD viewer for animation
    if (CadViewerPanel.currentPanel && enriched.t && enriched.y && enriched.states) {
      CadViewerPanel.currentPanel.sendSimulationData(enriched.t, enriched.y, enriched.states);
    }
    if (MultiBodyAnimationPanel.currentPanel && enriched.t && enriched.y && enriched.states) {
      MultiBodyAnimationPanel.currentPanel.loadData({ t: enriched.t, y: enriched.y, states: enriched.states });
    }
  }

  /**
   * Forward an IEEE 2800-2022 or water/hydraulics domain compliance report to the active simulation panel.
   */
  static postComplianceReport(report: unknown, kind: "ieee2800" | "water" = "ieee2800"): void {
    if (SimulationPanel.currentPanel) {
      if (SimulationPanel.currentPanel.lastResult) {
        if (kind === "water") {
          SimulationPanel.currentPanel.lastResult.waterCompliance = report as WaterComplianceReport;
        } else {
          SimulationPanel.currentPanel.lastResult.complianceReport = report;
        }
      }
      SimulationPanel.currentPanel.panel.webview.postMessage({
        type: "complianceReport",
        report,
        kind,
      });
    }
  }

  /**
   * Configures the webview for live MQTT WebSocket streaming mode.
   */
  private postLiveConfig(mqttWsUrl: string, sessionId?: string, participantId?: string) {
    this.lastLiveConfig = { type: "live", mqttWsUrl, sessionId, participantId };
    const isDark =
      vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark ||
      vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast;
    this.panel.webview.postMessage({
      type: "liveMode",
      mqttWsUrl,
      sessionId,
      participantId,
      isDark,
    });
  }

  /**
   * Configures the webview for browser-local live streaming mode (data pushed via `postMessage`).
   */
  private postLiveLocalConfig(sessionId?: string) {
    this.lastLiveConfig = { type: "liveLocal", sessionId };
    const isDark =
      vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark ||
      vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast;
    this.panel.webview.postMessage({
      type: "liveLocalMode",
      sessionId,
      isDark,
    });
  }

  /**
   * Forward verification limit lines to the simulation chart overlay.
   * Each limit draws a dashed horizontal line at the constraint value.
   */
  static postVerificationLimits(limits: { variable: string; value: number; label: string; violated: boolean }[]): void {
    if (SimulationPanel.currentPanel) {
      SimulationPanel.currentPanel.panel.webview.postMessage({
        type: "verificationLimits",
        limits,
      });
    }
  }

  /**
   * Forward Monte Carlo statistics to the simulation chart for fan-chart rendering.
   * The webview already handles 'monteCarloData' messages with percentile band drawing.
   */
  static postMonteCarloData(
    data: {
      numSamples: number;
      statistics: Record<
        string,
        {
          mean: number[];
          stddev: number[];
          ciLo: number[];
          ciHi: number[];
          percentiles: Record<string, number[]>;
        }
      >;
      t: number[];
      convergence: { coeffOfVariation: number; effectiveSampleSize: number };
    },
    isDark: boolean,
  ): void {
    if (SimulationPanel.currentPanel) {
      SimulationPanel.currentPanel.panel.webview.postMessage({
        type: "monteCarloData",
        data,
        isDark,
      });
    }
  }

  /**
   * Forward reachability flowpipe envelopes to the simulation chart for multi-envelope ribbon rendering.
   * Renders Zonotope, Octagon, Affine, and Interval enclosures against requirements.
   */
  static postReachabilityData(data: ReachabilityData, isDark?: boolean): void {
    if (SimulationPanel.currentPanel) {
      SimulationPanel.currentPanel.lastReachabilityData = data;
      const dark =
        isDark ??
        (vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark ||
          vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast);
      SimulationPanel.currentPanel.panel.webview.postMessage({
        type: "reachabilityData",
        data,
        isDark: dark,
      });
    }
  }

  /**
   * Generates the HTML document and CSP policy for the simulation results webview.
   */
  private getHtmlForWebview(): string {
    const webview = this.panel.webview;
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "dist", "simulation-webview.js"));
    const nonce = getNonce();

    // Allow WebSocket connections for live MQTT streaming, source maps, and local dev server
    const connectSrc = `connect-src 'self' ${webview.cspSource} https: wss: http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:* data: blob:;`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'; script-src ${webview.cspSource} 'nonce-${nonce}'; ${connectSrc}">
  <title>Simulation Results</title>
  <style>
    body {
      margin: 0;
      padding: 0;
      overflow: hidden;
      width: 100vw;
      height: 100vh;
      background: var(--vscode-editor-background, #1e1e1e);
      color: var(--vscode-foreground, #ccc);
      font-family: var(--vscode-font-family, system-ui, sans-serif);
    }
    #main-layout {
      width: 100%;
      height: 100%;
      display: flex;
      flex-direction: row;
    }
    #sidebar {
      width: 300px;
      min-width: 200px;
      max-width: 50%;
      resize: horizontal;
      overflow-y: auto;
      overflow-x: hidden;
      border-right: 1px solid var(--vscode-panel-border, #333);
      background: var(--vscode-sideBar-background, #252526);
      display: flex;
      flex-direction: column;
    }
    .sidebar-section {
      border-bottom: 1px solid var(--vscode-panel-border, #333);
      display: flex;
      flex-direction: column;
      flex: 1;
      min-height: 0;
    }
    .sidebar-section.collapsed {
      flex: 0 0 auto;
    }
    #settings-section {
      flex: 0 0 auto;
      max-height: 50vh;
    }
    .sidebar-header {
      padding: 8px 16px;
      font-size: 11px;
      font-weight: 600;
      text-transform: uppercase;
      color: var(--vscode-sideBarTitle-foreground, #ccc);
      cursor: pointer;
      user-select: none;
      display: flex;
      align-items: center;
      background: transparent;
    }
    .sidebar-header:hover {
      background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.12));
    }
    .sidebar-header::before {
      content: "▼";
      font-size: 9px;
      margin-right: 6px;
      transition: transform 0.1s;
    }
    .sidebar-section.collapsed .sidebar-header::before {
      transform: rotate(-90deg);
    }
    .sidebar-content {
      padding: 4px 0;
      display: block;
      flex: 1;
      overflow-y: auto;
    }
    .sidebar-section.collapsed .sidebar-content {
      display: none;
    }
    .settings-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 5px 16px;
      font-size: 12px;
      gap: 8px;
    }
    .settings-row.checkbox-row {
      justify-content: flex-start;
      gap: 12px;
    }
    .settings-row.checkbox-row input[type="checkbox"] {
      width: auto;
      margin: 0;
      cursor: pointer;
    }
    .settings-row label {
      color: var(--vscode-sideBar-foreground, #ccc);
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      margin-right: 4px;
    }
    .settings-row input, .settings-row select {
      width: 100px;
      background: var(--vscode-input-background, #3c3c3c);
      color: var(--vscode-input-foreground, #ccc);
      border: 1px solid var(--vscode-input-border, transparent);
      padding: 4px 6px;
      font-family: inherit;
      font-size: 11px;
      border-radius: 6px;
      box-sizing: border-box;
      transition: border-color 0.15s, outline 0.15s;
    }
    .settings-row input:focus, .settings-row select:focus {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: -1px;
    }
    .settings-row select.settings-select {
      flex: 1 1 auto;
      width: auto;
      min-width: 0;
      max-width: 170px;
      text-overflow: ellipsis;
    }
    .section-badge {
      margin-left: 6px;
      padding: 1px 6px;
      font-size: 10px;
      font-weight: 500;
      border-radius: 10px;
      background: rgba(128, 128, 128, 0.2);
      color: var(--vscode-descriptionForeground, #aaa);
    }
    .header-actions {
      margin-left: auto;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .icon-btn {
      background: transparent;
      border: none;
      color: var(--vscode-descriptionForeground, #888);
      cursor: pointer;
      font-size: 10px;
      padding: 2px 4px;
      border-radius: 6px;
    }
    .icon-btn:hover {
      color: var(--vscode-foreground, #fff);
      background: rgba(255, 255, 255, 0.08);
    }
    .sidebar-controls {
      padding: 4px 12px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      border-bottom: 1px solid rgba(128, 128, 128, 0.15);
    }
    .search-box {
      position: relative;
      display: flex;
      align-items: center;
    }
    .search-box input {
      width: 100%;
      background: var(--vscode-input-background, #3c3c3c);
      color: var(--vscode-input-foreground, #ccc);
      border: 1px solid var(--vscode-input-border, transparent);
      padding: 5px 22px 5px 8px;
      font-family: inherit;
      font-size: 11px;
      border-radius: 6px;
      box-sizing: border-box;
      transition: border-color 0.15s, outline 0.15s;
    }
    .search-box input:focus {
      outline: 1px solid var(--vscode-focusBorder);
    }
    .search-box .clear-btn {
      position: absolute;
      right: 4px;
      background: transparent;
      border: none;
      color: var(--vscode-descriptionForeground, #888);
      cursor: pointer;
      font-size: 10px;
      padding: 0 2px;
      display: none;
    }
    .bulk-actions {
      display: flex;
      gap: 4px;
    }
    .bulk-actions button {
      flex: 1;
      padding: 3px 6px;
      font-size: 10px;
      font-weight: 500;
      background: var(--vscode-button-secondaryBackground, #3a3d41);
      color: var(--vscode-button-secondaryForeground, #ffffff);
      border: 1px solid transparent;
      border-radius: 999px;
      cursor: pointer;
      transition: background 0.15s;
    }
    .bulk-actions button:hover {
      background: var(--vscode-button-secondaryHoverBackground, #45494e);
    }
    .advanced-settings-details {
      margin: 8px 16px;
      border-top: 1px dashed var(--vscode-panel-border, #444);
      padding-top: 6px;
    }
    .advanced-summary {
      font-size: 11px;
      font-weight: 500;
      color: var(--vscode-descriptionForeground, #888);
      cursor: pointer;
      user-select: none;
      outline: none;
    }
    .advanced-content {
      padding-top: 6px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .advanced-content .settings-row {
      padding: 2px 0;
    }
    .sidebar-footer {
      padding: 12px 14px;
      background: var(--vscode-sideBar-background, #252526);
      border-top: 1px solid var(--vscode-panel-border, #333);
      flex-shrink: 0;
    }
    .sim-telemetry {
      font-size: 10px;
      font-family: monospace;
      color: #2da44e;
      text-align: center;
      margin-bottom: 6px;
    }
    .simulate-btn {
      width: 100%;
      padding: 8px;
      background: var(--vscode-button-background, #0e639c);
      color: var(--vscode-button-foreground, #ffffff);
      border: none;
      border-radius: 6px;
      cursor: pointer;
      font-size: 12px;
      font-weight: 600;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
    }
    .simulate-btn:hover {
      background: var(--vscode-button-hoverBackground, #1177bb);
    }
    .btn-subtext {
      font-size: 10px;
      opacity: 0.75;
      font-weight: normal;
    }
    /* Parameter Item UI */
    .param-item {
      display: flex;
      flex-direction: column;
      padding: 6px 14px;
      border-bottom: 1px solid rgba(128, 128, 128, 0.08);
      font-size: 12px;
    }
    .param-item.hidden {
      display: none;
    }
    .param-item-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 4px;
    }
    .param-label {
      display: flex;
      align-items: center;
      color: var(--vscode-sideBar-foreground, #ccc);
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 11px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .param-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: #007acc;
      margin-right: 6px;
      flex-shrink: 0;
    }
    .param-actions {
      display: flex;
      gap: 4px;
      align-items: center;
    }
    .param-action-btn {
      background: transparent;
      border: none;
      color: var(--vscode-descriptionForeground, #888);
      cursor: pointer;
      font-size: 11px;
      padding: 1px 3px;
      border-radius: 2px;
    }
    .param-action-btn:hover {
      color: var(--vscode-foreground, #fff);
      background: rgba(255, 255, 255, 0.1);
    }
    .param-controls {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .param-slider {
      flex: 1;
      height: 4px;
      cursor: pointer;
      accent-color: var(--vscode-button-background, #0e639c);
    }
    .param-input {
      width: 70px;
      background: var(--vscode-input-background, #3c3c3c);
      color: var(--vscode-input-foreground, #ccc);
      border: 1px solid var(--vscode-input-border, transparent);
      padding: 2px 4px;
      font-family: inherit;
      font-size: 11px;
      border-radius: 2px;
    }
    .param-sweep-panel {
      margin-top: 6px;
      background: rgba(0, 0, 0, 0.2);
      border-radius: 3px;
      padding: 6px 8px;
      display: flex;
      flex-direction: column;
      gap: 4px;
      font-size: 11px;
    }
    .param-sweep-row {
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .param-sweep-row label {
      width: 36px;
      color: var(--vscode-descriptionForeground, #888);
    }
    .param-sweep-row input {
      flex: 1;
      width: 50px;
      background: var(--vscode-input-background, #3c3c3c);
      color: var(--vscode-input-foreground, #ccc);
      border: 1px solid var(--vscode-input-border, transparent);
      padding: 1px 4px;
      font-size: 10px;
    }
    .btn-run-sweep {
      padding: 3px 6px;
      background: #8957e5;
      color: white;
      border: none;
      border-radius: 2px;
      cursor: pointer;
      font-size: 10px;
      font-weight: 600;
      margin-top: 2px;
    }
    .btn-run-sweep:hover {
      background: #a371f7;
    }
    /* Variable Item Dual-Y Pill and Metrics */
    .tree-item-actions {
      margin-left: auto;
      display: flex;
      align-items: center;
      gap: 4px;
    }
    .axis-pill {
      font-size: 9px;
      font-weight: 600;
      padding: 0 4px;
      border-radius: 3px;
      border: 1px solid rgba(128,128,128,0.4);
      background: rgba(0,0,0,0.2);
      color: var(--vscode-descriptionForeground);
      cursor: pointer;
      user-select: none;
    }
    .axis-pill.right {
      border-color: #f78166;
      color: #f78166;
      background: rgba(247, 129, 102, 0.15);
    }
    .var-stat-pill {
      font-size: 9px;
      font-family: monospace;
      color: var(--vscode-descriptionForeground);
      opacity: 0.8;
      margin-right: 4px;
    }
    #tree-view, #parameters-view {
      margin: 0;
    }
    #chart-container {
      flex: 1;
      min-width: 0;
      min-height: 0;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      position: relative;
      container-type: inline-size;
    }
    #sim-view-tabs {
      display: flex;
      align-items: center;
      gap: 4px;
      padding: 4px 12px 0;
      border-bottom: 1px solid var(--vscode-panel-border, #333);
      background: var(--vscode-editor-background, #1e1e1e);
      flex: 0 0 auto;
    }
    #sim-view-tabs button.sim-view-tab {
      background: transparent;
      border: none;
      border-bottom: 2px solid transparent;
      color: var(--vscode-descriptionForeground, #888);
      padding: 6px 10px;
      font-size: 12px;
      cursor: pointer;
    }
    #sim-view-tabs button.sim-view-tab.active {
      color: var(--vscode-foreground, #ccc);
      border-bottom-color: var(--vscode-focusBorder, #007fd4);
      font-weight: 600;
    }
    .sim-tab-panel {
      display: none;
      flex: 1;
      min-height: 0;
      flex-direction: column;
      position: relative;
      overflow: hidden;
    }
    .sim-tab-panel.active {
      display: flex;
    }
    .sim-tab-scroll {
      flex: 1;
      min-height: 0;
      overflow-y: auto;
      padding: 16px;
    }
    canvas {
      flex: 1;
      width: 100%;
      height: 100%;
      min-width: 0;
      min-height: 0;
    }
    #toolbar {
      display: none;
      padding: 6px 12px;
      gap: 8px;
      align-items: center;
      font-size: 12px;
      border-bottom: 1px solid var(--vscode-panel-border, #333);
      flex-wrap: wrap;
    }
    #toolbar.visible { display: flex; }
    #toolbar:not(.live-mode) .live-only {
      display: none;
    }
    .toolbar-group {
      display: inline-flex;
      align-items: center;
      gap: 4px;
    }
    .toolbar-divider {
      width: 1px;
      height: 16px;
      background: var(--vscode-panel-border, #444);
      margin: 0 2px;
    }
    #toolbar select {
      background: var(--vscode-dropdown-background);
      color: var(--vscode-dropdown-foreground);
      border: 1px solid var(--vscode-dropdown-border, transparent);
      padding: 3px 8px;
      font-family: inherit;
      font-size: 11px;
      border-radius: 6px;
      cursor: pointer;
    }
    #toolbar select:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: -1px;
    }
    #toolbar button {
      padding: 4px 10px;
      border: 1px solid transparent;
      border-radius: 6px;
      background: transparent;
      color: var(--vscode-foreground, #ccc);
      cursor: pointer;
      font-size: 11px;
      display: inline-flex;
      align-items: center;
      gap: 4px;
      white-space: nowrap;
      transition: background 0.15s, border-color 0.15s;
    }
    #toolbar button:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.18)); }
    #toolbar button:focus-visible {
      outline: 1px solid var(--vscode-focusBorder);
      outline-offset: -1px;
    }
    /* Active toggle state (JS adds .active and inline border colors; neutralize the inline look) */
    #toolbar button.active {
      background: var(--vscode-toolbar-activeBackground, rgba(128,128,128,0.28)) !important;
      border-color: var(--vscode-focusBorder, #38bdf8) !important;
    }
    #view-mode-group {
      background: var(--vscode-editorWidget-background, rgba(128,128,128,0.12));
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.3));
      border-radius: 6px;
      padding: 2px;
      gap: 2px;
    }
    #toolbar button.mode-tab {
      padding: 2px 8px;
      border-radius: 4px;
      border: 1px solid transparent;
      font-size: 11px;
    }
    #toolbar button.mode-tab.active {
      background: var(--vscode-button-background, #0e639c) !important;
      color: var(--vscode-button-foreground, #fff) !important;
      border-color: transparent !important;
      font-weight: 600;
    }
    /* Option toggles rendered as pills */
    #toolbar .toggle-pill {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      padding: 3px 10px;
      border-radius: 999px;
      border: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.35));
      color: var(--vscode-foreground);
      cursor: pointer;
      font-size: 11px;
      user-select: none;
      transition: background 0.15s, border-color 0.15s;
    }
    #toolbar .toggle-pill:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.18)); }
    #toolbar .toggle-pill:has(input:checked) {
      background: var(--vscode-badge-background, #0e639c);
      color: var(--vscode-badge-foreground, #fff);
      border-color: transparent;
    }
    #toolbar .toggle-pill input { display: none; }
    #toolbar .toolbar-label {
      color: var(--vscode-descriptionForeground);
      font-size: 11px;
      font-weight: 500;
    }
    #toolbar .toolbar-primary {
      background: var(--vscode-button-background, #0e639c) !important;
      color: var(--vscode-button-foreground, #fff) !important;
    }
    #toolbar .status-indicator {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #666;
    }
    #toolbar .status-indicator.connected { background: #2da44e; }
    #toolbar .status-indicator.connecting { background: #bf8700; animation: pulse 1s infinite; }
    #toolbar .status-indicator.error { background: #cf222e; }
    @keyframes pulse { 0%,100% { opacity: 1; } 50% { opacity: 0.4; } }
    #toolbar .status-text { color: var(--vscode-descriptionForeground); }
    #toolbar .spacer { flex: 1; }
    @container (max-width: 640px) {
      #toolbar .lbl { display: none; }
      #toolbar button { padding: 4px 7px; }
    }
    #toolbar .menu { position: relative; display: inline-block; }
    #runs-bar { display: none; flex-wrap: wrap; gap: 6px; padding: 4px 12px; border-bottom: 1px solid var(--vscode-panel-border, #333); }
    #runs-bar.has-runs { display: flex; }
    .run-chip {
      --run-color: var(--vscode-focusBorder, #38bdf8);
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 4px 2px 10px;
      border-radius: 999px;
      font-size: 11px;
      cursor: pointer;
      user-select: none;
      color: var(--vscode-foreground);
      border: 1px dashed var(--run-color);
      transition: opacity 0.15s, background 0.15s, border-color 0.15s;
    }
    .run-chip:hover { background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.18)); }
    .run-chip.off { opacity: 0.45; border-color: var(--vscode-panel-border, #555) !important; text-decoration: line-through; }
    .run-chip .run-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--run-color); }
    .run-chip.off .run-dot { background: transparent !important; border: 1px solid currentColor; box-sizing: border-box; }
    .run-chip .run-close {
      border: none; background: transparent; color: inherit; cursor: pointer;
      font-size: 10px; width: 16px; height: 16px; border-radius: 50%; padding: 0; line-height: 16px;
    }
    .run-chip .run-close:hover { background: rgba(128,128,128,0.3); }
    .run-chip .run-rename {
      width: 90px; font: inherit; padding: 0 4px; border-radius: 4px;
      background: var(--vscode-input-background); color: var(--vscode-input-foreground);
      border: 1px solid var(--vscode-focusBorder);
    }
    #toolbar .menu-panel {
      display: none;
      position: absolute;
      right: 0;
      top: calc(100% + 4px);
      z-index: 50;
      min-width: 150px;
      padding: 4px;
      flex-direction: column;
      gap: 2px;
      background: var(--vscode-menu-background, var(--vscode-editorWidget-background, #252526));
      color: var(--vscode-menu-foreground, var(--vscode-foreground));
      border: 1px solid var(--vscode-menu-border, var(--vscode-widget-border, rgba(128,128,128,0.35)));
      border-radius: 8px;
      box-shadow: 0 4px 16px rgba(0,0,0,0.35);
    }
    #toolbar .menu.open .menu-panel { display: flex; }
    #toolbar .menu-panel button { justify-content: flex-start; width: 100%; box-sizing: border-box; }
    /* Tree View Native Controls */
    .tree-node {
      list-style: none;
      padding-left: 8px;
      margin: 0;
    }
    .tree-root {
      padding-left: 0;
    }
    .tree-item {
      display: flex;
      align-items: center;
      padding: 4px 4px 4px 8px;
      cursor: pointer;
      user-select: none;
      color: var(--vscode-sideBar-foreground, #ccc);
      font-size: 13px;
    }
    .tree-item:hover {
      background: var(--vscode-list-hoverBackground, #2a2d2e);
    }
    .tree-caret {
      width: 16px;
      height: 16px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      transition: transform 0.1s;
    }
    .tree-caret::before {
      content: "▶";
      font-size: 10px;
      color: var(--vscode-icon-foreground, #c5c5c5);
    }
    .tree-caret.expanded {
      transform: rotate(90deg);
    }
    .tree-caret.empty {
      visibility: hidden;
    }
    .tree-checkbox {
      margin: 0 6px 0 0;
      accent-color: var(--vscode-button-background, #0e639c);
      cursor: pointer;
    }
    .tree-label {
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .tree-children {
      display: none;
      margin: 0;
      padding: 0;
    }
    .tree-children.expanded {
      display: block;
    }
    canvas {
      flex: 1;
    }
    #placeholder {
      position: absolute;
      inset: 0;
      z-index: 5;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 10px;
      background: var(--vscode-editor-background, #1e1e1e);
      color: var(--vscode-descriptionForeground);
      font-size: 13px;
      text-align: center;
      pointer-events: none;
    }
    #placeholder .empty-icon { font-size: 36px; opacity: 0.5; }
    #placeholder .empty-title { color: var(--vscode-foreground); font-size: 14px; font-weight: 500; }
    #placeholder button {
      pointer-events: auto;
      margin-top: 6px;
      padding: 6px 16px;
      border: none;
      border-radius: 6px;
      background: var(--vscode-button-background, #0e639c);
      color: var(--vscode-button-foreground, #fff);
      font-size: 12px;
      cursor: pointer;
    }
    #placeholder button:hover { background: var(--vscode-button-hoverBackground, #1177bb); }
    #placeholder kbd {
      font-family: inherit;
      font-size: 10px;
      opacity: 0.75;
      margin-left: 6px;
    }
    #tooltip {
      position: absolute;
      display: none;
      background: var(--vscode-editorWidget-background, #252526);
      border: 1px solid var(--vscode-editorWidget-border, #454545);
      border-radius: 8px;
      padding: 8px 12px;
      font-size: 12px;
      pointer-events: none;
      z-index: 10;
      box-shadow: 0 4px 16px rgba(0,0,0,0.35);
      backdrop-filter: blur(8px);
    }
    #cursor-hud {
      display: none;
      position: absolute;
      bottom: 45px;
      left: 70px;
      background: var(--vscode-editorWidget-background, rgba(30, 30, 30, 0.92));
      backdrop-filter: blur(12px);
      border: 1px solid var(--vscode-editorWidget-border, #454545);
      border-radius: 8px;
      padding: 8px 16px;
      font-size: 11px;
      font-family: var(--vscode-editor-font-family, monospace);
      color: var(--vscode-foreground, #eee);
      z-index: 5;
      pointer-events: none;
      box-shadow: 0 6px 20px rgba(0,0,0,0.45);
      flex-wrap: wrap;
      gap: 16px;
    }
    #cursor-hud.visible {
      display: flex;
    }
    .hud-metric {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .hud-label {
      font-size: 9px;
      text-transform: uppercase;
      letter-spacing: 0.5px;
      color: var(--vscode-descriptionForeground, #888);
    }
    .hud-value {
      font-weight: 600;
    }
    #stats-drawer {
      display: none;
      max-height: 170px;
      overflow-y: auto;
      border-top: 1px solid var(--vscode-panel-border, #333);
      background: var(--vscode-sideBar-background, #252526);
      padding: 8px 12px;
      font-size: 11px;
      font-family: var(--vscode-editor-font-family, monospace);
      flex: 0 0 auto;
    }
    #stats-drawer.visible {
      display: block;
    }
    #stats-drawer table {
      width: 100%;
      border-collapse: collapse;
    }
    #stats-drawer th {
      text-align: left;
      font-size: 10px;
      text-transform: uppercase;
      color: var(--vscode-descriptionForeground, #888);
      border-bottom: 1px solid var(--vscode-panel-border, #333);
      padding: 3px 6px;
      position: sticky;
      top: 0;
      background: var(--vscode-sideBar-background, #252526);
    }
    #stats-drawer td {
      padding: 3px 6px;
      border-bottom: 1px solid rgba(128, 128, 128, 0.12);
      white-space: nowrap;
    }
    .stats-dot {
      display: inline-block;
      width: 8px;
      height: 8px;
      border-radius: 50%;
      margin-right: 6px;
      vertical-align: middle;
    }
  </style>
</head>
<body>
  <div id="main-layout">
    <div id="sidebar">
      <div class="sidebar-section" id="vars-section">
        <div class="sidebar-header">
          <span>Variables</span>
          <span id="var-count-badge" class="section-badge"></span>
        </div>
        <div class="sidebar-controls">
          <div class="search-box">
            <input type="text" id="var-search" placeholder="Search variables (e.g. der, v)..." autocomplete="off">
            <button id="btn-clear-var-search" class="clear-btn" title="Clear filter">✕</button>
          </div>
          <div class="bulk-actions">
            <button id="btn-vars-all" title="Select All">All</button>
            <button id="btn-vars-none" title="Deselect All">None</button>
            <button id="btn-vars-invert" title="Invert Selection">Invert</button>
            <button id="btn-vars-states" title="Filter State Variables">der(*)</button>
          </div>
        </div>
        <div class="sidebar-content">
          <ul id="tree-view" class="tree-node tree-root"></ul>
        </div>
      </div>

      <div class="sidebar-section" id="params-section" style="display: none;">
        <div class="sidebar-header">
          <span>Parameters</span>
          <div class="header-actions">
            <span id="param-modified-badge" class="section-badge" style="display: none;"></span>
            <button id="btn-reset-all-params" class="icon-btn" title="Reset all modified parameters to defaults">↺ Reset All</button>
          </div>
        </div>
        <div class="sidebar-controls">
          <div class="search-box">
            <input type="text" id="param-search" placeholder="Search parameters..." autocomplete="off">
            <button id="btn-clear-param-search" class="clear-btn" title="Clear filter">✕</button>
          </div>
        </div>
        <div class="sidebar-content" id="parameters-view"></div>
      </div>

      <div class="sidebar-section" id="settings-section" style="display: none;">
        <div class="sidebar-header"><span>Simulation Settings</span></div>
        <div class="sidebar-content" id="settings-view">
          <div class="settings-row">
            <label for="st-preset">Preset</label>
            <select id="st-preset" class="settings-select">
              <option value="standard">Standard (DOPRI5)</option>
              <option value="fast">Fast Preview (RK4)</option>
              <option value="high-accuracy">High Accuracy (1e-7)</option>
              <option value="stiff">Stiff DAE (CVODE/BDF)</option>
              <option value="emt">EMT (Dommel Companion)</option>
              <option value="steady-state">Steady-State Only</option>
              <option value="custom">Custom</option>
            </select>
          </div>
          <div class="settings-row">
            <label for="st-solver">Solver</label>
            <select id="st-solver" class="settings-select">
              <option value="dopri5" selected>DOPRI5 (Adaptive 5(4))</option>
              <option value="cvode">CVODE / BDF (Stiff DAE)</option>
              <option value="rodas4p">RODAS4P (SDIRK Stiff)</option>
              <option value="tsit5">Tsit5 (Fast Non-Stiff)</option>
              <option value="rk4">RK4 (Classic Fixed-Step)</option>
              <option value="euler">Euler (Explicit Real-Time)</option>
              <option value="dommel">Dommel (EMT Companion)</option>
              <option value="webgpu">WebGPU (Batched)</option>
            </select>
          </div>
          <div class="settings-row"><label for="st-start">Start Time</label><input type="number" id="st-start" step="any"></div>
          <div class="settings-row"><label for="st-stop">Stop Time</label><input type="number" id="st-stop" step="any"></div>
          <div class="settings-row"><label for="st-interval">Interval (dt)</label><input type="number" id="st-interval" step="any"></div>
          <div class="settings-row"><label for="st-tolerance">Tolerance</label><input type="number" id="st-tolerance" step="any"></div>
          
          <details class="advanced-settings-details" id="st-advanced-details">
            <summary class="advanced-summary">Advanced Settings</summary>
            <div class="advanced-content">
              <div class="settings-row"><label for="st-rtol">Rel. Tol (rtol)</label><input type="number" id="st-rtol" step="any" placeholder="1e-4"></div>
              <div class="settings-row"><label for="st-atol">Abs. Tol (atol)</label><input type="number" id="st-atol" step="any" placeholder="1e-6"></div>
              <div class="settings-row"><label for="st-max-step">Max Step Size</label><input type="number" id="st-max-step" step="any" placeholder="auto"></div>
              <div class="settings-row"><label for="st-intervals">Intervals (N)</label><input type="number" id="st-intervals" step="1" placeholder="500"></div>
              <div class="settings-row checkbox-row">
                <label for="st-steady-state" title="Solve initial steady-state equilibrium at t0 without transient integration">Steady-State Only</label>
                <input type="checkbox" id="st-steady-state">
              </div>
            </div>
          </details>
        </div>
      </div>

      <div class="sidebar-footer">
        <div id="sim-telemetry" class="sim-telemetry" style="display: none;"></div>
        <button id="btn-simulate" class="simulate-btn">
          <span>Simulate</span>
          <span class="btn-subtext">Ctrl+Enter</span>
        </button>
      </div>
    </div>
    <div id="chart-container">
      <div id="sim-view-tabs" role="tablist" aria-label="Simulation View Tabs">
        <button class="sim-view-tab active" data-sim-tab="waveforms" role="tab" aria-selected="true">Waveforms</button>
        <button class="sim-view-tab" data-sim-tab="studio" role="tab" aria-selected="false">Studio View</button>
        <button class="sim-view-tab" data-sim-tab="phasor-fft" role="tab" aria-selected="false">Phasor &amp; FFT</button>
        <button class="sim-view-tab" data-sim-tab="ieee2800" role="tab" aria-selected="false">Compliance</button>
      </div>
      <div id="sim-tab-waveforms" class="sim-tab-panel active" role="tabpanel">
      <div id="toolbar">
        <div class="status-indicator live-only" id="live-status"></div>
        <span class="status-text live-only" id="live-status-text">Disconnected</span>
        
        <div class="toolbar-group" id="view-mode-group" role="tablist" aria-label="Chart View Mode">
          <button class="mode-tab active" data-mode="overlay" role="tab" aria-selected="true" title="Time-series / index overlay chart">Overlay</button>
          <button class="mode-tab" data-mode="multitrack" role="tab" aria-selected="false" title="Multi-track parallel log / signal lanes">Tracks</button>
          <button class="mode-tab" data-mode="crossplot" role="tab" aria-selected="false" title="X-Y crossplot with optional color third-axis and OLS fit">Crossplot</button>
          <button class="mode-tab" data-mode="histogram" role="tab" aria-selected="false" title="Distribution histogram with P10/P50/P90 and mean markers">Histogram</button>
        </div>

        <div class="toolbar-divider"></div>

        <div class="toolbar-group overlay-only" id="overlay-controls">
          <label for="select-xaxis" class="toolbar-label">X</label>
          <select id="select-xaxis" title="Select X-Axis (Time or State Variable for Phase Portrait)">
            <option value="__time__">Time (s)</option>
          </select>

          <label class="toggle-pill" title="Normalize curves to 0-100% to compare different units and magnitudes">
            <input type="checkbox" id="checkbox-normalize"> Normalize
          </label>

          <label class="toggle-pill" title="Dual Y-Axis (Left and Right axes for primary vs secondary variables)">
            <input type="checkbox" id="checkbox-dual-y"> Dual Y
          </label>

          <label class="toggle-pill" title="Smooth curves">
            <input type="checkbox" id="checkbox-smooth" checked> Smooth
          </label>
        </div>

        <div class="toolbar-group" id="crossplot-controls" style="display: none;">
          <label for="select-cp-x" class="toolbar-label">X</label>
          <select id="select-cp-x" title="Crossplot X variable"></select>
          <label for="select-cp-y" class="toolbar-label">Y</label>
          <select id="select-cp-y" title="Crossplot Y variable"></select>
          <label for="select-cp-color" class="toolbar-label">Color</label>
          <select id="select-cp-color" title="Optional Z-axis color variable"></select>
          <label class="toggle-pill" title="Show Ordinary Least Squares linear regression line">
            <input type="checkbox" id="checkbox-cp-regression" checked> Fit
          </label>
        </div>

        <div class="toolbar-group" id="histogram-controls" style="display: none;">
          <label for="select-hist-var" class="toolbar-label">Var</label>
          <select id="select-hist-var" title="Histogram target variable"></select>
          <label for="select-hist-bins" class="toolbar-label">Bins</label>
          <select id="select-hist-bins" title="Histogram bin count">
            <option value="20">20</option>
            <option value="30" selected>30</option>
            <option value="50">50</option>
            <option value="80">80</option>
          </select>
        </div>

        <div class="toolbar-divider"></div>

        <button id="btn-toggle-cursors" title="Toggle measurement cursors A & B to inspect delta-time and delta-y">📐<span class="lbl"> Cursors</span></button>
        <button id="btn-pin-run" class="overlay-only" title="Pin current trajectory as ghost baseline for comparison">📌<span class="lbl"> Pin Run</span></button>
        <button id="btn-compare-baseline" class="overlay-only" title="Toggle baseline comparison overlay and delta metrics">⚖<span class="lbl"> Compare</span></button>
        <button id="btn-toggle-stats" title="Toggle signal statistics drawer (min, max, mean, RMS, settling time)">📊<span class="lbl"> Stats</span></button>

        <span class="spacer"></span>

        <div class="menu" id="export-menu-wrap">
          <button id="btn-export-menu" title="Export or copy results" aria-haspopup="true" aria-expanded="false">⬇<span class="lbl"> Export ▾</span></button>
          <div class="menu-panel" id="export-menu" role="menu">
            <button id="btn-export-csv" role="menuitem" title="Download trajectory as CSV">📥 CSV</button>
            <button id="btn-export-json" role="menuitem" title="Download trajectory as JSON">{} JSON</button>
            <button id="btn-export-parquet" role="menuitem" title="Download trajectory as Apache Parquet (.parquet)">📦 Parquet</button>
            <button id="btn-export-comtrade" role="menuitem" style="display: none;" title="Download IEEE C37.111 COMTRADE (.cfg + .dat)">⚡ COMTRADE</button>
            <button id="btn-export-out" role="menuitem" style="display: none;" title="Download PSCAD (.inf + .out)">📄 OUT</button>
            <button id="btn-export-psout" role="menuitem" style="display: none;" title="Download PSCAD V5 Binary Waveform (.psout)">💾 PSOUT</button>
            <button id="btn-export-png" role="menuitem" title="Download chart snapshot as PNG">📷 PNG</button>
            <button id="btn-copy-csv" role="menuitem" title="Copy trajectory data to clipboard">📋 Copy</button>
          </div>
        </div>

        <button id="btn-pause" class="live-only">⏸ Pause</button>
        <button id="btn-clear" class="live-only">Clear</button>
        <button id="btn-3d-animation" class="toolbar-primary" style="display: none;">🎬 3D Animation</button>
        <button id="btn-reset-view" title="Reset View Bounds">⌂<span class="lbl"> Reset</span></button>
      </div>
      <div id="runs-bar" aria-label="Pinned runs"></div>
      <!-- legend was removed -->
      <canvas id="canvas"></canvas>
      <div id="tooltip"></div>
      <div id="cursor-hud"></div>
      <div id="stats-drawer" aria-label="Signal statistics"></div>
      <div id="placeholder">
        <div class="empty-icon">📈</div>
        <div class="empty-title">No results yet</div>
        <div>Run a simulation to see results</div>
        <button id="btn-empty-simulate">Simulate <kbd>Ctrl+Enter</kbd></button>
      </div>
      </div>
      <div id="sim-tab-studio" class="sim-tab-panel" role="tabpanel">
        <div class="sim-tab-scroll" id="studio-results-container" style="padding: 0;">
          <div style="padding: 16px; color: var(--vscode-descriptionForeground, #888); font-size: 13px;">Run a simulation to open the shared ModelScript Studio results view.</div>
        </div>
      </div>
      <div id="sim-tab-phasor-fft" class="sim-tab-panel" role="tabpanel">
        <div class="sim-tab-scroll" id="phasor-fft-container">
          <div style="color: var(--vscode-descriptionForeground, #888); font-size: 13px;">Run a simulation to inspect Phasor &amp; FFT analysis.</div>
        </div>
      </div>
      <div id="sim-tab-ieee2800" class="sim-tab-panel" role="tabpanel">
        <div class="sim-tab-scroll" id="ieee2800-container">
          <div style="color: var(--vscode-descriptionForeground, #888); font-size: 13px;">Run IEEE 2800-2022 or water/hydraulics verification to view domain compliance cards.</div>
        </div>
      </div>
    </div>
  </div>
  <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  /**
   * Disposes the simulation webview panel and all registered event subscriptions.
   */
  dispose() {
    SimulationPanel.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const x = this.disposables.pop();
      if (x) x.dispose();
    }
  }
}
