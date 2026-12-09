// SPDX-License-Identifier: AGPL-3.0-or-later

import { Html } from "@react-three/drei";
import { useFrame, useThree } from "@react-three/fiber";
import { useEffect, useMemo, useRef, useState } from "react";
import * as THREE from "three";
import {
  CadEdgeOverlay,
  ensureGeometryBrushedUvs,
  getCachedHeroPbrTextures,
  type HeroPbrTextures,
} from "./HeroCadMaterials";

export type VtkColormapId = "turbo" | "viridis" | "plasma" | "coolwarm";
export type VtkShadingMode = "metallic-pbr" | "classic";
export type VtkDataLocation = "auto" | "point" | "cell";

export const VTK_SHADING_MODE_LABELS: Record<VtkShadingMode, string> = {
  classic: "Classic (Accurate LUT)",
  "metallic-pbr": "Metallic PBR (Stylized)",
};

export interface VtkFieldSummary {
  fieldName: string;
  min: number;
  max: number;
  areaWeightedMean: number;
  surfaceIntegral: number;
  totalArea: number;
  triangleCount: number;
}

export interface VtkExtremumPoint {
  pos: [number, number, number];
  value: number;
}

export interface VtkFieldDiffResult {
  fieldName: string;
  diffFieldName: string;
  topologyMatches: boolean;
  pointCount: number;
  validCount: number;
  minDiff: number;
  maxDiff: number;
  l2Diff: number;
  rmsDiff: number;
  vtkBuffer: Uint8Array | null;
}

const COLORMAP_STOPS: Record<VtkColormapId, ReadonlyArray<readonly [number, number, number]>> = {
  turbo: [
    [0.19, 0.07, 0.23],
    [0.27, 0.44, 0.93],
    [0.1, 0.78, 0.72],
    [0.64, 0.93, 0.24],
    [0.99, 0.65, 0.14],
    [0.84, 0.2, 0.06],
    [0.48, 0.02, 0.01],
  ],
  viridis: [
    [0.27, 0.0, 0.33],
    [0.28, 0.22, 0.51],
    [0.19, 0.41, 0.56],
    [0.13, 0.57, 0.55],
    [0.21, 0.72, 0.47],
    [0.56, 0.84, 0.27],
    [0.99, 0.91, 0.15],
  ],
  plasma: [
    [0.05, 0.03, 0.53],
    [0.33, 0.01, 0.64],
    [0.55, 0.04, 0.65],
    [0.72, 0.2, 0.54],
    [0.86, 0.36, 0.41],
    [0.96, 0.55, 0.27],
    [0.94, 0.98, 0.13],
  ],
  coolwarm: [
    [0.23, 0.3, 0.75],
    [0.44, 0.58, 0.96],
    [0.7, 0.8, 0.99],
    [0.87, 0.87, 0.87],
    [0.96, 0.72, 0.6],
    [0.88, 0.42, 0.33],
    [0.71, 0.02, 0.15],
  ],
};

/**
 * Samples a perceptually uniform scientific colormap (Turbo, Viridis, Plasma, Coolwarm)
 * at normalized position t in [0, 1], returning [r, g, b] in [0, 1].
 */
export function sampleScientificColormap(t: number, colormap: VtkColormapId = "turbo"): [number, number, number] {
  const stops = COLORMAP_STOPS[colormap] ?? COLORMAP_STOPS.turbo;
  const clamped = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
  const scaled = clamped * (stops.length - 1);
  const lo = Math.floor(scaled);
  const hi = Math.min(stops.length - 1, lo + 1);
  const f = scaled - lo;
  const c0 = stops[lo]!;
  const c1 = stops[hi]!;
  return [c0[0] + (c1[0] - c0[0]) * f, c0[1] + (c1[1] - c0[1]) * f, c0[2] + (c1[2] - c0[2]) * f];
}

export interface VtkSlicePlane {
  axis: "x" | "y" | "z";
  /** Normalized [0..1] fraction along the axis bounding box (or world coordinate if outside [0..1]) */
  position: number;
  /** Optional slice slab thickness (normalized fraction if <= 1, or world units if > 1) */
  thickness?: number | undefined;
}

export interface VtkProbePoint {
  point: [number, number, number];
  scalarName: string;
  value: number;
  unit?: string | undefined;
  screenX: number;
  screenY: number;
}

export interface VtkRendererProps {
  /** The latest VTK buffer extracted from the CFD orchestrator */
  vtkBuffer: Uint8Array | null;
  /** Opacity of the melt front */
  opacity?: number | undefined;
  /** Optional active scalar/vector field name (e.g. "Velocity Magnitude", "Pressure", "Temperature") */
  activeField?: string | undefined;
  /** Optional unit label for the active scalar field (e.g. "MPa", "m/s", "Pa", "K") */
  unit?: string | undefined;
  /** Optional per-field unit mapping */
  fieldUnits?: Record<string, string> | undefined;
  /** Render 3D velocity vector needles when a 3-component vector DataArray is present */
  showVectors?: boolean | undefined;
  /** Render RK4-integrated 3D streamlines when a 3-component vector DataArray is present */
  showStreamlines?: boolean | undefined;
  /** Number of RK4 streamline seeds to trace when showStreamlines is enabled (default 36) */
  streamlineCount?: number | undefined;
  /** Render directional cone arrowheads along 3D streamlines (default true when showStreamlines is enabled) */
  showStreamlineArrows?: boolean | undefined;
  /** Structural deformation amplification scale factor (e.g. 0..25) */
  deformationScale?: number | undefined;
  /** Smoothly oscillate vertex positions along the displacement vector when deformationScale > 0 */
  animateDeformation?: boolean | undefined;
  /** Render animated glowing flow tracer particles advecting along RK4 streamlines */
  animateFlow?: boolean | undefined;
  /** Enable iso-surface / iso-contour extraction for Q-criterion, lambda2, vorticity, shock, or von Mises stress */
  isoSurfaceEnabled?: boolean | undefined;
  /** Alias for isoSurfaceEnabled */
  showIsoSurface?: boolean | undefined;
  /** Normalized (0..1) or physical scalar threshold for iso-surface extraction */
  isoThreshold?: number | undefined;
  /** Optional 3D axis-aligned slice plane filter on VTK triangles and vectors */
  slicePlane?: VtkSlicePlane | null | undefined;
  /** Pointer hover/click callback emitting world coordinates, scalar value, and screen coordinates */
  onProbePoint?: ((probe: VtkProbePoint | null) => void) | undefined;
  /** Optional multi-timestep VTK frame sequence for transient playback */
  timestepFrames?: Uint8Array[] | undefined;
  /** Active index into timestepFrames (clamped to valid range) */
  activeFrameIndex?: number | undefined;
  /** Scientific colormap for scalar field rendering (defaults to "turbo") */
  colormap?: VtkColormapId | undefined;
  /** Surface shading style ("classic" for accurate scientific LUT vertex colors; "metallic-pbr" for stylized brushed alloy + fragment LUT) */
  shadingMode?: VtkShadingMode | undefined;
  /** Normalized scalar threshold below which surface blends back into bare brushed steel (default 0.12) */
  metalBlendThreshold?: number | undefined;
  /** Heat-tint / anodized colormap blend opacity over the metallic base (default 0.86) */
  colormapOpacity?: number | undefined;
  /** Apply logarithmic normalization to scalar values */
  logScale?: boolean | undefined;
  /** Optional manual lower clamp bound */
  clampMin?: number | undefined;
  /** Optional manual upper clamp bound */
  clampMax?: number | undefined;
  /** Select scalar lookup mode: "auto" (PointData preferred, CellData unaveraged fallback), "point", or "cell" (unaveraged flat element colors) */
  dataLocation?: VtkDataLocation | undefined;
  /** Render 3D HTML markers at the global finite minimum and maximum locations */
  showMinMaxPins?: boolean | undefined;
  /** Discrete contour band count (0 = continuous; N >= 2 quantizes t into N stepped bands) */
  contourBands?: number | undefined;
}

const colormapLutCache = new Map<VtkColormapId, THREE.DataTexture>();
const rendererColormapLutCache = new WeakMap<THREE.WebGLRenderer, Map<VtkColormapId, THREE.DataTexture>>();
const contextLossBoundRenderers = new WeakSet<THREE.WebGLRenderer>();

function clearRendererLutCache(gl: THREE.WebGLRenderer): void {
  const cache = rendererColormapLutCache.get(gl);
  if (cache) {
    for (const tex of cache.values()) {
      tex.dispose();
    }
    cache.clear();
  }
  for (const tex of colormapLutCache.values()) {
    tex.dispose();
  }
  colormapLutCache.clear();
}

function bindLutContextLoss(gl: THREE.WebGLRenderer): void {
  if (contextLossBoundRenderers.has(gl)) return;
  const dom = (gl as unknown as { domElement?: HTMLCanvasElement | undefined })?.domElement;
  if (!dom || typeof dom.addEventListener !== "function") return;
  contextLossBoundRenderers.add(gl);
  dom.addEventListener("webglcontextlost", () => {
    clearRendererLutCache(gl);
  });
}

function buildColormapLutDataTexture(colormap: VtkColormapId): THREE.DataTexture {
  const width = 256;
  const data = new Uint8Array(width * 4);
  for (let i = 0; i < width; i++) {
    const t = i / (width - 1);
    const [r, g, b] = sampleScientificColormap(t, colormap);
    const idx = i * 4;
    data[idx] = Math.round(Math.min(1, Math.max(0, r)) * 255);
    data[idx + 1] = Math.round(Math.min(1, Math.max(0, g)) * 255);
    data[idx + 2] = Math.round(Math.min(1, Math.max(0, b)) * 255);
    data[idx + 3] = 255;
  }

  const tex = new THREE.DataTexture(data, width, 1, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Returns a cached 256x1 RGBA DataTexture LUT for per-fragment colormap evaluation
 * in the metallic PBR FEA/CFD shader (eliminates coarse-triangle RGB interpolation banding).
 * Scoped to the WebGLRenderer when provided and automatically invalidated on WebGL context loss.
 */
export function getColormapLutTexture(
  colormap: VtkColormapId = "turbo",
  gl?: THREE.WebGLRenderer | null,
): THREE.DataTexture {
  if (gl) {
    bindLutContextLoss(gl);
    let cache = rendererColormapLutCache.get(gl);
    if (!cache) {
      cache = new Map<VtkColormapId, THREE.DataTexture>();
      rendererColormapLutCache.set(gl, cache);
    }
    const cached = cache.get(colormap);
    if (cached) return cached;
    const tex = buildColormapLutDataTexture(colormap);
    cache.set(colormap, tex);
    return tex;
  }

  const cached = colormapLutCache.get(colormap);
  if (cached) return cached;

  const tex = buildColormapLutDataTexture(colormap);
  colormapLutCache.set(colormap, tex);
  return tex;
}

export interface MetallicCaeUniforms {
  uCaeLut: { value: THREE.DataTexture };
  uMetalBlendThreshold: { value: number };
  uColormapOpacity: { value: number };
  uCaeEnabled: { value: number };
  uContourBands: { value: number };
}

export interface MetallicCaeMaterialOptions {
  colormap?: VtkColormapId | undefined;
  opacity?: number | undefined;
  metalBlendThreshold?: number | undefined;
  colormapOpacity?: number | undefined;
  polygonOffset?: boolean | undefined;
  contourBands?: number | undefined;
  gl?: THREE.WebGLRenderer | null | undefined;
}

/**
 * Creates a `MeshPhysicalMaterial` configured as anisotropic brushed stainless steel
 * overlaid with a per-fragment LUT scientific colormap (preserving specular highlights,
 * Fresnel grazing reflections, and clearcoat across FEA/CFD contour fields).
 */
export function createMetallicCaeMaterial(
  pbr: HeroPbrTextures | null,
  options: MetallicCaeMaterialOptions = {},
): THREE.MeshPhysicalMaterial {
  const colormap = options.colormap ?? "turbo";
  const opacity = options.opacity ?? 1.0;
  const metalBlendThreshold = options.metalBlendThreshold ?? 0.12;
  const colormapOpacity = options.colormapOpacity ?? 0.86;
  const polygonOffset = options.polygonOffset ?? true;
  const contourBands = options.contourBands ?? 0;

  const uniforms: MetallicCaeUniforms = {
    uCaeLut: { value: getColormapLutTexture(colormap, options.gl) },
    uMetalBlendThreshold: { value: metalBlendThreshold },
    uColormapOpacity: { value: colormapOpacity },
    uCaeEnabled: { value: 1.0 },
    uContourBands: { value: contourBands },
  };

  const mat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color("#cfd6de"),
    metalness: 0.88,
    roughness: 0.28,
    clearcoat: 0.32,
    clearcoatRoughness: 0.18,
    anisotropy: 0.65,
    envMapIntensity: 1.35,
    normalMap: pbr?.normal ?? null,
    normalScale: new THREE.Vector2(0.18, 0.18),
    roughnessMap: pbr?.roughness ?? null,
    transparent: opacity < 1,
    opacity,
    polygonOffset,
    polygonOffsetFactor: polygonOffset ? 1 : 0,
    polygonOffsetUnits: polygonOffset ? 1 : 0,
    side: THREE.DoubleSide,
  });

  mat.userData.caeUniforms = uniforms;
  mat.customProgramCacheKey = () => "modelscript-cae-metallic-pbr-v2";
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uCaeLut = uniforms.uCaeLut;
    shader.uniforms.uMetalBlendThreshold = uniforms.uMetalBlendThreshold;
    shader.uniforms.uColormapOpacity = uniforms.uColormapOpacity;
    shader.uniforms.uCaeEnabled = uniforms.uCaeEnabled;
    shader.uniforms.uContourBands = uniforms.uContourBands;

    shader.vertexShader = shader.vertexShader
      .replace("void main() {", "attribute float aScalarNorm;\nvarying float vScalarNorm;\nvoid main() {")
      .replace("#include <begin_vertex>", "#include <begin_vertex>\nvScalarNorm = aScalarNorm;");

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "void main() {",
        [
          "uniform sampler2D uCaeLut;",
          "uniform float uMetalBlendThreshold;",
          "uniform float uColormapOpacity;",
          "uniform float uCaeEnabled;",
          "uniform float uContourBands;",
          "varying float vScalarNorm;",
          "void main() {",
        ].join("\n"),
      )
      .replace(
        "#include <color_fragment>",
        [
          "#include <color_fragment>",
          "float caeFieldMask = 0.0;",
          "if (uCaeEnabled > 0.5 && vScalarNorm < -0.5) {",
          "  diffuseColor.rgb = vec3(1.0, 0.0, 1.0);",
          "} else {",
          "  float caeNormT = clamp(vScalarNorm, 0.0, 1.0);",
          "  if (uContourBands >= 1.5) {",
          "    float caeBands = floor(uContourBands);",
          "    float caeBandIdx = min(caeBands - 1.0, floor(caeNormT * caeBands));",
          "    caeNormT = caeBandIdx / max(1.0, caeBands - 1.0);",
          "  }",
          "  vec3 caeLutColor = texture2D(uCaeLut, vec2(caeNormT, 0.5)).rgb;",
          "  caeFieldMask = smoothstep(uMetalBlendThreshold * 0.35, max(uMetalBlendThreshold + 0.18, 0.22), caeNormT) * uColormapOpacity * uCaeEnabled;",
          "  diffuseColor.rgb = mix(diffuseColor.rgb, caeLutColor, caeFieldMask);",
          "}",
        ].join("\n"),
      )
      .replace(
        "#include <roughnessmap_fragment>",
        [
          "#include <roughnessmap_fragment>",
          "roughnessFactor = mix(roughnessFactor, clamp(roughnessFactor + 0.06, 0.16, 0.45), caeFieldMask);",
        ].join("\n"),
      )
      .replace(
        "#include <metalnessmap_fragment>",
        [
          "#include <metalnessmap_fragment>",
          "metalnessFactor = mix(metalnessFactor, metalnessFactor * 0.72, caeFieldMask);",
        ].join("\n"),
      );
  };

  return mat;
}

/**
 * Integrates 4th-order Runge-Kutta (RK4) 3D streamlines through a vector field.
 */
