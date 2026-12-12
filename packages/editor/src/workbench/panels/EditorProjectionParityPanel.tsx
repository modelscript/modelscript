// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CheckCircleFillIcon,
  CodeIcon,
  CopyIcon,
  PlayIcon,
  ShieldCheckIcon,
  XCircleFillIcon,
} from "@primer/octicons-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { detectLanguageFromFilename } from "../constants";
import { useEditorI18n } from "../util/i18n-context";
import {
  didChange,
  didOpen,
  getOpenedDocumentText,
  verifyB2BInLsp,
  verifyProjectionParityInLsp,
  type EditorB2BVerificationResponse,
  type EditorParityOverlaySeries,
  type EditorProjectionParityProgress,
  type EditorProjectionParityResponse,
  type EditorSignalParityMetric,
} from "../util/lsp-bridge";
import { normalizeInspectorDialect } from "./inspector-capabilities";

export interface EditorProjectionParityPanelProps {
  dialect?: string | undefined;
  activeFileName?: string | undefined;
  documentUri?: string | undefined;
  code?: string | undefined;
  projectFiles?: Record<string, string> | undefined;
  colorMode?: "dark" | "light" | undefined;
  onUpdateProjectFile?: ((fileName: string, content: string) => void) | undefined;
  onSelectProjectFile?: ((fileName: string) => void) | undefined;
  onRevealLine?: ((line: number, identifier?: string) => void) | undefined;
}

const PROJECTION_DIALECTS = new Set(["psse", "cgmes", "powerfactory"]);

function buildDocUri(fileName: string, documentUri?: string): string {
  if (documentUri && fileName === activeBasename(documentUri)) {
    return documentUri;
  }
  const clean = fileName.replace(/^\/+/, "");
  return `file:///${clean}`;
}

function activeBasename(uri: string): string {
  const idx = uri.lastIndexOf("/");
  return idx >= 0 ? uri.slice(idx + 1) : uri;
}

function formatSci(val: number | undefined): string {
  if (val === undefined || !Number.isFinite(val)) return "—";
  return Math.abs(val) >= 1e-2 && Math.abs(val) < 1e3 ? val.toFixed(4) : val.toExponential(2);
}

