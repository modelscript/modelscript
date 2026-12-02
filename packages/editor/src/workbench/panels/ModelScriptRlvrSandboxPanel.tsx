// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript RLVR Verifier Panel for `@modelscript/editor`.
 *
 * Evaluates the active editor model against a real 4-gate pipeline:
 *   Gate 0: Live parser & compiler diagnostics
 *   Gate 1: BLT causality & algebraic loop analysis
 *   Gate 2: Real numerical simulation trajectory & finiteness
 *   Gate 3: User-defined variable pass/fail spec checks & composite reward
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { analyzeBltInEditor, runFormalLints, simulate } from "../util/lsp-bridge";
import { hasActiveLspTransport } from "../util/lsp-transport";
import { SignalPreview } from "./rlvr-sandbox/SignalPreview";
import type {
  ModelScriptRlvrSandboxPanelProps,
  RlvrBltSummary,
  RlvrCheckOperator,
  RlvrDiagnosticItem,
  RlvrGateStatus,
  RlvrMetricCheck,
  RlvrRunHistoryEntry,
} from "./rlvr-sandbox/types";
import {
  buildVerdictPayload,
  evaluateActiveModelVerification,
  extractSimulationSeries,
  parseChecksJson,
  serializeChecksJson,
  type SimulateArrayResult,
} from "./rlvr-sandbox/verifier";

export * from "./rlvr-sandbox/types";
export {
  buildVerdictPayload,
  computeVariableStats,
  evaluateActiveModelVerification,
  evaluateMetricCheck,
  extractSimulationSeries,
  parseChecksJson,
  serializeChecksJson,
} from "./rlvr-sandbox/verifier";

const OPERATOR_LABELS: Record<RlvrCheckOperator, string> = {
  max_le: "max ≤",
  min_ge: "min ≥",
  always_in: "always in",
  final_in: "final in",
  abs_err_le: "|final − target| ≤",
};

function needsSecondValue(op: RlvrCheckOperator): boolean {
  return op === "always_in" || op === "final_in" || op === "abs_err_le";
}

function mapNumericSeverity(sev: number | undefined): "error" | "warning" | "info" {
  if (sev === 1) return "error";
  if (sev === 2) return "warning";
  return "info";
}

function formatCompact(val: number): string {
  if (!Number.isFinite(val)) return String(val);
  const abs = Math.abs(val);
  if (abs === 0) return "0";
  if (abs >= 1e4 || abs < 1e-3) return val.toExponential(2);
  return Number(val.toPrecision(4)).toString();
}

