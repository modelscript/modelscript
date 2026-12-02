// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Structure-aware automatic camera framing for 3D CAD, Modelica MultiBody, and PCB assemblies.
 *
 * Combines:
 * 1. Rotation-aware per-component world bounds.
 * 2. 3×3 PCA shape classification (flat-horizontal, articulated-planar, tall-vertical, elongated-horizontal, compact, pcb).
 * 3. Deterministic multi-candidate viewpoint scoring (aspect match, component separation, detail visibility, hero bias).
 * 4. Exact perspective frustum fitting accounting for visible-area insets (`fitInsets`).
 */

import * as THREE from "three";
import type { CadComponent, CadSceneBounds } from "./cad-viewer-helpers";

export type ShapeArchetype =
  "pcb" | "flat-horizontal" | "articulated-planar" | "elongated-horizontal" | "tall-vertical" | "compact";

export interface AutoCameraViewport {
  width: number;
  height: number;
  fovDeg?: number | undefined;
  fitInsets?: { top: number; right: number; bottom: number; left: number } | undefined;
  fillFraction?: number | undefined;
}

export interface AutoCameraViewResult {
  direction: [number, number, number];
  target: [number, number, number];
  position: [number, number, number];
  distance: number;
  archetype: ShapeArchetype;
  near: number;
  far: number;
}

export interface ComponentWorldBox {
  name: string;
  min: [number, number, number];
  max: [number, number, number];
  center: [number, number, number];
  radius: number;
  volume: number;
  vertexCount: number;
  detailWeight: number;
  isBackground: boolean;
}

const DEG_TO_RAD = Math.PI / 180;
const BACKGROUND_NAME_RE = /^(substrate|ground|floor|plane|baseplate)$/i;
const HERO_BIAS_DIR = normalize3([1.0, 0.55, 1.15]);

