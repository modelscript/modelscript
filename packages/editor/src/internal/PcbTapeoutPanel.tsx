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

import { packUstarArchive, type PCBLayout, type PcbSolderMaskColor } from "@modelscript/cad/ecad";
import React, { useEffect, useMemo, useState } from "react";
import {
  runPcbDialectPipeline,
  type GerberInspectionSummary,
  type PcbDialect,
  type PcbDialectSceneAndTapeout,
} from "../workbench/util/pcb-tapeout-runner";

export interface PcbTapeoutPanelProps {
  source: string;
  dialect: PcbDialect;
  projectFiles?: Record<string, string> | undefined;
  activeFileName?: string | undefined;
  colorMode: "dark" | "light";
  solderMaskColor?: PcbSolderMaskColor | undefined;
  onChangeSolderMaskColor?: ((color: PcbSolderMaskColor) => void) | undefined;
}

type OutputTab = "gerber" | "ipc2581" | "odb" | "cpl" | "signoff";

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
  onChangeSolderMaskColor,
}) => {
  const isDark = colorMode === "dark";
  const [drcPreset, setDrcPreset] = useState<"standard" | "hdi">("standard");
  const [autoRoute, setAutoRoute] = useState<boolean>(true);
  const [activeTab, setActiveTab] = useState<OutputTab>("gerber");
  const [selectedGerberIdx, setSelectedGerberIdx] = useState<number>(0);
  const [result, setResult] = useState<PcbDialectSceneAndTapeout | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);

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
  }, [dialect, source, projectFiles, activeFileName, drcPreset, autoRoute, solderMaskColor]);

  const palette = useMemo(
    () => ({
      bg: isDark ? "#0d1117" : "#ffffff",
      surface: isDark ? "#161b22" : "#f6f8fa",
      border: isDark ? "#30363d" : "#d0d7de",
      text: isDark ? "#e6edf3" : "#1f2328",
      muted: isDark ? "#8b949e" : "#656d76",
      accent: isDark ? "#3fb950" : "#1a7f37",
      accentSoft: isDark ? "rgba(63, 185, 80, 0.14)" : "rgba(26, 127, 55, 0.10)",
      warn: isDark ? "#d29922" : "#9a6700",
      err: isDark ? "#f85149" : "#cf222e",
      codeBg: isDark ? "#0b0f14" : "#f3f4f6",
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
        height: "100%",
        width: "100%",
        overflowY: "auto",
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
          {onChangeSolderMaskColor && (
            <select
              aria-label="Soldermask finish"
              value={solderMaskColor}
              onChange={(e) => onChangeSolderMaskColor(e.target.value as PcbSolderMaskColor)}
              style={{
                background: palette.surface,
                color: palette.text,
                border: `1px solid ${palette.border}`,
                borderRadius: 6,
                padding: "3px 8px",
                fontSize: 11,
              }}
            >
              {SOLDERMASK_SWATCHES.map((s) => (
                <option key={s.id} value={s.id}>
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
              <select
                value={drcPreset}
                onChange={(e) => setDrcPreset(e.target.value as "standard" | "hdi")}
                style={{
                  background: palette.surface,
                  color: palette.text,
                  border: `1px solid ${palette.border}`,
                  borderRadius: 6,
                  padding: "3px 8px",
                  fontSize: 11,
                }}
              >
                <option value="standard">DRC: Standard CM (6 mil)</option>
                <option value="hdi">DRC: Advanced HDI (3 mil)</option>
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
              { label: "Board Size", value: `${tapeout.metrics.boardWidthMm} × ${tapeout.metrics.boardHeightMm} mm` },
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
              ] as const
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
                {tapeout.lvs.schematicNodes} schematic nodes ↔ {tapeout.lvs.layoutNodes} layout nodes) · DRC Pass Rate:{" "}
                {(tapeout.drc.passRate * 100).toFixed(1)}%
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
        </>
      )}
    </div>
  );
};
