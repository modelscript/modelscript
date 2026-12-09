// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EnsembleResult } from "@modelscript/simulate";
import type {
  ChartVerificationLimit,
  CursorState,
  EnsembleDisplayMode,
  IndexedDataset,
  ViewportRange,
} from "@modelscript/simulate/charts";
import React, { useCallback, useMemo } from "react";
import { CartesianGrid, Line, LineChart, ReferenceLine, Tooltip, XAxis, YAxis } from "recharts";
import { IndexedCanvasPlot } from "../../../internal/IndexedCanvasPlot";
import { CustomInspectionTooltip } from "./CustomInspectionTooltip";
import { MeasuredResponsiveContainer } from "./MeasuredResponsiveContainer";

export interface TrajectoryChartProps {
  mergedChartData: Record<string, number | string>[];
  rawData?: Record<string, number | string>[] | undefined;
  xAxisVar: string;
  xAxisLabel?: string | undefined;
  isNormalized: boolean;
  isLogScale: boolean;
  colorMode: "light" | "dark";
  minMaxMap: Record<string, { min: number; max: number }>;
  isComparingBaseline: boolean;
  cursorMode: boolean;
  cursor1Time: number | null;
  cursor2Time: number | null;
  activeVariables: string[];
  selectedVariables: string[];
  sweepResults?: { value: number; y: number[][] }[] | null | undefined;
  ensembleResult?: EnsembleResult | null | undefined;
  ensembleDisplayMode?: EnsembleDisplayMode | undefined;
  syncedTime?: number | null | undefined;
  onSelectTime?: ((time: number) => void) | undefined;
  baselineData: Record<string, number | string>[] | null;
  pinnedRunLabels?: string[] | undefined;
  colors: string[];
  yDomainOverride?: [number | "auto", number | "auto"] | undefined;
  renderEngine?: "auto" | "canvas" | "svg" | undefined;
  rightAxisVariables?: string[] | undefined;
  viewport?: ViewportRange | undefined;
  onViewportChange?: ((vp: ViewportRange) => void) | undefined;
  onCursorUpdate?: ((cursors: CursorState) => void) | undefined;
  onChartClick: (e: { activeLabel?: string | number | undefined } | null) => void;
}

const CHART_MARGIN = {
  top: 10,
  right: 30,
  left: 20,
  bottom: 35,
};
const X_DOMAIN: ["dataMin", "dataMax"] = ["dataMin", "dataMax"];
const Y_AUTO_DOMAIN: ["auto", "auto"] = ["auto", "auto"];
const Y_NORM_DOMAIN: [number, number] = [0, 100];
const Y_LOG_NORM_DOMAIN: [number, number] = [0.1, 100];
const INITIAL_CHART_DIMENSION = { width: 600, height: 360 };
const AXIS_TICK_STYLE = { fill: "var(--color-fg-muted, #8b949e)", fontSize: 11 };
const TOOLTIP_CURSOR_STYLE = {
  stroke: "var(--fgColor-accent, var(--ms-brand))",
  strokeWidth: 1.5,
  strokeDasharray: "3 3",
};
const LINE_ACTIVE_DOT = { r: 4 };
const BASELINE_ACTIVE_DOT = { r: 3 };
const C1_CURSOR_LABEL = { value: "C1", fill: "#06b6d4", fontSize: 11, position: "top" as const, fontWeight: 700 };
const C2_CURSOR_LABEL = { value: "C2", fill: "#ec4899", fontSize: 11, position: "top" as const, fontWeight: 700 };
const Y_LABEL_NORM = {
  value: "Normalized (0–100%)",
  angle: -90,
  position: "insideLeft" as const,
  offset: -5,
  fill: "var(--color-fg-muted, #8b949e)",
};
const Y_LABEL_LOG = {
  value: "Logarithmic Scale",
  angle: -90,
  position: "insideLeft" as const,
  offset: -5,
  fill: "var(--color-fg-muted, #8b949e)",
};
const DASH_PATTERNS = ["4 4", "2 2", "6 2", "8 3 2 3"] as const;

