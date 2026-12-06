// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PCB Auto-Layout & Manufacturing Tapeout Studio Panel for `kicad`, `atopile`, and `gerber`.
 *
 * Mirrors `EdaTapeoutPanel` (Verilog/VHDL → GDSII) for the PCB domain:
 *   - Interactive 2D CAM / Gerber Layer Preview (Top Cu, Bottom Cu, Pads & Drills, Vias, Outline)
 *   - Live Auto-Placement & 2-Layer Auto-Routing metrics
 *   - DRC / DFM & LVS Signoff summary
 *   - RS-274X Gerber + Excellon Drill, IPC-2581C XML, ODB++ Archive, JLCPCB CPL & 1-click Fab .tar bundle
 */

import {
  generateManufacturingFiles,
  packUstarArchive,
  panelizePcbLayout,
  type PCBLayout,
  type PanelSeparationStyle,
  type PanelizeResult,
  type PcbSolderMaskColor,
} from "@modelscript/eda/ecad";
import {
  evaluateHighSpeedConstraints,
  type ConstraintAuditReport,
  type DiffPairConstraint,
} from "@modelscript/kicad/constraints";
import { generateKiCadFabDrawing, type FabDrawingResult } from "@modelscript/kicad/fab-drawing";
import {
  parseIbisFile,
  simulateIbisChannel,
  type IbisCorner,
  type IbisEyeResult,
} from "@modelscript/kicad/ibis-channel";
import { parseKiCadBoard } from "@modelscript/kicad/parser";
import { enrichBoardBomSync, type SupplyChainBomReport } from "@modelscript/kicad/supply-chain";
import { analyzeBoardHighSpeedVias, type BoardViaEmReport } from "@modelscript/kicad/via-3d-em";
import React, { useEffect, useMemo, useState } from "react";
import {
  runPcbDialectPipeline,
  type GerberInspectionSummary,
  type PcbDialect,
  type PcbDialectSceneAndTapeout,
} from "../workbench/util/pcb-tapeout-runner";
import { createCrossProbeChannel } from "./ecad-cross-probe";
import { InteractivePcbCanvas } from "./InteractivePcbCanvas";
import { InteractiveSchematicCanvas } from "./InteractiveSchematicCanvas";
import { PcbStudioOverlay } from "./PcbStudioPanels";

export interface PcbTapeoutPanelProps {
  source: string;
  dialect: PcbDialect;
  projectFiles?: Record<string, string> | undefined;
  activeFileName?: string | undefined;
  colorMode: "dark" | "light";
  solderMaskColor?: PcbSolderMaskColor | undefined;
  initialMode?: "tapeout" | "editor" | undefined;
  onChangeSolderMaskColor?: ((color: PcbSolderMaskColor) => void) | undefined;
  onSourceChange?: ((nextSource: string) => void) | undefined;
  onUpdateProjectFile?: ((fileName: string, content: string) => void) | undefined;
  onOpenInVr?: (() => void) | undefined;
}

type OutputTab =
  | "gerber"
  | "ipc2581"
  | "odb"
  | "cpl"
  | "signoff"
  | "supply"
  | "via_em"
  | "fab_drawing"
  | "constraints"
  | "ibis"
  | "panelize";

const DEFAULT_STARTER_IBIS = `| ModelScript Starter IBIS 5.0 Buffer Model
[IBIS Ver]    5.0
[File Name]   starter_serdes_io.ibs
[File Rev]    1.0
[Date]        2026-12-01
[Source]      ModelScript Built-in Starter IBIS 5.0

[Component]   U_HS_TRANSCEIVER
[Manufacturer] ModelScript Silicon
[Package]
| variable   typ      min      max
R_pkg        180m     120m     250m
L_pkg        1.8n     1.2n     2.6n
C_pkg        420f     280f     680f

[Pin]  signal_name  model_name          R_pin   L_pin   C_pin
A1     TX0_P        tx_cmos_1v8         100m    1.1n    350f
A2     RX0_P        rx_input_1v8        110m    1.3n    0.4p
B1     VDDQ         POWER
B2     VSS          GND

[Model] tx_cmos_1v8
Model_type   I/O
Polarity     Non-Inverting
Enable       Active-High
Vinh = 1.17V
Vinl = 0.63V
C_comp       0.35p    0.25p    0.50p
[Voltage Range]  1.8V  1.65V  1.95V
[Ramp]
dV/dt_r      0.85/20p       0.65/40p       1.05/12p
dV/dt_f      0.85/20p       0.65/40p       1.05/12p

[Pulldown]
-1.8         -95m      -60m      -140m
0.0           0.0       0.0       0.0
0.45         10.0m      6.0m     18.0m
0.90         19.5m     11.5m     34.0m
1.35         27.0m     16.0m     45.0m
1.80         32.0m     19.0m     52.0m
3.60         45.0m     26.0m     72.0m

[Pullup]
-1.8          95m       60m      140m
0.0           0.0       0.0       0.0
0.45        -10.0m     -6.0m    -18.0m
0.90        -19.5m    -11.5m    -34.0m
1.35        -27.0m    -16.0m    -45.0m
1.80        -32.0m    -19.0m    -52.0m
3.60        -45.0m    -26.0m    -72.0m

[GND Clamp]
-1.8         -250m     -180m     -350m
-0.7          -12m      -8m       -20m
0.0            0.0       0.0       0.0
1.8            0.0       0.0       0.0

[POWER Clamp]
-1.8          250m      180m      350m
-0.7           12m       8m        20m
0.0            0.0       0.0       0.0
1.8            0.0       0.0       0.0

[Rising Waveform]
R_fixture = 50.0
V_fixture = 0.0
0.0n         0.00      0.00      0.00
8p           0.09      0.03      0.22
20p          0.45      0.16      0.86
35p          0.81      0.38      1.03
60p          0.90      0.66      1.05
100p         0.90      0.72      1.05

[Falling Waveform]
R_fixture = 50.0
V_fixture = 1.8
0.0n         1.80      1.65      1.95
8p           1.71      1.62      1.73
20p          1.35      1.49      1.09
35p          0.99      1.27      0.92
60p          0.90      0.99      0.90
100p         0.90      0.93      0.90

[Model] rx_input_1v8
Model_type   Input
Vinh = 1.15V
Vinl = 0.65V
C_comp       0.40p    0.30p    0.55p
[Voltage Range]
1.80         1.65     1.95
[GND Clamp]
-1.8         -220m     -150m     -300m
-0.65         -8m       -5m       -15m
0.0            0.0       0.0       0.0
1.8            0.0       0.0       0.0
[POWER Clamp]
-1.8          220m      150m      300m
-0.65          8m        5m        15m
0.0            0.0       0.0       0.0
1.8            0.0       0.0       0.0
[End]
`;

const DIFF_PAIR_SUFFIXES: ReadonlyArray<readonly [string, string]> = [
  ["_P", "_N"],
  ["_p", "_n"],
  ["_DP", "_DN"],
  ["+", "-"],
];

function detectDiffPairsFromNets(netNames: readonly string[], maxSkewMm: number): DiffPairConstraint[] {
  const netSet = new Set<string>();
  for (const name of netNames) {
    const trimmed = name.trim();
    if (trimmed) netSet.add(trimmed);
  }
  const pairs: DiffPairConstraint[] = [];
  const used = new Set<string>();
  for (const netP of netSet) {
    if (used.has(netP)) continue;
    for (const [pos, neg] of DIFF_PAIR_SUFFIXES) {
      if (!netP.endsWith(pos)) continue;
      const stem = netP.slice(0, netP.length - pos.length);
      const netN = `${stem}${neg}`;
      if (netN !== netP && netSet.has(netN) && !used.has(netN)) {
        used.add(netP);
        used.add(netN);
        pairs.push({
          name: stem || netP,
          netP,
          netN,
          maxSkewMm,
        });
        break;
      }
    }
  }
  return pairs;
}

function findProjectIbisEntry(projectFiles?: Record<string, string>): { name: string; content: string } | null {
  if (!projectFiles) return null;
  for (const [name, content] of Object.entries(projectFiles)) {
    if (/\.ibs$/i.test(name)) {
      return { name, content };
    }
  }
  return null;
}

const IbisEyeDiagramSvg: React.FC<{
  eye: IbisEyeResult;
  vinhMv: number;
  vinlMv: number;
  isDark: boolean;
  palette: {
    border: string;
    muted: string;
    accent: string;
    warn: string;
    err: string;
    codeBg: string;
  };
}> = ({ eye, vinhMv, vinlMv, isDark, palette }) => {
  const width = 400;
  const height = 180;
  const padLeft = 44;
  const padRight = 14;
  const padTop = 14;
  const padBottom = 22;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  let minV = Math.min(vinlMv, eye.eyeGridStats.lowerBoundV * 1000);
  let maxV = Math.max(vinhMv, eye.eyeGridStats.upperBoundV * 1000);
  for (const trace of eye.sampledTracesMv) {
    for (const v of trace) {
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }
  }
  if (!Number.isFinite(minV) || !Number.isFinite(maxV) || maxV <= minV) {
    minV = 0;
    maxV = 1800;
  }
  const span = Math.max(100, maxV - minV);
  const yMin = minV - span * 0.1;
  const yMax = maxV + span * 0.1;
  const ySpan = yMax - yMin;

  const toY = (mv: number) => padTop + plotH * (1 - (mv - yMin) / ySpan);
  const toX = (idx: number, count: number) => padLeft + (count > 1 ? (idx / (count - 1)) * plotW : 0);

  const traceStroke = eye.eyeMaskPassed ? (isDark ? "#3fb950" : "#1a7f37") : isDark ? "#58a6ff" : "#0969da";

  const tracePaths = eye.sampledTracesMv.map((trace) => {
    if (trace.length === 0) return "";
    let d = `M ${toX(0, trace.length).toFixed(1)} ${toY(trace[0]!).toFixed(1)}`;
    for (let i = 1; i < trace.length; i++) {
      d += ` L ${toX(i, trace.length).toFixed(1)} ${toY(trace[i]!).toFixed(1)}`;
    }
    return d;
  });

  const yVinh = toY(vinhMv);
  const yVinl = toY(vinlMv);
  const midMv = 0.5 * (yMin + yMax);
  const yTicks = [yMax, midMv, yMin];

  return (
    <svg
      viewBox={`0 0 ${width} ${height}`}
      style={{
        width: "100%",
        maxHeight: 240,
        background: palette.codeBg,
        border: `1px solid ${palette.border}`,
        borderRadius: 6,
        display: "block",
      }}
      role="img"
      aria-label="2-UI IBIS Eye Diagram"
    >
      {/* Horizontal voltage gridlines */}
      {yTicks.map((mv, idx) => {
        const y = toY(mv);
        return (
          <g key={`yt-${idx}`}>
            <line
              x1={padLeft}
              y1={y}
              x2={padLeft + plotW}
              y2={y}
              stroke={palette.border}
              strokeWidth="0.6"
              strokeOpacity="0.6"
            />
            <text
              x={padLeft - 5}
              y={y + 3}
              textAnchor="end"
              fill={palette.muted}
              fontSize="8.5"
              fontFamily="var(--ms-font-mono, monospace)"
            >
              {Math.round(mv)}
            </text>
          </g>
        );
      })}

      {/* Vertical 0..2 UI gridlines */}
      {[0, 0.5, 1, 1.5, 2].map((uiVal) => {
        const x = padLeft + (uiVal / 2) * plotW;
        return (
          <g key={`xt-${uiVal}`}>
            <line
              x1={x}
              y1={padTop}
              x2={x}
              y2={padTop + plotH}
              stroke={palette.border}
              strokeWidth={uiVal === 1 ? "0.9" : "0.6"}
              strokeOpacity={uiVal === 1 ? "0.8" : "0.5"}
            />
            <text
              x={x}
              y={height - 6}
              textAnchor="middle"
              fill={palette.muted}
              fontSize="8.5"
              fontFamily="var(--ms-font-mono, monospace)"
            >
              {uiVal} UI
            </text>
          </g>
        );
      })}

      {/* Plot border */}
      <rect x={padLeft} y={padTop} width={plotW} height={plotH} fill="none" stroke={palette.border} strokeWidth="0.8" />

      {/* Overlaid 2-UI waveform traces */}
      {tracePaths.map(
        (d, i) =>
          d && <path key={`tr-${i}`} d={d} fill="none" stroke={traceStroke} strokeWidth="1" strokeOpacity="0.38" />,
      )}

      {/* Dashed Vinh / Vinl eye mask lines */}
      <line
        x1={padLeft}
        y1={yVinh}
        x2={padLeft + plotW}
        y2={yVinh}
        stroke={palette.warn}
        strokeWidth="1.1"
        strokeDasharray="5 4"
      />
      <text
        x={padLeft + plotW - 4}
        y={Math.max(padTop + 9, yVinh - 3)}
        textAnchor="end"
        fill={palette.warn}
        fontSize="8.5"
        fontWeight="600"
        fontFamily="var(--ms-font-mono, monospace)"
      >
        Vinh {Math.round(vinhMv)} mV
      </text>

      <line
        x1={padLeft}
        y1={yVinl}
        x2={padLeft + plotW}
        y2={yVinl}
        stroke={palette.warn}
        strokeWidth="1.1"
        strokeDasharray="5 4"
      />
      <text
        x={padLeft + plotW - 4}
        y={Math.min(padTop + plotH - 3, yVinl + 10)}
        textAnchor="end"
        fill={palette.warn}
        fontSize="8.5"
        fontWeight="600"
        fontFamily="var(--ms-font-mono, monospace)"
      >
        Vinl {Math.round(vinlMv)} mV
      </text>

      {/* Y-axis unit */}
      <text x={6} y={padTop + 8} fill={palette.muted} fontSize="8" fontFamily="var(--ms-font-mono, monospace)">
        mV
      </text>
    </svg>
  );
};