export function computeRk4Streamlines(
  rawCoords: ArrayLike<number>,
  vecVals: ArrayLike<number>,
  numPoints: number,
  numComps: number,
  numSeeds = 36,
  steps = 44,
  colormap: VtkColormapId = "turbo",
): THREE.BufferGeometry | null {
  if (numPoints < 3 || numComps < 3 || vecVals.length < numPoints * numComps) return null;

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  let maxMag = 1e-6;
  for (let i = 0; i < numPoints; i++) {
    const x = rawCoords[i * 3]!;
    const y = rawCoords[i * 3 + 1]!;
    const z = rawCoords[i * 3 + 2]!;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
    const vx = vecVals[i * numComps]!;
    const vy = vecVals[i * numComps + 1]!;
    const vz = vecVals[i * numComps + 2]!;
    if (!Number.isFinite(vx) || !Number.isFinite(vy) || !Number.isFinite(vz)) continue;
    const mag = Math.hypot(vx, vy, vz);
    if (mag > maxMag) maxMag = mag;
  }

  if (!Number.isFinite(minX)) return null;

  const spanX = Math.max(1e-4, maxX - minX);
  const spanY = Math.max(1e-4, maxY - minY);
  const spanZ = Math.max(1e-4, maxZ - minZ);
  const ds = (2.2 * spanX) / steps;

  const sampleStep = Math.max(1, Math.floor(numPoints / 250));
  const sampleVel = (px: number, py: number, pz: number): [number, number, number] => {
    let wSum = 0;
    let vxSum = 0;
    let vySum = 0;
    let vzSum = 0;
    for (let i = 0; i < numPoints; i += sampleStep) {
      const cx = rawCoords[i * 3]!;
      const cy = rawCoords[i * 3 + 1]!;
      const cz = rawCoords[i * 3 + 2]!;
      const vx = vecVals[i * numComps]!;
      const vy = vecVals[i * numComps + 1]!;
      const vz = vecVals[i * numComps + 2]!;
      if (
        !Number.isFinite(cx) ||
        !Number.isFinite(cy) ||
        !Number.isFinite(cz) ||
        !Number.isFinite(vx) ||
        !Number.isFinite(vy) ||
        !Number.isFinite(vz)
      ) {
        continue;
      }
      const dx = px - cx;
      const dy = py - cy;
      const dz = pz - cz;
      const d2 = dx * dx + dy * dy + dz * dz;
      const w = 1 / (d2 + 1e-6);
      wSum += w;
      vxSum += w * vx;
      vySum += w * vy;
      vzSum += w * vz;
    }
    return wSum > 0 ? [vxSum / wSum, vySum / wSum, vzSum / wSum] : [0, 0, 0];
  };

  const sampleDir = (px: number, py: number, pz: number): { dir: [number, number, number]; mag: number } => {
    const [vx, vy, vz] = sampleVel(px, py, pz);
    const mag = Math.hypot(vx, vy, vz);
    if (!Number.isFinite(mag) || mag <= 1e-12) {
      return { dir: [0, 0, 0], mag: 0 };
    }
    const inv = 1 / mag;
    return {
      dir: [vx * inv, vy * inv, vz * inv],
      mag,
    };
  };

  const linePositions: number[] = [];
  const lineColors: number[] = [];
  const polylines: Float32Array[] = [];
  const polylineColors: Float32Array[] = [];

  for (let s = 0; s < numSeeds; s++) {
    const tSpan = numSeeds > 1 ? s / (numSeeds - 1) : 0.5;
    const yLayer = (s % 4) / 3;
    let px = minX - 0.55 * spanX;
    let py = minY + (-0.55 + 1.3 * yLayer) * spanY;
    let pz = minZ + (0.08 + 0.84 * tSpan) * spanZ;
    const seedSample = sampleDir(px, py, pz);
    const seedNormT = Math.min(1, Math.max(0, seedSample.mag / maxMag));
    const [sr, sg, sb] = sampleScientificColormap(seedNormT, colormap);
    const polyPts: number[] = [px, py, pz];
    const polyCols: number[] = [sr, sg, sb];

    for (let k = 0; k < steps; k++) {
      const {
        dir: [dx1, dy1, dz1],
        mag: mag1,
      } = sampleDir(px, py, pz);
      if (mag1 <= 1e-12) break;
      const {
        dir: [dx2, dy2, dz2],
      } = sampleDir(px + 0.5 * ds * dx1, py + 0.5 * ds * dy1, pz + 0.5 * ds * dz1);
      const {
        dir: [dx3, dy3, dz3],
      } = sampleDir(px + 0.5 * ds * dx2, py + 0.5 * ds * dy2, pz + 0.5 * ds * dz2);
      const {
        dir: [dx4, dy4, dz4],
      } = sampleDir(px + ds * dx3, py + ds * dy3, pz + ds * dz3);

      const vxAvg = (dx1 + 2 * dx2 + 2 * dx3 + dx4) / 6;
      const vyAvg = (dy1 + 2 * dy2 + 2 * dy3 + dy4) / 6;
      const vzAvg = (dz1 + 2 * dz2 + 2 * dz3 + dz4) / 6;
      if (vxAvg * vxAvg + vyAvg * vyAvg + vzAvg * vzAvg <= 1e-12) break;

      const nx = px + ds * vxAvg;
      const ny = py + ds * vyAvg;
      const nz = pz + ds * vzAvg;

      if (
        nx < minX - 0.65 * spanX ||
        nx > maxX + 1.15 * spanX ||
        ny < minY - 1.4 * spanY ||
        ny > maxY + 1.4 * spanY ||
        nz < minZ - 0.3 * spanZ ||
        nz > maxZ + 0.3 * spanZ
      ) {
        break;
      }

      linePositions.push(px, py, pz, nx, ny, nz);
      polyPts.push(nx, ny, nz);
      const normT = Math.min(1, Math.max(0, mag1 / maxMag));
      const [r, g, b] = sampleScientificColormap(normT, colormap);
      lineColors.push(r, g, b, r, g, b);
      polyCols.push(r, g, b);
      px = nx;
      py = ny;
      pz = nz;
    }

    if (polyPts.length >= 6) {
      polylines.push(new Float32Array(polyPts));
      polylineColors.push(new Float32Array(polyCols));
    }
  }

  if (linePositions.length < 6) return null;
  const geom = new THREE.BufferGeometry();
  geom.setAttribute("position", new THREE.BufferAttribute(new Float32Array(linePositions), 3));
  geom.setAttribute("color", new THREE.BufferAttribute(new Float32Array(lineColors), 3));
  geom.userData.polylines = polylines;
  geom.userData.polylineColors = polylineColors;
  geom.userData.tubeRadius = Math.max(0.0028, spanX * 0.0032);
  return geom;
}

/**
 * Returns total instanced directional cone arrowhead count across a set of streamline polylines.
 */
export function computeStreamlineArrowCount(polylines: readonly Float32Array[], arrowsPerLine = 3): number {
  let count = 0;
  for (let l = 0; l < polylines.length; l++) {
    if ((polylines[l]?.length ?? 0) >= 6) {
      count += Math.max(1, arrowsPerLine);
    }
  }
  return count;
}

/**
 * Samples interpolated world position, unit forward tangent direction, and RGB color
 * along a streamline polyline at normalized parameter `t` in [0, 1] with zero allocations.
 */
export function samplePolylinePose(
  poly: Float32Array,
  cols: Float32Array | undefined,
  t: number,
  outPos: THREE.Vector3,
  outDir: THREE.Vector3,
  outColor: THREE.Color,
): void {
  const vertCount = Math.floor(poly.length / 3);
  if (vertCount <= 0) {
    outPos.set(0, 0, 0);
    outDir.set(1, 0, 0);
    outColor.setRGB(0.05, 0.48, 0.78);
    return;
  }
  if (vertCount === 1) {
    outPos.set(poly[0]!, poly[1]!, poly[2]!);
    outDir.set(1, 0, 0);
    if (cols && cols.length >= 3) {
      outColor.setRGB(cols[0]!, cols[1]!, cols[2]!);
    } else {
      outColor.setRGB(0.05, 0.48, 0.78);
    }
    return;
  }

  const clamped = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
  const segCount = vertCount - 1;
  const fIdx = clamped * segCount;
  const sIdx = Math.min(segCount - 1, Math.floor(fIdx));
  const frac = fIdx - sIdx;
  const a = sIdx * 3;
  const b = (sIdx + 1) * 3;

  const ax = poly[a]!;
  const ay = poly[a + 1]!;
  const az = poly[a + 2]!;
  const bx = poly[b]!;
  const by = poly[b + 1]!;
  const bz = poly[b + 2]!;

  outPos.set(ax + (bx - ax) * frac, ay + (by - ay) * frac, az + (bz - az) * frac);
  outDir.set(bx - ax, by - ay, bz - az);
  if (outDir.lengthSq() < 1e-12) {
    outDir.set(1, 0, 0);
  } else {
    outDir.normalize();
  }

  if (cols && cols.length >= b + 3) {
    outColor.setRGB(
      cols[a]! + (cols[b]! - cols[a]!) * frac,
      cols[a + 1]! + (cols[b + 1]! - cols[a + 1]!) * frac,
      cols[a + 2]! + (cols[b + 2]! - cols[a + 2]!) * frac,
    );
  } else {
    outColor.setRGB(0.05, 0.48, 0.78);
  }
}

function buildStreamlineTubeGeometry(
  polylines: Float32Array[],
  polylineColors: Float32Array[] | undefined,
  radius: number,
): THREE.BufferGeometry | null {
  if (polylines.length === 0) return null;
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const pA = new THREE.Vector3();
  const pB = new THREE.Vector3();
  const dir = new THREE.Vector3();
  const up = new THREE.Vector3();
  const sideA = new THREE.Vector3();
  const sideB = new THREE.Vector3();
  const sides = 8;

  let baseVert = 0;
  for (let l = 0; l < polylines.length; l++) {
    const pts = polylines[l]!;
    const cols = polylineColors?.[l];
    const vertCount = Math.floor(pts.length / 3);
    if (vertCount < 2) continue;

    for (let i = 0; i < vertCount; i++) {
      pA.set(pts[i * 3]!, pts[i * 3 + 1]!, pts[i * 3 + 2]!);
      if (i + 1 < vertCount) {
        pB.set(pts[(i + 1) * 3]!, pts[(i + 1) * 3 + 1]!, pts[(i + 1) * 3 + 2]!);
        dir.subVectors(pB, pA);
      } else {
        pB.set(pts[(i - 1) * 3]!, pts[(i - 1) * 3 + 1]!, pts[(i - 1) * 3 + 2]!);
        dir.subVectors(pA, pB);
      }
      if (dir.lengthSq() < 1e-12) dir.set(1, 0, 0);
      else dir.normalize();

      up.set(0, 1, 0);
      if (Math.abs(dir.dot(up)) > 0.9) up.set(0, 0, 1);
      sideA.crossVectors(dir, up).normalize().multiplyScalar(radius);
      sideB.crossVectors(dir, sideA).normalize().multiplyScalar(radius);

      const cr = cols ? (cols[i * 3] ?? 0.05) : 0.05;
      const cg = cols ? (cols[i * 3 + 1] ?? 0.48) : 0.48;
      const cb = cols ? (cols[i * 3 + 2] ?? 0.78) : 0.78;

      for (let s = 0; s < sides; s++) {
        const ang = (s / sides) * Math.PI * 2;
        const ca = Math.cos(ang);
        const sa = Math.sin(ang);
        positions.push(
          pA.x + sideA.x * ca + sideB.x * sa,
          pA.y + sideA.y * ca + sideB.y * sa,
          pA.z + sideA.z * ca + sideB.z * sa,
        );
        colors.push(cr, cg, cb);
      }

      if (i + 1 < vertCount) {
        const ring0 = baseVert + i * sides;
        const ring1 = baseVert + (i + 1) * sides;
        for (let s = 0; s < sides; s++) {
          const ns = (s + 1) % sides;
          indices.push(ring0 + s, ring1 + s, ring1 + ns, ring0 + s, ring1 + ns, ring0 + ns);
        }
      }
    }
    baseVert += vertCount * sides;
  }

  if (indices.length < 3) return null;
  const tubeGeom = new THREE.BufferGeometry();
  tubeGeom.setAttribute("position", new THREE.BufferAttribute(new Float32Array(positions), 3));
  tubeGeom.setAttribute("color", new THREE.BufferAttribute(new Float32Array(colors), 3));
  tubeGeom.setIndex(indices);
  tubeGeom.computeVertexNormals();
  return tubeGeom;
}

const IS_LITTLE_ENDIAN_HOST = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1;
const VTK_DECODER = new TextDecoder();
const DATA_ARRAY_TAG_RE = /<DataArray\b([^>]*?)(?:\/>|>([\s\S]*?)<\/DataArray>)/gi;

export interface ParsedVtkDataArray {
  attrs: string;
  name: string;
  unit?: string | undefined;
  numComponents: number;
  type: string;
  values: Float32Array | Int32Array;
}

export interface ParsedVtkBuffer {
  isValidVtk: boolean;
  points: Float32Array | null;
  numPoints: number;
  pointData: ParsedVtkDataArray[];
  cellData: ParsedVtkDataArray[];
  mesh: ExtractedVtkMesh;
}

const parsedVtkBufferCache = new WeakMap<Uint8Array, ParsedVtkBuffer>();

function parseAsciiFloat32(body: string): Float32Array {
  const trimmed = body.trim();
  if (!trimmed) return new Float32Array(0);
  const tokens = trimmed.split(/\s+/);
  const out = new Float32Array(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    out[i] = Number(tokens[i]);
  }
  return out;
}

function parseAsciiInt32(body: string): Int32Array {
  const trimmed = body.trim();
  if (!trimmed) return new Int32Array(0);
  const tokens = trimmed.split(/\s+/);
  const out = new Int32Array(tokens.length);
  for (let i = 0; i < tokens.length; i++) {
    out[i] = Number.parseInt(tokens[i]!, 10);
  }
  return out;
}

function indexOfAsciiBytesIgnoreCase(haystack: Uint8Array, lowerNeedle: string, fromIndex = 0): number {
  const nLen = lowerNeedle.length;
  if (nLen === 0 || haystack.length < fromIndex + nLen) return -1;
  const firstLower = lowerNeedle.charCodeAt(0);
  const firstUpper = firstLower >= 97 && firstLower <= 122 ? firstLower - 32 : firstLower;
  const limit = haystack.length - nLen;
  outer: for (let i = fromIndex; i <= limit; i++) {
    const b = haystack[i]!;
    if (b !== firstLower && b !== firstUpper) continue;
    for (let j = 1; j < nLen; j++) {
      let c = haystack[i + j]!;
      if (c >= 65 && c <= 90) c += 32;
      if (c !== lowerNeedle.charCodeAt(j)) continue outer;
    }
    return i;
  }
  return -1;
}

function readAppendedBinaryBlock(
  vtkBuffer: Uint8Array,
  appendedDataStart: number,
  offset: number,
  dataType: string,
  isLittleEndian: boolean,
  headerSize: 4 | 8,
): Float32Array | Int32Array | null {
  const blockStart = appendedDataStart + offset;
  if (blockStart < 0 || blockStart + headerSize > vtkBuffer.length) return null;
  const dv = new DataView(vtkBuffer.buffer, vtkBuffer.byteOffset, vtkBuffer.byteLength);
  const declaredBytes =
    headerSize === 8 ? Number(dv.getBigUint64(blockStart, isLittleEndian)) : dv.getUint32(blockStart, isLittleEndian);
  const payloadStart = blockStart + headerSize;
  const availableBytes = vtkBuffer.length - payloadStart;
  const byteLength = Math.min(declaredBytes, availableBytes);
  const lowerType = dataType.toLowerCase();
  const isIntKind = lowerType === "int32" || lowerType === "uint32" || lowerType === "uint8";
  if (!Number.isFinite(byteLength) || byteLength <= 0) {
    return isIntKind ? new Int32Array(0) : new Float32Array(0);
  }

  if (lowerType === "int32") {
    const count = Math.floor(byteLength / 4);
    if (isLittleEndian && IS_LITTLE_ENDIAN_HOST) {
      if ((vtkBuffer.byteOffset + payloadStart) % 4 === 0) {
        return new Int32Array(vtkBuffer.buffer, vtkBuffer.byteOffset + payloadStart, count);
      }
      return new Int32Array(vtkBuffer.slice(payloadStart, payloadStart + count * 4).buffer);
    }
    const out = new Int32Array(count);
    for (let i = 0; i < count; i++) out[i] = dv.getInt32(payloadStart + i * 4, isLittleEndian);
    return out;
  }
  if (lowerType === "uint32") {
    const count = Math.floor(byteLength / 4);
    const out = new Int32Array(count);
    for (let i = 0; i < count; i++) out[i] = dv.getUint32(payloadStart + i * 4, isLittleEndian);
    return out;
  }
  if (lowerType === "uint8") {
    const out = new Int32Array(byteLength);
    for (let i = 0; i < byteLength; i++) out[i] = vtkBuffer[payloadStart + i]!;
    return out;
  }
  if (lowerType === "float64") {
    const count = Math.floor(byteLength / 8);
    const out = new Float32Array(count);
    for (let i = 0; i < count; i++) out[i] = dv.getFloat64(payloadStart + i * 8, isLittleEndian);
    return out;
  }

  // Float32 (default)
  const count = Math.floor(byteLength / 4);
  if (isLittleEndian && IS_LITTLE_ENDIAN_HOST) {
    if ((vtkBuffer.byteOffset + payloadStart) % 4 === 0) {
      return new Float32Array(vtkBuffer.buffer, vtkBuffer.byteOffset + payloadStart, count);
    }
    return new Float32Array(vtkBuffer.slice(payloadStart, payloadStart + count * 4).buffer);
  }
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = dv.getFloat32(payloadStart + i * 4, isLittleEndian);
  return out;
}

function decodeDataArrayValues(
  attrs: string,
  body: string | undefined,
  vtkBuffer: Uint8Array,
  appendedDataStart: number,
  isLittleEndian: boolean,
  headerSize: 4 | 8,
  forceInt = false,
): Float32Array | Int32Array | null {
  const typeMatch = /\btype=["']([^"']+)["']/i.exec(attrs);
  const dataType = typeMatch?.[1] ?? (forceInt ? "Int32" : "Float32");
  const formatMatch = /\bformat=["']([^"']+)["']/i.exec(attrs);
  const format = (formatMatch?.[1] ?? "ascii").toLowerCase();

  if (format === "appended" && appendedDataStart >= 0) {
    const offsetMatch = /\boffset=["'](\d+)["']/i.exec(attrs);
    if (!offsetMatch?.[1]) return null;
    const offset = Number.parseInt(offsetMatch[1], 10);
    if (!Number.isFinite(offset)) return null;
    return readAppendedBinaryBlock(vtkBuffer, appendedDataStart, offset, dataType, isLittleEndian, headerSize);
  }

  if (!body) return null;
  const lowerType = dataType.toLowerCase();
  if (forceInt || lowerType === "int32" || lowerType === "uint32" || lowerType === "uint8") {
    return parseAsciiInt32(body);
  }
  return parseAsciiFloat32(body);
}

function extractParsedDataArrays(
  headerText: string,
  sectionTag: "PointData" | "CellData",
  vtkBuffer: Uint8Array,
  appendedDataStart: number,
  isLittleEndian: boolean,
  headerSize: 4 | 8,
): ParsedVtkDataArray[] {
  const regex = new RegExp(`<${sectionTag}[^>]*>([\\s\\S]*?)<\\/${sectionTag}>`, "i");
  const block = regex.exec(headerText)?.[1];
  const dataArrays: ParsedVtkDataArray[] = [];
  if (!block) return dataArrays;

  DATA_ARRAY_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DATA_ARRAY_TAG_RE.exec(block)) !== null) {
    const attrs = m[1] ?? "";
    const body = m[2];
    const name = /\bName=["']([^"']+)["']/i.exec(attrs)?.[1] ?? "";
    const unit = /\bUnits?=["']([^"']+)["']/i.exec(attrs)?.[1];
    const compMatch = /\bNumberOfComponents=["'](\d+)["']/i.exec(attrs);
    const numComponents = compMatch ? Math.max(1, Number.parseInt(compMatch[1]!, 10)) : 1;
    const type = /\btype=["']([^"']+)["']/i.exec(attrs)?.[1] ?? "Float32";
    const values = decodeDataArrayValues(attrs, body, vtkBuffer, appendedDataStart, isLittleEndian, headerSize);
    if (!values || values.length === 0) continue;
    dataArrays.push({
      attrs,
      name,
      ...(unit ? { unit } : {}),
      numComponents,
      type,
      values,
    });
  }
  return dataArrays;
}

function findMatchingDataArray(dataArrays: ParsedVtkDataArray[], activeField?: string): ParsedVtkDataArray | undefined {
  const targetField = (activeField ?? "").toLowerCase().trim();
  if (!targetField) return dataArrays[0];
  return (
    dataArrays.find((a) => a.name.toLowerCase() === targetField) ??
    dataArrays.find(
      (a) =>
        a.name.length > 0 && (targetField.includes(a.name.toLowerCase()) || a.name.toLowerCase().includes(targetField)),
    )
  );
}

