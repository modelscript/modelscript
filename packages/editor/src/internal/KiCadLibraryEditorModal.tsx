// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Interactive KiCad Library Editor Modals (`packages/editor`).
 *
 * Provides two self-contained modal editors backed by `@modelscript/cad/ecad`:
 *   - `FootprintEditorModal`: wraps `FootprintEditorController` with parametric
 *     IPC/JEDEC pad array presets, manual pad CRUD, auto-courtyard, undo/redo,
 *     live SVG preview, and `.kicad_mod` download / project save.
 *   - `SymbolEditorModal`: wraps `SymbolEditorController` with multi-unit
 *     support, pin CRUD, undo/redo, live SVG preview, and `.kicad_sym`
 *     download / project save.
 */

import {
  FootprintEditorController,
  SymbolEditorController,
  type FootprintArrayPreset,
  type FootprintPad,
  type FootprintState,
  type SymbolPin,
  type SymbolPinElectricalType,
  type SymbolState,
} from "@modelscript/eda/ecad";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface FootprintEditorModalProps {
  open: boolean;
  initialName?: string | undefined;
  colorMode: "dark" | "light";
  onClose: () => void;
  onSaveToProject?: ((filename: string, content: string) => void) | undefined;
}

export interface SymbolEditorModalProps {
  open: boolean;
  initialLibId?: string | undefined;
  colorMode: "dark" | "light";
  onClose: () => void;
  onSaveToProject?: ((filename: string, content: string) => void) | undefined;
}

const FOOTPRINT_ARRAY_PRESETS: ReadonlyArray<FootprintArrayPreset> = ["SOIC", "QFP", "QFN", "BGA", "PinHeader"];

const SYMBOL_ELECTRICAL_TYPES: ReadonlyArray<SymbolPinElectricalType> = [
  "passive",
  "input",
  "output",
  "bidirectional",
  "tri_state",
  "power_in",
  "power_out",
  "open_collector",
  "open_emitter",
  "free",
  "unspecified",
  "no_connect",
];

const SYMBOL_ORIENTATIONS: ReadonlyArray<{ deg: number; label: string }> = [
  { deg: 0, label: "0° (Right)" },
  { deg: 90, label: "90° (Up)" },
  { deg: 180, label: "180° (Left)" },
  { deg: 270, label: "270° (Down)" },
];

interface ModalPalette {
  isDark: boolean;
  bg: string;
  surface: string;
  surfaceAlt: string;
  canvasBg: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  primaryBg: string;
  accentSoft: string;
  ok: string;
  okSoft: string;
  err: string;
  errSoft: string;
  courtyard: string;
  silk: string;
  topCopper: string;
  bottomCopper: string;
  thtCopper: string;
  drillHole: string;
  symbolStroke: string;
  symbolFill: string;
  pinStroke: string;
}

function createModalPalette(colorMode: "dark" | "light"): ModalPalette {
  const isDark = colorMode === "dark";
  return {
    isDark,
    bg: isDark ? "#0d1117" : "#ffffff",
    surface: isDark ? "#161b22" : "#f6f8fa",
    surfaceAlt: isDark ? "#1c2128" : "#eaeef2",
    canvasBg: isDark ? "#080c12" : "#f8fafc",
    border: isDark ? "#30363d" : "#d0d7de",
    text: isDark ? "#e6edf3" : "#1f2328",
    muted: isDark ? "#8b949e" : "#656d76",
    accent: isDark ? "#38bdf8" : "#0284c7",
    primaryBg: isDark ? "#0284c7" : "#0969da",
    accentSoft: isDark ? "rgba(56, 189, 248, 0.16)" : "rgba(2, 132, 199, 0.12)",
    ok: isDark ? "#3fb950" : "#1a7f37",
    okSoft: isDark ? "rgba(63, 185, 80, 0.16)" : "rgba(26, 127, 55, 0.12)",
    err: isDark ? "#f85149" : "#cf222e",
    errSoft: isDark ? "rgba(248, 81, 73, 0.15)" : "rgba(207, 34, 46, 0.1)",
    courtyard: isDark ? "#22d3ee" : "#0891b2",
    silk: isDark ? "#fde047" : "#a16207",
    topCopper: "#ef4444",
    bottomCopper: "#38bdf8",
    thtCopper: "#eab308",
    drillHole: isDark ? "#080c12" : "#ffffff",
    symbolStroke: isDark ? "#38bdf8" : "#0369a1",
    symbolFill: isDark ? "rgba(56, 189, 248, 0.1)" : "rgba(2, 132, 199, 0.08)",
    pinStroke: isDark ? "#f87171" : "#b91c1c",
  };
}

function sanitizeFileStem(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

function deriveSymbolFileStem(libId: string): string {
  const partName = libId.includes(":") ? libId.split(":").slice(1).join(":") : libId;
  return sanitizeFileStem(partName, "CustomSymbol");
}

function downloadTextFile(filename: string, content: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined" || typeof Blob === "undefined") {
    return;
  }
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  URL.revokeObjectURL(url);
}

function nextNumericName(current: string, fallbackCount: number): string {
  const parsed = Number.parseInt(current.trim(), 10);
  if (Number.isFinite(parsed) && String(parsed) === current.trim()) {
    return String(parsed + 1);
  }
  return String(fallbackCount + 1);
}

function makeButtonStyle(
  palette: ModalPalette,
  options: { active?: boolean; primary?: boolean; disabled?: boolean } = {},
): React.CSSProperties {
  const { active = false, primary = false, disabled = false } = options;
  return {
    padding: "5px 10px",
    borderRadius: 5,
    border: `1px solid ${primary ? palette.primaryBg : active ? palette.accent : palette.border}`,
    background: primary ? palette.primaryBg : active ? palette.accentSoft : palette.surfaceAlt,
    color: primary ? "#ffffff" : active ? palette.accent : palette.text,
    fontSize: 11,
    fontWeight: 600,
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.5 : 1,
    whiteSpace: "nowrap",
  };
}

