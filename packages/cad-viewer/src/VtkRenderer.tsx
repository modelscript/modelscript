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

export interface VtkFieldSummary {
  fieldName: string;
  min: number;
  max: number;
  areaWeightedMean: number;
  surfaceIntegral: number;
  totalArea: number;
  triangleCount: number;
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
  /** Surface shading style ("metallic-pbr" for photorealistic alloy + fragment LUT; "classic" for flat vertex colors) */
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
}

const colormapLutCache = new Map<VtkColormapId, THREE.DataTexture>();

/**
 * Returns a cached 256x1 RGBA DataTexture LUT for per-fragment colormap evaluation
 * in the metallic PBR FEA/CFD shader (eliminates coarse-triangle RGB interpolation banding).
 */
export function getColormapLutTexture(colormap: VtkColormapId = "turbo"): THREE.DataTexture {
  const cached = colormapLutCache.get(colormap);
  if (cached) return cached;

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

  colormapLutCache.set(colormap, tex);
  return tex;
}

export interface MetallicCaeUniforms {
  uCaeLut: { value: THREE.DataTexture };
  uMetalBlendThreshold: { value: number };
  uColormapOpacity: { value: number };
  uCaeEnabled: { value: number };
}

export interface MetallicCaeMaterialOptions {
  colormap?: VtkColormapId | undefined;
  opacity?: number | undefined;
  metalBlendThreshold?: number | undefined;
  colormapOpacity?: number | undefined;
  polygonOffset?: boolean | undefined;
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

