// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { EngineeringDataGrid, type DataGridColumn } from "./shared/index.js";

const vscode = (
  window as unknown as {
    acquireVsCodeApi?: () => {
      postMessage(message: unknown): void;
      getState<T = unknown>(): T | undefined;
      setState<T = unknown>(state: T): T;
    };
  }
).acquireVsCodeApi?.();

export interface VerificationRequirement {
  id: string;
  name: string;
  uri?: string;
  startOffset?: number;
  endOffset?: number;
  lhsName?: string;
  constraintIds?: string[];
  peakValue?: number;
  limitValue?: number;
  status: "Passed" | "Failed" | "Pending";
  violationTime?: number;
}

export interface VerificationStage {
  name?: string;
  passed: boolean;
  summary?: string;
  durationMs?: number;
}

export interface PolyglotDigitalThreadReport {
  mode?: "generic" | "scenario";
  scenarioId: string;
  scenarioTitle: string;
  status: string;
  isSat: boolean;
  fileCount?: number;
  domains?: string[];
  summaryText: string;
  artifacts?: Array<{
    index: number;
    fileName: string;
    uri?: string;
    lang: string;
    domain: string;
    diagnostics?: Array<{
      startLine?: number;
      startCol?: number;
      severity?: string;
      code?: string;
      message: string;
    }>;
  }>;
  hypergraphNodes: Array<{
    fileName: string;
    uri?: string;
    formatLabel: string;
    domainName: string;
    oracleName: string;
    status: string;
  }>;
  variableLinks: Array<{
    canonicalFqn: string;
    bindingMechanism: string;
    valueFormatted: string;
    boundsFormatted: string;
    status: string;
    marginText: string;
  }>;
  portBindings: Array<{
    portName: string;
    cadFileName: string;
    caeFileName: string;
    caePatchSpec: string;
    isBound: boolean;
  }>;
  suggestedEdits?: Array<{
    fileIndex: number;
    uri?: string;
    fileName: string;
    line: number;
    startOffset?: number;
    endOffset?: number;
    newText: string;
    description: string;
  }>;
  conflicts: Array<{ explanation?: string; theoryName?: string }>;
}

export interface UnifiedVerificationReport {
  summary?: {
    totalStages?: number;
    passedStages?: number;
    failedStages?: number;
  };
  stages?: Record<string, VerificationStage>;
  polyglotDigitalThread?: PolyglotDigitalThreadReport;
}

export interface B2BResult {
  success?: boolean;
  stage?: { passed: boolean; summary?: string };
  complianceLevel?: string;
  maxDiscrepancy?: number;
  maxDifference?: number;
  tolerance?: number;
  worstVariable?: string;
  worstDivergingVariable?: string;
  c99SourceSha?: string;
  sha256CSource?: string;
}

export interface ProjectionParitySignalMetric {
  label: string;
  nativeSignal: string;
  modelicaSignal: string;
  unit?: string;
  traceKey?: string;
  rmse: number;
  nrmse: number;
  maxAbsError: number;
  passed: boolean;
}

export interface ProjectionParityOverlaySeries {
  label: string;
  nativeSignal: string;
  modelicaSignal: string;
  unit?: string;
  traceKey?: string;
  native: number[];
  projected: number[];
  residual: number[];
}

export interface ProjectionParityResult {
  passed: boolean;
  languageId: string;
  targetName: string;
  scope: "plant" | "full";
  summary: {
    overallRmse: number;
    maxAbsError: number;
    nativeMs: number;
    projectedMs: number;
    matchedSignals: number;
    tolerance: number;
  };
  perSignalMetrics: ProjectionParitySignalMetric[];
  overlay: {
    t: number[];
    series: ProjectionParityOverlaySeries[];
  };
  generatedModel: {
    filename: string;
    uri: string;
    modelName: string;
    source: string;
    targetName: string;
    traceMap?: Record<string, { startLine: number; endLine: number }>;
  };
  projectedError?: string;
  nativeError?: string;
}

export interface AnalysisEvalOutput {
  name: string;
  value: string;
  kind: string;
  reason?: string;
}

export interface AnalysisEvalResult {
  name: string;
  subjectName?: string;
  outputs: AnalysisEvalOutput[];
  constraints: Array<{ expression: string; verdict: "satisfied" | "violated" | "undecided"; reason?: string }>;
  diagnostics: string[];
  durationMs?: number;
}

function formatParityNum(val: number | undefined): string {
  if (val === undefined || !Number.isFinite(val)) return "—";
  return Math.abs(val) >= 1e-2 && Math.abs(val) < 1e3 ? val.toFixed(4) : val.toExponential(2);
}