function makeInputStyle(palette: ModalPalette): React.CSSProperties {
  return {
    width: "100%",
    boxSizing: "border-box",
    padding: "4px 7px",
    borderRadius: 4,
    border: `1px solid ${palette.border}`,
    background: palette.bg,
    color: palette.text,
    colorScheme: palette.isDark ? "dark" : "light",
    fontSize: 11,
    outline: "none",
  };
}

interface LibraryModalShellProps {
  open: boolean;
  title: string;
  palette: ModalPalette;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onClose: () => void;
  statusMessage: { tone: "success" | "error"; text: string } | null;
  footerActions: React.ReactNode;
  children: React.ReactNode;
}

const LibraryModalShell: React.FC<LibraryModalShellProps> = ({
  open,
  title,
  palette,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  onClose,
  statusMessage,
  footerActions,
  children,
}) => {
  useEffect(() => {
    if (!open || typeof window === "undefined") return undefined;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1000,
        background: "rgba(0, 0, 0, 0.58)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
    >
      <div
        style={{
          width: "min(960px, 95vw)",
          maxHeight: "90vh",
          display: "flex",
          flexDirection: "column",
          borderRadius: 8,
          border: `1px solid ${palette.border}`,
          background: palette.surface,
          color: palette.text,
          boxShadow: "0 20px 50px rgba(0, 0, 0, 0.45)",
          overflow: "hidden",
          fontSize: 11,
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "9px 14px",
            borderBottom: `1px solid ${palette.border}`,
            background: palette.surfaceAlt,
            gap: 8,
          }}
        >
          <span style={{ fontWeight: 700, fontSize: 13 }}>{title}</span>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button
              type="button"
              disabled={!canUndo}
              onClick={onUndo}
              style={makeButtonStyle(palette, { disabled: !canUndo })}
            >
              Undo
            </button>
            <button
              type="button"
              disabled={!canRedo}
              onClick={onRedo}
              style={makeButtonStyle(palette, { disabled: !canRedo })}
            >
              Redo
            </button>
            <button
              type="button"
              aria-label={`Close ${title}`}
              onClick={onClose}
              style={{
                background: "transparent",
                border: `1px solid ${palette.border}`,
                borderRadius: 4,
                color: palette.muted,
                cursor: "pointer",
                fontSize: 14,
                lineHeight: 1,
                padding: "3px 7px",
              }}
            >
              ×
            </button>
          </div>
        </div>

        {/* Body */}
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "hidden",
            display: "grid",
            gridTemplateColumns: "minmax(330px, 1fr) minmax(300px, 1.05fr)",
          }}
        >
          {children}
        </div>

        {/* Footer */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "9px 14px",
            borderTop: `1px solid ${palette.border}`,
            background: palette.surfaceAlt,
            gap: 10,
            flexWrap: "wrap",
          }}
        >
          <div style={{ minHeight: 18, display: "flex", alignItems: "center" }}>
            {statusMessage && (
              <span
                style={{
                  padding: "3px 8px",
                  borderRadius: 4,
                  background: statusMessage.tone === "error" ? palette.errSoft : palette.okSoft,
                  color: statusMessage.tone === "error" ? palette.err : palette.ok,
                  fontWeight: 600,
                }}
              >
                {statusMessage.text}
              </span>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>{footerActions}</div>
        </div>
      </div>
    </div>
  );
};

// ── Footprint Live SVG Preview ──

