// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  PanelButton,
  PanelDataGrid,
  PanelKpiStrip,
  PanelShell,
  PanelSvgStage,
  PanelTabBar,
  PanelToolbar,
  type LanguagePanelProps,
  type PanelDataGridColumn,
  type PanelKpiItem,
  type PanelSvgEntitySelection,
} from "@modelscript/design-tokens/panel";
import { renderPsseSvg, type PsseCaseLike, type PssePowerFlowOverlay } from "@modelscript/diagram/psse-diagram-builder";
import React, { useEffect, useMemo, useState } from "react";
import { lintPsse } from "../lints/index.js";
import { parseDyr } from "../parser/dyr-parser.js";
import { parseRaw } from "../parser/raw-parser.js";
import { ensurePsseWasmParser, isPsseWasmParserReady } from "../parser/wasm-loader.js";
import { projectPsseToOpenIpsl, psseToModelica } from "../projections/psse-to-modelica.js";
import {
  analyzeN1Contingencies,
  calculateShortCircuit,
  formatPowerFlowReport,
  simulatePsseTransient,
  solvePowerFlow,
  type N1ContingencyAnalysisResult,
  type N1ContingencyCaseResult,
  type PowerFlowSolution,
  type PsseTransientResult,
} from "../solver/ac-powerflow.js";
import { evaluateBreakerDuty } from "../solver/breaker-duty.js";
import { solveContinuationPowerFlow } from "../solver/continuation-powerflow.js";
import { calculateGic } from "../solver/gic-solver.js";
import { solveHelmPowerFlow } from "../solver/helm-powerflow.js";
import { analyzeSmallSignalStability } from "../solver/small-signal.js";
import { analyzeN11Contingencies } from "../solver/transfer-capability.js";
import type { PsseCase } from "../types.js";

type PsseBus = PsseCase["buses"] extends Map<number, infer V> ? V : never;
type PsseGenerator = PsseCase["generators"][number];

type PsseTabId = "sld" | "buses" | "branches" | "generators" | "studies" | "dynamics" | "report";
type PsseStudyKind = "accc" | "ascc" | "cpf" | "small_signal" | "gic" | "breaker_duty" | "n11" | "helm";

const PLOT_PALETTE = ["#38bdf8", "#4ade80", "#fbbf24", "#f87171", "#c084fc", "#fb923c", "#2dd4bf", "#f472b6"];

function applyContingencyOutage(baseCase: PsseCase, c: N1ContingencyCaseResult): PsseCase {
  const cloned: PsseCase = {
    ...baseCase,
    branches: baseCase.branches.map((br) => ({ ...br })),
    transformers: baseCase.transformers.map((xf) => ({ ...xf })),
    generators: baseCase.generators.map((g) => ({ ...g })),
  };
  const id = c.contingencyId;
  if (id.startsWith("BR_")) {
    const parts = id.slice(3).split("_");
    const fromBus = Number(parts[0]);
    const toBus = Number(parts[1]);
    const ckt = parts.slice(2).join("_").trim() || "1";
    for (const br of cloned.branches) {
      if (
        ((br.i === fromBus && Math.abs(br.j) === toBus) || (br.i === toBus && Math.abs(br.j) === fromBus)) &&
        (br.ckt.trim() || "1") === ckt
      ) {
        br.st = 0;
      }
    }
  } else if (id.startsWith("XF_")) {
    const parts = id.slice(3).split("_");
    const fromBus = Number(parts[0]);
    const toBus = Number(parts[1]);
    const ckt = parts.slice(2).join("_").trim() || "1";
    for (const xf of cloned.transformers) {
      if (
        ((xf.i === fromBus && xf.j === toBus) || (xf.i === toBus && xf.j === fromBus)) &&
        (xf.ckt.trim() || "1") === ckt
      ) {
        xf.stat = 0;
      }
    }
  } else if (id.startsWith("GEN_") || id.startsWith("G_")) {
    const parts = id.replace(/^GEN_|^G_/, "").split("_");
    const busNum = Number(parts[0]);
    const genId = parts.slice(1).join("_").trim() || "1";
    for (const g of cloned.generators) {
      if (g.i === busNum && (g.id.trim() || "1") === genId) {
        g.stat = 0;
      }
    }
  }
  return cloned;
}

interface TransientChartProps {
  title: string;
  unit: string;
  times: number[];
  series: Array<{ label: string; values: number[] }>;
  thresholds?: Array<{ value: number; label: string; color: string; dashed?: boolean }>;
  faultWindow?: { start: number; clear: number };
}

const TransientChartSvg: React.FC<TransientChartProps> = ({
  title,
  unit,
  times,
  series,
  thresholds = [],
  faultWindow,
}) => {
  if (times.length < 2 || series.length === 0) return null;
  const W = 540;
  const H = 200;
  const padL = 52;
  const padR = 14;
  const padT = 16;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const tMin = times[0]!;
  const tMax = Math.max(tMin + 1e-6, times[times.length - 1]!);
  let yMin = Infinity;
  let yMax = -Infinity;
  for (const s of series) {
    for (const v of s.values) {
      if (!Number.isFinite(v)) continue;
      if (v < yMin) yMin = v;
      if (v > yMax) yMax = v;
    }
  }
  for (const th of thresholds) {
    if (th.value < yMin) yMin = th.value;
    if (th.value > yMax) yMax = th.value;
  }
  if (!Number.isFinite(yMin) || !Number.isFinite(yMax)) return null;
  const rawSpan = yMax - yMin;
  const padY = rawSpan < 1e-4 ? 0.5 : rawSpan * 0.12;
  yMin -= padY;
  yMax += padY;
  const ySpan = Math.max(1e-6, yMax - yMin);

  const toX = (t: number) => padL + ((t - tMin) / (tMax - tMin)) * plotW;
  const toY = (v: number) => padT + ((yMax - v) / ySpan) * plotH;
  const stride = Math.max(1, Math.floor(times.length / 240));

  return (
    <div
      style={{
        padding: "10px 12px",
        borderRadius: "8px",
        border: "1px solid var(--ms-border)",
        background: "var(--ms-bg-alt)",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "12px" }}>
        <span style={{ fontWeight: 600, color: "var(--ms-text-heading)" }}>{title}</span>
        <span style={{ fontSize: "11px", color: "var(--ms-text-2)", fontFamily: "var(--ms-font-mono)" }}>{unit}</span>
      </div>
      <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ display: "block", maxHeight: "220px" }}>
        {faultWindow && (
          <rect
            x={toX(faultWindow.start).toFixed(1)}
            y={padT}
            width={Math.max(2, toX(faultWindow.clear) - toX(faultWindow.start)).toFixed(1)}
            height={plotH}
            fill="rgba(239, 68, 68, 0.16)"
          />
        )}
        {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
          const val = yMax - frac * ySpan;
          const y = padT + frac * plotH;
          return (
            <g key={frac}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--ms-border)" strokeWidth="0.7" opacity="0.6" />
              <text
                x={padL - 6}
                y={y + 3}
                textAnchor="end"
                fill="var(--ms-text-2)"
                fontSize="9.5"
                fontFamily="var(--ms-font-mono)"
              >
                {Math.abs(val) >= 100 ? val.toFixed(1) : val.toFixed(2)}
              </text>
            </g>
          );
        })}
        {thresholds.map((th) => {
          const y = toY(th.value);
          return (
            <g key={th.label}>
              <line
                x1={padL}
                y1={y}
                x2={W - padR}
                y2={y}
                stroke={th.color}
                strokeWidth="1.1"
                strokeDasharray={th.dashed ? "4 3" : undefined}
                opacity="0.85"
              />
              <text x={W - padR - 4} y={y - 3} textAnchor="end" fill={th.color} fontSize="9" fontWeight="600">
                {th.label}
              </text>
            </g>
          );
        })}
        {series.map((s, sIdx) => {
          const pts: string[] = [];
          for (let i = 0; i < times.length; i += stride) {
            const v = s.values[i];
            if (v !== undefined && Number.isFinite(v)) {
              pts.push(`${toX(times[i]!).toFixed(1)},${toY(v).toFixed(1)}`);
            }
          }
          if ((times.length - 1) % stride !== 0) {
            const last = times.length - 1;
            const v = s.values[last];
            if (v !== undefined && Number.isFinite(v)) {
              pts.push(`${toX(times[last]!).toFixed(1)},${toY(v).toFixed(1)}`);
            }
          }
          return (
            <polyline
              key={s.label}
              fill="none"
              stroke={PLOT_PALETTE[sIdx % PLOT_PALETTE.length]}
              strokeWidth="1.7"
              points={pts.join(" ")}
            />
          );
        })}
        {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
          const t = tMin + frac * (tMax - tMin);
          const x = toX(t);
          return (
            <text
              key={frac}
              x={x}
              y={H - 6}
              textAnchor="middle"
              fill="var(--ms-text-2)"
              fontSize="9.5"
              fontFamily="var(--ms-font-mono)"
            >
              {t.toFixed(1)}s
            </text>
          );
        })}
      </svg>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 12px", fontSize: "10.5px" }}>
        {series.map((s, idx) => (
          <span
            key={s.label}
            style={{ display: "inline-flex", alignItems: "center", gap: "4px", color: "var(--ms-text-1)" }}
          >
            <span
              style={{
                width: "9px",
                height: "3px",
                borderRadius: "2px",
                background: PLOT_PALETTE[idx % PLOT_PALETTE.length],
              }}
            />
            {s.label}
          </span>
        ))}
      </div>
    </div>
  );
};