export const ModelScriptRlvrSandboxPanel: React.FC<ModelScriptRlvrSandboxPanelProps> = ({
  documentUri,
  dialect = "modelica",
  sourceCode,
  manifestYaml,
  colorMode = "dark",
  activeFileName,
  diagnostics: propDiagnostics,
  localSimulationData,
  simulationVariables,
  simulationStatus,
  onSimulate,
  onRevealLine,
}) => {
  const isDark = colorMode === "dark";
  const bg = isDark ? "var(--ms-bg, #0d1117)" : "var(--ms-bg, #ffffff)";
  const bgSubtle = isDark ? "var(--ms-bg-alt, #161b22)" : "var(--ms-bg-alt, #f6f8fa)";
  const bgInset = isDark ? "var(--ms-bg-soft, #0b0f14)" : "var(--ms-bg-soft, #f0f3f6)";
  const border = isDark ? "var(--ms-border, #30363d)" : "var(--ms-border, #d0d7de)";
  const fg = isDark ? "var(--ms-text-1, #e6edf3)" : "var(--ms-text-1, #1f2328)";
  const fgMuted = isDark ? "var(--ms-text-2, #8b949e)" : "var(--ms-text-2, #656d76)";
  const accent = isDark ? "var(--ms-brand, #58a6ff)" : "var(--ms-brand, #0969da)";
  const green = isDark ? "var(--ms-status-pass-fg, #34d399)" : "var(--ms-status-pass-fg, #047857)";
  const red = isDark ? "var(--ms-status-fail-fg, #fb7185)" : "var(--ms-status-fail-fg, #be123c)";
  const amber = isDark ? "var(--ms-status-warn-fg, #fbbf24)" : "var(--ms-status-warn-fg, #92400e)";

  const [isRunning, setIsRunning] = useState(false);
  const [lspDiagnostics, setLspDiagnostics] = useState<RlvrDiagnosticItem[]>([]);
  const [bltSummary, setBltSummary] = useState<RlvrBltSummary | null>(null);
  const [directSimResult, setDirectSimResult] = useState<SimulateArrayResult | null>(null);
  const [directSimError, setDirectSimError] = useState<string | null>(null);
  const [lastElapsedMs, setLastElapsedMs] = useState<number>(0);

  const [checks, setChecks] = useState<RlvrMetricCheck[]>([]);
  const [selectedCheckId, setSelectedCheckId] = useState<string | null>(null);
  const [selectedSignalVar, setSelectedSignalVar] = useState<string>("");
  const [runs, setRuns] = useState<RlvrRunHistoryEntry[]>([]);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [draftSource, setDraftSource] = useState<string>("");

  const checkCounterRef = useRef(1);
  const runCounterRef = useRef(1);
  const loadedStorageKeyRef = useRef<string | null>(null);

  const storageKey = useMemo(
    () => `modelscript.rlvr.checks:${documentUri ?? activeFileName ?? dialect}`,
    [documentUri, activeFileName, dialect],
  );

  // Load persisted spec checks per document
  useEffect(() => {
    loadedStorageKeyRef.current = storageKey;
    setSelectedCheckId(null);
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        const raw = window.localStorage.getItem(storageKey);
        const restored = raw ? parseChecksJson(raw) : [];
        setChecks(restored);
        const maxNum = restored.reduce((acc, c) => {
          const m = /^chk-(\d+)$/.exec(c.id);
          return m ? Math.max(acc, Number(m[1])) : acc;
        }, 0);
        checkCounterRef.current = Math.max(checkCounterRef.current, maxNum + 1);
        return;
      }
    } catch {
      // Ignore storage failures in sandboxed/headless environments
    }
    setChecks([]);
  }, [storageKey]);

  // Persist spec checks when edited
  useEffect(() => {
    if (loadedStorageKeyRef.current !== storageKey) return;
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        if (checks.length === 0) {
          window.localStorage.removeItem(storageKey);
        } else {
          window.localStorage.setItem(storageKey, serializeChecksJson(checks));
        }
      }
    } catch {
      // Ignore storage failures
    }
  }, [checks, storageKey]);

  const effectiveSource = sourceCode?.trim() ? sourceCode : draftSource;
  const hasEffectiveSource = effectiveSource.trim().length > 0;

  // Reset LSP-fetched state & standalone draft when switching documents
  useEffect(() => {
    setLspDiagnostics([]);
    setBltSummary(null);
    setDirectSimResult(null);
    setDirectSimError(null);
    setDraftSource("");
  }, [documentUri, dialect]);

  // Auto-populate lightweight diagnostics + BLT when opening an active LSP document
  useEffect(() => {
    if (!documentUri || !hasEffectiveSource || !hasActiveLspTransport()) return;
    let cancelled = false;

    void (async () => {
      try {
        const lintRes = await runFormalLints(documentUri);
        if (!cancelled && lintRes && Array.isArray(lintRes.diagnostics)) {
          setLspDiagnostics(
            lintRes.diagnostics.map((d) => ({
              severity: mapNumericSeverity(d.severity),
              line: d.range?.start?.line !== undefined ? d.range.start.line + 1 : undefined,
              message: d.message,
              code: d.code,
            })),
          );
        }
      } catch {
        // Formal lints unsupported for this dialect
      }

      if (dialect === "modelica") {
        try {
          const bltRes = await analyzeBltInEditor(documentUri);
          if (!cancelled && bltRes) {
            const blocks = Array.isArray(bltRes.blocks) ? bltRes.blocks : [];
            setBltSummary({
              blocksCount: blocks.length,
              algebraicLoops: blocks.filter((b) => b.isLoop).length,
              statesCount: Array.isArray(bltRes.states) ? bltRes.states.length : 0,
              equationsCount: Array.isArray(bltRes.equations) ? bltRes.equations.length : 0,
              error: typeof bltRes.error === "string" ? bltRes.error : undefined,
            });
          }
        } catch {
          // BLT unavailable for current buffer
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [documentUri, dialect, hasEffectiveSource]);

  const mergedDiagnostics = useMemo(() => {
    const combined: RlvrDiagnosticItem[] = [...(propDiagnostics ?? [])];
    const seen = new Set(combined.map((d) => `${d.severity}:${d.line ?? ""}:${d.message}`));
    for (const d of lspDiagnostics) {
      const key = `${d.severity}:${d.line ?? ""}:${d.message}`;
      if (!seen.has(key)) {
        seen.add(key);
        combined.push(d);
      }
    }
    return combined;
  }, [propDiagnostics, lspDiagnostics]);

  const simSeries = useMemo(
    () => extractSimulationSeries(localSimulationData, directSimResult),
    [localSimulationData, directSimResult],
  );

  const availableVariables = useMemo(() => {
    if (simSeries && simSeries.variables.length > 0) return simSeries.variables;
    return (simulationVariables ?? []).filter((v) => v !== "time" && v !== "t");
  }, [simSeries, simulationVariables]);

  const effectiveSimError =
    directSimError ??
    (simulationStatus?.status === "failed" || simulationStatus?.status === "error"
      ? (simulationStatus.error ?? "Simulation failed.")
      : null);

  const report = useMemo(
    () =>
      evaluateActiveModelVerification({
        sourceCode: effectiveSource,
        dialect,
        diagnostics: mergedDiagnostics,
        blt: bltSummary,
        simSeries,
        simulationError: effectiveSimError,
        checks,
        elapsedMs: lastElapsedMs,
        hasManifest: Boolean(manifestYaml),
      }),
    [
      effectiveSource,
      dialect,
      mergedDiagnostics,
      bltSummary,
      simSeries,
      effectiveSimError,
      checks,
      lastElapsedMs,
      manifestYaml,
    ],
  );

  const activeCheck = useMemo(
    () => checks.find((c) => c.id === selectedCheckId) ?? checks[0],
    [checks, selectedCheckId],
  );

  const previewVar = useMemo(() => {
    if (activeCheck && simSeries?.series[activeCheck.variable]) return activeCheck.variable;
    if (selectedSignalVar && simSeries?.series[selectedSignalVar]) return selectedSignalVar;
    return simSeries?.variables[0] ?? "";
  }, [activeCheck, selectedSignalVar, simSeries]);

  const handleRunVerification = useCallback(async () => {
    const startMs = typeof performance !== "undefined" ? performance.now() : Date.now();
    setIsRunning(true);
    setDirectSimError(null);

    let nextLspDiags: RlvrDiagnosticItem[] = [];
    let nextBlt: RlvrBltSummary | null = null;
    let nextSim: SimulateArrayResult | null = null;
    let nextSimErr: string | null = null;

    try {
      if (documentUri && hasActiveLspTransport()) {
        try {
          const lintRes = await runFormalLints(documentUri);
          if (lintRes && Array.isArray(lintRes.diagnostics)) {
            nextLspDiags = lintRes.diagnostics.map((d) => ({
              severity: mapNumericSeverity(d.severity),
              line: d.range?.start?.line !== undefined ? d.range.start.line + 1 : undefined,
              message: d.message,
              code: d.code,
            }));
          }
        } catch {
          // Dialect or runtime may not support formal lints; rely on editor diagnostics
        }

        if (dialect === "modelica") {
          try {
            const bltRes = await analyzeBltInEditor(documentUri);
            if (bltRes) {
              const blocks = Array.isArray(bltRes.blocks) ? bltRes.blocks : [];
              const algebraicLoops = blocks.filter((b) => b.isLoop).length;
              nextBlt = {
                blocksCount: blocks.length,
                algebraicLoops,
                statesCount: Array.isArray(bltRes.states) ? bltRes.states.length : 0,
                equationsCount: Array.isArray(bltRes.equations) ? bltRes.equations.length : 0,
                error: typeof bltRes.error === "string" ? bltRes.error : undefined,
              };
            }
          } catch {
            // BLT unavailable for current buffer
          }
        }

        try {
          const simRes = await simulate(documentUri);
          if (simRes?.error) {
            nextSimErr = simRes.error;
          } else if (simRes && Array.isArray(simRes.t) && simRes.t.length > 0) {
            nextSim = { t: simRes.t, y: simRes.y, states: simRes.states };
          }
        } catch (err) {
          nextSimErr = err instanceof Error ? err.message : String(err);
        }

        onSimulate?.();
      } else if (onSimulate) {
        onSimulate();
      }
    } finally {
      const elapsed = Math.max(0.1, (typeof performance !== "undefined" ? performance.now() : Date.now()) - startMs);
      setLspDiagnostics(nextLspDiags);
      setBltSummary(nextBlt);
      if (nextSim) setDirectSimResult(nextSim);
      setDirectSimError(nextSimErr);
      setLastElapsedMs(elapsed);
      setIsRunning(false);

      const combinedForHistory = [...(propDiagnostics ?? [])];
      const seen = new Set(combinedForHistory.map((d) => `${d.severity}:${d.line ?? ""}:${d.message}`));
      for (const d of nextLspDiags) {
        const key = `${d.severity}:${d.line ?? ""}:${d.message}`;
        if (!seen.has(key)) combinedForHistory.push(d);
      }
      const nextSeries = extractSimulationSeries(localSimulationData, nextSim ?? directSimResult);
      const runReport = evaluateActiveModelVerification({
        sourceCode: effectiveSource,
        dialect,
        diagnostics: combinedForHistory,
        blt: nextBlt,
        simSeries: nextSeries,
        simulationError: nextSimErr,
        checks,
        elapsedMs: elapsed,
        hasManifest: Boolean(manifestYaml),
      });

      const entry: RlvrRunHistoryEntry = {
        id: runCounterRef.current++,
        timestamp: new Date().toLocaleTimeString([], {
          hour12: false,
          hour: "2-digit",
          minute: "2-digit",
          second: "2-digit",
        }),
        reward: runReport.compositeReward,
        hardPass: runReport.hardPass,
        passedGates: runReport.gates.filter((g) => g.status === "pass").length,
        elapsedMs: elapsed,
      };
      setRuns((prev) => [entry, ...prev].slice(0, 8));
    }
  }, [
    documentUri,
    dialect,
    onSimulate,
    propDiagnostics,
    localSimulationData,
    directSimResult,
    effectiveSource,
    manifestYaml,
    checks,
  ]);

  const handleAddCheck = useCallback(() => {
    const variable = previewVar || availableVariables[0] || "x";
    const stats = report.variableStats[variable];
    const lo = stats && Number.isFinite(stats.min) ? Number(stats.min.toPrecision(3)) : 0;
    const hi = stats && Number.isFinite(stats.max) ? Number(stats.max.toPrecision(3)) : 1;
    const id = `chk-${checkCounterRef.current++}`;
    const nextCheck: RlvrMetricCheck = {
      id,
      variable,
      operator: "always_in",
      target: lo,
      upper: hi === lo ? lo + 1 : hi,
    };
    setChecks((prev) => [...prev, nextCheck]);
    setSelectedCheckId(id);
  }, [previewVar, availableVariables, report.variableStats]);

  const handleUpdateCheck = useCallback((id: string, patch: Partial<RlvrMetricCheck>) => {
    setChecks((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  }, []);

  const handleRemoveCheck = useCallback((id: string) => {
    setChecks((prev) => prev.filter((c) => c.id !== id));
    setSelectedCheckId((prev) => (prev === id ? null : prev));
  }, []);

  const handleCopyVerdict = useCallback(() => {
    const payload = JSON.stringify(buildVerdictPayload({ documentUri, activeFileName, dialect }, report), null, 2);
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(payload);
      setCopyNotice("Copied JSON");
    } else {
      setCopyNotice("Clipboard unavailable");
    }
    setTimeout(() => setCopyNotice(null), 2000);
  }, [documentUri, activeFileName, dialect, report]);

  const statusTone = (status: RlvrGateStatus) => {
    if (status === "pass") return green;
    if (status === "fail") return red;
    if (status === "pending") return amber;
    return fgMuted;
  };

  const displayName = activeFileName || documentUri?.split("/").pop() || "Active Model";
  const hasFailedGate = report.gates.some((g) => g.status === "fail");
  const isPending = !report.hardPass && !hasFailedGate && report.gates.some((g) => g.status === "pending");

  const btnStyle = (primary = false): React.CSSProperties => ({
    padding: "5px 12px",
    borderRadius: 6,
    fontSize: 12,
    fontWeight: 600,
    cursor: isRunning && primary ? "wait" : "pointer",
    border: `1px solid ${primary ? accent : border}`,
    background: primary ? (isDark ? "rgba(88,166,255,0.18)" : "rgba(9,105,218,0.10)") : bgSubtle,
    color: primary ? accent : fg,
    whiteSpace: "nowrap",
  });

  const inputStyle: React.CSSProperties = {
    padding: "3px 6px",
    borderRadius: 4,
    border: `1px solid ${border}`,
    background: bgInset,
    color: fg,
    fontSize: 11,
    fontFamily: "inherit",
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 12,
        padding: 14,
        background: bg,
        color: fg,
        fontSize: 12,
        height: "100%",
        overflow: "auto",
        boxSizing: "border-box",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          paddingBottom: 10,
          borderBottom: `1px solid ${border}`,
        }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <strong style={{ fontSize: 14 }}>RLVR Verifier</strong>
          <span
            style={{
              fontSize: 11,
              fontWeight: 600,
              padding: "2px 8px",
              borderRadius: 999,
              border: `1px solid ${border}`,
              background: bgSubtle,
              color: fgMuted,
            }}
          >
            4-Gate
          </span>
          <span style={{ fontSize: 12, color: fgMuted }}>
            {displayName} · {dialect}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button type="button" onClick={handleRunVerification} disabled={isRunning} style={btnStyle(true)}>
            {isRunning ? "Verifying…" : "Run Verification"}
          </button>
          <button type="button" onClick={handleCopyVerdict} style={btnStyle(false)}>
            {copyNotice ?? "Copy Verdict JSON"}
          </button>
        </div>
      </div>

      {/* Reward Summary + 4-Gate Ladder */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "minmax(180px, 240px) 1fr",
          gap: 12,
          alignItems: "stretch",
        }}
      >
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 12,
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 11, color: fgMuted, fontWeight: 600 }}>COMPOSITE REWARD</span>
            <span
              style={{
                fontSize: 10,
                fontWeight: 700,
                padding: "2px 7px",
                borderRadius: 999,
                border: `1px solid ${report.hardPass ? green : isPending ? amber : red}`,
                color: report.hardPass ? green : isPending ? amber : red,
              }}
            >
              {report.hardPass ? "PASS" : isPending ? "PENDING" : "FAIL"}
            </span>
          </div>
          <div style={{ fontSize: 28, fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>
            {report.compositeReward.toFixed(3)}
          </div>
          <div style={{ fontSize: 11, color: fgMuted }}>
            {report.gates.filter((g) => g.status === "pass").length}/4 gates passed
            {lastElapsedMs > 0 ? ` · ${lastElapsedMs.toFixed(1)} ms` : ""}
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {report.gates.map((gate) => {
            const tone = statusTone(gate.status);
            return (
              <div
                key={gate.gateIndex}
                style={{
                  background: bgSubtle,
                  border: `1px solid ${border}`,
                  borderRadius: 8,
                  padding: "8px 10px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontWeight: 600 }}>{gate.name}</span>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, fontVariantNumeric: "tabular-nums" }}>
                    <span style={{ fontSize: 11, color: fgMuted }}>
                      {(gate.score * gate.weight).toFixed(2)} / {gate.weight.toFixed(2)}
                    </span>
                    <span
                      style={{
                        fontSize: 10,
                        fontWeight: 700,
                        textTransform: "uppercase",
                        color: tone,
                        minWidth: 50,
                        textAlign: "right",
                      }}
                    >
                      {gate.status}
                    </span>
                  </div>
                </div>
                <div style={{ fontSize: 11, color: fgMuted }}>{gate.summary}</div>
                {gate.diagnostics.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 3, marginTop: 2 }}>
                    {gate.diagnostics.slice(0, 4).map((diag, idx) => (
                      <button
                        key={idx}
                        type="button"
                        disabled={!diag.line || !onRevealLine}
                        onClick={() => diag.line && onRevealLine?.(diag.line)}
                        style={{
                          textAlign: "left",
                          background: bgInset,
                          border: `1px solid ${border}`,
                          borderRadius: 4,
                          padding: "3px 6px",
                          fontSize: 11,
                          color: diag.severity === "error" ? red : diag.severity === "warning" ? amber : fgMuted,
                          cursor: diag.line && onRevealLine ? "pointer" : "default",
                        }}
                      >
                        {diag.line ? `L${diag.line}: ` : ""}
                        {diag.code ? `[${diag.code}] ` : ""}
                        {diag.message}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Spec Checks + Real Signal Preview */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
          gap: 12,
          alignItems: "start",
        }}
      >
        {/* Spec Checks */}
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <div>
              <strong>Spec &amp; Reward Checks</strong>
              <span style={{ fontSize: 11, color: fgMuted, marginLeft: 8 }}>
                Evaluated on real simulated trajectories
              </span>
            </div>
            <button type="button" onClick={handleAddCheck} style={btnStyle(false)}>
              + Add Check
            </button>
          </div>

          {checks.length === 0 ? (
            <div
              style={{
                padding: 12,
                borderRadius: 6,
                border: `1px dashed ${border}`,
                color: fgMuted,
                fontSize: 11,
              }}
            >
              No spec checks defined yet. Gate 3 awards full credit for finite simulation stability, or click{" "}
              <strong>+ Add Check</strong> to assert bounds, steady-state error, or peak limits on any model variable.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {checks.map((chk) => {
                const evalRes = report.checkResults.find((r) => r.check.id === chk.id);
                const selected = activeCheck?.id === chk.id;
                const varChoices = availableVariables.includes(chk.variable)
                  ? availableVariables
                  : [chk.variable, ...availableVariables];

                return (
                  <div
                    key={chk.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedCheckId(chk.id)}
                    onKeyDown={(e) => {
                      if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
                        e.preventDefault();
                        setSelectedCheckId(chk.id);
                      }
                    }}
                    style={{
                      background: bgInset,
                      border: `1px solid ${selected ? accent : border}`,
                      borderRadius: 6,
                      padding: 8,
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                      cursor: "pointer",
                    }}
                  >
                    <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                      <select
                        aria-label="Check variable"
                        value={chk.variable}
                        onChange={(e) => handleUpdateCheck(chk.id, { variable: e.target.value })}
                        style={{ ...inputStyle, maxWidth: 150 }}
                      >
                        {varChoices.map((v) => (
                          <option key={v} value={v}>
                            {v}
                          </option>
                        ))}
                      </select>

                      <select
                        aria-label="Check operator"
                        value={chk.operator}
                        onChange={(e) => {
                          const op = e.target.value as RlvrCheckOperator;
                          handleUpdateCheck(chk.id, {
                            operator: op,
                            upper: needsSecondValue(op)
                              ? (chk.upper ?? (op === "abs_err_le" ? 0.05 : chk.target + 1))
                              : undefined,
                          });
                        }}
                        style={inputStyle}
                      >
                        {(Object.keys(OPERATOR_LABELS) as RlvrCheckOperator[]).map((op) => (
                          <option key={op} value={op}>
                            {OPERATOR_LABELS[op]}
                          </option>
                        ))}
                      </select>

                      <input
                        aria-label="Target value"
                        type="number"
                        step="any"
                        value={chk.target}
                        onChange={(e) => handleUpdateCheck(chk.id, { target: Number(e.target.value) })}
                        style={{ ...inputStyle, width: 68 }}
                        title="Target / lower bound"
                      />

                      {needsSecondValue(chk.operator) && (
                        <input
                          aria-label={chk.operator === "abs_err_le" ? "Tolerance" : "Upper bound"}
                          type="number"
                          step="any"
                          value={chk.upper ?? (chk.operator === "abs_err_le" ? 0.05 : chk.target + 1)}
                          onChange={(e) => handleUpdateCheck(chk.id, { upper: Number(e.target.value) })}
                          style={{ ...inputStyle, width: 68 }}
                          title={chk.operator === "abs_err_le" ? "Tolerance (±)" : "Upper bound"}
                        />
                      )}

                      <input
                        aria-label="After time"
                        type="number"
                        step="any"
                        placeholder="t ≥"
                        value={chk.afterTime ?? ""}
                        onChange={(e) =>
                          handleUpdateCheck(chk.id, {
                            afterTime: e.target.value === "" ? undefined : Number(e.target.value),
                          })
                        }
                        style={{ ...inputStyle, width: 58 }}
                        title="Optional window start time (t ≥)"
                      />

                      <button
                        type="button"
                        aria-label="Remove check"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemoveCheck(chk.id);
                        }}
                        style={{
                          marginLeft: "auto",
                          background: "transparent",
                          border: "none",
                          color: fgMuted,
                          cursor: "pointer",
                          fontSize: 13,
                          padding: "0 4px",
                        }}
                      >
                        ×
                      </button>
                    </div>

                    {evalRes && (
                      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11 }}>
                        <span style={{ color: fgMuted }}>{evalRes.observedSummary}</span>
                        <span style={{ fontWeight: 700, color: evalRes.passed ? green : red }}>
                          {evalRes.passed ? "PASS" : "FAIL"} (ρ={formatCompact(evalRes.margin)})
                        </span>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Signal Trajectory Preview */}
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <strong>Signal Preview</strong>
            {availableVariables.length > 0 && (
              <select
                aria-label="Preview signal"
                value={previewVar}
                onChange={(e) => setSelectedSignalVar(e.target.value)}
                style={{ ...inputStyle, maxWidth: 180 }}
              >
                {availableVariables.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            )}
          </div>

          {simSeries && previewVar && simSeries.series[previewVar] ? (
            <>
              <SignalPreview
                variable={previewVar}
                time={simSeries.time}
                values={simSeries.series[previewVar]}
                check={activeCheck}
                isDark={isDark}
              />
              {report.variableStats[previewVar] && (
                <div style={{ display: "flex", gap: 12, fontSize: 11, color: fgMuted }}>
                  <span>min: {formatCompact(report.variableStats[previewVar].min)}</span>
                  <span>max: {formatCompact(report.variableStats[previewVar].max)}</span>
                  <span>final: {formatCompact(report.variableStats[previewVar].final)}</span>
                </div>
              )}
            </>
          ) : (
            <div
              style={{
                height: 160,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                border: `1px dashed ${border}`,
                borderRadius: 6,
                color: fgMuted,
                fontSize: 11,
                textAlign: "center",
                padding: 12,
              }}
            >
              Click <strong>Run Verification</strong> (or simulate the model) to inspect live trajectories.
            </div>
          )}
        </div>
      </div>

      {/* Run History */}
      {runs.length > 0 && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 8,
            padding: "8px 10px",
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
          }}
        >
          <strong style={{ fontSize: 11, color: fgMuted }}>RECENT RUNS</strong>
          {runs.map((run, idx) => {
            const prev = runs[idx + 1];
            const delta = prev ? run.reward - prev.reward : null;
            return (
              <span
                key={run.id}
                style={{
                  fontSize: 11,
                  padding: "2px 8px",
                  borderRadius: 999,
                  border: `1px solid ${border}`,
                  background: bgInset,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                #{run.id} · R={run.reward.toFixed(3)}{" "}
                {delta !== null && (
                  <span style={{ color: delta >= 0 ? green : red }}>
                    ({delta >= 0 ? "+" : ""}
                    {delta.toFixed(3)})
                  </span>
                )}
              </span>
            );
          })}
        </div>
      )}

      {/* Standalone Candidate Source & Manifest Card (when opened from RLVR Hub without source buffer) */}
      {!sourceCode?.trim() && manifestYaml && (
        <div
          style={{
            background: bgSubtle,
            border: `1px solid ${border}`,
            borderRadius: 8,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <strong style={{ fontSize: 12 }}>Candidate Source (optional)</strong>
            <textarea
              aria-label="Candidate Source"
              value={draftSource}
              onChange={(e) => setDraftSource(e.target.value)}
              placeholder={`Paste ${dialect} candidate code here to verify...`}
              spellCheck={false}
              rows={5}
              style={{
                width: "100%",
                padding: 8,
                background: bgInset,
                color: fg,
                borderRadius: 6,
                border: `1px solid ${border}`,
                fontSize: 11,
                fontFamily: "monospace",
                resize: "vertical",
                boxSizing: "border-box",
              }}
            />
          </div>
          <strong style={{ fontSize: 12 }}>Environment Manifest (modelscript.yaml)</strong>
          <pre
            style={{
              margin: 0,
              padding: 8,
              background: bgInset,
              borderRadius: 6,
              border: `1px solid ${border}`,
              fontSize: 11,
              overflow: "auto",
              maxHeight: 200,
            }}
          >
            {manifestYaml}
          </pre>
        </div>
      )}
    </div>
  );
};