const FootprintSvgPreview: React.FC<{ state: FootprintState; palette: ModalPalette }> = ({ state, palette }) => {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const expand = (x0: number, y0: number, x1: number, y1: number) => {
    if (x0 < minX) minX = x0;
    if (y0 < minY) minY = y0;
    if (x1 > maxX) maxX = x1;
    if (y1 > maxY) maxY = y1;
  };

  for (const pad of state.pads) {
    const hw = pad.width * 0.5;
    const hh = pad.height * 0.5;
    expand(pad.x - hw, pad.y - hh, pad.x + hw, pad.y + hh);
  }
  for (const r of state.silkRects) {
    expand(r.minX, r.minY, r.maxX, r.maxY);
  }
  if (state.courtyard) {
    expand(state.courtyard.minX, state.courtyard.minY, state.courtyard.maxX, state.courtyard.maxY);
  }

  if (!Number.isFinite(minX)) {
    minX = -4;
    minY = -4;
    maxX = 4;
    maxY = 4;
  }

  const spanX = Math.max(2, maxX - minX);
  const spanY = Math.max(2, maxY - minY);
  const margin = Math.max(0.8, Math.max(spanX, spanY) * 0.22);
  const vbX = minX - margin;
  const vbY = minY - margin;
  const vbW = spanX + margin * 2;
  const vbH = spanY + margin * 2;
  const strokeUnit = Math.max(0.03, Math.max(vbW, vbH) * 0.008);

  return (
    <svg
      viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
      preserveAspectRatio="xMidYMid meet"
      aria-label="Footprint live preview"
      style={{
        width: "100%",
        height: "100%",
        minHeight: 260,
        background: palette.canvasBg,
        borderRadius: 6,
        border: `1px solid ${palette.border}`,
      }}
    >
      {/* Origin crosshair */}
      <line
        x1={vbX}
        y1={0}
        x2={vbX + vbW}
        y2={0}
        stroke={palette.border}
        strokeWidth={strokeUnit * 0.7}
        strokeDasharray={`${strokeUnit * 2} ${strokeUnit * 2}`}
      />
      <line
        x1={0}
        y1={vbY}
        x2={0}
        y2={vbY + vbH}
        stroke={palette.border}
        strokeWidth={strokeUnit * 0.7}
        strokeDasharray={`${strokeUnit * 2} ${strokeUnit * 2}`}
      />

      {/* Silkscreen rectangles */}
      {state.silkRects.map((rect, idx) => (
        <rect
          key={`silk-${idx}`}
          x={rect.minX}
          y={rect.minY}
          width={Math.max(0, rect.maxX - rect.minX)}
          height={Math.max(0, rect.maxY - rect.minY)}
          fill="none"
          stroke={palette.silk}
          strokeWidth={Math.max(strokeUnit, rect.strokeWidth)}
        />
      ))}

      {/* Courtyard dashed rectangle */}
      {state.courtyard && (
        <rect
          x={state.courtyard.minX}
          y={state.courtyard.minY}
          width={Math.max(0, state.courtyard.maxX - state.courtyard.minX)}
          height={Math.max(0, state.courtyard.maxY - state.courtyard.minY)}
          fill="none"
          stroke={palette.courtyard}
          strokeWidth={strokeUnit * 1.1}
          strokeDasharray={`${strokeUnit * 3} ${strokeUnit * 2}`}
        />
      )}

      {/* Pads & THT drill holes */}
      {state.pads.map((pad: FootprintPad, idx: number) => {
        const isTht = pad.drill > 0 || pad.type !== "smd";
        const padFill = isTht ? palette.thtCopper : pad.layer === "B.Cu" ? palette.bottomCopper : palette.topCopper;
        const minDim = Math.min(pad.width, pad.height);
        const rx =
          pad.shape === "oval"
            ? minDim * 0.5
            : pad.shape === "roundrect"
              ? minDim * Math.max(0, Math.min(0.5, pad.roundrectRatio))
              : 0;
        const labelSize = Math.max(0.18, Math.min(0.9, minDim * 0.45));
        const transform = pad.rotation !== 0 ? `rotate(${pad.rotation} ${pad.x} ${pad.y})` : undefined;

        return (
          <g key={`pad-${pad.name}-${idx}`} transform={transform}>
            {pad.shape === "circle" ? (
              <circle
                cx={pad.x}
                cy={pad.y}
                r={Math.max(pad.width, pad.height) * 0.5}
                fill={padFill}
                fillOpacity={0.88}
              />
            ) : (
              <rect
                x={pad.x - pad.width * 0.5}
                y={pad.y - pad.height * 0.5}
                width={pad.width}
                height={pad.height}
                rx={rx}
                ry={rx}
                fill={padFill}
                fillOpacity={0.88}
              />
            )}
            {pad.drill > 0 && <circle cx={pad.x} cy={pad.y} r={pad.drill * 0.5} fill={palette.drillHole} />}
            <text
              x={pad.x}
              y={pad.y}
              textAnchor="middle"
              dominantBaseline="central"
              fontSize={labelSize}
              fontFamily="var(--ms-font-mono, monospace)"
              fontWeight={700}
              fill={pad.drill > 0 ? palette.text : "#ffffff"}
              style={{ pointerEvents: "none" }}
            >
              {pad.name}
            </text>
          </g>
        );
      })}
    </svg>
  );
};

// ── Footprint Editor Modal ──

/**
 * Modal dialog wrapping `FootprintEditorController` with pad array presets,
 * manual pad CRUD, auto-courtyard, undo/redo, live SVG preview, and `.kicad_mod` export.
 */
