// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  evaluateUmpFromMachiningProgram,
  parseMachiningSource,
  type AstmE3012UmpResult,
  type MachiningProgram,
  type MillingFrameState,
  type UmpMaterialId,
} from "@modelscript/cad";
import { OrbitControls } from "@react-three/drei";
import { Canvas } from "@react-three/fiber";
import type { editor } from "monaco-editor";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { MillingSimulator3D, type MillingEngineMode } from "../../../internal/MillingSimulator3D";
import { UMP_EXPORT_FORMATS, generateUmpExport, type UmpExportFormatId } from "./ump-export-helpers";

const UMP_MATERIAL_OPTIONS: readonly UmpMaterialId[] = ["6061-T6", "7075-T6", "304-SS", "Ti-6Al-4V", "FR4-PCB"];

export interface MillingSafeInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface WorkbenchMillingViewportProps {
  source: string;
  dialect: string;
  colorMode: "dark" | "light";
  editor?: editor.ICodeEditor | null | undefined;
  onRevealLine?: ((line: number) => void) | undefined;
  fitInsets?: MillingSafeInsets | undefined;
}

const SPEED_OPTIONS = [0.5, 1, 2, 5] as const;
const MILLING_LINE_STYLE_ID = "ms-milling-sync-line-styles";

function ensureMillingLineHighlightStyles(): void {
  if (typeof document === "undefined") return;
  if (document.getElementById(MILLING_LINE_STYLE_ID)) return;
  const style = document.createElement("style");
  style.id = MILLING_LINE_STYLE_ID;
  style.textContent = [
    ".ms-milling-active-line { background-color: rgba(56, 189, 248, 0.18) !important; box-shadow: inset 3px 0 0 #38bdf8; }",
    ".ms-milling-active-glyph { background-color: #38bdf8; border-radius: 50%; margin-left: 4px; width: 6px !important; height: 6px !important; margin-top: 6px; }",
  ].join("\n");
  document.head.appendChild(style);
}

function computeFixtureBottomY(program: MachiningProgram, targetExtent = 60): number {
  const min = program.stock.min;
  const max = program.stock.max;
  const sizeX = Math.max(1e-3, max[0] - min[0]);
  const sizeY = Math.max(1e-3, max[1] - min[1]);
  const sizeZ = Math.max(1e-3, max[2] - min[2]);
  const maxDim = Math.max(sizeX, sizeY, sizeZ, 1e-3);
  const worldScale = targetExtent / maxDim;
  const worldSizeZ = sizeZ * worldScale;
  const fixtureThickness = Math.max(1.2, worldSizeZ * 0.22);
  return -worldSizeZ * 0.5 - fixtureThickness - 0.08;
}