interface BranchOrXfmrRow {
  key: string;
  kind: "Line" | "2W Xfmr" | "3W Xfmr";
  from: number;
  to: number;
  ckt: string;
  r: number;
  x: number;
  rateA: number;
  tapOrPhase: string;
  loadingPct?: number | undefined;
  pFromMw?: number | undefined;
  qFromMvar?: number | undefined;
  line?: number | undefined;
}

const BUS_TYPE_LABEL: Record<number, string> = {
  1: "PQ",
  2: "PV",
  3: "Slack",
  4: "Isolated",
};

export const PssePanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  projectFiles,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const isInspectorMode = mode === "inspector";
  const [activeTab, setActiveTab] = useState<PsseTabId>(() => (isInspectorMode ? "buses" : "sld"));
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"light" | "dark" | null>(null);
  const [layoutModeOverride, setLayoutModeOverride] = useState<"auto" | "geographic" | null>(null);
  const [showVoltageHeatmap, setShowVoltageHeatmap] = useState<boolean>(true);
  const [animateFlows, setAnimateFlows] = useState<boolean>(true);
  const [algorithm, setAlgorithm] = useState<"newton_raphson" | "fast_decoupled">("newton_raphson");
  const [selectedEntity, setSelectedEntity] = useState<PanelSvgEntitySelection | null>(null);
  const [parserReady, setParserReady] = useState<boolean>(() => isPsseWasmParserReady());
  const [parserLoadError, setParserLoadError] = useState<string | undefined>(undefined);
  const [studyKind, setStudyKind] = useState<PsseStudyKind>("accc");
  const [studyOutput, setStudyOutput] = useState<{ kind: PsseStudyKind; summary: string; details: string } | null>(
    null,
  );
  const [acccResult, setAcccResult] = useState<N1ContingencyAnalysisResult | null>(null);
  const [contingencyPreview, setContingencyPreview] = useState<{
    id: string;
    description: string;
    severity: string;
    parsedCase: PsseCase;
    pf: PowerFlowSolution | null;
  } | null>(null);
  const [studyError, setStudyError] = useState<string | null>(null);
  const [manualPfCode, setManualPfCode] = useState<string | null>(null);
  const [faultBusOverride, setFaultBusOverride] = useState<number | null>(null);
  const [faultDurationMs, setFaultDurationMs] = useState<number>(120);
  const [stopTimeSec, setStopTimeSec] = useState<number>(10);
  const [transientResult, setTransientResult] = useState<PsseTransientResult | null>(null);
  const [transientError, setTransientError] = useState<string | null>(null);

  const canvasTheme = canvasThemeOverride ?? colorMode;

  useEffect(() => {
    if (parserReady) return;
    let cancelled = false;
    void ensurePsseWasmParser()
      .then(() => {
        if (!cancelled) {
          setParserLoadError(undefined);
          setParserReady(true);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setParserLoadError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [parserReady]);

  const companionDyr = useMemo(() => {
    if (!projectFiles) return null;
    for (const [fname, content] of Object.entries(projectFiles)) {
      if (fname.toLowerCase().endsWith(".dyr") && typeof content === "string" && content.trim().length > 0) {
        return { filename: fname, content };
      }
    }
    return null;
  }, [projectFiles]);

  useEffect(() => {
    setContingencyPreview(null);
    setAcccResult(null);
    setTransientResult(null);
    setTransientError(null);
  }, [code, companionDyr?.content]);

  const computed = useMemo(() => {
    if (!code.trim()) {
      return {
        parsed: null as PsseCase | null,
        pf: null as ReturnType<typeof solvePowerFlow> | null,
        pfError: undefined as string | undefined,
        lints: [] as ReturnType<typeof lintPsse>,
        parseError: undefined as string | undefined,
        loading: false,
      };
    }
    if (!parserReady) {
      return {
        parsed: null as PsseCase | null,
        pf: null as ReturnType<typeof solvePowerFlow> | null,
        pfError: undefined as string | undefined,
        lints: [] as ReturnType<typeof lintPsse>,
        parseError: parserLoadError,
        loading: !parserLoadError,
      };
    }
    try {
      const parsed = parseRaw(code);
      if (companionDyr) {
        try {
          parsed.dyr = parseDyr(companionDyr.content);
        } catch {
          // Ignore malformed companion .dyr so steady-state .raw views keep working
        }
      }
      let pf: ReturnType<typeof solvePowerFlow> | null = null;
      let pfError: string | undefined;
      const shouldSolvePf = parsed.buses.size <= 500 || manualPfCode === code;
      if (shouldSolvePf) {
        try {
          pf = solvePowerFlow(parsed, { algorithm, maxIterations: 40 });
        } catch (err) {
          pf = null;
          pfError = err instanceof Error ? err.message : String(err);
        }
      }
      const lints = lintPsse(parsed);
      return { parsed, pf, pfError, lints, parseError: undefined, loading: false, pfDeferred: !shouldSolvePf };
    } catch (err) {
      return {
        parsed: null,
        pf: null,
        pfError: undefined,
        lints: [],
        parseError: err instanceof Error ? err.message : String(err),
        loading: false,
        pfDeferred: false,
      };
    }
  }, [code, companionDyr, parserReady, parserLoadError, algorithm, manualPfCode]);

  const title = (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) || "PSS/E Power Flow Grid";

  const hasGeographicCoords = useMemo(
    () => Boolean(computed.parsed?.substations?.some((s) => Boolean(s.lati || s.long))),
    [computed.parsed],
  );
  const layoutMode: "auto" | "geographic" = layoutModeOverride ?? (hasGeographicCoords ? "geographic" : "auto");

  const sldSvg = useMemo(() => {
    const activeCase = contingencyPreview?.parsedCase ?? computed.parsed;
    const activePf = contingencyPreview ? contingencyPreview.pf : computed.pf;
    if (!activeCase) return "";
    try {
      const overlay = activePf as unknown as PssePowerFlowOverlay | undefined;
      return renderPsseSvg(activeCase as unknown as PsseCaseLike, overlay, {
        theme: canvasTheme,
        layoutMode,
        showVoltageHeatmap,
        voltageContourStyle: "contour",
        animateFlows,
        showBreakers: true,
        showLoadingPies: true,
        showLegend: false,
      });
    } catch {
      return "";
    }
  }, [computed.parsed, computed.pf, contingencyPreview, canvasTheme, layoutMode, showVoltageHeatmap, animateFlows]);

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const buses = computed.parsed?.buses?.size ?? 0;
    const gens = computed.parsed?.generators?.length ?? 0;
    const branches = (computed.parsed?.branches?.length ?? 0) + (computed.parsed?.transformers?.length ?? 0);
    const converged = computed.pf?.converged;
    const totalLoadMw = computed.parsed?.loads?.reduce((acc, l) => acc + (l.pl ?? 0), 0) ?? 0;
    return [
      { label: "Buses", value: buses, tone: "info" },
      { label: "Branches", value: branches },
      { label: "Generators", value: gens },
      { label: "Total Load", value: totalLoadMw.toFixed(1), unit: "MW" },
      {
        label: "AC Power Flow",
        value: converged === undefined ? "N/A" : converged ? `OK (${computed.pf?.iterations ?? 0} it)` : "DIVERGED",
        tone: converged === undefined ? "neutral" : converged ? "success" : "danger",
      },
    ];
  }, [computed.parsed, computed.pf]);

  const busVoltageMap = useMemo(() => {
    const map = new Map<number, { vm: number; va: number }>();
    if (computed.pf?.buses) {
      for (const b of computed.pf.buses) {
        map.set(b.busNumber, { vm: b.vm, va: b.va });
      }
    }
    return map;
  }, [computed.pf]);

  const branchFlowMap = useMemo(() => {
    const map = new Map<string, { pFrom: number; qFrom: number; loadingPct?: number | undefined }>();
    if (computed.pf?.branches) {
      for (const br of computed.pf.branches) {
        const key = `${br.fromBus}_${br.toBus}_${(br.ckt ?? "1").trim()}`;
        map.set(key, {
          pFrom: br.pFromMw ?? 0,
          qFrom: br.qFromMvar ?? 0,
          loadingPct: br.loadingPercent,
        });
      }
    }
    return map;
  }, [computed.pf]);

  const busRows = useMemo<PsseBus[]>(
    () => (computed.parsed ? Array.from(computed.parsed.buses.values()) : []),
    [computed.parsed],
  );

  const branchAndXfmrRows = useMemo<BranchOrXfmrRow[]>(() => {
    if (!computed.parsed) return [];
    const rows: BranchOrXfmrRow[] = [];
    for (let idx = 0; idx < (computed.parsed.branches ?? []).length; idx++) {
      const br = computed.parsed.branches[idx]!;
      const ckt = String(br.ckt ?? "1").trim();
      const flow = branchFlowMap.get(`${br.i}_${br.j}_${ckt}`) ?? branchFlowMap.get(`${br.j}_${br.i}_${ckt}`);
      rows.push({
        key: `br-${br.i}-${br.j}-${ckt}-${idx}`,
        kind: "Line",
        from: br.i,
        to: br.j,
        ckt,
        r: br.r,
        x: br.x,
        rateA: br.rateA,
        tapOrPhase: "—",
        loadingPct: flow?.loadingPct,
        pFromMw: flow?.pFrom,
        qFromMvar: flow?.qFrom,
        line: br.span?.line,
      });
    }
    for (let idx = 0; idx < (computed.parsed.transformers ?? []).length; idx++) {
      const xf = computed.parsed.transformers[idx]!;
      const ckt = String(xf.ckt ?? "1").trim();
      const is3W = Boolean(xf.k && xf.k !== 0);
      const flow = branchFlowMap.get(`${xf.i}_${xf.j}_${ckt}`) ?? branchFlowMap.get(`${xf.j}_${xf.i}_${ckt}`);
      const tapStr =
        xf.windv1 !== undefined && xf.windv1 !== 1
          ? `${xf.windv1.toFixed(3)} pu`
          : xf.ang1
            ? `${xf.ang1.toFixed(1)}°`
            : "1.000 pu";
      rows.push({
        key: `xf-${xf.i}-${xf.j}-${xf.k ?? 0}-${ckt}-${idx}`,
        kind: is3W ? "3W Xfmr" : "2W Xfmr",
        from: xf.i,
        to: xf.j,
        ckt,
        r: xf.r12 ?? 0,
        x: xf.x12 ?? 0,
        rateA: xf.rata1 ?? 0,
        tapOrPhase: tapStr,
        loadingPct: flow?.loadingPct,
        pFromMw: flow?.pFrom,
        qFromMvar: flow?.qFrom,
        line: xf.span?.line,
      });
    }
    return rows;
  }, [computed.parsed, branchFlowMap]);

  const generatorRows = useMemo<PsseGenerator[]>(() => computed.parsed?.generators ?? [], [computed.parsed]);

  const busColumns = useMemo<PanelDataGridColumn<PsseBus>[]>(
    () => [
      { key: "i", label: "Bus #", mono: true, sortValue: (b) => b.i, render: (b) => b.i },
      { key: "name", label: "Name", sortValue: (b) => b.name ?? "", render: (b) => b.name || "—" },
      {
        key: "baseKv",
        label: "Base kV",
        align: "right",
        mono: true,
        sortValue: (b) => b.baseKv,
        render: (b) => b.baseKv.toFixed(1),
      },
      {
        key: "ide",
        label: "Type",
        sortValue: (b) => b.ide,
        render: (b) => BUS_TYPE_LABEL[b.ide] ?? String(b.ide),
      },
      {
        key: "vm",
        label: "|V| (p.u.)",
        align: "right",
        mono: true,
        sortValue: (b) => busVoltageMap.get(b.i)?.vm ?? b.vm ?? 1,
        render: (b) => {
          const vm = busVoltageMap.get(b.i)?.vm ?? b.vm ?? 1;
          const color =
            vm < 0.9 || vm > 1.1
              ? "var(--ms-danger)"
              : vm < 0.95 || vm > 1.05
                ? "var(--ms-warning)"
                : "var(--ms-text-1)";
          return <span style={{ color, fontWeight: 600 }}>{vm.toFixed(4)}</span>;
        },
      },
      {
        key: "va",
        label: "Angle (deg)",
        align: "right",
        mono: true,
        sortValue: (b) => busVoltageMap.get(b.i)?.va ?? b.va ?? 0,
        render: (b) => `${(busVoltageMap.get(b.i)?.va ?? b.va ?? 0).toFixed(2)}°`,
      },
    ],
    [busVoltageMap],
  );

  const branchColumns = useMemo<PanelDataGridColumn<BranchOrXfmrRow>[]>(
    () => [
      {
        key: "kind",
        label: "Type",
        sortValue: (r) => r.kind,
        render: (r) => (
          <span
            style={{
              fontSize: "10px",
              fontWeight: 600,
              padding: "1px 6px",
              borderRadius: "999px",
              background: r.kind === "Line" ? "var(--ms-status-info-bg)" : "var(--ms-status-warn-bg)",
              color: r.kind === "Line" ? "var(--ms-status-info-fg)" : "var(--ms-status-warn-fg)",
            }}
          >
            {r.kind}
          </span>
        ),
      },
      { key: "from", label: "From", mono: true, sortValue: (r) => r.from, render: (r) => r.from },
      { key: "to", label: "To", mono: true, sortValue: (r) => r.to, render: (r) => r.to },
      { key: "ckt", label: "Ckt", mono: true, sortValue: (r) => r.ckt, render: (r) => r.ckt },
      { key: "r", label: "R (p.u.)", align: "right", mono: true, sortValue: (r) => r.r, render: (r) => r.r.toFixed(5) },
      { key: "x", label: "X (p.u.)", align: "right", mono: true, sortValue: (r) => r.x, render: (r) => r.x.toFixed(5) },
      {
        key: "rateA",
        label: "Rate A (MVA)",
        align: "right",
        mono: true,
        sortValue: (r) => r.rateA,
        render: (r) => (r.rateA > 0 ? r.rateA.toFixed(1) : "—"),
      },
      {
        key: "pFrom",
        label: "P Flow (MW)",
        align: "right",
        mono: true,
        sortValue: (r) => r.pFromMw ?? 0,
        render: (r) => (r.pFromMw !== undefined ? r.pFromMw.toFixed(1) : "—"),
      },
      {
        key: "loadingPct",
        label: "Loading",
        align: "right",
        mono: true,
        sortValue: (r) => r.loadingPct ?? -1,
        render: (r) => {
          if (r.loadingPct === undefined) return "—";
          const color =
            r.loadingPct >= 100 ? "var(--ms-danger)" : r.loadingPct >= 80 ? "var(--ms-warning)" : "var(--ms-success)";
          return <span style={{ color, fontWeight: 600 }}>{r.loadingPct.toFixed(1)}%</span>;
        },
      },
      {
        key: "tapOrPhase",
        label: "Tap / Phase",
        align: "right",
        mono: true,
        sortValue: (r) => r.tapOrPhase,
        render: (r) => r.tapOrPhase,
      },
    ],
    [],
  );

  const generatorColumns = useMemo<PanelDataGridColumn<PsseGenerator>[]>(
    () => [
      { key: "i", label: "Bus", mono: true, sortValue: (g) => g.i, render: (g) => g.i },
      { key: "id", label: "ID", mono: true, sortValue: (g) => g.id, render: (g) => g.id },
      {
        key: "pg",
        label: "Pg (MW)",
        align: "right",
        mono: true,
        sortValue: (g) => g.pg,
        render: (g) => g.pg.toFixed(2),
      },
      {
        key: "qg",
        label: "Qg (MVAr)",
        align: "right",
        mono: true,
        sortValue: (g) => g.qg,
        render: (g) => g.qg.toFixed(2),
      },
      {
        key: "vs",
        label: "Vset (p.u.)",
        align: "right",
        mono: true,
        sortValue: (g) => g.vs,
        render: (g) => g.vs.toFixed(4),
      },
      {
        key: "stat",
        label: "Status",
        sortValue: (g) => g.stat,
        render: (g) => (
          <span
            style={{
              fontSize: "10px",
              fontWeight: 600,
              padding: "1px 6px",
              borderRadius: "999px",
              background: g.stat === 1 ? "var(--ms-status-pass-bg)" : "var(--ms-bg-soft)",
              color: g.stat === 1 ? "var(--ms-status-pass-fg)" : "var(--ms-text-2)",
            }}
          >
            {g.stat === 1 ? "IN" : "OUT"}
          </span>
        ),
      },
    ],
    [],
  );

  const handleToggleEdgeOutage = (fromBus: number, toBus: number, ckt: string, kind: "branch" | "transformer") => {
    if (!computed.parsed) return;
    const baseCase = contingencyPreview?.parsedCase ?? computed.parsed;
    const nextBranches = baseCase.branches.map((br) => {
      if (
        kind === "branch" &&
        ((br.i === fromBus && Math.abs(br.j) === toBus) || (br.i === toBus && Math.abs(br.j) === fromBus)) &&
        (br.ckt.trim() || "1") === ckt
      ) {
        return { ...br, st: br.st === 0 ? 1 : 0 };
      }
      return br;
    });
    const nextTransformers = baseCase.transformers.map((xf) => {
      if (
        kind === "transformer" &&
        ((xf.i === fromBus && xf.j === toBus) || (xf.i === toBus && xf.j === fromBus)) &&
        (xf.ckt.trim() || "1") === ckt
      ) {
        return { ...xf, stat: xf.stat === 0 ? 1 : 0 };
      }
      return xf;
    });

    const trippedLabels: string[] = [];
    for (let idx = 0; idx < nextBranches.length; idx++) {
      const orig = computed.parsed.branches[idx];
      const next = nextBranches[idx]!;
      if (orig && orig.st !== 0 && next.st === 0) {
        trippedLabels.push(`Line ${next.i}–${Math.abs(next.j)} #${next.ckt.trim() || "1"}`);
      }
    }
    for (let idx = 0; idx < nextTransformers.length; idx++) {
      const orig = computed.parsed.transformers[idx];
      const next = nextTransformers[idx]!;
      if (orig && orig.stat !== 0 && next.stat === 0) {
        trippedLabels.push(`Xfmr ${next.i}–${next.j} #${next.ckt.trim() || "1"}`);
      }
    }

    if (trippedLabels.length === 0) {
      setContingencyPreview(null);
      return;
    }

    const clonedCase: PsseCase = {
      ...baseCase,
      buses: new Map(Array.from(baseCase.buses.entries()).map(([k, v]) => [k, { ...v }])),
      branches: nextBranches,
      transformers: nextTransformers,
    };

    let outagePf: PowerFlowSolution | null = null;
    try {
      outagePf = solvePowerFlow(clonedCase, {
        algorithm,
        adjustTaps: true,
        adjustSwitchedShunts: true,
        maxIterations: 40,
      });
    } catch {
      outagePf = null;
    }

    let severity: "ok" | "warning" | "violation" | "collapse" = "ok";
    if (!outagePf || !outagePf.converged) {
      severity = "collapse";
    } else {
      const hasViolation =
        outagePf.buses.some((b) => b.vm < 0.92 || b.vm > 1.08) ||
        outagePf.branches.some((b) => (b.loadingPercent ?? 0) >= 100);
      const hasWarning =
        outagePf.buses.some((b) => b.vm < 0.95 || b.vm > 1.05) ||
        outagePf.branches.some((b) => (b.loadingPercent ?? 0) >= 80);
      severity = hasViolation ? "violation" : hasWarning ? "warning" : "ok";
    }

    setContingencyPreview({
      id: `interactive:${trippedLabels.join("+")}`,
      description: `${trippedLabels.join(", ")} tripped`,
      severity,
      parsedCase: clonedCase,
      pf: outagePf,
    });
  };

  // Resolve selected SLD entity summary for contextual inspection bar
  const selectedEntitySummary = useMemo(() => {
    const activeCase = contingencyPreview?.parsedCase ?? computed.parsed;
    const activePf = contingencyPreview ? contingencyPreview.pf : computed.pf;
    if (!selectedEntity || !activeCase) return null;
    if (selectedEntity.kind === "bus" || selectedEntity.id.startsWith("bus_")) {
      const busNum = Number(selectedEntity.id.replace("bus_", ""));
      const bus = activeCase.buses.get(busNum);
      if (!bus) return null;
      const solved = activePf?.buses.find((b) => b.busNumber === bus.i);
      const vm = solved?.vm ?? bus.vm ?? 1;
      const va = solved?.va ?? bus.va ?? 0;
      return {
        title: `Bus ${bus.i} · ${bus.name || "Unnamed"}`,
        details: `${bus.baseKv} kV · ${BUS_TYPE_LABEL[bus.ide] ?? bus.ide} · |V| = ${vm.toFixed(4)} p.u. ∠ ${va.toFixed(2)}°`,
        line: selectedEntity.line ?? bus.span?.line,
        outageToggle: null as null | {
          fromBus: number;
          toBus: number;
          ckt: string;
          kind: "branch" | "transformer";
          inService: boolean;
        },
      };
    }
    if (selectedEntity.id.startsWith("branch_")) {
      const parts = selectedEntity.id.split("_");
      const fromBus = Number(parts[1]);
      const toBus = Number(parts[2]);
      const ckt = parts.slice(3).join("_") || "1";
      const br = activeCase.branches.find(
        (b) =>
          ((b.i === fromBus && Math.abs(b.j) === toBus) || (b.i === toBus && Math.abs(b.j) === fromBus)) &&
          (b.ckt.trim() || "1") === ckt,
      );
      if (br) {
        const inService = br.st !== 0;
        const pfBr = activePf?.branches.find(
          (f) =>
            ((f.fromBus === fromBus && f.toBus === toBus) || (f.fromBus === toBus && f.toBus === fromBus)) &&
            (f.ckt?.trim() || "1") === ckt,
        );
        const flowTxt = !inService
          ? "TRIPPED (OUT OF SERVICE)"
          : pfBr
            ? `P = ${(pfBr.pFromMw ?? 0).toFixed(1)} MW · Q = ${(pfBr.qFromMvar ?? 0).toFixed(1)} Mvar · Loading ${(pfBr.loadingPercent ?? 0).toFixed(1)}%`
            : `R=${br.r.toFixed(4)} X=${br.x.toFixed(4)} pu`;
        return {
          title: `Line ${fromBus}–${toBus} (#${ckt})`,
          details: flowTxt,
          line: selectedEntity.line ?? br.span?.line,
          outageToggle: { fromBus, toBus, ckt, kind: "branch" as const, inService },
        };
      }
    }
    if (selectedEntity.id.startsWith("xfmr_") && !selectedEntity.id.endsWith("_w3")) {
      const parts = selectedEntity.id.split("_");
      const fromBus = Number(parts[1]);
      const toBus = Number(parts[2]);
      const ckt = parts.slice(3).join("_") || "1";
      const xf = activeCase.transformers.find(
        (t) =>
          ((t.i === fromBus && t.j === toBus) || (t.i === toBus && t.j === fromBus)) && (t.ckt.trim() || "1") === ckt,
      );
      if (xf) {
        const inService = xf.stat !== 0;
        return {
          title: `Transformer ${fromBus}–${toBus} (#${ckt})`,
          details: inService
            ? `Tap ${xf.windv1.toFixed(3)} pu · Phase ${xf.ang1.toFixed(1)}°`
            : "TRIPPED (OUT OF SERVICE)",
          line: selectedEntity.line ?? xf.span?.line,
          outageToggle: { fromBus, toBus, ckt, kind: "transformer" as const, inService },
        };
      }
    }
    return {
      title: selectedEntity.id,
      details: selectedEntity.kind ? `Type: ${selectedEntity.kind}` : "Selected grid element",
      line: selectedEntity.line,
      outageToggle: null,
    };
  }, [selectedEntity, computed.parsed, computed.pf, contingencyPreview]);

  const handleExportSvg = () => {
    if (!sldSvg || !host.exportFile) return;
    host.exportFile("psse-sld.svg", sldSvg, "image/svg+xml");
  };

  const handleExportModelica = () => {
    if (!computed.parsed || (!host.exportFile && !host.onUpdateProjectFile)) return;
    const mo = psseToModelica(computed.parsed);
    const fileName = `${title.replace(/[^a-zA-Z0-9_-]/g, "_") || "psse_grid"}.mo`;
    if (host.exportFile) {
      host.exportFile(fileName, mo, "text/plain");
    } else if (host.onUpdateProjectFile) {
      host.onUpdateProjectFile(fileName, mo);
      host.notify?.("info", `Exported ${fileName}`);
    }
  };

  const handleExportOpenIpsl = () => {
    if (!computed.parsed || (!host.exportFile && !host.onUpdateProjectFile)) return;
    const proj = projectPsseToOpenIpsl(computed.parsed, {
      modelName: title.replace(/[^a-zA-Z0-9_]/g, "_") || "psse_grid",
      scope: "full",
    });
    if (host.onUpdateProjectFile) {
      host.onUpdateProjectFile(proj.filename, proj.source, { select: true });
      host.notify?.("info", `Exported OpenIPSL 3.1.0 model ${proj.filename}`);
    } else if (host.exportFile) {
      host.exportFile(proj.filename, proj.source, "text/plain");
    }
  };

  const handleRunStudy = (kind: PsseStudyKind) => {
    setStudyKind(kind);
    setStudyError(null);
    if (!computed.parsed) {
      setStudyError("No parsed PSS/E case available.");
      return;
    }
    try {
      if (kind === "accc") {
        const res = analyzeN1Contingencies(computed.parsed);
        setAcccResult(res);
        setStudyOutput({
          kind,
          summary: `ACCC N-1 Contingency Analysis: ${res.totalContingencies} screened · ${res.violationCount} violations · ${res.collapseCount} collapses`,
          details: res.reportText || JSON.stringify(res, null, 2),
        });
      } else if (kind === "ascc") {
        const res = calculateShortCircuit(computed.parsed);
        setStudyOutput({
          kind,
          summary: `ASCC Short-Circuit Fault Study (${res.buses.length} buses)`,
          details: res.reportText || JSON.stringify(res, null, 2),
        });
      } else if (kind === "cpf") {
        const res = solveContinuationPowerFlow(computed.parsed);
        setStudyOutput({
          kind,
          summary: `Continuation Power Flow: λ_max = ${res.lambdaMax.toFixed(3)} · Margin ${res.marginPercent.toFixed(1)}% · Weakest Bus ${res.weakestBus}`,
          details: res.reportText || JSON.stringify(res, null, 2),
        });
      } else if (kind === "small_signal") {
        const res = analyzeSmallSignalStability(computed.parsed);
        setStudyOutput({
          kind,
          summary: `Small-Signal Modal Analysis: ${res.modes.length} modes · Min damping ${(res.summary.minDampingRatio * 100).toFixed(2)}% · ${res.summary.stable ? "STABLE" : "UNSTABLE"}`,
          details: res.reportText || JSON.stringify(res, null, 2),
        });
      } else if (kind === "gic") {
        const res = calculateGic(computed.parsed);
        setStudyOutput({
          kind,
          summary: `GIC Geomagnetic Disturbance: ${res.transformers.length} transformers · Max GIC ${res.maxTransformerEffectiveGicAmp.toFixed(2)} A · ${res.tpl007ViolationsCount} TPL-007 violations`,
          details: JSON.stringify(res, null, 2),
        });
      } else if (kind === "breaker_duty") {
        const res = evaluateBreakerDuty(computed.parsed);
        setStudyOutput({
          kind,
          summary: `Breaker Interrupting Duty: ${res.buses.length} buses · ${res.exceededCount} exceeded · Max ${res.maxDutyPercent.toFixed(1)}%`,
          details: res.summary || JSON.stringify(res, null, 2),
        });
      } else if (kind === "n11") {
        const res = analyzeN11Contingencies(computed.parsed);
        setStudyOutput({
          kind,
          summary: `N-1-1 Compound Contingencies: ${res.totalPairs} pairs · ${res.violationCount} violations · ${res.collapseCount} collapses`,
          details: res.summary || JSON.stringify(res, null, 2),
        });
      } else {
        const res = solveHelmPowerFlow(computed.parsed);
        setStudyOutput({
          kind,
          summary: `HELM Holomorphic Embedding Power Flow: ${res.converged ? "CONVERGED" : "DIVERGED"} (${res.iterations} terms)`,
          details: formatPowerFlowReport(res),
        });
      }
    } catch (err) {
      setStudyOutput(null);
      setStudyError(err instanceof Error ? err.message : String(err));
    }
  };

  const handlePreviewContingency = (c: N1ContingencyCaseResult) => {
    if (!computed.parsed) return;
    const outageCase = applyContingencyOutage(computed.parsed, c);
    let outagePf: PowerFlowSolution | null = null;
    try {
      outagePf = solvePowerFlow(outageCase, { algorithm, maxIterations: 40 });
    } catch {
      outagePf = null;
    }
    setContingencyPreview({
      id: c.contingencyId,
      description: c.description,
      severity: c.severity,
      parsedCase: outageCase,
      pf: outagePf,
    });
    setActiveTab("sld");
  };

  const defaultFaultBus = useMemo(() => {
    if (!computed.parsed) return null;
    let bestBus: number | null = null;
    let bestLoad = -1;
    for (const b of computed.parsed.buses.values()) {
      if (b.ide === 1) {
        const ld = computed.parsed.loads.filter((l) => l.i === b.i && l.status === 1).reduce((acc, l) => acc + l.pl, 0);
        if (ld > bestLoad) {
          bestLoad = ld;
          bestBus = b.i;
        }
      }
    }
    return bestBus ?? computed.parsed.buses.values().next().value?.i ?? null;
  }, [computed.parsed]);

  const activeFaultBus =
    faultBusOverride !== null && computed.parsed?.buses.has(faultBusOverride) ? faultBusOverride : defaultFaultBus;

  const handleRunDynamics = () => {
    setTransientError(null);
    if (!computed.parsed) {
      setTransientError("No parsed PSS/E case available.");
      return;
    }
    try {
      const faultStartSec = 1.0;
      const faultClearSec = Number((faultStartSec + Math.max(20, faultDurationMs) / 1000).toFixed(3));
      const res = simulatePsseTransient(computed.parsed, {
        stopTime: stopTimeSec,
        timeStep: 0.01,
        faultBus: activeFaultBus ?? undefined,
        faultStartSec,
        faultClearSec,
      });
      setTransientResult(res);
    } catch (err) {
      setTransientResult(null);
      setTransientError(err instanceof Error ? err.message : String(err));
    }
  };

  const nominalFreqHz =
    computed.parsed?.header?.basfrq && computed.parsed.header.basfrq > 0 ? computed.parsed.header.basfrq : 60.0;

  const transientPlots = useMemo(() => {
    if (!transientResult) return { freqSeries: [], angleSeries: [] };
    const freqKeys = transientResult.states.filter((k) => k.startsWith("freq_") && k.endsWith("_Hz")).slice(0, 8);
    const angleKeys = transientResult.states.filter((k) => k.startsWith("delta_") && k.endsWith("_deg")).slice(0, 8);
    return {
      freqSeries: freqKeys.map((k) => ({
        label: k.replace(/^freq_/, "").replace(/_Hz$/, ""),
        values: transientResult.variables[k] ?? [],
      })),
      angleSeries: angleKeys.map((k) => ({
        label: k.replace(/^delta_/, "").replace(/_deg$/, ""),
        values: transientResult.variables[k] ?? [],
      })),
    };
  }, [transientResult]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={computed.parsed ? `SBASE ${computed.parsed.header?.sbase ?? 100} MVA` : "PSS/E RAW"}
        badge={
          computed.loading
            ? { label: "Loading…", tone: "info" }
            : computed.parseError
              ? { label: "Parse Error", tone: "danger" }
              : computed.pf?.converged
                ? { label: "Converged", tone: "success" }
                : computed.pfError
                  ? { label: "Solver Error", tone: "danger" }
                  : { label: "PSS/E", tone: "info" }
        }
        actions={
          <>
            <select
              aria-label="Power flow solver algorithm"
              value={algorithm}
              onChange={(e) => setAlgorithm(e.target.value as "newton_raphson" | "fast_decoupled")}
              style={{
                fontSize: "11px",
                padding: "3px 6px",
                borderRadius: "6px",
                border: "1px solid var(--ms-border)",
                background: "var(--ms-bg-soft)",
                color: "var(--ms-text-1)",
                colorScheme: colorMode === "dark" ? "dark" : "light",
              }}
            >
              <option
                value="newton_raphson"
                style={{
                  background: colorMode === "dark" ? "#161b22" : "#ffffff",
                  color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
                }}
              >
                Newton-Raphson
              </option>
              <option
                value="fast_decoupled"
                style={{
                  background: colorMode === "dark" ? "#161b22" : "#ffffff",
                  color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
                }}
              >
                Fast Decoupled
              </option>
            </select>
            {computed.pfDeferred && computed.parsed && (
              <PanelButton onClick={() => setManualPfCode(code)} variant="primary">
                Run Power Flow ({computed.parsed.buses.size} buses)
              </PanelButton>
            )}
            {activeTab === "sld" && host.exportFile && (
              <PanelButton onClick={handleExportSvg} disabled={!sldSvg}>
                Export SVG
              </PanelButton>
            )}
            {mode !== "artifact" && computed.parsed && (host.exportFile || host.onUpdateProjectFile) && (
              <>
                <PanelButton onClick={handleExportModelica}>Export Modelica</PanelButton>
                <PanelButton onClick={handleExportOpenIpsl}>Export OpenIPSL</PanelButton>
              </>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "psse", title)}
              >
                Open in Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<PsseTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "sld" as const, label: "Single-Line Diagram" },
          { id: "buses" as const, label: "Buses", count: busRows.length },
          { id: "branches" as const, label: "Branches & Xfmrs", count: branchAndXfmrRows.length },
          { id: "generators" as const, label: "Generators", count: generatorRows.length },
          { id: "studies" as const, label: "Studies" },
          { id: "dynamics" as const, label: "Dynamics" },
          { id: "report" as const, label: "Report & Lints", count: computed.lints.length },
        ]}
      />

      {activeTab === "sld" && (
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", position: "relative" }}>
          {contingencyPreview && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "10px",
                padding: "6px 12px",
                borderBottom: "1px solid var(--ms-border)",
                background:
                  contingencyPreview.severity === "collapse" || contingencyPreview.severity === "violation"
                    ? "var(--ms-status-fail-bg)"
                    : "var(--ms-status-warn-bg)",
                color:
                  contingencyPreview.severity === "collapse" || contingencyPreview.severity === "violation"
                    ? "var(--ms-status-fail-fg)"
                    : "var(--ms-status-warn-fg)",
                fontSize: "11.5px",
                fontWeight: 600,
                flexShrink: 0,
              }}
            >
              <span>
                Previewing N-1 Contingency: {contingencyPreview.description} ·{" "}
                {contingencyPreview.severity.toUpperCase()}
                {contingencyPreview.pf === null ? " (Power Flow Diverged / Islanded)" : ""}
              </span>
              <PanelButton variant="ghost" onClick={() => setContingencyPreview(null)} style={{ padding: "2px 8px" }}>
                Reset to Base Case
              </PanelButton>
            </div>
          )}
          <div
            style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
            onClickCapture={(e) => {
              if (!e.shiftKey) return;
              const edgeEl = (e.target as HTMLElement | null)?.closest?.(
                "[data-from-bus][data-to-bus][data-ckt]",
              ) as HTMLElement | null;
              if (!edgeEl) return;
              const fromBus = Number(edgeEl.getAttribute("data-from-bus"));
              const toBus = Number(edgeEl.getAttribute("data-to-bus"));
              const ckt = edgeEl.getAttribute("data-ckt") || "1";
              const kind = edgeEl.getAttribute("data-entity-kind") === "transformer" ? "transformer" : "branch";
              if (Number.isFinite(fromBus) && Number.isFinite(toBus)) {
                e.stopPropagation();
                handleToggleEdgeOutage(fromBus, toBus, ckt, kind);
              }
            }}
          >
            <PanelSvgStage
              svg={sldSvg}
              canvasTheme={canvasTheme}
              onToggleCanvasTheme={() =>
                setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
              }
              onRevealLine={host.onRevealLine}
              onSelectEntity={setSelectedEntity}
              hudExtra={
                <>
                  <PanelButton
                    variant={layoutMode === "auto" ? "primary" : "ghost"}
                    onClick={() => setLayoutModeOverride("auto")}
                    style={{ padding: "2px 7px" }}
                  >
                    Auto Layout
                  </PanelButton>
                  <PanelButton
                    variant={layoutMode === "geographic" ? "primary" : "ghost"}
                    onClick={() => setLayoutModeOverride("geographic")}
                    style={{ padding: "2px 7px" }}
                  >
                    Geographic
                  </PanelButton>
                  <PanelButton
                    variant={showVoltageHeatmap ? "primary" : "ghost"}
                    onClick={() => setShowVoltageHeatmap((prev) => !prev)}
                    style={{ padding: "2px 7px" }}
                  >
                    Heatmap
                  </PanelButton>
                  <PanelButton
                    variant={animateFlows ? "primary" : "ghost"}
                    onClick={() => setAnimateFlows((prev) => !prev)}
                    style={{ padding: "2px 7px" }}
                  >
                    Flow Arrows
                  </PanelButton>
                </>
              }
              emptyMessage={
                computed.loading
                  ? "Loading PSS/E WebAssembly parser…"
                  : (computed.parseError ?? "Load a PSS/E .raw file to visualize the Single-Line Diagram.")
              }
            />
          </div>
          {selectedEntitySummary && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
                padding: "7px 12px",
                borderTop: "1px solid var(--ms-border)",
                background: "var(--ms-bg-alt)",
                flexShrink: 0,
                fontSize: "11.5px",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", minWidth: 0, overflow: "hidden" }}>
                <span style={{ fontWeight: 600, color: "var(--ms-text-heading)", whiteSpace: "nowrap" }}>
                  {selectedEntitySummary.title}
                </span>
                <span
                  style={{
                    color: "var(--ms-text-2)",
                    fontFamily: "var(--ms-font-mono)",
                    whiteSpace: "nowrap",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                  }}
                >
                  {selectedEntitySummary.details}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                {selectedEntitySummary.outageToggle && (
                  <PanelButton
                    variant={selectedEntitySummary.outageToggle.inService ? "ghost" : "primary"}
                    onClick={() => {
                      const t = selectedEntitySummary.outageToggle!;
                      handleToggleEdgeOutage(t.fromBus, t.toBus, t.ckt, t.kind);
                    }}
                  >
                    {selectedEntitySummary.outageToggle.inService ? "Trip Line (N-1)" : "Restore Line"}
                  </PanelButton>
                )}
                {selectedEntitySummary.line && host.onRevealLine && (
                  <PanelButton
                    variant="primary"
                    onClick={() => host.onRevealLine?.(selectedEntitySummary.line!, selectedEntitySummary.title)}
                  >
                    Line {selectedEntitySummary.line}
                  </PanelButton>
                )}
                <PanelButton variant="ghost" onClick={() => setSelectedEntity(null)} aria-label="Dismiss selection">
                  ✕
                </PanelButton>
              </div>
            </div>
          )}
        </div>
      )}

      {activeTab === "buses" && (
        <PanelDataGrid
          rows={busRows}
          columns={busColumns}
          rowKey={(b) => String(b.i)}
          searchPlaceholder="Filter buses by number, name, or kV…"
          onRowClick={(b) => b.span?.line && host.onRevealLine?.(b.span.line, b.name)}
          emptyMessage="No buses parsed."
        />
      )}

      {activeTab === "branches" && (
        <PanelDataGrid
          rows={branchAndXfmrRows}
          columns={branchColumns}
          rowKey={(r) => r.key}
          searchPlaceholder="Filter lines & transformers by bus, circuit, or type…"
          onRowClick={(r) => r.line && host.onRevealLine?.(r.line)}
          emptyMessage="No branches or transformers parsed."
        />
      )}

      {activeTab === "generators" && (
        <PanelDataGrid
          rows={generatorRows}
          columns={generatorColumns}
          rowKey={(g, idx) => `${g.i}-${g.id}-${idx}`}
          searchPlaceholder="Filter generators by bus or ID…"
          onRowClick={(g) => g.span?.line && host.onRevealLine?.(g.span.line)}
          emptyMessage="No generators parsed."
        />
      )}

      {activeTab === "studies" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "6px" }}>
            <PanelButton
              variant={studyKind === "accc" ? "primary" : "default"}
              disabled={!computed.parsed}
              onClick={() => handleRunStudy("accc")}
            >
              Run N-1 Contingencies (ACCC)
            </PanelButton>
            <PanelButton
              variant={studyKind === "ascc" ? "primary" : "default"}
              disabled={!computed.parsed}
              onClick={() => handleRunStudy("ascc")}
            >
              Run Short-Circuit (ASCC)
            </PanelButton>
            <PanelButton
              variant={studyKind === "cpf" ? "primary" : "default"}
              disabled={!computed.parsed}
              onClick={() => handleRunStudy("cpf")}
            >
              Run Voltage Stability (CPF)
            </PanelButton>
            <PanelButton
              variant={studyKind === "small_signal" ? "primary" : "default"}
              disabled={!computed.parsed}
              onClick={() => handleRunStudy("small_signal")}
            >
              Run Small-Signal Modes
            </PanelButton>
            <PanelButton
              variant={studyKind === "gic" ? "primary" : "default"}
              disabled={!computed.parsed}
              onClick={() => handleRunStudy("gic")}
            >
              Run GIC (Geomagnetic)
            </PanelButton>
            <PanelButton
              variant={studyKind === "breaker_duty" ? "primary" : "default"}
              disabled={!computed.parsed}
              onClick={() => handleRunStudy("breaker_duty")}
            >
              Run Breaker Duty
            </PanelButton>
            <PanelButton
              variant={studyKind === "n11" ? "primary" : "default"}
              disabled={!computed.parsed}
              onClick={() => handleRunStudy("n11")}
            >
              Run N-1-1 Screening
            </PanelButton>
            <PanelButton
              variant={studyKind === "helm" ? "primary" : "default"}
              disabled={!computed.parsed}
              onClick={() => handleRunStudy("helm")}
            >
              Run HELM Power Flow
            </PanelButton>
          </div>
          {studyError && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                background: "var(--ms-status-fail-bg)",
                border: "1px solid var(--ms-status-fail-border)",
                color: "var(--ms-status-fail-fg)",
                fontSize: "12px",
              }}
            >
              {studyError}
            </div>
          )}
          {studyOutput ? (
            <>
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "var(--ms-status-info-bg)",
                  border: "1px solid var(--ms-status-info-border)",
                  color: "var(--ms-status-info-fg)",
                  fontWeight: 600,
                  fontSize: "12px",
                }}
              >
                {studyOutput.summary}
              </div>
              {studyKind === "accc" && acccResult && acccResult.contingencies.length > 0 && (
                <div
                  style={{
                    border: "1px solid var(--ms-border)",
                    borderRadius: "6px",
                    overflow: "auto",
                    maxHeight: "220px",
                  }}
                >
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
                    <thead>
                      <tr style={{ background: "var(--ms-bg-alt)", textAlign: "left" }}>
                        <th style={{ padding: "6px 8px", borderBottom: "1px solid var(--ms-border)" }}>Contingency</th>
                        <th style={{ padding: "6px 8px", borderBottom: "1px solid var(--ms-border)" }}>Severity</th>
                        <th
                          style={{ padding: "6px 8px", borderBottom: "1px solid var(--ms-border)", textAlign: "right" }}
                        >
                          Min V (pu)
                        </th>
                        <th
                          style={{ padding: "6px 8px", borderBottom: "1px solid var(--ms-border)", textAlign: "right" }}
                        >
                          Max Load
                        </th>
                        <th
                          style={{ padding: "6px 8px", borderBottom: "1px solid var(--ms-border)", textAlign: "right" }}
                        >
                          SLD
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {acccResult.contingencies.slice(0, 40).map((c) => {
                        const isCrit = c.severity === "collapse" || c.severity === "violation";
                        const isWarn = c.severity === "warning";
                        const sevColor = isCrit
                          ? "var(--ms-status-fail-fg)"
                          : isWarn
                            ? "var(--ms-status-warn-fg)"
                            : "var(--ms-status-pass-fg)";
                        return (
                          <tr
                            key={c.contingencyId}
                            onClick={() => handlePreviewContingency(c)}
                            style={{ cursor: "pointer", borderBottom: "1px solid var(--ms-border)" }}
                          >
                            <td style={{ padding: "5px 8px", fontFamily: "var(--ms-font-mono)" }}>{c.description}</td>
                            <td style={{ padding: "5px 8px", fontWeight: 700, color: sevColor }}>
                              {c.severity.toUpperCase()}
                            </td>
                            <td style={{ padding: "5px 8px", textAlign: "right", fontFamily: "var(--ms-font-mono)" }}>
                              {c.converged ? c.minVoltagePu.toFixed(3) : "—"}
                            </td>
                            <td style={{ padding: "5px 8px", textAlign: "right", fontFamily: "var(--ms-font-mono)" }}>
                              {c.converged ? `${c.maxBranchLoadingPct.toFixed(1)}%` : "—"}
                            </td>
                            <td style={{ padding: "5px 8px", textAlign: "right", color: "var(--ms-brand, #38bdf8)" }}>
                              Preview →
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              <pre
                style={{
                  margin: 0,
                  padding: "10px",
                  borderRadius: "6px",
                  background: "var(--ms-bg-alt)",
                  border: "1px solid var(--ms-border)",
                  fontFamily: "var(--ms-font-mono)",
                  fontSize: "11px",
                  overflowX: "auto",
                  maxHeight: "420px",
                }}
              >
                {studyOutput.details}
              </pre>
            </>
          ) : (
            <div style={{ color: "var(--ms-text-2)", fontSize: "12px" }}>
              Select a power-system study above to run on-demand analysis against the active PSS/E case.
            </div>
          )}
        </div>
      )}

      {activeTab === "dynamics" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "8px" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px" }}>
              <span>Fault Bus:</span>
              <select
                value={activeFaultBus ?? ""}
                onChange={(e) => setFaultBusOverride(Number(e.target.value))}
                style={{
                  fontSize: "11px",
                  padding: "3px 6px",
                  borderRadius: "6px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-soft)",
                  color: "var(--ms-text-1)",
                  colorScheme: colorMode === "dark" ? "dark" : "light",
                }}
              >
                {busRows.map((b) => (
                  <option
                    key={b.i}
                    value={b.i}
                    style={{
                      background: colorMode === "dark" ? "#161b22" : "#ffffff",
                      color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
                    }}
                  >
                    {b.i}: {b.name || `Bus ${b.i}`} ({b.baseKv} kV)
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px" }}>
              <span>Clearing:</span>
              <select
                value={faultDurationMs}
                onChange={(e) => setFaultDurationMs(Number(e.target.value))}
                style={{
                  fontSize: "11px",
                  padding: "3px 6px",
                  borderRadius: "6px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-soft)",
                  color: "var(--ms-text-1)",
                  colorScheme: colorMode === "dark" ? "dark" : "light",
                }}
              >
                <option
                  value={80}
                  style={{
                    background: colorMode === "dark" ? "#161b22" : "#ffffff",
                    color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
                  }}
                >
                  80 ms (4 cyc)
                </option>
                <option
                  value={120}
                  style={{
                    background: colorMode === "dark" ? "#161b22" : "#ffffff",
                    color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
                  }}
                >
                  120 ms (6 cyc)
                </option>
                <option
                  value={150}
                  style={{
                    background: colorMode === "dark" ? "#161b22" : "#ffffff",
                    color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
                  }}
                >
                  150 ms
                </option>
                <option
                  value={200}
                  style={{
                    background: colorMode === "dark" ? "#161b22" : "#ffffff",
                    color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
                  }}
                >
                  200 ms
                </option>
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px" }}>
              <span>Window:</span>
              <select
                value={stopTimeSec}
                onChange={(e) => setStopTimeSec(Number(e.target.value))}
                style={{
                  fontSize: "11px",
                  padding: "3px 6px",
                  borderRadius: "6px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-soft)",
                  color: "var(--ms-text-1)",
                  colorScheme: colorMode === "dark" ? "dark" : "light",
                }}
              >
                <option
                  value={5}
                  style={{
                    background: colorMode === "dark" ? "#161b22" : "#ffffff",
                    color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
                  }}
                >
                  5 s
                </option>
                <option
                  value={10}
                  style={{
                    background: colorMode === "dark" ? "#161b22" : "#ffffff",
                    color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
                  }}
                >
                  10 s
                </option>
                <option
                  value={20}
                  style={{
                    background: colorMode === "dark" ? "#161b22" : "#ffffff",
                    color: colorMode === "dark" ? "#e6edf3" : "#1f2328",
                  }}
                >
                  20 s
                </option>
              </select>
            </label>
            <PanelButton variant="primary" disabled={!computed.parsed} onClick={handleRunDynamics}>
              Run Transient Simulation
            </PanelButton>
            <span style={{ fontSize: "11px", color: "var(--ms-text-2)" }}>
              {companionDyr
                ? `Using ${companionDyr.filename} (${computed.parsed?.dyr?.records.length ?? 0} models)`
                : "Classical machine defaults (add .dyr for governor/exciter)"}
            </span>
          </div>

          {transientError && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                background: "var(--ms-status-fail-bg)",
                border: "1px solid var(--ms-status-fail-border)",
                color: "var(--ms-status-fail-fg)",
                fontSize: "12px",
              }}
            >
              {transientError}
            </div>
          )}

          {transientResult ? (
            <>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", fontSize: "11.5px" }}>
                <span
                  style={{
                    padding: "4px 8px",
                    borderRadius: "6px",
                    fontWeight: 700,
                    background: transientResult.summary.stable
                      ? "var(--ms-status-pass-bg)"
                      : "var(--ms-status-fail-bg)",
                    color: transientResult.summary.stable ? "var(--ms-status-pass-fg)" : "var(--ms-status-fail-fg)",
                  }}
                >
                  {transientResult.summary.stable ? "TRANSIENTLY STABLE" : "OUT OF STEP"}
                </span>
                <span style={{ padding: "4px 8px", borderRadius: "6px", background: "var(--ms-bg-alt)" }}>
                  f₀ = {nominalFreqHz.toFixed(1)} Hz
                </span>
                <span style={{ padding: "4px 8px", borderRadius: "6px", background: "var(--ms-bg-alt)" }}>
                  Max Δf = {transientResult.summary.maxFreqDeviationHz.toFixed(3)} Hz
                </span>
                <span style={{ padding: "4px 8px", borderRadius: "6px", background: "var(--ms-bg-alt)" }}>
                  Max Rotor Spread = {transientResult.summary.maxRotorAngleSpreadDeg.toFixed(1)}°
                </span>
                <span style={{ padding: "4px 8px", borderRadius: "6px", background: "var(--ms-bg-alt)" }}>
                  Min |V| = {transientResult.summary.minBusVoltagePu.toFixed(3)} pu
                </span>
              </div>
              <TransientChartSvg
                title="Generator Frequency Response"
                unit="Hz"
                times={transientResult.t}
                series={transientPlots.freqSeries}
                faultWindow={{
                  start: transientResult.summary.faultStartSec,
                  clear: transientResult.summary.faultClearSec,
                }}
                thresholds={[
                  {
                    value: nominalFreqHz,
                    label: `${nominalFreqHz.toFixed(1)} Hz Nominal`,
                    color: "#94a3b8",
                    dashed: true,
                  },
                  {
                    value: nominalFreqHz - 0.8,
                    label: `UFLS (${(nominalFreqHz - 0.8).toFixed(1)} Hz)`,
                    color: "#ef4444",
                    dashed: true,
                  },
                ]}
              />
              <TransientChartSvg
                title="Generator Rotor Angles"
                unit="deg"
                times={transientResult.t}
                series={transientPlots.angleSeries}
                faultWindow={{
                  start: transientResult.summary.faultStartSec,
                  clear: transientResult.summary.faultClearSec,
                }}
              />
            </>
          ) : (
            <div style={{ color: "var(--ms-text-2)", fontSize: "12px" }}>
              Select a faulted bus and click <strong>Run Transient Simulation</strong> to plot{" "}
              {nominalFreqHz.toFixed(0)} Hz frequency response and synchronous rotor angle stability.
            </div>
          )}
        </div>
      )}

      {activeTab === "report" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          {computed.pfError && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                background: "var(--ms-status-fail-bg)",
                border: "1px solid var(--ms-status-fail-border)",
                color: "var(--ms-status-fail-fg)",
                fontSize: "12px",
              }}
            >
              AC Power Flow failed: {computed.pfError}
            </div>
          )}
          {computed.pf && (
            <pre
              style={{
                margin: 0,
                padding: "10px",
                borderRadius: "6px",
                background: "var(--ms-bg-alt)",
                border: "1px solid var(--ms-border)",
                fontFamily: "var(--ms-font-mono)",
                fontSize: "11px",
                overflowX: "auto",
              }}
            >
              {formatPowerFlowReport(computed.pf)}
            </pre>
          )}
          <div style={{ fontWeight: 600 }}>Grid Diagnostics ({computed.lints.length})</div>
          {computed.lints.length === 0 ? (
            <div style={{ color: "var(--ms-text-2)" }}>No PSS/E lint diagnostics found.</div>
          ) : (
            computed.lints.map((d, idx) => {
              const diagLine =
                (d as unknown as { span?: { line?: number }; line?: number }).span?.line ??
                (d as unknown as { line?: number }).line;
              const isErr = d.severity === "error";
              const isWarn = d.severity === "warning";
              return (
                <div
                  key={`${d.code}-${idx}`}
                  onClick={diagLine && host.onRevealLine ? () => host.onRevealLine?.(diagLine, d.code) : undefined}
                  style={{
                    padding: "7px 10px",
                    borderRadius: "6px",
                    background: isErr
                      ? "var(--ms-status-fail-bg)"
                      : isWarn
                        ? "var(--ms-status-warn-bg)"
                        : "var(--ms-bg-alt)",
                    border: `1px solid ${
                      isErr
                        ? "var(--ms-status-fail-border)"
                        : isWarn
                          ? "var(--ms-status-warn-border)"
                          : "var(--ms-border)"
                    }`,
                    cursor: diagLine && host.onRevealLine ? "pointer" : "default",
                    display: "flex",
                    alignItems: "baseline",
                    justifyContent: "space-between",
                    gap: "8px",
                  }}
                >
                  <div>
                    <span
                      style={{
                        fontWeight: 600,
                        fontFamily: "var(--ms-font-mono)",
                        marginRight: "6px",
                        color: isErr
                          ? "var(--ms-status-fail-fg)"
                          : isWarn
                            ? "var(--ms-status-warn-fg)"
                            : "var(--ms-text-heading)",
                      }}
                    >
                      [{d.code}]
                    </span>
                    <span>{d.message}</span>
                  </div>
                  {diagLine && (
                    <span
                      style={{
                        fontSize: "10.5px",
                        fontFamily: "var(--ms-font-mono)",
                        color: "var(--ms-text-2)",
                        flexShrink: 0,
                      }}
                    >
                      L{diagLine}
                    </span>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </PanelShell>
  );
};

export default PssePanel;
