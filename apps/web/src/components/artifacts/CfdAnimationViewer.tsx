// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CfdAnimationViewer
 *
 * Interactive 3D viewer for CFD melt-front animations.
 * Plays back time-stepped mesh frames with per-vertex scalar coloring,
 * a timeline scrubber, playback controls, and a color legend.
 */

import Box from "@modelscript/editor/internal/Box";
import Spinner from "@modelscript/editor/internal/Spinner";
import { Text } from "@primer/react";
import { Canvas, useFrame } from "@react-three/fiber";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import { sampleColormapCss } from "../../util/colormap";
import AutoThumbnailCapture from "./AutoThumbnailCapture";
import SafeOrbitControls from "./SafeOrbitControls";
import { XrSceneBridge, XrViewportOverlay } from "./XrViewportOverlay";

// ── Types ───────────────────────────────────────────────────────

export interface CfdAnimationViewConfig {
  frames?: CfdFrame[] | undefined;
  moldGeometry?: { length: number; width: number; height: number } | undefined;
  moldDimensions?: unknown;
  showGateInlet?: boolean | undefined;
  solverInfo?: { name?: string | undefined; [key: string]: unknown } | undefined;
  modelDescription?: string | undefined;
  legendTitle?: string | undefined;
  maxTempLabel?: string | undefined;
  midTempLabel?: string | undefined;
  minTempLabel?: string | undefined;
  thumbnailUrl?: string | undefined;
  thumbnail_url?: string | undefined;
  [key: string]: unknown;
}

interface CfdAnimationViewerProps {
  artifactId?: number | undefined;
  viewConfig: CfdAnimationViewConfig;
  isFullScreen?: boolean | undefined;
}

interface CfdFrame {
  time: number;
  geometry?:
    | {
        positions: number[];
        normals: number[];
        indices: number[];
      }
    | undefined;
  fields: {
    "alpha.polymer": number[];
    temperature: number[];
  };
}

// ── Color Ramp ──────────────────────────────────────────────────

type CfdAnimColormap = "turbo" | "viridis";

const EMPTY_CAVITY_COLOR = new THREE.Color(0.1, 0.1, 0.2);

const ANIM_COLORMAP_STOPS: Record<CfdAnimColormap, ReadonlyArray<readonly [number, number, number]>> = {
  turbo: [
    [0.19, 0.072, 0.232],
    [0.257, 0.26, 0.758],
    [0.17, 0.494, 0.964],
    [0.074, 0.71, 0.83],
    [0.097, 0.86, 0.571],
    [0.302, 0.95, 0.342],
    [0.573, 0.979, 0.226],
    [0.823, 0.918, 0.171],
    [0.969, 0.773, 0.12],
    [0.998, 0.563, 0.08],
    [0.956, 0.344, 0.027],
    [0.71, 0.122, 0.055],
  ],
  viridis: [
    [0.267, 0.004, 0.329],
    [0.282, 0.14, 0.458],
    [0.253, 0.265, 0.53],
    [0.191, 0.407, 0.556],
    [0.127, 0.566, 0.551],
    [0.134, 0.658, 0.518],
    [0.267, 0.749, 0.441],
    [0.478, 0.821, 0.318],
    [0.993, 0.906, 0.144],
  ],
};

function sampleAnimColormap(t: number, preset: CfdAnimColormap): [number, number, number] {
  const stops = ANIM_COLORMAP_STOPS[preset] ?? ANIM_COLORMAP_STOPS.turbo;
  const clamped = Math.max(0, Math.min(1, Number.isFinite(t) ? t : 0));
  const scaled = clamped * (stops.length - 1);
  const lo = Math.floor(scaled);
  const hi = Math.min(stops.length - 1, lo + 1);
  const frac = scaled - lo;
  const c0 = stops[lo]!;
  const c1 = stops[hi]!;
  return [c0[0] + (c1[0] - c0[0]) * frac, c0[1] + (c1[1] - c0[1]) * frac, c0[2] + (c1[2] - c0[2]) * frac];
}

/** Convert alpha.polymer (0→1) and temperature to a perceptually uniform scientific colormap */
function alphaToColor(
  alpha: number,
  temp: number,
  minTemp: number,
  maxTemp: number,
  colormap: CfdAnimColormap,
  target: THREE.Color,
): void {
  if (!Number.isFinite(alpha) || alpha < 0.01) {
    // Empty cavity — dark blue-gray
    target.copy(EMPTY_CAVITY_COLOR);
  } else {
    if (!Number.isFinite(temp)) {
      target.setRGB(1, 0, 1);
    } else {
      const span = Math.max(1e-6, maxTemp - minTemp);
      const t = Math.max(0, Math.min(1, (temp - minTemp) / span));
      const [r, g, b] = sampleAnimColormap(t, colormap);
      target.setRGB(r, g, b);
    }

    // Smooth transition at the melt front
    if (alpha < 0.5) {
      const edgeFactor = alpha / 0.5;
      target.lerp(EMPTY_CAVITY_COLOR, 1 - edgeFactor);
    }
  }
}