export const WorkbenchMillingViewport: React.FC<WorkbenchMillingViewportProps> = ({
  source,
  dialect,
  colorMode,
  editor: codeEditor,
  onRevealLine,
  fitInsets,
}) => {
  const isDark = colorMode === "dark";

  const topInset = fitInsets ? Math.max(12, fitInsets.top) : 12;
  const leftInset = fitInsets ? Math.max(12, fitInsets.left) : 12;
  const rightInset = fitInsets ? Math.max(12, fitInsets.right) : 12;
  const bottomInset = fitInsets ? Math.max(14, fitInsets.bottom + 8) : 14;

  const program = useMemo<MachiningProgram>(() => {
    try {
      return parseMachiningSource(source, dialect);
    } catch {
      return {
        name: "Machining Program",
        format: "generic",
        units: "mm",
        stock: { min: [-50, -50, -20], max: [50, 50, 0] },
        tools: { 1: { id: 1, name: "T1", type: "flat", diameter: 6, fluteLength: 20 } },
        segments: [],
      };
    }
  }, [source, dialect]);

  const fixtureGridY = useMemo(() => computeFixtureBottomY(program), [program]);

  const [isPlaying, setIsPlaying] = useState(true);
  const [speedIndex, setSpeedIndex] = useState(1); // 1x default
  const [sliderValue, setSliderValue] = useState(0);
  const [frameState, setFrameState] = useState<MillingFrameState | null>(null);
  const [autoPauseReason, setAutoPauseReason] = useState<string | null>(null);

  const [showToolpaths, setShowToolpaths] = useState(true);
  const [showRapids, setShowRapids] = useState(true);
  const [showStock, setShowStock] = useState(true);
  const [showFade, setShowFade] = useState(true);
  const [autoPauseOnOpChange, setAutoPauseOnOpChange] = useState(false);
  const [syncLine, setSyncLine] = useState(true);
  const [engineMode, setEngineMode] = useState<MillingEngineMode>("heightfield");
  const [materialId, setMaterialId] = useState<UmpMaterialId>("6061-T6");
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exportFeedback, setExportFeedback] = useState<string | null>(null);
  const [exportPreview, setExportPreview] = useState<{
    label: string;
    filename: string;
    content: string;
  } | null>(null);

  const umpResult = useMemo<AstmE3012UmpResult>(
    () => evaluateUmpFromMachiningProgram(program, { material: materialId }),
    [program, materialId],
  );

  const exportMenuRef = useRef<HTMLDivElement | null>(null);
  const exportFeedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (exportFeedbackTimerRef.current) {
        clearTimeout(exportFeedbackTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!exportMenuOpen || typeof document === "undefined") return;
    const handlePointerDown = (ev: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(ev.target as Node)) {
        setExportMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [exportMenuOpen]);

  const showTimedFeedback = useCallback((msg: string) => {
    setExportFeedback(msg);
    if (exportFeedbackTimerRef.current) {
      clearTimeout(exportFeedbackTimerRef.current);
    }
    exportFeedbackTimerRef.current = setTimeout(() => {
      setExportFeedback(null);
    }, 2400);
  }, []);

  const copyTextToClipboard = useCallback(
    async (text: string, label: string) => {
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          showTimedFeedback(`Copied ${label}`);
          return;
        }
      } catch {
        // Fallback: preview drawer allows manual copy
      }
      showTimedFeedback(`Previewing ${label}`);
    },
    [showTimedFeedback],
  );

  const handleUmpExport = useCallback(
    (formatId: UmpExportFormatId) => {
      const exported = generateUmpExport(formatId, umpResult, program);
      setExportMenuOpen(false);
      setExportPreview(exported);
      void copyTextToClipboard(exported.content, exported.label);
    },
    [umpResult, program, copyTextToClipboard],
  );

  const progressRef = useRef(0);
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const syncLineRef = useRef(syncLine);
  syncLineRef.current = syncLine;
  const onRevealLineRef = useRef(onRevealLine);
  onRevealLineRef.current = onRevealLine;

  const decorationsRef = useRef<editor.IEditorDecorationsCollection | null>(null);
  const lastSyncedLineRef = useRef<number | null>(null);
  const isSyncingFrom3DRef = useRef(false);
  const fromCursorSyncRef = useRef(false);

  const speed = SPEED_OPTIONS[speedIndex] ?? 1;

  // Reset playback state when dialect changes or program becomes empty
  useEffect(() => {
    setAutoPauseReason(null);
    lastSyncedLineRef.current = null;
    if (program.segments.length === 0) {
      setIsPlaying(false);
      progressRef.current = 0;
      setSliderValue(0);
      setFrameState(null);
    } else {
      progressRef.current = 0;
      setSliderValue(0);
      setIsPlaying(true);
    }
  }, [dialect, program.segments.length]);

  // Clear or update Monaco line highlight decoration when syncLine or frame sourceLine changes
  const applyLineDecoration = useCallback(
    (line: number | undefined) => {
      if (!codeEditor) return;
      if (!syncLineRef.current || !line || line < 1) {
        decorationsRef.current?.clear();
        return;
      }
      const model = codeEditor.getModel();
      if (!model) return;
      ensureMillingLineHighlightStyles();
      const safeLine = Math.max(1, Math.min(model.getLineCount(), line));
      const decs: editor.IModelDeltaDecoration[] = [
        {
          range: {
            startLineNumber: safeLine,
            startColumn: 1,
            endLineNumber: safeLine,
            endColumn: model.getLineMaxColumn(safeLine),
          },
          options: {
            isWholeLine: true,
            className: "ms-milling-active-line",
            glyphMarginClassName: "ms-milling-active-glyph",
          },
        },
      ];
      if (!decorationsRef.current) {
        decorationsRef.current = codeEditor.createDecorationsCollection(decs);
      } else {
        decorationsRef.current.set(decs);
      }
    },
    [codeEditor],
  );

  useEffect(() => {
    if (!syncLine) {
      decorationsRef.current?.clear();
      lastSyncedLineRef.current = null;
      return;
    }
    if (frameState?.sourceLine) {
      applyLineDecoration(frameState.sourceLine);
    }
  }, [syncLine, frameState?.sourceLine, applyLineDecoration]);

  // Clear Monaco decorations when editor changes or component unmounts
  useEffect(() => {
    return () => {
      decorationsRef.current?.clear();
      decorationsRef.current = null;
    };
  }, [codeEditor]);

  // Editor -> 3D cursor sync while paused
  useEffect(() => {
    if (!codeEditor) return;
    const disposable = codeEditor.onDidChangeCursorPosition((e) => {
      if (isPlayingRef.current || isSyncingFrom3DRef.current) return;
      const line = e.position.lineNumber;
      const segs = program.segments;
      const total = segs.length;
      if (total === 0) return;
      const idx = segs.findIndex((seg) => (seg.sourceLine ?? 0) >= line);
      if (idx === -1) return;
      const nextProgress = Math.min(1, (idx + 0.95) / total);
      fromCursorSyncRef.current = true;
      setAutoPauseReason(null);
      progressRef.current = nextProgress;
      setSliderValue(nextProgress);
    });
    return () => {
      disposable.dispose();
    };
  }, [codeEditor, program.segments]);

  const handleProgressUpdate = useCallback((p: number) => {
    setSliderValue(p);
  }, []);

  const handleFrameStateUpdate = useCallback(
    (nextFrame: MillingFrameState) => {
      setFrameState(nextFrame);
      const line = nextFrame.sourceLine;
      if (syncLineRef.current && line && line > 0 && line !== lastSyncedLineRef.current) {
        lastSyncedLineRef.current = line;
        applyLineDecoration(line);
        if (fromCursorSyncRef.current) {
          fromCursorSyncRef.current = false;
        } else {
          isSyncingFrom3DRef.current = true;
          try {
            onRevealLineRef.current?.(line);
          } finally {
            if (typeof requestAnimationFrame === "function") {
              requestAnimationFrame(() => {
                isSyncingFrom3DRef.current = false;
              });
            } else {
              isSyncingFrom3DRef.current = false;
            }
          }
        }
      } else if (fromCursorSyncRef.current) {
        fromCursorSyncRef.current = false;
      }
    },
    [applyLineDecoration],
  );

  const handleCompleted = useCallback(() => {
    setIsPlaying(false);
  }, []);

  const handleAutoPaused = useCallback((reason: string) => {
    setIsPlaying(false);
    setAutoPauseReason(reason);
  }, []);

  const togglePlay = useCallback(() => {
    if (program.segments.length === 0) return;
    setAutoPauseReason(null);
    setIsPlaying((prev) => {
      if (!prev && progressRef.current >= 1 - 1e-6) {
        progressRef.current = 0;
        setSliderValue(0);
        lastSyncedLineRef.current = null;
      }
      return !prev;
    });
  }, [program.segments.length]);

  const stepBy = useCallback(
    (delta: -1 | 1) => {
      const total = program.segments.length;
      if (total === 0) return;
      setIsPlaying(false);
      setAutoPauseReason(null);
      fromCursorSyncRef.current = false;
      const curIdx =
        frameState?.segmentIndex ?? Math.min(total - 1, Math.max(0, Math.floor(progressRef.current * total)));
      if (delta > 0) {
        const nextIdx = Math.min(total - 1, curIdx + 1);
        const nextProgress = curIdx >= total - 1 ? 1 : (nextIdx + 0.95) / total;
        progressRef.current = nextProgress;
        setSliderValue(nextProgress);
      } else {
        const prevIdx = Math.max(0, curIdx - 1);
        const nextProgress = prevIdx === 0 ? 0 : (prevIdx + 0.95) / total;
        progressRef.current = nextProgress;
        setSliderValue(nextProgress);
      }
    },
    [program.segments.length, frameState?.segmentIndex],
  );

  const cycleSpeed = useCallback(() => {
    setSpeedIndex((prev) => (prev + 1) % SPEED_OPTIONS.length);
  }, []);

  const handleScrub = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const val = Math.max(0, Math.min(1, parseFloat(e.target.value)));
    if (!Number.isFinite(val)) return;
    setIsPlaying(false);
    setAutoPauseReason(null);
    fromCursorSyncRef.current = false;
    progressRef.current = val;
    setSliderValue(val);
  }, []);

  const panelBg = isDark ? "rgba(15, 23, 42, 0.84)" : "rgba(255, 255, 255, 0.9)";
  const panelBorder = isDark ? "rgba(148, 163, 184, 0.2)" : "rgba(15, 23, 42, 0.12)";
  const textPrimary = isDark ? "#f1f5f9" : "#0f172a";
  const textMuted = isDark ? "#94a3b8" : "#475569";

  const totalSegments = frameState?.totalSegments ?? program.segments.length;
  const segmentIndex = frameState?.segmentIndex ?? 0;
  const activeTool = frameState?.tool ??
    program.tools[1] ?? { id: 1, diameter: 6, type: "flat" as const, fluteLength: 20 };
  const segKind = (frameState?.segmentKind ?? program.segments[0]?.kind ?? "rapid").toUpperCase();
  const pos = frameState?.toolPosition ?? program.segments[0]?.start ?? [0, 0, 0];
  const removedPct = ((frameState?.removedVolumeRatio ?? 0) * 100).toFixed(1);
  const opLabel = frameState?.opLabel || program.segments[segmentIndex]?.opLabel || "Machining";

  const kindColor = segKind === "CUT" ? "#22c55e" : segKind === "PLUNGE" ? "#38bdf8" : "#f59e0b";

  const toggles: Array<{
    key: string;
    label: string;
    active: boolean;
    onToggle: () => void;
    accent: string;
  }> = [
    {
      key: "toolpaths",
      label: "Toolpaths",
      active: showToolpaths,
      onToggle: () => setShowToolpaths((v) => !v),
      accent: "#22c55e",
    },
    { key: "rapids", label: "Rapids", active: showRapids, onToggle: () => setShowRapids((v) => !v), accent: "#f59e0b" },
    { key: "stock", label: "Stock", active: showStock, onToggle: () => setShowStock((v) => !v), accent: "#94a3b8" },
    { key: "fade", label: "Fade Cut", active: showFade, onToggle: () => setShowFade((v) => !v), accent: "#38bdf8" },
    {
      key: "autopause",
      label: "Auto-Pause",
      active: autoPauseOnOpChange,
      onToggle: () => {
        setAutoPauseOnOpChange((v) => !v);
        setAutoPauseReason(null);
      },
      accent: "#f59e0b",
    },
    {
      key: "syncline",
      label: "Sync Line",
      active: syncLine,
      onToggle: () => setSyncLine((v) => !v),
      accent: "#38bdf8",
    },
    {
      key: "sdf5axis",
      label: "5-Axis SDF",
      active: engineMode === "sdf-5axis",
      onToggle: () => setEngineMode((m) => (m === "sdf-5axis" ? "heightfield" : "sdf-5axis")),
      accent: "#a855f7",
    },
  ];

  return (
    <div
      data-testid="workbench-milling-viewport"
      style={{
        position: "relative",
        width: "100%",
        height: "100%",
        overflow: "hidden",
        backgroundColor: isDark ? "#0b1120" : "#f1f5f9",
        color: textPrimary,
        fontFamily: "var(--fontStack-sansSerif, system-ui, -apple-system, sans-serif)",
      }}
    >
      <div
        style={{
          position: "absolute",
          inset: 0,
          paddingTop: fitInsets?.top ?? 0,
          paddingRight: fitInsets?.right ?? 0,
          paddingBottom: fitInsets?.bottom ?? 0,
          paddingLeft: fitInsets?.left ?? 0,
          boxSizing: "border-box",
        }}
      >
        <Canvas gl={{ preserveDrawingBuffer: true }} camera={{ position: [56, 48, 56], fov: 45 }}>
          <color attach="background" args={[isDark ? "#0b1120" : "#f1f5f9"]} />
          <ambientLight intensity={0.68} />
          <directionalLight position={[60, 90, 50]} intensity={1.1} />
          <directionalLight position={[-50, 40, -60]} intensity={0.42} />
          <gridHelper
            args={[120, 24, isDark ? "#334155" : "#cbd5e1", isDark ? "#1e293b" : "#e2e8f0"]}
            position={[0, fixtureGridY, 0]}
          />
          <MillingSimulator3D
            program={program}
            isPlaying={isPlaying}
            speed={speed}
            progressRef={progressRef}
            onProgressUpdate={handleProgressUpdate}
            onFrameStateUpdate={handleFrameStateUpdate}
            onCompleted={handleCompleted}
            onAutoPaused={handleAutoPaused}
            showStock={showStock}
            showFade={showFade}
            showToolpaths={showToolpaths}
            showRapids={showRapids}
            autoPauseOnOpChange={autoPauseOnOpChange}
            engineMode={engineMode}
            collisions={umpResult.collisions}
          />
          <OrbitControls makeDefault enableDamping dampingFactor={0.08} />
        </Canvas>
      </div>

      {/* Top Overlay: ClearNC-style Toggles & Compact HUD Card */}
      <div
        style={{
          position: "absolute",
          top: topInset,
          left: leftInset,
          right: rightInset,
          zIndex: 12,
          display: "flex",
          flexWrap: "wrap",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 10,
          pointerEvents: "none",
        }}
      >
        {/* Top-left ClearNC Toggle Pills */}
        <div
          data-testid="milling-viewport-toggles"
          style={{
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 5,
            padding: "4px 6px",
            borderRadius: 999,
            backgroundColor: panelBg,
            border: `1px solid ${panelBorder}`,
            backdropFilter: "blur(10px)",
            boxShadow: isDark ? "0 6px 20px rgba(0, 0, 0, 0.4)" : "0 4px 14px rgba(15, 23, 42, 0.08)",
            pointerEvents: "auto",
          }}
        >
          {toggles.map((tog) => (
            <button
              key={tog.key}
              type="button"
              aria-pressed={tog.active}
              onClick={tog.onToggle}
              style={{
                height: 24,
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                padding: "0 9px",
                borderRadius: 999,
                border: tog.active ? `1px solid ${tog.accent}` : "1px solid transparent",
                backgroundColor: tog.active
                  ? isDark
                    ? "rgba(255, 255, 255, 0.08)"
                    : "rgba(15, 23, 42, 0.07)"
                  : "transparent",
                color: tog.active ? textPrimary : textMuted,
                fontSize: 11,
                fontWeight: 600,
                cursor: "pointer",
                lineHeight: 1,
                whiteSpace: "nowrap",
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: "50%",
                  backgroundColor: tog.active ? tog.accent : isDark ? "rgba(255,255,255,0.28)" : "rgba(15,23,42,0.25)",
                }}
              />
              {tog.label}
            </button>
          ))}

          <span
            aria-hidden="true"
            style={{
              width: 1,
              height: 16,
              backgroundColor: panelBorder,
              margin: "0 2px",
            }}
          />

          <select
            aria-label="Stock material preset"
            value={materialId}
            onChange={(e) => setMaterialId(e.target.value as UmpMaterialId)}
            style={{
              height: 24,
              padding: "0 6px",
              borderRadius: 999,
              border: `1px solid ${panelBorder}`,
              backgroundColor: isDark ? "rgba(2, 6, 23, 0.55)" : "rgba(15, 23, 42, 0.05)",
              color: textPrimary,
              fontSize: 11,
              fontWeight: 600,
              cursor: "pointer",
              outline: "none",
            }}
          >
            {UMP_MATERIAL_OPTIONS.map((mat) => (
              <option key={mat} value={mat}>
                {mat}
              </option>
            ))}
          </select>

          <div ref={exportMenuRef} style={{ position: "relative", display: "inline-flex", alignItems: "center" }}>
            <button
              type="button"
              data-testid="milling-ump-export-btn"
              aria-expanded={exportMenuOpen}
              aria-haspopup="menu"
              onClick={() => setExportMenuOpen((v) => !v)}
              style={{
                height: 24,
                display: "inline-flex",
                alignItems: "center",
                gap: 4,
                padding: "0 9px",
                borderRadius: 999,
                border: exportMenuOpen ? "1px solid #38bdf8" : `1px solid ${panelBorder}`,
                backgroundColor: isDark ? "rgba(56, 189, 248, 0.14)" : "rgba(14, 165, 233, 0.1)",
                color: isDark ? "#7dd3fc" : "#0369a1",
                fontSize: 11,
                fontWeight: 700,
                cursor: "pointer",
                lineHeight: 1,
                whiteSpace: "nowrap",
              }}
            >
              UMP Export ▾
            </button>

            {exportMenuOpen && (
              <div
                role="menu"
                data-testid="milling-ump-export-menu"
                style={{
                  position: "absolute",
                  top: "calc(100% + 6px)",
                  right: 0,
                  minWidth: 184,
                  padding: 4,
                  borderRadius: 10,
                  backgroundColor: isDark ? "rgba(15, 23, 42, 0.96)" : "rgba(255, 255, 255, 0.98)",
                  border: `1px solid ${panelBorder}`,
                  boxShadow: isDark ? "0 10px 28px rgba(0, 0, 0, 0.55)" : "0 10px 24px rgba(15, 23, 42, 0.14)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 2,
                  zIndex: 30,
                }}
              >
                {UMP_EXPORT_FORMATS.map((fmt) => (
                  <button
                    key={fmt.id}
                    type="button"
                    role="menuitem"
                    onClick={() => handleUmpExport(fmt.id)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      width: "100%",
                      padding: "6px 9px",
                      borderRadius: 6,
                      border: "none",
                      backgroundColor: "transparent",
                      color: textPrimary,
                      fontSize: 11,
                      fontWeight: 600,
                      textAlign: "left",
                      cursor: "pointer",
                    }}
                  >
                    <span>{fmt.label}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {exportFeedback && (
            <span
              data-testid="milling-ump-export-feedback"
              style={{
                padding: "2px 8px",
                borderRadius: 999,
                fontSize: 10,
                fontWeight: 700,
                backgroundColor: isDark ? "rgba(34, 197, 94, 0.18)" : "rgba(34, 197, 94, 0.14)",
                color: isDark ? "#86efac" : "#15803d",
                border: "1px solid rgba(34, 197, 94, 0.35)",
                whiteSpace: "nowrap",
              }}
            >
              {exportFeedback}
            </span>
          )}
        </div>

        {/* Top-right Compact HUD Card */}
        <div
          data-testid="milling-viewport-hud"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 6,
            minWidth: 250,
            maxWidth: 330,
            padding: "8px 11px",
            borderRadius: 10,
            backgroundColor: panelBg,
            border: `1px solid ${panelBorder}`,
            backdropFilter: "blur(10px)",
            boxShadow: isDark ? "0 6px 20px rgba(0, 0, 0, 0.4)" : "0 4px 14px rgba(15, 23, 42, 0.08)",
            pointerEvents: "auto",
            fontSize: 11,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span
              style={{
                fontWeight: 700,
                fontSize: 12,
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={opLabel}
            >
              {opLabel}
            </span>
            <span
              style={{
                padding: "1px 6px",
                borderRadius: 5,
                fontSize: 10,
                fontWeight: 700,
                letterSpacing: "0.04em",
                backgroundColor: isDark ? "rgba(56, 189, 248, 0.18)" : "rgba(14, 165, 233, 0.14)",
                color: isDark ? "#7dd3fc" : "#0369a1",
                border: `1px solid ${isDark ? "rgba(56, 189, 248, 0.35)" : "rgba(14, 165, 233, 0.3)"}`,
                flexShrink: 0,
              }}
            >
              {program.format.toUpperCase()}
            </span>
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ color: textMuted, fontWeight: 600 }}>
              T{activeTool.id} • Ø{activeTool.diameter.toFixed(1)}mm
            </span>
            <span
              style={{
                padding: "1px 6px",
                borderRadius: 4,
                fontSize: 10,
                fontWeight: 700,
                color: kindColor,
                backgroundColor: isDark ? "rgba(255, 255, 255, 0.06)" : "rgba(15, 23, 42, 0.05)",
                border: `1px solid ${kindColor}`,
              }}
            >
              {segKind}
            </span>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
              gap: 6,
              fontFamily: "var(--fontStack-monospace, ui-monospace, SFMono-Regular, monospace)",
              fontSize: 11,
              padding: "4px 6px",
              borderRadius: 6,
              backgroundColor: isDark ? "rgba(2, 6, 23, 0.55)" : "rgba(15, 23, 42, 0.04)",
            }}
          >
            <span>
              <span style={{ color: textMuted }}>X </span>
              {pos[0].toFixed(2)}
            </span>
            <span>
              <span style={{ color: textMuted }}>Y </span>
              {pos[1].toFixed(2)}
            </span>
            <span>
              <span style={{ color: textMuted }}>Z </span>
              {pos[2].toFixed(2)}
            </span>
          </div>

          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ color: textMuted }}>
              Removed: <strong style={{ color: textPrimary }}>{removedPct}%</strong>
            </span>
            {frameState?.sourceLine ? (
              <span
                style={{
                  color: textMuted,
                  fontFamily: "var(--fontStack-monospace, ui-monospace, monospace)",
                }}
              >
                L{frameState.sourceLine}
              </span>
            ) : null}
          </div>

          {/* ASTM E3012 UMP Sustainability Strip */}
          <div
            data-testid="milling-ump-sustainability"
            style={{
              display: "flex",
              flexDirection: "column",
              gap: 3,
              padding: "5px 7px",
              borderRadius: 6,
              backgroundColor: isDark ? "rgba(2, 6, 23, 0.55)" : "rgba(15, 23, 42, 0.04)",
              border: `1px solid ${panelBorder}`,
              fontSize: 10,
              fontFamily: "var(--fontStack-monospace, ui-monospace, SFMono-Regular, monospace)",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                flexWrap: "wrap",
              }}
            >
              <span style={{ color: textMuted }}>
                Energy:{" "}
                <strong style={{ color: textPrimary }}>{umpResult.outputs.totalEnergyKwh.toFixed(3)} kWh</strong>
              </span>
              <span style={{ color: textMuted }}>
                CO₂e: <strong style={{ color: textPrimary }}>{umpResult.outputs.scope2Co2Kg.toFixed(3)} kg</strong>
              </span>
              <span style={{ color: textMuted }}>
                Cost: <strong style={{ color: textPrimary }}>${umpResult.outputs.unitCostUsd.toFixed(2)}</strong>
              </span>
            </div>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
                flexWrap: "wrap",
              }}
            >
              <span style={{ color: textMuted }}>
                Swarf: <strong style={{ color: textPrimary }}>{umpResult.outputs.swarfMassKg.toFixed(3)} kg</strong>
              </span>
              <span style={{ color: textMuted }}>
                Wear:{" "}
                <strong style={{ color: textPrimary }}>
                  {(umpResult.transformations.maxToolWearFraction * 100).toFixed(1)}%
                </strong>
              </span>
            </div>
          </div>

          {umpResult.collisions.length > 0 && (
            <button
              type="button"
              data-testid="milling-collision-badge"
              onClick={() => {
                const firstLine = umpResult.collisions[0]?.sourceLine;
                if (firstLine && onRevealLine) {
                  onRevealLine(firstLine);
                }
              }}
              title={umpResult.collisions.map((c) => c.message).join("\n")}
              style={{
                padding: "4px 8px",
                borderRadius: 6,
                fontSize: 10,
                fontWeight: 700,
                textAlign: "left",
                backgroundColor: isDark ? "rgba(239, 68, 68, 0.2)" : "rgba(239, 68, 68, 0.12)",
                border: "1px solid rgba(239, 68, 68, 0.65)",
                color: isDark ? "#fca5a5" : "#b91c1c",
                cursor: umpResult.collisions[0]?.sourceLine && onRevealLine ? "pointer" : "default",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              ⚠ {umpResult.collisions.length} Rapid Collision(s)
            </button>
          )}

          {(autoPauseReason || autoPauseOnOpChange) && (
            <div
              data-testid="milling-autopause-indicator"
              style={{
                padding: "3px 7px",
                borderRadius: 6,
                fontSize: 10,
                fontWeight: 600,
                backgroundColor: autoPauseReason
                  ? "rgba(245, 158, 11, 0.2)"
                  : isDark
                    ? "rgba(245, 158, 11, 0.1)"
                    : "rgba(245, 158, 11, 0.12)",
                border: `1px solid ${autoPauseReason ? "rgba(245, 158, 11, 0.7)" : "rgba(245, 158, 11, 0.32)"}`,
                color: isDark ? "#fcd34d" : "#b45309",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
              title={autoPauseReason ?? "Auto-pause armed on operation or tool change"}
            >
              {autoPauseReason ? `Paused: ${autoPauseReason}` : "Auto-Pause: Armed on Op/Tool Change"}
            </div>
          )}
        </div>
      </div>

      {/* Compact UMP Export Preview Drawer */}
      {exportPreview && (
        <div
          data-testid="milling-ump-export-preview"
          style={{
            position: "absolute",
            right: rightInset,
            bottom: bottomInset + 48,
            zIndex: 20,
            width: "min(440px, calc(100% - 24px))",
            maxHeight: "48%",
            display: "flex",
            flexDirection: "column",
            borderRadius: 10,
            backgroundColor: isDark ? "rgba(15, 23, 42, 0.96)" : "rgba(255, 255, 255, 0.98)",
            border: `1px solid ${panelBorder}`,
            boxShadow: isDark ? "0 12px 32px rgba(0, 0, 0, 0.6)" : "0 10px 28px rgba(15, 23, 42, 0.16)",
            backdropFilter: "blur(10px)",
            overflow: "hidden",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "7px 10px",
              borderBottom: `1px solid ${panelBorder}`,
              fontSize: 11,
              fontWeight: 700,
            }}
          >
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              UMP Export — {exportPreview.label} ({exportPreview.filename})
            </span>
            <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexShrink: 0 }}>
              <button
                type="button"
                onClick={() => void copyTextToClipboard(exportPreview.content, exportPreview.label)}
                style={{
                  height: 22,
                  padding: "0 8px",
                  borderRadius: 5,
                  border: "1px solid rgba(56, 189, 248, 0.55)",
                  backgroundColor: isDark ? "rgba(14, 165, 233, 0.22)" : "rgba(14, 165, 233, 0.12)",
                  color: textPrimary,
                  fontSize: 10,
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                Copy
              </button>
              <button
                type="button"
                onClick={() => setExportPreview(null)}
                aria-label="Close UMP export preview"
                style={{
                  height: 22,
                  padding: "0 7px",
                  borderRadius: 5,
                  border: `1px solid ${panelBorder}`,
                  backgroundColor: "transparent",
                  color: textMuted,
                  fontSize: 10,
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                Close
              </button>
            </div>
          </div>
          <pre
            style={{
              margin: 0,
              padding: "8px 10px",
              overflow: "auto",
              fontSize: 10,
              lineHeight: 1.45,
              fontFamily: "var(--fontStack-monospace, ui-monospace, SFMono-Regular, monospace)",
              color: textPrimary,
              whiteSpace: "pre",
            }}
          >
            {exportPreview.content}
          </pre>
        </div>
      )}

      {/* Bottom Transport Bar */}
      <div
        data-testid="milling-viewport-transport"
        style={{
          position: "absolute",
          left: leftInset,
          right: rightInset,
          bottom: bottomInset,
          zIndex: 12,
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "6px 10px",
          borderRadius: 12,
          backgroundColor: panelBg,
          border: `1px solid ${panelBorder}`,
          backdropFilter: "blur(10px)",
          boxShadow: isDark ? "0 8px 24px rgba(0, 0, 0, 0.45)" : "0 6px 18px rgba(15, 23, 42, 0.1)",
        }}
      >
        <button
          type="button"
          onClick={togglePlay}
          disabled={totalSegments === 0}
          aria-label={isPlaying ? "Pause milling simulation" : "Play milling simulation"}
          style={{
            height: 28,
            padding: "0 11px",
            borderRadius: 7,
            border: "1px solid rgba(56, 189, 248, 0.55)",
            backgroundColor: isPlaying
              ? "rgba(245, 158, 11, 0.2)"
              : isDark
                ? "rgba(14, 165, 233, 0.25)"
                : "rgba(14, 165, 233, 0.14)",
            color: textPrimary,
            fontSize: 12,
            fontWeight: 700,
            cursor: totalSegments === 0 ? "not-allowed" : "pointer",
            flexShrink: 0,
          }}
        >
          {isPlaying ? "Pause" : "Play"}
        </button>

        <button
          type="button"
          onClick={() => stepBy(-1)}
          disabled={totalSegments === 0}
          title="Step backward one segment"
          style={{
            height: 28,
            padding: "0 9px",
            borderRadius: 7,
            border: `1px solid ${panelBorder}`,
            backgroundColor: isDark ? "rgba(255, 255, 255, 0.05)" : "rgba(15, 23, 42, 0.05)",
            color: textPrimary,
            fontSize: 11,
            fontWeight: 600,
            cursor: totalSegments === 0 ? "not-allowed" : "pointer",
            flexShrink: 0,
            whiteSpace: "nowrap",
          }}
        >
          « Step
        </button>

        <button
          type="button"
          onClick={() => stepBy(1)}
          disabled={totalSegments === 0}
          title="Step forward one segment"
          style={{
            height: 28,
            padding: "0 9px",
            borderRadius: 7,
            border: `1px solid ${panelBorder}`,
            backgroundColor: isDark ? "rgba(255, 255, 255, 0.05)" : "rgba(15, 23, 42, 0.05)",
            color: textPrimary,
            fontSize: 11,
            fontWeight: 600,
            cursor: totalSegments === 0 ? "not-allowed" : "pointer",
            flexShrink: 0,
            whiteSpace: "nowrap",
          }}
        >
          Step »
        </button>

        <button
          type="button"
          onClick={cycleSpeed}
          title="Cycle playback speed"
          style={{
            height: 28,
            minWidth: 44,
            padding: "0 8px",
            borderRadius: 7,
            border: `1px solid ${panelBorder}`,
            backgroundColor: isDark ? "rgba(255, 255, 255, 0.05)" : "rgba(15, 23, 42, 0.05)",
            color: textPrimary,
            fontSize: 11,
            fontWeight: 700,
            cursor: "pointer",
            flexShrink: 0,
          }}
        >
          {speed}×
        </button>

        <input
          type="range"
          min="0"
          max="1"
          step="0.001"
          value={sliderValue}
          onChange={handleScrub}
          disabled={totalSegments === 0}
          aria-label="Milling simulation timeline scrubber"
          style={{
            flex: 1,
            minWidth: 80,
            accentColor: "#38bdf8",
            cursor: totalSegments === 0 ? "not-allowed" : "pointer",
          }}
        />

        <span
          style={{
            fontFamily: "var(--fontStack-monospace, ui-monospace, monospace)",
            fontSize: 11,
            fontWeight: 600,
            color: textMuted,
            minWidth: 64,
            textAlign: "right",
            flexShrink: 0,
          }}
        >
          {totalSegments > 0 ? `${segmentIndex + 1} / ${totalSegments}` : "0 / 0"}
        </span>
      </div>
    </div>
  );
};