function inferVtkFieldUnit(scalarName: string): string | undefined {
  const lower = scalarName.toLowerCase();
  if (!lower || lower === "field") return undefined;
  if (lower.includes("stress") || lower.includes("mises")) return "MPa";
  if (lower.includes("disp") || lower.includes("modeshape")) return "mm";
  if (lower.includes("velocity")) return "m/s";
  if (lower.includes("pressurecoefficient") || lower === "cp") return "Cp";
  if (lower.includes("pressure")) return "Pa";
  if (lower.includes("temp")) return "K";
  if (lower.includes("strainenergy")) return "kJ/m³";
  if (lower.includes("strain")) return "µε";
  if (lower.includes("flux")) return "W/m²";
  if (lower.includes("mach")) return "Mach";
  if (lower.includes("vorticity")) return "1/s";
  if (lower.includes("safetyfactor")) return "×";
  return undefined;
}

interface ExtractedVtkMesh {
  triIndices: number[];
  triCellIndices: number[];
  tetIndices: number[];
  numCells: number;
}

function extractMeshFromVtkHeader(
  headerText: string,
  numPoints: number,
  vtkBuffer: Uint8Array,
  appendedDataStart: number,
  isLittleEndian: boolean,
  headerSize: 4 | 8,
): ExtractedVtkMesh {
  const polysBlock = /<Polys>([\s\S]*?)<\/Polys>/i.exec(headerText)?.[1];
  const cellsBlock = /<Cells>([\s\S]*?)<\/Cells>/i.exec(headerText)?.[1];
  const polysOrCellsBlock = polysBlock ?? cellsBlock ?? headerText;

  let connVals: Int32Array | null = null;
  let offsetsVals: Int32Array | null = null;
  let typesVals: Int32Array | null = null;

  DATA_ARRAY_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = DATA_ARRAY_TAG_RE.exec(polysOrCellsBlock)) !== null) {
    const attrs = m[1] ?? "";
    const name = /\bName=["']([^"']+)["']/i.exec(attrs)?.[1]?.toLowerCase();
    if (name !== "connectivity" && name !== "offsets" && name !== "types") continue;
    const arr = decodeDataArrayValues(attrs, m[2], vtkBuffer, appendedDataStart, isLittleEndian, headerSize, true);
    if (!arr) continue;
    const intArr = arr instanceof Int32Array ? arr : Int32Array.from(arr);
    if (name === "connectivity") connVals = intArr;
    else if (name === "offsets") offsetsVals = intArr;
    else if (name === "types") typesVals = intArr;
  }

  const triIndices: number[] = [];
  const triCellIndices: number[] = [];
  const tetIndices: number[] = [];
  let numCells = 0;

  if (connVals && offsetsVals && connVals.length > 0 && offsetsVals.length > 0) {
    const connectivity = connVals;
    const offsets = offsetsVals;
    const types = typesVals && typesVals.length > 0 ? typesVals : null;

    if (types && types.length > 0) {
      const volumeFaces = new Map<string, { corners: number[]; count: number; cellIdx: number }>();
      const addVolumeFace = (corners: number[], cellIdx: number) => {
        const key = [...corners].sort((a, b) => a - b).join(",");
        const existing = volumeFaces.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          volumeFaces.set(key, { corners, count: 1, cellIdx });
        }
      };

      const cellCount = Math.min(offsets.length, types.length);
      numCells = cellCount;
      let prevOffset = 0;
      for (let c = 0; c < cellCount; c++) {
        const endOffset = offsets[c]!;
        const cellType = types[c]!;
        const start = prevOffset;
        prevOffset = Number.isFinite(endOffset) ? endOffset : prevOffset;
        if (!Number.isFinite(endOffset) || !Number.isFinite(cellType)) continue;

        const cellSize = endOffset - start;
        if (cellSize < 3 || start < 0 || endOffset > connectivity.length) continue;

        if ((cellType === 5 || cellType === 22) && cellSize >= 3) {
          // VTK_TRIANGLE (5) / VTK_QUADRATIC_TRIANGLE (22)
          triIndices.push(connectivity[start]!, connectivity[start + 1]!, connectivity[start + 2]!);
          triCellIndices.push(c);
        } else if ((cellType === 9 || cellType === 23) && cellSize >= 4) {
          // VTK_QUAD (9) / VTK_QUADRATIC_QUAD (23)
          const v0 = connectivity[start]!;
          const v1 = connectivity[start + 1]!;
          const v2 = connectivity[start + 2]!;
          const v3 = connectivity[start + 3]!;
          triIndices.push(v0, v1, v2, v0, v2, v3);
          triCellIndices.push(c, c);
        } else if ((cellType === 10 || cellType === 24) && cellSize >= 4) {
          // VTK_TETRA (10) / VTK_QUADRATIC_TETRA (24)
          const a = connectivity[start]!;
          const b = connectivity[start + 1]!;
          const cc = connectivity[start + 2]!;
          const d = connectivity[start + 3]!;
          tetIndices.push(a, b, cc, d);
          addVolumeFace([a, cc, b], c);
          addVolumeFace([a, b, d], c);
          addVolumeFace([b, cc, d], c);
          addVolumeFace([a, d, cc], c);
        } else if ((cellType === 12 || cellType === 25) && cellSize >= 8) {
          // VTK_HEXAHEDRON (12) / VTK_QUADRATIC_HEXAHEDRON (25) — 6 quad faces
          const v0 = connectivity[start]!;
          const v1 = connectivity[start + 1]!;
          const v2 = connectivity[start + 2]!;
          const v3 = connectivity[start + 3]!;
          const v4 = connectivity[start + 4]!;
          const v5 = connectivity[start + 5]!;
          const v6 = connectivity[start + 6]!;
          const v7 = connectivity[start + 7]!;
          addVolumeFace([v0, v3, v2, v1], c);
          addVolumeFace([v4, v5, v6, v7], c);
          addVolumeFace([v0, v1, v5, v4], c);
          addVolumeFace([v1, v2, v6, v5], c);
          addVolumeFace([v2, v3, v7, v6], c);
          addVolumeFace([v3, v0, v4, v7], c);
        } else if ((cellType === 13 || cellType === 26) && cellSize >= 6) {
          // VTK_WEDGE (13) / VTK_QUADRATIC_WEDGE (26)
          const v0 = connectivity[start]!;
          const v1 = connectivity[start + 1]!;
          const v2 = connectivity[start + 2]!;
          const v3 = connectivity[start + 3]!;
          const v4 = connectivity[start + 4]!;
          const v5 = connectivity[start + 5]!;
          addVolumeFace([v0, v2, v1], c);
          addVolumeFace([v3, v4, v5], c);
          addVolumeFace([v0, v1, v4, v3], c);
          addVolumeFace([v1, v2, v5, v4], c);
          addVolumeFace([v2, v0, v3, v5], c);
        } else if ((cellType === 14 || cellType === 27) && cellSize >= 5) {
          // VTK_PYRAMID (14) / VTK_QUADRATIC_PYRAMID (27)
          const v0 = connectivity[start]!;
          const v1 = connectivity[start + 1]!;
          const v2 = connectivity[start + 2]!;
          const v3 = connectivity[start + 3]!;
          const v4 = connectivity[start + 4]!;
          addVolumeFace([v0, v3, v2, v1], c);
          addVolumeFace([v0, v1, v4], c);
          addVolumeFace([v1, v2, v4], c);
          addVolumeFace([v2, v3, v4], c);
          addVolumeFace([v3, v0, v4], c);
        } else {
          // Surface polygon fan fallback
          const v0 = connectivity[start]!;
          for (let k = 1; k + 1 < cellSize; k++) {
            triIndices.push(v0, connectivity[start + k]!, connectivity[start + k + 1]!);
            triCellIndices.push(c);
          }
        }
      }

      for (const { corners, count, cellIdx } of volumeFaces.values()) {
        if (count !== 1) continue;
        if (corners.length === 3) {
          triIndices.push(corners[0]!, corners[1]!, corners[2]!);
          triCellIndices.push(cellIdx);
        } else if (corners.length === 4) {
          triIndices.push(corners[0]!, corners[1]!, corners[2]!, corners[0]!, corners[2]!, corners[3]!);
          triCellIndices.push(cellIdx, cellIdx);
        }
      }
    } else {
      numCells = offsets.length;
      let prevOffset = 0;
      for (let c = 0; c < offsets.length; c++) {
        const endOffset = offsets[c]!;
        if (!Number.isFinite(endOffset)) continue;
        const polyVerts = connectivity.subarray(prevOffset, endOffset);
        prevOffset = endOffset;
        if (polyVerts.length >= 3) {
          const v0 = polyVerts[0]!;
          for (let k = 1; k + 1 < polyVerts.length; k++) {
            triIndices.push(v0, polyVerts[k]!, polyVerts[k + 1]!);
            triCellIndices.push(c);
          }
        }
      }
    }
  } else {
    // Fallback for unindexed triangle soup in <Points>
    const triCount = Math.floor(numPoints / 3);
    numCells = triCount;
    for (let i = 0; i < triCount * 3; i++) {
      triIndices.push(i);
    }
    for (let c = 0; c < triCount; c++) {
      triCellIndices.push(c);
    }
  }

  return { triIndices, triCellIndices, tetIndices, numCells };
}

/**
 * Decodes and caches a VTK XML PolyData/UnstructuredGrid buffer (supporting both
 * `<AppendedData encoding="raw">` binary payloads and `format="ascii"` fallback)
 * at most once per `Uint8Array` identity via a `WeakMap`.
 */
export function parseVtkBufferCached(vtkBuffer: Uint8Array): ParsedVtkBuffer {
  const existing = parsedVtkBufferCache.get(vtkBuffer);
  if (existing) return existing;

  const appendedIdx = indexOfAsciiBytesIgnoreCase(vtkBuffer, "<appendeddata");
  let appendedDataStart = -1;
  let headerText: string;
  if (appendedIdx >= 0) {
    headerText = VTK_DECODER.decode(vtkBuffer.subarray(0, appendedIdx));
    const tagEnd = vtkBuffer.indexOf(0x3e, appendedIdx); // '>'
    if (tagEnd >= 0) {
      const appendedTagText = VTK_DECODER.decode(vtkBuffer.subarray(appendedIdx, tagEnd + 1));
      if (!/encoding=["']base64["']/i.test(appendedTagText)) {
        let p = tagEnd + 1;
        while (p < vtkBuffer.length) {
          const b = vtkBuffer[p]!;
          if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d) {
            p++;
            continue;
          }
          break;
        }
        if (p < vtkBuffer.length && vtkBuffer[p] === 0x5f) {
          appendedDataStart = p + 1;
        }
      }
    }
  } else {
    headerText = VTK_DECODER.decode(vtkBuffer);
  }

  const isValidVtk =
    headerText.includes("<VTKFile") || headerText.includes("<PolyData") || headerText.includes("<UnstructuredGrid");
  if (!isValidVtk) {
    const invalid: ParsedVtkBuffer = {
      isValidVtk: false,
      points: null,
      numPoints: 0,
      pointData: [],
      cellData: [],
      mesh: { triIndices: [], triCellIndices: [], tetIndices: [], numCells: 0 },
    };
    parsedVtkBufferCache.set(vtkBuffer, invalid);
    return invalid;
  }

  const isLittleEndian = !/\bbyte_order=["']BigEndian["']/i.test(headerText);
  const headerSize: 4 | 8 = /\bheader_type=["']UInt64["']/i.test(headerText) ? 8 : 4;

  let points: Float32Array | null = null;
  const pointsBlock = /<Points>([\s\S]*?)<\/Points>/i.exec(headerText)?.[1];
  if (pointsBlock) {
    DATA_ARRAY_TAG_RE.lastIndex = 0;
    const pm = DATA_ARRAY_TAG_RE.exec(pointsBlock);
    if (pm) {
      const vals = decodeDataArrayValues(pm[1] ?? "", pm[2], vtkBuffer, appendedDataStart, isLittleEndian, headerSize);
      if (vals && vals.length > 0) {
        points = vals instanceof Float32Array ? vals : new Float32Array(vals);
      }
    }
  }

  const numPoints = points ? Math.floor(points.length / 3) : 0;
  const mesh =
    numPoints > 0
      ? extractMeshFromVtkHeader(headerText, numPoints, vtkBuffer, appendedDataStart, isLittleEndian, headerSize)
      : { triIndices: [], triCellIndices: [], tetIndices: [], numCells: 0 };
  const pointData = extractParsedDataArrays(
    headerText,
    "PointData",
    vtkBuffer,
    appendedDataStart,
    isLittleEndian,
    headerSize,
  );
  const cellData = extractParsedDataArrays(
    headerText,
    "CellData",
    vtkBuffer,
    appendedDataStart,
    isLittleEndian,
    headerSize,
  );

  const parsed: ParsedVtkBuffer = {
    isValidVtk: true,
    points,
    numPoints,
    pointData,
    cellData,
    mesh,
  };
  parsedVtkBufferCache.set(vtkBuffer, parsed);
  return parsed;
}

/**
 * Converts a VTK XML buffer (either `<AppendedData encoding="raw">` binary or ASCII)
 * into an ASCII VTK XML PolyData string for legacy string-only consumers or text export.
 */
export function vtkBufferToAsciiXml(vtkBuffer: Uint8Array): string {
  if (indexOfAsciiBytesIgnoreCase(vtkBuffer, "<appendeddata") < 0) {
    return VTK_DECODER.decode(vtkBuffer);
  }
  const parsed = parseVtkBufferCached(vtkBuffer);
  if (!parsed.isValidVtk || !parsed.points || parsed.numPoints === 0) {
    return VTK_DECODER.decode(vtkBuffer);
  }
  const triCount = Math.floor(parsed.mesh.triIndices.length / 3);
  const offsets: number[] = new Array(triCount);
  for (let i = 0; i < triCount; i++) {
    offsets[i] = (i + 1) * 3;
  }
  const formatArray = (arr: ArrayLike<number>): string => {
    const parts = new Array<string>(arr.length);
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i]!;
      parts[i] = Number.isFinite(v) ? String(v) : "0";
    }
    return parts.join(" ");
  };
  const pointDataXml = parsed.pointData
    .map((da) => {
      const name = da.name || "Scalar";
      return `        <DataArray type="Float32" Name="${name}" NumberOfComponents="${da.numComponents}" format="ascii">${formatArray(da.values)}</DataArray>`;
    })
    .join("\n");
  const cellDataXml =
    parsed.cellData.length > 0
      ? `\n      <CellData>\n${parsed.cellData
          .map((da) => {
            const name = da.name || "CellScalar";
            return `        <DataArray type="Float32" Name="${name}" NumberOfComponents="${da.numComponents}" format="ascii">${formatArray(da.values)}</DataArray>`;
          })
          .join("\n")}\n      </CellData>`
      : "";
  const defaultScalar = parsed.pointData[0]?.name || "Velocity";
  return `<?xml version="1.0"?>
<VTKFile type="PolyData" version="0.1" byte_order="LittleEndian">
  <PolyData>
    <Piece NumberOfPoints="${parsed.numPoints}" NumberOfVerts="0" NumberOfLines="0" NumberOfStrips="0" NumberOfPolys="${triCount}">
      <PointData Scalars="${defaultScalar}">
${pointDataXml}
      </PointData>${cellDataXml}
      <Points>
        <DataArray type="Float32" NumberOfComponents="3" format="ascii">${formatArray(parsed.points)}</DataArray>
      </Points>
      <Polys>
        <DataArray type="Int32" Name="connectivity" format="ascii">${parsed.mesh.triIndices.join(" ")}</DataArray>
        <DataArray type="Int32" Name="offsets" format="ascii">${offsets.join(" ")}</DataArray>
      </Polys>
    </Piece>
  </PolyData>
</VTKFile>`;
}

/**
 * Quantizes normalized scalar t in [0, 1] into N >= 2 discrete stepped bands.
 * Returns continuous clamped t when contourBands < 2 or omitted.
 */
export function quantizeContourBand(t: number, contourBands?: number): number {
  const clamped = Math.min(1, Math.max(0, Number.isFinite(t) ? t : 0));
  if (!contourBands || !Number.isFinite(contourBands) || contourBands < 2) {
    return clamped;
  }
  const n = Math.floor(contourBands);
  const bandIdx = Math.min(n - 1, Math.floor(clamped * n));
  return bandIdx / Math.max(1, n - 1);
}

export interface ClipTrianglesInput {
  /** Flat triangle vertex positions [x0,y0,z0, x1,y1,z1, x2,y2,z2, ...] (length = 9 * triCount) */
  positions: ArrayLike<number>;
  /** Optional flat triangle vertex normals (length = 9 * triCount) */
  normals?: ArrayLike<number> | null;
  /** Optional per-vertex scalar values (length = 3 * triCount) */
  scalars?: ArrayLike<number> | null;
  /** Optional base (undeformed) positions (length = 9 * triCount) */
  basePositions?: ArrayLike<number> | null;
  /** Optional displacement vectors (length = 9 * triCount) */
  displacements?: ArrayLike<number> | null;
  /** Axis index: 0 = x, 1 = y, 2 = z */
  sliceAxis: 0 | 1 | 2;
  /** Slab lower bound */
  minBound: number;
  /** Slab upper bound */
  maxBound: number;
}

export interface ClipTrianglesResult {
  positions: Float32Array;
  normals: Float32Array | null;
  scalars: Float32Array | null;
  basePositions: Float32Array | null;
  displacements: Float32Array | null;
  triangleCount: number;
}

interface ClipVertex {
  x: number;
  y: number;
  z: number;
  nx: number;
  ny: number;
  nz: number;
  s: number;
  bx: number;
  by: number;
  bz: number;
  dx: number;
  dy: number;
  dz: number;
}

