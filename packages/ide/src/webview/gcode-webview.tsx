// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseMachiningSource, type MachiningProgram, type MillingFrameState } from "@modelscript/cad";
import { AnimatedGCode } from "@modelscript/editor/internal/AnimatedGCode.js";
import { MillingSimulator3D } from "@modelscript/editor/internal/MillingSimulator3D.js";
import { Html, OrbitControls, useProgress } from "@react-three/drei";
import { Canvas } from "@react-three/fiber";
import React, { Suspense, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import * as THREE from "three";
import { GCodeLoader } from "three/examples/jsm/loaders/GCodeLoader.js";
import { VrButton, registerSharedVsCodeApi } from "./cad-viewer/vr-mode";

const vscode = (
  window as unknown as { acquireVsCodeApi?: () => { postMessage(msg: unknown): void } }
).acquireVsCodeApi?.();

registerSharedVsCodeApi(vscode);

const SPEED_OPTIONS = [0.5, 1, 2, 5] as const;

interface ToggleItem {
  key: string;
  label: string;
  active: boolean;
  onToggle: () => void;
  accent?: string;
}

const panelGlassStyle: React.CSSProperties = {
  backgroundColor: "rgba(15, 23, 42, 0.84)",
  backdropFilter: "blur(10px)",
  border: "1px solid rgba(148, 163, 184, 0.24)",
  boxShadow: "0 8px 24px rgba(0, 0, 0, 0.36)",
  borderRadius: "8px",
  color: "#e2e8f0",
  fontFamily: "var(--vscode-font-family, system-ui, -apple-system, sans-serif)",
};

const transportBtnStyle: React.CSSProperties = {
  border: "1px solid rgba(148, 163, 184, 0.28)",
  backgroundColor: "rgba(30, 41, 59, 0.9)",
  color: "#f1f5f9",
  cursor: "pointer",
  fontSize: "12px",
  fontWeight: 600,
  height: "30px",
  padding: "0 10px",
  borderRadius: "6px",
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  whiteSpace: "nowrap",
};

function Loader() {
  const { progress } = useProgress();
  return (
    <Html center>
      <div
        style={{ display: "flex", flexDirection: "column", alignItems: "center", color: "var(--vscode-foreground)" }}
      >
        <div style={{ marginTop: "8px" }}>{progress.toFixed(0)}% loaded</div>
      </div>
    </Html>
  );
}

function getSegmentKindStyle(kind: string): { bg: string; border: string; text: string } {
  if (kind === "rapid") {
    return {
      bg: "rgba(245, 158, 11, 0.18)",
      border: "rgba(245, 158, 11, 0.45)",
      text: "#fbbf24",
    };
  }
  if (kind === "plunge") {
    return {
      bg: "rgba(56, 189, 248, 0.18)",
      border: "rgba(56, 189, 248, 0.45)",
      text: "#38bdf8",
    };
  }
  return {
    bg: "rgba(34, 197, 94, 0.18)",
    border: "rgba(34, 197, 94, 0.45)",
    text: "#4ade80",
  };
}

function parseFallbackGCodeObject(source: string): THREE.Group {
  const loader = new GCodeLoader();
  const obj = loader.parse(source);

  const box = new THREE.Box3().setFromObject(obj);
  const center = new THREE.Vector3();
  box.getCenter(center);
  obj.position.sub(center);

  const size = new THREE.Vector3();
  box.getSize(size);
  const maxDim = Math.max(size.x, size.y, size.z);
  if (maxDim > 0) {
    obj.scale.setScalar(50 / maxDim);
  }
  return obj;
}

function inferMachiningFormatHint(fileName?: string, languageId?: string): string | undefined {
  const lowerName = (fileName ?? "").toLowerCase();
  if (lowerName.endsWith(".step") || lowerName.endsWith(".stp")) return "step-nc";
  if (lowerName.endsWith(".apt")) return "apt";
  if (lowerName.endsWith(".drl") || lowerName.endsWith(".xln")) return "excellon";
  if (lowerName.endsWith(".hpgl") || lowerName.endsWith(".plt")) return "hpgl";
  if (
    lowerName.endsWith(".gcode") ||
    lowerName.endsWith(".nc") ||
    lowerName.endsWith(".cnc") ||
    lowerName.endsWith(".tap") ||
    lowerName.endsWith(".g")
  ) {
    return "gcode";
  }
  const lang = (languageId ?? "").toLowerCase();
  if (lang && lang !== "plaintext" && lang !== "text") return lang;
  return fileName;
}

function GCodeApp() {
  const [program, setProgram] = useState<MachiningProgram | null>(null);
  const [fallbackObject, setFallbackObject] = useState<THREE.Group | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [isPlaying, setIsPlaying] = useState(true);
  const [speedIndex, setSpeedIndex] = useState(1); // 1x default
  const [sliderValue, setSliderValue] = useState(0);
  const [frameState, setFrameState] = useState<MillingFrameState | null>(null);
  const [autoPauseNotice, setAutoPauseNotice] = useState<string | null>(null);

  // ClearNC-style display toggles
  const [showToolpaths, setShowToolpaths] = useState(true);
  const [showRapids, setShowRapids] = useState(true);
  const [showStock, setShowStock] = useState(true);
  const [showFade, setShowFade] = useState(true);
  const [autoPauseOnOpChange, setAutoPauseOnOpChange] = useState(false);

  const progressRef = useRef(0);
  const speed = SPEED_OPTIONS[speedIndex] ?? 1;

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      const message = event.data as
        | {
            type?: string;
            data?: string;
            languageId?: string;
            fileName?: string;
            machiningProgram?: MachiningProgram;
          }
        | undefined;
      if (!message || message.type !== "gcodeData") return;

      try {
        const sourceText = typeof message.data === "string" ? message.data : "";
        const hint = inferMachiningFormatHint(message.fileName, message.languageId);
        const parsedProgram = message.machiningProgram ?? parseMachiningSource(sourceText, hint);

        progressRef.current = 0;
        setSliderValue(0);
        setFrameState(null);
        setAutoPauseNotice(null);
        setError(null);

        if (parsedProgram.segments.length > 0) {
          setProgram(parsedProgram);
          setFallbackObject(null);
        } else {
          setProgram(null);
          setFallbackObject(parseFallbackGCodeObject(sourceText));
        }
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : "Failed to parse GCode";
        setError(errMsg);
        vscode?.postMessage({
          type: "error",
          message: errMsg,
        });
      }
    };

    window.addEventListener("message", handleMessage);
    vscode?.postMessage({ type: "ready" });

    return () => {
      window.removeEventListener("message", handleMessage);
    };
  }, []);

  const handleTogglePlay = useCallback(() => {
    setAutoPauseNotice(null);
    setIsPlaying((prev) => {
      if (!prev && progressRef.current >= 1 - 1e-6) {
        progressRef.current = 0;
        setSliderValue(0);
      }
      return !prev;
    });
  }, []);

  const handleCycleSpeed = useCallback(() => {
    setSpeedIndex((prev) => (prev + 1) % SPEED_OPTIONS.length);
  }, []);

  const handleStepBackward = useCallback(() => {
    if (!program || program.segments.length === 0) return;
    setIsPlaying(false);
    setAutoPauseNotice(null);
    const total = program.segments.length;
    const pos = progressRef.current * total;
    const nearest = Math.round(pos);
    const targetStep = Math.abs(pos - nearest) < 1e-3 ? Math.max(0, nearest - 1) : Math.floor(pos);
    const nextProgress = targetStep / total;
    progressRef.current = nextProgress;
    setSliderValue(nextProgress);
  }, [program]);

  const handleStepForward = useCallback(() => {
    if (!program || program.segments.length === 0) return;
    setIsPlaying(false);
    setAutoPauseNotice(null);
    const total = program.segments.length;
    const currentStep = Math.floor(progressRef.current * total + 1e-6);
    const nextProgress = Math.min(1, (currentStep + 1) / total);
    progressRef.current = nextProgress;
    setSliderValue(nextProgress);
  }, [program]);

  const handleAutoPaused = useCallback((reason: string) => {
    setIsPlaying(false);
    setAutoPauseNotice(reason);
  }, []);

  const handleCompleted = useCallback(() => {
    setIsPlaying(false);
  }, []);

  if (error) {
    return <div style={{ padding: "20px", color: "var(--vscode-errorForeground)" }}>Error: {error}</div>;
  }

  if (!program && !fallbackObject) {
    return (
      <div
        style={{
          display: "flex",
          height: "100vh",
          justifyContent: "center",
          alignItems: "center",
          color: "var(--vscode-foreground)",
        }}
      >
        <span style={{ marginLeft: "10px" }}>Parsing toolpath...</span>
      </div>
    );
  }

  const totalSteps = program?.segments.length ?? 0;
  const currentStep =
    totalSteps === 0
      ? 0
      : sliderValue >= 1 - 1e-6
        ? totalSteps
        : Math.min(totalSteps, Math.round(sliderValue * totalSteps));

  const activeTool = frameState?.tool ?? program?.tools[1] ?? { id: 1, diameter: 6 };
  const activeKind = frameState?.segmentKind ?? program?.segments[0]?.kind ?? "cut";
  const kindStyle = getSegmentKindStyle(activeKind);
  const opLabel = frameState?.opLabel || program?.segments[0]?.opLabel || program?.name || "Machining";
  const [toolX, toolY, toolZ] = frameState?.toolPosition ?? [0, 0, 0];

  const toggles: ToggleItem[] = [
    { key: "toolpaths", label: "Toolpaths", active: showToolpaths, onToggle: () => setShowToolpaths((v) => !v) },
    { key: "rapids", label: "Rapids", active: showRapids, onToggle: () => setShowRapids((v) => !v), accent: "#f59e0b" },
    { key: "stock", label: "Stock", active: showStock, onToggle: () => setShowStock((v) => !v) },
    { key: "fade", label: "Fade Cut", active: showFade, onToggle: () => setShowFade((v) => !v), accent: "#38bdf8" },
    {
      key: "autopause",
      label: "Auto-Pause",
      active: autoPauseOnOpChange,
      onToggle: () => setAutoPauseOnOpChange((v) => !v),
      accent: "#a78bfa",
    },
  ];

  return (
    <div style={{ width: "100vw", height: "100vh", overflow: "hidden", position: "relative" }}>
      <Canvas
        key={program ? "milling" : "fallback"}
        gl={{ preserveDrawingBuffer: true }}
        camera={{ position: program ? [55, 48, 55] : [0, 0, 100], fov: program ? 45 : 50 }}
      >
        <ambientLight intensity={0.65} />
        <directionalLight position={[60, 90, 50]} intensity={1.1} />
        <directionalLight position={[-40, 50, -50]} intensity={0.45} />
        <spotLight position={[10, 80, 10]} angle={0.35} penumbra={1} intensity={0.4} />
        <Suspense fallback={<Loader />}>
          {program ? (
            <MillingSimulator3D
              program={program}
              isPlaying={isPlaying}
              speed={speed}
              progressRef={progressRef}
              onProgressUpdate={setSliderValue}
              onFrameStateUpdate={setFrameState}
              onCompleted={handleCompleted}
              onAutoPaused={handleAutoPaused}
              showStock={showStock}
              showFade={showFade}
              showToolpaths={showToolpaths}
              showRapids={showRapids}
              autoPauseOnOpChange={autoPauseOnOpChange}
            />
          ) : (
            fallbackObject && (
              <AnimatedGCode
                object={fallbackObject}
                isPlaying={isPlaying}
                speed={speed}
                progressRef={progressRef}
                onProgressUpdate={setSliderValue}
                onCompleted={handleCompleted}
              />
            )
          )}
        </Suspense>
        <OrbitControls makeDefault />
      </Canvas>

      {/* ClearNC-style Top Bar Toggles & Compact HUD Readout */}
      {program && (
        <div
          style={{
            position: "absolute",
            top: "12px",
            left: "12px",
            right: "12px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            flexWrap: "wrap",
            gap: "10px",
            pointerEvents: "none",
          }}
        >
          {/* Top Bar Toggles */}
          <div
            style={{
              ...panelGlassStyle,
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "6px",
              padding: "6px 8px",
              pointerEvents: "auto",
            }}
          >
            {toggles.map((item) => {
              const accent = item.accent ?? "#22c55e";
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={item.onToggle}
                  aria-pressed={item.active}
                  style={{
                    border: `1px solid ${item.active ? accent : "rgba(148, 163, 184, 0.22)"}`,
                    backgroundColor: item.active ? "rgba(30, 41, 59, 0.95)" : "rgba(15, 23, 42, 0.55)",
                    color: item.active ? "#f8fafc" : "#94a3b8",
                    borderRadius: "6px",
                    padding: "4px 9px",
                    fontSize: "11px",
                    fontWeight: 600,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                  }}
                >
                  <span
                    style={{
                      width: "7px",
                      height: "7px",
                      borderRadius: "999px",
                      backgroundColor: item.active ? accent : "rgba(148, 163, 184, 0.35)",
                    }}
                  />
                  {item.label}
                </button>
              );
            })}
          </div>

          {/* Compact HUD Readout */}
          <div
            style={{
              ...panelGlassStyle,
              display: "flex",
              flexDirection: "column",
              gap: "5px",
              padding: "8px 12px",
              minWidth: "240px",
              pointerEvents: "auto",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
              <span
                style={{
                  fontSize: "12px",
                  fontWeight: 600,
                  color: "#f8fafc",
                  maxWidth: "200px",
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
                  fontSize: "10px",
                  fontWeight: 700,
                  letterSpacing: "0.04em",
                  padding: "2px 6px",
                  borderRadius: "4px",
                  backgroundColor: kindStyle.bg,
                  border: `1px solid ${kindStyle.border}`,
                  color: kindStyle.text,
                }}
              >
                {activeKind.toUpperCase()}
              </span>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "12px",
                fontSize: "11px",
                color: "#cbd5e1",
              }}
            >
              <span>
                T{activeTool.id} • Ø{Number(activeTool.diameter.toFixed(2))}mm
              </span>
              <span
                style={{
                  fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                X {toolX.toFixed(2)} Y {toolY.toFixed(2)} Z {toolZ.toFixed(2)}
              </span>
            </div>

            {autoPauseNotice && (
              <div
                style={{
                  fontSize: "11px",
                  color: "#fde68a",
                  backgroundColor: "rgba(245, 158, 11, 0.14)",
                  border: "1px solid rgba(245, 158, 11, 0.35)",
                  borderRadius: "4px",
                  padding: "3px 6px",
                }}
              >
                Auto-paused: {autoPauseNotice}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Bottom Transport Bar */}
      <div
        style={{
          ...panelGlassStyle,
          position: "absolute",
          bottom: "16px",
          left: "50%",
          transform: "translateX(-50%)",
          display: "flex",
          alignItems: "center",
          padding: "8px 14px",
          gap: "8px",
          width: "calc(100% - 32px)",
          maxWidth: program ? "680px" : "420px",
        }}
      >
        <button
          type="button"
          onClick={handleTogglePlay}
          style={{
            ...transportBtnStyle,
            width: "34px",
            padding: 0,
            backgroundColor: "var(--vscode-button-background, #0e639c)",
            borderColor: "rgba(56, 189, 248, 0.4)",
            color: "var(--vscode-button-foreground, #ffffff)",
            fontSize: "14px",
          }}
          aria-label={isPlaying ? "Pause" : "Play"}
          title={isPlaying ? "Pause" : "Play"}
        >
          {isPlaying ? "⏸" : "▶"}
        </button>

        {program && (
          <>
            <button
              type="button"
              onClick={handleStepBackward}
              disabled={currentStep <= 0}
              style={{
                ...transportBtnStyle,
                opacity: currentStep <= 0 ? 0.45 : 1,
                cursor: currentStep <= 0 ? "default" : "pointer",
              }}
              title="Step Backward"
            >
              « Step
            </button>
            <button
              type="button"
              onClick={handleStepForward}
              disabled={currentStep >= totalSteps}
              style={{
                ...transportBtnStyle,
                opacity: currentStep >= totalSteps ? 0.45 : 1,
                cursor: currentStep >= totalSteps ? "default" : "pointer",
              }}
              title="Step Forward"
            >
              Step »
            </button>
          </>
        )}

        <button
          type="button"
          onClick={handleCycleSpeed}
          style={{
            ...transportBtnStyle,
            minWidth: "46px",
            fontVariantNumeric: "tabular-nums",
          }}
          title="Cycle Playback Speed"
        >
          {speed}×
        </button>

        <input
          type="range"
          min="0"
          max="1"
          step={program ? "0.0005" : "0.001"}
          value={sliderValue}
          onChange={(e) => {
            const val = parseFloat(e.target.value);
            setAutoPauseNotice(null);
            progressRef.current = val;
            setSliderValue(val);
          }}
          style={{ flexGrow: 1, cursor: "pointer", minWidth: "80px" }}
          aria-label="Simulation Progress"
        />

        {program && (
          <span
            style={{
              fontSize: "11px",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              fontVariantNumeric: "tabular-nums",
              color: "#cbd5e1",
              whiteSpace: "nowrap",
              minWidth: "66px",
              textAlign: "right",
            }}
          >
            {currentStep} / {totalSteps}
          </span>
        )}
      </div>

      <VrButton
        style={{ bottom: 84 }}
        onOpenExternalVr={() => {
          vscode?.postMessage({
            type: "openInVr",
            environment: "warehouse",
            kind: "gcode",
            title: "GCode Toolpath",
          });
        }}
      />
    </div>
  );
}

const rootElement = document.getElementById("root");
if (rootElement) {
  const root = createRoot(rootElement);
  root.render(<GCodeApp />);
}