export const FootprintEditorModal: React.FC<FootprintEditorModalProps> = ({
  open,
  initialName,
  colorMode,
  onClose,
  onSaveToProject,
}) => {
  const palette = useMemo(() => createModalPalette(colorMode), [colorMode]);
  const inputStyle = useMemo(() => makeInputStyle(palette), [palette]);

  const controllerRef = useRef<FootprintEditorController | null>(null);
  const wasOpenRef = useRef(false);

  const [fpState, setFpState] = useState<FootprintState>(() => {
    const ctrl = new FootprintEditorController({
      name: initialName?.trim() || "CustomFootprint",
    });
    controllerRef.current = ctrl;
    return ctrl.getState();
  });
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  // Preset array generator controls
  const [preset, setPreset] = useState<FootprintArrayPreset>("SOIC");
  const [presetCount, setPresetCount] = useState<string>("8");
  const [presetPitch, setPresetPitch] = useState<string>("1.27");

  // Add pad form
  const [padName, setPadName] = useState<string>("1");
  const [padX, setPadX] = useState<string>("0");
  const [padY, setPadY] = useState<string>("0");
  const [padW, setPadW] = useState<string>("1.5");
  const [padH, setPadH] = useState<string>("0.6");
  const [padDrill, setPadDrill] = useState<string>("0");

  const [statusMessage, setStatusMessage] = useState<{
    tone: "success" | "error";
    text: string;
  } | null>(null);

  const syncFromController = useCallback((ctrl: FootprintEditorController) => {
    setFpState(ctrl.getState());
    setCanUndo(ctrl.canUndo());
    setCanRedo(ctrl.canRedo());
  }, []);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const ctrl = new FootprintEditorController({
        name: initialName?.trim() || "CustomFootprint",
      });
      controllerRef.current = ctrl;
      syncFromController(ctrl);
      setPadName("1");
      setPadX("0");
      setPadY("0");
      setPadW("1.5");
      setPadH("0.6");
      setPadDrill("0");
      setStatusMessage(null);
    }
    wasOpenRef.current = open;
  }, [initialName, open, syncFromController]);

  const runMutation = useCallback(
    (mutate: (ctrl: FootprintEditorController) => void) => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      mutate(ctrl);
      syncFromController(ctrl);
      setStatusMessage(null);
    },
    [syncFromController],
  );

  const handleGenerateArray = useCallback(() => {
    const count = Number.parseInt(presetCount, 10);
    const pitchMm = Number.parseFloat(presetPitch);
    if (!Number.isFinite(count) || count <= 0 || !Number.isFinite(pitchMm) || pitchMm <= 0) {
      setStatusMessage({
        tone: "error",
        text: "Pin count and pitch (mm) must be positive numbers.",
      });
      return;
    }
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    ctrl.generatePadArray(preset, { count, pitchMm });
    syncFromController(ctrl);
    setPadName(String(ctrl.getState().pads.length + 1));
    setStatusMessage({
      tone: "success",
      text: `Generated ${count}-pin ${preset} array (${pitchMm} mm pitch).`,
    });
  }, [preset, presetCount, presetPitch, syncFromController]);

  const handleAddPad = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const name = padName.trim();
      const x = Number.parseFloat(padX);
      const y = Number.parseFloat(padY);
      const width = Number.parseFloat(padW);
      const height = Number.parseFloat(padH);
      const drill = Number.parseFloat(padDrill);
      if (
        !name ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(width) ||
        width <= 0 ||
        !Number.isFinite(height) ||
        height <= 0 ||
        !Number.isFinite(drill) ||
        drill < 0
      ) {
        setStatusMessage({
          tone: "error",
          text: "Enter a pad name, valid (x, y), positive width/height, and non-negative drill.",
        });
        return;
      }
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      ctrl.addPad({
        name,
        x,
        y,
        width,
        height,
        drill,
        shape: drill > 0 ? "circle" : "roundrect",
      });
      syncFromController(ctrl);
      setPadName(nextNumericName(name, ctrl.getState().pads.length));
      setStatusMessage(null);
    },
    [padDrill, padH, padName, padW, padX, padY, syncFromController],
  );

  const handleDownload = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const filename = `${sanitizeFileStem(fpState.name, "CustomFootprint")}.kicad_mod`;
    downloadTextFile(filename, ctrl.exportToKiCadMod());
    setStatusMessage({ tone: "success", text: `Downloaded ${filename}.` });
  }, [fpState.name]);

  const handleSaveToProject = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const filename = `${sanitizeFileStem(fpState.name, "CustomFootprint")}.kicad_mod`;
    const content = ctrl.exportToKiCadMod();
    setStatusMessage({ tone: "success", text: `Saved ${filename} to project.` });
    onSaveToProject?.(filename, content);
  }, [fpState.name, onSaveToProject]);

  return (
    <LibraryModalShell
      open={open}
      title="New KiCad Footprint (.kicad_mod)"
      palette={palette}
      canUndo={canUndo}
      canRedo={canRedo}
      onUndo={() =>
        runMutation((c) => {
          c.undo();
        })
      }
      onRedo={() =>
        runMutation((c) => {
          c.redo();
        })
      }
      onClose={onClose}
      statusMessage={statusMessage}
      footerActions={
        <>
          <button type="button" onClick={handleDownload} style={makeButtonStyle(palette)}>
            Download .kicad_mod
          </button>
          <button type="button" onClick={handleSaveToProject} style={makeButtonStyle(palette, { primary: true })}>
            Save to Project
          </button>
        </>
      }
    >
      {/* Left Column: Controls & Pad List */}
      <div
        style={{
          padding: 12,
          overflowY: "auto",
          borderRight: `1px solid ${palette.border}`,
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        {/* Footprint Name */}
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontWeight: 600 }}>
          Footprint Name
          <input
            aria-label="Footprint Name"
            type="text"
            value={fpState.name}
            onChange={(e) => runMutation((c) => c.setName(e.target.value))}
            placeholder="e.g. SOIC-8"
            style={inputStyle}
          />
        </label>

        {/* Preset Array Generator */}
        <div
          style={{
            padding: 9,
            borderRadius: 6,
            border: `1px solid ${palette.border}`,
            background: palette.bg,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ fontWeight: 700, fontSize: 11 }}>Preset Array Generator</div>
          <div style={{ display: "grid", gridTemplateColumns: "1.2fr 0.8fr 0.9fr", gap: 6 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Preset
              <select
                aria-label="Array preset"
                value={preset}
                onChange={(e) => setPreset(e.target.value as FootprintArrayPreset)}
                style={inputStyle}
              >
                {FOOTPRINT_ARRAY_PRESETS.map((p) => (
                  <option key={p} value={p} style={{ backgroundColor: palette.bg, color: palette.text }}>
                    {p}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Pins
              <input
                aria-label="Pin count"
                type="number"
                min={1}
                step={1}
                value={presetCount}
                onChange={(e) => setPresetCount(e.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Pitch (mm)
              <input
                aria-label="Pitch (mm)"
                type="number"
                min={0.1}
                step={0.05}
                value={presetPitch}
                onChange={(e) => setPresetPitch(e.target.value)}
                style={inputStyle}
              />
            </label>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button type="button" onClick={handleGenerateArray} style={makeButtonStyle(palette, { active: true })}>
              Generate Array
            </button>
            <button
              type="button"
              onClick={() =>
                runMutation((c) => {
                  c.autoGenerateCourtyard();
                })
              }
              style={makeButtonStyle(palette)}
            >
              Auto-Courtyard
            </button>
          </div>
        </div>

        {/* Add Pad Form */}
        <form
          onSubmit={handleAddPad}
          style={{
            padding: 9,
            borderRadius: 6,
            border: `1px solid ${palette.border}`,
            background: palette.bg,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ fontWeight: 700, fontSize: 11 }}>Add Pad</div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: 6 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Name
              <input
                aria-label="Pad name"
                type="text"
                value={padName}
                onChange={(e) => setPadName(e.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              X (mm)
              <input
                aria-label="Pad X (mm)"
                type="number"
                step={0.1}
                value={padX}
                onChange={(e) => setPadX(e.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Y (mm)
              <input
                aria-label="Pad Y (mm)"
                type="number"
                step={0.1}
                value={padY}
                onChange={(e) => setPadY(e.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Width (mm)
              <input
                aria-label="Pad width (mm)"
                type="number"
                min={0.05}
                step={0.05}
                value={padW}
                onChange={(e) => setPadW(e.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Height (mm)
              <input
                aria-label="Pad height (mm)"
                type="number"
                min={0.05}
                step={0.05}
                value={padH}
                onChange={(e) => setPadH(e.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Drill (mm)
              <input
                aria-label="Pad drill (mm)"
                type="number"
                min={0}
                step={0.05}
                value={padDrill}
                onChange={(e) => setPadDrill(e.target.value)}
                style={inputStyle}
              />
            </label>
          </div>
          <div>
            <button type="submit" style={makeButtonStyle(palette)}>
              Add Pad
            </button>
          </div>
        </form>

        {/* Pads List */}
        <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
          <div style={{ fontWeight: 700, color: palette.muted }}>Pads ({fpState.pads.length})</div>
          {fpState.pads.length === 0 ? (
            <div
              style={{
                padding: 10,
                borderRadius: 5,
                border: `1px solid ${palette.border}`,
                background: palette.bg,
                color: palette.muted,
              }}
            >
              No pads yet. Use Preset Array Generator or Add Pad above.
            </div>
          ) : (
            <div
              style={{
                maxHeight: 170,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              {fpState.pads.map((pad, idx) => (
                <div
                  key={`${pad.name}-${idx}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    padding: "4px 8px",
                    borderRadius: 4,
                    border: `1px solid ${palette.border}`,
                    background: palette.bg,
                    fontFamily: "var(--ms-font-mono, monospace)",
                    fontSize: 10,
                  }}
                >
                  <span>
                    <strong>{pad.name}</strong>{" "}
                    <span style={{ color: palette.muted }}>
                      ({pad.x}, {pad.y}) {pad.width}×{pad.height}
                      {pad.drill > 0 ? ` Ø${pad.drill}` : " SMD"}
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove pad ${pad.name}`}
                    onClick={() =>
                      runMutation((c) => {
                        c.removePad(pad.name);
                      })
                    }
                    style={{
                      ...makeButtonStyle(palette),
                      padding: "2px 6px",
                      fontSize: 10,
                      color: palette.err,
                    }}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Right Column: Live SVG Preview */}
      <div
        style={{
          padding: 12,
          display: "flex",
          flexDirection: "column",
          gap: 8,
          minHeight: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <span style={{ fontWeight: 700 }}>Live Preview</span>
          <span style={{ color: palette.muted, fontSize: 10 }}>
            Courtyard:{" "}
            {fpState.courtyard
              ? `${(fpState.courtyard.maxX - fpState.courtyard.minX).toFixed(2)}×${(fpState.courtyard.maxY - fpState.courtyard.minY).toFixed(2)} mm`
              : "none"}
          </span>
        </div>
        <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
          <FootprintSvgPreview state={fpState} palette={palette} />
        </div>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", color: palette.muted, fontSize: 10 }}>
          <span>
            <span style={{ color: palette.topCopper }}>■</span> SMD Pad
          </span>
          <span>
            <span style={{ color: palette.thtCopper }}>●</span> THT Pad / Drill
          </span>
          <span>
            <span style={{ color: palette.silk }}>□</span> Silkscreen
          </span>
          <span>
            <span style={{ color: palette.courtyard }}>┄</span> Courtyard
          </span>
        </div>
      </div>
    </LibraryModalShell>
  );
};

// ── Symbol Live SVG Preview ──

const SymbolSvgPreview: React.FC<{ state: SymbolState; palette: ModalPalette }> = ({ state, palette }) => {
  let minX = -8;
  let maxX = 8;
  let minY = -8;
  let maxY = 8;

  const expandPt = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const r of state.bodyRects) {
    // KiCad .kicad_sym uses Y-up coordinates; SVG uses Y-down.
    expandPt(r.x, -r.y);
    expandPt(r.x + r.width, -(r.y + r.height));
  }

  for (const pin of state.pins) {
    const rad = (pin.orientation * Math.PI) / 180;
    const endX = pin.x + pin.length * Math.cos(rad);
    const endY = pin.y + pin.length * Math.sin(rad);
    expandPt(pin.x, -pin.y);
    expandPt(endX, -endY);
  }

  const pad = 4.5;
  const vbX = minX - pad;
  const vbY = minY - pad;
  const vbW = Math.max(16, maxX - minX + pad * 2);
  const vbH = Math.max(16, maxY - minY + pad * 2);
  const strokeUnit = Math.max(0.18, Math.max(vbW, vbH) * 0.012);

  return (
    <svg
      viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
      preserveAspectRatio="xMidYMid meet"
      aria-label="Symbol live preview"
      style={{
        width: "100%",
        height: "100%",
        minHeight: 260,
        background: palette.canvasBg,
        borderRadius: 6,
        border: `1px solid ${palette.border}`,
      }}
    >
      {/* Origin crosshair */}
      <line
        x1={vbX}
        y1={0}
        x2={vbX + vbW}
        y2={0}
        stroke={palette.border}
        strokeWidth={strokeUnit * 0.5}
        strokeDasharray={`${strokeUnit * 2} ${strokeUnit * 2}`}
      />
      <line
        x1={0}
        y1={vbY}
        x2={0}
        y2={vbY + vbH}
        stroke={palette.border}
        strokeWidth={strokeUnit * 0.5}
        strokeDasharray={`${strokeUnit * 2} ${strokeUnit * 2}`}
      />

      {/* Body rectangles */}
      {state.bodyRects.map((rect, idx) => {
        const x1 = rect.x;
        const x2 = rect.x + rect.width;
        const y1 = -rect.y;
        const y2 = -(rect.y + rect.height);
        return (
          <rect
            key={`body-${idx}`}
            x={Math.min(x1, x2)}
            y={Math.min(y1, y2)}
            width={Math.abs(x2 - x1)}
            height={Math.abs(y2 - y1)}
            fill={rect.fill === "none" ? "none" : palette.symbolFill}
            stroke={palette.symbolStroke}
            strokeWidth={Math.max(strokeUnit, rect.strokeWidth)}
          />
        );
      })}

      {/* Reference & Value labels */}
      <text
        x={0}
        y={minY + 1.4}
        textAnchor="middle"
        fontSize={1.45}
        fontFamily="var(--ms-font-mono, monospace)"
        fontWeight={700}
        fill={palette.accent}
      >
        {state.referencePrefix}?
      </text>
      <text
        x={0}
        y={maxY - 0.6}
        textAnchor="middle"
        fontSize={1.35}
        fontFamily="var(--ms-font-mono, monospace)"
        fill={palette.text}
      >
        {state.value}
      </text>

      {/* Pins */}
      {state.pins.map((pin: SymbolPin, idx: number) => {
        const rad = (pin.orientation * Math.PI) / 180;
        const px = pin.x;
        const py = -pin.y;
        const endX = pin.x + pin.length * Math.cos(rad);
        const endY = -(pin.y + pin.length * Math.sin(rad));
        const midX = (px + endX) * 0.5;
        const midY = (py + endY) * 0.5;
        const nameOffsetX = Math.cos(rad) * 0.7;
        const nameOffsetY = -Math.sin(rad) * 0.7;
        const textAnchor = Math.abs(Math.cos(rad)) < 0.2 ? "middle" : Math.cos(rad) > 0 ? "start" : "end";

        return (
          <g key={`pin-${pin.number}-${idx}`}>
            <line
              x1={px}
              y1={py}
              x2={endX}
              y2={endY}
              stroke={palette.pinStroke}
              strokeWidth={strokeUnit * 1.1}
              strokeLinecap="round"
            />
            <circle cx={px} cy={py} r={strokeUnit * 1.3} fill={palette.pinStroke} />
            <text
              x={midX}
              y={midY - 0.45}
              textAnchor="middle"
              fontSize={1.05}
              fontFamily="var(--ms-font-mono, monospace)"
              fill={palette.muted}
            >
              {pin.number}
            </text>
            <text
              x={endX + nameOffsetX}
              y={endY + nameOffsetY + 0.35}
              textAnchor={textAnchor}
              fontSize={1.15}
              fontFamily="var(--ms-font-mono, monospace)"
              fill={palette.text}
            >
              {pin.name}
            </text>
          </g>
        );
      })}
    </svg>
  );
};

// ── Symbol Editor Modal ──

function createDefaultSymbolController(initialLibId?: string): SymbolEditorController {
  const libId = initialLibId?.trim() || "Custom:Part";
  const defaultVal = libId.includes(":") ? libId.split(":").slice(1).join(":") || libId : libId;
  return new SymbolEditorController({
    libId,
    referencePrefix: "U",
    value: defaultVal,
    unitCount: 1,
    bodyRects: [
      {
        x: -5.08,
        y: -5.08,
        width: 10.16,
        height: 10.16,
        unit: 0,
        fill: "background",
        strokeWidth: 0.254,
      },
    ],
  });
}

/**
 * Modal dialog wrapping `SymbolEditorController` with Lib ID / Reference / Value / Units
 * configuration, pin CRUD, undo/redo, live SVG preview, and `.kicad_sym` export.
 */
export const SymbolEditorModal: React.FC<SymbolEditorModalProps> = ({
  open,
  initialLibId,
  colorMode,
  onClose,
  onSaveToProject,
}) => {
  const palette = useMemo(() => createModalPalette(colorMode), [colorMode]);
  const inputStyle = useMemo(() => makeInputStyle(palette), [palette]);

  const controllerRef = useRef<SymbolEditorController | null>(null);
  const wasOpenRef = useRef(false);

  const [symState, setSymState] = useState<SymbolState>(() => {
    const ctrl = createDefaultSymbolController(initialLibId);
    controllerRef.current = ctrl;
    return ctrl.getState();
  });
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);

  // Add pin form state
  const [pinNumber, setPinNumber] = useState<string>("1");
  const [pinName, setPinName] = useState<string>("IN");
  const [pinX, setPinX] = useState<string>("-7.62");
  const [pinY, setPinY] = useState<string>("2.54");
  const [pinElectricalType, setPinElectricalType] = useState<SymbolPinElectricalType>("input");
  const [pinOrientation, setPinOrientation] = useState<number>(0);
  const [pinUnit, setPinUnit] = useState<number>(1);

  const [statusMessage, setStatusMessage] = useState<{
    tone: "success" | "error";
    text: string;
  } | null>(null);

  const syncFromController = useCallback((ctrl: SymbolEditorController) => {
    setSymState(ctrl.getState());
    setCanUndo(ctrl.canUndo());
    setCanRedo(ctrl.canRedo());
  }, []);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const ctrl = createDefaultSymbolController(initialLibId);
      controllerRef.current = ctrl;
      syncFromController(ctrl);
      setPinNumber("1");
      setPinName("IN");
      setPinX("-7.62");
      setPinY("2.54");
      setPinElectricalType("input");
      setPinOrientation(0);
      setPinUnit(1);
      setStatusMessage(null);
    }
    wasOpenRef.current = open;
  }, [initialLibId, open, syncFromController]);

  const runMutation = useCallback(
    (mutate: (ctrl: SymbolEditorController) => void) => {
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      mutate(ctrl);
      syncFromController(ctrl);
      setStatusMessage(null);
    },
    [syncFromController],
  );

  const updateSymbolMetadata = useCallback(
    (patch: { libId?: string; referencePrefix?: string; value?: string }) => {
      const cur = controllerRef.current?.getState() ?? symState;
      const nextCtrl = new SymbolEditorController({
        libId: patch.libId ?? cur.libId,
        referencePrefix: patch.referencePrefix ?? cur.referencePrefix,
        value: patch.value ?? cur.value,
        description: cur.description,
        unitCount: cur.unitCount,
        pins: cur.pins,
        bodyRects: cur.bodyRects,
      });
      controllerRef.current = nextCtrl;
      syncFromController(nextCtrl);
      setStatusMessage(null);
    },
    [symState, syncFromController],
  );

  const handleAddPin = useCallback(
    (e: React.FormEvent) => {
      e.preventDefault();
      const num = pinNumber.trim();
      const name = pinName.trim() || "~";
      const x = Number.parseFloat(pinX);
      const y = Number.parseFloat(pinY);
      if (!num || !Number.isFinite(x) || !Number.isFinite(y)) {
        setStatusMessage({
          tone: "error",
          text: "Enter a pin number and valid numeric (x, y) coordinates.",
        });
        return;
      }
      const ctrl = controllerRef.current;
      if (!ctrl) return;
      ctrl.addPin({
        number: num,
        name,
        x,
        y,
        electricalType: pinElectricalType,
        orientation: pinOrientation,
        unit: Math.min(symState.unitCount, Math.max(1, pinUnit)),
      });
      syncFromController(ctrl);
      setPinNumber(nextNumericName(num, ctrl.getState().pins.length));
      setStatusMessage(null);
    },
    [
      pinElectricalType,
      pinName,
      pinNumber,
      pinOrientation,
      pinUnit,
      pinX,
      pinY,
      symState.unitCount,
      syncFromController,
    ],
  );

  const handleDownload = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const filename = `${deriveSymbolFileStem(symState.libId)}.kicad_sym`;
    downloadTextFile(filename, ctrl.exportToKiCadSym());
    setStatusMessage({ tone: "success", text: `Downloaded ${filename}.` });
  }, [symState.libId]);

  const handleSaveToProject = useCallback(() => {
    const ctrl = controllerRef.current;
    if (!ctrl) return;
    const filename = `${deriveSymbolFileStem(symState.libId)}.kicad_sym`;
    const content = ctrl.exportToKiCadSym();
    setStatusMessage({ tone: "success", text: `Saved ${filename} to project.` });
    onSaveToProject?.(filename, content);
  }, [onSaveToProject, symState.libId]);

  return (
    <LibraryModalShell
      open={open}
      title="New KiCad Symbol (.kicad_sym)"
      palette={palette}
      canUndo={canUndo}
      canRedo={canRedo}
      onUndo={() =>
        runMutation((c) => {
          c.undo();
        })
      }
      onRedo={() =>
        runMutation((c) => {
          c.redo();
        })
      }
      onClose={onClose}
      statusMessage={statusMessage}
      footerActions={
        <>
          <button type="button" onClick={handleDownload} style={makeButtonStyle(palette)}>
            Download .kicad_sym
          </button>
          <button type="button" onClick={handleSaveToProject} style={makeButtonStyle(palette, { primary: true })}>
            Save to Project
          </button>
        </>
      }
    >
      {/* Left Column: Symbol Metadata, Pin Form, Pin List */}
      <div
        style={{
          padding: 12,
          overflowY: "auto",
          borderRight: `1px solid ${palette.border}`,
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        <div style={{ display: "grid", gridTemplateColumns: "1.4fr 0.7fr", gap: 8 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontWeight: 600 }}>
            Lib ID
            <input
              aria-label="Lib ID"
              type="text"
              value={symState.libId}
              onChange={(e) => updateSymbolMetadata({ libId: e.target.value })}
              placeholder="e.g. Custom:OpAmp"
              style={inputStyle}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontWeight: 600 }}>
            Reference Prefix
            <input
              aria-label="Reference Prefix"
              type="text"
              value={symState.referencePrefix}
              onChange={(e) => updateSymbolMetadata({ referencePrefix: e.target.value })}
              placeholder="U"
              style={inputStyle}
            />
          </label>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1.4fr 0.7fr", gap: 8 }}>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontWeight: 600 }}>
            Value
            <input
              aria-label="Value"
              type="text"
              value={symState.value}
              onChange={(e) => updateSymbolMetadata({ value: e.target.value })}
              placeholder="Part value"
              style={inputStyle}
            />
          </label>
          <label style={{ display: "flex", flexDirection: "column", gap: 3, fontWeight: 600 }}>
            Units
            <select
              aria-label="Units"
              value={symState.unitCount}
              onChange={(e) => {
                const nextUnits = Number.parseInt(e.target.value, 10);
                runMutation((c) => c.setUnitCount(nextUnits));
                if (pinUnit > nextUnits) setPinUnit(nextUnits);
              }}
              style={inputStyle}
            >
              {[1, 2, 3, 4].map((u) => (
                <option key={u} value={u} style={{ backgroundColor: palette.bg, color: palette.text }}>
                  {u}
                </option>
              ))}
            </select>
          </label>
        </div>

        {/* Add Pin Form */}
        <form
          onSubmit={handleAddPin}
          style={{
            padding: 9,
            borderRadius: 6,
            border: `1px solid ${palette.border}`,
            background: palette.bg,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ fontWeight: 700, fontSize: 11 }}>Add Pin</div>
          <div style={{ display: "grid", gridTemplateColumns: "0.7fr 1.1fr 0.8fr 0.8fr", gap: 6 }}>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Number
              <input
                aria-label="Pin number"
                type="text"
                value={pinNumber}
                onChange={(e) => setPinNumber(e.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Name
              <input
                aria-label="Pin name"
                type="text"
                value={pinName}
                onChange={(e) => setPinName(e.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              X (mm)
              <input
                aria-label="Pin X (mm)"
                type="number"
                step={1.27}
                value={pinX}
                onChange={(e) => setPinX(e.target.value)}
                style={inputStyle}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Y (mm)
              <input
                aria-label="Pin Y (mm)"
                type="number"
                step={1.27}
                value={pinY}
                onChange={(e) => setPinY(e.target.value)}
                style={inputStyle}
              />
            </label>
          </div>
          <div
            style={{
              display: "grid",
              gridTemplateColumns: symState.unitCount > 1 ? "1.2fr 1fr 0.6fr" : "1.2fr 1fr",
              gap: 6,
            }}
          >
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Electrical Type
              <select
                aria-label="Electrical type"
                value={pinElectricalType}
                onChange={(e) => setPinElectricalType(e.target.value as SymbolPinElectricalType)}
                style={inputStyle}
              >
                {SYMBOL_ELECTRICAL_TYPES.map((t) => (
                  <option key={t} value={t} style={{ backgroundColor: palette.bg, color: palette.text }}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
              Orientation
              <select
                aria-label="Pin orientation"
                value={pinOrientation}
                onChange={(e) => setPinOrientation(Number.parseInt(e.target.value, 10))}
                style={inputStyle}
              >
                {SYMBOL_ORIENTATIONS.map((o) => (
                  <option key={o.deg} value={o.deg} style={{ backgroundColor: palette.bg, color: palette.text }}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            {symState.unitCount > 1 && (
              <label style={{ display: "flex", flexDirection: "column", gap: 3, color: palette.muted }}>
                Unit
                <select
                  aria-label="Pin unit"
                  value={pinUnit}
                  onChange={(e) => setPinUnit(Number.parseInt(e.target.value, 10))}
                  style={inputStyle}
                >
                  {Array.from({ length: symState.unitCount }, (_, i) => i + 1).map((u) => (
                    <option key={u} value={u} style={{ backgroundColor: palette.bg, color: palette.text }}>
                      {u}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div>
            <button type="submit" style={makeButtonStyle(palette)}>
              Add Pin
            </button>
          </div>
        </form>

        {/* Pins List */}
        <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
          <div style={{ fontWeight: 700, color: palette.muted }}>Pins ({symState.pins.length})</div>
          {symState.pins.length === 0 ? (
            <div
              style={{
                padding: 10,
                borderRadius: 5,
                border: `1px solid ${palette.border}`,
                background: palette.bg,
                color: palette.muted,
              }}
            >
              No pins yet. Add pins above using 1.27 mm / 2.54 mm grid spacing.
            </div>
          ) : (
            <div
              style={{
                maxHeight: 170,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              {symState.pins.map((pin, idx) => (
                <div
                  key={`${pin.number}-${idx}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 6,
                    padding: "4px 8px",
                    borderRadius: 4,
                    border: `1px solid ${palette.border}`,
                    background: palette.bg,
                    fontFamily: "var(--ms-font-mono, monospace)",
                    fontSize: 10,
                  }}
                >
                  <span>
                    <strong>#{pin.number}</strong> {pin.name}{" "}
                    <span style={{ color: palette.muted }}>
                      ({pin.x}, {pin.y}) {pin.electricalType}
                      {symState.unitCount > 1 ? ` U${pin.unit}` : ""}
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={`Remove pin ${pin.number}`}
                    onClick={() =>
                      runMutation((c) => {
                        c.removePin(pin.number);
                      })
                    }
                    style={{
                      ...makeButtonStyle(palette),
                      padding: "2px 6px",
                      fontSize: 10,
                      color: palette.err,
                    }}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Right Column: Live SVG Preview */}
      <div
        style={{
          padding: 12,
          display: "flex",
          flexDirection: "column",
          gap: 8,
          minHeight: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <span style={{ fontWeight: 700 }}>Live Preview</span>
          <span style={{ color: palette.muted, fontSize: 10 }}>
            {symState.libId} ({symState.unitCount} {symState.unitCount === 1 ? "unit" : "units"})
          </span>
        </div>
        <div style={{ flex: 1, minHeight: 0, display: "flex" }}>
          <SymbolSvgPreview state={symState} palette={palette} />
        </div>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", color: palette.muted, fontSize: 10 }}>
          <span>
            <span style={{ color: palette.symbolStroke }}>□</span> Body Rect
          </span>
          <span>
            <span style={{ color: palette.pinStroke }}>●─</span> Pin &amp; Connection Point
          </span>
        </div>
      </div>
    </LibraryModalShell>
  );
};