function downloadBlob(filename: string, data: Uint8Array | string, mime = "text/plain;charset=utf-8"): void {
  const blobPart: BlobPart = typeof data === "string" ? data : new Uint8Array(data);
  const blob = new Blob([blobPart], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

const SOLDERMASK_SWATCHES: ReadonlyArray<{ id: PcbSolderMaskColor; label: string; hex: string }> = [
  { id: "green", label: "Green", hex: "#135d32" },
  { id: "purple", label: "OSHPark", hex: "#4b1f6f" },
  { id: "blue", label: "Navy", hex: "#103771" },
  { id: "black", label: "Matte", hex: "#16181d" },
  { id: "red", label: "Crimson", hex: "#851717" },
];

const CamLayerPreview: React.FC<{
  layout?: PCBLayout | null;
  gerber?: GerberInspectionSummary | null;
  solderMaskColor: PcbSolderMaskColor;
  isDark: boolean;
}> = ({ layout, gerber, solderMaskColor, isDark }) => {
  const [showTopCu, setShowTopCu] = useState(true);
  const [showBotCu, setShowBotCu] = useState(true);
  const [showPads, setShowPads] = useState(true);
  const [showVias, setShowVias] = useState(true);
  const [showOutline, setShowOutline] = useState(true);

  const bounds = useMemo(() => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const add = (x: number, y: number, pad = 2) => {
      if (x - pad < minX) minX = x - pad;
      if (x + pad > maxX) maxX = x + pad;
      if (y - pad < minY) minY = y - pad;
      if (y + pad > maxY) maxY = y + pad;
    };
    if (layout) {
      for (const [x, y] of layout.outline?.vertices ?? []) add(x, y, 4);
      for (const p of layout.pads) add(p.center[0], p.center[1], Math.max(p.width, p.height) + 2);
      for (const t of layout.traces) {
        add(t.start[0], t.start[1], 2);
        add(t.end[0], t.end[1], 2);
      }
    } else if (gerber) {
      for (const s of gerber.strokes) {
        add(s.start.x, s.start.y, 4);
        add(s.end.x, s.end.y, 4);
      }
      for (const f of gerber.flashes) add(f.center.x, f.center.y, Math.max(f.widthMm, f.heightMm) + 4);
    }
    if (!Number.isFinite(minX)) {
      minX = 0;
      maxX = 100;
      minY = 0;
      maxY = 60;
    }
    return { minX, minY, w: Math.max(10, maxX - minX), h: Math.max(10, maxY - minY) };
  }, [layout, gerber]);

  const maskFill = SOLDERMASK_SWATCHES.find((s) => s.id === solderMaskColor)?.hex ?? "#135d32";

  return (
    <div
      style={{
        border: `1px solid ${isDark ? "#30363d" : "#d0d7de"}`,
        borderRadius: 8,
        overflow: "hidden",
        background: isDark ? "#080c12" : "#0f172a",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "6px 10px",
          borderBottom: "1px solid rgba(255,255,255,0.08)",
          background: "rgba(15,23,42,0.85)",
          color: "#e2e8f0",
          fontSize: 11,
          flexWrap: "wrap",
          gap: 6,
        }}
      >
        <span style={{ fontWeight: 700 }}>2D CAM / Gerber Layer Preview</span>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {[
            { label: "Top Cu", color: "#ef4444", active: showTopCu, toggle: () => setShowTopCu((v) => !v) },
            { label: "Bot Cu", color: "#38bdf8", active: showBotCu, toggle: () => setShowBotCu((v) => !v) },
            { label: "Pads", color: "#f59e0b", active: showPads, toggle: () => setShowPads((v) => !v) },
            { label: "Vias", color: "#fde047", active: showVias, toggle: () => setShowVias((v) => !v) },
            { label: "Outline", color: "#e2e8f0", active: showOutline, toggle: () => setShowOutline((v) => !v) },
          ].map((l) => (
            <button
              key={l.label}
              type="button"
              onClick={l.toggle}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "2px 7px",
                borderRadius: 999,
                border: `1px solid ${l.active ? l.color : "rgba(255,255,255,0.16)"}`,
                background: l.active ? "rgba(255,255,255,0.08)" : "transparent",
                color: l.active ? "#f8fafc" : "#64748b",
                fontSize: 10,
                cursor: "pointer",
              }}
            >
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: "50%",
                  backgroundColor: l.color,
                  opacity: l.active ? 1 : 0.3,
                }}
              />
              {l.label}
            </button>
          ))}
        </div>
      </div>

      <svg
        viewBox={`${bounds.minX} ${bounds.minY} ${bounds.w} ${bounds.h}`}
        style={{ width: "100%", height: 185, display: "block" }}
        preserveAspectRatio="xMidYMid meet"
      >
        {/* Board substrate preview */}
        {layout?.outline && layout.outline.vertices.length >= 3 && (
          <polygon
            points={layout.outline.vertices.map(([x, y]) => `${x},${y}`).join(" ")}
            fill={maskFill}
            fillOpacity={0.32}
            stroke={showOutline ? "#eab308" : "none"}
            strokeWidth={Math.max(0.25, bounds.w * 0.0022)}
          />
        )}

        {/* Bottom copper traces */}
        {showBotCu &&
          layout?.traces
            .filter((t) => t.layer.toLowerCase().includes("bottom") || t.layer === "B.Cu")
            .map((t, i) => (
              <line
                key={`b-${i}`}
                x1={t.start[0]}
                y1={t.start[1]}
                x2={t.end[0]}
                y2={t.end[1]}
                stroke="#38bdf8"
                strokeWidth={Math.max(0.25, t.width)}
                strokeLinecap="round"
                strokeOpacity={0.85}
              />
            ))}

        {/* Top copper traces */}
        {showTopCu &&
          layout?.traces
            .filter((t) => !(t.layer.toLowerCase().includes("bottom") || t.layer === "B.Cu"))
            .map((t, i) => (
              <line
                key={`t-${i}`}
                x1={t.start[0]}
                y1={t.start[1]}
                x2={t.end[0]}
                y2={t.end[1]}
                stroke="#ef4444"
                strokeWidth={Math.max(0.25, t.width)}
                strokeLinecap="round"
                strokeOpacity={0.92}
              />
            ))}

        {/* Raw Gerber strokes */}
        {showTopCu &&
          gerber?.strokes.map((s, i) => (
            <line
              key={`gs-${i}`}
              x1={s.start.x}
              y1={s.start.y}
              x2={s.end.x}
              y2={s.end.y}
              stroke="#ef4444"
              strokeWidth={Math.max(0.25, s.widthMm)}
              strokeLinecap="round"
            />
          ))}

        {/* Pads & drills */}
        {showPads &&
          layout?.pads.map((p, i) => (
            <g key={`p-${i}`}>
              {p.shape === "circle" ? (
                <circle cx={p.center[0]} cy={p.center[1]} r={Math.max(0.3, p.width * 0.5)} fill="#f59e0b" />
              ) : (
                <rect
                  x={p.center[0] - p.width * 0.5}
                  y={p.center[1] - p.height * 0.5}
                  width={p.width}
                  height={p.height}
                  rx={0.15}
                  fill="#f59e0b"
                />
              )}
              {p.drill > 0 && <circle cx={p.center[0]} cy={p.center[1]} r={p.drill * 0.45} fill="#080c12" />}
            </g>
          ))}

        {/* Raw Gerber flashes */}
        {showPads &&
          gerber?.flashes.map((f, i) =>
            f.shape === "C" ? (
              <circle
                key={`gf-${i}`}
                cx={f.center.x}
                cy={f.center.y}
                r={Math.max(0.3, f.widthMm * 0.5)}
                fill="#f59e0b"
              />
            ) : (
              <rect
                key={`gf-${i}`}
                x={f.center.x - f.widthMm * 0.5}
                y={f.center.y - f.heightMm * 0.5}
                width={f.widthMm}
                height={f.heightMm}
                fill="#f59e0b"
              />
            ),
          )}

        {/* Vias */}
        {showVias &&
          layout?.vias.map((v, i) => (
            <g key={`v-${i}`}>
              <circle cx={v.center[0]} cy={v.center[1]} r={v.drill * 0.5 + v.annularRing} fill="#fde047" />
              <circle cx={v.center[0]} cy={v.center[1]} r={v.drill * 0.45} fill="#080c12" />
            </g>
          ))}
      </svg>
    </div>
  );
};