function clipPolyAgainstHalfSpace(
  poly: ClipVertex[],
  sliceAxis: 0 | 1 | 2,
  planeCoord: number,
  keepGreater: boolean,
  hasNormals: boolean,
  hasScalars: boolean,
  hasDisp: boolean,
): ClipVertex[] {
  if (poly.length < 3) return [];
  const getCoord = (v: ClipVertex) => (sliceAxis === 0 ? v.x : sliceAxis === 1 ? v.y : v.z);
  const isInside = (c: number) => (keepGreater ? c >= planeCoord : c <= planeCoord);

  const interpVert = (a: ClipVertex, b: ClipVertex, t: number): ClipVertex => {
    let nx = 0,
      ny = 0,
      nz = 0;
    if (hasNormals) {
      nx = a.nx + (b.nx - a.nx) * t;
      ny = a.ny + (b.ny - a.ny) * t;
      nz = a.nz + (b.nz - a.nz) * t;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-12) {
        nx /= len;
        ny /= len;
        nz /= len;
      }
    }
    const s =
      hasScalars && Number.isFinite(a.s) && Number.isFinite(b.s)
        ? a.s + (b.s - a.s) * t
        : Number.isFinite(a.s) && t === 0
          ? a.s
          : Number.isFinite(b.s) && t === 1
            ? b.s
            : NaN;
    return {
      x: a.x + (b.x - a.x) * t,
      y: a.y + (b.y - a.y) * t,
      z: a.z + (b.z - a.z) * t,
      nx,
      ny,
      nz,
      s,
      bx: hasDisp ? a.bx + (b.bx - a.bx) * t : 0,
      by: hasDisp ? a.by + (b.by - a.by) * t : 0,
      bz: hasDisp ? a.bz + (b.bz - a.bz) * t : 0,
      dx: hasDisp ? a.dx + (b.dx - a.dx) * t : 0,
      dy: hasDisp ? a.dy + (b.dy - a.dy) * t : 0,
      dz: hasDisp ? a.dz + (b.dz - a.dz) * t : 0,
    };
  };

  const out: ClipVertex[] = [];
  const pushUnique = (v: ClipVertex) => {
    if (out.length > 0) {
      const prev = out[out.length - 1]!;
      const d2 = (v.x - prev.x) ** 2 + (v.y - prev.y) ** 2 + (v.z - prev.z) ** 2;
      if (d2 <= 1e-18) return;
    }
    out.push(v);
  };

  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    const ca = getCoord(a);
    const cb = getCoord(b);
    const inA = isInside(ca);
    const inB = isInside(cb);

    if (inA && inB) {
      pushUnique(b);
    } else if (inA && !inB) {
      const denom = cb - ca;
      const t = Math.abs(denom) < 1e-12 ? 0 : Math.min(1, Math.max(0, (planeCoord - ca) / denom));
      pushUnique(interpVert(a, b, t));
    } else if (!inA && inB) {
      const denom = cb - ca;
      const t = Math.abs(denom) < 1e-12 ? 1 : Math.min(1, Math.max(0, (planeCoord - ca) / denom));
      pushUnique(interpVert(a, b, t));
      pushUnique(b);
    }
  }

  if (out.length > 1) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    const d2 = (first.x - last.x) ** 2 + (first.y - last.y) ** 2 + (first.z - last.z) ** 2;
    if (d2 <= 1e-18) out.pop();
  }

  return out;
}

/**
 * Performs exact Sutherland-Hodgman triangle-plane clipping against the slab
 * `[minBound, maxBound]` along `sliceAxis`, splitting straddling triangles into
 * 1 or 2 sub-triangles with linearly interpolated coordinates, normals, scalars,
 * and displacements.
 */
export function clipTrianglesBySlab(input: ClipTrianglesInput): ClipTrianglesResult {
  const { positions, normals, scalars, basePositions, displacements, sliceAxis, minBound, maxBound } = input;
  const hasNormals = Boolean(normals && normals.length >= positions.length);
  const hasScalars = Boolean(scalars && scalars.length >= Math.floor(positions.length / 3));
  const hasDisp = Boolean(
    basePositions &&
    displacements &&
    basePositions.length >= positions.length &&
    displacements.length >= positions.length,
  );

  const triCount = Math.floor(positions.length / 9);
  const outPos: number[] = [];
  const outNorm: number[] = [];
  const outScalars: number[] = [];
  const outBase: number[] = [];
  const outDisp: number[] = [];

  const emitVertex = (v: ClipVertex) => {
    outPos.push(v.x, v.y, v.z);
    if (hasNormals) outNorm.push(v.nx, v.ny, v.nz);
    if (hasScalars) outScalars.push(v.s);
    if (hasDisp) {
      outBase.push(v.bx, v.by, v.bz);
      outDisp.push(v.dx, v.dy, v.dz);
    }
  };

  const makeVertex = (vIdx: number): ClipVertex => {
    const pOff = vIdx * 3;
    return {
      x: positions[pOff] ?? 0,
      y: positions[pOff + 1] ?? 0,
      z: positions[pOff + 2] ?? 0,
      nx: hasNormals ? (normals![pOff] ?? 0) : 0,
      ny: hasNormals ? (normals![pOff + 1] ?? 0) : 0,
      nz: hasNormals ? (normals![pOff + 2] ?? 0) : 0,
      s: hasScalars ? (scalars![vIdx] ?? NaN) : NaN,
      bx: hasDisp ? (basePositions![pOff] ?? 0) : 0,
      by: hasDisp ? (basePositions![pOff + 1] ?? 0) : 0,
      bz: hasDisp ? (basePositions![pOff + 2] ?? 0) : 0,
      dx: hasDisp ? (displacements![pOff] ?? 0) : 0,
      dy: hasDisp ? (displacements![pOff + 1] ?? 0) : 0,
      dz: hasDisp ? (displacements![pOff + 2] ?? 0) : 0,
    };
  };

  const getAxisCoord = (vIdx: number) => positions[vIdx * 3 + sliceAxis] ?? 0;

  for (let t = 0; t < triCount; t++) {
    const v0Idx = t * 3;
    const v1Idx = v0Idx + 1;
    const v2Idx = v0Idx + 2;
    const c0 = getAxisCoord(v0Idx);
    const c1 = getAxisCoord(v1Idx);
    const c2 = getAxisCoord(v2Idx);
    const triMin = Math.min(c0, c1, c2);
    const triMax = Math.max(c0, c1, c2);

    if (triMax < minBound || triMin > maxBound) continue;

    if (triMin >= minBound && triMax <= maxBound) {
      emitVertex(makeVertex(v0Idx));
      emitVertex(makeVertex(v1Idx));
      emitVertex(makeVertex(v2Idx));
      continue;
    }

    let poly: ClipVertex[] = [makeVertex(v0Idx), makeVertex(v1Idx), makeVertex(v2Idx)];
    if (triMin < minBound) {
      poly = clipPolyAgainstHalfSpace(poly, sliceAxis, minBound, true, hasNormals, hasScalars, hasDisp);
    }
    if (poly.length >= 3 && triMax > maxBound) {
      poly = clipPolyAgainstHalfSpace(poly, sliceAxis, maxBound, false, hasNormals, hasScalars, hasDisp);
    }
    if (poly.length < 3) continue;

    const anchor = poly[0]!;
    for (let k = 1; k + 1 < poly.length; k++) {
      const vb = poly[k]!;
      const vc = poly[k + 1]!;
      const e1x = vb.x - anchor.x,
        e1y = vb.y - anchor.y,
        e1z = vb.z - anchor.z;
      const e2x = vc.x - anchor.x,
        e2y = vc.y - anchor.y,
        e2z = vc.z - anchor.z;
      const cx = e1y * e2z - e1z * e2y;
      const cy = e1z * e2x - e1x * e2z;
      const cz = e1x * e2y - e1y * e2x;
      if (cx * cx + cy * cy + cz * cz <= 1e-24) continue;
      emitVertex(anchor);
      emitVertex(vb);
      emitVertex(vc);
    }
  }

  return {
    positions: new Float32Array(outPos),
    normals: hasNormals ? new Float32Array(outNorm) : null,
    scalars: hasScalars ? new Float32Array(outScalars) : null,
    basePositions: hasDisp ? new Float32Array(outBase) : null,
    displacements: hasDisp ? new Float32Array(outDisp) : null,
    triangleCount: Math.floor(outPos.length / 9),
  };
}

export interface IsoSurfaceExtractionResult {
  positions: Float32Array;
  normals: Float32Array;
  scalars: Float32Array;
  scalarNorms: Float32Array;
  colors: Float32Array;
  triangleCount: number;
}

export interface TriangleIsoSurfaceResult extends IsoSurfaceExtractionResult {
  contourPositions: Float32Array;
  segmentCount: number;
}

export interface IsoSurfaceOptions {
  colormap?: VtkColormapId | undefined;
  effMin?: number | undefined;
  effMax?: number | undefined;
  logScale?: boolean | undefined;
  contourBands?: number | undefined;
}

/**
 * Marching Tetrahedra iso-surface extractor for volumetric VTK_TETRA (type 10) grids.
 * Generates properly interpolated and consistently oriented iso-surface triangles at `threshold`.
 */
export function extractTetIsoSurface(
  coords: ArrayLike<number>,
  tetIndices: ArrayLike<number>,
  pointScalars: ArrayLike<number>,
  threshold: number,
  options: IsoSurfaceOptions = {},
): IsoSurfaceExtractionResult {
  const colormap = options.colormap ?? "turbo";
  const effMin = options.effMin ?? 0;
  const effMax = options.effMax ?? 1;
  const logScale = options.logScale ?? false;
  const contourBands = options.contourBands ?? 0;

  const isoPos: number[] = [];
  const isoNorm: number[] = [];
  const isoScalars: number[] = [];
  const isoNorms: number[] = [];
  const isoCol: number[] = [];

  const numPoints = Math.floor(coords.length / 3);
  const normT = normalizeScalarValue(threshold, effMin, effMax, logScale);
  const qNormT = quantizeContourBand(normT, contourBands);
  const [cr, cg, cb] = sampleScientificColormap(qNormT, colormap);

  const interpEdge = (ia: number, ib: number, va: number, vb: number): [number, number, number] => {
    const denom = vb - va;
    const t = Math.abs(denom) < 1e-12 ? 0.5 : Math.min(1, Math.max(0, (threshold - va) / denom));
    return [
      (coords[ia * 3] ?? 0) + ((coords[ib * 3] ?? 0) - (coords[ia * 3] ?? 0)) * t,
      (coords[ia * 3 + 1] ?? 0) + ((coords[ib * 3 + 1] ?? 0) - (coords[ia * 3 + 1] ?? 0)) * t,
      (coords[ia * 3 + 2] ?? 0) + ((coords[ib * 3 + 2] ?? 0) - (coords[ia * 3 + 2] ?? 0)) * t,
    ];
  };

  const emitTri = (
    pA: [number, number, number],
    pB: [number, number, number],
    pC: [number, number, number],
    gradDir: [number, number, number],
  ) => {
    const e1x = pB[0] - pA[0],
      e1y = pB[1] - pA[1],
      e1z = pB[2] - pA[2];
    const e2x = pC[0] - pA[0],
      e2y = pC[1] - pA[1],
      e2z = pC[2] - pA[2];
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const lenSq = nx * nx + ny * ny + nz * nz;
    if (lenSq <= 1e-24) return;
    const dot = nx * gradDir[0] + ny * gradDir[1] + nz * gradDir[2];
    let triB = pB;
    let triC = pC;
    if (dot < 0) {
      triB = pC;
      triC = pB;
      nx = -nx;
      ny = -ny;
      nz = -nz;
    }
    const invLen = 1 / Math.sqrt(lenSq);
    nx *= invLen;
    ny *= invLen;
    nz *= invLen;

    isoPos.push(pA[0], pA[1], pA[2], triB[0], triB[1], triB[2], triC[0], triC[1], triC[2]);
    isoNorm.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    isoScalars.push(threshold, threshold, threshold);
    isoNorms.push(normT, normT, normT);
    isoCol.push(cr, cg, cb, cr, cg, cb, cr, cg, cb);
  };

  for (let t = 0; t + 3 < tetIndices.length; t += 4) {
    const idx = [tetIndices[t]!, tetIndices[t + 1]!, tetIndices[t + 2]!, tetIndices[t + 3]!];
    if (idx.some((v) => v < 0 || v >= numPoints)) continue;
    const val = [pointScalars[idx[0]!]!, pointScalars[idx[1]!]!, pointScalars[idx[2]!]!, pointScalars[idx[3]!]!];
    if (!val.every(Number.isFinite)) continue;

    const mask =
      (val[0]! >= threshold ? 1 : 0) |
      (val[1]! >= threshold ? 2 : 0) |
      (val[2]! >= threshold ? 4 : 0) |
      (val[3]! >= threshold ? 8 : 0);
    if (mask === 0 || mask === 15) continue;

    let inX = 0,
      inY = 0,
      inZ = 0,
      inCnt = 0;
    let outX = 0,
      outY = 0,
      outZ = 0,
      outCnt = 0;
    for (let k = 0; k < 4; k++) {
      const vi = idx[k]!;
      const px = coords[vi * 3] ?? 0;
      const py = coords[vi * 3 + 1] ?? 0;
      const pz = coords[vi * 3 + 2] ?? 0;
      if ((mask & (1 << k)) !== 0) {
        inX += px;
        inY += py;
        inZ += pz;
        inCnt++;
      } else {
        outX += px;
        outY += py;
        outZ += pz;
        outCnt++;
      }
    }
    const gradDir: [number, number, number] = [
      inX / Math.max(1, inCnt) - outX / Math.max(1, outCnt),
      inY / Math.max(1, inCnt) - outY / Math.max(1, outCnt),
      inZ / Math.max(1, inCnt) - outZ / Math.max(1, outCnt),
    ];

    const edge = (a: number, b: number) => interpEdge(idx[a]!, idx[b]!, val[a]!, val[b]!);

    switch (mask) {
      case 1:
      case 14:
        emitTri(edge(0, 1), edge(0, 2), edge(0, 3), gradDir);
        break;
      case 2:
      case 13:
        emitTri(edge(1, 0), edge(1, 2), edge(1, 3), gradDir);
        break;
      case 4:
      case 11:
        emitTri(edge(2, 0), edge(2, 1), edge(2, 3), gradDir);
        break;
      case 8:
      case 7:
        emitTri(edge(3, 0), edge(3, 1), edge(3, 2), gradDir);
        break;
      case 3:
      case 12: {
        const p02 = edge(0, 2);
        const p03 = edge(0, 3);
        const p13 = edge(1, 3);
        const p12 = edge(1, 2);
        emitTri(p02, p03, p13, gradDir);
        emitTri(p02, p13, p12, gradDir);
        break;
      }
      case 5:
      case 10: {
        const p01 = edge(0, 1);
        const p03 = edge(0, 3);
        const p23 = edge(2, 3);
        const p21 = edge(2, 1);
        emitTri(p01, p03, p23, gradDir);
        emitTri(p01, p23, p21, gradDir);
        break;
      }
      case 6:
      case 9: {
        const p10 = edge(1, 0);
        const p13 = edge(1, 3);
        const p23 = edge(2, 3);
        const p20 = edge(2, 0);
        emitTri(p10, p13, p23, gradDir);
        emitTri(p10, p23, p20, gradDir);
        break;
      }
    }
  }

  return {
    positions: new Float32Array(isoPos),
    normals: new Float32Array(isoNorm),
    scalars: new Float32Array(isoScalars),
    scalarNorms: new Float32Array(isoNorms),
    colors: new Float32Array(isoCol),
    triangleCount: Math.floor(isoPos.length / 9),
  };
}

/**
 * Marching Triangles iso-surface & iso-contour extractor for surface-only PolyData meshes.
 * Splits straddling triangles along the exact `scalar = threshold` contour line instead of
 * emitting unsplit whole triangles.
 */
export function extractTriangleIsoSurface(
  coords: ArrayLike<number>,
  triIndices: ArrayLike<number>,
  pointScalars: ArrayLike<number>,
  threshold: number,
  options: IsoSurfaceOptions = {},
): TriangleIsoSurfaceResult {
  const colormap = options.colormap ?? "turbo";
  const effMin = options.effMin ?? 0;
  const effMax = options.effMax ?? 1;
  const logScale = options.logScale ?? false;
  const contourBands = options.contourBands ?? 0;

  const isoPos: number[] = [];
  const isoNorm: number[] = [];
  const isoScalars: number[] = [];
  const isoNorms: number[] = [];
  const isoCol: number[] = [];
  const contourPts: number[] = [];

  const numPoints = Math.floor(coords.length / 3);

  const pushVert = (px: number, py: number, pz: number, s: number, nx: number, ny: number, nz: number) => {
    isoPos.push(px, py, pz);
    isoNorm.push(nx, ny, nz);
    isoScalars.push(s);
    const normT = normalizeScalarValue(s, effMin, effMax, logScale);
    isoNorms.push(normT);
    const [r, g, b] = sampleScientificColormap(quantizeContourBand(normT, contourBands), colormap);
    isoCol.push(r, g, b);
  };

  const emitTri = (
    pA: [number, number, number],
    sA: number,
    pB: [number, number, number],
    sB: number,
    pC: [number, number, number],
    sC: number,
  ) => {
    const e1x = pB[0] - pA[0],
      e1y = pB[1] - pA[1],
      e1z = pB[2] - pA[2];
    const e2x = pC[0] - pA[0],
      e2y = pC[1] - pA[1],
      e2z = pC[2] - pA[2];
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const lenSq = nx * nx + ny * ny + nz * nz;
    if (lenSq <= 1e-24) return;
    const invLen = 1 / Math.sqrt(lenSq);
    nx *= invLen;
    ny *= invLen;
    nz *= invLen;
    pushVert(pA[0], pA[1], pA[2], sA, nx, ny, nz);
    pushVert(pB[0], pB[1], pB[2], sB, nx, ny, nz);
    pushVert(pC[0], pC[1], pC[2], sC, nx, ny, nz);
  };

  const interpPos = (
    pA: [number, number, number],
    vA: number,
    pB: [number, number, number],
    vB: number,
  ): [number, number, number] => {
    const denom = vB - vA;
    const t = Math.abs(denom) < 1e-12 ? 0.5 : Math.min(1, Math.max(0, (threshold - vA) / denom));
    return [pA[0] + (pB[0] - pA[0]) * t, pA[1] + (pB[1] - pA[1]) * t, pA[2] + (pB[2] - pA[2]) * t];
  };

  for (let t = 0; t + 2 < triIndices.length; t += 3) {
    const i0 = triIndices[t]!;
    const i1 = triIndices[t + 1]!;
    const i2 = triIndices[t + 2]!;
    if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= numPoints || i1 >= numPoints || i2 >= numPoints) continue;
    const v0 = pointScalars[i0]!;
    const v1 = pointScalars[i1]!;
    const v2 = pointScalars[i2]!;
    if (!Number.isFinite(v0) || !Number.isFinite(v1) || !Number.isFinite(v2)) continue;

    const p0: [number, number, number] = [coords[i0 * 3] ?? 0, coords[i0 * 3 + 1] ?? 0, coords[i0 * 3 + 2] ?? 0];
    const p1: [number, number, number] = [coords[i1 * 3] ?? 0, coords[i1 * 3 + 1] ?? 0, coords[i1 * 3 + 2] ?? 0];
    const p2: [number, number, number] = [coords[i2 * 3] ?? 0, coords[i2 * 3 + 1] ?? 0, coords[i2 * 3 + 2] ?? 0];

    const a0 = v0 >= threshold;
    const a1 = v1 >= threshold;
    const a2 = v2 >= threshold;
    const aboveCount = (a0 ? 1 : 0) + (a1 ? 1 : 0) + (a2 ? 1 : 0);

    if (aboveCount === 0) continue;
    if (aboveCount === 3) {
      emitTri(p0, v0, p1, v1, p2, v2);
      continue;
    }

    // Rotate triangle vertices so the isolated vertex (or pair) is ordered cleanly
    const verts: Array<{ p: [number, number, number]; v: number; above: boolean }> = [
      { p: p0, v: v0, above: a0 },
      { p: p1, v: v1, above: a1 },
      { p: p2, v: v2, above: a2 },
    ];

    if (aboveCount === 1) {
      const idx = a0 ? 0 : a1 ? 1 : 2;
      const A = verts[idx]!;
      const B = verts[(idx + 1) % 3]!;
      const C = verts[(idx + 2) % 3]!;
      const pAB = interpPos(A.p, A.v, B.p, B.v);
      const pAC = interpPos(A.p, A.v, C.p, C.v);
      emitTri(A.p, A.v, pAB, threshold, pAC, threshold);
      const segLenSq = (pAC[0] - pAB[0]) ** 2 + (pAC[1] - pAB[1]) ** 2 + (pAC[2] - pAB[2]) ** 2;
      if (segLenSq > 1e-24) {
        contourPts.push(pAB[0], pAB[1], pAB[2], pAC[0], pAC[1], pAC[2]);
      }
    } else {
      // aboveCount === 2 -> 1 vertex below
      const belowIdx = !a0 ? 0 : !a1 ? 1 : 2;
      const C = verts[belowIdx]!;
      const A = verts[(belowIdx + 1) % 3]!;
      const B = verts[(belowIdx + 2) % 3]!;
      const pAC = interpPos(A.p, A.v, C.p, C.v);
      const pBC = interpPos(B.p, B.v, C.p, C.v);
      emitTri(A.p, A.v, B.p, B.v, pBC, threshold);
      emitTri(A.p, A.v, pBC, threshold, pAC, threshold);
      const segLenSq = (pBC[0] - pAC[0]) ** 2 + (pBC[1] - pAC[1]) ** 2 + (pBC[2] - pAC[2]) ** 2;
      if (segLenSq > 1e-24) {
        contourPts.push(pAC[0], pAC[1], pAC[2], pBC[0], pBC[1], pBC[2]);
      }
    }
  }

  return {
    positions: new Float32Array(isoPos),
    normals: new Float32Array(isoNorm),
    scalars: new Float32Array(isoScalars),
    scalarNorms: new Float32Array(isoNorms),
    colors: new Float32Array(isoCol),
    triangleCount: Math.floor(isoPos.length / 9),
    contourPositions: new Float32Array(contourPts),
    segmentCount: Math.floor(contourPts.length / 6),
  };
}