function normalize3(v: [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-12) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function dot3(a: readonly [number, number, number], b: readonly [number, number, number]): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a: readonly [number, number, number], b: readonly [number, number, number]): [number, number, number] {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function hasNonZeroRotation(rot?: [number, number, number]): rot is [number, number, number] {
  if (!rot) return false;
  return Math.abs(rot[0]) > 1e-9 || Math.abs(rot[1]) > 1e-9 || Math.abs(rot[2]) > 1e-9;
}

function buildRotationMatrix(rotDeg: [number, number, number]): THREE.Matrix4 {
  const euler = new THREE.Euler(rotDeg[0] * DEG_TO_RAD, rotDeg[1] * DEG_TO_RAD, rotDeg[2] * DEG_TO_RAD, "XYZ");
  return new THREE.Matrix4().makeRotationFromEuler(euler);
}

/**
 * Compute world-space axis-aligned bounding box for a single `CadComponent`,
 * applying `scale`, `rotation` (degrees, Euler XYZ), and `position`.
 */
export function computeComponentWorldBox(comp: CadComponent): ComponentWorldBox {
  const p = comp.cad.position ?? [0, 0, 0];
  const s = comp.cad.scale ?? [1, 1, 1];
  const rot = comp.cad.rotation;
  const hasRot = hasNonZeroRotation(rot);
  const rotMat = hasRot ? buildRotationMatrix(rot) : null;
  const e = rotMat ? rotMat.elements : null;

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  const verts = comp.proceduralMesh?.vertices;
  let vertexCount = 0;

  if (verts && verts.length >= 3) {
    vertexCount = Math.floor(verts.length / 3);
    for (let i = 0; i + 2 < verts.length; i += 3) {
      const lx = verts[i]! * s[0];
      const ly = verts[i + 1]! * s[1];
      const lz = verts[i + 2]! * s[2];
      let wx: number;
      let wy: number;
      let wz: number;
      if (e) {
        wx = e[0]! * lx + e[4]! * ly + e[8]! * lz + p[0];
        wy = e[1]! * lx + e[5]! * ly + e[9]! * lz + p[1];
        wz = e[2]! * lx + e[6]! * ly + e[10]! * lz + p[2];
      } else {
        wx = lx + p[0];
        wy = ly + p[1];
        wz = lz + p[2];
      }
      if (wx < minX) minX = wx;
      if (wy < minY) minY = wy;
      if (wz < minZ) minZ = wz;
      if (wx > maxX) maxX = wx;
      if (wy > maxY) maxY = wy;
      if (wz > maxZ) maxZ = wz;
    }
  } else {
    const dims = comp.sourceMetadata?.dimensions;
    const hx = (dims ? Math.abs(dims[0]) * 0.5 : 1) * Math.abs(s[0]);
    const hy = (dims ? Math.abs(dims[1]) * 0.5 : 1) * Math.abs(s[1]);
    const hz = (dims ? Math.abs(dims[2]) * 0.5 : 1) * Math.abs(s[2]);
    if (e) {
      // Exact world-AABB half-extents of a rotated local box: sum of |R_ij| * h_j
      const ex = Math.abs(e[0]!) * hx + Math.abs(e[4]!) * hy + Math.abs(e[8]!) * hz;
      const ey = Math.abs(e[1]!) * hx + Math.abs(e[5]!) * hy + Math.abs(e[9]!) * hz;
      const ez = Math.abs(e[2]!) * hx + Math.abs(e[6]!) * hy + Math.abs(e[10]!) * hz;
      minX = p[0] - ex;
      minY = p[1] - ey;
      minZ = p[2] - ez;
      maxX = p[0] + ex;
      maxY = p[1] + ey;
      maxZ = p[2] + ez;
    } else {
      minX = p[0] - hx;
      minY = p[1] - hy;
      minZ = p[2] - hz;
      maxX = p[0] + hx;
      maxY = p[1] + hy;
      maxZ = p[2] + hz;
    }
  }

  const dx = Math.max(0.01, maxX - minX);
  const dy = Math.max(0.01, maxY - minY);
  const dz = Math.max(0.01, maxZ - minZ);
  const center: [number, number, number] = [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5];
  const radius = Math.max(0.025, Math.hypot(dx, dy, dz) * 0.5);
  const volume = dx * dy * dz;
  const detailWeight =
    Math.max(1, vertexCount / 50) + (comp.ports?.length ?? 0) * 4 + (comp.dynamicBindings?.length ?? 0) * 4;
  const isBackground = comp.shapeType === "gdsii_substrate" || BACKGROUND_NAME_RE.test(comp.name);

  return {
    name: comp.name,
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    center,
    radius,
    volume,
    vertexCount,
    detailWeight,
    isBackground,
  };
}

function buildCameraBasis(direction: readonly [number, number, number]): {
  right: [number, number, number];
  up: [number, number, number];
  forward: [number, number, number];
} {
  const forward = normalize3([direction[0], direction[1], direction[2]]);
  const worldUp: [number, number, number] = Math.abs(forward[1]) > 0.99 ? [0, 0, -1] : [0, 1, 0];
  const right = normalize3(cross3(worldUp, forward));
  const up = normalize3(cross3(forward, right));
  return { right, up, forward };
}

function resolveVisibleFrustum(viewport: AutoCameraViewport): {
  visW: number;
  visH: number;
  effectiveTanV: number;
  effectiveTanH: number;
  fill: number;
} {
  const width = viewport.width > 0 ? viewport.width : 1280;
  const height = viewport.height > 0 ? viewport.height : 720;
  const top = viewport.fitInsets?.top ?? 0;
  const right = viewport.fitInsets?.right ?? 0;
  const bottom = viewport.fitInsets?.bottom ?? 0;
  const left = viewport.fitInsets?.left ?? 0;
  const visW = Math.max(120, width - left - right);
  const visH = Math.max(120, height - top - bottom);
  const fovDeg = viewport.fovDeg && viewport.fovDeg > 1 ? viewport.fovDeg : 50;
  const tanHalfV = Math.tan((fovDeg * Math.PI) / 360);
  // `camera.setViewOffset` shifts the frustum center without altering `fov` or full `aspect = width / height`,
  // so visible half-extents scale linearly with `visH / height` and `visW / height`.
  const effectiveTanV = Math.max(1e-4, tanHalfV * (visH / height));
  const effectiveTanH = Math.max(1e-4, tanHalfV * (visW / height));
  const fill = Math.max(0.2, Math.min(0.95, viewport.fillFraction ?? 0.7));
  return { visW, visH, effectiveTanV, effectiveTanH, fill };
}

/**
 * Exact perspective frustum solve across all sample points `points`:
 * returns the minimum camera distance along `direction` from `target` so every point
 * remains inside `fillFraction` of the visible viewport (`visW × visH`).
 */
export function computeFrustumFitDistance(
  points: readonly (readonly [number, number, number])[],
  target: readonly [number, number, number],
  direction: readonly [number, number, number],
  viewport: AutoCameraViewport,
  minFallback = 0.25,
): number {
  const { effectiveTanV, effectiveTanH, fill } = resolveVisibleFrustum(viewport);
  const { right, up, forward } = buildCameraBasis(direction);

  let required = minFallback;
  let maxDepth = 0;

  for (const pt of points) {
    const rx = pt[0] - target[0];
    const ry = pt[1] - target[1];
    const rz = pt[2] - target[2];
    const x = rx * right[0] + ry * right[1] + rz * right[2];
    const y = rx * up[0] + ry * up[1] + rz * up[2];
    const z = rx * forward[0] + ry * forward[1] + rz * forward[2];
    if (z > maxDepth) maxDepth = z;

    const dxReq = Math.abs(x) / (fill * effectiveTanH);
    const dyReq = Math.abs(y) / (fill * effectiveTanV);
    const d = z + Math.max(dxReq, dyReq);
    if (d > required) required = d;
  }

  return Math.max(required, maxDepth + Math.max(0.05, minFallback * 0.2));
}

function collectBoxCorners(
  min: readonly [number, number, number],
  max: readonly [number, number, number],
): [number, number, number][] {
  return [
    [min[0], min[1], min[2]],
    [max[0], min[1], min[2]],
    [min[0], max[1], min[2]],
    [max[0], max[1], min[2]],
    [min[0], min[1], max[2]],
    [max[0], min[1], max[2]],
    [min[0], max[1], max[2]],
    [max[0], max[1], max[2]],
  ];
}

function jacobiEigen3x3(mat: [number, number, number, number, number, number, number, number, number]): {
  axes: [[number, number, number], [number, number, number], [number, number, number]];
  values: [number, number, number];
} {
  // Copy symmetric 3x3 into working matrix A and initialize V = I
  const a = [...mat];
  const v = [1, 0, 0, 0, 1, 0, 0, 0, 1];

  for (let iter = 0; iter < 30; iter++) {
    // Find largest off-diagonal element among (0,1), (0,2), (1,2)
    const a01 = Math.abs(a[1]!);
    const a02 = Math.abs(a[2]!);
    const a12 = Math.abs(a[5]!);
    let p = 0;
    let q = 1;
    let maxOff = a01;
    if (a02 > maxOff) {
      p = 0;
      q = 2;
      maxOff = a02;
    }
    if (a12 > maxOff) {
      p = 1;
      q = 2;
      maxOff = a12;
    }
    if (maxOff < 1e-12) break;

    const app = a[p * 3 + p]!;
    const aqq = a[q * 3 + q]!;
    const apq = a[p * 3 + q]!;
    const tau = (aqq - app) / (2 * apq);
    const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
    const c = 1 / Math.sqrt(1 + t * t);
    const s = t * c;

    a[p * 3 + p] = app - t * apq;
    a[q * 3 + q] = aqq + t * apq;
    a[p * 3 + q] = 0;
    a[q * 3 + p] = 0;

    for (let r = 0; r < 3; r++) {
      if (r === p || r === q) continue;
      const arp = a[r * 3 + p]!;
      const arq = a[r * 3 + q]!;
      a[r * 3 + p] = c * arp - s * arq;
      a[p * 3 + r] = a[r * 3 + p]!;
      a[r * 3 + q] = s * arp + c * arq;
      a[q * 3 + r] = a[r * 3 + q]!;
    }

    for (let r = 0; r < 3; r++) {
      const vrp = v[r * 3 + p]!;
      const vrq = v[r * 3 + q]!;
      v[r * 3 + p] = c * vrp - s * vrq;
      v[r * 3 + q] = s * vrp + c * vrq;
    }
  }

  const pairs: { val: number; axis: [number, number, number] }[] = [0, 1, 2].map((col) => ({
    val: a[col * 3 + col]!,
    axis: normalize3([v[col]!, v[3 + col]!, v[6 + col]!]),
  }));
  pairs.sort((x, y) => y.val - x.val);
  return {
    axes: [pairs[0]!.axis, pairs[1]!.axis, pairs[2]!.axis],
    values: [pairs[0]!.val, pairs[1]!.val, pairs[2]!.val],
  };
}

interface PcaResult {
  e1: [number, number, number];
  e2: [number, number, number];
  e3: [number, number, number];
  L1: number;
  L2: number;
  L3: number;
}

function computePcaShape(points: readonly (readonly [number, number, number])[]): PcaResult {
  if (points.length === 0) {
    return { e1: [1, 0, 0], e2: [0, 1, 0], e3: [0, 0, 1], L1: 1, L2: 1, L3: 1 };
  }

  let mx = 0;
  let my = 0;
  let mz = 0;
  for (const pt of points) {
    mx += pt[0];
    my += pt[1];
    mz += pt[2];
  }
  const invN = 1 / points.length;
  mx *= invN;
  my *= invN;
  mz *= invN;

  let cxx = 0;
  let cxy = 0;
  let cxz = 0;
  let cyy = 0;
  let cyz = 0;
  let czz = 0;
  for (const pt of points) {
    const dx = pt[0] - mx;
    const dy = pt[1] - my;
    const dz = pt[2] - mz;
    cxx += dx * dx;
    cxy += dx * dy;
    cxz += dx * dz;
    cyy += dy * dy;
    cyz += dy * dz;
    czz += dz * dz;
  }

  const { axes } = jacobiEigen3x3([
    cxx * invN,
    cxy * invN,
    cxz * invN,
    cxy * invN,
    cyy * invN,
    cyz * invN,
    cxz * invN,
    cyz * invN,
    czz * invN,
  ]);

  const withSpans = axes.map((axis) => {
    let minP = Infinity;
    let maxP = -Infinity;
    for (const pt of points) {
      const proj = dot3(pt, axis);
      if (proj < minP) minP = proj;
      if (proj > maxP) maxP = proj;
    }
    return { axis, span: Math.max(1e-4, maxP - minP) };
  });
  withSpans.sort((a, b) => b.span - a.span);

  return {
    e1: withSpans[0]!.axis,
    e2: withSpans[1]!.axis,
    e3: withSpans[2]!.axis,
    L1: withSpans[0]!.span,
    L2: withSpans[1]!.span,
    L3: withSpans[2]!.span,
  };
}

function classifyArchetype(components: readonly CadComponent[], pca: PcaResult): ShapeArchetype {
  if (components.some((c) => c.cad?.uri?.startsWith("pcb://"))) {
    return "pcb";
  }
  const { e1, e3, L1, L2, L3 } = pca;
  if (L3 < 0.28 * L2 && Math.abs(e3[1]) > 0.7) {
    return "flat-horizontal";
  }
  if (L3 < 0.42 * L2 && Math.abs(e3[1]) <= 0.7) {
    return "articulated-planar";
  }
  if (L1 > 1.75 * L2 && Math.abs(e1[1]) > 0.7) {
    return "tall-vertical";
  }
  if (L1 > 1.75 * L2 && Math.abs(e1[1]) <= 0.7) {
    return "elongated-horizontal";
  }
  return "compact";
}

function directionFromAzimuthElevation(azRad: number, elRad: number): [number, number, number] {
  const cosEl = Math.cos(elRad);
  return normalize3([Math.sin(azRad) * cosEl, Math.sin(elRad), Math.cos(azRad) * cosEl]);
}

function buildCandidateDirections(archetype: ShapeArchetype, pca: PcaResult): [number, number, number][] {
  let elevationsDeg: [number, number];
  switch (archetype) {
    case "flat-horizontal":
      elevationsDeg = [45, 60];
      break;
    case "articulated-planar":
    case "tall-vertical":
      elevationsDeg = [16, 28];
      break;
    case "elongated-horizontal":
    case "compact":
    case "pcb":
      elevationsDeg = [20, 32];
      break;
  }

  const candidates: [number, number, number][] = [];
  // 8 azimuths × 2 elevations
  for (let i = 0; i < 8; i++) {
    const azRad = (i * 45 * Math.PI) / 180;
    for (const elDeg of elevationsDeg) {
      candidates.push(directionFromAzimuthElevation(azRad, elDeg * DEG_TO_RAD));
    }
  }

  // 4 PCA-seeded candidates: ±30° azimuth offsets from ±e3 projected onto XZ at primary elevation
  const nx = pca.e3[0];
  const nz = pca.e3[2];
  const xzLen = Math.hypot(nx, nz);
  if (xzLen > 1e-4) {
    const baseAz = Math.atan2(nx, nz);
    const primaryElRad = elevationsDeg[0] * DEG_TO_RAD;
    const offsetRad = 30 * DEG_TO_RAD;
    for (const signAz of [baseAz, baseAz + Math.PI]) {
      candidates.push(directionFromAzimuthElevation(signAz + offsetRad, primaryElRad));
      candidates.push(directionFromAzimuthElevation(signAz - offsetRad, primaryElRad));
    }
  }

  return candidates;
}

function scoreCandidateDirection(
  dir: readonly [number, number, number],
  samplePoints: readonly (readonly [number, number, number])[],
  foregroundBoxes: readonly ComponentWorldBox[],
  target: readonly [number, number, number],
  detailOffset: readonly [number, number, number] | null,
  visAspect: number,
): number {
  const { right, up } = buildCameraBasis(dir);

  // 1. AspectMatch: reward projected 2D width/height ratio matching visible viewport aspect
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (const pt of samplePoints) {
    const rx = pt[0] - target[0];
    const ry = pt[1] - target[1];
    const rz = pt[2] - target[2];
    const u = rx * right[0] + ry * right[1] + rz * right[2];
    const v = rx * up[0] + ry * up[1] + rz * up[2];
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  const projW = Math.max(1e-4, maxU - minU);
  const projH = Math.max(1e-4, maxV - minV);
  const projAspect = projW / projH;
  const aspectRatio = Math.min(projAspect, visAspect) / Math.max(projAspect, visAspect);
  const aspectScore = aspectRatio;

  // 2. ComponentSeparation: penalize pairwise 2D overlap of foreground component bounding circles
  let separationScore = 1;
  if (foregroundBoxes.length >= 2) {
    const projected = foregroundBoxes.map((b) => {
      const rx = b.center[0] - target[0];
      const ry = b.center[1] - target[1];
      const rz = b.center[2] - target[2];
      return {
        u: rx * right[0] + ry * right[1] + rz * right[2],
        v: rx * up[0] + ry * up[1] + rz * up[2],
        r: b.radius,
      };
    });
    let overlapSum = 0;
    let pairs = 0;
    for (let i = 0; i < projected.length; i++) {
      const a = projected[i]!;
      for (let j = i + 1; j < projected.length; j++) {
        const b = projected[j]!;
        const dist2d = Math.hypot(a.u - b.u, a.v - b.v);
        const rSum = a.r + b.r;
        if (rSum > 1e-5) {
          const overlap = Math.max(0, 1 - dist2d / rSum);
          overlapSum += overlap;
        }
        pairs++;
      }
    }
    separationScore = pairs > 0 ? Math.max(0, 1 - overlapSum / pairs) : 1;
  }

  // 3. DetailVisibility: align view direction with vector from geometric center -> detail-weighted centroid
  let detailVisibilityScore = 0.5;
  if (detailOffset) {
    const alignment = dot3(dir, detailOffset);
    detailVisibilityScore = 0.5 + 0.5 * alignment;
  }

  // 4. HeroBias: gentle tie-breaker toward studio 3/4 direction
  const heroBiasScore = 0.5 + 0.5 * dot3(dir, HERO_BIAS_DIR);

  return 0.35 * aspectScore + 0.35 * separationScore + 0.18 * detailVisibilityScore + 0.12 * heroBiasScore;
}

/**
 * Compute structure-aware optimal starting camera view (direction, target, distance, position, near/far)
 * for any 3D assembly, accounting for viewport size, `fov`, and `fitInsets`.
 */
export function computeOptimalCameraView(
  components: readonly CadComponent[],
  sceneBounds: Pick<CadSceneBounds, "center" | "radius">,
  viewport: AutoCameraViewport,
): AutoCameraViewResult {
  const target: [number, number, number] = [...sceneBounds.center];
  const r = Math.max(0.05, sceneBounds.radius);
  const { visW, visH } = resolveVisibleFrustum(viewport);
  const visAspect = visW / visH;

  if (components.length === 0) {
    const dir = HERO_BIAS_DIR;
    const distance = r * Math.hypot(1.4, 1.15, 1.4);
    return {
      direction: dir,
      target,
      position: [target[0] + dir[0] * distance, target[1] + dir[1] * distance, target[2] + dir[2] * distance],
      distance,
      archetype: "compact",
      near: Math.max(0.002, r * 0.002),
      far: Math.max(1000, r * 30, distance * 10),
    };
  }

  const allBoxes = components.map(computeComponentWorldBox);
  const nonBg = allBoxes.filter((b) => !b.isBackground);
  const activeBoxes = nonBg.length > 0 ? nonBg : allBoxes;

  const pcaPoints: [number, number, number][] = [];
  for (const box of activeBoxes) {
    pcaPoints.push(...collectBoxCorners(box.min, box.max));
    pcaPoints.push(box.center);
  }

  const allFitPoints: [number, number, number][] = [];
  for (const box of allBoxes) {
    allFitPoints.push(...collectBoxCorners(box.min, box.max));
  }

  const pca = computePcaShape(pcaPoints);
  const archetype = classifyArchetype(components, pca);

  if (archetype === "pcb") {
    const dir = normalize3([0.18, 0.52, 0.96]);
    const distance = computeFrustumFitDistance(
      allFitPoints,
      target,
      dir,
      { ...viewport, fillFraction: viewport.fillFraction ?? 0.84 },
      r * 0.85,
    );
    return {
      direction: dir,
      target,
      position: [target[0] + dir[0] * distance, target[1] + dir[1] * distance, target[2] + dir[2] * distance],
      distance,
      archetype,
      near: Math.max(0.002, r * 0.002),
      far: Math.max(1000, r * 30, distance * 10),
    };
  }

  // Detail-weighted centroid vs geometric centroid
  let wx = 0;
  let wy = 0;
  let wz = 0;
  let totalWeight = 0;
  let gx = 0;
  let gy = 0;
  let gz = 0;
  for (const box of activeBoxes) {
    wx += box.center[0] * box.detailWeight;
    wy += box.center[1] * box.detailWeight;
    wz += box.center[2] * box.detailWeight;
    totalWeight += box.detailWeight;
    gx += box.center[0];
    gy += box.center[1];
    gz += box.center[2];
  }
  let detailOffset: [number, number, number] | null = null;
  if (totalWeight > 0 && activeBoxes.length > 0) {
    const ox = wx / totalWeight - gx / activeBoxes.length;
    const oy = wy / totalWeight - gy / activeBoxes.length;
    const oz = wz / totalWeight - gz / activeBoxes.length;
    if (Math.hypot(ox, oy, oz) > r * 0.03) {
      detailOffset = normalize3([ox, oy, oz]);
    }
  }

  const candidates = buildCandidateDirections(archetype, pca);
  let bestDir = HERO_BIAS_DIR;
  let bestScore = -Infinity;
  for (const cand of candidates) {
    const score = scoreCandidateDirection(cand, pcaPoints, activeBoxes, target, detailOffset, visAspect);
    if (score > bestScore) {
      bestScore = score;
      bestDir = cand;
    }
  }

  const distance = computeFrustumFitDistance(
    allFitPoints,
    target,
    bestDir,
    { ...viewport, fillFraction: viewport.fillFraction ?? 0.7 },
    r * 0.85,
  );

  return {
    direction: bestDir,
    target,
    position: [target[0] + bestDir[0] * distance, target[1] + bestDir[1] * distance, target[2] + bestDir[2] * distance],
    distance,
    archetype,
    near: Math.max(0.002, r * 0.002),
    far: Math.max(1000, r * 30, distance * 10),
  };
}