export const EditorProjectionParityPanel: React.FC<EditorProjectionParityPanelProps> = ({
  dialect,
  activeFileName,
  documentUri,
  code,
  projectFiles,
  colorMode = "dark",
  onUpdateProjectFile,
  onSelectProjectFile,
  onRevealLine,
}) => {
  const { t } = useEditorI18n();
  const isDark = colorMode === "dark";
  const canonicalDialect = normalizeInspectorDialect(dialect);
  const fileNames = useMemo(() => Object.keys(projectFiles ?? {}), [projectFiles]);

  const supportsProjection = useMemo(() => {
    if (PROJECTION_DIALECTS.has(canonicalDialect)) return true;
    return fileNames.some((f) => /\.(raw|dyr|dgs)$/i.test(f));
  }, [canonicalDialect, fileNames]);

  const supportsB2B = useMemo(() => {
    if (canonicalDialect === "modelica") return true;
    return fileNames.some((f) => /\.mo$/i.test(f));
  }, [canonicalDialect, fileNames]);

  // Projection Parity state
  const [scope, setScope] = useState<"plant" | "full">("plant");
  const [parityRunning, setParityRunning] = useState(false);
  const [parityProgress, setParityProgress] = useState<EditorProjectionParityProgress>({
    stage: "sync",
    stageIndex: 1,
    totalStages: 7,
    label: "Initializing WebAssembly & worker pipeline",
    detail: "",
    percent: 6,
    elapsedMs: 0,
  });
  const [parityElapsedMs, setParityElapsedMs] = useState(0);
  const [parityError, setParityError] = useState<string | null>(null);
  const [parityResult, setParityResult] = useState<EditorProjectionParityResponse | null>(null);
  const [selectedSignalIdx, setSelectedSignalIdx] = useState(0);
  const [showResidual, setShowResidual] = useState(false);
  const [showInlineMo, setShowInlineMo] = useState(false);
  const [highlightedLines, setHighlightedLines] = useState<{ start: number; end: number } | null>(null);
  const [copiedMo, setCopiedMo] = useState(false);

  // B2B Equivalence state
  const [b2bTolerance, setB2bTolerance] = useState("1e-4");
  const [b2bRunning, setB2bRunning] = useState(false);
  const [b2bError, setB2bError] = useState<string | null>(null);
  const [b2bResult, setB2bResult] = useState<EditorB2BVerificationResponse | null>(null);

  useEffect(() => {
    setParityError(null);
    setB2bError(null);
  }, [activeFileName, documentUri]);

  const syncProjectToLsp = useCallback(async (): Promise<{ targetUri: string; b2bUri: string }> => {
    const entries = new Map<string, { uri: string; text: string; langId: string }>();

    if (projectFiles) {
      for (const [fName, content] of Object.entries(projectFiles)) {
        const uri = buildDocUri(fName, documentUri);
        const langId = detectLanguageFromFilename(fName);
        entries.set(fName, { uri, text: content, langId });
      }
    }

    const fallbackName = activeFileName || (PROJECTION_DIALECTS.has(canonicalDialect) ? "model.raw" : "Model.mo");
    if (code !== undefined) {
      const targetUri = documentUri || buildDocUri(fallbackName);
      entries.set(fallbackName, {
        uri: targetUri,
        text: code,
        langId: canonicalDialect === "modelica" ? "modelica" : detectLanguageFromFilename(fallbackName),
      });
    }

    for (const item of entries.values()) {
      const opened = getOpenedDocumentText(item.uri);
      if (opened === undefined) {
        await didOpen(item.uri, item.text, item.langId);
      } else if (opened !== item.text) {
        await didChange(item.uri, item.text);
      }
    }

    const activeProjectionFile =
      (activeFileName && /\.(raw|dyr|xml|rdf|dz|pfd|dgs)$/i.test(activeFileName) ? activeFileName : undefined) ??
      fileNames.find((f) => /\.(raw|xml|rdf|dz|pfd|dgs)$/i.test(f)) ??
      fallbackName;

    const activeMoFile =
      (activeFileName && /\.mo$/i.test(activeFileName) ? activeFileName : undefined) ??
      fileNames.find((f) => /\.mo$/i.test(f)) ??
      parityResult?.generatedModel?.filename ??
      fallbackName;

    return {
      targetUri: entries.get(activeProjectionFile)?.uri ?? documentUri ?? buildDocUri(activeProjectionFile),
      b2bUri: entries.get(activeMoFile)?.uri ?? documentUri ?? buildDocUri(activeMoFile),
    };
  }, [
    activeFileName,
    canonicalDialect,
    code,
    documentUri,
    fileNames,
    parityResult?.generatedModel?.filename,
    projectFiles,
  ]);

  const handleRunProjectionParity = useCallback(
    async (overrideScope?: "plant" | "full") => {
      const nextScope = overrideScope ?? scope;
      if (overrideScope) setScope(overrideScope);
      setParityRunning(true);
      setParityError(null);
      setHighlightedLines(null);
      const tStart = performance.now();
      setParityElapsedMs(0);
      setParityProgress({
        stage: "sync",
        stageIndex: 1,
        totalStages: 7,
        label: "Initializing WebAssembly & worker pipeline",
        detail: activeFileName ?? "",
        percent: 6,
        elapsedMs: 0,
      });
      const timer = window.setInterval(() => {
        setParityElapsedMs(Math.round(performance.now() - tStart));
      }, 100);

      try {
        const { targetUri } = await syncProjectToLsp();
        const res = await verifyProjectionParityInLsp({
          uri: targetUri,
          scope: nextScope,
          stopTime: 2.0,
          interval: 0.02,
          tolerance: 0.15,
          onProgress: (ev) => {
            setParityProgress(ev);
          },
        });
        setParityResult(res);
        setSelectedSignalIdx(0);
      } catch (err: unknown) {
        setParityError(err instanceof Error ? err.message : String(err));
      } finally {
        window.clearInterval(timer);
        setParityRunning(false);
      }
    },
    [activeFileName, scope, syncProjectToLsp],
  );

  const handleInspectGeneratedMo = useCallback(() => {
    const gen = parityResult?.generatedModel;
    if (!gen?.source) return;
    if (onUpdateProjectFile) {
      onUpdateProjectFile(gen.filename, gen.source);
      onSelectProjectFile?.(gen.filename);
    } else {
      setShowInlineMo((prev) => !prev);
    }
  }, [onSelectProjectFile, onUpdateProjectFile, parityResult]);

  const handleCopyMo = useCallback(async () => {
    const source = parityResult?.generatedModel?.source;
    if (!source) return;
    try {
      await navigator.clipboard.writeText(source);
      setCopiedMo(true);
      window.setTimeout(() => setCopiedMo(false), 1800);
    } catch {
      // Clipboard write unavailable in headless mode
    }
  }, [parityResult]);

  const handleTraceSignal = useCallback(
    (metric: EditorSignalParityMetric, idx: number) => {
      setSelectedSignalIdx(idx);
      const gen = parityResult?.generatedModel;
      if (!gen?.source) return;
      const span = metric.traceKey ? gen.traceMap?.[metric.traceKey] : undefined;

      if (onUpdateProjectFile) {
        onUpdateProjectFile(gen.filename, gen.source);
        onSelectProjectFile?.(gen.filename);
        if (span && onRevealLine) {
          // Allow React tab switch to mount before revealing line in Monaco
          window.setTimeout(() => onRevealLine(span.startLine, metric.label), 40);
        }
      } else {
        setShowInlineMo(true);
        if (span) {
          setHighlightedLines({ start: span.startLine, end: span.endLine });
          onRevealLine?.(span.startLine, metric.label);
        }
      }
    },
    [onRevealLine, onSelectProjectFile, onUpdateProjectFile, parityResult],
  );

  const handleRunB2B = useCallback(async () => {
    setB2bRunning(true);
    setB2bError(null);
    try {
      const { b2bUri } = await syncProjectToLsp();
      const parsedTol = Number(b2bTolerance);
      const res = await verifyB2BInLsp(b2bUri, {
        tolerance: Number.isFinite(parsedTol) && parsedTol > 0 ? parsedTol : 1e-4,
        format: "dhf",
      });
      setB2bResult(res);
      if (!res.success && res.error) {
        setB2bError(res.error);
      }
    } catch (err: unknown) {
      setB2bError(err instanceof Error ? err.message : String(err));
    } finally {
      setB2bRunning(false);
    }
  }, [b2bTolerance, syncProjectToLsp]);

  const activeSeries: EditorParityOverlaySeries | null = useMemo(() => {
    const list = parityResult?.overlay?.series;
    if (!list || list.length === 0) return null;
    return list[selectedSignalIdx] ?? list[0] ?? null;
  }, [parityResult, selectedSignalIdx]);

  const parityTimeGrid = parityResult?.overlay?.t;
  const generatedMoSource = parityResult?.generatedModel?.source;

  const svgPlot = useMemo(() => {
    const t = parityTimeGrid ?? [];
    if (!activeSeries || t.length < 2) return null;
    const W = 500;
    const H = 152;
    const padL = 44;
    const padR = 12;
    const padT = 12;
    const padB = 22;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;
    const tMin = t[0]!;
    const tMax = t[t.length - 1]!;
    const tSpan = Math.max(1e-9, tMax - tMin);

    const vals: number[] = [];
    if (showResidual) {
      for (const v of activeSeries.residual) if (Number.isFinite(v)) vals.push(v);
    } else {
      for (const v of activeSeries.native) if (Number.isFinite(v)) vals.push(v);
      for (const v of activeSeries.projected) if (Number.isFinite(v)) vals.push(v);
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

    const toPolyline = (arr: number[]) =>
      arr
        .map((yv, i) => (Number.isFinite(yv) ? `${toX(t[i]!)},${toY(yv)}` : null))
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
      nativePts: toPolyline(activeSeries.native),
      projectedPts: toPolyline(activeSeries.projected),
      residualPts: toPolyline(activeSeries.residual),
    };
  }, [activeSeries, parityTimeGrid, showResidual]);

  const cardBg = isDark ? "rgba(15, 23, 42, 0.55)" : "rgba(248, 250, 252, 0.9)";
  const borderCol = isDark ? "rgba(148, 163, 184, 0.22)" : "rgba(15, 23, 42, 0.14)";
  const mutedText = isDark ? "#94a3b8" : "#64748b";
  const headingText = isDark ? "#f1f5f9" : "#0f172a";

  const generatedMoLines = useMemo(() => (generatedMoSource ? generatedMoSource.split("\n") : []), [generatedMoSource]);

  return (
    <div
      style={{
        height: "100%",
        overflowY: "auto",
        padding: "12px",
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        fontSize: "12px",
        color: headingText,
      }}
    >
      {/* Section A: Dual-Engine Projection Parity */}
      {supportsProjection && (
        <div
          style={{
            background: cardBg,
            border: `1px solid ${borderCol}`,
            borderRadius: "8px",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <ShieldCheckIcon size={15} />
              <span style={{ fontWeight: 600, fontSize: "13px" }}>
                Dual-Engine Projection Parity · {parityResult?.targetName || "OpenIPSL 3.1.0"}
              </span>
              {parityResult && (
                <span
                  style={{
                    fontSize: "10.5px",
                    fontWeight: 700,
                    padding: "2px 7px",
                    borderRadius: "999px",
                    color: parityResult.passed ? "#10b981" : "#f43f5e",
                    background: parityResult.passed ? "rgba(16, 185, 129, 0.14)" : "rgba(244, 63, 94, 0.14)",
                    border: `1px solid ${parityResult.passed ? "rgba(16, 185, 129, 0.4)" : "rgba(244, 63, 94, 0.4)"}`,
                  }}
                >
                  {parityResult.passed ? "PASS" : "DIVERGENCE"}
                </span>
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
              <select
                aria-label="Projection scope"
                value={scope}
                onChange={(e) => setScope(e.target.value === "full" ? "full" : "plant")}
                disabled={parityRunning}
                style={{
                  fontSize: "11.5px",
                  padding: "4px 6px",
                  borderRadius: "5px",
                  border: `1px solid ${borderCol}`,
                  background: isDark ? "#0f172a" : "#ffffff",
                  color: headingText,
                }}
              >
                <option value="plant">Plant SMIB</option>
                <option value="full">Full Grid</option>
              </select>

              <button
                type="button"
                onClick={() => void handleRunProjectionParity()}
                disabled={parityRunning}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  padding: "4px 10px",
                  borderRadius: "5px",
                  border: "none",
                  background: "var(--ms-brand, #0891b2)",
                  color: "#ffffff",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  cursor: parityRunning ? "wait" : "pointer",
                }}
              >
                <PlayIcon size={12} />
                {parityRunning ? `${t.verifying} ${Math.round(parityProgress.percent)}%` : t.crossVerify}
              </button>

              {parityResult?.generatedModel?.source && (
                <>
                  <button
                    type="button"
                    onClick={handleInspectGeneratedMo}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      padding: "4px 8px",
                      borderRadius: "5px",
                      border: `1px solid ${borderCol}`,
                      background: "transparent",
                      color: headingText,
                      fontSize: "11.5px",
                      cursor: "pointer",
                    }}
                    title={`Inspect ${parityResult.generatedModel.filename}`}
                  >
                    <CodeIcon size={12} />
                    Inspect .mo
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleCopyMo()}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      padding: "4px 8px",
                      borderRadius: "5px",
                      border: `1px solid ${borderCol}`,
                      background: "transparent",
                      color: headingText,
                      fontSize: "11.5px",
                      cursor: "pointer",
                    }}
                    title="Copy generated OpenIPSL Modelica source"
                  >
                    <CopyIcon size={12} />
                    {copiedMo ? "Copied" : "Copy .mo"}
                  </button>
                </>
              )}
            </div>
          </div>

          {parityRunning && (
            <div
              role="status"
              aria-live="polite"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "8px",
                padding: "10px 12px",
                borderRadius: "8px",
                background: isDark ? "rgba(15, 23, 42, 0.72)" : "#ffffff",
                border: `1px solid ${isDark ? "rgba(56, 189, 248, 0.35)" : "rgba(2, 132, 199, 0.28)"}`,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "7px", minWidth: 0 }}>
                  <span style={{ fontWeight: 600, color: headingText }}>{parityProgress.label}</span>
                  {parityProgress.detail && (
                    <span style={{ fontSize: "10.5px", fontFamily: "monospace", color: mutedText }}>
                      {parityProgress.detail}
                    </span>
                  )}
                </div>
                <span style={{ fontSize: "11px", fontFamily: "monospace", color: "#38bdf8", fontWeight: 700 }}>
                  {Math.round(parityProgress.percent)}% · {(parityElapsedMs / 1000).toFixed(1)}s
                </span>
              </div>
              <div
                style={{
                  height: "5px",
                  borderRadius: "999px",
                  background: isDark ? "rgba(148, 163, 184, 0.18)" : "rgba(15, 23, 42, 0.1)",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    height: "100%",
                    width: `${Math.max(4, Math.min(100, parityProgress.percent))}%`,
                    borderRadius: "999px",
                    background: "linear-gradient(90deg, #0ea5e9, #6366f1, #10b981)",
                    transition: "width 0.25s ease-out",
                  }}
                />
              </div>
            </div>
          )}

          {!parityResult && !parityError && !parityRunning && (
            <div style={{ color: mutedText, lineHeight: 1.45 }}>
              Runs native domain transient dynamics side-by-side against the auto-projected{" "}
              <strong>OpenIPSL 3.1.0</strong> Modelica model and computes per-signal RMSE plus clickable source-line
              traces.
            </div>
          )}

          {parityError && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                background: "rgba(244, 63, 94, 0.12)",
                border: "1px solid rgba(244, 63, 94, 0.35)",
                color: isDark ? "#fda4af" : "#be123c",
              }}
            >
              Projection parity error: {parityError}
            </div>
          )}

          {parityResult && (
            <>
              {(parityResult.nativeError || parityResult.projectedError) && (
                <div
                  style={{
                    padding: "7px 10px",
                    borderRadius: "6px",
                    background: "rgba(245, 158, 11, 0.12)",
                    border: "1px solid rgba(245, 158, 11, 0.35)",
                    color: isDark ? "#fcd34d" : "#92400e",
                    fontSize: "11px",
                  }}
                >
                  {parityResult.nativeError && <div>Native solver note: {parityResult.nativeError}</div>}
                  {parityResult.projectedError && (
                    <div>
                      Projected Modelica note: {parityResult.projectedError} (you can still inspect{" "}
                      <code>{parityResult.generatedModel.filename}</code>).
                    </div>
                  )}
                </div>
              )}

              {/* Metrics Summary Strip */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "8px" }}>
                <div style={{ padding: "6px 8px", borderRadius: "6px", border: `1px solid ${borderCol}` }}>
                  <div style={{ fontSize: "10px", textTransform: "uppercase", color: mutedText }}>
                    {parityResult.summary.maxNrmse !== undefined ? "Max NRMSE" : "Overall RMSE"}
                  </div>
                  <div style={{ fontWeight: 700, fontFamily: "monospace" }}>
                    {parityResult.summary.maxNrmse !== undefined
                      ? `${(parityResult.summary.maxNrmse * 100).toFixed(2)}%`
                      : formatSci(parityResult.summary.overallRmse)}
                  </div>
                </div>
                <div style={{ padding: "6px 8px", borderRadius: "6px", border: `1px solid ${borderCol}` }}>
                  <div style={{ fontSize: "10px", textTransform: "uppercase", color: mutedText }}>Max Abs Diff</div>
                  <div style={{ fontWeight: 700, fontFamily: "monospace" }}>
                    {formatSci(parityResult.summary.maxAbsError)}
                  </div>
                </div>
                <div style={{ padding: "6px 8px", borderRadius: "6px", border: `1px solid ${borderCol}` }}>
                  <div style={{ fontSize: "10px", textTransform: "uppercase", color: mutedText }}>Matched Signals</div>
                  <div style={{ fontWeight: 700, fontFamily: "monospace" }}>
                    {parityResult.summary.matchedSignals} / {parityResult.perSignalMetrics.length}
                  </div>
                </div>
                <div style={{ padding: "6px 8px", borderRadius: "6px", border: `1px solid ${borderCol}` }}>
                  <div style={{ fontSize: "10px", textTransform: "uppercase", color: mutedText }}>
                    Runtime (Nat / Proj)
                  </div>
                  <div style={{ fontWeight: 700, fontFamily: "monospace" }}>
                    {parityResult.summary.nativeMs.toFixed(0)}ms / {parityResult.summary.projectedMs.toFixed(0)}ms
                  </div>
                </div>
              </div>

              {/* Overlay Chart */}
              {svgPlot && activeSeries && (
                <div style={{ border: `1px solid ${borderCol}`, borderRadius: "6px", padding: "8px" }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "8px",
                      marginBottom: "6px",
                      flexWrap: "wrap",
                    }}
                  >
                    <select
                      aria-label="Parity trajectory signal"
                      value={selectedSignalIdx}
                      onChange={(e) => setSelectedSignalIdx(Number(e.target.value))}
                      style={{
                        fontSize: "11.5px",
                        padding: "3px 6px",
                        borderRadius: "4px",
                        border: `1px solid ${borderCol}`,
                        background: isDark ? "#0f172a" : "#ffffff",
                        color: headingText,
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
                        gap: "5px",
                        cursor: "pointer",
                        fontSize: "11px",
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={showResidual}
                        onChange={(e) => setShowResidual(e.target.checked)}
                      />
                      Residual (Δ)
                    </label>
                  </div>

                  <svg
                    viewBox={`0 0 ${svgPlot.W} ${svgPlot.H}`}
                    style={{ width: "100%", height: "152px", display: "block" }}
                  >
                    <rect
                      x={svgPlot.padL}
                      y={svgPlot.padT}
                      width={svgPlot.plotW}
                      height={svgPlot.plotH}
                      fill={isDark ? "rgba(2, 6, 23, 0.55)" : "rgba(241, 245, 249, 0.7)"}
                      stroke={borderCol}
                      strokeWidth="1"
                    />
                    {showResidual ? (
                      <polyline fill="none" stroke="#f59e0b" strokeWidth="1.8" points={svgPlot.residualPts} />
                    ) : (
                      <>
                        <polyline fill="none" stroke="#38bdf8" strokeWidth="1.8" points={svgPlot.nativePts} />
                        <polyline
                          fill="none"
                          stroke="#34d399"
                          strokeWidth="1.8"
                          strokeDasharray="4 3"
                          points={svgPlot.projectedPts}
                        />
                      </>
                    )}
                    <text x="4" y={svgPlot.padT + 9} fontSize="9" fill={mutedText} fontFamily="monospace">
                      {svgPlot.yMaxLabel}
                    </text>
                    <text x="4" y={svgPlot.padT + svgPlot.plotH} fontSize="9" fill={mutedText} fontFamily="monospace">
                      {svgPlot.yMinLabel}
                    </text>
                    <text x={svgPlot.padL} y={svgPlot.H - 5} fontSize="9" fill={mutedText} fontFamily="monospace">
                      {svgPlot.tMin}s
                    </text>
                    <text
                      x={svgPlot.padL + svgPlot.plotW - 26}
                      y={svgPlot.H - 5}
                      fontSize="9"
                      fill={mutedText}
                      fontFamily="monospace"
                    >
                      {svgPlot.tMax}s
                    </text>
                  </svg>

                  <div style={{ display: "flex", gap: "12px", fontSize: "10.5px", color: mutedText, marginTop: "4px" }}>
                    {showResidual ? (
                      <span>
                        <span style={{ color: "#f59e0b", fontWeight: 700 }}>━━</span> Residual (Native − OpenIPSL)
                      </span>
                    ) : (
                      <>
                        <span>
                          <span style={{ color: "#38bdf8", fontWeight: 700 }}>━━</span> Native (
                          {activeSeries.nativeSignal})
                        </span>
                        <span>
                          <span style={{ color: "#34d399", fontWeight: 700 }}>┄┄</span> OpenIPSL (
                          {activeSeries.modelicaSignal})
                        </span>
                      </>
                    )}
                  </div>
                </div>
              )}

              {/* Per-Signal RMSE Table (Click to Trace) */}
              {parityResult.perSignalMetrics.length > 0 && (
                <div style={{ overflowX: "auto", border: `1px solid ${borderCol}`, borderRadius: "6px" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
                    <thead>
                      <tr style={{ borderBottom: `1px solid ${borderCol}`, color: mutedText, textAlign: "left" }}>
                        <th style={{ padding: "6px 8px" }}>Signal</th>
                        <th style={{ padding: "6px 8px" }}>Native ↔ OpenIPSL</th>
                        <th style={{ padding: "6px 8px", textAlign: "right" }}>RMSE</th>
                        <th style={{ padding: "6px 8px", textAlign: "right" }}>Max Δ</th>
                        <th style={{ padding: "6px 8px", textAlign: "center" }}>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {parityResult.perSignalMetrics.map((m, idx) => {
                        const trace = m.traceKey ? parityResult.generatedModel.traceMap?.[m.traceKey] : undefined;
                        const isSelected = idx === selectedSignalIdx;
                        return (
                          <tr
                            key={`${m.nativeSignal}-${idx}`}
                            onClick={() => handleTraceSignal(m, idx)}
                            title={
                              trace
                                ? `Click to open ${parityResult.generatedModel.filename}:${trace.startLine}`
                                : "Click to plot signal"
                            }
                            style={{
                              cursor: "pointer",
                              borderBottom: `1px solid ${borderCol}`,
                              background: isSelected
                                ? isDark
                                  ? "rgba(56, 189, 248, 0.1)"
                                  : "rgba(14, 165, 233, 0.08)"
                                : "transparent",
                            }}
                          >
                            <td style={{ padding: "5px 8px", fontWeight: 600 }}>
                              {m.label}
                              {trace && (
                                <span style={{ marginLeft: "5px", fontSize: "10px", color: "#38bdf8" }}>
                                  L{trace.startLine}
                                </span>
                              )}
                            </td>
                            <td style={{ padding: "5px 8px", fontFamily: "monospace", color: mutedText }}>
                              {m.nativeSignal} → {m.modelicaSignal}
                            </td>
                            <td style={{ padding: "5px 8px", textAlign: "right", fontFamily: "monospace" }}>
                              {formatSci(m.rmse)}
                            </td>
                            <td style={{ padding: "5px 8px", textAlign: "right", fontFamily: "monospace" }}>
                              {formatSci(m.maxAbsError)}
                            </td>
                            <td style={{ padding: "5px 8px", textAlign: "center" }}>
                              {m.passed ? (
                                <span style={{ color: "#10b981", fontWeight: 600 }}>✓</span>
                              ) : (
                                <span style={{ color: "#f43f5e", fontWeight: 600 }}>✗</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {/* Inline Generated .mo Fallback Inspector */}
              {showInlineMo && generatedMoLines.length > 0 && (
                <div
                  style={{
                    border: `1px solid ${borderCol}`,
                    borderRadius: "6px",
                    overflow: "hidden",
                    background: isDark ? "#020617" : "#f8fafc",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "6px 10px",
                      borderBottom: `1px solid ${borderCol}`,
                      fontSize: "11px",
                      fontWeight: 600,
                    }}
                  >
                    <span>
                      {parityResult.generatedModel.filename}
                      {highlightedLines ? ` (Lines ${highlightedLines.start}–${highlightedLines.end})` : ""}
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowInlineMo(false)}
                      style={{
                        border: "none",
                        background: "transparent",
                        color: mutedText,
                        cursor: "pointer",
                        fontSize: "11px",
                      }}
                    >
                      Close
                    </button>
                  </div>
                  <div
                    style={{
                      maxHeight: "220px",
                      overflow: "auto",
                      fontFamily: "monospace",
                      fontSize: "11px",
                      lineHeight: 1.5,
                      padding: "6px 0",
                    }}
                  >
                    {generatedMoLines.map((lineText, idx) => {
                      const lineNo = idx + 1;
                      const isHi =
                        highlightedLines !== null && lineNo >= highlightedLines.start && lineNo <= highlightedLines.end;
                      return (
                        <div
                          key={lineNo}
                          style={{
                            display: "flex",
                            gap: "10px",
                            padding: "0 10px",
                            background: isHi ? "rgba(56, 189, 248, 0.16)" : "transparent",
                            whiteSpace: "pre",
                          }}
                        >
                          <span style={{ color: mutedText, minWidth: "28px", textAlign: "right", userSelect: "none" }}>
                            {lineNo}
                          </span>
                          <span>{lineText}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* Section B: ISO 26262 B2B (MiL vs SiL) Equivalence */}
      {supportsB2B && (
        <div
          style={{
            background: cardBg,
            border: `1px solid ${borderCol}`,
            borderRadius: "8px",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <ShieldCheckIcon size={15} />
              <span style={{ fontWeight: 600, fontSize: "13px" }}>ISO 26262 Back-to-Back (MiL vs SiL) Equivalence</span>
              {b2bResult && (
                <span
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    fontSize: "10.5px",
                    fontWeight: 700,
                    padding: "2px 7px",
                    borderRadius: "999px",
                    color: b2bResult.success || b2bResult.stage?.passed ? "#10b981" : "#f43f5e",
                    background:
                      b2bResult.success || b2bResult.stage?.passed
                        ? "rgba(16, 185, 129, 0.14)"
                        : "rgba(244, 63, 94, 0.14)",
                    border: `1px solid ${
                      b2bResult.success || b2bResult.stage?.passed
                        ? "rgba(16, 185, 129, 0.4)"
                        : "rgba(244, 63, 94, 0.4)"
                    }`,
                  }}
                >
                  {b2bResult.success || b2bResult.stage?.passed ? (
                    <>
                      <CheckCircleFillIcon size={11} /> EQUIVALENT
                    </>
                  ) : (
                    <>
                      <XCircleFillIcon size={11} /> DIVERGENT
                    </>
                  )}
                </span>
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <label style={{ fontSize: "11px", color: mutedText }}>
                Tol:
                <input
                  type="text"
                  value={b2bTolerance}
                  onChange={(e) => setB2bTolerance(e.target.value)}
                  disabled={b2bRunning}
                  style={{
                    width: "64px",
                    marginLeft: "4px",
                    padding: "3px 6px",
                    borderRadius: "4px",
                    border: `1px solid ${borderCol}`,
                    background: isDark ? "#0f172a" : "#ffffff",
                    color: headingText,
                    fontFamily: "monospace",
                    fontSize: "11px",
                  }}
                />
              </label>

              <button
                type="button"
                onClick={() => void handleRunB2B()}
                disabled={b2bRunning}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  padding: "4px 10px",
                  borderRadius: "5px",
                  border: "none",
                  background: isDark ? "#334155" : "#e2e8f0",
                  color: headingText,
                  fontSize: "11.5px",
                  fontWeight: 600,
                  cursor: b2bRunning ? "wait" : "pointer",
                }}
              >
                <PlayIcon size={12} />
                {b2bRunning ? "Checking…" : "Run B2B Equivalence"}
              </button>
            </div>
          </div>

          {!b2bResult && !b2bError && !b2bRunning && (
            <div style={{ color: mutedText, lineHeight: 1.45 }}>
              Compares Model-in-the-Loop (MiL) simulation against generated C99 Software-in-the-Loop (SiL) execution
              under ISO 26262 ASIL D / TCL1 tolerance bounds.
            </div>
          )}

          {b2bError && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                background: "rgba(245, 158, 11, 0.12)",
                border: "1px solid rgba(245, 158, 11, 0.35)",
                color: isDark ? "#fcd34d" : "#92400e",
                fontSize: "11.5px",
                lineHeight: 1.45,
              }}
            >
              <div>{b2bError}</div>
              {/gcc|spawn|compiler|enoent|child_process/i.test(b2bError) && (
                <div style={{ marginTop: "4px", opacity: 0.9 }}>
                  Note: C99 SiL compilation requires a native compiler toolchain (available in VS Code Desktop IDE, CLI,
                  or Cloud LSP worker).
                </div>
              )}
            </div>
          )}

          {b2bResult && !b2bError && (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
                gap: "8px",
                fontSize: "11.5px",
              }}
            >
              <div style={{ padding: "6px 8px", borderRadius: "6px", border: `1px solid ${borderCol}` }}>
                <div style={{ fontSize: "10px", textTransform: "uppercase", color: mutedText }}>Max Discrepancy</div>
                <div style={{ fontWeight: 700, fontFamily: "monospace" }}>
                  {formatSci(b2bResult.maxDiscrepancy ?? b2bResult.maxDifference)} (tol{" "}
                  {formatSci(b2bResult.tolerance ?? 1e-4)})
                </div>
              </div>
              <div style={{ padding: "6px 8px", borderRadius: "6px", border: `1px solid ${borderCol}` }}>
                <div style={{ fontSize: "10px", textTransform: "uppercase", color: mutedText }}>Worst Variable</div>
                <div style={{ fontWeight: 700, fontFamily: "monospace" }}>
                  {b2bResult.worstVariable ?? b2bResult.worstDivergingVariable ?? "none"}
                </div>
              </div>
              {b2bResult.sha256CSource && (
                <div
                  style={{
                    gridColumn: "1 / -1",
                    padding: "6px 8px",
                    borderRadius: "6px",
                    border: `1px solid ${borderCol}`,
                    fontFamily: "monospace",
                    fontSize: "11px",
                    color: mutedText,
                  }}
                >
                  C99 SHA-256: <span style={{ color: headingText }}>{b2bResult.sha256CSource}</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {!supportsProjection && !supportsB2B && (
        <div
          style={{
            background: cardBg,
            border: `1px solid ${borderCol}`,
            borderRadius: "8px",
            padding: "14px",
            color: mutedText,
            lineHeight: 1.5,
          }}
        >
          Projection Parity and ISO 26262 B2B Equivalence are available for PSS/E (<code>.raw</code>/<code>.dyr</code>),
          CGMES, PowerFactory (<code>.dgs</code>), and Modelica (<code>.mo</code>) projects.
        </div>
      )}
    </div>
  );
};
