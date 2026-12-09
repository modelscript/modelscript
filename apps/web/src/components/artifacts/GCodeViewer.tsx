// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseMachiningSource, type MachiningProgram, type MillingFrameState } from "@modelscript/cad";
import { AnimatedGCode, isGCodeLineObject } from "@modelscript/editor/internal/AnimatedGCode";
import Box from "@modelscript/editor/internal/Box";
import { MillingSimulator3D } from "@modelscript/editor/internal/MillingSimulator3D";
import Spinner from "@modelscript/editor/internal/Spinner";
import { PlayIcon, SquareFillIcon } from "@primer/octicons-react";
import { IconButton, Text } from "@primer/react";
import { Environment, Html, useProgress } from "@react-three/drei";
import { Canvas, useThree } from "@react-three/fiber";
import React, { Suspense, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import type { OrbitControls as OrbitControlsImpl } from "three-stdlib";
import { GCodeLoader } from "three/examples/jsm/loaders/GCodeLoader.js";
import { getErrorMessage } from "../../util/error";
import AutoThumbnailCapture from "./AutoThumbnailCapture";
import { registerArtifactRotundaGeometry } from "./RotundaGeometryBridge";
import SafeOrbitControls from "./SafeOrbitControls";
import ViewportCameraControls, { type CameraPreset } from "./ViewportCameraControls";
import { XrSceneBridge, XrViewportOverlay } from "./XrViewportOverlay";

export interface GCodeViewConfig {
  data?: string | undefined;
  code?: string | undefined;
  gcode?: string | undefined;
  url?: string | undefined;
  downloadUrl?: string | undefined;
  fileUrl?: string | undefined;
  artifactId?: string | number | undefined;
  thumbnailUrl?: string | undefined;
  thumbnail_url?: string | undefined;
  machiningProgram?: MachiningProgram | undefined;
  format?: string | undefined;
  [key: string]: unknown;
}

interface GCodeViewerProps {
  artifactId?: number | undefined;
  viewConfig: GCodeViewConfig;
  isFullScreen?: boolean | undefined;
}

const MILLING_TARGET_EXTENT = 60;
const PLAYBACK_SPEEDS = [0.5, 1, 2, 5] as const;

const DEFAULT_SEGMENT_KIND_STYLE = {
  bg: "rgba(34, 197, 94, 0.16)",
  border: "rgba(34, 197, 94, 0.4)",
  fg: "#4ade80",
} as const;

const SEGMENT_KIND_COLORS: Record<string, { bg: string; border: string; fg: string }> = {
  cut: DEFAULT_SEGMENT_KIND_STYLE,
  plunge: { bg: "rgba(56, 189, 248, 0.16)", border: "rgba(56, 189, 248, 0.4)", fg: "#38bdf8" },
  rapid: { bg: "rgba(245, 158, 11, 0.16)", border: "rgba(245, 158, 11, 0.4)", fg: "#fbbf24" },
};

function Loader() {
  const { progress } = useProgress();
  return (
    <Html center>
      <Box
        p={4}
        display="flex"
        justifyContent="center"
        alignItems="center"
        bg="var(--color-canvas-subtle)"
        borderRadius="8px"
        width="200px"
      >
        <Spinner size="medium" />
        <Text ml={3}>{progress.toFixed(0)}% loaded</Text>
      </Box>
    </Html>
  );
}

function CameraController({
  controlsRef,
  presetTrigger,
  isMillingMode,
}: {
  controlsRef: React.RefObject<OrbitControlsImpl | null>;
  presetTrigger: { preset: CameraPreset; timestamp: number } | null;
  isMillingMode: boolean;
}) {
  const { camera } = useThree();

  useEffect(() => {
    if (!isMillingMode) return;
    const dist = 92;
    const d = dist / Math.sqrt(3);
    camera.position.set(d, d, d);
    if (controlsRef.current) {
      controlsRef.current.target.set(0, 0, 0);
      camera.lookAt(controlsRef.current.target);
      controlsRef.current.update();
    } else {
      camera.lookAt(0, 0, 0);
    }
  }, [isMillingMode, camera, controlsRef]);

  useEffect(() => {
    if (!presetTrigger || !controlsRef.current) return;
    const controls = controlsRef.current;
    const target = controls.target || new THREE.Vector3(0, 0, 0);
    const dist = isMillingMode ? 92 : 100;

    switch (presetTrigger.preset) {
      case "iso": {
        const d = dist / Math.sqrt(3);
        camera.position.set(target.x + d, target.y + d, target.z + d);
        break;
      }
      case "top": {
        camera.position.set(target.x, target.y + dist, target.z + 0.001);
        break;
      }
      case "front": {
        camera.position.set(target.x, target.y, target.z + dist);
        break;
      }
      case "right": {
        camera.position.set(target.x + dist, target.y, target.z);
        break;
      }
      case "reset": {
        target.set(0, 0, 0);
        if (isMillingMode) {
          const d = dist / Math.sqrt(3);
          camera.position.set(d, d, d);
        } else {
          camera.position.set(0, 0, 100);
        }
        break;
      }
    }
    camera.lookAt(target);
    controls.update();
  }, [presetTrigger, camera, controlsRef, isMillingMode]);

  return null;
}

const GCodeViewer: React.FC<GCodeViewerProps> = ({ artifactId, viewConfig, isFullScreen }) => {
  const [machiningProgram, setMachiningProgram] = useState<MachiningProgram | null>(null);
  const [object, setObject] = useState<THREE.Group | null>(null);
  const [gcodeLines, setGcodeLines] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isPlaying, setIsPlaying] = useState(true);

  // Create a mutable ref to hold progress, avoiding React re-renders for every frame
  const progressRef = useRef(0);

  // We'll sync this state occasionally so the slider can update, but we won't do it every frame
  const [sliderValue, setSliderValue] = useState(0);
  const [presetTrigger, setPresetTrigger] = useState<{ preset: CameraPreset; timestamp: number } | null>(null);
  const [speed, setSpeed] = useState<number>(1);
  const controlsRef = useRef<OrbitControlsImpl | null>(null);

  // ClearNC-style simulator toggles & live HUD telemetry
  const [showToolpaths, setShowToolpaths] = useState(true);
  const [showRapids, setShowRapids] = useState(true);
  const [showStock, setShowStock] = useState(true);
  const [showFade, setShowFade] = useState(true);
  const [autoPauseOnOpChange, setAutoPauseOnOpChange] = useState(false);
  const [frameState, setFrameState] = useState<MillingFrameState | null>(null);
  const [autoPauseReason, setAutoPauseReason] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let readyTimer: ReturnType<typeof setTimeout> | null = null;

    async function loadGCode() {
      setLoading(true);
      setError(null);
      setAutoPauseReason(null);
      try {
        let text = "";
        const directProgram = viewConfig?.machiningProgram;
        const inlineCode = viewConfig?.data || viewConfig?.code || viewConfig?.gcode;
        const targetUrl = viewConfig?.url || viewConfig?.downloadUrl || viewConfig?.fileUrl;

        if (typeof inlineCode === "string" && inlineCode.trim().length > 0) {
          text = inlineCode;
        } else if (!directProgram && targetUrl) {
          const response = await fetch(targetUrl);
          if (!response.ok) throw new Error("Failed to fetch GCode file");
          text = await response.text();
        }

        if (!directProgram && !text) {
          if (active) {
            setMachiningProgram(null);
            setGcodeLines([]);
            setObject(null);
            setFrameState(null);
            setLoading(false);
          }
          window.__ARTIFACT_READY = true;
          return;
        }

        if (!active) return;

        const formatHint = typeof viewConfig?.format === "string" ? viewConfig.format : undefined;
        const parsedProgram = directProgram ?? parseMachiningSource(text, formatHint);

        setGcodeLines(text ? text.split(/\r?\n/) : []);
        progressRef.current = 0;
        setSliderValue(0);
        setFrameState(null);
        setIsPlaying(true);

        if (parsedProgram.segments.length > 0) {
          setMachiningProgram(parsedProgram);
          setObject(null);
          setLoading(false);
          readyTimer = setTimeout(() => {
            window.__ARTIFACT_READY = true;
          }, 1500);
          return;
        }

        // Fallback to Three.js GCodeLoader + AnimatedGCode when no milling moves are detected
        // (e.g. pure 3D printer extruder-only files or malformed G-code)
        setMachiningProgram(null);
        if (!text) {
          setObject(null);
          setLoading(false);
          window.__ARTIFACT_READY = true;
          return;
        }

        const loader = new GCodeLoader();
        const obj = loader.parse(text);

        // Robust centering using center-of-mass to ignore long outlier travel moves
        const center = new THREE.Vector3();
        let totalVertices = 0;

        obj.traverse((child: THREE.Object3D) => {
          if (isGCodeLineObject(child) && child.geometry?.attributes?.position) {
            const pos = child.geometry.attributes.position;
            for (let i = 0; i < pos.count; i++) {
              center.x += pos.getX(i);
              center.y += pos.getY(i);
              center.z += pos.getZ(i);
              totalVertices++;
            }
          }
        });

        if (totalVertices > 0) {
          center.divideScalar(totalVertices);

          obj.traverse((child: THREE.Object3D) => {
            if (isGCodeLineObject(child) && child.geometry) {
              child.geometry.translate(-center.x, -center.y, -center.z);
            }
          });

          // Robust scaling using 99th percentile radius
          const dists = new Float32Array(totalVertices);
          let idx = 0;
          obj.traverse((child: THREE.Object3D) => {
            if (isGCodeLineObject(child) && child.geometry?.attributes?.position) {
              const pos = child.geometry.attributes.position;
              for (let i = 0; i < pos.count; i++) {
                const x = pos.getX(i);
                const y = pos.getY(i);
                const z = pos.getZ(i);
                dists[idx++] = Math.sqrt(x * x + y * y + z * z);
              }
            }
          });

          dists.sort();
          const radius = dists[Math.floor(totalVertices * 0.99)] || 1;
          const maxDim = radius * 2;

          const scale = 80 / maxDim;
          obj.scale.setScalar(scale);
        }

        setObject(obj);
        setLoading(false);
        readyTimer = setTimeout(() => {
          window.__ARTIFACT_READY = true;
        }, 1500);
      } catch (err: unknown) {
        if (active) {
          setError(getErrorMessage(err, "Error parsing GCode"));
          setLoading(false);
        }
        window.__ARTIFACT_READY = true;
      }
    }

    loadGCode();

    return () => {
      active = false;
      if (readyTimer) clearTimeout(readyTimer);
    };
  }, [viewConfig]);

  useEffect(() => {
    const rawViewArtifactId = viewConfig?.artifactId;
    const bridgeKey =
      (artifactId !== undefined && artifactId !== 0 ? artifactId : undefined) ??
      (rawViewArtifactId !== undefined &&
      rawViewArtifactId !== null &&
      String(rawViewArtifactId).trim() !== "" &&
      String(rawViewArtifactId) !== "0"
        ? (rawViewArtifactId as string | number)
        : undefined) ??
      (typeof viewConfig?.url === "string" && viewConfig.url.trim().length > 0 ? viewConfig.url.trim() : undefined);

    if (bridgeKey === undefined) return;

    const MAX_POINTS_PER_BUCKET = 24000;

    if (machiningProgram && machiningProgram.segments.length > 0) {
      const min = machiningProgram.stock.min;
      const max = machiningProgram.stock.max;
      const sizeX = Math.max(1e-3, max[0] - min[0]);
      const sizeY = Math.max(1e-3, max[1] - min[1]);
      const sizeZ = Math.max(1e-3, max[2] - min[2]);
      const maxDim = Math.max(sizeX, sizeY, sizeZ, 1e-3);
      const worldScale = MILLING_TARGET_EXTENT / maxDim;
      const midX = (min[0] + max[0]) * 0.5;
      const midY = (min[1] + max[1]) * 0.5;
      const midZ = (min[2] + max[2]) * 0.5;

      const toThreeCoords = (pt: readonly [number, number, number]): [number, number, number] => [
        (pt[0] - midX) * worldScale,
        (pt[2] - midZ) * worldScale,
        -(pt[1] - midY) * worldScale,
      ];

      const cutSegments: [number, number, number][] = [];
      const rapidSegments: [number, number, number][] = [];

      for (const seg of machiningProgram.segments) {
        const target = seg.kind === "rapid" ? rapidSegments : cutSegments;
        if (MAX_POINTS_PER_BUCKET - target.length < 2) continue;
        target.push(toThreeCoords(seg.start), toThreeCoords(seg.end));
      }

      if (cutSegments.length === 0 && rapidSegments.length === 0) return;

      registerArtifactRotundaGeometry(bridgeKey, {
        kind: "gcode-path",
        cutSegments,
        rapidSegments,
      });
      return;
    }

    if (!object) return;

    object.updateMatrixWorld(true);
    const cutSegments: [number, number, number][] = [];
    const rapidSegments: [number, number, number][] = [];
    const tmpVec = new THREE.Vector3();

    object.traverse((child: THREE.Object3D) => {
      const lineObj = child as THREE.LineSegments;
      if (!(lineObj.isLine || lineObj.isLineSegments) || !lineObj.geometry?.attributes?.position) return;
      const pos = lineObj.geometry.attributes.position;
      const mat = Array.isArray(lineObj.material) ? lineObj.material[0] : lineObj.material;
      const matName = (mat?.name || "").toLowerCase();
      const target = matName === "extruded" ? cutSegments : rapidSegments;
      const remaining = MAX_POINTS_PER_BUCKET - target.length;
      if (remaining < 2) return;

      const usableCount = Math.min(pos.count - (pos.count % 2), remaining - (remaining % 2));
      for (let i = 0; i < usableCount; i++) {
        tmpVec.fromBufferAttribute(pos, i).applyMatrix4(lineObj.matrixWorld);
        target.push([tmpVec.x, tmpVec.y, tmpVec.z]);
      }
    });

    // Pure CNC G-code without extrusion (E) places linear moves in the path bucket; promote to cutSegments
    const resolvedCut = cutSegments.length > 0 ? cutSegments : rapidSegments;
    const resolvedRapid = cutSegments.length > 0 ? rapidSegments : [];

    if (resolvedCut.length === 0 && resolvedRapid.length === 0) return;

    // Retain snapshot across unmount (LRU-capped in registry) so switching to VR Rotunda renders live G-code toolpaths
    registerArtifactRotundaGeometry(bridgeKey, {
      kind: "gcode-path",
      cutSegments: resolvedCut,
      rapidSegments: resolvedRapid,
    });
  }, [artifactId, viewConfig?.artifactId, viewConfig?.url, machiningProgram, object]);

  useEffect(() => {
    return () => {
      if (!object) return;
      object.traverse((child: THREE.Object3D) => {
        const disposable = child as THREE.Object3D & {
          geometry?: THREE.BufferGeometry;
          material?: THREE.Material | THREE.Material[];
        };
        if (disposable.geometry && typeof disposable.geometry.dispose === "function") {
          disposable.geometry.dispose();
        }
        if (disposable.material) {
          if (Array.isArray(disposable.material)) {
            disposable.material.forEach((m) => m?.dispose?.());
          } else if (typeof disposable.material.dispose === "function") {
            disposable.material.dispose();
          }
        }
      });
    };
  }, [object]);

  const isMillingMode = Boolean(machiningProgram && machiningProgram.segments.length > 0);

  const hudInfo = useMemo(() => {
    if (!machiningProgram || machiningProgram.segments.length === 0) return null;
    const totalSegments = frameState?.totalSegments ?? machiningProgram.segments.length;
    const segmentIndex =
      frameState?.segmentIndex ?? Math.min(totalSegments - 1, Math.floor(sliderValue * totalSegments));
    const currentSeg = machiningProgram.segments[segmentIndex] ?? machiningProgram.segments[0]!;
    const fallbackTool = machiningProgram.tools[currentSeg.toolId] ??
      Object.values(machiningProgram.tools)[0] ?? {
        id: currentSeg.toolId || 1,
        diameter: 6,
      };
    const tool = frameState?.tool ?? fallbackTool;
    const position = frameState?.toolPosition ?? currentSeg.start;
    const segmentKind = frameState?.segmentKind ?? currentSeg.kind;
    const opLabel = frameState?.opLabel ?? currentSeg.opLabel ?? "Machining";

    return {
      totalSegments,
      segmentIndex,
      tool,
      position,
      segmentKind,
      opLabel,
    };
  }, [machiningProgram, frameState, sliderValue]);

  const handleStep = (direction: -1 | 1) => {
    if (!machiningProgram) return;
    const total = Math.max(1, frameState?.totalSegments ?? machiningProgram.segments.length);
    const stepDelta = 1 / total;
    const next = Math.max(0, Math.min(1, progressRef.current + direction * stepDelta));
    progressRef.current = next;
    setSliderValue(next);
    setAutoPauseReason(null);
    setIsPlaying(false);
  };

  const handleCycleSpeed = () => {
    const nextIdx = (PLAYBACK_SPEEDS.indexOf(speed as (typeof PLAYBACK_SPEEDS)[number]) + 1) % PLAYBACK_SPEEDS.length;
    setSpeed(PLAYBACK_SPEEDS[nextIdx]!);
  };

  if (error) {
    return (
      <Box p={3} backgroundColor="var(--color-danger-subtle)" borderRadius="6px">
        <Text color="var(--color-danger-fg)">{error}</Text>
      </Box>
    );
  }

  if (loading) {
    return (
      <Box
        p={4}
        display="flex"
        justifyContent="center"
        alignItems="center"
        height={isFullScreen ? "100%" : "450px"}
        bg="var(--color-canvas-subtle)"
        borderRadius="0"
      >
        <Spinner size="medium" />
        <Text ml={3}>Parsing GCode...</Text>
      </Box>
    );
  }

  if (!isMillingMode && (!object || gcodeLines.length === 0)) {
    return (
      <Box
        p={4}
        display="flex"
        justifyContent="center"
        alignItems="center"
        height={isFullScreen ? "100%" : "450px"}
        bg="var(--color-canvas-subtle)"
        borderRadius="0"
      >
        <Text color="var(--color-fg-muted)">No G-Code toolpath provided</Text>
      </Box>
    );
  }

  const topToggles: ReadonlyArray<{
    label: string;
    active: boolean;
    onToggle: () => void;
    title: string;
  }> = [
    {
      label: "Toolpaths",
      active: showToolpaths,
      onToggle: () => setShowToolpaths((prev) => !prev),
      title: "Toggle CNC toolpath lines",
    },
    {
      label: "Rapids",
      active: showRapids,
      onToggle: () => setShowRapids((prev) => !prev),
      title: "Toggle rapid traverse moves",
    },
    {
      label: "Stock",
      active: showStock,
      onToggle: () => setShowStock((prev) => !prev),
      title: "Toggle milled stock block",
    },
    {
      label: "Fade Cut",
      active: showFade,
      onToggle: () => setShowFade((prev) => !prev),
      title: "Toggle gradually fading milled material overlay",
    },
    {
      label: "Auto-Pause",
      active: autoPauseOnOpChange,
      onToggle: () => setAutoPauseOnOpChange((prev) => !prev),
      title: "Auto-pause playback on tool or operation changes",
    },
  ];

  const kindBadgeStyle = SEGMENT_KIND_COLORS[hudInfo?.segmentKind ?? "cut"] ?? DEFAULT_SEGMENT_KIND_STYLE;

  return (
    <Box
      width="100%"
      height={isFullScreen ? "100%" : "450px"}
      borderRadius="0"
      overflow="hidden"
      position="relative"
      style={{ background: "transparent" }}
    >
      <ViewportCameraControls onPresetSelect={(preset) => setPresetTrigger({ preset, timestamp: Date.now() })} />

      {isMillingMode && (
        <div
          style={{
            position: "absolute",
            top: "48px",
            left: "12px",
            zIndex: 10,
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "4px",
            padding: "4px 6px",
            borderRadius: "16px",
            background: "rgba(15, 23, 42, 0.78)",
            backdropFilter: "blur(10px)",
            WebkitBackdropFilter: "blur(10px)",
            border: "1px solid rgba(255, 255, 255, 0.12)",
            boxShadow: "0 4px 16px rgba(0, 0, 0, 0.35)",
            userSelect: "none",
          }}
        >
          {topToggles.map((toggle) => (
            <button
              key={toggle.label}
              type="button"
              aria-pressed={toggle.active}
              title={toggle.title}
              onClick={toggle.onToggle}
              style={{
                background: toggle.active ? "rgba(6, 182, 212, 0.22)" : "transparent",
                color: toggle.active ? "#38bdf8" : "#94a3b8",
                border: toggle.active ? "1px solid rgba(6, 182, 212, 0.45)" : "1px solid transparent",
                borderRadius: "12px",
                padding: "2px 8px",
                fontSize: "10.5px",
                fontWeight: 600,
                fontFamily: "var(--font-mono, monospace)",
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              {toggle.label}
            </button>
          ))}
        </div>
      )}

      {isMillingMode && machiningProgram && hudInfo && (
        <div
          style={{
            position: "absolute",
            bottom: "72px",
            left: "12px",
            zIndex: 10,
            display: "flex",
            flexDirection: "column",
            gap: "4px",
            padding: "8px 10px",
            borderRadius: "10px",
            background: "rgba(15, 23, 42, 0.82)",
            backdropFilter: "blur(10px)",
            WebkitBackdropFilter: "blur(10px)",
            border: "1px solid rgba(255, 255, 255, 0.12)",
            boxShadow: "0 6px 20px rgba(0, 0, 0, 0.38)",
            color: "#e2e8f0",
            fontFamily: "var(--font-mono, monospace)",
            fontSize: "10.5px",
            pointerEvents: "none",
            userSelect: "none",
            maxWidth: "290px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <span
              style={{
                fontWeight: 700,
                color: "#f8fafc",
                fontSize: "11px",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
                maxWidth: "170px",
              }}
            >
              {hudInfo.opLabel}
            </span>
            <span
              style={{
                padding: "1px 5px",
                borderRadius: "4px",
                background: "rgba(56, 189, 248, 0.16)",
                border: "1px solid rgba(56, 189, 248, 0.35)",
                color: "#38bdf8",
                fontSize: "9.5px",
                fontWeight: 700,
              }}
            >
              {machiningProgram.format.toUpperCase()}
            </span>
            <span
              style={{
                padding: "1px 5px",
                borderRadius: "4px",
                background: kindBadgeStyle.bg,
                border: `1px solid ${kindBadgeStyle.border}`,
                color: kindBadgeStyle.fg,
                fontSize: "9.5px",
                fontWeight: 700,
              }}
            >
              {hudInfo.segmentKind.toUpperCase()}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", color: "#cbd5e1" }}>
            <span style={{ color: "#fbbf24", fontWeight: 600 }}>
              T{hudInfo.tool.id} • Ø{hudInfo.tool.diameter.toFixed(1)}mm
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", color: "#94a3b8" }}>
            <span>
              X <strong style={{ color: "#f1f5f9" }}>{hudInfo.position[0].toFixed(2)}</strong>
            </span>
            <span>
              Y <strong style={{ color: "#f1f5f9" }}>{hudInfo.position[1].toFixed(2)}</strong>
            </span>
            <span>
              Z <strong style={{ color: "#f1f5f9" }}>{hudInfo.position[2].toFixed(2)}</strong>
            </span>
          </div>
          {autoPauseReason && (
            <div style={{ color: "#fbbf24", fontSize: "9.5px", marginTop: "2px" }}>Paused: {autoPauseReason}</div>
          )}
        </div>
      )}

      <Canvas gl={{ preserveDrawingBuffer: true }} camera={{ position: [0, 0, 100], fov: 50 }}>
        <AutoThumbnailCapture
          artifactId={artifactId}
          hasThumbnail={Boolean(viewConfig.thumbnailUrl || viewConfig.thumbnail_url)}
        />
        <XrSceneBridge>
          <ambientLight intensity={0.5} />
          <directionalLight position={[45, 80, 45]} intensity={0.75} />
          <spotLight position={[10, 10, 10]} angle={0.15} penumbra={1} intensity={0.5} />

          <Suspense fallback={null}>
            <Environment files="/hdri/studio.hdr" />
          </Suspense>
          <Suspense fallback={<Loader />}>
            {isMillingMode && machiningProgram ? (
              <MillingSimulator3D
                program={machiningProgram}
                isPlaying={isPlaying}
                speed={speed}
                progressRef={progressRef}
                onProgressUpdate={setSliderValue}
                onFrameStateUpdate={setFrameState}
                onCompleted={() => setIsPlaying(false)}
                onAutoPaused={(reason) => {
                  setIsPlaying(false);
                  setAutoPauseReason(reason);
                }}
                showStock={showStock}
                showFade={showFade}
                showToolpaths={showToolpaths}
                showRapids={showRapids}
                autoPauseOnOpChange={autoPauseOnOpChange}
                targetExtent={MILLING_TARGET_EXTENT}
              />
            ) : (
              object && (
                <AnimatedGCode
                  object={object}
                  isPlaying={isPlaying}
                  speed={speed}
                  progressRef={progressRef}
                  onProgressUpdate={setSliderValue}
                  onCompleted={() => setIsPlaying(false)}
                  showSpindle
                />
              )
            )}
            <CameraController controlsRef={controlsRef} presetTrigger={presetTrigger} isMillingMode={isMillingMode} />
          </Suspense>
          <SafeOrbitControls controlsRef={controlsRef} isFullScreen={isFullScreen} />
        </XrSceneBridge>
      </Canvas>
      <XrViewportOverlay position="top-right" />

      {/* Animation / Milling Transport Controls Overlay */}
      {isMillingMode && hudInfo ? (
        <Box
          position="absolute"
          bottom="16px"
          left="50%"
          style={{
            transform: "translateX(-50%)",
            background: "rgba(15, 23, 42, 0.84)",
            backdropFilter: "blur(10px)",
            WebkitBackdropFilter: "blur(10px)",
            border: "1px solid rgba(255, 255, 255, 0.12)",
          }}
          display="flex"
          alignItems="center"
          boxShadow="var(--color-shadow-medium)"
          borderRadius="20px"
          px={3}
          py={1}
          gap={2}
          width="90%"
          maxWidth="620px"
        >
          <IconButton
            icon={isPlaying ? SquareFillIcon : PlayIcon}
            aria-label={isPlaying ? "Pause" : "Play"}
            variant="invisible"
            size="small"
            onClick={() => {
              if (!isPlaying && progressRef.current >= 1) {
                progressRef.current = 0;
                setSliderValue(0);
              }
              setAutoPauseReason(null);
              setIsPlaying(!isPlaying);
            }}
          />
          <button
            type="button"
            onClick={() => handleStep(-1)}
            title="Step backward one segment"
            aria-label="Step backward"
            style={{
              background: "rgba(255, 255, 255, 0.08)",
              border: "1px solid rgba(255, 255, 255, 0.14)",
              borderRadius: "6px",
              color: "#e2e8f0",
              fontSize: "10.5px",
              fontWeight: 600,
              fontFamily: "var(--font-mono, monospace)",
              padding: "2px 7px",
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            « Step
          </button>
          <button
            type="button"
            onClick={() => handleStep(1)}
            title="Step forward one segment"
            aria-label="Step forward"
            style={{
              background: "rgba(255, 255, 255, 0.08)",
              border: "1px solid rgba(255, 255, 255, 0.14)",
              borderRadius: "6px",
              color: "#e2e8f0",
              fontSize: "10.5px",
              fontWeight: 600,
              fontFamily: "var(--font-mono, monospace)",
              padding: "2px 7px",
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            Step »
          </button>
          <input
            type="range"
            min="0"
            max="1"
            step="0.001"
            value={sliderValue}
            onChange={(e) => {
              const val = parseFloat(e.target.value);
              progressRef.current = val;
              setSliderValue(val);
              setAutoPauseReason(null);
            }}
            style={{ flexGrow: 1, minWidth: "80px", cursor: "pointer" }}
          />
          <button
            type="button"
            onClick={handleCycleSpeed}
            style={{
              background: "rgba(6, 182, 212, 0.15)",
              border: "1px solid rgba(6, 182, 212, 0.35)",
              borderRadius: "4px",
              color: "var(--color-accent-cyan, #06b6d4)",
              fontSize: "10.5px",
              fontWeight: 700,
              fontFamily: "var(--font-mono, monospace)",
              padding: "2px 6px",
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
            title="Cycle playback speed"
            aria-label={`Playback speed: ${speed}x`}
          >
            {speed}×
          </button>
          <span
            style={{
              fontSize: "10.5px",
              fontWeight: 700,
              fontFamily: "var(--font-mono, monospace)",
              color: "var(--color-accent-cyan, #06b6d4)",
              minWidth: "64px",
              textAlign: "right",
              whiteSpace: "nowrap",
            }}
          >
            {hudInfo.segmentIndex + 1} / {hudInfo.totalSegments}
          </span>
        </Box>
      ) : (
        <Box
          position="absolute"
          bottom="16px"
          left="50%"
          style={{ transform: "translateX(-50%)" }}
          display="flex"
          alignItems="center"
          bg="var(--color-canvas-overlay)"
          boxShadow="var(--color-shadow-medium)"
          borderRadius="20px"
          px={3}
          py={2}
          gap={3}
          width="80%"
          maxWidth="440px"
        >
          <IconButton
            icon={isPlaying ? SquareFillIcon : PlayIcon}
            aria-label={isPlaying ? "Pause" : "Play"}
            variant="invisible"
            size="small"
            onClick={() => {
              if (!isPlaying && progressRef.current >= 1) {
                progressRef.current = 0;
                setSliderValue(0);
              }
              setIsPlaying(!isPlaying);
            }}
          />
          <input
            type="range"
            min="0"
            max="1"
            step="0.001"
            value={sliderValue}
            onChange={(e) => {
              const val = parseFloat(e.target.value);
              progressRef.current = val;
              setSliderValue(val);
            }}
            style={{ flexGrow: 1, cursor: "pointer" }}
          />
          <button
            type="button"
            onClick={handleCycleSpeed}
            style={{
              background: "rgba(6, 182, 212, 0.15)",
              border: "1px solid rgba(6, 182, 212, 0.35)",
              borderRadius: "4px",
              color: "var(--color-accent-cyan, #06b6d4)",
              fontSize: "10.5px",
              fontWeight: 700,
              fontFamily: "var(--font-mono, monospace)",
              padding: "2px 6px",
              cursor: "pointer",
            }}
            title="Cycle playback speed"
            aria-label={`Playback speed: ${speed}x`}
          >
            {speed}×
          </button>
          <span
            style={{
              fontSize: "11px",
              fontWeight: 700,
              fontFamily: "var(--font-mono, monospace)",
              color: "var(--color-accent-cyan, #06b6d4)",
              minWidth: "36px",
              textAlign: "right",
            }}
          >
            {(sliderValue * 100).toFixed(0)}%
          </span>
        </Box>
      )}
    </Box>
  );
};

export default GCodeViewer;