  const uniforms: MetallicCaeUniforms = {
    uCaeLut: { value: getColormapLutTexture(colormap) },
    uMetalBlendThreshold: { value: metalBlendThreshold },
    uColormapOpacity: { value: colormapOpacity },
    uCaeEnabled: { value: 1.0 },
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
  mat.customProgramCacheKey = () => "modelscript-cae-metallic-pbr-v1";
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uCaeLut = uniforms.uCaeLut;
    shader.uniforms.uMetalBlendThreshold = uniforms.uMetalBlendThreshold;
    shader.uniforms.uColormapOpacity = uniforms.uColormapOpacity;
    shader.uniforms.uCaeEnabled = uniforms.uCaeEnabled;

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
          "varying float vScalarNorm;",
          "void main() {",
        ].join("\n"),
      )
      .replace(
        "#include <color_fragment>",
        [
          "#include <color_fragment>",
          "float caeNormT = clamp(vScalarNorm, 0.0, 1.0);",
          "vec3 caeLutColor = texture2D(uCaeLut, vec2(caeNormT, 0.5)).rgb;",
          "float caeFieldMask = smoothstep(uMetalBlendThreshold * 0.35, max(uMetalBlendThreshold + 0.18, 0.22), caeNormT) * uColormapOpacity * uCaeEnabled;",
          "diffuseColor.rgb = mix(diffuseColor.rgb, caeLutColor, caeFieldMask);",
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
  rawCoords: number[],
  vecVals: number[],
  numPoints: number,
  numComps: number,
  numSeeds = 36,
  steps = 44,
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
    const x = rawCoords[i * 3] ?? 0;
    const y = rawCoords[i * 3 + 1] ?? 0;
    const z = rawCoords[i * 3 + 2] ?? 0;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
    const vx = vecVals[i * numComps] ?? 0;
    const vy = vecVals[i * numComps + 1] ?? 0;
    const vz = vecVals[i * numComps + 2] ?? 0;
    const mag = Math.hypot(vx, vy, vz);
    if (mag > maxMag) maxMag = mag;
  }

  const spanX = Math.max(1e-4, maxX - minX);
  const spanY = Math.max(1e-4, maxY - minY);
  const spanZ = Math.max(1e-4, maxZ - minZ);
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const ds = (2.2 * spanX) / steps;

  const sampleStep = Math.max(1, Math.floor(numPoints / 250));
  const sampleVel = (px: number, py: number, pz: number): [number, number, number] => {
    let wSum = 0;
    let vxSum = 0;
    let vySum = 0;
    let vzSum = 0;
    for (let i = 0; i < numPoints; i += sampleStep) {
      const dx = px - (rawCoords[i * 3] ?? 0);
      const dy = py - (rawCoords[i * 3 + 1] ?? 0);
      const dz = pz - (rawCoords[i * 3 + 2] ?? 0);
      const d2 = dx * dx + dy * dy + dz * dz;
      const w = 1 / (d2 + 1e-6);
      wSum += w;
      vxSum += w * (vecVals[i * numComps] ?? 0);
      vySum += w * (vecVals[i * numComps + 1] ?? 0);
      vzSum += w * (vecVals[i * numComps + 2] ?? 0);
    }
    return wSum > 0 ? [vxSum / wSum, vySum / wSum, vzSum / wSum] : [0, 0, 0];
  };

  const sampleDir = (px: number, py: number, pz: number): { dir: [number, number, number]; mag: number } => {
    const [vx, vy, vz] = sampleVel(px, py, pz);
    const mag = Math.hypot(vx, vy, vz);
    const inv = mag > 1e-6 ? 1 / mag : 0;
    let dx = inv > 0 ? vx * inv * 0.65 + 0.35 : 1.0;
    let dy = inv > 0 ? vy * inv * 0.65 : 0;
    const dz = inv > 0 ? vz * inv * 0.65 : 0;

    if (px >= minX - 0.12 * spanX && px <= maxX + 0.12 * spanX && Math.abs(py - cy) < 0.7 * spanY) {
      const signY = py >= cy ? 1 : -1;
      const prox = 1 - Math.abs(py - cy) / (0.7 * spanY);
      const chordPhase = px < cx ? 1 : -0.65;
      dy += signY * chordPhase * prox * 0.32;
    }

    const dLen = Math.hypot(dx, dy, dz) || 1;
    return {
      dir: [dx / dLen, dy / dLen, dz / dLen],
      mag,
    };
  };

  const linePositions: number[] = [];
  const lineColors: number[] = [];
  const polylines: Float32Array[] = [];
  const polylineColors: Float32Array[] = [];
  const tmpColor = new THREE.Color();

  for (let s = 0; s < numSeeds; s++) {
    const tSpan = numSeeds > 1 ? s / (numSeeds - 1) : 0.5;
    const yLayer = (s % 4) / 3;
    let px = minX - 0.55 * spanX;
    let py = minY + (-0.55 + 1.3 * yLayer) * spanY;
    let pz = minZ + (0.08 + 0.84 * tSpan) * spanZ;
    const polyPts: number[] = [px, py, pz];
    const polyCols: number[] = [0.05, 0.45, 0.72];

    for (let k = 0; k < steps; k++) {
      const {
        dir: [dx1, dy1, dz1],
        mag: mag1,
      } = sampleDir(px, py, pz);
      const {
        dir: [dx2, dy2, dz2],
      } = sampleDir(px + 0.5 * ds * dx1, py + 0.5 * ds * dy1, pz + 0.5 * ds * dz1);
      const {
        dir: [dx3, dy3, dz3],
      } = sampleDir(px + 0.5 * ds * dx2, py + 0.5 * ds * dy2, pz + 0.5 * ds * dz2);
      const {
        dir: [dx4, dy4, dz4],
      } = sampleDir(px + ds * dx3, py + ds * dy3, pz + ds * dz3);

      const nx = px + (ds / 6) * (dx1 + 2 * dx2 + 2 * dx3 + dx4);
      const ny = py + (ds / 6) * (dy1 + 2 * dy2 + 2 * dy3 + dy4);
      const nz = pz + (ds / 6) * (dz1 + 2 * dz2 + 2 * dz3 + dz4);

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
      tmpColor.setHSL((1.0 - normT) * 0.6, 0.95, 0.44);
      lineColors.push(tmpColor.r, tmpColor.g, tmpColor.b, tmpColor.r, tmpColor.g, tmpColor.b);
      polyCols.push(tmpColor.r, tmpColor.g, tmpColor.b);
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
  const fullText = new TextDecoder().decode(vtkBuffer);
  const pointsMatch = /<Points>[\s\S]*?<DataArray[^>]*>([\s\S]*?)<\/DataArray>[\s\S]*?<\/Points>/i.exec(fullText);
  if (!pointsMatch?.[1]) return [];
  const rawCoords = pointsMatch[1]
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  const numPoints = Math.floor(rawCoords.length / 3);
  if (numPoints < 2) return [];

  const pointDataBlock = /<PointData[^>]*>([\s\S]*?)<\/PointData>/i.exec(fullText)?.[1];
  const dataArrays: { attrs: string; name: string; body: string }[] = [];
  if (pointDataBlock) {
    const arrRegex = /<DataArray([^>]*)>([\s\S]*?)<\/DataArray>/gi;
    let m: RegExpExecArray | null;
    while ((m = arrRegex.exec(pointDataBlock)) !== null) {
      const attrs = m[1] ?? "";
      const name = /Name=["']([^"']+)["']/i.exec(attrs)?.[1] ?? "";
      dataArrays.push({ attrs, name, body: m[2] ?? "" });
    }
  }
  const targetField = (activeField ?? "").toLowerCase().trim();
  const matched =
    (targetField
      ? dataArrays.find((a) => targetField.includes(a.name.toLowerCase()) || a.name.toLowerCase().includes(targetField))
      : undefined) ?? dataArrays[0];
  if (!matched?.body) return [];

  const compMatch = /NumberOfComponents=["'](\d+)["']/i.exec(matched.attrs);
  const numComps = compMatch ? Math.max(1, Number.parseInt(compMatch[1]!, 10)) : 1;
  const vals = matched.body
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));

  const axisOffset = axis === "x" ? 0 : axis === "y" ? 1 : 2;
  let minA = Infinity;
  let maxA = -Infinity;
  for (let i = 0; i < numPoints; i++) {
    const c = rawCoords[i * 3 + axisOffset] ?? 0;
    if (c < minA) minA = c;
    if (c > maxA) maxA = c;
  }
  const spanA = Math.max(1e-6, maxA - minA);
  const sums = new Float64Array(numBins);
  const counts = new Uint32Array(numBins);

  for (let i = 0; i < numPoints; i++) {
    const c = rawCoords[i * 3 + axisOffset] ?? 0;
    const bin = Math.min(numBins - 1, Math.max(0, Math.floor(((c - minA) / spanA) * numBins)));
    let scalar = 0;
    if (numComps === 1) {
      scalar = vals[i] ?? 0;
    } else {
      let sq = 0;
      for (let k = 0; k < numComps; k++) {
        const v = vals[i * numComps + k] ?? 0;
        sq += v * v;
      }
      scalar = Math.sqrt(sq);
    }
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
  const fullText = new TextDecoder().decode(vtkBuffer);
  const pointsMatch = /<Points>[\s\S]*?<DataArray[^>]*>([\s\S]*?)<\/DataArray>[\s\S]*?<\/Points>/i.exec(fullText);
  if (!pointsMatch?.[1]) return null;
  const rawCoords = pointsMatch[1]
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  const numPoints = Math.floor(rawCoords.length / 3);
  if (numPoints < 3) return null;

  const polysOrCellsBlock =
    /<Polys>([\s\S]*?)<\/Polys>/i.exec(fullText)?.[1] ?? /<Cells>([\s\S]*?)<\/Cells>/i.exec(fullText)?.[1] ?? fullText;
  const connMatch = /<DataArray[^>]*Name=["']connectivity["'][^>]*>([\s\S]*?)<\/DataArray>/i.exec(polysOrCellsBlock);
  const offsetsMatch = /<DataArray[^>]*Name=["']offsets["'][^>]*>([\s\S]*?)<\/DataArray>/i.exec(polysOrCellsBlock);
  if (!connMatch?.[1] || !offsetsMatch?.[1]) return null;

  const connectivity = connMatch[1]
    .trim()
    .split(/\s+/)
    .map((s) => Number.parseInt(s, 10))
    .filter(Number.isFinite);
  const offsets = offsetsMatch[1]
    .trim()
    .split(/\s+/)
    .map((s) => Number.parseInt(s, 10))
    .filter(Number.isFinite);

  const pointDataBlock = /<PointData[^>]*>([\s\S]*?)<\/PointData>/i.exec(fullText)?.[1];
  const dataArrays: { attrs: string; name: string; body: string }[] = [];
  if (pointDataBlock) {
    const arrRegex = /<DataArray([^>]*)>([\s\S]*?)<\/DataArray>/gi;
    let m: RegExpExecArray | null;
    while ((m = arrRegex.exec(pointDataBlock)) !== null) {
      const attrs = m[1] ?? "";
      const name = /Name=["']([^"']+)["']/i.exec(attrs)?.[1] ?? "";
      dataArrays.push({ attrs, name, body: m[2] ?? "" });
    }
  }
  const targetField = (activeField ?? "").toLowerCase().trim();
  const matched =
    (targetField
      ? dataArrays.find((a) => targetField.includes(a.name.toLowerCase()) || a.name.toLowerCase().includes(targetField))
      : undefined) ?? dataArrays[0];
  if (!matched?.body) return null;

  const compMatch = /NumberOfComponents=["'](\d+)["']/i.exec(matched.attrs);
  const numComps = compMatch ? Math.max(1, Number.parseInt(compMatch[1]!, 10)) : 1;
  const vals = matched.body.trim().split(/\s+/).map(Number).filter(Number.isFinite);

  const pointScalars = new Float64Array(numPoints);
  let minVal = Infinity;
  let maxVal = -Infinity;
  for (let i = 0; i < numPoints; i++) {
    let s = 0;
    if (numComps === 1) {
      s = vals[i] ?? 0;
    } else {
      let sq = 0;
      for (let c = 0; c < numComps; c++) {
        const v = vals[i * numComps + c] ?? 0;
        sq += v * v;
      }
      s = Math.sqrt(sq);
    }
    pointScalars[i] = s;
    if (s < minVal) minVal = s;
    if (s > maxVal) maxVal = s;
  }

  let totalArea = 0;
  let surfaceIntegral = 0;
  let triangleCount = 0;
  let prevOffset = 0;
  for (const endOffset of offsets) {
    const polyVerts = connectivity.slice(prevOffset, endOffset);
    prevOffset = endOffset;
    if (polyVerts.length < 3) continue;
    const i0 = polyVerts[0]!;
    for (let k = 1; k + 1 < polyVerts.length; k++) {
      const i1 = polyVerts[k]!;
      const i2 = polyVerts[k + 1]!;
      if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= numPoints || i1 >= numPoints || i2 >= numPoints) continue;
      const ax = rawCoords[i0 * 3]!,
        ay = rawCoords[i0 * 3 + 1]!,
        az = rawCoords[i0 * 3 + 2]!;
      const bx = rawCoords[i1 * 3]! - ax,
        by = rawCoords[i1 * 3 + 1]! - ay,
        bz = rawCoords[i1 * 3 + 2]! - az;
      const cx = rawCoords[i2 * 3]! - ax,
        cy = rawCoords[i2 * 3 + 1]! - ay,
        cz = rawCoords[i2 * 3 + 2]! - az;
      const nx = by * cz - bz * cy;
      const ny = bz * cx - bx * cz;
      const nz = bx * cy - by * cx;
      const area = 0.5 * Math.hypot(nx, ny, nz);
      const avgScalar = (pointScalars[i0]! + pointScalars[i1]! + pointScalars[i2]!) / 3;
      totalArea += area;
      surfaceIntegral += avgScalar * area;
      triangleCount++;
    }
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

function parseVtkXmlGeometry(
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
): {
  geometry: THREE.BufferGeometry;
  isoGeometry: THREE.BufferGeometry | null;
  isoContourGeometry: THREE.BufferGeometry | null;
  vectorGeometry: THREE.BufferGeometry | null;
  streamlineGeometry: THREE.BufferGeometry | null;
  streamlineTubeGeometry: THREE.BufferGeometry | null;
  scalarName: string;
} | null {
  if (!vtkBuffer || vtkBuffer.length === 0) return null;

  const fullText = new TextDecoder().decode(vtkBuffer);
  if (!fullText.includes("<VTKFile") && !fullText.includes("<PolyData") && !fullText.includes("<UnstructuredGrid")) {
    return null;
  }

  const pointsMatch = /<Points>[\s\S]*?<DataArray[^>]*>([\s\S]*?)<\/DataArray>[\s\S]*?<\/Points>/i.exec(fullText);
  if (!pointsMatch?.[1]) return null;

  const rawCoords = pointsMatch[1]
    .trim()
    .split(/\s+/)
    .map(Number)
    .filter((n) => Number.isFinite(n));
  const numPoints = Math.floor(rawCoords.length / 3);
  if (numPoints < 3) return null;

  // Parse <Polys> or <Cells> connectivity & offsets
  const polysOrCellsBlock =
    /<Polys>([\s\S]*?)<\/Polys>/i.exec(fullText)?.[1] ?? /<Cells>([\s\S]*?)<\/Cells>/i.exec(fullText)?.[1] ?? fullText;
  const connMatch = /<DataArray[^>]*Name=["']connectivity["'][^>]*>([\s\S]*?)<\/DataArray>/i.exec(polysOrCellsBlock);
  const offsetsMatch = /<DataArray[^>]*Name=["']offsets["'][^>]*>([\s\S]*?)<\/DataArray>/i.exec(polysOrCellsBlock);

  const rawTriIndices: number[] = [];
  if (connMatch?.[1] && offsetsMatch?.[1]) {
    const connectivity = connMatch[1]
      .trim()
      .split(/\s+/)
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isFinite(n));
    const offsets = offsetsMatch[1]
      .trim()
      .split(/\s+/)
      .map((s) => Number.parseInt(s, 10))
      .filter((n) => Number.isFinite(n));

    let prevOffset = 0;
    for (const endOffset of offsets) {
      const polyVerts = connectivity.slice(prevOffset, endOffset);
      prevOffset = endOffset;
      if (polyVerts.length >= 3) {
        const v0 = polyVerts[0]!;
        for (let k = 1; k + 1 < polyVerts.length; k++) {
          rawTriIndices.push(v0, polyVerts[k]!, polyVerts[k + 1]!);
        }
      }
    }
  } else {
    // Fallback for unindexed triangle soup in <Points>
    const triCount = Math.floor(numPoints / 3);
    for (let i = 0; i < triCount * 3; i++) {
      rawTriIndices.push(i);
    }
  }

  if (rawTriIndices.length < 3) return null;

  // Parse <PointData><DataArray> scalar / vector fields
  const pointDataBlock = /<PointData[^>]*>([\s\S]*?)<\/PointData>/i.exec(fullText)?.[1];
  const dataArrays: { attrs: string; name: string; body: string }[] = [];
  if (pointDataBlock) {
    const arrRegex = /<DataArray([^>]*)>([\s\S]*?)<\/DataArray>/gi;
    let m: RegExpExecArray | null;
    while ((m = arrRegex.exec(pointDataBlock)) !== null) {
      const attrs = m[1] ?? "";
      const name = /Name=["']([^"']+)["']/i.exec(attrs)?.[1] ?? "";
      dataArrays.push({ attrs, name, body: m[2] ?? "" });
    }
  }

  const targetField = (activeField ?? "").toLowerCase().trim();
  const matchedArray =
    (targetField
      ? dataArrays.find((a) => targetField.includes(a.name.toLowerCase()) || a.name.toLowerCase().includes(targetField))
      : undefined) ?? dataArrays[0];
  const scalarName = matchedArray?.name || activeField || "Field";

  const dispArray = dataArrays.find((a) => a.name.toLowerCase().includes("displacement"));
  const dispVals =
    deformationScale > 0 && dispArray?.body
      ? dispArray.body
          .trim()
          .split(/\s+/)
          .map(Number)
          .filter((n) => Number.isFinite(n))
      : null;

  // Compute deformed coordinates once so slice plane, iso-contours, and triangles are consistent
  const deformedCoords = new Float32Array(numPoints * 3);
  for (let i = 0; i < numPoints; i++) {
    const dx = dispVals ? (dispVals[i * 3] ?? 0) * deformationScale : 0;
    const dy = dispVals ? (dispVals[i * 3 + 1] ?? 0) * deformationScale : 0;
    const dz = dispVals ? (dispVals[i * 3 + 2] ?? 0) * deformationScale : 0;
    deformedCoords[i * 3] = (rawCoords[i * 3] ?? 0) + dx;
    deformedCoords[i * 3 + 1] = (rawCoords[i * 3 + 1] ?? 0) + dy;
    deformedCoords[i * 3 + 2] = (rawCoords[i * 3 + 2] ?? 0) + dz;
  }

  // Optional 3D slice plane slab bounds
  let sliceAxisIdx = -1;
  let sliceMin = -Infinity;
  let sliceMax = Infinity;
  if (slicePlane) {
    sliceAxisIdx = slicePlane.axis === "x" ? 0 : slicePlane.axis === "y" ? 1 : 2;
    let minA = Infinity;
    let maxA = -Infinity;
    for (let i = 0; i < numPoints; i++) {
      const c = deformedCoords[i * 3 + sliceAxisIdx] ?? 0;
      if (c < minA) minA = c;
      if (c > maxA) maxA = c;
    }
    const spanA = Math.max(1e-6, maxA - minA);
    const planeCoord =
      slicePlane.position >= 0 && slicePlane.position <= 1 ? minA + slicePlane.position * spanA : slicePlane.position;
    const rawThick = slicePlane.thickness;
    const halfThick =
      rawThick !== undefined && rawThick > 0
        ? Math.max(1e-5, (rawThick <= 1 ? rawThick * spanA : rawThick) * 0.5)
        : Math.max(1e-5, spanA * 0.06);
    sliceMin = planeCoord - halfThick;
    sliceMax = planeCoord + halfThick;
  }

  const triIndices: number[] = [];
  if (sliceAxisIdx >= 0) {
    for (let t = 0; t + 2 < rawTriIndices.length; t += 3) {
      const i0 = rawTriIndices[t]!;
      const i1 = rawTriIndices[t + 1]!;
      const i2 = rawTriIndices[t + 2]!;
      const s0 = i0 >= 0 && i0 < numPoints ? i0 : 0;
      const s1 = i1 >= 0 && i1 < numPoints ? i1 : 0;
      const s2 = i2 >= 0 && i2 < numPoints ? i2 : 0;
      const c0 = deformedCoords[s0 * 3 + sliceAxisIdx] ?? 0;
      const c1 = deformedCoords[s1 * 3 + sliceAxisIdx] ?? 0;
      const c2 = deformedCoords[s2 * 3 + sliceAxisIdx] ?? 0;
      const triMin = Math.min(c0, c1, c2);
      const triMax = Math.max(c0, c1, c2);
      if (triMax >= sliceMin && triMin <= sliceMax) {
        triIndices.push(s0, s1, s2);
      }
    }
  } else {
    for (let i = 0; i < rawTriIndices.length; i++) {
      triIndices.push(rawTriIndices[i]!);
    }
  }

  const pointScalars = new Float32Array(numPoints);
  let vectorGeometry: THREE.BufferGeometry | null = null;
  let streamlineGeometry: THREE.BufferGeometry | null = null;
  let streamlineTubeGeometry: THREE.BufferGeometry | null = null;

  if (matchedArray?.body) {
    const compMatch = /NumberOfComponents=["'](\d+)["']/i.exec(matchedArray.attrs);
    const numComps = compMatch ? Math.max(1, Number.parseInt(compMatch[1]!, 10)) : 1;
    const rawVals = matchedArray.body
      .trim()
      .split(/\s+/)
      .map(Number)
      .filter((n) => Number.isFinite(n));

    for (let i = 0; i < numPoints; i++) {
      if (numComps === 1) {
        pointScalars[i] = rawVals[i] ?? 0;
      } else {
        let sumSq = 0;
        for (let c = 0; c < numComps; c++) {
          const v = rawVals[i * numComps + c] ?? 0;
          sumSq += v * v;
        }
        pointScalars[i] = Math.sqrt(sumSq);
      }
    }

    if (showVectors && numComps >= 3) {
      const step = Math.max(1, Math.floor(numPoints / 140));
      const vecVerts: number[] = [];
      let maxMag = 1e-6;
      for (let i = 0; i < numPoints; i += step) {
        if (pointScalars[i]! > maxMag) maxMag = pointScalars[i]!;
      }
      for (let i = 0; i < numPoints; i += step) {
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

    if (showStreamlines && numComps >= 3) {
      streamlineGeometry = computeRk4Streamlines(rawCoords, rawVals, numPoints, numComps, streamlineCount);
      if (streamlineGeometry) {
        const polylines = streamlineGeometry.userData.polylines as Float32Array[] | undefined;
        const polylineColors = streamlineGeometry.userData.polylineColors as Float32Array[] | undefined;
        const tubeRadius = (streamlineGeometry.userData.tubeRadius as number | undefined) ?? 0.003;
        if (polylines && polylines.length > 0) {
          streamlineTubeGeometry = buildStreamlineTubeGeometry(polylines, polylineColors, tubeRadius);
        }
      }
    }
  } else {
    for (let i = 0; i < numPoints; i++) {
      const x = rawCoords[i * 3] ?? 0;
      const y = rawCoords[i * 3 + 1] ?? 0;
      const z = rawCoords[i * 3 + 2] ?? 0;
      pointScalars[i] = Math.hypot(x, y, z);
    }
  }

  let minScalar = Infinity;
  let maxScalar = -Infinity;
  for (let i = 0; i < numPoints; i++) {
    const val = pointScalars[i]!;
    if (val < minScalar) minScalar = val;
    if (val > maxScalar) maxScalar = val;
  }
  const span = Math.max(1e-6, maxScalar - minScalar);

  const positions = new Float32Array(triIndices.length * 3);
  const colors = new Float32Array(triIndices.length * 3);
  const scalarNorms = new Float32Array(triIndices.length);
  const vertexScalars = new Float32Array(triIndices.length);
  const basePositions = dispVals ? new Float32Array(triIndices.length * 3) : null;
  const displacements = dispVals ? new Float32Array(triIndices.length * 3) : null;
  const tmpColor = new THREE.Color();

  const effMin = clampMin !== undefined && Number.isFinite(clampMin) ? clampMin : minScalar;
  const effMax = clampMax !== undefined && Number.isFinite(clampMax) ? clampMax : maxScalar;
  const effSpan = Math.max(1e-6, effMax - effMin);
  const logMin = logScale ? Math.log10(Math.max(1e-6, Math.abs(effMin))) : 0;
  const logMax = logScale ? Math.log10(Math.max(1e-6, Math.abs(effMax))) : 1;
  const logSpan = Math.max(1e-6, logMax - logMin);

  for (let i = 0; i < triIndices.length; i++) {
    const ptIdx = triIndices[i]!;
    const safeIdx = ptIdx >= 0 && ptIdx < numPoints ? ptIdx : 0;
    positions[i * 3] = deformedCoords[safeIdx * 3] ?? 0;
    positions[i * 3 + 1] = deformedCoords[safeIdx * 3 + 1] ?? 0;
    positions[i * 3 + 2] = deformedCoords[safeIdx * 3 + 2] ?? 0;

    if (basePositions && displacements && dispVals) {
      basePositions[i * 3] = rawCoords[safeIdx * 3] ?? 0;
      basePositions[i * 3 + 1] = rawCoords[safeIdx * 3 + 1] ?? 0;
      basePositions[i * 3 + 2] = rawCoords[safeIdx * 3 + 2] ?? 0;
      displacements[i * 3] = dispVals[safeIdx * 3] ?? 0;
      displacements[i * 3 + 1] = dispVals[safeIdx * 3 + 1] ?? 0;
      displacements[i * 3 + 2] = dispVals[safeIdx * 3 + 2] ?? 0;
    }

    const scalar = pointScalars[safeIdx] ?? minScalar;
    vertexScalars[i] = scalar;
    const normT = logScale
      ? Math.min(1, Math.max(0, (Math.log10(Math.max(1e-6, Math.abs(scalar))) - logMin) / logSpan))
      : Math.min(1, Math.max(0, (scalar - effMin) / effSpan));
    scalarNorms[i] = normT;
    const [r, g, b] = sampleScientificColormap(normT, colormap);
    colors[i * 3] = r;
    colors[i * 3 + 1] = g;
    colors[i * 3 + 2] = b;
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute("aScalarNorm", new THREE.BufferAttribute(scalarNorms, 1));
  geometry.userData.vertexScalars = vertexScalars;
  if (basePositions && displacements) {
    geometry.userData.basePositions = basePositions;
    geometry.userData.displacements = displacements;
  }
  if (triIndices.length >= 3) {
    geometry.computeVertexNormals();
    ensureGeometryBrushedUvs(geometry);
  }

  // Optional iso-surface & exact iso-contour extraction (Q-criterion, lambda2, vorticity, shock, von Mises)
  let isoGeometry: THREE.BufferGeometry | null = null;
  let isoContourGeometry: THREE.BufferGeometry | null = null;

  if (isoSurfaceEnabled && triIndices.length >= 3) {
    const physThreshold =
      isoThreshold === undefined
        ? minScalar + 0.5 * span
        : isoThreshold >= 0 && isoThreshold <= 1 && (minScalar < 0 || maxScalar > 1.0001 || span > 1.0001)
          ? minScalar + isoThreshold * span
          : isoThreshold;

    const isoPos: number[] = [];
    const isoCol: number[] = [];
    const isoNorms: number[] = [];
    const isoScalars: number[] = [];
    const contourPts: number[] = [];

    const interpEdge = (aIdx: number, bIdx: number, sa: number, sb: number): [number, number, number] | null => {
      const crosses = (sa <= physThreshold && sb >= physThreshold) || (sb <= physThreshold && sa >= physThreshold);
      if (!crosses || Math.abs(sb - sa) < 1e-12) return null;
      const t = Math.min(1, Math.max(0, (physThreshold - sa) / (sb - sa)));
      const ax = deformedCoords[aIdx * 3] ?? 0;
      const ay = deformedCoords[aIdx * 3 + 1] ?? 0;
      const az = deformedCoords[aIdx * 3 + 2] ?? 0;
      const bx = deformedCoords[bIdx * 3] ?? 0;
      const by = deformedCoords[bIdx * 3 + 1] ?? 0;
      const bz = deformedCoords[bIdx * 3 + 2] ?? 0;
      return [ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t];
    };

    for (let t = 0; t + 2 < triIndices.length; t += 3) {
      const i0 = triIndices[t]!;
      const i1 = triIndices[t + 1]!;
      const i2 = triIndices[t + 2]!;
      const s0 = i0 >= 0 && i0 < numPoints ? i0 : 0;
      const s1 = i1 >= 0 && i1 < numPoints ? i1 : 0;
      const s2 = i2 >= 0 && i2 < numPoints ? i2 : 0;
      const v0 = pointScalars[s0] ?? 0;
      const v1 = pointScalars[s1] ?? 0;
      const v2 = pointScalars[s2] ?? 0;

      const maxV = Math.max(v0, v1, v2);
      const minV = Math.min(v0, v1, v2);
      const avgV = (v0 + v1 + v2) / 3;
      const straddles = minV <= physThreshold && maxV >= physThreshold;

      if (avgV >= physThreshold || straddles) {
        const triVerts = [s0, s1, s2];
        const triVals = [v0, v1, v2];
        for (let k = 0; k < 3; k++) {
          const vi = triVerts[k]!;
          const sv = triVals[k]!;
          isoPos.push(deformedCoords[vi * 3] ?? 0, deformedCoords[vi * 3 + 1] ?? 0, deformedCoords[vi * 3 + 2] ?? 0);
          isoScalars.push(sv);
          const normT = Math.min(1, Math.max(0, (sv - minScalar) / span));
          isoNorms.push(normT);
          tmpColor.setHSL((1.0 - normT) * 0.66, 0.95, straddles ? 0.62 : 0.54);
          isoCol.push(tmpColor.r, tmpColor.g, tmpColor.b);
        }
      }

      if (straddles) {
        const hits: [number, number, number][] = [];
        const e01 = interpEdge(s0, s1, v0, v1);
        const e12 = interpEdge(s1, s2, v1, v2);
        const e20 = interpEdge(s2, s0, v2, v0);
        if (e01) hits.push(e01);
        if (e12) hits.push(e12);
        if (e20) hits.push(e20);
        if (hits.length >= 2) {
          contourPts.push(hits[0]![0], hits[0]![1], hits[0]![2], hits[1]![0], hits[1]![1], hits[1]![2]);
        }
      }
    }

    if (isoPos.length >= 9) {
      isoGeometry = new THREE.BufferGeometry();
      isoGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(isoPos), 3));
      isoGeometry.setAttribute("color", new THREE.BufferAttribute(new Float32Array(isoCol), 3));
      isoGeometry.setAttribute("aScalarNorm", new THREE.BufferAttribute(new Float32Array(isoNorms), 1));
      isoGeometry.userData.vertexScalars = new Float32Array(isoScalars);
      isoGeometry.computeVertexNormals();
      ensureGeometryBrushedUvs(isoGeometry);
    }
    if (contourPts.length >= 6) {
      isoContourGeometry = new THREE.BufferGeometry();
      isoContourGeometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(contourPts), 3));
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
  showVectors = false,
  showStreamlines = false,
  streamlineCount = 36,
  showStreamlineArrows = true,
  deformationScale = 0,
  animateDeformation = false,
  animateFlow = false,
  isoSurfaceEnabled = false,
  isoThreshold,
  slicePlane = null,
  onProbePoint,
  timestepFrames,
  activeFrameIndex = 0,
  colormap = "turbo",
  shadingMode = "metallic-pbr",
  metalBlendThreshold = 0.12,
  colormapOpacity = 0.86,
  logScale = false,
  clampMin,
  clampMax,
}: VtkRendererProps) {
  const [probe, setProbe] = useState<{ pos: [number, number, number]; value: number; scalarName: string } | null>(null);
  const gl = useThree((s) => s.gl);

  const heroPbrTextures = useMemo(() => {
    const maybeGl = gl as unknown as { capabilities?: { getMaxAnisotropy?: unknown } } | null | undefined;
    if (!maybeGl?.capabilities?.getMaxAnisotropy) return null;
    return getCachedHeroPbrTextures(gl as THREE.WebGLRenderer);
  }, [gl]);

  const isMetallicPbr = shadingMode === "metallic-pbr";

  const baseMetallicMaterial = useMemo(() => {
    if (!isMetallicPbr) return null;
    return createMetallicCaeMaterial(heroPbrTextures, {
      colormap,
      opacity,
      metalBlendThreshold,
      colormapOpacity,
      polygonOffset: true,
    });
    // Dynamic props (colormap, opacity, threshold, colormapOpacity) are synced below without rebuilding shader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMetallicPbr, heroPbrTextures]);

  const isoMetallicMaterial = useMemo(() => {
    if (!isMetallicPbr) return null;
    return createMetallicCaeMaterial(heroPbrTextures, {
      colormap,
      opacity: Math.max(0.85, opacity),
      metalBlendThreshold: 0,
      colormapOpacity: Math.max(0.92, colormapOpacity),
      polygonOffset: false,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isMetallicPbr, heroPbrTextures]);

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
        isoSurfaceEnabled,
        isoThreshold,
        slicePlane,
        colormap,
        logScale,
        clampMin,
        clampMax,
        streamlineCount,
      ),
    [
      effectiveBuffer,
      activeField,
      showVectors,
      showStreamlines,
      deformationScale,
      isoSurfaceEnabled,
      isoThreshold,
      slicePlane,
      colormap,
      logScale,
      clampMin,
      clampMax,
      streamlineCount,
    ],
  );

  const flowTracers = useMemo(() => {
    if (!animateFlow || !parsed?.streamlineGeometry) return null;
    const polylines = parsed.streamlineGeometry.userData.polylines as Float32Array[] | undefined;
    if (!polylines || polylines.length === 0) return null;

    const particlesPerLine = 4;
    const totalParticles = polylines.length * particlesPerLine;
    const positions = new Float32Array(totalParticles * 3);
    const colors = new Float32Array(totalParticles * 3);
    const phases = new Float32Array(totalParticles);
    const speeds = new Float32Array(totalParticles);
    const lineIndices = new Uint32Array(totalParticles);
    const tmpColor = new THREE.Color();

    let idx = 0;
    for (let l = 0; l < polylines.length; l++) {
      const poly = polylines[l]!;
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

        tmpColor.setHSL(0.55 + (p / particlesPerLine) * 0.03, 0.95, 0.42);
        colors[idx * 3] = tmpColor.r;
        colors[idx * 3 + 1] = tmpColor.g;
        colors[idx * 3 + 2] = tmpColor.b;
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
  }, [animateFlow, parsed]);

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

  const baseOpacity = isoSurfaceEnabled && parsed?.isoGeometry ? Math.min(opacity, 0.22) : opacity;

  useEffect(() => {
    const lutTex = getColormapLutTexture(colormap);
    if (baseMetallicMaterial) {
      const uniforms = baseMetallicMaterial.userData.caeUniforms as MetallicCaeUniforms | undefined;
      if (uniforms) {
        uniforms.uCaeLut.value = lutTex;
        uniforms.uMetalBlendThreshold.value = metalBlendThreshold;
        uniforms.uColormapOpacity.value = colormapOpacity;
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
      }
      const isoOpacity = Math.max(0.85, opacity);
      const nextTransparent = isoOpacity < 1;
      if (isoMetallicMaterial.transparent !== nextTransparent) {
        isoMetallicMaterial.transparent = nextTransparent;
        isoMetallicMaterial.needsUpdate = true;
      }
      isoMetallicMaterial.opacity = isoOpacity;
    }
  }, [baseMetallicMaterial, isoMetallicMaterial, colormap, metalBlendThreshold, colormapOpacity, baseOpacity, opacity]);

  if (!parsed) return null;

  const handlePointerProbe = (
    geom: THREE.BufferGeometry,
    e: {
      stopPropagation: () => void;
      face?: { a: number } | null | undefined;
      point: { x: number; y: number; z: number };
      clientX: number;
      clientY: number;
    },
  ) => {
    e.stopPropagation();
    const vScalars = geom.userData.vertexScalars as Float32Array | undefined;
    const idx = e.face?.a ?? 0;
    const val = vScalars?.[idx] ?? 0;
    const point: [number, number, number] = [e.point.x, e.point.y, e.point.z];
    setProbe({ pos: point, value: val, scalarName: parsed.scalarName });
    onProbePoint?.({
      point,
      scalarName: parsed.scalarName,
      value: val,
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
            ? isoSurfaceEnabled && parsed.isoGeometry
              ? 0.08
              : 0.18
            : isoSurfaceEnabled && parsed.isoGeometry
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
            <span style={{ color: "#06b6d4", fontWeight: 700 }}>{probe.scalarName}:</span> {probe.value.toFixed(4)}
          </div>
        </Html>
      )}
    </group>
  );
}