export const PcbTapeoutPanel: React.FC<PcbTapeoutPanelProps> = ({
  source,
  dialect,
  projectFiles,
  activeFileName,
  colorMode,
  solderMaskColor = "green",
  initialMode = "tapeout",
  onChangeSolderMaskColor,
  onSourceChange,
  onUpdateProjectFile,
  onOpenInVr,
}) => {
  const isDark = colorMode === "dark";
  const [panelMode, setPanelMode] = useState<"tapeout" | "editor" | "studio">(initialMode);
  const [drcPreset, setDrcPreset] = useState<"standard" | "hdi">("standard");
  const [autoRoute, setAutoRoute] = useState<boolean>(true);
  const [layerPeelMm, setLayerPeelMm] = useState<number>(0);
  const [showVrSignoffOverlays, setShowVrSignoffOverlays] = useState<boolean>(false);
  const [activeTab, setActiveTab] = useState<OutputTab>("gerber");
  const [supplyQty, setSupplyQty] = useState<number>(10);
  const [nyquistGHz, setNyquistGHz] = useState<number>(5);
  const [targetZ0Ohm, setTargetZ0Ohm] = useState<number>(50);
  const [z0TolOhm, setZ0TolOhm] = useState<number>(10);
  const [maxDiffSkewMm, setMaxDiffSkewMm] = useState<number>(0.5);
  const [maxViasPerNet, setMaxViasPerNet] = useState<number>(4);
  const [ibisBufferOverride, setIbisBufferOverride] = useState<string | null>(null);
  const [ibisEditorOpen, setIbisEditorOpen] = useState<boolean>(false);
  const [ibisDriverModel, setIbisDriverModel] = useState<string>("");
  const [ibisCorner, setIbisCorner] = useState<IbisCorner>("typ");
  const [ibisDataRateGbps, setIbisDataRateGbps] = useState<number>(5);
  const [ibisChannelLengthMm, setIbisChannelLengthMm] = useState<number>(50);
  const [panelRows, setPanelRows] = useState<number>(2);
  const [panelCols, setPanelCols] = useState<number>(2);
  const [panelStyle, setPanelStyle] = useState<PanelSeparationStyle>("v-score");
  const crossProbe = useMemo(() => createCrossProbeChannel(), []);
  const [selectedGerberIdx, setSelectedGerberIdx] = useState<number>(0);
  const [result, setResult] = useState<PcbDialectSceneAndTapeout | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const isKiCadSchematic = dialect === "kicad" && source.trimStart().startsWith("(kicad_sch");

  useEffect(() => {
    if (
      (dialect !== "kicad" || isKiCadSchematic) &&
      (activeTab === "supply" ||
        activeTab === "via_em" ||
        activeTab === "fab_drawing" ||
        activeTab === "constraints" ||
        activeTab === "ibis")
    ) {
      setActiveTab("gerber");
    }
  }, [dialect, isKiCadSchematic, activeTab]);

  const supplyReport = useMemo<SupplyChainBomReport | null>(() => {
    if (dialect !== "kicad" || isKiCadSchematic || activeTab !== "supply") {
      return null;
    }
    try {
      return enrichBoardBomSync(source, { quantity: supplyQty });
    } catch {
      return null;
    }
  }, [dialect, isKiCadSchematic, activeTab, source, supplyQty]);

  const viaEmReport = useMemo<BoardViaEmReport | null>(() => {
    if (dialect !== "kicad" || isKiCadSchematic || activeTab !== "via_em") {
      return null;
    }
    try {
      const board = parseKiCadBoard(source);
      return analyzeBoardHighSpeedVias(board, { nyquistGHz });
    } catch {
      return null;
    }
  }, [dialect, isKiCadSchematic, activeTab, source, nyquistGHz]);

  const fabDrawingReport = useMemo<FabDrawingResult | null>(() => {
    if (dialect !== "kicad" || isKiCadSchematic || activeTab !== "fab_drawing") {
      return null;
    }
    try {
      return generateKiCadFabDrawing(source, {
        title: activeFileName?.replace(/\.[^.]+$/, "") || "KiCad_Board",
      });
    } catch {
      return null;
    }
  }, [dialect, isKiCadSchematic, activeTab, source, activeFileName]);

  const constraintReport = useMemo<ConstraintAuditReport | null>(() => {
    if (dialect !== "kicad" || isKiCadSchematic || activeTab !== "constraints") {
      return null;
    }
    try {
      const board = parseKiCadBoard(source);
      const diffPairs = detectDiffPairsFromNets(
        board.nets.map((n) => n.name),
        maxDiffSkewMm,
      );
      return evaluateHighSpeedConstraints(board, {
        netClasses: [
          {
            name: "DEFAULT_HS",
            nets: ["*"],
            targetZ0Ohm,
            z0TolOhm,
            maxViasPerNet,
          },
        ],
        ...(diffPairs.length > 0 ? { diffPairs } : {}),
      });
    } catch {
      return null;
    }
  }, [dialect, isKiCadSchematic, activeTab, source, targetZ0Ohm, z0TolOhm, maxDiffSkewMm, maxViasPerNet]);

  const projectIbisEntry = useMemo(() => findProjectIbisEntry(projectFiles), [projectFiles]);

  const activeIbisSource = ibisBufferOverride ?? projectIbisEntry?.content ?? DEFAULT_STARTER_IBIS;

  const parsedIbis = useMemo(() => {
    if (dialect !== "kicad" || isKiCadSchematic || activeTab !== "ibis") {
      return null;
    }
    try {
      return parseIbisFile(activeIbisSource);
    } catch {
      return null;
    }
  }, [dialect, isKiCadSchematic, activeTab, activeIbisSource]);

  const ibisModelNames = useMemo(() => (parsedIbis ? Object.keys(parsedIbis.models) : []), [parsedIbis]);

  const resolvedDriverModel = useMemo(() => {
    if (!parsedIbis || ibisModelNames.length === 0) return "";
    if (ibisDriverModel && parsedIbis.models[ibisDriverModel]) {
      return ibisDriverModel;
    }
    const nonInput = ibisModelNames.find((name) => {
      const mt = parsedIbis.models[name]?.modelType.toLowerCase() ?? "";
      return !mt.includes("input") && !mt.includes("terminator");
    });
    return nonInput ?? ibisModelNames[0] ?? "";
  }, [parsedIbis, ibisModelNames, ibisDriverModel]);

  const resolvedReceiverModel = useMemo(() => {
    if (!parsedIbis) return undefined;
    return ibisModelNames.find((name) => {
      if (name === resolvedDriverModel) return false;
      const mt = parsedIbis.models[name]?.modelType.toLowerCase() ?? "";
      return mt.includes("input");
    });
  }, [parsedIbis, ibisModelNames, resolvedDriverModel]);

  const ibisEyeState = useMemo<{ result: IbisEyeResult | null; error: string | null }>(() => {
    if (dialect !== "kicad" || isKiCadSchematic || activeTab !== "ibis" || !parsedIbis || !resolvedDriverModel) {
      return { result: null, error: null };
    }
    try {
      const res = simulateIbisChannel({
        ibis: parsedIbis,
        driverModelName: resolvedDriverModel,
        ...(resolvedReceiverModel ? { receiverModelName: resolvedReceiverModel } : {}),
        corner: ibisCorner,
        dataRateGbps: ibisDataRateGbps,
        channelLengthMm: ibisChannelLengthMm,
        channelZ0Ohm: 50,
        attenuationDbPerMmAt10GHz: 0.035,
        er: 4.0,
      });
      return { result: res, error: null };
    } catch (err) {
      return { result: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [
    dialect,
    isKiCadSchematic,
    activeTab,
    parsedIbis,
    resolvedDriverModel,
    resolvedReceiverModel,
    ibisCorner,
    ibisDataRateGbps,
    ibisChannelLengthMm,
  ]);

  const panelResult = useMemo<PanelizeResult | null>(() => {
    if (activeTab !== "panelize" || !result?.tapeout?.layout) {
      return null;
    }
    try {
      return panelizePcbLayout(result.tapeout.layout, {
        rows: panelRows,
        cols: panelCols,
        separationStyle: panelStyle,
      });
    } catch {
      return null;
    }
  }, [activeTab, result, panelRows, panelCols, panelStyle]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const timer = setTimeout(() => {
      void runPcbDialectPipeline(dialect, source, {
        projectFiles,
        activeFileName,
        drcPreset,
        autoRoute,
        solderMaskColor,
        layerPeelMm,
        includeVrSignoffOverlays: showVrSignoffOverlays,
      })
        .then((res) => {
          if (cancelled) return;
          setResult(res);
          setSelectedGerberIdx(0);
          setLoading(false);
        })
        .catch((err) => {
          if (cancelled) return;
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        });
    }, 120);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    dialect,
    source,
    projectFiles,
    activeFileName,
    drcPreset,
    autoRoute,
    solderMaskColor,
    layerPeelMm,
    showVrSignoffOverlays,
  ]);

  const palette = useMemo(
    () => ({
      bg: isDark ? "var(--ms-bg, #0d1117)" : "var(--ms-bg, #ffffff)",
      surface: isDark ? "var(--ms-bg-alt, #161b22)" : "var(--ms-bg-alt, #f6f8fa)",
      border: isDark ? "var(--ms-border, #30363d)" : "var(--ms-border, #d0d7de)",
      text: isDark ? "var(--ms-text-1, #e6edf3)" : "var(--ms-text-1, #1f2328)",
      muted: isDark ? "var(--ms-text-2, #8b949e)" : "var(--ms-text-2, #656d76)",
      accent: isDark ? "var(--ms-status-pass-fg, #34d399)" : "var(--ms-status-pass-fg, #047857)",
      accentSoft: isDark
        ? "var(--ms-status-pass-bg, rgba(52, 211, 153, 0.14))"
        : "var(--ms-status-pass-bg, rgba(5, 150, 105, 0.10))",
      warn: isDark ? "var(--ms-status-warn-fg, #fbbf24)" : "var(--ms-status-warn-fg, #92400e)",
      err: isDark ? "var(--ms-status-fail-fg, #fb7185)" : "var(--ms-status-fail-fg, #be123c)",
      codeBg: isDark ? "var(--ms-bg-soft, #0b0f14)" : "var(--ms-bg-soft, #f3f4f6)",
    }),
    [isDark],
  );

  const tapeout = result?.tapeout ?? null;
  const gbr = result?.gerberSummary ?? null;
  const activeGerberFile = tapeout?.gerberFiles[selectedGerberIdx] ?? tapeout?.gerberFiles[0] ?? null;

  const handleDownloadFabBundle = () => {
    if (!tapeout) return;
    const bundle = new Map<string, string>();
    for (const f of tapeout.gerberFiles) {
      bundle.set(`gerbers/${f.filename}`, f.content);
    }
    bundle.set("ipc2581/board.ipc2581.xml", tapeout.ipc2581Xml);
    bundle.set("assembly/pick_and_place_cpl.csv", tapeout.jlcpcbCplCsv);
    for (const [k, v] of tapeout.odbArchive.files.entries()) {
      bundle.set(`odbpp/${k}`, v);
    }
    const tarBytes = packUstarArchive(bundle);
    const stem = (activeFileName?.replace(/\.[^.]+$/, "") || "pcb_design").toLowerCase();
    downloadBlob(`${stem}_fab_package.tar`, tarBytes, "application/x-tar");
  };

  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        height: "100%",
        width: "100%",
        overflowY: "auto",
        boxSizing: "border-box",
        background: palette.bg,
        color: palette.text,
        padding: "14px 16px",
        fontFamily: "var(--ms-font-sans, -apple-system, BlinkMacSystemFont, sans-serif)",
        fontSize: 12,
        display: "flex",
        flexDirection: "column",
        gap: 12,
      }}
    >
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <div>
          <div style={{ fontWeight: 700, fontSize: 14, display: "flex", alignItems: "center", gap: 8 }}>
            <span>PCB Tapeout &amp; Fab Signoff</span>
            <span
              style={{
                fontSize: 10,
                fontWeight: 600,
                padding: "2px 7px",
                borderRadius: 999,
                background: palette.accentSoft,
                color: palette.accent,
                textTransform: "uppercase",
              }}
            >
              {dialect === "atopile" ? "Auto-Place + Route" : dialect === "gerber" ? "RS-274X DFM" : "KiCad → Fab"}
            </span>
          </div>
          <div style={{ color: palette.muted, fontSize: 11, marginTop: 2 }}>
            {dialect === "gerber"
              ? "Photoplotter copper geometry, 2D CAM preview & IPC-2221 DFM verification"
              : "Live Auto-Layout, 2D CAM Preview, DRC/LVS signoff, RS-274X Gerbers, IPC-2581C, ODB++ & JLCPCB CPL"}
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <div
            style={{
              display: "inline-flex",
              borderRadius: 6,
              border: `1px solid ${palette.border}`,
              overflow: "hidden",
              background: palette.surface,
            }}
          >
            {(
              [
                { id: "tapeout", label: "Tapeout & Fab" },
                { id: "editor", label: isKiCadSchematic ? "Interactive Schematic" : "Interactive PCB" },
                { id: "studio", label: "AI & Studio" },
              ] as const
            ).map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setPanelMode(m.id)}
                style={{
                  padding: "3px 9px",
                  fontSize: 11,
                  fontWeight: panelMode === m.id ? 600 : 500,
                  border: "none",
                  cursor: "pointer",
                  background: panelMode === m.id ? palette.accentSoft : "transparent",
                  color: panelMode === m.id ? palette.accent : palette.muted,
                }}
              >
                {m.label}
              </button>
            ))}
          </div>
          {onChangeSolderMaskColor && (
            <select
              aria-label="Soldermask finish"
              value={solderMaskColor}
              onChange={(e) => onChangeSolderMaskColor(e.target.value as PcbSolderMaskColor)}
              style={{
                background: palette.surface,
                color: palette.text,
                colorScheme: isDark ? "dark" : "light",
                border: `1px solid ${palette.border}`,
                borderRadius: 6,
                padding: "3px 8px",
                fontSize: 11,
              }}
            >
              {SOLDERMASK_SWATCHES.map((s) => (
                <option key={s.id} value={s.id} style={{ backgroundColor: palette.surface, color: palette.text }}>
                  Mask: {s.label}
                </option>
              ))}
            </select>
          )}
          {dialect !== "gerber" && (
            <>
              <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, cursor: "pointer" }}>
                <input type="checkbox" checked={autoRoute} onChange={(e) => setAutoRoute(e.target.checked)} />
                Auto-Route
              </label>
              <label
                title="Explode Z-axis stackup layers in 3D/VR view"
                style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}
              >
                Peel
                <input
                  aria-label="3D Layer Peel (mm)"
                  type="range"
                  min={0}
                  max={10}
                  step={0.5}
                  value={layerPeelMm}
                  onChange={(e) => setLayerPeelMm(Number(e.target.value))}
                  style={{ width: 58 }}
                />
                <span style={{ fontFamily: "var(--ms-font-mono, monospace)", fontSize: 10 }}>
                  {layerPeelMm.toFixed(1)}mm
                </span>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={showVrSignoffOverlays}
                  onChange={(e) => setShowVrSignoffOverlays(e.target.checked)}
                />
                VR Signoff Pins
              </label>
              <select
                aria-label="DRC Rule Preset"
                value={drcPreset}
                onChange={(e) => setDrcPreset(e.target.value as "standard" | "hdi")}
                style={{
                  background: palette.surface,
                  color: palette.text,
                  colorScheme: isDark ? "dark" : "light",
                  border: `1px solid ${palette.border}`,
                  borderRadius: 6,
                  padding: "3px 8px",
                  fontSize: 11,
                }}
              >
                <option value="standard" style={{ backgroundColor: palette.surface, color: palette.text }}>
                  DRC: Standard CM (6 mil)
                </option>
                <option value="hdi" style={{ backgroundColor: palette.surface, color: palette.text }}>
                  DRC: Advanced HDI (3 mil)
                </option>
              </select>
              {tapeout && (
                <button
                  type="button"
                  onClick={handleDownloadFabBundle}
                  style={{
                    padding: "4px 10px",
                    borderRadius: 6,
                    border: `1px solid ${palette.accent}`,
                    background: palette.accentSoft,
                    color: palette.accent,
                    fontWeight: 600,
                    fontSize: 11,
                    cursor: "pointer",
                  }}
                >
                  Download Fab Package (.tar)
                </button>
              )}
            </>
          )}
          {onOpenInVr && (
            <button
              type="button"
              onClick={onOpenInVr}
              title="Open PCB in Engineering VR Rotunda"
              style={{
                padding: "4px 10px",
                borderRadius: 6,
                border: `1px solid ${isDark ? "rgba(56, 189, 248, 0.45)" : "rgba(2, 132, 199, 0.45)"}`,
                background: isDark ? "rgba(8, 145, 178, 0.22)" : "rgba(14, 165, 233, 0.12)",
                color: isDark ? "#7dd3fc" : "#0369a1",
                fontWeight: 600,
                fontSize: 11,
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
              }}
            >
              Open in VR
            </button>
          )}
        </div>
      </div>

      {error && (
        <div
          style={{
            padding: "8px 10px",
            borderRadius: 6,
            border: `1px solid ${palette.err}`,
            color: palette.err,
            background: isDark ? "rgba(248,81,73,0.1)" : "rgba(207,34,46,0.06)",
          }}
        >
          {error}
        </div>
      )}

      {loading && !result && (
        <div style={{ color: palette.muted, padding: "12px 0" }}>Running PCB tapeout &amp; verification…</div>
      )}

      {panelMode === "studio" ? (
        <PcbStudioOverlay
          kicadSexpr={dialect === "kicad" && !isKiCadSchematic ? source : undefined}
          layout={tapeout?.layout ?? null}
          colorMode={colorMode}
          onApplyPcb={(kicadPcb, kicadSch) => {
            onSourceChange?.(kicadPcb);
            if (kicadSch && activeFileName) {
              const schName = activeFileName.replace(/\.kicad_pcb$/i, ".kicad_sch");
              if (schName !== activeFileName) {
                onUpdateProjectFile?.(schName, kicadSch);
              }
            }
            setPanelMode("tapeout");
          }}
          onClose={() => setPanelMode("tapeout")}
        />
      ) : panelMode === "editor" ? (
        isKiCadSchematic ? (
          <InteractiveSchematicCanvas
            source={source}
            projectFiles={projectFiles}
            activeFileName={activeFileName}
            colorMode={colorMode}
            crossProbe={crossProbe}
            onApplySource={onSourceChange}
            onUpdateProjectFile={onUpdateProjectFile}
          />
        ) : tapeout?.layout ? (
          <InteractivePcbCanvas
            layout={tapeout.layout}
            originalSource={source}
            projectFiles={projectFiles}
            dialect={dialect}
            solderMaskColor={solderMaskColor}
            colorMode={colorMode}
            crossProbe={crossProbe}
            onApplySource={onSourceChange}
            onUpdateProjectFile={onUpdateProjectFile}
          />
        ) : !loading ? (
          <div style={{ color: palette.muted, padding: "12px 0" }}>
            No editable PCB layout available for the current file.
          </div>
        ) : null
      ) : (
        <>
          {/* Interactive 2D CAM / Gerber Layer Preview */}
          {(tapeout?.layout || gbr) && (
            <CamLayerPreview
              layout={tapeout?.layout ?? null}
              gerber={gbr}
              solderMaskColor={solderMaskColor}
              isDark={isDark}
            />
          )}

          {/* Gerber-only summary */}
          {gbr && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(115px, 1fr))", gap: 8 }}>
                {[
                  { label: "Board Span", value: `${gbr.boardWidthMm} × ${gbr.boardHeightMm} mm` },
                  { label: "Copper Strokes", value: String(gbr.traceCount) },
                  { label: "Flashed Pads", value: String(gbr.padCount) },
                  { label: "Trace Length", value: `${gbr.traceLengthMm} mm` },
                  { label: "Copper Area", value: `${gbr.copperAreaMm2} mm²` },
                  {
                    label: "DFM Status",
                    value: gbr.diagnostics.length === 0 ? "PASS (0 issues)" : `${gbr.diagnostics.length} findings`,
                    color: gbr.diagnostics.length === 0 ? palette.accent : palette.warn,
                  },
                ].map((m) => (
                  <div
                    key={m.label}
                    style={{
                      background: palette.surface,
                      border: `1px solid ${palette.border}`,
                      borderRadius: 8,
                      padding: "8px 10px",
                    }}
                  >
                    <div style={{ fontSize: 10, color: palette.muted, textTransform: "uppercase" }}>{m.label}</div>
                    <div style={{ fontSize: 13, fontWeight: 700, marginTop: 2, color: m.color ?? palette.text }}>
                      {m.value}
                    </div>
                  </div>
                ))}
              </div>

              <div
                style={{
                  background: palette.surface,
                  border: `1px solid ${palette.border}`,
                  borderRadius: 8,
                  padding: "10px 12px",
                }}
              >
                <div style={{ fontWeight: 600, marginBottom: 6 }}>IPC-2221 Gerber DFM Diagnostics</div>
                {gbr.diagnostics.length === 0 ? (
                  <div style={{ color: palette.accent }}>
                    ✓ Zero DFM issues detected across aperture, trace, and region checks.
                  </div>
                ) : (
                  <ul style={{ margin: 0, paddingLeft: 16, display: "flex", flexDirection: "column", gap: 4 }}>
                    {gbr.diagnostics.map((d, i) => (
                      <li key={i} style={{ color: d.severity === "error" ? palette.err : palette.warn }}>
                        <strong>[{d.code}]</strong> {d.message}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

          {/* Full KiCad / atopile Tapeout view */}
          {tapeout && (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 8 }}>
                {[
                  {
                    label: "Board Size",
                    value: `${tapeout.metrics.boardWidthMm} × ${tapeout.metrics.boardHeightMm} mm`,
                  },
                  { label: "Components", value: String(tapeout.metrics.componentCount) },
                  { label: "Nets / Pads", value: `${tapeout.metrics.netCount} / ${tapeout.metrics.padCount}` },
                  { label: "Traces / Vias", value: `${tapeout.metrics.traceCount} / ${tapeout.metrics.viaCount}` },
                  { label: "Copper Length", value: `${tapeout.metrics.totalTraceLengthMm} mm` },
                  {
                    label: "DRC Signoff",
                    value: tapeout.metrics.drcPassed
                      ? `PASS (${tapeout.metrics.drcWarnings}w)`
                      : `${tapeout.metrics.drcErrors} ERR`,
                    color: tapeout.metrics.drcPassed ? palette.accent : palette.err,
                  },
                  {
                    label: "LVS Check",
                    value: tapeout.metrics.lvsPassed ? "MATCH" : "MISMATCH",
                    color: tapeout.metrics.lvsPassed ? palette.accent : palette.err,
                  },
                  {
                    label: "Fab Files",
                    value: `${tapeout.metrics.gerberFileCount} Gerbers`,
                    color: palette.accent,
                  },
                ].map((m) => (
                  <div
                    key={m.label}
                    style={{
                      background: palette.surface,
                      border: `1px solid ${palette.border}`,
                      borderRadius: 8,
                      padding: "7px 10px",
                    }}
                  >
                    <div style={{ fontSize: 10, color: palette.muted, textTransform: "uppercase" }}>{m.label}</div>
                    <div style={{ fontSize: 13, fontWeight: 700, marginTop: 2, color: m.color ?? palette.text }}>
                      {m.value}
                    </div>
                  </div>
                ))}
              </div>

              {/* Output Format Tabs */}
              <div
                style={{
                  display: "flex",
                  gap: 6,
                  borderBottom: `1px solid ${palette.border}`,
                  paddingBottom: 6,
                  flexWrap: "wrap",
                }}
              >
                {(
                  [
                    ["gerber", `Gerber / Drill (${tapeout.gerberFiles.length})`],
                    ["ipc2581", "IPC-2581C XML"],
                    ["odb", `ODB++ (${tapeout.odbArchive.files.size} files)`],
                    ["cpl", `JLCPCB CPL (${tapeout.centroidRecords.length})`],
                    ["signoff", `DRC / LVS (${tapeout.drc.violations.length})`],
                    ...(dialect === "kicad" && !isKiCadSchematic
                      ? ([
                          ["supply", "Supply Chain"],
                          ["via_em", "3D Via EM"],
                          ["fab_drawing", "Fab Drawing"],
                          ["constraints", "Constraints"],
                          ["ibis", "IBIS Eye"],
                        ] as const)
                      : []),
                    ["panelize", "Panelize"],
                  ] as ReadonlyArray<readonly [OutputTab, string]>
                ).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setActiveTab(id)}
                    style={{
                      padding: "4px 10px",
                      borderRadius: 6,
                      border: `1px solid ${activeTab === id ? palette.accent : palette.border}`,
                      background: activeTab === id ? palette.accentSoft : palette.surface,
                      color: activeTab === id ? palette.accent : palette.text,
                      fontWeight: activeTab === id ? 600 : 500,
                      fontSize: 11,
                      cursor: "pointer",
                    }}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {/* Tab Body */}
              {activeTab === "gerber" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8, flex: 1, minHeight: 160 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                      {tapeout.gerberFiles.map((f, idx) => (
                        <button
                          key={f.filename}
                          type="button"
                          onClick={() => setSelectedGerberIdx(idx)}
                          style={{
                            padding: "3px 8px",
                            borderRadius: 5,
                            border: `1px solid ${idx === selectedGerberIdx ? palette.accent : palette.border}`,
                            background: idx === selectedGerberIdx ? palette.accentSoft : "transparent",
                            color: idx === selectedGerberIdx ? palette.accent : palette.muted,
                            fontSize: 11,
                            cursor: "pointer",
                          }}
                        >
                          {f.filename}
                        </button>
                      ))}
                    </div>
                    {activeGerberFile && (
                      <button
                        type="button"
                        onClick={() => downloadBlob(activeGerberFile.filename, activeGerberFile.content)}
                        style={{
                          padding: "3px 9px",
                          borderRadius: 5,
                          border: `1px solid ${palette.border}`,
                          background: palette.surface,
                          color: palette.text,
                          fontSize: 11,
                          cursor: "pointer",
                        }}
                      >
                        Download {activeGerberFile.filename}
                      </button>
                    )}
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      padding: 10,
                      borderRadius: 6,
                      background: palette.codeBg,
                      border: `1px solid ${palette.border}`,
                      fontFamily: "var(--ms-font-mono, monospace)",
                      fontSize: 11,
                      overflow: "auto",
                      maxHeight: 240,
                      whiteSpace: "pre",
                    }}
                  >
                    {activeGerberFile ? activeGerberFile.content.slice(0, 6000) : "No Gerber layers generated."}
                  </pre>
                </div>
              )}

              {activeTab === "ipc2581" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ color: palette.muted, fontSize: 11 }}>
                      Single-file IPC-2581C intelligent PCB fabrication &amp; assembly handoff (
                      {tapeout.ipc2581Xml.length.toLocaleString()} bytes)
                    </span>
                    <button
                      type="button"
                      onClick={() => downloadBlob("board.ipc2581.xml", tapeout.ipc2581Xml, "application/xml")}
                      style={{
                        padding: "3px 9px",
                        borderRadius: 5,
                        border: `1px solid ${palette.border}`,
                        background: palette.surface,
                        color: palette.text,
                        fontSize: 11,
                        cursor: "pointer",
                      }}
                    >
                      Download IPC-2581 XML
                    </button>
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      padding: 10,
                      borderRadius: 6,
                      background: palette.codeBg,
                      border: `1px solid ${palette.border}`,
                      fontFamily: "var(--ms-font-mono, monospace)",
                      fontSize: 11,
                      overflow: "auto",
                      maxHeight: 240,
                    }}
                  >
                    {tapeout.ipc2581Xml.slice(0, 6000)}
                  </pre>
                </div>
              )}

              {activeTab === "odb" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  <div style={{ color: palette.muted, fontSize: 11 }}>
                    ODB++ Job Archive ({tapeout.odbArchive.files.size} structured fab files)
                  </div>
                  <div
                    style={{
                      background: palette.codeBg,
                      border: `1px solid ${palette.border}`,
                      borderRadius: 6,
                      padding: 10,
                      maxHeight: 240,
                      overflowY: "auto",
                      fontFamily: "var(--ms-font-mono, monospace)",
                      fontSize: 11,
                    }}
                  >
                    {Array.from(tapeout.odbArchive.files.entries()).map(([path, content]) => (
                      <div key={path} style={{ display: "flex", justifyContent: "space-between", padding: "2px 0" }}>
                        <span>{path}</span>
                        <span style={{ color: palette.muted }}>{content.length} B</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {activeTab === "cpl" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ color: palette.muted, fontSize: 11 }}>
                      JLCPCB-compatible Pick-and-Place Centroid CSV ({tapeout.centroidRecords.length} placements)
                    </span>
                    <button
                      type="button"
                      onClick={() => downloadBlob("pick_and_place_cpl.csv", tapeout.jlcpcbCplCsv, "text/csv")}
                      style={{
                        padding: "3px 9px",
                        borderRadius: 5,
                        border: `1px solid ${palette.border}`,
                        background: palette.surface,
                        color: palette.text,
                        fontSize: 11,
                        cursor: "pointer",
                      }}
                    >
                      Download CPL CSV
                    </button>
                  </div>
                  <pre
                    style={{
                      margin: 0,
                      padding: 10,
                      borderRadius: 6,
                      background: palette.codeBg,
                      border: `1px solid ${palette.border}`,
                      fontFamily: "var(--ms-font-mono, monospace)",
                      fontSize: 11,
                      overflow: "auto",
                      maxHeight: 240,
                    }}
                  >
                    {tapeout.jlcpcbCplCsv}
                  </pre>
                </div>
              )}

              {activeTab === "signoff" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <div style={{ fontSize: 11, color: palette.muted }}>
                    VF2 LVS Graph Isomorphism: {tapeout.lvs.equivalent ? "✓ Equivalent" : "✗ Mismatch"} (
                    {tapeout.lvs.schematicNodes} schematic nodes ↔ {tapeout.lvs.layoutNodes} layout nodes) · DRC Pass
                    Rate: {(tapeout.drc.passRate * 100).toFixed(1)}%
                  </div>
                  {tapeout.drc.violations.length === 0 ? (
                    <div
                      style={{
                        color: palette.accent,
                        padding: 8,
                        background: palette.surface,
                        borderRadius: 6,
                        border: `1px solid ${palette.border}`,
                      }}
                    >
                      ✓ Zero DRC violations detected under {drcPreset === "hdi" ? "Advanced HDI" : "Standard CM"} rules.
                    </div>
                  ) : (
                    <div
                      style={{
                        background: palette.surface,
                        border: `1px solid ${palette.border}`,
                        borderRadius: 6,
                        padding: 10,
                        maxHeight: 220,
                        overflowY: "auto",
                        display: "flex",
                        flexDirection: "column",
                        gap: 4,
                      }}
                    >
                      {tapeout.drc.violations.slice(0, 40).map((v, idx) => (
                        <div key={idx} style={{ color: v.severity === "error" ? palette.err : palette.warn }}>
                          <strong>[{v.rule}]</strong> {v.message}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {activeTab === "supply" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <span style={{ color: palette.muted, fontSize: 11, fontWeight: 600 }}>Build Qty:</span>
                      {([1, 10, 100, 1000] as const).map((qty) => (
                        <button
                          key={qty}
                          type="button"
                          onClick={() => setSupplyQty(qty)}
                          style={{
                            padding: "3px 9px",
                            borderRadius: 5,
                            border: `1px solid ${supplyQty === qty ? palette.accent : palette.border}`,
                            background: supplyQty === qty ? palette.accentSoft : palette.surface,
                            color: supplyQty === qty ? palette.accent : palette.text,
                            fontWeight: supplyQty === qty ? 600 : 500,
                            fontSize: 11,
                            cursor: "pointer",
                          }}
                        >
                          {qty}
                        </button>
                      ))}
                    </div>
                    {supplyReport && (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          onClick={() =>
                            downloadBlob("jlcpcb_bom.csv", supplyReport.jlcpcbBomCsv, "text/csv;charset=utf-8")
                          }
                          style={{
                            padding: "3px 9px",
                            borderRadius: 5,
                            border: `1px solid ${palette.border}`,
                            background: palette.surface,
                            color: palette.text,
                            fontSize: 11,
                            cursor: "pointer",
                          }}
                        >
                          Download JLCPCB BOM (.csv)
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            downloadBlob("digikey_bom.csv", supplyReport.digikeyBomCsv, "text/csv;charset=utf-8")
                          }
                          style={{
                            padding: "3px 9px",
                            borderRadius: 5,
                            border: `1px solid ${palette.border}`,
                            background: palette.surface,
                            color: palette.text,
                            fontSize: 11,
                            cursor: "pointer",
                          }}
                        >
                          Download DigiKey BOM (.csv)
                        </button>
                      </div>
                    )}
                  </div>

                  {!supplyReport ? (
                    <div
                      style={{
                        color: palette.muted,
                        padding: 10,
                        background: palette.surface,
                        border: `1px solid ${palette.border}`,
                        borderRadius: 6,
                        fontSize: 11,
                      }}
                    >
                      Supply-chain BOM analysis is available for valid KiCad PCB boards.
                    </div>
                  ) : (
                    <>
                      <div
                        style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 8 }}
                      >
                        {[
                          { label: "BOM / Board ($)", value: `$${supplyReport.bomCostPerBoardUsd.toFixed(2)}` },
                          { label: "Feeder Fees ($)", value: `$${supplyReport.extendedFeederFeesUsd.toFixed(2)}` },
                          {
                            label: "Total Build ($)",
                            value: `$${supplyReport.totalBuildCostUsd.toFixed(2)}`,
                            color: palette.accent,
                          },
                          {
                            label: "Matched Lines",
                            value: `${supplyReport.matchedLines} / ${supplyReport.uniqueLines}`,
                            color: supplyReport.unmatchedLines === 0 ? palette.accent : palette.warn,
                          },
                          {
                            label: "JLCPCB Basic / Ext",
                            value: `${supplyReport.jlcpcbBasicCount} / ${supplyReport.jlcpcbExtendedCount}`,
                          },
                          {
                            label: "Risks",
                            value: String(supplyReport.risks.length),
                            color:
                              supplyReport.risks.length === 0
                                ? palette.accent
                                : supplyReport.risks.some((r) => r.severity === "error")
                                  ? palette.err
                                  : palette.warn,
                          },
                        ].map((m) => (
                          <div
                            key={m.label}
                            style={{
                              background: palette.surface,
                              border: `1px solid ${palette.border}`,
                              borderRadius: 8,
                              padding: "7px 10px",
                            }}
                          >
                            <div style={{ fontSize: 10, color: palette.muted, textTransform: "uppercase" }}>
                              {m.label}
                            </div>
                            <div
                              style={{ fontSize: 13, fontWeight: 700, marginTop: 2, color: m.color ?? palette.text }}
                            >
                              {m.value}
                            </div>
                          </div>
                        ))}
                      </div>

                      {supplyReport.risks.length > 0 && (
                        <div
                          style={{
                            background: palette.surface,
                            border: `1px solid ${palette.border}`,
                            borderRadius: 6,
                            padding: "8px 10px",
                            maxHeight: 150,
                            overflowY: "auto",
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                          }}
                        >
                          <div style={{ fontWeight: 600, fontSize: 11, marginBottom: 2 }}>
                            Supply-Chain Risk Alerts ({supplyReport.risks.length})
                          </div>
                          {supplyReport.risks.map((risk, idx) => (
                            <div
                              key={`${risk.code}-${idx}`}
                              style={{
                                fontSize: 11,
                                color:
                                  risk.severity === "error"
                                    ? palette.err
                                    : risk.severity === "warning"
                                      ? palette.warn
                                      : palette.muted,
                              }}
                            >
                              <strong>[{risk.code}]</strong> {risk.message}
                              {risk.suggestedAlternates && risk.suggestedAlternates.length > 0 && (
                                <span style={{ color: palette.muted }}>
                                  {" "}
                                  (Alternates: {risk.suggestedAlternates.join(", ")})
                                </span>
                              )}
                            </div>
                          ))}
                        </div>
                      )}

                      {supplyReport.lines.length === 0 ? (
                        <div style={{ color: palette.muted, fontSize: 11 }}>
                          No BOM footprints found on this KiCad board.
                        </div>
                      ) : (
                        <div
                          style={{
                            border: `1px solid ${palette.border}`,
                            borderRadius: 6,
                            overflow: "auto",
                            maxHeight: 280,
                            background: palette.codeBg,
                          }}
                        >
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
                            <thead>
                              <tr
                                style={{
                                  background: palette.surface,
                                  borderBottom: `1px solid ${palette.border}`,
                                  textAlign: "left",
                                  color: palette.muted,
                                }}
                              >
                                {[
                                  "RefDes",
                                  "Value / MPN",
                                  "Footprint",
                                  "Qty",
                                  "SKU / Dist",
                                  "Unit $",
                                  "Stock",
                                  "Tier",
                                ].map((col) => (
                                  <th key={col} style={{ padding: "6px 8px", fontWeight: 600, whiteSpace: "nowrap" }}>
                                    {col}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {supplyReport.lines.map((line) => {
                                const tierLabel =
                                  line.selectedOffer?.jlcpcbPartClass === "basic"
                                    ? "Basic"
                                    : line.selectedOffer?.jlcpcbPartClass === "extended"
                                      ? "Extended"
                                      : line.status === "unmatched"
                                        ? "Unmatched"
                                        : "Std";
                                const tierColor =
                                  tierLabel === "Basic"
                                    ? palette.accent
                                    : tierLabel === "Extended"
                                      ? palette.warn
                                      : tierLabel === "Unmatched"
                                        ? palette.err
                                        : palette.muted;
                                return (
                                  <tr key={line.lineNumber} style={{ borderBottom: `1px solid ${palette.border}` }}>
                                    <td style={{ padding: "5px 8px", fontFamily: "var(--ms-font-mono, monospace)" }}>
                                      {line.refDesList.join(", ")}
                                    </td>
                                    <td style={{ padding: "5px 8px" }}>
                                      <div>{line.value || "—"}</div>
                                      {line.mpn && <div style={{ fontSize: 10, color: palette.muted }}>{line.mpn}</div>}
                                    </td>
                                    <td style={{ padding: "5px 8px", color: palette.muted }}>
                                      {line.footprint || "—"}
                                    </td>
                                    <td style={{ padding: "5px 8px", whiteSpace: "nowrap" }}>
                                      {line.totalRequiredQty}
                                    </td>
                                    <td style={{ padding: "5px 8px", whiteSpace: "nowrap" }}>
                                      {line.selectedOffer
                                        ? `${line.selectedOffer.sku} (${line.selectedOffer.distributor.toUpperCase()})`
                                        : "—"}
                                    </td>
                                    <td
                                      style={{
                                        padding: "5px 8px",
                                        fontFamily: "var(--ms-font-mono, monospace)",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      {line.selectedOffer ? `$${line.unitPriceUsd.toFixed(4)}` : "—"}
                                    </td>
                                    <td style={{ padding: "5px 8px", whiteSpace: "nowrap" }}>
                                      {line.selectedOffer ? line.selectedOffer.stock.toLocaleString() : "—"}
                                    </td>
                                    <td
                                      style={{
                                        padding: "5px 8px",
                                        fontWeight: 600,
                                        color: tierColor,
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      {tierLabel}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {activeTab === "via_em" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span style={{ color: palette.muted, fontSize: 11, fontWeight: 600 }}>Nyquist Freq:</span>
                    {([2.5, 5, 10, 14, 25] as const).map((freq) => (
                      <button
                        key={freq}
                        type="button"
                        onClick={() => setNyquistGHz(freq)}
                        style={{
                          padding: "3px 9px",
                          borderRadius: 5,
                          border: `1px solid ${nyquistGHz === freq ? palette.accent : palette.border}`,
                          background: nyquistGHz === freq ? palette.accentSoft : palette.surface,
                          color: nyquistGHz === freq ? palette.accent : palette.text,
                          fontWeight: nyquistGHz === freq ? 600 : 500,
                          fontSize: 11,
                          cursor: "pointer",
                        }}
                      >
                        {freq} GHz
                      </button>
                    ))}
                  </div>

                  {!viaEmReport ? (
                    <div
                      style={{
                        color: palette.muted,
                        padding: 10,
                        background: palette.surface,
                        border: `1px solid ${palette.border}`,
                        borderRadius: 6,
                        fontSize: 11,
                      }}
                    >
                      3D Via EM discontinuity analysis is available for valid KiCad PCB boards.
                    </div>
                  ) : (
                    <>
                      <div
                        style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 8 }}
                      >
                        {[
                          { label: "Analyzed Vias", value: String(viaEmReport.totalViasAnalyzed) },
                          {
                            label: "Critical Vias",
                            value: String(viaEmReport.criticalVias.length),
                            color: viaEmReport.criticalVias.length > 0 ? palette.err : palette.accent,
                          },
                          { label: "Nyquist Freq", value: `${viaEmReport.nyquistGHz} GHz` },
                          {
                            label: "Warnings",
                            value: String(viaEmReport.warnings.length),
                            color: viaEmReport.warnings.length > 0 ? palette.warn : palette.accent,
                          },
                        ].map((m) => (
                          <div
                            key={m.label}
                            style={{
                              background: palette.surface,
                              border: `1px solid ${palette.border}`,
                              borderRadius: 8,
                              padding: "7px 10px",
                            }}
                          >
                            <div style={{ fontSize: 10, color: palette.muted, textTransform: "uppercase" }}>
                              {m.label}
                            </div>
                            <div
                              style={{ fontSize: 13, fontWeight: 700, marginTop: 2, color: m.color ?? palette.text }}
                            >
                              {m.value}
                            </div>
                          </div>
                        ))}
                      </div>

                      {viaEmReport.warnings.length > 0 && (
                        <div
                          style={{
                            background: palette.surface,
                            border: `1px solid ${palette.border}`,
                            borderRadius: 6,
                            padding: "8px 10px",
                            display: "flex",
                            flexDirection: "column",
                            gap: 4,
                          }}
                        >
                          {viaEmReport.warnings.map((w, idx) => (
                            <div key={idx} style={{ fontSize: 11, color: palette.warn }}>
                              {w}
                            </div>
                          ))}
                        </div>
                      )}

                      {viaEmReport.vias.length === 0 ? (
                        <div style={{ color: palette.muted, fontSize: 11 }}>
                          No signal vias found on this KiCad board.
                        </div>
                      ) : (
                        <div
                          style={{
                            border: `1px solid ${palette.border}`,
                            borderRadius: 6,
                            overflow: "auto",
                            maxHeight: 280,
                            background: palette.codeBg,
                          }}
                        >
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
                            <thead>
                              <tr
                                style={{
                                  background: palette.surface,
                                  borderBottom: `1px solid ${palette.border}`,
                                  textAlign: "left",
                                  color: palette.muted,
                                }}
                              >
                                {[
                                  "Net",
                                  "Pos (mm)",
                                  "Layers",
                                  "Return Via (mm)",
                                  "Stub (mm)",
                                  "Resonance (GHz)",
                                  "S21 @ Nyquist (dB)",
                                  "Status",
                                ].map((col) => (
                                  <th key={col} style={{ padding: "6px 8px", fontWeight: 600, whiteSpace: "nowrap" }}>
                                    {col}
                                  </th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {viaEmReport.vias.map((via, idx) => (
                                <tr
                                  key={`${via.netName}-${idx}`}
                                  title={via.riskReason}
                                  style={{ borderBottom: `1px solid ${palette.border}` }}
                                >
                                  <td style={{ padding: "5px 8px", fontWeight: 600 }}>{via.netName}</td>
                                  <td
                                    style={{
                                      padding: "5px 8px",
                                      fontFamily: "var(--ms-font-mono, monospace)",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {via.position[0].toFixed(2)}, {via.position[1].toFixed(2)}
                                  </td>
                                  <td style={{ padding: "5px 8px", color: palette.muted, whiteSpace: "nowrap" }}>
                                    {via.startLayer} → {via.endLayer}
                                  </td>
                                  <td
                                    style={{
                                      padding: "5px 8px",
                                      fontFamily: "var(--ms-font-mono, monospace)",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {via.returnViaDistanceMm.toFixed(2)}
                                  </td>
                                  <td
                                    style={{
                                      padding: "5px 8px",
                                      fontFamily: "var(--ms-font-mono, monospace)",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {via.stubLengthMm.toFixed(3)}
                                  </td>
                                  <td
                                    style={{
                                      padding: "5px 8px",
                                      fontFamily: "var(--ms-font-mono, monospace)",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {via.stubResonanceGHz !== null ? via.stubResonanceGHz.toFixed(2) : "—"}
                                  </td>
                                  <td
                                    style={{
                                      padding: "5px 8px",
                                      fontFamily: "var(--ms-font-mono, monospace)",
                                      color: via.s21AtNyquistDb < -3 ? palette.err : palette.text,
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {via.s21AtNyquistDb.toFixed(2)}
                                  </td>
                                  <td style={{ padding: "5px 8px", whiteSpace: "nowrap" }}>
                                    <span
                                      style={{
                                        display: "inline-block",
                                        padding: "2px 7px",
                                        borderRadius: 999,
                                        fontSize: 10,
                                        fontWeight: 600,
                                        background: via.backdrillRecommended
                                          ? isDark
                                            ? "rgba(248, 81, 73, 0.16)"
                                            : "rgba(207, 34, 46, 0.10)"
                                          : palette.accentSoft,
                                        color: via.backdrillRecommended ? palette.err : palette.accent,
                                      }}
                                    >
                                      {via.backdrillRecommended ? "Backdrill" : "Pass"}
                                    </span>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {activeTab === "fab_drawing" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  {!fabDrawingReport ? (
                    <div style={{ color: palette.muted, padding: 10, fontSize: 11 }}>
                      Fabrication drawing generation is available for valid KiCad PCB boards.
                    </div>
                  ) : (
                    <>
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          flexWrap: "wrap",
                          gap: 8,
                        }}
                      >
                        <div style={{ fontSize: 11, color: palette.muted }}>
                          {fabDrawingReport.boardWidthMm.toFixed(1)} × {fabDrawingReport.boardHeightMm.toFixed(1)} mm ·{" "}
                          {fabDrawingReport.layerCount}L ({fabDrawingReport.totalThicknessMm.toFixed(2)} mm) ·{" "}
                          {fabDrawingReport.totalHoles} drilled hole(s) · {fabDrawingReport.componentCount} part(s)
                        </div>
                        <div style={{ display: "flex", gap: 6 }}>
                          <button
                            type="button"
                            onClick={() =>
                              downloadBlob("fab_drawing_sheet1.svg", fabDrawingReport.fabDrawingSvg, "image/svg+xml")
                            }
                            style={{
                              padding: "3px 9px",
                              borderRadius: 5,
                              border: `1px solid ${palette.accent}`,
                              background: palette.accentSoft,
                              color: palette.accent,
                              fontWeight: 600,
                              fontSize: 11,
                              cursor: "pointer",
                            }}
                          >
                            Download Fab Drawing (.svg)
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              downloadBlob(
                                "assembly_drawing_sheet2.svg",
                                fabDrawingReport.assemblyDrawingSvg,
                                "image/svg+xml",
                              )
                            }
                            style={{
                              padding: "3px 9px",
                              borderRadius: 5,
                              border: `1px solid ${palette.border}`,
                              background: palette.surface,
                              color: palette.text,
                              fontSize: 11,
                              cursor: "pointer",
                            }}
                          >
                            Download Assembly Drawing (.svg)
                          </button>
                        </div>
                      </div>
                      <div
                        style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 8 }}
                      >
                        {[
                          {
                            label: "Dimensions",
                            value: `${fabDrawingReport.boardWidthMm.toFixed(1)} × ${fabDrawingReport.boardHeightMm.toFixed(1)} mm`,
                          },
                          {
                            label: "Stackup",
                            value: `${fabDrawingReport.layerCount}L · ${fabDrawingReport.totalThicknessMm.toFixed(2)} mm`,
                          },
                          { label: "Drill Sizes", value: String(fabDrawingReport.drillTable.length) },
                          { label: "Total Holes", value: String(fabDrawingReport.totalHoles) },
                        ].map((m) => (
                          <div
                            key={m.label}
                            style={{
                              background: palette.surface,
                              border: `1px solid ${palette.border}`,
                              borderRadius: 8,
                              padding: "7px 10px",
                            }}
                          >
                            <div style={{ fontSize: 10, color: palette.muted, textTransform: "uppercase" }}>
                              {m.label}
                            </div>
                            <div style={{ fontSize: 13, fontWeight: 700, marginTop: 2 }}>{m.value}</div>
                          </div>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              )}

              {activeTab === "constraints" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 10,
                      flexWrap: "wrap",
                      fontSize: 11,
                    }}
                  >
                    <label style={{ display: "flex", alignItems: "center", gap: 5 }}>
                      <span style={{ color: palette.muted, fontWeight: 600 }}>Target Z0 (Ω):</span>
                      <input
                        type="number"
                        min={10}
                        max={200}
                        step={1}
                        value={targetZ0Ohm}
                        onChange={(e) => setTargetZ0Ohm(Math.max(1, Number(e.target.value) || 50))}
                        style={{
                          width: 60,
                          background: palette.surface,
                          color: palette.text,
                          border: `1px solid ${palette.border}`,
                          borderRadius: 5,
                          padding: "3px 6px",
                          fontSize: 11,
                        }}
                      />
                    </label>
                    <label style={{ display: "flex", alignItems: "center", gap: 5 }}>
                      <span style={{ color: palette.muted, fontWeight: 600 }}>Z0 Tol (Ω):</span>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        step={1}
                        value={z0TolOhm}
                        onChange={(e) => setZ0TolOhm(Math.max(0.5, Number(e.target.value) || 10))}
                        style={{
                          width: 56,
                          background: palette.surface,
                          color: palette.text,
                          border: `1px solid ${palette.border}`,
                          borderRadius: 5,
                          padding: "3px 6px",
                          fontSize: 11,
                        }}
                      />
                    </label>
                    <label style={{ display: "flex", alignItems: "center", gap: 5 }}>
                      <span style={{ color: palette.muted, fontWeight: 600 }}>Max Diff Skew (mm):</span>
                      <input
                        type="number"
                        min={0.01}
                        max={50}
                        step={0.05}
                        value={maxDiffSkewMm}
                        onChange={(e) => setMaxDiffSkewMm(Math.max(0.01, Number(e.target.value) || 0.5))}
                        style={{
                          width: 60,
                          background: palette.surface,
                          color: palette.text,
                          border: `1px solid ${palette.border}`,
                          borderRadius: 5,
                          padding: "3px 6px",
                          fontSize: 11,
                        }}
                      />
                    </label>
                    <label style={{ display: "flex", alignItems: "center", gap: 5 }}>
                      <span style={{ color: palette.muted, fontWeight: 600 }}>Max Vias / Net:</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step={1}
                        value={maxViasPerNet}
                        onChange={(e) => setMaxViasPerNet(Math.max(0, Math.round(Number(e.target.value) || 0)))}
                        style={{
                          width: 54,
                          background: palette.surface,
                          color: palette.text,
                          border: `1px solid ${palette.border}`,
                          borderRadius: 5,
                          padding: "3px 6px",
                          fontSize: 11,
                        }}
                      />
                    </label>
                  </div>

                  {!constraintReport ? (
                    <div
                      style={{
                        color: palette.muted,
                        padding: 10,
                        background: palette.surface,
                        border: `1px solid ${palette.border}`,
                        borderRadius: 6,
                        fontSize: 11,
                      }}
                    >
                      High-speed constraint audit is available for valid KiCad PCB boards.
                    </div>
                  ) : (
                    (() => {
                      const netRows = Object.entries(constraintReport.netMetrics).sort(([a], [b]) =>
                        a.localeCompare(b),
                      );
                      return (
                        <>
                          <div
                            style={{
                              display: "grid",
                              gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))",
                              gap: 8,
                            }}
                          >
                            {[
                              {
                                label: "Status",
                                value: constraintReport.passed ? "PASS" : "FAIL",
                                color: constraintReport.passed ? palette.accent : palette.err,
                              },
                              {
                                label: "Violations",
                                value: String(constraintReport.violationCount),
                                color: constraintReport.violationCount > 0 ? palette.err : palette.accent,
                              },
                              {
                                label: "Nets Audited",
                                value: String(netRows.length),
                              },
                            ].map((m) => (
                              <div
                                key={m.label}
                                style={{
                                  background: palette.surface,
                                  border: `1px solid ${palette.border}`,
                                  borderRadius: 8,
                                  padding: "7px 10px",
                                }}
                              >
                                <div style={{ fontSize: 10, color: palette.muted, textTransform: "uppercase" }}>
                                  {m.label}
                                </div>
                                <div
                                  style={{
                                    fontSize: 13,
                                    fontWeight: 700,
                                    marginTop: 2,
                                    color: m.color ?? palette.text,
                                  }}
                                >
                                  {m.value}
                                </div>
                              </div>
                            ))}
                          </div>

                          {constraintReport.violations.length > 0 && (
                            <div
                              style={{
                                background: palette.surface,
                                border: `1px solid ${palette.border}`,
                                borderRadius: 6,
                                padding: "8px 10px",
                                maxHeight: 150,
                                overflowY: "auto",
                                display: "flex",
                                flexDirection: "column",
                                gap: 4,
                              }}
                            >
                              <div style={{ fontWeight: 600, fontSize: 11, marginBottom: 2 }}>
                                Constraint Violations ({constraintReport.violations.length})
                              </div>
                              {constraintReport.violations.map((v, idx) => (
                                <div
                                  key={`${v.category}-${v.target}-${idx}`}
                                  style={{
                                    fontSize: 11,
                                    color: v.severity === "error" ? palette.err : palette.warn,
                                  }}
                                >
                                  <strong>[{v.category}]</strong> {v.message}
                                </div>
                              ))}
                            </div>
                          )}

                          {netRows.length === 0 ? (
                            <div style={{ color: palette.muted, fontSize: 11 }}>
                              No signal nets found on this KiCad board.
                            </div>
                          ) : (
                            <div
                              style={{
                                border: `1px solid ${palette.border}`,
                                borderRadius: 6,
                                overflow: "auto",
                                maxHeight: 280,
                                background: palette.codeBg,
                              }}
                            >
                              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
                                <thead>
                                  <tr
                                    style={{
                                      background: palette.surface,
                                      borderBottom: `1px solid ${palette.border}`,
                                      textAlign: "left",
                                      color: palette.muted,
                                    }}
                                  >
                                    {["Net", "Length (mm)", "Delay (ps)", "Est. Z0 (Ω)", "Vias", "Min Width (mm)"].map(
                                      (col) => (
                                        <th
                                          key={col}
                                          style={{ padding: "6px 8px", fontWeight: 600, whiteSpace: "nowrap" }}
                                        >
                                          {col}
                                        </th>
                                      ),
                                    )}
                                  </tr>
                                </thead>
                                <tbody>
                                  {netRows.map(([netName, metrics]) => {
                                    const z0Out =
                                      metrics.estimatedZ0Ohm !== undefined &&
                                      Math.abs(metrics.estimatedZ0Ohm - targetZ0Ohm) > z0TolOhm + 1e-9;
                                    const viaOut = metrics.viaCount > maxViasPerNet;
                                    return (
                                      <tr key={netName} style={{ borderBottom: `1px solid ${palette.border}` }}>
                                        <td style={{ padding: "5px 8px", fontWeight: 600 }}>{netName}</td>
                                        <td
                                          style={{
                                            padding: "5px 8px",
                                            fontFamily: "var(--ms-font-mono, monospace)",
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          {metrics.lengthMm.toFixed(2)}
                                        </td>
                                        <td
                                          style={{
                                            padding: "5px 8px",
                                            fontFamily: "var(--ms-font-mono, monospace)",
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          {metrics.delayPs.toFixed(1)}
                                        </td>
                                        <td
                                          style={{
                                            padding: "5px 8px",
                                            fontFamily: "var(--ms-font-mono, monospace)",
                                            color: z0Out ? palette.err : palette.text,
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          {metrics.estimatedZ0Ohm !== undefined
                                            ? metrics.estimatedZ0Ohm.toFixed(1)
                                            : "—"}
                                        </td>
                                        <td
                                          style={{
                                            padding: "5px 8px",
                                            fontFamily: "var(--ms-font-mono, monospace)",
                                            color: viaOut ? palette.err : palette.text,
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          {metrics.viaCount}
                                        </td>
                                        <td
                                          style={{
                                            padding: "5px 8px",
                                            fontFamily: "var(--ms-font-mono, monospace)",
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          {metrics.minWidthMm > 0 ? metrics.minWidthMm.toFixed(3) : "—"}
                                        </td>
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                            </div>
                          )}
                        </>
                      );
                    })()
                  )}
                </div>
              )}

              {activeTab === "ibis" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: 8,
                      fontSize: 11,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        <span style={{ color: palette.muted, fontWeight: 600 }}>Driver:</span>
                        {ibisModelNames.length > 0 ? (
                          <select
                            value={resolvedDriverModel}
                            onChange={(e) => setIbisDriverModel(e.target.value)}
                            style={{
                              background: palette.surface,
                              color: palette.text,
                              colorScheme: isDark ? "dark" : "light",
                              border: `1px solid ${palette.border}`,
                              borderRadius: 5,
                              padding: "3px 6px",
                              fontSize: 11,
                            }}
                          >
                            {ibisModelNames.map((name) => (
                              <option
                                key={name}
                                value={name}
                                style={{ backgroundColor: palette.surface, color: palette.text }}
                              >
                                {name}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            type="text"
                            value={ibisDriverModel}
                            onChange={(e) => setIbisDriverModel(e.target.value)}
                            placeholder="Model name"
                            style={{
                              width: 110,
                              background: palette.surface,
                              color: palette.text,
                              border: `1px solid ${palette.border}`,
                              borderRadius: 5,
                              padding: "3px 6px",
                              fontSize: 11,
                            }}
                          />
                        )}
                      </label>

                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        <span style={{ color: palette.muted, fontWeight: 600 }}>Corner:</span>
                        {(["typ", "min", "max"] as const).map((corner) => (
                          <button
                            key={corner}
                            type="button"
                            onClick={() => setIbisCorner(corner)}
                            style={{
                              padding: "3px 8px",
                              borderRadius: 5,
                              border: `1px solid ${ibisCorner === corner ? palette.accent : palette.border}`,
                              background: ibisCorner === corner ? palette.accentSoft : palette.surface,
                              color: ibisCorner === corner ? palette.accent : palette.text,
                              fontWeight: ibisCorner === corner ? 600 : 500,
                              fontSize: 11,
                              cursor: "pointer",
                              textTransform: "uppercase",
                            }}
                          >
                            {corner}
                          </button>
                        ))}
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        <span style={{ color: palette.muted, fontWeight: 600 }}>Rate:</span>
                        {([1, 2.5, 5, 10] as const).map((rate) => (
                          <button
                            key={rate}
                            type="button"
                            onClick={() => setIbisDataRateGbps(rate)}
                            style={{
                              padding: "3px 8px",
                              borderRadius: 5,
                              border: `1px solid ${ibisDataRateGbps === rate ? palette.accent : palette.border}`,
                              background: ibisDataRateGbps === rate ? palette.accentSoft : palette.surface,
                              color: ibisDataRateGbps === rate ? palette.accent : palette.text,
                              fontWeight: ibisDataRateGbps === rate ? 600 : 500,
                              fontSize: 11,
                              cursor: "pointer",
                            }}
                          >
                            {rate} Gbps
                          </button>
                        ))}
                      </div>

                      <label style={{ display: "flex", alignItems: "center", gap: 5 }}>
                        <span style={{ color: palette.muted, fontWeight: 600 }}>Length: {ibisChannelLengthMm} mm</span>
                        <input
                          type="range"
                          min={10}
                          max={200}
                          step={5}
                          value={ibisChannelLengthMm}
                          onChange={(e) => setIbisChannelLengthMm(Number(e.target.value))}
                          style={{ width: 90 }}
                        />
                      </label>
                    </div>

                    {!projectIbisEntry && (
                      <button
                        type="button"
                        onClick={() => setIbisEditorOpen((v) => !v)}
                        style={{
                          padding: "3px 9px",
                          borderRadius: 5,
                          border: `1px solid ${palette.border}`,
                          background: palette.surface,
                          color: palette.text,
                          fontSize: 11,
                          cursor: "pointer",
                        }}
                      >
                        {ibisEditorOpen ? "Hide .ibs Buffer" : "Edit .ibs Buffer"}
                      </button>
                    )}
                  </div>

                  {projectIbisEntry && (
                    <div style={{ fontSize: 11, color: palette.muted }}>
                      Loaded IBIS buffer from project file: <strong>{projectIbisEntry.name}</strong>
                    </div>
                  )}

                  {!projectIbisEntry && ibisEditorOpen && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <div
                        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11 }}
                      >
                        <span style={{ color: palette.muted }}>IBIS 5.0 Buffer Model (.ibs)</span>
                        {ibisBufferOverride !== null && (
                          <button
                            type="button"
                            onClick={() => setIbisBufferOverride(null)}
                            style={{
                              padding: "2px 7px",
                              borderRadius: 4,
                              border: `1px solid ${palette.border}`,
                              background: palette.surface,
                              color: palette.text,
                              fontSize: 10,
                              cursor: "pointer",
                            }}
                          >
                            Reset to Starter
                          </button>
                        )}
                      </div>
                      <textarea
                        value={activeIbisSource}
                        onChange={(e) => setIbisBufferOverride(e.target.value)}
                        rows={7}
                        spellCheck={false}
                        style={{
                          width: "100%",
                          boxSizing: "border-box",
                          background: palette.codeBg,
                          color: palette.text,
                          border: `1px solid ${palette.border}`,
                          borderRadius: 6,
                          padding: 8,
                          fontFamily: "var(--ms-font-mono, monospace)",
                          fontSize: 10.5,
                          resize: "vertical",
                        }}
                      />
                    </div>
                  )}

                  {ibisEyeState.error ? (
                    <div
                      style={{
                        color: palette.err,
                        padding: 10,
                        background: palette.surface,
                        border: `1px solid ${palette.err}`,
                        borderRadius: 6,
                        fontSize: 11,
                      }}
                    >
                      IBIS channel simulation error: {ibisEyeState.error}
                    </div>
                  ) : !ibisEyeState.result ? (
                    <div
                      style={{
                        color: palette.muted,
                        padding: 10,
                        background: palette.surface,
                        border: `1px solid ${palette.border}`,
                        borderRadius: 6,
                        fontSize: 11,
                      }}
                    >
                      Provide a valid IBIS `.ibs` model with at least one `[Model]` section to simulate the eye diagram.
                    </div>
                  ) : (
                    (() => {
                      const eye = ibisEyeState.result;
                      const rxModel = resolvedReceiverModel ? parsedIbis?.models[resolvedReceiverModel] : undefined;
                      const drvModel = parsedIbis?.models[resolvedDriverModel];
                      const fallbackHalfMaskMv = Math.max(80, eye.eyeHeightMv * 0.25);
                      const vinhV = rxModel?.vinh ?? drvModel?.vinh;
                      const vinlV = rxModel?.vinl ?? drvModel?.vinl;
                      const vinhMv =
                        vinhV !== undefined ? vinhV * 1000 : eye.eyeGridStats.midpointV * 1000 + fallbackHalfMaskMv;
                      const vinlMv =
                        vinlV !== undefined ? vinlV * 1000 : eye.eyeGridStats.midpointV * 1000 - fallbackHalfMaskMv;

                      return (
                        <>
                          <div
                            style={{
                              display: "grid",
                              gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))",
                              gap: 8,
                            }}
                          >
                            {[
                              {
                                label: "Eye Mask",
                                value: eye.eyeMaskPassed ? "PASS" : "FAIL",
                                color: eye.eyeMaskPassed ? palette.accent : palette.err,
                              },
                              {
                                label: "Eye Height (mV)",
                                value: `${eye.eyeHeightMv.toFixed(0)} mV`,
                              },
                              {
                                label: "Eye Width (ps / UI)",
                                value: `${eye.eyeWidthPs.toFixed(1)} ps (${eye.eyeWidthUi.toFixed(2)} UI)`,
                              },
                              {
                                label: "Jitter (ps)",
                                value: `${eye.jitterPs.toFixed(1)} ps`,
                              },
                              {
                                label: "Overshoot (mV)",
                                value: `${eye.overshootMv.toFixed(0)} mV`,
                                color: eye.overshootMv > 250 ? palette.warn : palette.text,
                              },
                            ].map((m) => (
                              <div
                                key={m.label}
                                style={{
                                  background: palette.surface,
                                  border: `1px solid ${palette.border}`,
                                  borderRadius: 8,
                                  padding: "7px 10px",
                                }}
                              >
                                <div style={{ fontSize: 10, color: palette.muted, textTransform: "uppercase" }}>
                                  {m.label}
                                </div>
                                <div
                                  style={{
                                    fontSize: 13,
                                    fontWeight: 700,
                                    marginTop: 2,
                                    color: m.color ?? palette.text,
                                  }}
                                >
                                  {m.value}
                                </div>
                              </div>
                            ))}
                          </div>

                          <IbisEyeDiagramSvg
                            eye={eye}
                            vinhMv={vinhMv}
                            vinlMv={vinlMv}
                            isDark={isDark}
                            palette={palette}
                          />
                        </>
                      );
                    })()
                  )}
                </div>
              )}

              {activeTab === "panelize" && (
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: 8,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 11 }}>
                      <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        Rows:
                        <select
                          value={panelRows}
                          onChange={(e) => setPanelRows(Number(e.target.value))}
                          style={{
                            background: palette.surface,
                            color: palette.text,
                            colorScheme: isDark ? "dark" : "light",
                            border: `1px solid ${palette.border}`,
                            borderRadius: 5,
                            padding: "2px 6px",
                            fontSize: 11,
                          }}
                        >
                          {[1, 2, 3, 4].map((n) => (
                            <option key={n} value={n} style={{ backgroundColor: palette.surface, color: palette.text }}>
                              {n}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        Cols:
                        <select
                          value={panelCols}
                          onChange={(e) => setPanelCols(Number(e.target.value))}
                          style={{
                            background: palette.surface,
                            color: palette.text,
                            colorScheme: isDark ? "dark" : "light",
                            border: `1px solid ${palette.border}`,
                            borderRadius: 5,
                            padding: "2px 6px",
                            fontSize: 11,
                          }}
                        >
                          {[1, 2, 3, 4].map((n) => (
                            <option key={n} value={n} style={{ backgroundColor: palette.surface, color: palette.text }}>
                              {n}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        Separation:
                        <select
                          value={panelStyle}
                          onChange={(e) => setPanelStyle(e.target.value as PanelSeparationStyle)}
                          style={{
                            background: palette.surface,
                            color: palette.text,
                            colorScheme: isDark ? "dark" : "light",
                            border: `1px solid ${palette.border}`,
                            borderRadius: 5,
                            padding: "2px 6px",
                            fontSize: 11,
                          }}
                        >
                          <option value="v-score" style={{ backgroundColor: palette.surface, color: palette.text }}>
                            V-Score
                          </option>
                          <option value="mouse-bites" style={{ backgroundColor: palette.surface, color: palette.text }}>
                            Mouse-Bites
                          </option>
                        </select>
                      </label>
                    </div>

                    {panelResult && (
                      <button
                        type="button"
                        onClick={() => {
                          const files = generateManufacturingFiles(panelResult.layout);
                          const bundle = new Map<string, string>();
                          for (const f of files) bundle.set(`panel_gerbers/${f.filename}`, f.content);
                          const tarBytes = packUstarArchive(bundle);
                          downloadBlob(
                            `panel_${panelResult.rows}x${panelResult.cols}_gerbers.tar`,
                            tarBytes,
                            "application/x-tar",
                          );
                        }}
                        style={{
                          padding: "4px 10px",
                          borderRadius: 5,
                          border: `1px solid ${palette.accent}`,
                          background: palette.accentSoft,
                          color: palette.accent,
                          fontWeight: 600,
                          fontSize: 11,
                          cursor: "pointer",
                        }}
                      >
                        Download Panel Gerbers (.tar)
                      </button>
                    )}
                  </div>

                  {panelResult && (
                    <div
                      style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(115px, 1fr))", gap: 8 }}
                    >
                      {[
                        {
                          label: "Panel Size",
                          value: `${panelResult.panelWidthMm.toFixed(1)} × ${panelResult.panelHeightMm.toFixed(1)} mm`,
                        },
                        {
                          label: "Array / Qty",
                          value: `${panelResult.rows}×${panelResult.cols} (${panelResult.instanceCount})`,
                        },
                        { label: "Fiducials", value: String(panelResult.fiducials.length) },
                        { label: "Tooling Holes", value: String(panelResult.toolingHoles.length) },
                        {
                          label: panelStyle === "v-score" ? "V-Score Cuts" : "Mouse-Bite Holes",
                          value: String(
                            panelStyle === "v-score"
                              ? panelResult.vScoreLines.length
                              : panelResult.mouseBiteDrills.length,
                          ),
                        },
                      ].map((m) => (
                        <div
                          key={m.label}
                          style={{
                            background: palette.surface,
                            border: `1px solid ${palette.border}`,
                            borderRadius: 8,
                            padding: "7px 10px",
                          }}
                        >
                          <div style={{ fontSize: 10, color: palette.muted, textTransform: "uppercase" }}>
                            {m.label}
                          </div>
                          <div style={{ fontSize: 13, fontWeight: 700, marginTop: 2 }}>{m.value}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
};