// ── Animated Mesh ───────────────────────────────────────────────

const AnimatedMesh: React.FC<{
  baseGeometry: THREE.BufferGeometry;
  colorArrays: Float32Array[];
  frameIndex: number;
}> = ({ baseGeometry, colorArrays, frameIndex }) => {
  const meshRef = useRef<THREE.Mesh>(null);

  useEffect(() => {
    if (!meshRef.current) return;
    const geo = meshRef.current.geometry;
    const colors = colorArrays[frameIndex];
    if (!colors) return;

    const existingAttr = geo.getAttribute("color") as THREE.BufferAttribute | undefined;
    if (existingAttr && existingAttr.array.length === colors.length) {
      existingAttr.copyArray(colors);
      existingAttr.needsUpdate = true;
    } else {
      geo.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    }
  }, [frameIndex, colorArrays]);

  return (
    <mesh ref={meshRef} geometry={baseGeometry}>
      <meshStandardMaterial vertexColors side={THREE.DoubleSide} roughness={0.6} metalness={0.1} />
    </mesh>
  );
};

// ── Mold Outline ────────────────────────────────────────────────

const MoldOutline: React.FC<{
  length: number;
  width: number;
  height: number;
  center: THREE.Vector3;
}> = ({ length, width, height, center }) => {
  const geo = useMemo(() => new THREE.BoxGeometry(length, width, height), [length, width, height]);

  useEffect(() => {
    return () => {
      geo.dispose();
    };
  }, [geo]);

  return (
    <lineSegments position={center}>
      <edgesGeometry args={[geo]} />
      <lineBasicMaterial color="#4a90d9" transparent opacity={0.35} />
    </lineSegments>
  );
};

// ── Gate Inlet Indicator ────────────────────────────────────────

const GateInlet: React.FC<{ position: [number, number, number] }> = ({ position }) => (
  <mesh position={position}>
    <cylinderGeometry args={[0.003, 0.003, 0.025, 8]} />
    <meshStandardMaterial color="#ff6b35" emissive="#ff6b35" emissiveIntensity={0.5} />
  </mesh>
);

// ── Playback Controller ─────────────────────────────────────────

const PlaybackController: React.FC<{
  playing: boolean;
  frameIndex: number;
  totalFrames: number;
  speed: number;
  setFrameIndex: (i: number) => void;
}> = ({ playing, frameIndex, totalFrames, speed, setFrameIndex }) => {
  const elapsed = useRef(0);
  const frameDuration = 0.08 / speed; // Base: ~80ms per frame at 1×

  useFrame((_, delta) => {
    if (!playing || totalFrames <= 1) return;
    elapsed.current += delta;
    if (elapsed.current >= frameDuration) {
      elapsed.current = 0;
      setFrameIndex((frameIndex + 1) % totalFrames);
    }
  });

  return null;
};

// ── Color Legend ────────────────────────────────────────────────