export function VerificationApp() {
  const [requirements, setRequirements] = useState<VerificationRequirement[]>([]);
  const [unifiedReport, setUnifiedReport] = useState<UnifiedVerificationReport | null>(null);
  const [b2bResult, setB2bResult] = useState<B2BResult | null>(null);
  const [parityResult, setParityResult] = useState<ProjectionParityResult | null>(null);
  const [analysisResult, setAnalysisResult] = useState<AnalysisEvalResult | null>(null);
  const [parityScope, setParityScope] = useState<"plant" | "full">("plant");
  const [selectedParitySignal, setSelectedParitySignal] = useState<number>(0);
  const [showParityResidual, setShowParityResidual] = useState<boolean>(false);
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [activeLanguageId, setActiveLanguageId] = useState<string>("");

  const showOpenIpslParity =
    activeLanguageId !== "" &&
    ["psse", "cgmes", "powerfactory", "modelica", "modelscript"].includes(activeLanguageId.toLowerCase());

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg) return;

      switch (msg.type) {
        case "activeContext":
          if (typeof msg.languageId === "string") {
            setActiveLanguageId(msg.languageId);
          }
          break;

        case "verificationStarted":
          setIsRunning(true);
          setError(null);
          break;

        case "verificationComplete":
          setIsRunning(false);
          if (Array.isArray(msg.requirements)) {
            setRequirements(msg.requirements);
          }
          if (msg.unifiedReport) {
            setUnifiedReport(msg.unifiedReport);
          }
          break;

        case "b2bComplete":
          setIsRunning(false);
          if (msg.b2bResult) {
            setB2bResult(msg.b2bResult);
          }
          break;

        case "projectionParityComplete":
          setIsRunning(false);
          if (msg.parityResult) {
            setParityResult(msg.parityResult);
            setSelectedParitySignal(0);
          }
          break;

        case "analysisComplete":
          setIsRunning(false);
          if (msg.analysisResult) {
            setAnalysisResult(msg.analysisResult);
          }
          break;

        case "verificationError":
          setIsRunning(false);
          setError(msg.message || "Verification failed");
          break;
      }
    };

    window.addEventListener("message", handleMessage);
    vscode?.postMessage({ type: "ready" });

    return () => window.removeEventListener("message", handleMessage);
  }, []);

  const handleGoToSource = (req: VerificationRequirement) => {
    if (req.uri) {
      vscode?.postMessage({
        type: "goToSource",
        uri: req.uri,
        startOffset: req.startOffset ?? 0,
        endOffset: req.endOffset ?? req.startOffset ?? 0,
      });
    }
  };

  const { totalCount, passedCount, failedCount, pendingCount } = useMemo(() => {
    let passed = 0;
    let failed = 0;
    let pending = 0;

    for (const r of requirements) {
      if (r.status === "Passed") passed++;
      else if (r.status === "Failed") failed++;
      else pending++;
    }

    if (unifiedReport?.summary) {
      passed += unifiedReport.summary.passedStages || 0;
      failed += unifiedReport.summary.failedStages || 0;
    }

    if (b2bResult) {
      if (b2bResult.success || b2bResult.stage?.passed) passed++;
      else failed++;
    }

    if (parityResult) {
      if (parityResult.passed) passed++;
      else failed++;
    }

    const total =
      requirements.length + (unifiedReport?.summary?.totalStages || 0) + (b2bResult ? 1 : 0) + (parityResult ? 1 : 0);

    return { totalCount: total, passedCount: passed, failedCount: failed, pendingCount: pending };
  }, [requirements, unifiedReport, b2bResult, parityResult]);

  const activeParitySeries = useMemo(() => {
    const list = parityResult?.overlay?.series;
    if (!list || list.length === 0) return null;
    return list[selectedParitySignal] ?? list[0] ?? null;
  }, [parityResult, selectedParitySignal]);

  const paritySvgPlot = useMemo(() => {
    const t = parityResult?.overlay?.t ?? [];
    if (!activeParitySeries || t.length < 2) return null;
    const W = 540;
    const H = 156;
    const padL = 46;
    const padR = 14;
    const padT = 12;
    const padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const tMin = t[0]!;
    const tMax = t[t.length - 1]!;
    const tSpan = Math.max(1e-9, tMax - tMin);

    const vals: number[] = [];
    if (showParityResidual) {
      for (const v of activeParitySeries.residual) if (Number.isFinite(v)) vals.push(v);
    } else {
      for (const v of activeParitySeries.native) if (Number.isFinite(v)) vals.push(v);
      for (const v of activeParitySeries.projected) if (Number.isFinite(v)) vals.push(v);
    }
    if (vals.length === 0) return null;
    let yMin = Math.min(...vals);
    let yMax = Math.max(...vals);
    if (Math.abs(yMax - yMin) < 1e-6) {
      yMin -= 0.05;
      yMax += 0.05;
    } else {
      const pad = (yMax - yMin) * 0.1;
      yMin -= pad;
      yMax += pad;
    }
    const ySpan = Math.max(1e-9, yMax - yMin);
    const toX = (tv: number) => (padL + ((tv - tMin) / tSpan) * plotW).toFixed(1);
    const toY = (yv: number) => (padT + (1 - (yv - yMin) / ySpan) * plotH).toFixed(1);
    const toPts = (arr: number[]) =>
      arr
        .map((yv, idx) => (Number.isFinite(yv) ? `${toX(t[idx]!)},${toY(yv)}` : null))
        .filter((pt): pt is string => pt !== null)
        .join(" ");

    return {
      W,
      H,
      padL,
      padT,
      plotW,
      plotH,
      tMin: tMin.toFixed(2),
      tMax: tMax.toFixed(2),
      yMinLabel: Math.abs(yMin) >= 100 || Math.abs(yMin) < 0.01 ? yMin.toExponential(1) : yMin.toFixed(3),
      yMaxLabel: Math.abs(yMax) >= 100 || Math.abs(yMax) < 0.01 ? yMax.toExponential(1) : yMax.toFixed(3),
      nativePts: toPts(activeParitySeries.native),
      projectedPts: toPts(activeParitySeries.projected),
      residualPts: toPts(activeParitySeries.residual),
    };
  }, [activeParitySeries, parityResult?.overlay?.t, showParityResidual]);

  const columns = useMemo<DataGridColumn<VerificationRequirement>[]>(() => {
    return [
      {
        key: "name",
        header: "Requirement",
        sortable: true,
        render: (item) => (
          <span
            onClick={() => handleGoToSource(item)}
            style={{
              color: "var(--vscode-textLink-foreground, #3794ff)",
              cursor: "pointer",
              fontWeight: 600,
              textDecoration: "underline",
            }}
          >
            {item.name}
          </span>
        ),
      },
      {
        key: "variable",
        header: "Variable",
        sortable: true,
        render: (item) => {
          const variable =
            item.lhsName || (item.constraintIds?.length ? `${item.constraintIds.length} constraint(s)` : "—");
          return <span style={{ fontFamily: "monospace", fontSize: "12px" }}>{variable}</span>;
        },
      },
      {
        key: "peakValue",
        header: "Peak",
        sortable: true,
        render: (item) => (
          <span style={{ fontFamily: "monospace", textAlign: "right" }}>
            {item.peakValue !== undefined ? item.peakValue.toFixed(1) : "—"}
          </span>
        ),
      },
      {
        key: "limitValue",
        header: "Limit",
        sortable: true,
        render: (item) => (
          <span style={{ fontFamily: "monospace", textAlign: "right" }}>
            {item.limitValue !== undefined ? item.limitValue.toFixed(1) : "—"}
          </span>
        ),
      },
      {
        key: "status",
        header: "Status",
        sortable: true,
        render: (item) => {
          const color = item.status === "Passed" ? "#4ec9b0" : item.status === "Failed" ? "#f14c4c" : "#888";
          const icon = item.status === "Passed" ? "✓" : item.status === "Failed" ? "✗" : "◌";
          return (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "4px",
                padding: "2px 8px",
                borderRadius: "10px",
                fontWeight: 600,
                fontSize: "11px",
                color,
                background: `${color}22`,
                border: `1px solid ${color}`,
              }}
            >
              {icon} {item.status}
            </span>
          );
        },
      },
      {
        key: "violationTime",
        header: "Violation",
        sortable: true,
        render: (item) => (
          <span style={{ fontSize: "11px", opacity: 0.7 }}>
            {item.status === "Failed" && item.violationTime !== undefined ? `t=${item.violationTime.toFixed(2)}s` : "—"}
          </span>
        ),
      },
      {
        key: "actions",
        header: "3D Witness",
        render: (item) =>
          item.status === "Failed" && item.violationTime !== undefined ? (
            <button
              onClick={() =>
                vscode?.postMessage({
                  type: "focusViolationIn3D",
                  contractId: item.id,
                  time: item.violationTime,
                  lhsName: item.lhsName,
                })
              }
              style={{
                background: "rgba(239, 68, 68, 0.18)",
                color: "#f87171",
                border: "1px solid #ef4444",
                borderRadius: "3px",
                padding: "2px 6px",
                fontSize: "10px",
                cursor: "pointer",
                fontWeight: 600,
              }}
              title="Focus counterexample witness in 3D viewport"
            >
              🎯 Focus in 3D
            </button>
          ) : (
            <span style={{ opacity: 0.4 }}>—</span>
          ),
      },
    ];
  }, []);

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100vh",
        backgroundColor: "var(--vscode-editor-background, #1e1e1e)",
        color: "var(--vscode-editor-foreground, #cccccc)",
        fontFamily: "var(--vscode-font-family, sans-serif)",
        boxSizing: "border-box",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: "10px 16px",
          borderBottom: "1px solid var(--vscode-panel-border, #333)",
          backgroundColor: "var(--vscode-editorGroupHeader-tabsBackground, #252526)",
          flexWrap: "wrap",
          gap: "10px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
          <h2 style={{ fontSize: "15px", fontWeight: 600, margin: 0 }}>V&V Dashboard</h2>
          {isRunning && <span style={{ fontSize: "12px", color: "#3794ff" }}>⚙️ Verifying…</span>}
        </div>

        <div style={{ display: "flex", gap: "8px" }}>
          <button
            onClick={() => vscode?.postMessage({ type: "runVerification" })}
            disabled={isRunning}
            style={{
              padding: "6px 12px",
              background: "var(--vscode-button-background, #0e639c)",
              color: "#fff",
              border: "none",
              borderRadius: "4px",
              cursor: isRunning ? "not-allowed" : "pointer",
              fontSize: "12px",
              fontWeight: 600,
            }}
          >
            ▶ Run Verification
          </button>
          <button
            onClick={() => vscode?.postMessage({ type: "runB2B" })}
            disabled={isRunning}
            style={{
              padding: "6px 12px",
              background: "var(--vscode-button-secondaryBackground, #3a3d41)",
              color: "var(--vscode-button-secondaryForeground, #fff)",
              border: "1px solid var(--vscode-panel-border, #333)",
              borderRadius: "4px",
              cursor: isRunning ? "not-allowed" : "pointer",
              fontSize: "12px",
            }}
          >
            🛡️ B2B Equiv (ASIL D)
          </button>
          {showOpenIpslParity && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
              <select
                aria-label="Projection parity scope"
                value={parityScope}
                onChange={(e) => setParityScope(e.target.value === "full" ? "full" : "plant")}
                disabled={isRunning}
                style={{
                  padding: "5px 6px",
                  background: "var(--vscode-dropdown-background, #3c3c3c)",
                  color: "var(--vscode-dropdown-foreground, #cccccc)",
                  border: "1px solid var(--vscode-panel-border, #333)",
                  borderRadius: "4px",
                  fontSize: "12px",
                }}
              >
                <option value="plant">Plant SMIB</option>
                <option value="full">Full Grid</option>
              </select>
              <button
                onClick={() => vscode?.postMessage({ type: "runProjectionParity", scope: parityScope })}
                disabled={isRunning}
                style={{
                  padding: "6px 12px",
                  background: "var(--vscode-button-secondaryBackground, #3a3d41)",
                  color: "var(--vscode-button-secondaryForeground, #fff)",
                  border: "1px solid var(--vscode-panel-border, #333)",
                  borderRadius: "4px",
                  cursor: isRunning ? "not-allowed" : "pointer",
                  fontSize: "12px",
                }}
                title="Run dual-engine domain vs OpenIPSL 3.1.0 projection parity"
              >
                ⚡ Cross-Verify (OpenIPSL)
              </button>
            </div>
          )}
          <button
            onClick={() => vscode?.postMessage({ type: "exportDhf" })}
            style={{
              padding: "6px 12px",
              background: "var(--vscode-button-secondaryBackground, #3a3d41)",
              color: "var(--vscode-button-secondaryForeground, #fff)",
              border: "1px solid var(--vscode-panel-border, #333)",
              borderRadius: "4px",
              cursor: "pointer",
              fontSize: "12px",
            }}
          >
            📄 Export DHF
          </button>
          <button
            onClick={() => vscode?.postMessage({ type: "openSimulation" })}
            style={{
              padding: "6px 12px",
              background: "transparent",
              color: "var(--vscode-editor-foreground, #ccc)",
              border: "1px solid var(--vscode-panel-border, #333)",
              borderRadius: "4px",
              cursor: "pointer",
              fontSize: "12px",
            }}
          >
            📈 Open Sim
          </button>
        </div>
      </div>

      {/* Summary Strip */}
      <div
        style={{
          display: "flex",
          borderBottom: "1px solid var(--vscode-panel-border, #333)",
        }}
      >
        <div
          style={{
            flex: 1,
            padding: "10px 16px",
            textAlign: "center",
            borderRight: "1px solid var(--vscode-panel-border, #333)",
          }}
        >
          <div style={{ fontSize: "22px", fontWeight: 700 }}>{totalCount}</div>
          <div style={{ fontSize: "10px", textTransform: "uppercase", opacity: 0.6 }}>Total Checks</div>
        </div>
        <div
          style={{
            flex: 1,
            padding: "10px 16px",
            textAlign: "center",
            borderRight: "1px solid var(--vscode-panel-border, #333)",
          }}
        >
          <div style={{ fontSize: "22px", fontWeight: 700, color: "#4ec9b0" }}>{passedCount}</div>
          <div style={{ fontSize: "10px", textTransform: "uppercase", opacity: 0.6 }}>Passed</div>
        </div>
        <div
          style={{
            flex: 1,
            padding: "10px 16px",
            textAlign: "center",
            borderRight: "1px solid var(--vscode-panel-border, #333)",
          }}
        >
          <div style={{ fontSize: "22px", fontWeight: 700, color: "#f14c4c" }}>{failedCount}</div>
          <div style={{ fontSize: "10px", textTransform: "uppercase", opacity: 0.6 }}>Failed</div>
        </div>
        <div style={{ flex: 1, padding: "10px 16px", textAlign: "center" }}>
          <div style={{ fontSize: "22px", fontWeight: 700, color: "#888" }}>{pendingCount}</div>
          <div style={{ fontSize: "10px", textTransform: "uppercase", opacity: 0.6 }}>Pending</div>
        </div>
      </div>

      {/* Error banner */}
      {error && (
        <div
          style={{
            padding: "8px 16px",
            background: "rgba(241,76,76,0.15)",
            color: "#f14c4c",
            borderBottom: "1px solid #f14c4c",
          }}
        >
          ⚠️ {error}
        </div>
      )}

      {/* B2B Equivalence Banner */}
      {b2bResult && (
        <div
          style={{
            margin: "12px 16px",
            padding: "12px 16px",
            borderRadius: "6px",
            border: "1px solid var(--vscode-panel-border, #333)",
            background: "var(--vscode-editorWidget-background, #202020)",
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ fontWeight: 600, fontSize: "13px" }}>Back-to-Back Equivalence (Model vs C99 Target)</span>
            <span
              style={{
                fontSize: "11px",
                fontWeight: 600,
                padding: "2px 8px",
                borderRadius: "10px",
                color: b2bResult.success || b2bResult.stage?.passed ? "#4ec9b0" : "#f14c4c",
                background:
                  b2bResult.success || b2bResult.stage?.passed ? "rgba(78,201,176,0.15)" : "rgba(241,76,76,0.15)",
                border: `1px solid ${b2bResult.success || b2bResult.stage?.passed ? "#4ec9b0" : "#f14c4c"}`,
              }}
            >
              {b2bResult.success || b2bResult.stage?.passed ? "✓ EQUIVALENT" : "✗ DIVERGENT"}
            </span>
          </div>
          <div style={{ display: "flex", gap: "16px", fontSize: "12px", opacity: 0.8 }}>
            <span>Target: {b2bResult.complianceLevel || "ASIL D"}</span>
            <span>
              Max Diff:{" "}
              {(b2bResult.maxDiscrepancy ?? b2bResult.maxDifference) !== undefined
                ? (b2bResult.maxDiscrepancy ?? b2bResult.maxDifference)!.toExponential(2)
                : "0.00e+0"}
            </span>
            <span>
              Tolerance: {b2bResult.tolerance !== undefined ? b2bResult.tolerance.toExponential(2) : "1.00e-4"}
            </span>
            <span>Worst Var: {b2bResult.worstVariable ?? b2bResult.worstDivergingVariable ?? "none"}</span>
          </div>
        </div>
      )}

      {/* Dual-Engine Projection Parity Panel */}
      {parityResult && (
        <div
          style={{
            margin: "12px 16px",
            padding: "12px 16px",
            borderRadius: "6px",
            border: "1px solid var(--vscode-panel-border, #333)",
            background: "var(--vscode-editorWidget-background, #202020)",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "8px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <span style={{ fontWeight: 600, fontSize: "13px" }}>
                Dual-Engine Projection Parity ({parityResult.languageId.toUpperCase()} ↔ {parityResult.targetName})
              </span>
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: 600,
                  padding: "2px 8px",
                  borderRadius: "10px",
                  color: parityResult.passed ? "#4ec9b0" : "#f14c4c",
                  background: parityResult.passed ? "rgba(78,201,176,0.15)" : "rgba(241,76,76,0.15)",
                  border: `1px solid ${parityResult.passed ? "#4ec9b0" : "#f14c4c"}`,
                }}
              >
                {parityResult.passed ? "✓ PASS" : "✗ DIVERGENT"} · RMSE{" "}
                {formatParityNum(parityResult.summary?.overallRmse)}
              </span>
            </div>

            {parityResult.generatedModel?.source && (
              <button
                type="button"
                onClick={() => vscode?.postMessage({ type: "openGeneratedModel" })}
                style={{
                  padding: "4px 10px",
                  background: "var(--vscode-button-secondaryBackground, #3a3d41)",
                  color: "var(--vscode-button-secondaryForeground, #fff)",
                  border: "1px solid var(--vscode-panel-border, #333)",
                  borderRadius: "4px",
                  cursor: "pointer",
                  fontSize: "11px",
                  fontWeight: 600,
                }}
              >
                Inspect Generated .mo ({parityResult.generatedModel.filename})
              </button>
            )}
          </div>

          <div style={{ display: "flex", gap: "16px", fontSize: "12px", opacity: 0.85, flexWrap: "wrap" }}>
            <span>Scope: {parityResult.scope === "plant" ? "Plant SMIB" : "Full Grid"}</span>
            <span>Max Abs Error: {formatParityNum(parityResult.summary?.maxAbsError)}</span>
            <span>
              Matched: {parityResult.summary?.matchedSignals ?? 0} / {parityResult.perSignalMetrics?.length ?? 0}
            </span>
            <span>
              Native {parityResult.summary?.nativeMs?.toFixed(0) ?? 0}ms · OpenIPSL{" "}
              {parityResult.summary?.projectedMs?.toFixed(0) ?? 0}ms
            </span>
          </div>

          {(parityResult.nativeError || parityResult.projectedError) && (
            <div
              style={{
                padding: "6px 10px",
                borderRadius: "4px",
                background: "rgba(245, 158, 11, 0.14)",
                border: "1px solid rgba(245, 158, 11, 0.4)",
                color: "#fcd34d",
                fontSize: "11px",
              }}
            >
              {parityResult.nativeError && <div>Native solver note: {parityResult.nativeError}</div>}
              {parityResult.projectedError && <div>OpenIPSL simulation note: {parityResult.projectedError}</div>}
            </div>
          )}

          {paritySvgPlot && activeParitySeries && (
            <div style={{ border: "1px solid var(--vscode-panel-border, #333)", borderRadius: "4px", padding: "8px" }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  marginBottom: "6px",
                  gap: "8px",
                  flexWrap: "wrap",
                }}
              >
                <select
                  aria-label="Select parity signal"
                  value={selectedParitySignal}
                  onChange={(e) => setSelectedParitySignal(Number(e.target.value))}
                  style={{
                    padding: "3px 6px",
                    background: "var(--vscode-dropdown-background, #3c3c3c)",
                    color: "var(--vscode-dropdown-foreground, #cccccc)",
                    border: "1px solid var(--vscode-panel-border, #333)",
                    borderRadius: "4px",
                    fontSize: "11px",
                  }}
                >
                  {parityResult.overlay.series.map((s, idx) => (
                    <option key={`${s.nativeSignal}-${idx}`} value={idx}>
                      {s.label} ({s.nativeSignal} vs {s.modelicaSignal})
                    </option>
                  ))}
                </select>
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    fontSize: "11px",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={showParityResidual}
                    onChange={(e) => setShowParityResidual(e.target.checked)}
                  />
                  Residual (Δ)
                </label>
              </div>
              <svg
                viewBox={`0 0 ${paritySvgPlot.W} ${paritySvgPlot.H}`}
                style={{ width: "100%", height: "156px", display: "block" }}
              >
                <rect
                  x={paritySvgPlot.padL}
                  y={paritySvgPlot.padT}
                  width={paritySvgPlot.plotW}
                  height={paritySvgPlot.plotH}
                  fill="rgba(0,0,0,0.22)"
                  stroke="var(--vscode-panel-border, #333)"
                />
                {showParityResidual ? (
                  <polyline fill="none" stroke="#f59e0b" strokeWidth="1.8" points={paritySvgPlot.residualPts} />
                ) : (
                  <>
                    <polyline fill="none" stroke="#3794ff" strokeWidth="1.8" points={paritySvgPlot.nativePts} />
                    <polyline
                      fill="none"
                      stroke="#4ec9b0"
                      strokeWidth="1.8"
                      strokeDasharray="4 3"
                      points={paritySvgPlot.projectedPts}
                    />
                  </>
                )}
                <text x="4" y={paritySvgPlot.padT + 9} fontSize="9" fill="#999" fontFamily="monospace">
                  {paritySvgPlot.yMaxLabel}
                </text>
                <text
                  x="4"
                  y={paritySvgPlot.padT + paritySvgPlot.plotH}
                  fontSize="9"
                  fill="#999"
                  fontFamily="monospace"
                >
                  {paritySvgPlot.yMinLabel}
                </text>
                <text x={paritySvgPlot.padL} y={paritySvgPlot.H - 4} fontSize="9" fill="#999" fontFamily="monospace">
                  {paritySvgPlot.tMin}s
                </text>
                <text
                  x={paritySvgPlot.padL + paritySvgPlot.plotW - 28}
                  y={paritySvgPlot.H - 4}
                  fontSize="9"
                  fill="#999"
                  fontFamily="monospace"
                >
                  {paritySvgPlot.tMax}s
                </text>
              </svg>
            </div>
          )}

          {parityResult.perSignalMetrics?.length > 0 && (
            <div
              style={{ overflowX: "auto", border: "1px solid var(--vscode-panel-border, #333)", borderRadius: "4px" }}
            >
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
                <thead>
                  <tr
                    style={{
                      borderBottom: "1px solid var(--vscode-panel-border, #333)",
                      textAlign: "left",
                      opacity: 0.75,
                    }}
                  >
                    <th style={{ padding: "5px 8px" }}>Signal</th>
                    <th style={{ padding: "5px 8px" }}>Mapping</th>
                    <th style={{ padding: "5px 8px", textAlign: "right" }}>RMSE</th>
                    <th style={{ padding: "5px 8px", textAlign: "right" }}>Max Error</th>
                    <th style={{ padding: "5px 8px", textAlign: "center" }}>Pass</th>
                  </tr>
                </thead>
                <tbody>
                  {parityResult.perSignalMetrics.map((m, idx) => {
                    const span = m.traceKey ? parityResult.generatedModel?.traceMap?.[m.traceKey] : undefined;
                    return (
                      <tr
                        key={`${m.nativeSignal}-${idx}`}
                        onClick={() => {
                          setSelectedParitySignal(idx);
                          vscode?.postMessage({
                            type: "traceProjectionSignal",
                            signal: m.nativeSignal,
                            startLine: span?.startLine ?? 1,
                            endLine: span?.endLine ?? span?.startLine ?? 1,
                          });
                        }}
                        style={{
                          cursor: "pointer",
                          borderBottom: "1px solid var(--vscode-panel-border, #333)",
                          background: idx === selectedParitySignal ? "rgba(55, 148, 255, 0.12)" : "transparent",
                        }}
                        title={span ? `Jump to line ${span.startLine} in generated .mo` : "Click to plot signal"}
                      >
                        <td style={{ padding: "4px 8px", fontWeight: 600 }}>
                          {m.label}
                          {span && (
                            <span style={{ marginLeft: "6px", color: "#3794ff", fontSize: "10px" }}>
                              L{span.startLine}
                            </span>
                          )}
                        </td>
                        <td style={{ padding: "4px 8px", fontFamily: "monospace", opacity: 0.8 }}>
                          {m.nativeSignal} → {m.modelicaSignal}
                        </td>
                        <td style={{ padding: "4px 8px", textAlign: "right", fontFamily: "monospace" }}>
                          {formatParityNum(m.rmse)}
                        </td>
                        <td style={{ padding: "4px 8px", textAlign: "right", fontFamily: "monospace" }}>
                          {formatParityNum(m.maxAbsError)}
                        </td>
                        <td
                          style={{ padding: "4px 8px", textAlign: "center", color: m.passed ? "#4ec9b0" : "#f14c4c" }}
                        >
                          {m.passed ? "✓" : "✗"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Unified Formal Verification Stages */}
      {unifiedReport?.stages && Object.keys(unifiedReport.stages).length > 0 && (
        <div style={{ padding: "0 16px 12px 16px" }}>
          <div style={{ fontSize: "12px", fontWeight: 600, opacity: 0.8, marginBottom: "8px" }}>
            Unified Formal Verification Stages
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "8px" }}>
            {Object.entries(unifiedReport.stages).map(([k, s]) => (
              <div
                key={k}
                style={{
                  background: "rgba(255, 255, 255, 0.03)",
                  border: "1px solid var(--vscode-panel-border, #333)",
                  borderRadius: "6px",
                  padding: "8px 12px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <span style={{ fontWeight: 600, fontSize: "12px" }}>{s.name || k}</span>
                  <span style={{ fontSize: "11px", color: s.passed ? "#4ec9b0" : "#f14c4c", fontWeight: 600 }}>
                    {s.passed ? "✓ Pass" : "✗ Fail"}
                  </span>
                </div>
                <div style={{ fontSize: "11px", opacity: 0.7, marginTop: "4px" }}>
                  {s.summary} {s.durationMs !== undefined ? `(${s.durationMs}ms)` : ""}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Polyglot Digital Thread Coordinator */}
      {unifiedReport?.polyglotDigitalThread && (
        <div style={{ padding: "0 16px 12px 16px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px" }}>
            <div style={{ fontSize: "12px", fontWeight: 600, opacity: 0.9 }}>
              Polyglot Digital Thread — {unifiedReport.polyglotDigitalThread.scenarioTitle}
            </div>
            <span
              style={{
                fontSize: "11px",
                fontWeight: 700,
                padding: "2px 8px",
                borderRadius: "999px",
                background: unifiedReport.polyglotDigitalThread.isSat
                  ? "rgba(78, 201, 176, 0.16)"
                  : "rgba(241, 76, 76, 0.16)",
                color: unifiedReport.polyglotDigitalThread.isSat ? "#4ec9b0" : "#f14c4c",
              }}
            >
              {unifiedReport.polyglotDigitalThread.status}
            </span>
          </div>
          <div style={{ fontSize: "11px", opacity: 0.78, marginBottom: "8px" }}>
            {unifiedReport.polyglotDigitalThread.summaryText}
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
              gap: "6px",
              marginBottom: "8px",
            }}
          >
            {unifiedReport.polyglotDigitalThread.hypergraphNodes.map((node, i) => (
              <div
                key={`${node.fileName}-${i}`}
                onClick={() => node.uri && vscode?.postMessage({ type: "openLocation", uri: node.uri, line: 1 })}
                style={{
                  cursor: node.uri ? "pointer" : "default",
                  background: "rgba(255, 255, 255, 0.03)",
                  border: "1px solid var(--vscode-panel-border, #333)",
                  borderRadius: "6px",
                  padding: "6px 10px",
                  fontSize: "11px",
                }}
              >
                <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 600 }}>
                  <span>{node.fileName}</span>
                  <span style={{ color: node.status === "SYNCED" ? "#4ec9b0" : "#f14c4c" }}>{node.status}</span>
                </div>
                <div style={{ opacity: 0.7, marginTop: "2px" }}>
                  {node.formatLabel} · {node.oracleName}
                </div>
              </div>
            ))}
          </div>
          {unifiedReport.polyglotDigitalThread.variableLinks.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", marginBottom: "8px" }}>
              {unifiedReport.polyglotDigitalThread.variableLinks.map((vl, idx) => (
                <div
                  key={`${vl.canonicalFqn}-${idx}`}
                  style={{
                    fontSize: "11px",
                    padding: "4px 8px",
                    borderRadius: "4px",
                    border: "1px solid var(--vscode-panel-border, #333)",
                    background: "rgba(255,255,255,0.02)",
                  }}
                >
                  <strong style={{ color: vl.status === "SAT" ? "#4ec9b0" : "#f14c4c" }}>[{vl.status}]</strong>{" "}
                  <code>{vl.canonicalFqn}</code> = {vl.valueFormatted} ({vl.boundsFormatted}) · {vl.marginText}
                </div>
              ))}
            </div>
          )}
          {unifiedReport.polyglotDigitalThread.artifacts?.some((a) => (a.diagnostics?.length ?? 0) > 0) && (
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              {unifiedReport.polyglotDigitalThread.artifacts.flatMap((art) =>
                (art.diagnostics ?? []).map((diag, dIdx) => (
                  <button
                    key={`${art.fileName}-${dIdx}`}
                    type="button"
                    onClick={() =>
                      art.uri &&
                      vscode?.postMessage({
                        type: "openLocation",
                        uri: art.uri,
                        line: diag.startLine ?? 1,
                        column: diag.startCol ?? 1,
                      })
                    }
                    style={{
                      textAlign: "left",
                      cursor: art.uri ? "pointer" : "default",
                      background: "rgba(241, 76, 76, 0.08)",
                      border: "1px solid rgba(241, 76, 76, 0.35)",
                      borderRadius: "4px",
                      padding: "5px 8px",
                      color: "inherit",
                      fontSize: "11px",
                    }}
                  >
                    <strong>
                      {art.fileName}:{diag.startLine ?? 1}
                    </strong>{" "}
                    [{diag.code ?? "THREAD"}] {diag.message}
                  </button>
                )),
              )}
            </div>
          )}
          {(unifiedReport.polyglotDigitalThread.suggestedEdits?.length ?? 0) > 0 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                marginTop: "6px",
              }}
            >
              <span style={{ fontSize: "11px", opacity: 0.85 }}>
                {unifiedReport.polyglotDigitalThread.suggestedEdits!.length} surgical sync edit
                {unifiedReport.polyglotDigitalThread.suggestedEdits!.length === 1 ? "" : "s"} available across linked
                files
              </span>
              <button
                type="button"
                onClick={() =>
                  vscode?.postMessage({
                    type: "applyDigitalThreadSync",
                    suggestedEdits: unifiedReport.polyglotDigitalThread!.suggestedEdits,
                  })
                }
                style={{
                  cursor: "pointer",
                  background: "var(--vscode-button-background, #0e639c)",
                  color: "var(--vscode-button-foreground, #ffffff)",
                  border: "none",
                  borderRadius: "4px",
                  padding: "4px 10px",
                  fontSize: "11px",
                  fontWeight: 600,
                }}
              >
                Sync Digital Thread ({unifiedReport.polyglotDigitalThread.suggestedEdits!.length})
              </button>
            </div>
          )}
        </div>
      )}

      {/* SysML v2 Analysis Case Evaluation Card */}
      {analysisResult && (
        <div
          style={{
            margin: "12px 16px",
            padding: "12px 16px",
            borderRadius: "6px",
            border: "1px solid var(--vscode-panel-border, #333)",
            background: "var(--vscode-editorWidget-background, #202020)",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
            <div>
              <span style={{ fontWeight: 600, fontSize: "13px" }}>SysML v2 Analysis: {analysisResult.name}</span>
              {analysisResult.subjectName && (
                <span style={{ marginLeft: "10px", fontSize: "11px", opacity: 0.75 }}>
                  subject: <code>{analysisResult.subjectName}</code>
                </span>
              )}
            </div>
            {analysisResult.durationMs !== undefined && (
              <span style={{ fontSize: "11px", opacity: 0.7 }}>{analysisResult.durationMs.toFixed(1)} ms</span>
            )}
          </div>

          {analysisResult.outputs.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" }}>
              {analysisResult.outputs.map((out) => (
                <div
                  key={out.name}
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    gap: "12px",
                    padding: "4px 8px",
                    borderRadius: "4px",
                    background: "rgba(255,255,255,0.03)",
                  }}
                >
                  <code>{out.name}</code>
                  <span style={{ fontWeight: 600, color: out.kind === "undecided" ? "#cca700" : "#4ec9b0" }}>
                    {out.value}
                  </span>
                </div>
              ))}
            </div>
          )}

          {analysisResult.constraints.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: "4px", fontSize: "12px" }}>
              {analysisResult.constraints.map((c, idx) => {
                const color = c.verdict === "satisfied" ? "#4ec9b0" : c.verdict === "violated" ? "#f14c4c" : "#cca700";
                return (
                  <div
                    key={idx}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "10px",
                      padding: "4px 8px",
                      borderRadius: "4px",
                      border: `1px solid ${color}44`,
                    }}
                  >
                    <code style={{ opacity: 0.9 }}>{c.expression}</code>
                    <span style={{ fontWeight: 600, fontSize: "11px", color }}>{c.verdict.toUpperCase()}</span>
                  </div>
                );
              })}
            </div>
          )}

          {analysisResult.diagnostics.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "11px", opacity: 0.85 }}>
              {analysisResult.diagnostics.map((d, idx) => (
                <div key={idx}>• {d}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main Requirements Table Dogfooding EngineeringDataGrid */}
      <div style={{ flex: 1, padding: "0 16px 16px 16px", overflow: "hidden" }}>
        {requirements.length === 0 && !unifiedReport && !b2bResult && !parityResult && !analysisResult ? (
          <div style={{ padding: "48px 16px", textAlign: "center", opacity: 0.7 }}>
            <h3>No verification results loaded</h3>
            <p style={{ marginTop: "8px", fontSize: "12px" }}>
              Open a model file and click &quot;Run Verification&quot; or &quot;B2B Equiv (ASIL D)&quot;.
            </p>
          </div>
        ) : (
          <EngineeringDataGrid
            columns={columns}
            data={requirements}
            keyExtractor={(item, idx) => item.id || item.name || idx}
            searchPlaceholder="Filter requirements…"
            emptyMessage="No matching requirements found."
            pageSize={50}
          />
        )}
      </div>
    </div>
  );
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(<VerificationApp />);
}