function normalizeScalarValue(scalar: number, effMin: number, effMax: number, logScale: boolean): number {
  if (!Number.isFinite(scalar)) return 0;
  if (!logScale) {
    const effSpan = Math.max(1e-12, effMax - effMin);
    return Math.min(1, Math.max(0, (scalar - effMin) / effSpan));
  }
  if (effMin > 0) {
    const logMin = Math.log10(Math.max(1e-12, effMin));
    const logMax = Math.log10(Math.max(1e-12, effMax));
    const logSpan = Math.max(1e-12, logMax - logMin);
    return Math.min(1, Math.max(0, (Math.log10(Math.max(1e-12, scalar)) - logMin) / logSpan));
  }
  // Signed symlog transform handles zero and negative bounds monotonically without folding
  const absMax = Math.max(Math.abs(effMin), Math.abs(effMax), 1e-12);
  const linthresh = Math.max(1e-9, absMax * 1e-3);
  const symlog = (x: number) => Math.sign(x) * Math.log10(1 + Math.abs(x) / linthresh);
  const sMin = symlog(effMin);
  const sMax = symlog(effMax);
  const sSpan = Math.max(1e-12, sMax - sMin);
  return Math.min(1, Math.max(0, (symlog(scalar) - sMin) / sSpan));
}

/**
 * Samples a scalar (or vector magnitude) field along an axis-aligned cut-line
 * for 2D XY line plot visualization.
 */
export function sampleVtkCutLine(
  vtkBuffer: Uint8Array | null,
  activeField?: string,
  axis: "x" | "y" | "z" = "x",
  numBins = 24,
): Array<{ s: number; value: number }> {
  if (!vtkBuffer || vtkBuffer.length === 0) return [];
  const parsed = parseVtkBufferCached(vtkBuffer);
  if (!parsed.isValidVtk || !parsed.points || parsed.numPoints < 2) return [];
  const rawCoords = parsed.points;
  const numPoints = parsed.numPoints;

  const matched = findMatchingDataArray(parsed.pointData, activeField);
  if (!matched || matched.values.length === 0) return [];

  const numComps = matched.numComponents;
  const vals = matched.values;

  const axisOffset = axis === "x" ? 0 : axis === "y" ? 1 : 2;
  let minA = Infinity;
  let maxA = -Infinity;
  for (let i = 0; i < numPoints; i++) {
    const c = rawCoords[i * 3 + axisOffset]!;
    if (!Number.isFinite(c)) continue;
    if (c < minA) minA = c;
    if (c > maxA) maxA = c;
  }
  if (!Number.isFinite(minA)) return [];
  const spanA = Math.max(1e-6, maxA - minA);
  const sums = new Float64Array(numBins);
  const counts = new Uint32Array(numBins);

  for (let i = 0; i < numPoints; i++) {
    const c = rawCoords[i * 3 + axisOffset]!;
    if (!Number.isFinite(c)) continue;
    let scalar = NaN;
    if (numComps === 1) {
      scalar = vals[i] ?? NaN;
    } else {
      let sq = 0;
      let valid = true;
      for (let k = 0; k < numComps; k++) {
        const v = vals[i * numComps + k] ?? NaN;
        if (!Number.isFinite(v)) {
          valid = false;
          break;
        }
        sq += v * v;
      }
      if (valid) scalar = Math.sqrt(sq);
    }
    if (!Number.isFinite(scalar)) continue;
    const bin = Math.min(numBins - 1, Math.max(0, Math.floor(((c - minA) / spanA) * numBins)));
    sums[bin] += scalar;
    counts[bin] += 1;
  }

  const out: Array<{ s: number; value: number }> = [];
  for (let b = 0; b < numBins; b++) {
    if (counts[b]! > 0) {
      out.push({ s: (b + 0.5) / numBins, value: sums[b]! / counts[b]! });
    }
  }
  return out;
}

/**
 * Computes quantitative surface integrals and area-weighted statistics (min, max,
 * area-weighted mean, surface integral ∫φ dA, total surface area) for a VTK field.
 */
export function computeVtkFieldSummary(vtkBuffer: Uint8Array | null, activeField?: string): VtkFieldSummary | null {
  if (!vtkBuffer || vtkBuffer.length === 0) return null;
  const parsed = parseVtkBufferCached(vtkBuffer);
  if (!parsed.isValidVtk || !parsed.points || parsed.numPoints < 3) return null;
  const rawCoords = parsed.points;
  const numPoints = parsed.numPoints;

  const triIndices = parsed.mesh.triIndices;
  if (triIndices.length < 3) return null;

  const matched = findMatchingDataArray(parsed.pointData, activeField);
  if (!matched || matched.values.length === 0) return null;

  const numComps = matched.numComponents;
  const vals = matched.values;

  const pointScalars = new Float64Array(numPoints);
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < numPoints; i++) {
    let s = NaN;
    if (numComps === 1) {
      s = vals[i] ?? NaN;
    } else {
      let sq = 0;
      let valid = true;
      for (let c = 0; c < numComps; c++) {
        const v = vals[i * numComps + c] ?? NaN;
        if (!Number.isFinite(v)) {
          valid = false;
          break;
        }
        sq += v * v;
      }
      if (valid) s = Math.sqrt(sq);
    }
    pointScalars[i] = s;
    if (Number.isFinite(s)) {
      if (s < minVal) minVal = s;
      if (s > maxVal) maxVal = s;
    }
  }

  let totalArea = 0;
  let surfaceIntegral = 0;
  let triangleCount = 0;
  for (let t = 0; t + 2 < triIndices.length; t += 3) {
    const i0 = triIndices[t]!;
    const i1 = triIndices[t + 1]!;
    const i2 = triIndices[t + 2]!;
    if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= numPoints || i1 >= numPoints || i2 >= numPoints) continue;
    const ax = rawCoords[i0 * 3]!,
      ay = rawCoords[i0 * 3 + 1]!,
      az = rawCoords[i0 * 3 + 2]!;
    const bx0 = rawCoords[i1 * 3]!,
      by0 = rawCoords[i1 * 3 + 1]!,
      bz0 = rawCoords[i1 * 3 + 2]!;
    const cx0 = rawCoords[i2 * 3]!,
      cy0 = rawCoords[i2 * 3 + 1]!,
      cz0 = rawCoords[i2 * 3 + 2]!;
    if (
      !Number.isFinite(ax) ||
      !Number.isFinite(ay) ||
      !Number.isFinite(az) ||
      !Number.isFinite(bx0) ||
      !Number.isFinite(by0) ||
      !Number.isFinite(bz0) ||
      !Number.isFinite(cx0) ||
      !Number.isFinite(cy0) ||
      !Number.isFinite(cz0)
    ) {
      continue;
    }
    const s0 = pointScalars[i0]!,
      s1 = pointScalars[i1]!,
      s2 = pointScalars[i2]!;
    if (!Number.isFinite(s0) || !Number.isFinite(s1) || !Number.isFinite(s2)) continue;
    const bx = bx0 - ax,
      by = by0 - ay,
      bz = bz0 - az;
    const cx = cx0 - ax,
      cy = cy0 - ay,
      cz = cz0 - az;
    const nx = by * cz - bz * cy;
    const ny = bz * cx - bx * cz;
    const nz = bx * cy - by * cx;
    const area = 0.5 * Math.hypot(nx, ny, nz);
    const avgScalar = (s0 + s1 + s2) / 3;
    totalArea += area;
    surfaceIntegral += avgScalar * area;
    triangleCount++;
  }

  return {
    fieldName: matched.name || activeField || "Field",
    min: Number.isFinite(minVal) ? minVal : 0,
    max: Number.isFinite(maxVal) ? maxVal : 0,
    areaWeightedMean: totalArea > 1e-12 ? surfaceIntegral / totalArea : 0,
    surfaceIntegral,
    totalArea,
    triangleCount,
  };
}

/**
 * Computes field difference `A - B` between two VTK XML buffers for a matching field.
 * Returns summary statistics (`minDiff`, `maxDiff`, `l2Diff`, `rmsDiff`) and, when
 * mesh topologies match, a new VTK XML PolyData buffer containing `Diff (<fieldName>)`.
 */
export function computeVtkFieldDiff(
  vtkBufferA: Uint8Array | null,
  vtkBufferB: Uint8Array | null,
  fieldName: string,
): VtkFieldDiffResult {
  const diffFieldName = `Diff (${fieldName})`;
  const emptyResult: VtkFieldDiffResult = {
    fieldName,
    diffFieldName,
    topologyMatches: false,
    pointCount: 0,
    validCount: 0,
    minDiff: 0,
    maxDiff: 0,
    l2Diff: 0,
    rmsDiff: 0,
    vtkBuffer: null,
  };
  if (!vtkBufferA || vtkBufferA.length === 0 || !vtkBufferB || vtkBufferB.length === 0) {
    return emptyResult;
  }

  const parsedA = parseVtkBufferCached(vtkBufferA);
  const parsedB = parseVtkBufferCached(vtkBufferB);
  if (!parsedA.isValidVtk || !parsedB.isValidVtk || !parsedA.points || !parsedB.points) {
    return emptyResult;
  }

  const coordsA = parsedA.points;
  const numPointsA = parsedA.numPoints;
  const numPointsB = parsedB.numPoints;
  if (numPointsA === 0 || numPointsA !== numPointsB) return emptyResult;

  const meshA = parsedA.mesh;
  const meshB = parsedB.mesh;
  if (meshA.triIndices.length !== meshB.triIndices.length) return emptyResult;
  for (let i = 0; i < meshA.triIndices.length; i++) {
    if (meshA.triIndices[i] !== meshB.triIndices[i]) return emptyResult;
  }
  if (meshA.numCells !== meshB.numCells) return emptyResult;

  let matchedA = findMatchingDataArray(parsedA.pointData, fieldName);
  let matchedB = findMatchingDataArray(parsedB.pointData, fieldName);
  let association: "point" | "cell" = "point";

  if (!matchedA || !matchedB) {
    matchedA = findMatchingDataArray(parsedA.cellData, fieldName);
    matchedB = findMatchingDataArray(parsedB.cellData, fieldName);
    association = "cell";
  }
  if (!matchedA || !matchedB) return emptyResult;

  const numCompsA = matchedA.numComponents;
  const numCompsB = matchedB.numComponents;
  if (numCompsA !== numCompsB) return emptyResult;

  const valsA = matchedA.values;
  const valsB = matchedB.values;
  const entityCount = association === "point" ? numPointsA : meshA.numCells;
  if (entityCount <= 0) return emptyResult;

  const diffScalars = new Float32Array(entityCount);
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  let sumSq = 0;
  let validCount = 0;

  for (let i = 0; i < entityCount; i++) {
    let d = NaN;
    if (numCompsA === 1) {
      const a = valsA[i] ?? NaN;
      const b = valsB[i] ?? NaN;
      if (Number.isFinite(a) && Number.isFinite(b)) {
        d = a - b;
      }
    } else {
      let sq = 0;
      let valid = true;
      for (let c = 0; c < numCompsA; c++) {
        const a = valsA[i * numCompsA + c] ?? NaN;
        const b = valsB[i * numCompsA + c] ?? NaN;
        if (!Number.isFinite(a) || !Number.isFinite(b)) {
          valid = false;
          break;
        }
        const dc = a - b;
        sq += dc * dc;
      }
      if (valid) d = Math.sqrt(sq);
    }
    diffScalars[i] = d;
    if (Number.isFinite(d)) {
      if (d < minDiff) minDiff = d;
      if (d > maxDiff) maxDiff = d;
      sumSq += d * d;
      validCount++;
    }
  }

  const l2Diff = Math.sqrt(sumSq);
  const rmsDiff = validCount > 0 ? Math.sqrt(sumSq / validCount) : 0;

  const triCount = Math.floor(meshA.triIndices.length / 3);
  const ptsText = Array.from(coordsA.subarray(0, numPointsA * 3), (v) => (Number.isFinite(v) ? String(v) : "0")).join(
    " ",
  );
  const connText = meshA.triIndices.join(" ");
  const offsets: number[] = [];
  for (let t = 1; t <= triCount; t++) {
    offsets.push(t * 3);
  }
  const offsetsText = offsets.join(" ");

  let dataSectionXml = "";
  if (association === "point") {
    const scalarText = Array.from(diffScalars, (v) => (Number.isFinite(v) ? String(v) : "0")).join(" ");
    dataSectionXml = `      <PointData Scalars="${diffFieldName}">\n        <DataArray type="Float32" Name="${diffFieldName}" format="ascii">${scalarText}</DataArray>\n      </PointData>`;
  } else {
    const polyDiffs = new Array<string>(triCount);
    for (let t = 0; t < triCount; t++) {
      const cIdx = meshA.triCellIndices[t] ?? t;
      const v = diffScalars[cIdx] ?? 0;
      polyDiffs[t] = Number.isFinite(v) ? String(v) : "0";
    }
    dataSectionXml = `      <CellData Scalars="${diffFieldName}">\n        <DataArray type="Float32" Name="${diffFieldName}" format="ascii">${polyDiffs.join(" ")}</DataArray>\n      </CellData>`;
  }

  const outXml = [
    `<?xml version="1.0"?>`,
    `<VTKFile type="PolyData" version="0.1" byte_order="LittleEndian">`,
    `  <PolyData>`,
    `    <Piece NumberOfPoints="${numPointsA}" NumberOfPolys="${triCount}">`,
    dataSectionXml,
    `      <Points>`,
    `        <DataArray type="Float32" NumberOfComponents="3" format="ascii">${ptsText}</DataArray>`,
    `      </Points>`,
    `      <Polys>`,
    `        <DataArray type="Int32" Name="connectivity" format="ascii">${connText}</DataArray>`,
    `        <DataArray type="Int32" Name="offsets" format="ascii">${offsetsText}</DataArray>`,
    `      </Polys>`,
    `    </Piece>`,
    `  </PolyData>`,
    `</VTKFile>`,
  ].join("\n");

  return {
    fieldName: matchedA.name || fieldName,
    diffFieldName,
    topologyMatches: true,
    pointCount: numPointsA,
    validCount,
    minDiff: Number.isFinite(minDiff) ? minDiff : 0,
    maxDiff: Number.isFinite(maxDiff) ? maxDiff : 0,
    l2Diff,
    rmsDiff,
    vtkBuffer: new TextEncoder().encode(outXml),
  };
}

function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

/**
 * Exports probed VTK data points to a RFC-4180 CSV string with columns:
 * `index,x,y,z,field,value,unit`.
 */
export function exportProbesToCsv(probes: readonly VtkProbePoint[]): string {
  const header = "index,x,y,z,field,value,unit";
  if (!probes || probes.length === 0) return header;
  const lines = [header];
  for (let i = 0; i < probes.length; i++) {
    const p = probes[i]!;
    const x = Number.isFinite(p.point[0]) ? String(p.point[0]) : "NaN";
    const y = Number.isFinite(p.point[1]) ? String(p.point[1]) : "NaN";
    const z = Number.isFinite(p.point[2]) ? String(p.point[2]) : "NaN";
    const field = escapeCsvField(p.scalarName ?? "");
    const value = Number.isFinite(p.value) ? String(p.value) : "NaN";
    const unit = escapeCsvField(p.unit ?? "");
    lines.push(`${i},${x},${y},${z},${field},${value},${unit}`);
  }
  return lines.join("\n");
}

function computeScalarArrayMagnitudes(rawVals: ArrayLike<number>, count: number, numComps: number): Float32Array {
  const out = new Float32Array(count);
  out.fill(NaN);
  for (let i = 0; i < count; i++) {
    if (numComps === 1) {
      const v = rawVals[i] ?? NaN;
      out[i] = Number.isFinite(v) ? v : NaN;
    } else {
      let sumSq = 0;
      let valid = true;
      for (let c = 0; c < numComps; c++) {
        const v = rawVals[i * numComps + c] ?? NaN;
        if (!Number.isFinite(v)) {
          valid = false;
          break;
        }
        sumSq += v * v;
      }
      out[i] = valid ? Math.sqrt(sumSq) : NaN;
    }
  }
  return out;
}