export const TrajectoryChart: React.FC<TrajectoryChartProps> = React.memo(
  ({
    mergedChartData,
    rawData,
    xAxisVar,
    xAxisLabel,
    isNormalized,
    isLogScale,
    yDomainOverride,
    renderEngine = "auto",
    rightAxisVariables,
    viewport,
    onViewportChange,
    onCursorUpdate,
    colorMode,
    minMaxMap,
    isComparingBaseline,
    cursorMode,
    cursor1Time,
    cursor2Time,
    activeVariables,
    selectedVariables,
    sweepResults,
    ensembleResult,
    ensembleDisplayMode = "bands",
    syncedTime,
    onSelectTime,
    baselineData,
    pinnedRunLabels,
    colors,
    onChartClick,
  }) => {
    const useCanvas =
      Boolean(ensembleResult) ||
      renderEngine === "canvas" ||
      (renderEngine !== "svg" &&
        (mergedChartData.length > 1500 ||
          (rightAxisVariables?.length ?? 0) > 0 ||
          (xAxisVar !== "time" && !sweepResults?.length)));

    const canvasDataKeys = useMemo(() => {
      const keys: string[] = [];
      const seriesColors: Record<string, string> = {};
      for (const v of activeVariables) {
        const baseColor = colors[Math.max(0, selectedVariables.indexOf(v)) % colors.length] ?? "#38bdf8";
        if (ensembleResult && ensembleDisplayMode !== "curves") {
          keys.push(v);
          seriesColors[v] = baseColor;
          if (ensembleResult.sampleTraces) {
            for (const tr of ensembleResult.sampleTraces) {
              if (!tr.isOutlier) continue;
              const oKey = `${v} [${tr.label}]`;
              keys.push(oKey);
              seriesColors[oKey] = "#ef4444";
            }
          }
        } else if (sweepResults && sweepResults.length > 0) {
          sweepResults.forEach((sweep, j) => {
            const key = `${v} (${sweep.value})`;
            keys.push(key);
            const varIdx = Math.max(0, selectedVariables.indexOf(v));
            seriesColors[key] = colors[(varIdx * sweepResults.length + j) % colors.length] ?? baseColor;
          });
        } else {
          keys.push(v);
          seriesColors[v] = baseColor;
          if (isComparingBaseline && (pinnedRunLabels?.length || baselineData)) {
            const labels = pinnedRunLabels?.length ? pinnedRunLabels : ["Baseline"];
            for (const lbl of labels) {
              const bKey = `${v} [${lbl}]`;
              keys.push(bKey);
              seriesColors[bKey] = baseColor;
            }
          }
        }
      }
      return { keys, seriesColors };
    }, [
      activeVariables,
      selectedVariables,
      colors,
      ensembleResult,
      ensembleDisplayMode,
      sweepResults,
      isComparingBaseline,
      pinnedRunLabels,
      baselineData,
    ]);

    const canvasDataset = useMemo<IndexedDataset | null>(() => {
      if (!useCanvas) return null;

      if (ensembleResult && ensembleResult.t.length > 0 && xAxisVar === "time") {
        const xVals = [...ensembleResult.t];
        const series: Array<{ name: string; values: number[] }> = [];
        for (const v of activeVariables) {
          const nomVals = ensembleResult.nominal[v];
          if (nomVals) {
            series.push({ name: v, values: [...nomVals] });
          }
          if (ensembleResult.sampleTraces) {
            for (const tr of ensembleResult.sampleTraces) {
              if (ensembleDisplayMode !== "curves" && !tr.isOutlier) continue;
              const trVals = tr.values[v];
              if (trVals) {
                const key = `${v} [${tr.label}]`;
                series.push({ name: key, values: [...trVals] });
              }
            }
          }
        }
        return {
          sourceFormat: "simulation",
          indexAxis: { key: "time", label: "time", unit: "s", inverted: false },
          indexValues: xVals,
          series,
        };
      }

      if (mergedChartData.length === 0) return null;
      const xVals = new Array<number>(mergedChartData.length);
      const seriesValues = canvasDataKeys.keys.map(() => new Array<number>(mergedChartData.length));
      const includeXVarSeries = xAxisVar !== "time" && !canvasDataKeys.keys.includes(xAxisVar);
      const xSeriesVals = includeXVarSeries ? new Array<number>(mergedChartData.length) : null;

      for (let i = 0; i < mergedChartData.length; i++) {
        const row = mergedChartData[i]!;
        const tx = Number(row["time"] ?? row[xAxisVar] ?? i);
        xVals[i] = Number.isFinite(tx) ? tx : i;
        if (xSeriesVals) {
          const xv = Number(row[xAxisVar]);
          xSeriesVals[i] = Number.isFinite(xv) ? xv : NaN;
        }
        for (let k = 0; k < canvasDataKeys.keys.length; k++) {
          const val = Number(row[canvasDataKeys.keys[k]!]);
          seriesValues[k]![i] = Number.isFinite(val) ? val : NaN;
        }
      }

      const series = canvasDataKeys.keys.map((name, idx) => ({
        name,
        values: seriesValues[idx]!,
      }));
      if (xSeriesVals) {
        series.push({ name: xAxisVar, values: xSeriesVals });
      }
      return {
        sourceFormat: "simulation",
        indexAxis: { key: "time", label: "time", unit: "s", inverted: false },
        indexValues: xVals,
        series,
      };
    }, [
      useCanvas,
      ensembleResult,
      ensembleDisplayMode,
      activeVariables,
      mergedChartData,
      canvasDataKeys.keys,
      xAxisVar,
    ]);

    const ensembleOverlayProps = useMemo(() => {
      if (!ensembleResult) return undefined;
      const verificationLimits: ChartVerificationLimit[] = (ensembleResult.breaches ?? []).map((b) => ({
        variable: b.variable,
        value: b.limit,
        label: `${b.direction === "min" ? "min" : "max"}: ${Number(b.limit.toPrecision(4))}`,
        violated: true,
        direction: b.direction,
      }));

      let marginalSamplesAtCursor: Record<string, number[]> | undefined;
      if (
        ensembleResult.mode === "monte-carlo" &&
        cursorMode &&
        cursor1Time !== null &&
        ensembleResult.sampleTraces &&
        ensembleResult.t.length > 0
      ) {
        let bestIdx = 0;
        let bestDt = Infinity;
        for (let i = 0; i < ensembleResult.t.length; i++) {
          const dt = Math.abs(ensembleResult.t[i]! - cursor1Time);
          if (dt < bestDt) {
            bestDt = dt;
            bestIdx = i;
          }
        }
        marginalSamplesAtCursor = {};
        for (const v of activeVariables) {
          const vals: number[] = [];
          for (const tr of ensembleResult.sampleTraces) {
            const val = tr.values[v]?.[bestIdx];
            if (typeof val === "number" && Number.isFinite(val)) vals.push(val);
          }
          if (vals.length >= 4) marginalSamplesAtCursor[v] = vals;
        }
      }

      return {
        bands: ensembleDisplayMode === "curves" ? undefined : ensembleResult.bands,
        densityGrids: ensembleDisplayMode === "density" ? ensembleResult.densityGrids : undefined,
        verificationLimits,
        ensembleDisplayMode,
        cursorTime: syncedTime ?? undefined,
        marginalSamplesAtCursor,
      };
    }, [ensembleResult, ensembleDisplayMode, syncedTime, cursorMode, cursor1Time, activeVariables]);

    const handleCanvasCursorWithSync = useCallback(
      (cursors: CursorState) => {
        onCursorUpdate?.(cursors);
        if (typeof cursors.c1 === "number" && Number.isFinite(cursors.c1)) {
          onSelectTime?.(cursors.c1);
        }
      },
      [onCursorUpdate, onSelectTime],
    );

    const explicitYRange = useMemo<[number, number] | undefined>(() => {
      if (yDomainOverride && typeof yDomainOverride[0] === "number" && typeof yDomainOverride[1] === "number") {
        return [yDomainOverride[0], yDomainOverride[1]];
      }
      return undefined;
    }, [yDomainOverride]);

    const displayData = React.useMemo(() => {
      if (useCanvas) return [];
      const MAX_POINTS = 1500;
      let src = mergedChartData;
      if (src.length > MAX_POINTS) {
        if (xAxisVar !== "time") {
          const stride = Math.ceil(src.length / MAX_POINTS);
          src = src.filter((_, i) => i === 0 || i === src.length - 1 || i % stride === 0);
        } else {
          const varsToTrack = activeVariables.length > 0 ? activeVariables : [];
          const buckets = Math.floor(MAX_POINTS / 2);
          const bucketSize = src.length / buckets;
          const out: Record<string, number | string>[] = [src[0]!];
          for (let b = 0; b < buckets; b++) {
            const s = Math.floor(b * bucketSize);
            const e = Math.min(src.length, Math.floor((b + 1) * bucketSize));
            if (s >= e) continue;
            let minIdx = s;
            let maxIdx = s;
            if (varsToTrack.length > 0) {
              let maxAbsScore = -Infinity;
              let minSigned = Infinity;
              for (let i = s; i < e; i++) {
                let rowMin = Infinity;
                let rowMax = -Infinity;
                for (let vi = 0; vi < varsToTrack.length; vi++) {
                  const v = Number(src[i]?.[varsToTrack[vi]!]);
                  if (Number.isFinite(v)) {
                    if (v < rowMin) rowMin = v;
                    if (v > rowMax) rowMax = v;
                  }
                }
                if (rowMin < minSigned) {
                  minSigned = rowMin;
                  minIdx = i;
                }
                if (rowMax > maxAbsScore) {
                  maxAbsScore = rowMax;
                  maxIdx = i;
                }
              }
            }
            const firstIdx = Math.min(minIdx, maxIdx);
            const secondIdx = Math.max(minIdx, maxIdx);
            if (out[out.length - 1] !== src[firstIdx]) out.push(src[firstIdx]!);
            if (secondIdx !== firstIdx && out[out.length - 1] !== src[secondIdx]) out.push(src[secondIdx]!);
          }
          const last = src[src.length - 1]!;
          if (out[out.length - 1] !== last) out.push(last);
          src = out;
        }
      }
      // Replace NaN/±Infinity (e.g. diverged runs) with null: non-finite values break recharts' axis domains
      // and can trigger an infinite update loop.
      return src.map((row) => {
        let clean: Record<string, number | string | null> | null = null;
        for (const k in row) {
          const v = row[k];
          if (typeof v === "number" && !Number.isFinite(v)) {
            clean ??= { ...row };
            clean[k] = null;
          }
        }
        return (clean ?? row) as typeof row;
      });
    }, [useCanvas, mergedChartData, activeVariables, xAxisVar]);

    const xAxisTickFormatter = useCallback(
      (val: unknown) => {
        if (typeof val !== "number") return String(val);
        if (xAxisVar === "time" && xAxisLabel?.toLowerCase().includes("freq")) {
          if (val >= 1e9) return `${(val / 1e9).toFixed(1)}G`;
          if (val >= 1e6) return `${(val / 1e6).toFixed(0)}M`;
          if (val >= 1e3) return `${(val / 1e3).toFixed(0)}k`;
          return `${val.toFixed(0)}`;
        }
        if (Math.abs(val) > 0 && Math.abs(val) < 1e-3) return val.toExponential(1);
        return val.toFixed(2);
      },
      [xAxisVar, xAxisLabel],
    );

    const yAxisTickFormatter = useCallback(
      (val: unknown) => {
        if (isNormalized) return `${val}%`;
        const num = Number(val);
        if (!Number.isFinite(num)) return String(val);
        if (num === 0) return "0";
        const abs = Math.abs(num);
        if (abs < 0.01 || abs >= 10000) return num.toExponential(1);
        return num.toFixed(2);
      },
      [isNormalized],
    );

    const xAxisLabelConfig = useMemo(
      () => ({
        value: xAxisVar === "time" ? (xAxisLabel ?? "time (s)") : xAxisVar,
        position: "insideBottom" as const,
        offset: -20,
        fill: "var(--color-fg-muted, #8b949e)",
      }),
      [xAxisVar, xAxisLabel],
    );

    const yAxisDomain = useMemo(
      () =>
        isLogScale
          ? isNormalized
            ? Y_LOG_NORM_DOMAIN
            : Y_AUTO_DOMAIN
          : isNormalized
            ? Y_NORM_DOMAIN
            : (yDomainOverride ?? Y_AUTO_DOMAIN),
      [isLogScale, isNormalized, yDomainOverride],
    );

    const tooltipContent = useMemo(
      () => (
        <CustomInspectionTooltip
          xAxisVar={xAxisVar}
          xAxisLabel={xAxisLabel}
          minMaxMap={minMaxMap}
          isNormalized={isNormalized}
          isComparingBaseline={isComparingBaseline}
          colorMode={colorMode}
          rawData={rawData}
        />
      ),
      [xAxisVar, xAxisLabel, minMaxMap, isNormalized, isComparingBaseline, colorMode, rawData],
    );

    if (useCanvas && canvasDataset) {
      const isCrossplot = xAxisVar !== "time" && !sweepResults?.length && canvasDataKeys.keys.length > 0;
      return (
        <div
          style={{ flex: 1, width: "100%", height: "100%", minHeight: 0, minWidth: 0, position: "relative" }}
          data-engine="canvas"
        >
          <div style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0 }}>
            <IndexedCanvasPlot
              dataset={canvasDataset}
              mode={isCrossplot ? "crossplot" : "overlay"}
              isDark={colorMode === "dark"}
              cursorMode={cursorMode}
              viewport={viewport}
              cursors={cursorMode ? { c1: cursor1Time, c2: cursor2Time } : undefined}
              onViewportChange={onViewportChange}
              onCursorUpdate={handleCanvasCursorWithSync}
              overlay={{
                visibleSeries: canvasDataset.series.map((s) => s.name),
                normalize: isNormalized,
                logScale: isLogScale,
                rightAxisSeries: rightAxisVariables,
                yRange: explicitYRange,
                seriesColors: canvasDataKeys.seriesColors,
                yTitle: isNormalized ? "Normalized (0-100%)" : undefined,
                rightYTitle: rightAxisVariables?.length ? rightAxisVariables.slice(0, 2).join(", ") : undefined,
                ...ensembleOverlayProps,
              }}
              crossplot={
                isCrossplot
                  ? { xSeries: xAxisVar, ySeries: canvasDataKeys.keys[0]!, pointRadius: 2.0, showRegression: false }
                  : undefined
              }
            />
          </div>
        </div>
      );
    }

    return (
      <div
        style={{ flex: 1, width: "100%", height: "100%", minHeight: 0, minWidth: 0, position: "relative" }}
        data-engine="svg"
      >
        <div style={{ position: "absolute", top: 0, bottom: 0, left: 0, right: 0 }}>
          <MeasuredResponsiveContainer initialDimension={INITIAL_CHART_DIMENSION}>
            <LineChart data={displayData} onClick={onChartClick} margin={CHART_MARGIN}>
              <CartesianGrid
                strokeDasharray="3 3"
                stroke={
                  colorMode === "dark" ? "var(--color-border-muted, #30363d)" : "var(--color-border-default, #e1e4e8)"
                }
                opacity={0.6}
              />
              <XAxis
                dataKey={xAxisVar}
                type="number"
                domain={X_DOMAIN}
                stroke="var(--color-fg-muted, #8b949e)"
                tick={AXIS_TICK_STYLE}
                tickFormatter={xAxisTickFormatter}
                label={xAxisLabelConfig}
              />
              <YAxis
                scale={isLogScale ? "log" : "auto"}
                domain={yAxisDomain}
                allowDataOverflow={isLogScale || Boolean(yDomainOverride) ? true : undefined}
                stroke="var(--color-fg-muted, #8b949e)"
                tick={AXIS_TICK_STYLE}
                tickFormatter={yAxisTickFormatter}
                label={isNormalized ? Y_LABEL_NORM : isLogScale ? Y_LABEL_LOG : undefined}
              />
              <Tooltip cursor={TOOLTIP_CURSOR_STYLE} content={tooltipContent} />

              {/* Interactive Dual Cursors */}
              {cursorMode && xAxisVar === "time" && cursor1Time !== null && (
                <ReferenceLine
                  x={cursor1Time}
                  stroke="#06b6d4"
                  strokeWidth={2}
                  strokeDasharray="4 4"
                  label={C1_CURSOR_LABEL}
                />
              )}
              {cursorMode && xAxisVar === "time" && cursor2Time !== null && (
                <ReferenceLine
                  x={cursor2Time}
                  stroke="#ec4899"
                  strokeWidth={2}
                  strokeDasharray="4 4"
                  label={C2_CURSOR_LABEL}
                />
              )}

              {activeVariables.flatMap((v) => {
                if (sweepResults && sweepResults.length > 0) {
                  return sweepResults.map((sweep, j) => {
                    const key = `${v} (${sweep.value})`;
                    const varIdx = Math.max(0, selectedVariables.indexOf(v));
                    const colorIdx = (varIdx * sweepResults.length + j) % colors.length;
                    return (
                      <Line
                        key={key}
                        type="linear"
                        dataKey={key}
                        name={key}
                        stroke={colors[colorIdx]}
                        strokeWidth={1.5}
                        dot={false}
                        activeDot={LINE_ACTIVE_DOT}
                        isAnimationActive={false}
                      />
                    );
                  });
                }
                const lines = [
                  <Line
                    key={v}
                    type="linear"
                    dataKey={v}
                    name={v}
                    stroke={colors[selectedVariables.indexOf(v) % colors.length]}
                    strokeWidth={1.5}
                    dot={false}
                    activeDot={LINE_ACTIVE_DOT}
                    isAnimationActive={false}
                  />,
                ];
                if (isComparingBaseline && (pinnedRunLabels?.length || baselineData)) {
                  const labels = pinnedRunLabels?.length ? pinnedRunLabels : ["Baseline"];
                  labels.forEach((lbl, rIdx) => {
                    const bKey = `${v} [${lbl}]`;
                    lines.push(
                      <Line
                        key={bKey}
                        type="linear"
                        dataKey={bKey}
                        name={bKey}
                        stroke={colors[selectedVariables.indexOf(v) % colors.length]}
                        strokeWidth={1.5}
                        strokeDasharray={DASH_PATTERNS[rIdx % DASH_PATTERNS.length]}
                        strokeOpacity={Math.max(0.3, 0.6 - rIdx * 0.1)}
                        dot={false}
                        activeDot={BASELINE_ACTIVE_DOT}
                        isAnimationActive={false}
                      />,
                    );
                  });
                }
                return lines;
              })}
            </LineChart>
          </MeasuredResponsiveContainer>
        </div>
      </div>
    );
  },
);