const ColorLegend: React.FC<{
  title?: string | undefined;
  maxLabel?: string | undefined;
  midLabel?: string | undefined;
  minLabel?: string | undefined;
  colormap: CfdAnimColormap;
}> = ({ title, maxLabel, midLabel, minLabel, colormap }) => {
  const labels = [maxLabel, midLabel, minLabel].filter((l): l is string => Boolean(l));
  const gradientStops = useMemo(() => {
    const stops: string[] = [];
    for (let i = 0; i <= 8; i++) {
      stops.push(sampleColormapCss(colormap, 1 - i / 8));
    }
    return stops;
  }, [colormap]);
  return (
    <div
      style={{
        position: "absolute",
        right: 16,
        top: 16,
        bottom: 60,
        width: 48,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        pointerEvents: "none",
        zIndex: 5,
      }}
    >
      {title && (
        <div
          style={{
            fontSize: 9,
            fontWeight: 600,
            color: "var(--color-fg-default)",
            textTransform: "uppercase",
            letterSpacing: "0.5px",
            marginBottom: 4,
            textAlign: "center",
            lineHeight: 1.2,
          }}
        >
          {title}
        </div>
      )}
      <div
        style={{
          flex: 1,
          width: 16,
          borderRadius: 4,
          border: "1px solid var(--color-border)",
          overflow: "hidden",
          display: "flex",
          flexDirection: "column",
          background: `linear-gradient(to bottom, ${gradientStops.join(", ")})`,
        }}
      />
      {labels.length > 0 && (
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            justifyContent: "space-between",
            height: "100%",
            position: "absolute",
            right: 52,
            top: 20,
            bottom: 8,
          }}
        >
          {labels.map((label, idx) => (
            <span key={idx} style={{ fontSize: 9, color: "var(--color-fg-muted)", whiteSpace: "nowrap" }}>
              {label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
};

// ── Control Bar Styles ──────────────────────────────────────────

const controlBarStyle: React.CSSProperties = {
  position: "absolute",
  bottom: 0,
  left: 0,
  right: 0,
  display: "flex",
  gap: 12,
  alignItems: "center",
  background: "var(--color-canvas-default)",
  borderTop: "1px solid var(--color-border-default)",
  padding: "8px 16px",
  zIndex: 5,
};

const btnStyle: React.CSSProperties = {
  background: "var(--color-canvas-overlay)",
  color: "var(--color-fg-default)",
  border: "1px solid var(--color-border-default)",
  borderRadius: 6,
  padding: "4px 10px",
  fontSize: 12,
  cursor: "pointer",
  fontWeight: 600,
  lineHeight: 1,
};

const selectStyle: React.CSSProperties = {
  background: "var(--color-canvas-overlay)",
  color: "var(--color-fg-default)",
  border: "1px solid var(--color-border-default)",
  borderRadius: 4,
  padding: "3px 6px",
  fontSize: 11,
  cursor: "pointer",
  outline: "none",
};

// ── Main Component ──────────────────────────────────────────────

const CfdAnimationViewer: React.FC<CfdAnimationViewerProps> = ({ artifactId, viewConfig, isFullScreen }) => {
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [playing, setPlaying] = useState(true);
  const [frameIndex, setFrameIndex] = useState(() => {
    const len = Array.isArray(viewConfig?.frames) ? viewConfig.frames.length : 0;
    return len > 1 ? Math.floor(len * 0.35) : 0;
  });
  const [speed, setSpeed] = useState(1);
  const [loop, setLoop] = useState(true);
  const [colormap, setColormap] = useState<CfdAnimColormap>("turbo");

  const isThumbnail = new URLSearchParams(window.location.search).get("thumbnail") === "true";

  // Parse frames from viewConfig
  const frames: CfdFrame[] = useMemo(() => {
    try {
      return viewConfig.frames || [];
    } catch {
      return [];
    }
  }, [viewConfig.frames]);

  // Clamp frameIndex whenever frames length changes
  useEffect(() => {
    setFrameIndex((prev) => {
      if (frames.length === 0) return 0;
      return Math.min(frames.length - 1, Math.max(0, prev));
    });
  }, [frames.length]);

  const safeFrameIndex = frames.length === 0 ? 0 : Math.min(frames.length - 1, Math.max(0, frameIndex));

  // Build geometry from frame 0
  const baseGeometry = useMemo(() => {
    if (frames.length === 0) return null;
    const f0 = frames[0]!;
    if (!f0.geometry) return null;

    try {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.Float32BufferAttribute(f0.geometry.positions, 3));
      if (f0.geometry.normals && f0.geometry.normals.length > 0) {
        geo.setAttribute("normal", new THREE.Float32BufferAttribute(f0.geometry.normals, 3));
      }
      if (f0.geometry.indices && f0.geometry.indices.length > 0) {
        geo.setIndex(new THREE.Uint32BufferAttribute(f0.geometry.indices, 1));
      }
      geo.computeVertexNormals();

      // Center and scale for viewing
      geo.computeBoundingBox();
      if (geo.boundingBox) {
        const center = new THREE.Vector3();
        geo.boundingBox.getCenter(center);
        geo.translate(-center.x, -center.y, -center.z);
      }
      geo.computeBoundingSphere();

      return geo;
    } catch (e) {
      setTimeout(() => setError(`Failed to build geometry: ${e}`), 0);
      return null;
    }
  }, [frames]);

  useEffect(() => {
    return () => {
      baseGeometry?.dispose();
    };
  }, [baseGeometry]);

  // Compute dynamic min/max temperature range across all frames
  const tempRange = useMemo(() => {
    let minT = Infinity;
    let maxT = -Infinity;
    for (const frame of frames) {
      const temps = frame.fields.temperature;
      if (!temps) continue;
      for (let i = 0; i < temps.length; i++) {
        const t = temps[i]!;
        if (!Number.isFinite(t)) continue;
        if (t < minT) minT = t;
        if (t > maxT) maxT = t;
      }
    }
    if (!Number.isFinite(minT) || !Number.isFinite(maxT)) {
      return { min: 300, max: 500 };
    }
    return { min: minT, max: maxT > minT ? maxT : minT + 1 };
  }, [frames]);

  // Precompute vertex color arrays for all frames
  const colorArrays: Float32Array[] = useMemo(() => {
    if (frames.length === 0) return [];

    return frames.map((frame) => {
      const alphaField = frame.fields["alpha.polymer"] || [];
      const tempField = frame.fields.temperature || [];
      const numVerts = alphaField.length;
      const colors = new Float32Array(numVerts * 3);
      const c = new THREE.Color();

      for (let i = 0; i < numVerts; i++) {
        const tempVal = tempField[i] !== undefined ? tempField[i]! : tempRange.min;
        alphaToColor(alphaField[i]!, tempVal, tempRange.min, tempRange.max, colormap, c);
        colors[i * 3] = c.r;
        colors[i * 3 + 1] = c.g;
        colors[i * 3 + 2] = c.b;
      }

      return colors;
    });
  }, [frames, tempRange, colormap]);

  // Compute fill percentage for current frame
  const fillPercent = useMemo(() => {
    if (frames.length === 0) return 0;
    const alphaField = frames[safeFrameIndex]?.fields["alpha.polymer"];
    if (!alphaField || alphaField.length === 0) return 0;
    const filled = alphaField.filter((a: number) => a > 0.01).length;
    return (filled / alphaField.length) * 100;
  }, [frames, safeFrameIndex]);

  // Get vertex count
  const vertexCount = useMemo(() => {
    if (frames.length === 0) return 0;
    return frames[0]!.fields["alpha.polymer"]?.length || 0;
  }, [frames]);

  // Get mold geometry for outline
  const moldGeo = viewConfig.moldGeometry || { length: 0.15, width: 0.1, height: 0.02 };

  // Handle non-looping stop
  const handleSetFrame = useCallback(
    (nextIdx: number) => {
      if (!loop && nextIdx === 0 && safeFrameIndex === frames.length - 1) {
        setPlaying(false);
        return;
      }
      setFrameIndex(nextIdx);
    },
    [loop, safeFrameIndex, frames.length],
  );

  // Signal loading complete
  useEffect(() => {
    if (baseGeometry && colorArrays.length > 0) {
      setLoading(false);
      setTimeout(() => {
        window.__ARTIFACT_READY = true;
      }, 800);
    }
  }, [baseGeometry, colorArrays]);

  // ── Error / Loading states ──

  if (error) {
    return (
      <Box
        p={3}
        display="flex"
        justifyContent="center"
        alignItems="center"
        height={isFullScreen ? "100%" : "450px"}
        backgroundColor="var(--color-danger-subtle)"
        borderRadius="0"
      >
        <Text color="var(--color-danger-fg)">{error}</Text>
      </Box>
    );
  }

  if (loading || !baseGeometry) {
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
        <Text ml={3}>Loading CFD animation...</Text>
      </Box>
    );
  }

  const currentTime = frames[safeFrameIndex]?.time ?? 0;

  const computedMaxLabel = viewConfig?.maxTempLabel ?? `${tempRange.max.toFixed(1)} K`;
  const computedMidLabel = viewConfig?.midTempLabel ?? `${((tempRange.min + tempRange.max) * 0.5).toFixed(1)} K`;
  const computedMinLabel = viewConfig?.minTempLabel ?? `${tempRange.min.toFixed(1)} K`;

  return (
    <Box
      width="100%"
      height={isFullScreen ? "100%" : "450px"}
      borderRadius="0"
      overflow="hidden"
      position="relative"
      style={{ background: "transparent" }}
    >
      {/* Header info bar */}
      {!isThumbnail && (
        <div
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            padding: "8px 16px",
            zIndex: 5,
            display: "flex",
            alignItems: "center",
            gap: 12,
          }}
        >
          <span style={{ fontSize: 11, color: "var(--color-fg-muted)", fontFamily: "monospace" }}>
            {vertexCount.toLocaleString()} vertices · {frames.length} frames
          </span>
          {viewConfig.solverInfo && (
            <span
              style={{
                fontSize: 10,
                color: "var(--color-accent-fg)",
                background: "var(--color-accent-subtle)",
                padding: "1px 8px",
                borderRadius: 10,
                border: "1px solid var(--color-accent-emphasis)",
                fontWeight: 600,
              }}
            >
              {viewConfig.solverInfo.name}
            </span>
          )}
          {viewConfig.modelDescription && (
            <span style={{ fontSize: 10, color: "var(--color-fg-muted)", fontStyle: "italic" }}>
              {viewConfig.modelDescription}
            </span>
          )}
        </div>
      )}

      {/* Color legend */}
      {!isThumbnail && (
        <ColorLegend
          title={viewConfig?.legendTitle}
          maxLabel={computedMaxLabel}
          midLabel={computedMidLabel}
          minLabel={computedMinLabel}
          colormap={colormap}
        />
      )}

      {/* 3D Canvas */}
      <Canvas gl={{ preserveDrawingBuffer: true }} camera={{ position: [0, 0, 0.35], fov: 50 }}>
        <AutoThumbnailCapture
          artifactId={artifactId}
          hasThumbnail={Boolean(viewConfig.thumbnailUrl || viewConfig.thumbnail_url)}
        />
        <XrSceneBridge>
          <ambientLight intensity={0.5} />
          <directionalLight position={[1, 2, 3]} intensity={0.6} />
          <directionalLight position={[-1, -1, 2]} intensity={0.3} />

          <AnimatedMesh baseGeometry={baseGeometry} colorArrays={colorArrays} frameIndex={safeFrameIndex} />

          <MoldOutline
            length={moldGeo.length}
            width={moldGeo.width}
            height={moldGeo.height}
            center={new THREE.Vector3(0, 0, 0)}
          />

          {Boolean(viewConfig?.moldDimensions || viewConfig?.moldGeometry || viewConfig?.showGateInlet) && (
            <GateInlet position={[-moldGeo.length / 2, 0, 0]} />
          )}

          <PlaybackController
            playing={playing}
            frameIndex={safeFrameIndex}
            totalFrames={frames.length}
            speed={speed}
            setFrameIndex={handleSetFrame}
          />

          <SafeOrbitControls isFullScreen={isFullScreen} enableDamping dampingFactor={0.1} />
        </XrSceneBridge>
      </Canvas>
      {!isThumbnail && <XrViewportOverlay position="bottom-right" style={{ bottom: 58, right: 72 }} />}

      {/* Bottom control bar */}
      {!isThumbnail && (
        <div style={controlBarStyle}>
          {/* Play/Pause */}
          <button
            style={btnStyle}
            onClick={() => {
              if (!playing && safeFrameIndex === frames.length - 1 && !loop) {
                setFrameIndex(0);
              }
              setPlaying(!playing);
            }}
          >
            {playing ? "⏸" : "▶"}
          </button>

          {/* Timeline scrubber */}
          <input
            type="range"
            min={0}
            max={Math.max(0, frames.length - 1)}
            value={safeFrameIndex}
            onChange={(e) => {
              setFrameIndex(Number(e.target.value));
              setPlaying(false);
            }}
            style={{ flex: 1, cursor: "pointer", accentColor: "#ff6b35" }}
          />

          {/* Time display */}
          <span style={{ fontSize: 11, color: "var(--color-fg-default)", fontFamily: "monospace", minWidth: 60 }}>
            t={currentTime.toFixed(3)}s
          </span>

          {/* Fill % */}
          <span
            style={{
              fontSize: 10,
              fontWeight: 600,
              color: fillPercent > 90 ? "#22c55e" : fillPercent > 50 ? "#eab308" : "var(--color-fg-muted)",
              minWidth: 55,
            }}
          >
            Fill: {fillPercent.toFixed(0)}%
          </span>

          {/* Colormap selector */}
          <select
            aria-label="Colormap"
            value={colormap}
            onChange={(e) => setColormap(e.target.value as CfdAnimColormap)}
            style={selectStyle}
          >
            <option value="turbo">Turbo</option>
            <option value="viridis">Viridis</option>
          </select>

          {/* Speed selector */}
          <select value={speed} onChange={(e) => setSpeed(Number(e.target.value))} style={selectStyle}>
            <option value={0.25}>0.25×</option>
            <option value={0.5}>0.5×</option>
            <option value={1}>1×</option>
            <option value={2}>2×</option>
            <option value={4}>4×</option>
          </select>

          {/* Loop toggle */}
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={loop}
              onChange={(e) => setLoop(e.target.checked)}
              style={{ accentColor: "#8b5cf6", cursor: "pointer", width: 14, height: 14 }}
            />
            <span style={{ color: "var(--color-fg-muted)" }}>Loop</span>
          </label>
        </div>
      )}
    </Box>
  );
};

export default CfdAnimationViewer;