export function parseVtkXmlGeometry(
  vtkBuffer: Uint8Array | null,
  activeField?: string,
  showVectors = false,
  showStreamlines = false,
  deformationScale = 0,
  isoSurfaceEnabled = false,
  isoThreshold?: number,
  slicePlane?: VtkSlicePlane | null,
  colormap: VtkColormapId = "turbo",
  logScale = false,
  clampMin?: number,
  clampMax?: number,
  streamlineCount = 36,
  dataLocation: VtkDataLocation = "auto",
  contourBands = 0,
): {
  geometry: THREE.BufferGeometry;
  isoGeometry: THREE.BufferGeometry | null;
  isoContourGeometry: THREE.BufferGeometry | null;
  vectorGeometry: THREE.BufferGeometry | null;
  streamlineGeometry: THREE.BufferGeometry | null;
  streamlineTubeGeometry: THREE.BufferGeometry | null;
  scalarName: string;
  hasScalarField: boolean;
  resolvedLocation: "point" | "cell" | null;
  minExtremum: VtkExtremumPoint | null;
  maxExtremum: VtkExtremumPoint | null;
  unit?: string | undefined;
  center: [number, number, number];
} | null {
  if (!vtkBuffer || vtkBuffer.length === 0) return null;

  const parsed = parseVtkBufferCached(vtkBuffer);
  if (!parsed.isValidVtk || !parsed.points || parsed.numPoints < 3) return null;

  const rawCoords = parsed.points;
  const numPoints = parsed.numPoints;

  const { triIndices: rawTriIndices, triCellIndices: rawTriCellIndices, tetIndices, numCells } = parsed.mesh;
  if (rawTriIndices.length < 3) return null;

  const pointArrays = parsed.pointData;
  const cellArrays = parsed.cellData;
  const matchedPoint = findMatchingDataArray(pointArrays, activeField);
  const matchedCell = findMatchingDataArray(cellArrays, activeField);

  let matchedArray: ParsedVtkDataArray | undefined;
  let resolvedLocation: "point" | "cell" | null = null;
  let promoteMatchedCellToPoint = false;

  if (dataLocation === "cell") {
    if (matchedCell && matchedCell.values.length > 0) {
      matchedArray = matchedCell;
      resolvedLocation = "cell";
    }
  } else if (dataLocation === "point") {
    if (matchedPoint && matchedPoint.values.length > 0) {
      matchedArray = matchedPoint;
      resolvedLocation = "point";
    } else if (matchedCell && matchedCell.values.length > 0) {
      matchedArray = matchedCell;
      resolvedLocation = "point";
      promoteMatchedCellToPoint = true;
    }
  } else {
    // "auto": PointData preferred, CellData unaveraged fallback
    if (matchedPoint && matchedPoint.values.length > 0) {
      matchedArray = matchedPoint;
      resolvedLocation = "point";
    } else if (matchedCell && matchedCell.values.length > 0) {
      matchedArray = matchedCell;
      resolvedLocation = "cell";
    }
  }

  const hasScalarField = Boolean(matchedArray && matchedArray.values.length > 0);
  const scalarName = matchedArray?.name || activeField || "Field";
  const unit = matchedArray?.unit ?? (hasScalarField ? inferVtkFieldUnit(scalarName) : undefined);

  const dispArray = pointArrays.find((a) => a.name.toLowerCase().includes("displacement"));
  const dispVals = deformationScale > 0 && dispArray && dispArray.values.length > 0 ? dispArray.values : null;

  // Compute deformed coordinates once so slice plane, iso-contours, and triangles are consistent
  const pointCoordValid = new Uint8Array(numPoints);
  const deformedCoords = new Float32Array(numPoints * 3);
  let cxMin = Infinity,
    cxMax = -Infinity,
    cyMin = Infinity,
    cyMax = -Infinity,
    czMin = Infinity,
    czMax = -Infinity;

  for (let i = 0; i < numPoints; i++) {
    const rx = rawCoords[i * 3]!;
    const ry = rawCoords[i * 3 + 1]!;
    const rz = rawCoords[i * 3 + 2]!;
    const valid = Number.isFinite(rx) && Number.isFinite(ry) && Number.isFinite(rz);
    pointCoordValid[i] = valid ? 1 : 0;
    const baseX = valid ? rx : 0;
    const baseY = valid ? ry : 0;
    const baseZ = valid ? rz : 0;
    const rawDx = dispVals ? (dispVals[i * 3] ?? 0) : 0;
    const rawDy = dispVals ? (dispVals[i * 3 + 1] ?? 0) : 0;
    const rawDz = dispVals ? (dispVals[i * 3 + 2] ?? 0) : 0;
    const dx = Number.isFinite(rawDx) ? rawDx * deformationScale : 0;
    const dy = Number.isFinite(rawDy) ? rawDy * deformationScale : 0;
    const dz = Number.isFinite(rawDz) ? rawDz * deformationScale : 0;
    const px = baseX + dx;
    const py = baseY + dy;
    const pz = baseZ + dz;
    deformedCoords[i * 3] = px;
    deformedCoords[i * 3 + 1] = py;
    deformedCoords[i * 3 + 2] = pz;
    if (valid) {
      if (px < cxMin) cxMin = px;
      if (px > cxMax) cxMax = px;
      if (py < cyMin) cyMin = py;
      if (py > cyMax) cyMax = py;
      if (pz < czMin) czMin = pz;
      if (pz > czMax) czMax = pz;
    }
  }

  const center: [number, number, number] = Number.isFinite(cxMin)
    ? [(cxMin + cxMax) * 0.5, (cyMin + cyMax) * 0.5, (czMin + czMax) * 0.5]
    : [0, 0, 0];

  // Filter valid surface triangles while retaining cell index association
  const validTriIndices: number[] = [];
  const validTriCellIndices: number[] = [];
  const rawTriCount = Math.floor(rawTriIndices.length / 3);
  for (let t = 0; t < rawTriCount; t++) {
    const i0 = rawTriIndices[t * 3]!;
    const i1 = rawTriIndices[t * 3 + 1]!;
    const i2 = rawTriIndices[t * 3 + 2]!;
    if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= numPoints || i1 >= numPoints || i2 >= numPoints) continue;
    if (!pointCoordValid[i0] || !pointCoordValid[i1] || !pointCoordValid[i2]) continue;
    validTriIndices.push(i0, i1, i2);
    validTriCellIndices.push(rawTriCellIndices[t] ?? t);
  }

  // Optional 3D slice plane slab bounds
  let sliceAxisIdx: -1 | 0 | 1 | 2 = -1;
  let sliceMin = -Infinity;
  let sliceMax = Infinity;
  if (slicePlane) {
    sliceAxisIdx = slicePlane.axis === "x" ? 0 : slicePlane.axis === "y" ? 1 : 2;
    let minA = Infinity;
    let maxA = -Infinity;
    for (let i = 0; i < numPoints; i++) {
      if (!pointCoordValid[i]) continue;
      const c = deformedCoords[i * 3 + sliceAxisIdx] ?? 0;
      if (c < minA) minA = c;
      if (c > maxA) maxA = c;
    }
    const spanA = Number.isFinite(minA) ? Math.max(1e-6, maxA - minA) : 1;
    const planeCoord =
      slicePlane.position >= 0 && slicePlane.position <= 1 && Number.isFinite(minA)
        ? minA + slicePlane.position * spanA
        : slicePlane.position;
    const rawThick = slicePlane.thickness;
    const halfThick =
      rawThick !== undefined && rawThick > 0
        ? Math.max(1e-5, (rawThick <= 1 ? rawThick * spanA : rawThick) * 0.5)
        : Math.max(1e-5, spanA * 0.06);
    sliceMin = planeCoord - halfThick;
    sliceMax = planeCoord + halfThick;
  }

  const pointScalars = new Float32Array(numPoints);
  pointScalars.fill(NaN);
  let cellScalars: Float32Array | null = null;
  let vectorGeometry: THREE.BufferGeometry | null = null;
  let streamlineGeometry: THREE.BufferGeometry | null = null;
  let streamlineTubeGeometry: THREE.BufferGeometry | null = null;

  if (matchedArray && matchedArray.values.length > 0) {
    const numComps = matchedArray.numComponents;
    const rawVals = matchedArray.values;

    if (resolvedLocation === "cell" || promoteMatchedCellToPoint) {
      const effectiveCellCount = Math.max(numCells, Math.floor(rawVals.length / numComps));
      cellScalars = computeScalarArrayMagnitudes(rawVals, effectiveCellCount, numComps);

      // Compute vertex-averaged point scalars when promoting CellData to PointData (or for iso-surface extraction)
      const ptSums = new Float64Array(numPoints);
      const ptCounts = new Uint32Array(numPoints);
      const validTriCount = Math.floor(validTriIndices.length / 3);
      for (let t = 0; t < validTriCount; t++) {
        const cIdx = validTriCellIndices[t] ?? t;
        const cs = cellScalars[cIdx] ?? NaN;
        if (!Number.isFinite(cs)) continue;
        for (let k = 0; k < 3; k++) {
          const pIdx = validTriIndices[t * 3 + k]!;
          ptSums[pIdx] = (ptSums[pIdx] ?? 0) + cs;
          ptCounts[pIdx] = (ptCounts[pIdx] ?? 0) + 1;
        }
      }
      for (let i = 0; i < numPoints; i++) {
        const cnt = ptCounts[i] ?? 0;
        if (cnt > 0) pointScalars[i] = ptSums[i]! / cnt;
      }
    } else {
      const computed = computeScalarArrayMagnitudes(rawVals, numPoints, numComps);
      pointScalars.set(computed);
    }

    if (showVectors && numComps >= 3 && resolvedLocation === "point" && !promoteMatchedCellToPoint) {
      const step = Math.max(1, Math.floor(numPoints / 140));
      const vecVerts: number[] = [];
      let maxMag = 1e-6;
      for (let i = 0; i < numPoints; i += step) {
        const s = pointScalars[i]!;
        if (Number.isFinite(s) && s > maxMag) maxMag = s;
      }
      for (let i = 0; i < numPoints; i += step) {
        if (!pointCoordValid[i] || !Number.isFinite(pointScalars[i]!)) continue;
        const px = deformedCoords[i * 3] ?? 0;
        const py = deformedCoords[i * 3 + 1] ?? 0;
        const pz = deformedCoords[i * 3 + 2] ?? 0;
        if (sliceAxisIdx >= 0) {
          const coord = sliceAxisIdx === 0 ? px : sliceAxisIdx === 1 ? py : pz;
          if (coord < sliceMin || coord > sliceMax) continue;
        }
        const vx = rawVals[i * numComps] ?? 0;
        const vy = rawVals[i * numComps + 1] ?? 0;
        const vz = rawVals[i * numComps + 2] ?? 0;
        const scale = 0.35 / maxMag;
        vecVerts.push(px, py, pz, px + vx * scale, py + vy * scale, pz + vz * scale);
      }
      if (vecVerts.length >= 6) {
        vectorGeometry = new THREE.BufferGeometry();
        vectorGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(vecVerts), 3));
      }
    }

    if (showStreamlines && numComps >= 3 && resolvedLocation === "point" && !promoteMatchedCellToPoint) {
      streamlineGeometry = computeRk4Streamlines(
        rawCoords,
        rawVals,
        numPoints,
        numComps,
        streamlineCount,
        44,
        colormap,
      );
      if (streamlineGeometry) {
        const polylines = streamlineGeometry.userData.polylines as Float32Array[] | undefined;
        const polylineColors = streamlineGeometry.userData.polylineColors as Float32Array[] | undefined;
        const tubeRadius = (streamlineGeometry.userData.tubeRadius as number | undefined) ?? 0.003;
        if (polylines && polylines.length > 0) {
          streamlineTubeGeometry = buildStreamlineTubeGeometry(polylines, polylineColors, tubeRadius);
        }
      }
    }
  }

  // Compute global finite min/max extrema & coordinates
  let minScalar = Infinity;
  let maxScalar = -Infinity;
  let minExtremum: VtkExtremumPoint | null = null;
  let maxExtremum: VtkExtremumPoint | null = null;

  if (hasScalarField) {
    if (resolvedLocation === "cell" && cellScalars) {
      const cellCount = cellScalars.length;
      const cellCX = new Float64Array(cellCount);
      const cellCY = new Float64Array(cellCount);
      const cellCZ = new Float64Array(cellCount);
      const cellVertCounts = new Uint32Array(cellCount);
      const validTriCount = Math.floor(validTriIndices.length / 3);
      for (let t = 0; t < validTriCount; t++) {
        const cIdx = validTriCellIndices[t] ?? t;
        if (cIdx < 0 || cIdx >= cellCount) continue;
        for (let k = 0; k < 3; k++) {
          const pIdx = validTriIndices[t * 3 + k]!;
          cellCX[cIdx] = (cellCX[cIdx] ?? 0) + (deformedCoords[pIdx * 3] ?? 0);
          cellCY[cIdx] = (cellCY[cIdx] ?? 0) + (deformedCoords[pIdx * 3 + 1] ?? 0);
          cellCZ[cIdx] = (cellCZ[cIdx] ?? 0) + (deformedCoords[pIdx * 3 + 2] ?? 0);
          cellVertCounts[cIdx] = (cellVertCounts[cIdx] ?? 0) + 1;
        }
      }
      for (let c = 0; c < cellCount; c++) {
        const val = cellScalars[c]!;
        if (!Number.isFinite(val)) continue;
        const cnt = cellVertCounts[c] ?? 0;
        const pos: [number, number, number] = cnt > 0 ? [cellCX[c]! / cnt, cellCY[c]! / cnt, cellCZ[c]! / cnt] : center;
        if (val < minScalar) {
          minScalar = val;
          minExtremum = { pos, value: val };
        }
        if (val > maxScalar) {
          maxScalar = val;
          maxExtremum = { pos, value: val };
        }
      }
    } else {
      for (let i = 0; i < numPoints; i++) {
        if (!pointCoordValid[i]) continue;
        const val = pointScalars[i]!;
        if (!Number.isFinite(val)) continue;
        const pos: [number, number, number] = [
          deformedCoords[i * 3] ?? 0,
          deformedCoords[i * 3 + 1] ?? 0,
          deformedCoords[i * 3 + 2] ?? 0,
        ];
        if (val < minScalar) {
          minScalar = val;
          minExtremum = { pos, value: val };
        }
        if (val > maxScalar) {
          maxScalar = val;
          maxExtremum = { pos, value: val };
        }
      }
    }
  }
  if (!Number.isFinite(minScalar)) minScalar = 0;
  if (!Number.isFinite(maxScalar)) maxScalar = 0;
  const span = Math.max(1e-6, maxScalar - minScalar);

  const effMin = clampMin !== undefined && Number.isFinite(clampMin) ? clampMin : minScalar;
  const effMax = clampMax !== undefined && Number.isFinite(clampMax) ? clampMax : maxScalar;

  // Compute smooth point normals for point-data mode before clipping
  let smoothPointNormals: Float32Array | null = null;
  if (resolvedLocation !== "cell") {
    smoothPointNormals = new Float32Array(numPoints * 3);
    for (let t = 0; t + 2 < validTriIndices.length; t += 3) {
      const i0 = validTriIndices[t]!;
      const i1 = validTriIndices[t + 1]!;
      const i2 = validTriIndices[t + 2]!;
      const ax = deformedCoords[i0 * 3]!,
        ay = deformedCoords[i0 * 3 + 1]!,
        az = deformedCoords[i0 * 3 + 2]!;
      const e1x = deformedCoords[i1 * 3]! - ax,
        e1y = deformedCoords[i1 * 3 + 1]! - ay,
        e1z = deformedCoords[i1 * 3 + 2]! - az;
      const e2x = deformedCoords[i2 * 3]! - ax,
        e2y = deformedCoords[i2 * 3 + 1]! - ay,
        e2z = deformedCoords[i2 * 3 + 2]! - az;
      const nx = e1y * e2z - e1z * e2y;
      const ny = e1z * e2x - e1x * e2z;
      const nz = e1x * e2y - e1y * e2x;
      smoothPointNormals[i0 * 3] = smoothPointNormals[i0 * 3]! + nx;
      smoothPointNormals[i0 * 3 + 1] = smoothPointNormals[i0 * 3 + 1]! + ny;
      smoothPointNormals[i0 * 3 + 2] = smoothPointNormals[i0 * 3 + 2]! + nz;
      smoothPointNormals[i1 * 3] = smoothPointNormals[i1 * 3]! + nx;
      smoothPointNormals[i1 * 3 + 1] = smoothPointNormals[i1 * 3 + 1]! + ny;
      smoothPointNormals[i1 * 3 + 2] = smoothPointNormals[i1 * 3 + 2]! + nz;
      smoothPointNormals[i2 * 3] = smoothPointNormals[i2 * 3]! + nx;
      smoothPointNormals[i2 * 3 + 1] = smoothPointNormals[i2 * 3 + 1]! + ny;
      smoothPointNormals[i2 * 3 + 2] = smoothPointNormals[i2 * 3 + 2]! + nz;
    }
    for (let i = 0; i < numPoints; i++) {
      const nx = smoothPointNormals[i * 3]!;
      const ny = smoothPointNormals[i * 3 + 1]!;
      const nz = smoothPointNormals[i * 3 + 2]!;
      const len = Math.hypot(nx, ny, nz);
      if (len > 1e-12) {
        smoothPointNormals[i * 3] = nx / len;
        smoothPointNormals[i * 3 + 1] = ny / len;
        smoothPointNormals[i * 3 + 2] = nz / len;
      }
    }
  }

  // Assemble unclipped non-indexed triangle buffers
  const unclippedVertCount = validTriIndices.length;
  const unclippedTriCount = Math.floor(unclippedVertCount / 3);
  const unclippedPositions = new Float32Array(unclippedVertCount * 3);
  const unclippedNormals = new Float32Array(unclippedVertCount * 3);
  const unclippedScalars = new Float32Array(unclippedVertCount);
  const unclippedBasePositions = dispVals ? new Float32Array(unclippedVertCount * 3) : null;
  const unclippedDisplacements = dispVals ? new Float32Array(unclippedVertCount * 3) : null;

  for (let t = 0; t < unclippedTriCount; t++) {
    const i0 = validTriIndices[t * 3]!;
    const i1 = validTriIndices[t * 3 + 1]!;
    const i2 = validTriIndices[t * 3 + 2]!;
    const cellIdx = validTriCellIndices[t] ?? t;
    const cellScalar = resolvedLocation === "cell" && cellScalars ? (cellScalars[cellIdx] ?? NaN) : NaN;

    let fnx = 0,
      fny = 0,
      fnz = 1;
    if (resolvedLocation === "cell") {
      const ax = deformedCoords[i0 * 3]!,
        ay = deformedCoords[i0 * 3 + 1]!,
        az = deformedCoords[i0 * 3 + 2]!;
      const e1x = deformedCoords[i1 * 3]! - ax,
        e1y = deformedCoords[i1 * 3 + 1]! - ay,
        e1z = deformedCoords[i1 * 3 + 2]! - az;
      const e2x = deformedCoords[i2 * 3]! - ax,
        e2y = deformedCoords[i2 * 3 + 1]! - ay,
        e2z = deformedCoords[i2 * 3 + 2]! - az;
      fnx = e1y * e2z - e1z * e2y;
      fny = e1z * e2x - e1x * e2z;
      fnz = e1x * e2y - e1y * e2x;
      const flen = Math.hypot(fnx, fny, fnz);
      if (flen > 1e-12) {
        fnx /= flen;
        fny /= flen;
        fnz /= flen;
      }
    }

    const triPts = [i0, i1, i2];
    for (let k = 0; k < 3; k++) {
      const vIdx = t * 3 + k;
      const pIdx = triPts[k]!;
      unclippedPositions[vIdx * 3] = deformedCoords[pIdx * 3] ?? 0;
      unclippedPositions[vIdx * 3 + 1] = deformedCoords[pIdx * 3 + 1] ?? 0;
      unclippedPositions[vIdx * 3 + 2] = deformedCoords[pIdx * 3 + 2] ?? 0;

      if (resolvedLocation === "cell") {
        unclippedNormals[vIdx * 3] = fnx;
        unclippedNormals[vIdx * 3 + 1] = fny;
        unclippedNormals[vIdx * 3 + 2] = fnz;
        unclippedScalars[vIdx] = hasScalarField ? cellScalar : NaN;
      } else {
        unclippedNormals[vIdx * 3] = smoothPointNormals![pIdx * 3] ?? 0;
        unclippedNormals[vIdx * 3 + 1] = smoothPointNormals![pIdx * 3 + 1] ?? 0;
        unclippedNormals[vIdx * 3 + 2] = smoothPointNormals![pIdx * 3 + 2] ?? 1;
        unclippedScalars[vIdx] = hasScalarField ? (pointScalars[pIdx] ?? NaN) : NaN;
      }

      if (unclippedBasePositions && unclippedDisplacements && dispVals) {
        unclippedBasePositions[vIdx * 3] = Number.isFinite(rawCoords[pIdx * 3]!) ? rawCoords[pIdx * 3]! : 0;
        unclippedBasePositions[vIdx * 3 + 1] = Number.isFinite(rawCoords[pIdx * 3 + 1]!) ? rawCoords[pIdx * 3 + 1]! : 0;
        unclippedBasePositions[vIdx * 3 + 2] = Number.isFinite(rawCoords[pIdx * 3 + 2]!) ? rawCoords[pIdx * 3 + 2]! : 0;
        const dx = dispVals[pIdx * 3] ?? 0;
        const dy = dispVals[pIdx * 3 + 1] ?? 0;
        const dz = dispVals[pIdx * 3 + 2] ?? 0;
        unclippedDisplacements[vIdx * 3] = Number.isFinite(dx) ? dx : 0;
        unclippedDisplacements[vIdx * 3 + 1] = Number.isFinite(dy) ? dy : 0;
        unclippedDisplacements[vIdx * 3 + 2] = Number.isFinite(dz) ? dz : 0;
      }
    }
  }

  // Exact triangle-plane slab clipping when slicePlane is active
  let positions: Float32Array;
  let normals: Float32Array | null;
  let vertexScalars: Float32Array;
  let basePositions: Float32Array | null;
  let displacements: Float32Array | null;

  if (sliceAxisIdx !== -1) {
    const clipped = clipTrianglesBySlab({
      positions: unclippedPositions,
      normals: unclippedNormals,
      scalars: unclippedScalars,
      basePositions: unclippedBasePositions,
      displacements: unclippedDisplacements,
      sliceAxis: sliceAxisIdx,
      minBound: sliceMin,
      maxBound: sliceMax,
    });
    positions = clipped.positions;
    normals = clipped.normals;
    vertexScalars = clipped.scalars ?? new Float32Array(0);
    basePositions = clipped.basePositions;
    displacements = clipped.displacements;
  } else {
    positions = unclippedPositions;
    normals = unclippedNormals;
    vertexScalars = unclippedScalars;
    basePositions = unclippedBasePositions;
    displacements = unclippedDisplacements;
  }

  const finalVertCount = Math.floor(positions.length / 3);
  const colors = new Float32Array(finalVertCount * 3);
  const scalarNorms = new Float32Array(finalVertCount);

  for (let i = 0; i < finalVertCount; i++) {
    if (!hasScalarField) {
      vertexScalars[i] = NaN;
      scalarNorms[i] = 0;
      colors[i * 3] = 0.72;
      colors[i * 3 + 1] = 0.75;
      colors[i * 3 + 2] = 0.79;
    } else {
      const scalar = vertexScalars[i]!;
      if (!Number.isFinite(scalar)) {
        scalarNorms[i] = -1;
        colors[i * 3] = 1.0;
        colors[i * 3 + 1] = 0.0;
        colors[i * 3 + 2] = 1.0;
      } else {
        const normT = normalizeScalarValue(scalar, effMin, effMax, logScale);
        scalarNorms[i] = normT;
        const qNormT = quantizeContourBand(normT, contourBands);
        const [r, g, b] = sampleScientificColormap(qNormT, colormap);
        colors[i * 3] = r;
        colors[i * 3 + 1] = g;
        colors[i * 3 + 2] = b;
      }
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  if (normals && normals.length === positions.length && finalVertCount >= 3) {
    geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  } else if (finalVertCount >= 3) {
    geometry.computeVertexNormals();
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute("aScalarNorm", new THREE.BufferAttribute(scalarNorms, 1));
  geometry.userData.vertexScalars = vertexScalars;
  if (basePositions && displacements) {
    geometry.userData.basePositions = basePositions;
    geometry.userData.displacements = displacements;
  }
  if (finalVertCount >= 3) {
    ensureGeometryBrushedUvs(geometry);
  }

  // Optional iso-surface & exact iso-contour extraction (Marching Tetrahedra for VTK_TETRA; Marching Triangles fallback)
  let isoGeometry: THREE.BufferGeometry | null = null;
  let isoContourGeometry: THREE.BufferGeometry | null = null;

  if (isoSurfaceEnabled && hasScalarField && validTriIndices.length >= 3) {
    const physThreshold =
      isoThreshold === undefined
        ? minScalar + 0.5 * span
        : isoThreshold >= 0 && isoThreshold <= 1 && (minScalar < 0 || maxScalar > 1.0001 || span > 1.0001)
          ? minScalar + isoThreshold * span
          : isoThreshold;

    const isoOpts: IsoSurfaceOptions = {
      colormap,
      effMin,
      effMax,
      logScale,
      contourBands,
    };

    let isoRes: IsoSurfaceExtractionResult;
    let contourPositions: Float32Array | null = null;

    if (tetIndices.length >= 4) {
      // Volumetric Marching Tetrahedra on VTK_TETRA (type 10) cells
      isoRes = extractTetIsoSurface(deformedCoords, tetIndices, pointScalars, physThreshold, isoOpts);
      if (sliceAxisIdx !== -1 && isoRes.triangleCount > 0) {
        const clippedIso = clipTrianglesBySlab({
          positions: isoRes.positions,
          normals: isoRes.normals,
          scalars: isoRes.scalars,
          sliceAxis: sliceAxisIdx,
          minBound: sliceMin,
          maxBound: sliceMax,
        });
        const cCount = clippedIso.triangleCount * 3;
        const cNorms = new Float32Array(cCount);
        const cCols = new Float32Array(cCount * 3);
        const nT = normalizeScalarValue(physThreshold, effMin, effMax, logScale);
        const [cr, cg, cb] = sampleScientificColormap(quantizeContourBand(nT, contourBands), colormap);
        for (let i = 0; i < cCount; i++) {
          cNorms[i] = nT;
          cCols[i * 3] = cr;
          cCols[i * 3 + 1] = cg;
          cCols[i * 3 + 2] = cb;
        }
        isoRes = {
          positions: clippedIso.positions,
          normals: clippedIso.normals ?? new Float32Array(0),
          scalars: clippedIso.scalars ?? new Float32Array(cCount),
          scalarNorms: cNorms,
          colors: cCols,
          triangleCount: clippedIso.triangleCount,
        };
      }
      const triIndicesForContour = Array.from({ length: finalVertCount }, (_, idx) => idx);
      const triIso = extractTriangleIsoSurface(positions, triIndicesForContour, vertexScalars, physThreshold, isoOpts);
      if (triIso.segmentCount > 0) {
        contourPositions = triIso.contourPositions;
      }
    } else {
      // Marching Triangles fallback on surface-only PolyData meshes
      const triIndicesForIso = Array.from({ length: finalVertCount }, (_, idx) => idx);
      const triIso = extractTriangleIsoSurface(positions, triIndicesForIso, vertexScalars, physThreshold, isoOpts);
      isoRes = triIso;
      if (triIso.segmentCount > 0) {
        contourPositions = triIso.contourPositions;
      }
    }

    if (isoRes.triangleCount > 0) {
      isoGeometry = new THREE.BufferGeometry();
      isoGeometry.setAttribute("position", new THREE.BufferAttribute(isoRes.positions, 3));
      if (isoRes.normals.length === isoRes.positions.length) {
        isoGeometry.setAttribute("normal", new THREE.BufferAttribute(isoRes.normals, 3));
      } else {
        isoGeometry.computeVertexNormals();
      }
      isoGeometry.setAttribute("color", new THREE.BufferAttribute(isoRes.colors, 3));
      isoGeometry.setAttribute("aScalarNorm", new THREE.BufferAttribute(isoRes.scalarNorms, 1));
      isoGeometry.userData.vertexScalars = isoRes.scalars;
      ensureGeometryBrushedUvs(isoGeometry);
    }
    if (contourPositions && contourPositions.length >= 6) {
      isoContourGeometry = new THREE.BufferGeometry();
      isoContourGeometry.setAttribute("position", new THREE.BufferAttribute(contourPositions, 3));
    }
  }

  return {
    geometry,
    isoGeometry,
    isoContourGeometry,
    vectorGeometry,
    streamlineGeometry,
    streamlineTubeGeometry,
    scalarName,
    hasScalarField,
    resolvedLocation,
    minExtremum,
    maxExtremum,
    unit,
    center,
  };
}

/**
 * VtkRenderer - Parses VTK XML PolyData / UnstructuredGrid payloads (`<Points>`, `<Polys>`,
 * and `<PointData><DataArray>`) into a Three.js BufferGeometry with scalar-mapped vertex colors,
 * optional 3D velocity vector needles, RK4 streamlines, iso-surface/contour extraction,
 * 3D slice plane filtering, multi-timestep frame playback, and hover/click numerical probe.
 */
export function VtkRenderer({
  vtkBuffer,
  opacity = 0.8,
  activeField,
  unit: propUnit,
  fieldUnits,
  showVectors = false,
  showStreamlines = false,
  streamlineCount = 36,
  showStreamlineArrows = true,
  deformationScale = 0,
  animateDeformation = false,
  animateFlow = false,
  isoSurfaceEnabled = false,
  showIsoSurface = false,
  isoThreshold,
  slicePlane = null,
  onProbePoint,
  timestepFrames,
  activeFrameIndex = 0,
  colormap = "turbo",
  shadingMode = "classic",
  metalBlendThreshold = 0.12,
  colormapOpacity = 0.86,
  logScale = false,
  clampMin,
  clampMax,
  dataLocation = "auto",
  showMinMaxPins = false,
  contourBands = 0,
}: VtkRendererProps) {
  const effectiveIsoEnabled = Boolean(isoSurfaceEnabled || showIsoSurface);
  const [probe, setProbe] = useState<{
    pos: [number, number, number];
    value: number;
    scalarName: string;
    unit?: string | undefined;
  } | null>(null);
  const gl = useThree((s) => s.gl);

  const rendererGl = useMemo(() => {
    const maybeGl = gl as unknown as { capabilities?: { getMaxAnisotropy?: unknown } } | null | undefined;
    return maybeGl?.capabilities?.getMaxAnisotropy ? (gl as THREE.WebGLRenderer) : null;
  }, [gl]);

  const heroPbrTextures = useMemo(() => {
    if (!rendererGl) return null;
    return getCachedHeroPbrTextures(rendererGl);
  }, [rendererGl]);

  const isMetallicPbr = shadingMode === "metallic-pbr";

  const baseMetallicMaterial = useMemo(() => {
    if (!isMetallicPbr) return null;
    return createMetallicCaeMaterial(heroPbrTextures, {
      colormap,
      opacity,
      metalBlendThreshold,
      colormapOpacity,
      polygonOffset: true,
      contourBands,
      gl: rendererGl,
    });
    // Dynamic props (colormap, opacity, threshold, colormapOpacity, contourBands) are synced below without rebuilding shader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMetallicPbr, heroPbrTextures, rendererGl]);

  const isoMetallicMaterial = useMemo(() => {
    if (!isMetallicPbr) return null;
    return createMetallicCaeMaterial(heroPbrTextures, {
      colormap,
      opacity: Math.max(0.85, opacity),
      metalBlendThreshold: 0,
      colormapOpacity: Math.max(0.92, colormapOpacity),
      polygonOffset: false,
      contourBands,
      gl: rendererGl,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMetallicPbr, heroPbrTextures, rendererGl]);

  useEffect(() => {
    return () => {
      baseMetallicMaterial?.dispose();
    };
  }, [baseMetallicMaterial]);

  useEffect(() => {
    return () => {
      isoMetallicMaterial?.dispose();
    };
  }, [isoMetallicMaterial]);

  const effectiveBuffer = useMemo(() => {
    if (timestepFrames && timestepFrames.length > 0) {
      const clampedIdx = Math.min(timestepFrames.length - 1, Math.max(0, Math.floor(activeFrameIndex)));
      return timestepFrames[clampedIdx] ?? vtkBuffer;
    }
    return vtkBuffer;
  }, [timestepFrames, activeFrameIndex, vtkBuffer]);

  const parsed = useMemo(
    () =>
      parseVtkXmlGeometry(
        effectiveBuffer,
        activeField,
        showVectors,
        showStreamlines,
        deformationScale,
        effectiveIsoEnabled,
        isoThreshold,
        slicePlane,
        colormap,
        logScale,
        clampMin,
        clampMax,
        streamlineCount,
        dataLocation,
        contourBands,
      ),
    [
      effectiveBuffer,
      activeField,
      showVectors,
      showStreamlines,
      deformationScale,
      effectiveIsoEnabled,
      isoThreshold,
      slicePlane,
      colormap,
      logScale,
      clampMin,
      clampMax,
      streamlineCount,
      dataLocation,
      contourBands,
    ],
  );

  const flowTracers = useMemo(() => {
    if (!animateFlow || !parsed?.streamlineGeometry) return null;
    const polylines = parsed.streamlineGeometry.userData.polylines as Float32Array[] | undefined;
    const polylineColors = parsed.streamlineGeometry.userData.polylineColors as Float32Array[] | undefined;
    if (!polylines || polylines.length === 0) return null;

    const particlesPerLine = 4;
    const totalParticles = polylines.length * particlesPerLine;
    const positions = new Float32Array(totalParticles * 3);
    const colors = new Float32Array(totalParticles * 3);
    const phases = new Float32Array(totalParticles);
    const speeds = new Float32Array(totalParticles);
    const lineIndices = new Uint32Array(totalParticles);

    let idx = 0;
    for (let l = 0; l < polylines.length; l++) {
      const poly = polylines[l]!;
      const polyCols = polylineColors?.[l];
      const segCount = Math.max(1, poly.length / 3 - 1);
      for (let p = 0; p < particlesPerLine; p++) {
        const phase = ((p + ((l * 0.37) % 1)) / particlesPerLine) % 1;
        phases[idx] = phase;
        speeds[idx] = 0.28 + ((l * 0.07 + p * 0.11) % 0.16);
        lineIndices[idx] = l;

        const fIdx = phase * segCount;
        const sIdx = Math.min(segCount - 1, Math.floor(fIdx));
        const frac = fIdx - sIdx;
        const a = sIdx * 3;
        const b = (sIdx + 1) * 3;
        positions[idx * 3] = poly[a]! + (poly[b]! - poly[a]!) * frac;
        positions[idx * 3 + 1] = poly[a + 1]! + (poly[b + 1]! - poly[a + 1]!) * frac;
        positions[idx * 3 + 2] = poly[a + 2]! + (poly[b + 2]! - poly[a + 2]!) * frac;

        if (polyCols && polyCols.length >= b + 3) {
          colors[idx * 3] = polyCols[a]! + (polyCols[b]! - polyCols[a]!) * frac;
          colors[idx * 3 + 1] = polyCols[a + 1]! + (polyCols[b + 1]! - polyCols[a + 1]!) * frac;
          colors[idx * 3 + 2] = polyCols[a + 2]! + (polyCols[b + 2]! - polyCols[a + 2]!) * frac;
        } else {
          const [r, g, bCol] = sampleScientificColormap(phase, colormap);
          colors[idx * 3] = r;
          colors[idx * 3 + 1] = g;
          colors[idx * 3 + 2] = bCol;
        }
        idx++;
      }
    }

    if (!parsed.streamlineGeometry.boundingSphere) {
      parsed.streamlineGeometry.computeBoundingSphere();
    }
    const radius = parsed.streamlineGeometry.boundingSphere?.radius ?? 1;
    const particleSize = Math.max(0.032, radius * 0.048);

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
    return { geometry, polylines, phases, speeds, lineIndices, particleSize };
  }, [animateFlow, parsed, colormap]);

  const streamlineArrowsRef = useRef<THREE.InstancedMesh | null>(null);
  const arrowScratch = useMemo(
    () => ({
      pos: new THREE.Vector3(),
      dir: new THREE.Vector3(),
      color: new THREE.Color(),
      quat: new THREE.Quaternion(),
      mat4: new THREE.Matrix4(),
      up: new THREE.Vector3(0, 1, 0),
      scale: new THREE.Vector3(1, 1, 1),
    }),
    [],
  );

  const arrowData = useMemo(() => {
    if (!showStreamlines || !showStreamlineArrows || !parsed?.streamlineGeometry) return null;
    const polylines = parsed.streamlineGeometry.userData.polylines as Float32Array[] | undefined;
    const polylineColors = parsed.streamlineGeometry.userData.polylineColors as Float32Array[] | undefined;
    const tubeRadius = (parsed.streamlineGeometry.userData.tubeRadius as number | undefined) ?? 0.003;
    if (!polylines || polylines.length === 0) return null;

    const arrowsPerLine = 3;
    const count = computeStreamlineArrowCount(polylines, arrowsPerLine);
    if (count === 0) return null;

    const phases = new Float32Array(count);
    const speeds = new Float32Array(count);
    const lineIndices = new Uint32Array(count);

    let idx = 0;
    for (let l = 0; l < polylines.length; l++) {
      if ((polylines[l]?.length ?? 0) < 6) continue;
      for (let a = 0; a < arrowsPerLine; a++) {
        phases[idx] = (a + 0.5) / arrowsPerLine;
        speeds[idx] = 0.24 + ((l * 0.05) % 0.12);
        lineIndices[idx] = l;
        idx++;
      }
    }

    const coneGeo = new THREE.ConeGeometry(tubeRadius * 2.5, tubeRadius * 7.2, 10);
    return { count, polylines, polylineColors, phases, speeds, lineIndices, coneGeo };
  }, [showStreamlines, showStreamlineArrows, parsed]);

  useEffect(() => {
    const mesh = streamlineArrowsRef.current;
    if (!mesh || !arrowData) return;
    const { pos, dir, color, quat, mat4, up, scale } = arrowScratch;
    for (let i = 0; i < arrowData.count; i++) {
      const l = arrowData.lineIndices[i]!;
      const poly = arrowData.polylines[l]!;
      const cols = arrowData.polylineColors?.[l];
      samplePolylinePose(poly, cols, arrowData.phases[i]!, pos, dir, color);
      quat.setFromUnitVectors(up, dir);
      mat4.compose(pos, quat, scale);
      mesh.setMatrixAt(i, mat4);
      mesh.setColorAt(i, color);
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  }, [arrowData, arrowScratch]);

  useEffect(() => {
    return () => {
      arrowData?.coneGeo.dispose();
    };
  }, [arrowData]);

  useEffect(() => {
    return () => {
      parsed?.geometry?.dispose();
      parsed?.isoGeometry?.dispose();
      parsed?.isoContourGeometry?.dispose();
      parsed?.vectorGeometry?.dispose();
      parsed?.streamlineGeometry?.dispose();
      parsed?.streamlineTubeGeometry?.dispose();
    };
  }, [parsed]);

  useEffect(() => {
    return () => {
      flowTracers?.geometry.dispose();
    };
  }, [flowTracers]);

  useEffect(() => {
    if (animateDeformation || !parsed?.geometry) return;
    const basePositions = parsed.geometry.userData.basePositions as Float32Array | undefined;
    const displacements = parsed.geometry.userData.displacements as Float32Array | undefined;
    const posAttr = parsed.geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
    if (!basePositions || !displacements || !posAttr) return;
    const arr = posAttr.array as Float32Array;
    for (let i = 0; i < arr.length; i++) {
      arr[i] = basePositions[i]! + displacements[i]! * deformationScale;
    }
    posAttr.needsUpdate = true;
  }, [animateDeformation, deformationScale, parsed?.geometry]);

  useFrame((state, delta) => {
    if (animateDeformation && deformationScale > 0 && parsed?.geometry) {
      const basePositions = parsed.geometry.userData.basePositions as Float32Array | undefined;
      const displacements = parsed.geometry.userData.displacements as Float32Array | undefined;
      const posAttr = parsed.geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
      if (basePositions && displacements && posAttr) {
        const factor = deformationScale * (0.5 + 0.5 * Math.sin(state.clock.elapsedTime * 2.6));
        const arr = posAttr.array as Float32Array;
        const len = arr.length;
        for (let i = 0; i < len; i++) {
          arr[i] = basePositions[i]! + displacements[i]! * factor;
        }
        posAttr.needsUpdate = true;
      }
    }

    if (animateFlow && (flowTracers || (arrowData && streamlineArrowsRef.current))) {
      const dt = Math.min(delta, 0.05);
      if (flowTracers) {
        const posAttr = flowTracers.geometry.getAttribute("position") as THREE.BufferAttribute | undefined;
        if (posAttr) {
          const arr = posAttr.array as Float32Array;
          const { polylines, phases, speeds, lineIndices } = flowTracers;
          const count = phases.length;
          for (let i = 0; i < count; i++) {
            const t = (phases[i]! + dt * speeds[i]!) % 1;
            phases[i] = t;
            const poly = polylines[lineIndices[i]!]!;
            const segCount = Math.max(1, poly.length / 3 - 1);
            const fIdx = t * segCount;
            const sIdx = Math.min(segCount - 1, Math.floor(fIdx));
            const frac = fIdx - sIdx;
            const a = sIdx * 3;
            const b = (sIdx + 1) * 3;
            arr[i * 3] = poly[a]! + (poly[b]! - poly[a]!) * frac;
            arr[i * 3 + 1] = poly[a + 1]! + (poly[b + 1]! - poly[a + 1]!) * frac;
            arr[i * 3 + 2] = poly[a + 2]! + (poly[b + 2]! - poly[a + 2]!) * frac;
          }
          posAttr.needsUpdate = true;
        }
      }

      const arrowMesh = streamlineArrowsRef.current;
      if (arrowData && arrowMesh) {
        const { pos, dir, color, quat, mat4, up, scale } = arrowScratch;
        for (let i = 0; i < arrowData.count; i++) {
          const t = (arrowData.phases[i]! + dt * arrowData.speeds[i]!) % 1;
          arrowData.phases[i] = t;
          const l = arrowData.lineIndices[i]!;
          const poly = arrowData.polylines[l]!;
          const cols = arrowData.polylineColors?.[l];
          samplePolylinePose(poly, cols, t, pos, dir, color);
          quat.setFromUnitVectors(up, dir);
          mat4.compose(pos, quat, scale);
          arrowMesh.setMatrixAt(i, mat4);
          arrowMesh.setColorAt(i, color);
        }
        arrowMesh.instanceMatrix.needsUpdate = true;
        if (arrowMesh.instanceColor) arrowMesh.instanceColor.needsUpdate = true;
      }
    }
  });

  const baseOpacity = effectiveIsoEnabled && parsed?.isoGeometry ? Math.min(opacity, 0.22) : opacity;

  useEffect(() => {
    const lutTex = getColormapLutTexture(colormap, rendererGl);
    const caeEnabled = parsed?.hasScalarField ? 1.0 : 0.0;
    const effectiveBands = contourBands ?? 0;
    if (baseMetallicMaterial) {
      const uniforms = baseMetallicMaterial.userData.caeUniforms as MetallicCaeUniforms | undefined;
      if (uniforms) {
        uniforms.uCaeLut.value = lutTex;
        uniforms.uMetalBlendThreshold.value = metalBlendThreshold;
        uniforms.uColormapOpacity.value = colormapOpacity;
        uniforms.uCaeEnabled.value = caeEnabled;
        uniforms.uContourBands.value = effectiveBands;
      }
      const nextTransparent = baseOpacity < 1;
      if (baseMetallicMaterial.transparent !== nextTransparent) {
        baseMetallicMaterial.transparent = nextTransparent;
        baseMetallicMaterial.needsUpdate = true;
      }
      baseMetallicMaterial.opacity = baseOpacity;
    }
    if (isoMetallicMaterial) {
      const uniforms = isoMetallicMaterial.userData.caeUniforms as MetallicCaeUniforms | undefined;
      if (uniforms) {
        uniforms.uCaeLut.value = lutTex;
        uniforms.uColormapOpacity.value = Math.max(0.92, colormapOpacity);
        uniforms.uCaeEnabled.value = caeEnabled;
        uniforms.uContourBands.value = effectiveBands;
      }
      const isoOpacity = Math.max(0.85, opacity);
      const nextTransparent = isoOpacity < 1;
      if (isoMetallicMaterial.transparent !== nextTransparent) {
        isoMetallicMaterial.transparent = nextTransparent;
        isoMetallicMaterial.needsUpdate = true;
      }
      isoMetallicMaterial.opacity = isoOpacity;
    }
  }, [
    baseMetallicMaterial,
    isoMetallicMaterial,
    colormap,
    metalBlendThreshold,
    colormapOpacity,
    baseOpacity,
    opacity,
    contourBands,
    rendererGl,
    parsed?.hasScalarField,
  ]);

  const probeScratch = useMemo(
    () => ({
      localPt: new THREE.Vector3(),
      vA: new THREE.Vector3(),
      vB: new THREE.Vector3(),
      vC: new THREE.Vector3(),
      bary: new THREE.Vector3(),
    }),
    [],
  );

  if (!parsed) return null;

  const resolvedUnit = propUnit ?? fieldUnits?.[parsed.scalarName] ?? parsed.unit;

  const handlePointerProbe = (
    geom: THREE.BufferGeometry,
    e: {
      stopPropagation: () => void;
      face?: { a: number; b: number; c: number } | null | undefined;
      object?: THREE.Object3D | undefined;
      point: { x: number; y: number; z: number };
      clientX: number;
      clientY: number;
    },
  ) => {
    e.stopPropagation();
    if (!parsed.hasScalarField) {
      setProbe(null);
      onProbePoint?.(null);
      return;
    }
    const vScalars = geom.userData.vertexScalars as Float32Array | undefined;
    let val = NaN;
    if (e.face && vScalars) {
      const { a, b, c } = e.face;
      const posAttr = geom.getAttribute("position") as THREE.BufferAttribute | undefined;
      const sa = vScalars[a] ?? NaN;
      const sb = vScalars[b] ?? NaN;
      const sc = vScalars[c] ?? NaN;
      if (posAttr && Number.isFinite(sa) && Number.isFinite(sb) && Number.isFinite(sc)) {
        const { localPt, vA, vB, vC, bary } = probeScratch;
        localPt.set(e.point.x, e.point.y, e.point.z);
        if (e.object && typeof e.object.worldToLocal === "function") {
          e.object.worldToLocal(localPt);
        }
        vA.fromBufferAttribute(posAttr, a);
        vB.fromBufferAttribute(posAttr, b);
        vC.fromBufferAttribute(posAttr, c);
        if (THREE.Triangle.getBarycoord(localPt, vA, vB, vC, bary)) {
          val = bary.x * sa + bary.y * sb + bary.z * sc;
        } else {
          val = sa;
        }
      } else {
        val = Number.isFinite(sa) ? sa : Number.isFinite(sb) ? sb : sc;
      }
    }
    const point: [number, number, number] = [e.point.x, e.point.y, e.point.z];
    setProbe({ pos: point, value: val, scalarName: parsed.scalarName, unit: resolvedUnit });
    onProbePoint?.({
      point,
      scalarName: parsed.scalarName,
      value: val,
      unit: resolvedUnit,
      screenX: e.clientX,
      screenY: e.clientY,
    });
  };

  const handlePointerOut = () => {
    setProbe(null);
    onProbePoint?.(null);
  };

  return (
    <group>
      <mesh
        geometry={parsed.geometry}
        material={isMetallicPbr && baseMetallicMaterial ? baseMetallicMaterial : undefined}
        onPointerMove={(e) => handlePointerProbe(parsed.geometry, e)}
        onClick={(e) => handlePointerProbe(parsed.geometry, e)}
        onPointerOut={handlePointerOut}
      >
        {!isMetallicPbr && (
          <meshStandardMaterial
            vertexColors
            transparent={baseOpacity < 1}
            opacity={baseOpacity}
            roughness={0.3}
            metalness={0.15}
            polygonOffset
            polygonOffsetFactor={1}
            polygonOffsetUnits={1}
            side={THREE.DoubleSide}
          />
        )}
      </mesh>
      <CadEdgeOverlay
        geometry={parsed.geometry}
        opacity={
          isMetallicPbr
            ? effectiveIsoEnabled && parsed.isoGeometry
              ? 0.08
              : 0.18
            : effectiveIsoEnabled && parsed.isoGeometry
              ? 0.25
              : 0.65
        }
      />
      {parsed.isoGeometry && (
        <mesh
          geometry={parsed.isoGeometry}
          material={isMetallicPbr && isoMetallicMaterial ? isoMetallicMaterial : undefined}
          onPointerMove={(e) => handlePointerProbe(parsed.isoGeometry!, e)}
          onClick={(e) => handlePointerProbe(parsed.isoGeometry!, e)}
          onPointerOut={handlePointerOut}
        >
          {!isMetallicPbr && (
            <meshStandardMaterial
              vertexColors
              transparent={opacity < 1}
              opacity={Math.max(0.85, opacity)}
              roughness={0.22}
              metalness={0.2}
              side={THREE.DoubleSide}
            />
          )}
        </mesh>
      )}
      {parsed.isoContourGeometry && (
        <lineSegments geometry={parsed.isoContourGeometry}>
          <lineBasicMaterial color="#38bdf8" transparent opacity={0.95} />
        </lineSegments>
      )}
      {parsed.vectorGeometry && (
        <lineSegments geometry={parsed.vectorGeometry}>
          <lineBasicMaterial color="#2563eb" transparent opacity={0.75} />
        </lineSegments>
      )}
      {parsed.streamlineTubeGeometry ? (
        <mesh geometry={parsed.streamlineTubeGeometry}>
          <meshPhysicalMaterial
            vertexColors
            roughness={0.14}
            metalness={0.12}
            clearcoat={0.85}
            clearcoatRoughness={0.08}
            transparent
            opacity={0.88}
          />
        </mesh>
      ) : (
        parsed.streamlineGeometry && (
          <lineSegments geometry={parsed.streamlineGeometry}>
            <lineBasicMaterial vertexColors transparent opacity={0.92} />
          </lineSegments>
        )
      )}
      {arrowData && (
        <instancedMesh
          ref={streamlineArrowsRef}
          args={[arrowData.coneGeo, undefined, arrowData.count]}
          frustumCulled={false}
        >
          <meshPhysicalMaterial
            roughness={0.14}
            metalness={0.12}
            clearcoat={0.85}
            clearcoatRoughness={0.08}
            transparent
            opacity={0.94}
          />
        </instancedMesh>
      )}
      {flowTracers && (
        <points geometry={flowTracers.geometry}>
          <pointsMaterial
            vertexColors
            size={flowTracers.particleSize}
            sizeAttenuation
            transparent
            opacity={0.95}
            blending={THREE.NormalBlending}
            depthWrite={false}
          />
        </points>
      )}
      {!parsed.hasScalarField && (
        <Html fullscreen style={{ pointerEvents: "none" }}>
          <div
            style={{
              position: "absolute",
              top: 12,
              left: "50%",
              transform: "translateX(-50%)",
              background: "rgba(15, 23, 42, 0.9)",
              color: "#fbbf24",
              border: "1px solid rgba(245, 158, 11, 0.55)",
              borderRadius: 999,
              padding: "3px 10px",
              fontSize: 11,
              fontWeight: 600,
              fontFamily: "var(--font-mono, monospace)",
              whiteSpace: "nowrap",
              boxShadow: "0 4px 12px rgba(0,0,0,0.35)",
            }}
          >
            No matching scalar field in VTK
          </div>
        </Html>
      )}
      {isMetallicPbr && (
        <Html fullscreen style={{ pointerEvents: "none" }}>
          <div
            style={{
              position: "absolute",
              bottom: 12,
              left: 12,
              background: "rgba(15, 23, 42, 0.85)",
              color: "#cbd5e1",
              border: "1px solid rgba(148, 163, 184, 0.35)",
              borderRadius: 6,
              padding: "2px 8px",
              fontSize: 10,
              fontWeight: 600,
              fontFamily: "var(--font-mono, monospace)",
              whiteSpace: "nowrap",
            }}
          >
            {VTK_SHADING_MODE_LABELS["metallic-pbr"]}
          </div>
        </Html>
      )}
      {showMinMaxPins && parsed.hasScalarField && parsed.minExtremum && (
        <Html
          position={parsed.minExtremum.pos}
          style={{ pointerEvents: "none", transform: "translate3d(-50%, -120%, 0)" }}
        >
          <div
            style={{
              background: "rgba(15, 23, 42, 0.92)",
              color: "#e0f2fe",
              border: "1px solid rgba(56, 189, 248, 0.7)",
              borderRadius: 6,
              padding: "2px 6px",
              fontSize: 10,
              fontFamily: "var(--font-mono, monospace)",
              whiteSpace: "nowrap",
              boxShadow: "0 4px 12px rgba(0,0,0,0.45)",
            }}
          >
            <span style={{ color: "#38bdf8", fontWeight: 700 }}>MIN</span> {parsed.minExtremum.value.toFixed(4)}
            {resolvedUnit ? ` ${resolvedUnit}` : ""}
          </div>
        </Html>
      )}
      {showMinMaxPins && parsed.hasScalarField && parsed.maxExtremum && (
        <Html
          position={parsed.maxExtremum.pos}
          style={{ pointerEvents: "none", transform: "translate3d(-50%, -120%, 0)" }}
        >
          <div
            style={{
              background: "rgba(15, 23, 42, 0.92)",
              color: "#fee2e2",
              border: "1px solid rgba(248, 113, 113, 0.75)",
              borderRadius: 6,
              padding: "2px 6px",
              fontSize: 10,
              fontFamily: "var(--font-mono, monospace)",
              whiteSpace: "nowrap",
              boxShadow: "0 4px 12px rgba(0,0,0,0.45)",
            }}
          >
            <span style={{ color: "#f87171", fontWeight: 700 }}>MAX</span> {parsed.maxExtremum.value.toFixed(4)}
            {resolvedUnit ? ` ${resolvedUnit}` : ""}
          </div>
        </Html>
      )}
      {probe && (
        <Html position={probe.pos} style={{ pointerEvents: "none", transform: "translate3d(-50%, -125%, 0)" }}>
          <div
            style={{
              background: "rgba(15, 23, 42, 0.92)",
              color: "#f8fafc",
              border: "1px solid rgba(6, 182, 212, 0.55)",
              borderRadius: 8,
              padding: "4px 8px",
              fontSize: 10,
              fontFamily: "var(--font-mono, monospace)",
              whiteSpace: "nowrap",
              boxShadow: "0 6px 16px rgba(0,0,0,0.4)",
            }}
          >
            <span style={{ color: "#06b6d4", fontWeight: 700 }}>{probe.scalarName}:</span>{" "}
            {Number.isFinite(probe.value) ? probe.value.toFixed(4) : "NaN"}
            {probe.unit ? ` ${probe.unit}` : ""}
          </div>
        </Html>
      )}
    </group>
  );
}
