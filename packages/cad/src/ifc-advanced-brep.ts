// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — IFC4 `IfcAdvancedBrep` & Rational NURBS / Analytic Surface Tessellator.
 *
 * Implements:
 * - Cox-de Boor B-spline basis evaluation (`evaluateBSplineBasis`) and rational NURBS
 *   surface evaluation (`evaluateNurbsSurfacePoint`) with analytical partial-derivative normals.
 * - Analytic surface UV tessellation for `IFCCYLINDRICALSURFACE`, `IFCSPHERICALSURFACE`,
 *   `IFCTOROIDALSURFACE`, and planar `IFCPLANE` faces (with ear-clipping + hole bridging).
 * - Full topological B-rep traversal (`IFCADVANCEDBREP`, `IFCADVANCEDBREPWITHVOIDS`,
 *   `IFCCLOSEDSHELL`, `IFCOPENSHELL`, `IFCADVANCEDFACE`, `IFCFACEOUTERBOUND`,
 *   `IFCFACEBOUND`, `IFCEDGELOOP`, `IFCPOLYLOOP`, `IFCORIENTEDEDGE`, `IFCEDGECURVE`,
 *   `IFCVERTEXPOINT`) into indexed triangle buffers (`AdvancedBrepMeshBuffers`).
 *
 * NOTE: Intentionally imports structural types only from `./ifc-compiler.js` with zero
 * dependency on `@modelscript/ifc`.
 */

import {
  type IfcEntityRecordLike,
  type IfcIndexLike,
  type IfcParamValueLike,
  resolvePlacementMatrix,
} from "./ifc-compiler.js";
import { IDENTITY } from "./transforms.js";
import type { Mat4, Vec3 } from "./types.js";

// ── Public Types ────────────────────────────────────────────────────────

/** Options controlling UV tessellation density and edge sampling for `IfcAdvancedBrep`. */
export interface AdvancedBrepTessellationOptions {
  /** Number of UV subdivisions along U for NURBS and analytic surfaces (default `24`). */
  uSegments?: number | undefined;
  /** Number of UV subdivisions along V for NURBS and analytic surfaces (default `24`). */
  vSegments?: number | undefined;
  /** Number of segments used when sampling curved edges (default `24`). */
  curveSegments?: number | undefined;
  /** Optional override for length scale to meters (defaults to `index.units.lengthToMeter || 1`). */
  lengthScale?: number | undefined;
}

/** Indexed 3D triangle mesh buffers produced by `tessellateIfcAdvancedBrep`. */
export interface AdvancedBrepMeshBuffers {
  /** Flat vertex positions `[x0, y0, z0, ...]` in meters. */
  vertices: number[];
  /** Flat unit vertex normals `[nx0, ny0, nz0, ...]`. */
  normals: number[];
  /** Triangle vertex indices (triples). */
  indices: number[];
}

/** Rational or non-rational B-spline surface definition for NURBS evaluation. */
export interface NurbsSurfaceData {
  /** Polynomial degree along the U parameter direction. */
  uDegree: number;
  /** Polynomial degree along the V parameter direction. */
  vDegree: number;
  /** Control points grid `[uIndex][vIndex]` in meters. */
  controlPoints: readonly (readonly Vec3[])[];
  /** Expanded non-decreasing knot vector in U (`length = nu + uDegree + 1`). */
  uKnots: readonly number[];
  /** Expanded non-decreasing knot vector in V (`length = nv + vDegree + 1`). */
  vKnots: readonly number[];
  /** Optional rational weights grid `[uIndex][vIndex]`; defaults to `1.0`. */
  weights?: readonly (readonly number[])[] | undefined;
}

// ── STEP Parameter Helpers ──────────────────────────────────────────────

function unwrapTyped(v: IfcParamValueLike | undefined): IfcParamValueLike | null {
  let cur = v ?? null;
  while (cur && cur.kind === "typed") {
    cur = cur.value;
  }
  return cur;
}

function argRef(args: readonly IfcParamValueLike[], idx: number): number | null {
  const v = args[idx];
  return v && v.kind === "ref" ? v.id : null;
}

function argNum(args: readonly IfcParamValueLike[], idx: number): number | null {
  const v = unwrapTyped(args[idx]);
  return v && v.kind === "number" && Number.isFinite(v.value) ? v.value : null;
}

function argEnum(args: readonly IfcParamValueLike[], idx: number): string | undefined {
  const v = unwrapTyped(args[idx]);
  return v && v.kind === "enum" ? v.value : undefined;
}

function argList(args: readonly IfcParamValueLike[], idx: number): IfcParamValueLike[] {
  const v = args[idx];
  return v && v.kind === "list" ? v.items : [];
}

function getEntity(index: IfcIndexLike, id: number | null): IfcEntityRecordLike | undefined {
  return id !== null ? index.entitiesById.get(id) : undefined;
}

function readNumList(items: readonly IfcParamValueLike[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < items.length; i++) {
    const v = unwrapTyped(items[i]);
    if (v && v.kind === "number" && Number.isFinite(v.value)) {
      out.push(v.value);
    }
  }
  return out;
}

function readCartesianPoint3D(index: IfcIndexLike, id: number | null, scale: number): Vec3 | null {
  const ent = getEntity(index, id);
  if (!ent) return null;
  const nums = readNumList(argList(ent.args, 0));
  if (nums.length < 2) return null;
  return [nums[0]! * scale, nums[1]! * scale, (nums[2] ?? 0) * scale];
}

function readVertexPoint(index: IfcIndexLike, id: number | null, scale: number): Vec3 | null {
  const ent = getEntity(index, id);
  if (!ent) return null;
  const t = ent.type.toUpperCase();
  if (t === "IFCVERTEXPOINT") {
    return readCartesianPoint3D(index, argRef(ent.args, 0), scale);
  }
  if (t === "IFCCARTESIANPOINT") {
    return readCartesianPoint3D(index, id, scale);
  }
  return null;
}

// ── Vector & Matrix Math ────────────────────────────────────────────────

function normalizeVec3(v: Vec3): Vec3 | null {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-12) return null;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function crossVec3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function resolveOptionalPlacement(placementId: number | null, index: IfcIndexLike): Mat4 {
  return placementId !== null ? resolvePlacementMatrix(placementId, index) : IDENTITY;
}

function transformPointMat4(p: Vec3, m: Mat4): Vec3 {
  return [
    m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12],
    m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13],
    m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14],
  ];
}

function transformVectorMat4(v: Vec3, m: Mat4): Vec3 {
  return [
    m[0] * v[0] + m[4] * v[1] + m[8] * v[2],
    m[1] * v[0] + m[5] * v[1] + m[9] * v[2],
    m[2] * v[0] + m[6] * v[1] + m[10] * v[2],
  ];
}

function mat4Det3(m: Mat4): number {
  const a00 = m[0],
    a01 = m[4],
    a02 = m[8];
  const a10 = m[1],
    a11 = m[5],
    a12 = m[9];
  const a20 = m[2],
    a21 = m[6],
    a22 = m[10];
  return a00 * (a11 * a22 - a12 * a21) - a01 * (a10 * a22 - a12 * a20) + a02 * (a10 * a21 - a11 * a20);
}

function invertRigidMat4(m: Mat4): Mat4 {
  const r00 = m[0],
    r01 = m[1],
    r02 = m[2];
  const r10 = m[4],
    r11 = m[5],
    r12 = m[6];
  const r20 = m[8],
    r21 = m[9],
    r22 = m[10];
  const tx = m[12],
    ty = m[13],
    tz = m[14];
  const itx = -(r00 * tx + r01 * ty + r02 * tz);
  const ity = -(r10 * tx + r11 * ty + r12 * tz);
  const itz = -(r20 * tx + r21 * ty + r22 * tz);
  return [r00, r10, r20, 0, r01, r11, r21, 0, r02, r12, r22, 0, itx, ity, itz, 1];
}

// ── Cox-de Boor B-Spline & Rational NURBS Evaluation ────────────────────

/**
 * Evaluates a single B-spline basis function $N_{i,\text{degree}}(u)$ using the
 * Cox-de Boor recurrence relation.
 *
 * Handles clamped right-endpoint knots cleanly so $\sum_i N_{i,p}(u) = 1$ across
 * the entire parameter domain including the final knot value.
 */
export function evaluateBSplineBasis(i: number, degree: number, u: number, knots: readonly number[]): number {
  const m = knots.length - 1;
  if (degree < 0 || i < 0 || i + degree + 1 > m) return 0;

  const tMin = knots[0]!;
  const tMax = knots[m]!;
  if (u < tMin || u > tMax) return 0;

  const isRightEnd = u === tMax;
  const evalDeg0 = (idx: number): number => {
    const a = knots[idx]!;
    const b = knots[idx + 1]!;
    if (isRightEnd) {
      return a < b && b === tMax ? 1 : 0;
    }
    return a <= u && u < b ? 1 : 0;
  };

  if (degree === 0) {
    return evalDeg0(i);
  }

  const N = new Array<number>(degree + 1);
  for (let j = 0; j <= degree; j++) {
    N[j] = evalDeg0(i + j);
  }

  for (let k = 1; k <= degree; k++) {
    for (let j = 0; j <= degree - k; j++) {
      const idx = i + j;
      const leftDen = knots[idx + k]! - knots[idx]!;
      const rightDen = knots[idx + k + 1]! - knots[idx + 1]!;
      let val = 0;
      if (leftDen > 0 && N[j]! !== 0) {
        val += ((u - knots[idx]!) / leftDen) * N[j]!;
      }
      if (rightDen > 0 && N[j + 1]! !== 0) {
        val += ((knots[idx + k + 1]! - u) / rightDen) * N[j + 1]!;
      }
      N[j] = val;
    }
  }

  return N[0]!;
}

/** Finds the active knot span index `s` in `[degree, nControlPoints - 1]` for parameter `u`. */
function findKnotSpan(nControlPoints: number, degree: number, u: number, knots: readonly number[]): number {
  const n = nControlPoints - 1;
  if (u >= knots[n + 1]!) {
    for (let k = n; k >= degree; k--) {
      if (knots[k]! < knots[k + 1]!) return k;
    }
    return n;
  }
  if (u <= knots[degree]!) return degree;

  let low = degree;
  let high = n + 1;
  let mid = (low + high) >> 1;
  while (u < knots[mid]! || u >= knots[mid + 1]!) {
    if (u < knots[mid]!) {
      high = mid;
    } else {
      low = mid;
    }
    mid = (low + high) >> 1;
  }
  return mid;
}

/** Computes all `degree + 1` non-zero B-spline basis values and 1st derivatives at `span`. */
function evaluateBasisAndDerivativesAtSpan(
  span: number,
  u: number,
  degree: number,
  knots: readonly number[],
): { N: number[]; dN: number[] } {
  const ndu: number[][] = Array.from({ length: degree + 1 }, () => new Array<number>(degree + 1).fill(0));
  const left = new Array<number>(degree + 1).fill(0);
  const right = new Array<number>(degree + 1).fill(0);

  ndu[0]![0] = 1;
  for (let j = 1; j <= degree; j++) {
    left[j] = u - knots[span + 1 - j]!;
    right[j] = knots[span + j]! - u;
    let saved = 0;
    for (let r = 0; r < j; r++) {
      ndu[j]![r] = right[r + 1]! + left[j - r]!;
      const denom = ndu[j]![r]!;
      const temp = denom > 0 ? ndu[r]![j - 1]! / denom : 0;
      ndu[r]![j] = saved + right[r + 1]! * temp;
      saved = left[j - r]! * temp;
    }
    ndu[j]![j] = saved;
  }

  const N = new Array<number>(degree + 1);
  for (let j = 0; j <= degree; j++) {
    N[j] = ndu[j]![degree]!;
  }

  const dN = new Array<number>(degree + 1).fill(0);
  if (degree === 0) {
    return { N, dN };
  }

  // First derivative of degree-p B-spline basis from degree-(p-1) basis values:
  // N'_{r,p}(u) = p * (N_{r-1,p-1}(u) / ndu[p][r-1] - N_{r,p-1}(u) / ndu[p][r])
  const pk = degree - 1;
  for (let r = 0; r <= degree; r++) {
    let d = 0;
    if (r >= 1) {
      const denom = ndu[degree]![r - 1]!;
      if (denom > 0) d += ndu[r - 1]![pk]! / denom;
    }
    if (r <= pk) {
      const denom = ndu[degree]![r]!;
      if (denom > 0) d -= ndu[r]![pk]! / denom;
    }
    dN[r] = d * degree;
  }

  return { N, dN };
}

/** Evaluates a rational NURBS surface point and partial derivatives `(point, du, dv)`. */
function evaluateNurbsSurfaceWithDerivatives(
  u: number,
  v: number,
  surface: NurbsSurfaceData,
): { point: Vec3; du: Vec3; dv: Vec3 } {
  const nu = surface.controlPoints.length;
  const nv = surface.controlPoints[0]?.length ?? 0;
  if (nu === 0 || nv === 0) {
    return { point: [0, 0, 0], du: [1, 0, 0], dv: [0, 1, 0] };
  }

  const p = Math.max(0, Math.min(surface.uDegree, nu - 1));
  const q = Math.max(0, Math.min(surface.vDegree, nv - 1));
  const uMin = surface.uKnots[p] ?? 0;
  const uMax = surface.uKnots[nu] ?? 1;
  const vMin = surface.vKnots[q] ?? 0;
  const vMax = surface.vKnots[nv] ?? 1;

  const uc = Math.max(uMin, Math.min(uMax, u));
  const vc = Math.max(vMin, Math.min(vMax, v));

  const uSpan = findKnotSpan(nu, p, uc, surface.uKnots);
  const vSpan = findKnotSpan(nv, q, vc, surface.vKnots);

  const { N: Nu, dN: dNu } = evaluateBasisAndDerivativesAtSpan(uSpan, uc, p, surface.uKnots);
  const { N: Nv, dN: dNv } = evaluateBasisAndDerivativesAtSpan(vSpan, vc, q, surface.vKnots);

  let ax = 0,
    ay = 0,
    az = 0,
    wSum = 0;
  let aux = 0,
    auy = 0,
    auz = 0,
    wuSum = 0;
  let avx = 0,
    avy = 0,
    avz = 0,
    wvSum = 0;

  for (let a = 0; a <= p; a++) {
    const ui = uSpan - p + a;
    const row = surface.controlPoints[ui];
    if (!row) continue;
    const wRow = surface.weights?.[ui];
    const bu = Nu[a]!;
    const dbu = dNu[a]!;

    for (let b = 0; b <= q; b++) {
      const vi = vSpan - q + b;
      const pt = row[vi];
      if (!pt) continue;
      const w = wRow?.[vi] ?? 1;
      const bv = Nv[b]!;
      const dbv = dNv[b]!;

      const w0 = bu * bv * w;
      ax += w0 * pt[0];
      ay += w0 * pt[1];
      az += w0 * pt[2];
      wSum += w0;

      const wu = dbu * bv * w;
      aux += wu * pt[0];
      auy += wu * pt[1];
      auz += wu * pt[2];
      wuSum += wu;

      const wv = bu * dbv * w;
      avx += wv * pt[0];
      avy += wv * pt[1];
      avz += wv * pt[2];
      wvSum += wv;
    }
  }

  if (Math.abs(wSum) <= 1e-12) {
    return { point: [0, 0, 0], du: [1, 0, 0], dv: [0, 1, 0] };
  }

  const invW = 1 / wSum;
  const px = ax * invW;
  const py = ay * invW;
  const pz = az * invW;

  const du: Vec3 = [(aux - wuSum * px) * invW, (auy - wuSum * py) * invW, (auz - wuSum * pz) * invW];
  const dv: Vec3 = [(avx - wvSum * px) * invW, (avy - wvSum * py) * invW, (avz - wvSum * pz) * invW];

  return { point: [px, py, pz], du, dv };
}

/**
 * Evaluates a point $\mathbf{S}(u, v)$ on a rational or non-rational B-spline surface.
 */
export function evaluateNurbsSurfacePoint(u: number, v: number, surface: NurbsSurfaceData): Vec3 {
  return evaluateNurbsSurfaceWithDerivatives(u, v, surface).point;
}

/** Evaluates a 1D rational or non-rational B-spline curve point. */
function evaluateBSplineCurvePoint(
  u: number,
  degree: number,
  controlPoints: readonly Vec3[],
  knots: readonly number[],
  weights?: readonly number[],
): Vec3 {
  const n = controlPoints.length;
  if (n === 0) return [0, 0, 0];
  const p = Math.max(0, Math.min(degree, n - 1));
  const uMin = knots[p] ?? 0;
  const uMax = knots[n] ?? 1;
  const uc = Math.max(uMin, Math.min(uMax, u));
  const span = findKnotSpan(n, p, uc, knots);
  const { N } = evaluateBasisAndDerivativesAtSpan(span, uc, p, knots);

  let ax = 0,
    ay = 0,
    az = 0,
    wSum = 0;
  for (let a = 0; a <= p; a++) {
    const idx = span - p + a;
    const pt = controlPoints[idx];
    if (!pt) continue;
    const w = weights?.[idx] ?? 1;
    const bw = N[a]! * w;
    ax += bw * pt[0];
    ay += bw * pt[1];
    az += bw * pt[2];
    wSum += bw;
  }
  if (Math.abs(wSum) <= 1e-12) return [0, 0, 0];
  return [ax / wSum, ay / wSum, az / wSum];
}

function expandKnotVector(
  knots: readonly number[],
  multiplicities: readonly number[],
  degree: number,
  numControlPoints: number,
): number[] {
  if (knots.length > 0 && knots.length === multiplicities.length) {
    const out: number[] = [];
    for (let i = 0; i < knots.length; i++) {
      const k = knots[i]!;
      const mult = Math.max(1, Math.round(multiplicities[i]!));
      for (let m = 0; m < mult; m++) {
        out.push(k);
      }
    }
    if (out.length >= numControlPoints + degree + 1) {
      return out;
    }
  }
  const total = numControlPoints + degree + 1;
  const out = new Array<number>(total);
  const interior = Math.max(1, numControlPoints - degree);
  for (let i = 0; i < total; i++) {
    if (i <= degree) out[i] = 0;
    else if (i >= numControlPoints) out[i] = interior;
    else out[i] = i - degree;
  }
  return out;
}

// ── 2D Ear-Clipping Triangulation with Holes ────────────────────────────

function dedupeRing2D(pts: Array<[number, number]>): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-7) {
      out.push([p[0], p[1]]);
    }
  }
  if (out.length > 2) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-7) {
      out.pop();
    }
  }
  return out;
}

function signedArea2D(ring: readonly [number, number][]): number {
  let area = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i]!;
    const b = ring[(i + 1) % ring.length]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  return area * 0.5;
}

function ensureWinding2D(ring: Array<[number, number]>, ccw: boolean): Array<[number, number]> {
  const area = signedArea2D(ring);
  if (ccw && area < 0) return [...ring].reverse();
  if (!ccw && area > 0) return [...ring].reverse();
  return ring;
}

function pointInTriangle2D(
  p: readonly [number, number],
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
): boolean {
  const c0 = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
  const c1 = (c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0]);
  const c2 = (a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0]);
  return c0 >= -1e-9 && c1 >= -1e-9 && c2 >= -1e-9;
}

function bridgeHolesIntoOuter(
  outerCCW: readonly [number, number][],
  holesCW: readonly (readonly [number, number][])[],
): Array<[number, number]> {
  let poly: Array<[number, number]> = outerCCW.map((p) => [p[0], p[1]]);
  if (holesCW.length === 0) return poly;

  const sortedHoles = holesCW
    .filter((h) => h.length >= 3)
    .map((hole) => {
      let maxIdx = 0;
      for (let i = 1; i < hole.length; i++) {
        if (hole[i]![0] > hole[maxIdx]![0]) maxIdx = i;
      }
      return { hole, maxIdx, maxX: hole[maxIdx]![0] };
    })
    .sort((a, b) => b.maxX - a.maxX);

  for (const { hole, maxIdx } of sortedHoles) {
    const M = hole[maxIdx]!;
    const mx = M[0];
    const my = M[1];

    let bestT = Infinity;
    let bestEdgeIdx = 0;
    let bestIx = mx;
    let found = false;

    for (let i = 0; i < poly.length; i++) {
      const a = poly[i]!;
      const b = poly[(i + 1) % poly.length]!;
      const ay = a[1];
      const by = b[1];
      if ((ay <= my && by > my) || (by <= my && ay > my)) {
        const frac = (my - ay) / (by - ay);
        const ix = a[0] + frac * (b[0] - a[0]);
        if (ix >= mx - 1e-9 && ix - mx < bestT) {
          bestT = ix - mx;
          bestEdgeIdx = i;
          bestIx = ix;
          found = true;
        }
      }
    }

    let bridgeOuterIdx = 0;
    if (found) {
      const a = poly[bestEdgeIdx]!;
      const b = poly[(bestEdgeIdx + 1) % poly.length]!;
      bridgeOuterIdx = a[0] >= b[0] ? bestEdgeIdx : (bestEdgeIdx + 1) % poly.length;
      const P = poly[bridgeOuterIdx]!;
      let bestDist = Infinity;
      const minX = Math.min(mx, bestIx, P[0]);
      const maxX = Math.max(mx, bestIx, P[0]);
      const minY = Math.min(my, P[1]);
      const maxY = Math.max(my, P[1]);
      for (let i = 0; i < poly.length; i++) {
        const q = poly[i]!;
        if (q[0] < minX - 1e-9 || q[0] > maxX + 1e-9 || q[1] < minY - 1e-9 || q[1] > maxY + 1e-9) continue;
        if (pointInTriangle2D(q, M, [bestIx, my], P)) {
          const dist = Math.hypot(q[0] - mx, q[1] - my);
          if (dist < bestDist) {
            bestDist = dist;
            bridgeOuterIdx = i;
          }
        }
      }
    } else {
      let minDist = Infinity;
      for (let i = 0; i < poly.length; i++) {
        const dist = Math.hypot(poly[i]![0] - mx, poly[i]![1] - my);
        if (dist < minDist) {
          minDist = dist;
          bridgeOuterIdx = i;
        }
      }
    }

    const rotatedHole: Array<[number, number]> = [];
    for (let k = 0; k < hole.length; k++) {
      const pt = hole[(maxIdx + k) % hole.length]!;
      rotatedHole.push([pt[0], pt[1]]);
    }

    const pBridge = poly[bridgeOuterIdx]!;
    const merged: Array<[number, number]> = [];
    for (let i = 0; i <= bridgeOuterIdx; i++) merged.push(poly[i]!);
    for (let k = 0; k < rotatedHole.length; k++) merged.push(rotatedHole[k]!);
    merged.push([M[0], M[1]]);
    merged.push([pBridge[0], pBridge[1]]);
    for (let i = bridgeOuterIdx + 1; i < poly.length; i++) merged.push(poly[i]!);
    poly = merged;
  }

  return poly;
}

function triangulatePolygon2D(
  outerCCW: readonly [number, number][],
  holesCW: readonly (readonly [number, number][])[] = [],
): { points: Array<[number, number]>; triangles: Array<[number, number, number]> } {
  const pts = bridgeHolesIntoOuter(outerCCW, holesCW);
  const n = pts.length;
  const triangles: Array<[number, number, number]> = [];
  if (n < 3) return { points: pts, triangles };

  const remaining = Array.from({ length: n }, (_, i) => i);
  let maxIters = n * n;

  const isEar = (prev: number, curr: number, next: number): boolean => {
    const a = pts[prev]!;
    const b = pts[curr]!;
    const c = pts[next]!;
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (cross <= 1e-10) return false;
    for (let k = 0; k < remaining.length; k++) {
      const idx = remaining[k]!;
      if (idx === prev || idx === curr || idx === next) continue;
      const p = pts[idx]!;
      if (
        (Math.abs(p[0] - a[0]) < 1e-9 && Math.abs(p[1] - a[1]) < 1e-9) ||
        (Math.abs(p[0] - b[0]) < 1e-9 && Math.abs(p[1] - b[1]) < 1e-9) ||
        (Math.abs(p[0] - c[0]) < 1e-9 && Math.abs(p[1] - c[1]) < 1e-9)
      ) {
        continue;
      }
      if (pointInTriangle2D(p, a, b, c)) return false;
    }
    return true;
  };

  while (remaining.length > 3 && maxIters-- > 0) {
    let found = false;
    const len = remaining.length;
    for (let i = 0; i < len; i++) {
      const prev = remaining[(i - 1 + len) % len]!;
      const curr = remaining[i]!;
      const next = remaining[(i + 1) % len]!;
      if (isEar(prev, curr, next)) {
        triangles.push([prev, curr, next]);
        remaining.splice(i, 1);
        found = true;
        break;
      }
    }
    if (!found) break;
  }

  if (remaining.length >= 3) {
    for (let i = 1; i < remaining.length - 1; i++) {
      triangles.push([remaining[0]!, remaining[i]!, remaining[i + 1]!]);
    }
  }

  return { points: pts, triangles };
}

// ── Mesh Assembly Helpers ───────────────────────────────────────────────

function createEmptyBuffers(): AdvancedBrepMeshBuffers {
  return { vertices: [], normals: [], indices: [] };
}

function appendFlatTriangle(mesh: AdvancedBrepMeshBuffers, a: Vec3, b: Vec3, c: Vec3, normalOverride?: Vec3): void {
  const ux = b[0] - a[0],
    uy = b[1] - a[1],
    uz = b[2] - a[2];
  const vx = c[0] - a[0],
    vy = c[1] - a[1],
    vz = c[2] - a[2];
  const cx = uy * vz - uz * vy;
  const cy = uz * vx - ux * vz;
  const cz = ux * vy - uy * vx;
  const len = Math.hypot(cx, cy, cz);
  if (len <= 1e-12) return;

  const n = normalOverride
    ? (normalizeVec3(normalOverride) ?? [cx / len, cy / len, cz / len])
    : [cx / len, cy / len, cz / len];
  const base = mesh.vertices.length / 3;
  mesh.vertices.push(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  mesh.normals.push(n[0], n[1], n[2], n[0], n[1], n[2], n[0], n[1], n[2]);
  mesh.indices.push(base, base + 1, base + 2);
}

/** Emits an indexed `(uSteps+1) x (vSteps+1)` smooth UV surface grid into `mesh`. */
function appendParametricGrid(
  mesh: AdvancedBrepMeshBuffers,
  uSteps: number,
  vSteps: number,
  points: readonly Vec3[],
  normals: readonly Vec3[],
  flipWinding: boolean,
): void {
  const cols = vSteps + 1;
  const base = mesh.vertices.length / 3;

  for (let k = 0; k < points.length; k++) {
    const p = points[k]!;
    const n = normals[k]!;
    mesh.vertices.push(p[0], p[1], p[2]);
    mesh.normals.push(n[0], n[1], n[2]);
  }

  const pushTri = (i0: number, i1: number, i2: number): void => {
    const a = points[i0]!;
    const b = points[i1]!;
    const c = points[i2]!;
    const ux = b[0] - a[0],
      uy = b[1] - a[1],
      uz = b[2] - a[2];
    const vx = c[0] - a[0],
      vy = c[1] - a[1],
      vz = c[2] - a[2];
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    if (Math.hypot(cx, cy, cz) <= 1e-14) return;
    mesh.indices.push(base + i0, base + i1, base + i2);
  };

  for (let i = 0; i < uSteps; i++) {
    for (let j = 0; j < vSteps; j++) {
      const i00 = i * cols + j;
      const i10 = (i + 1) * cols + j;
      const i11 = (i + 1) * cols + (j + 1);
      const i01 = i * cols + (j + 1);
      if (flipWinding) {
        pushTri(i00, i01, i11);
        pushTri(i00, i11, i10);
      } else {
        pushTri(i00, i10, i11);
        pushTri(i00, i11, i01);
      }
    }
  }
}

// ── Edge & Loop Sampling ────────────────────────────────────────────────

interface SampledEdgeResult {
  points: Vec3[];
  hasFullCircle: boolean;
}

function dedupePoints3D(pts: readonly Vec3[], tol = 1e-7): Vec3[] {
  const out: Vec3[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1], p[2] - prev[2]) > tol) {
      out.push(p);
    }
  }
  return out;
}

function sampleEdgeCurve(
  edgeId: number | null,
  index: IfcIndexLike,
  scale: number,
  curveSegments: number,
  visited: Set<number>,
): SampledEdgeResult {
  if (edgeId === null || visited.has(edgeId)) return { points: [], hasFullCircle: false };
  visited.add(edgeId);

  try {
    const ent = getEntity(index, edgeId);
    if (!ent) return { points: [], hasFullCircle: false };
    const t = ent.type.toUpperCase();

    if (t === "IFCORIENTEDEDGE") {
      const elemId = argRef(ent.args, 2);
      const orient = argEnum(ent.args, 3) !== "F";
      const sub = sampleEdgeCurve(elemId, index, scale, curveSegments, visited);
      if (!orient) sub.points.reverse();
      return sub;
    }

    if (t === "IFCEDGE") {
      const pStart = readVertexPoint(index, argRef(ent.args, 0), scale);
      const pEnd = readVertexPoint(index, argRef(ent.args, 1), scale);
      const pts: Vec3[] = [];
      if (pStart) pts.push(pStart);
      if (pEnd) pts.push(pEnd);
      return { points: pts, hasFullCircle: false };
    }

    if (t === "IFCEDGECURVE") {
      const pStart = readVertexPoint(index, argRef(ent.args, 0), scale);
      const pEnd = readVertexPoint(index, argRef(ent.args, 1), scale);
      const geomId = argRef(ent.args, 2);
      const sameSense = argEnum(ent.args, 3) !== "F";
      const geomEnt = getEntity(index, geomId);

      if (geomEnt) {
        const gt = geomEnt.type.toUpperCase();
        if (gt === "IFCCIRCLE" || gt === "IFCELLIPSE") {
          const posMat = resolveOptionalPlacement(argRef(geomEnt.args, 0), index);
          const invMat = invertRigidMat4(posMat);
          const rx = (argNum(geomEnt.args, 1) ?? 0) * scale;
          const ry = gt === "IFCELLIPSE" ? (argNum(geomEnt.args, 2) ?? 0) * scale : rx;

          if (rx > 1e-9 && ry > 1e-9) {
            if (pStart && pEnd) {
              const ls = transformPointMat4(pStart, invMat);
              const le = transformPointMat4(pEnd, invMat);
              const t0 = Math.atan2(ls[1] / ry, ls[0] / rx);
              const t1 = Math.atan2(le[1] / ry, le[0] / rx);
              const isClosed =
                Math.hypot(pStart[0] - pEnd[0], pStart[1] - pEnd[1], pStart[2] - pEnd[2]) < 1e-6 * Math.max(1, rx, ry);

              let dt: number;
              if (isClosed) {
                dt = sameSense ? 2 * Math.PI : -2 * Math.PI;
              } else if (sameSense) {
                dt = (((t1 - t0) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
                if (dt < 1e-6) dt = 2 * Math.PI;
              } else {
                dt = -((((t0 - t1) % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI));
                if (Math.abs(dt) < 1e-6) dt = -2 * Math.PI;
              }

              const segs = Math.max(4, Math.ceil((curveSegments * Math.abs(dt)) / (2 * Math.PI)));
              const pts: Vec3[] = [];
              for (let k = 0; k <= segs; k++) {
                const ang = t0 + (k / segs) * dt;
                pts.push(transformPointMat4([rx * Math.cos(ang), ry * Math.sin(ang), 0], posMat));
              }
              pts[0] = pStart;
              pts[pts.length - 1] = pEnd;
              return { points: pts, hasFullCircle: isClosed };
            }
            // No start/end vertices: sample full closed curve
            const pts: Vec3[] = [];
            for (let k = 0; k <= curveSegments; k++) {
              const ang = (k / curveSegments) * 2 * Math.PI * (sameSense ? 1 : -1);
              pts.push(transformPointMat4([rx * Math.cos(ang), ry * Math.sin(ang), 0], posMat));
            }
            return { points: pts, hasFullCircle: true };
          }
        }

        if (gt === "IFCPOLYLINE") {
          const pts: Vec3[] = [];
          for (const item of argList(geomEnt.args, 0)) {
            if (item && item.kind === "ref") {
              const p = readCartesianPoint3D(index, item.id, scale);
              if (p) pts.push(p);
            }
          }
          if (!sameSense) pts.reverse();
          if (pts.length >= 2) return { points: pts, hasFullCircle: false };
        }

        if (gt === "IFCBSPLINECURVEWITHKNOTS" || gt === "IFCRATIONALBSPLINECURVEWITHKNOTS") {
          const degree = argNum(geomEnt.args, 0) ?? 1;
          const cps: Vec3[] = [];
          for (const item of argList(geomEnt.args, 1)) {
            if (item && item.kind === "ref") {
              const p = readCartesianPoint3D(index, item.id, scale);
              if (p) cps.push(p);
            }
          }
          const mults = readNumList(argList(geomEnt.args, 5));
          const knotsRaw = readNumList(argList(geomEnt.args, 6));
          const weights = gt === "IFCRATIONALBSPLINECURVEWITHKNOTS" ? readNumList(argList(geomEnt.args, 8)) : undefined;
          if (cps.length >= 2) {
            const knots = expandKnotVector(knotsRaw, mults, degree, cps.length);
            const p = Math.max(0, Math.min(degree, cps.length - 1));
            const u0 = knots[p] ?? 0;
            const u1 = knots[cps.length] ?? 1;
            const pts: Vec3[] = [];
            for (let k = 0; k <= curveSegments; k++) {
              const u = u0 + (k / curveSegments) * (u1 - u0);
              pts.push(evaluateBSplineCurvePoint(u, p, cps, knots, weights));
            }
            if (!sameSense) pts.reverse();
            return { points: pts, hasFullCircle: false };
          }
        }
      }

      const pts: Vec3[] = [];
      if (pStart) pts.push(pStart);
      if (pEnd) pts.push(pEnd);
      return { points: pts, hasFullCircle: false };
    }

    return { points: [], hasFullCircle: false };
  } finally {
    visited.delete(edgeId);
  }
}

interface ExtractedFaceBounds {
  outerLoop: Vec3[];
  innerLoops: Vec3[][];
  hasFullCircleEdge: boolean;
}

function extractFaceBounds(
  faceEnt: IfcEntityRecordLike,
  index: IfcIndexLike,
  scale: number,
  curveSegments: number,
): ExtractedFaceBounds {
  let outerLoop: Vec3[] = [];
  const innerLoops: Vec3[][] = [];
  let hasFullCircleEdge = false;
  const visitedEdges = new Set<number>();

  for (const boundItem of argList(faceEnt.args, 0)) {
    if (!boundItem || boundItem.kind !== "ref") continue;
    const boundEnt = getEntity(index, boundItem.id);
    if (!boundEnt) continue;
    const loopEnt = getEntity(index, argRef(boundEnt.args, 0));
    if (!loopEnt) continue;
    const orientation = argEnum(boundEnt.args, 1) !== "F";
    const loopType = loopEnt.type.toUpperCase();

    let pts: Vec3[] = [];
    if (loopType === "IFCPOLYLOOP") {
      for (const ptItem of argList(loopEnt.args, 0)) {
        if (ptItem && ptItem.kind === "ref") {
          const p = readCartesianPoint3D(index, ptItem.id, scale);
          if (p) pts.push(p);
        }
      }
      pts = dedupePoints3D(pts);
    } else if (loopType === "IFCEDGELOOP") {
      const raw: Vec3[] = [];
      for (const edgeItem of argList(loopEnt.args, 0)) {
        if (!edgeItem || edgeItem.kind !== "ref") continue;
        const sampled = sampleEdgeCurve(edgeItem.id, index, scale, curveSegments, visitedEdges);
        if (sampled.hasFullCircle) hasFullCircleEdge = true;
        for (const p of sampled.points) raw.push(p);
      }
      pts = dedupePoints3D(raw);
    } else if (loopType === "IFCVERTEXLOOP") {
      const v = readVertexPoint(index, argRef(loopEnt.args, 0), scale);
      if (v) pts = [v];
    }

    if (pts.length > 1) {
      const first = pts[0]!;
      const last = pts[pts.length - 1]!;
      if (Math.hypot(first[0] - last[0], first[1] - last[1], first[2] - last[2]) <= 1e-7) {
        pts.pop();
      }
    }

    if (!orientation) pts.reverse();
    if (pts.length < 3) continue;

    if (boundEnt.type.toUpperCase() === "IFCFACEOUTERBOUND" || outerLoop.length === 0) {
      if (outerLoop.length > 0) innerLoops.push(outerLoop);
      outerLoop = pts;
    } else {
      innerLoops.push(pts);
    }
  }

  return { outerLoop, innerLoops, hasFullCircleEdge };
}

/**
 * Infers `[startAngle, endAngle]` in radians from unordered angle samples on $S^1$
 * by locating the largest empty gap around the circle.
 */
function inferAngularRange(angles: readonly number[], forceFull: boolean): [number, number] {
  if (forceFull || angles.length === 0) {
    return [0, 2 * Math.PI];
  }

  const TWO_PI = 2 * Math.PI;
  const norm = angles.map((a) => ((a % TWO_PI) + TWO_PI) % TWO_PI).sort((a, b) => a - b);

  // Deduplicate nearly equal angles
  const unique: number[] = [];
  for (const a of norm) {
    const prev = unique[unique.length - 1];
    if (prev === undefined || a - prev > 1e-5) {
      unique.push(a);
    }
  }
  if (unique.length > 1 && TWO_PI - unique[unique.length - 1]! + unique[0]! < 1e-5) {
    unique.pop();
  }

  if (unique.length <= 1) {
    return [0, TWO_PI];
  }

  let maxGap = -1;
  let maxGapIdx = 0;
  for (let i = 0; i < unique.length; i++) {
    const cur = unique[i]!;
    const next = i + 1 < unique.length ? unique[i + 1]! : unique[0]! + TWO_PI;
    const gap = next - cur;
    if (gap > maxGap) {
      maxGap = gap;
      maxGapIdx = i;
    }
  }

  // If the largest empty gap is small, samples cover the full circle.
  if (maxGap < 0.45 && unique.length >= 6) {
    return [0, TWO_PI];
  }

  const start = unique[(maxGapIdx + 1) % unique.length]!;
  const span = TWO_PI - maxGap;
  if (span <= 1e-5) return [0, TWO_PI];
  return [start, start + span];
}

// ── Surface Tessellators ────────────────────────────────────────────────

function tessellatePlanarFace(
  mesh: AdvancedBrepMeshBuffers,
  planeMat: Mat4 | null,
  bounds: ExtractedFaceBounds,
  sameSense: boolean,
  shellFlipNormals: boolean,
): void {
  if (bounds.outerLoop.length < 3) return;
  const effFlip = !sameSense !== shellFlipNormals;

  let origin: Vec3;
  let uAxis: Vec3;
  let vAxis: Vec3;
  let planeNormal: Vec3;

  if (planeMat) {
    origin = [planeMat[12], planeMat[13], planeMat[14]];
    uAxis = normalizeVec3([planeMat[0], planeMat[1], planeMat[2]]) ?? [1, 0, 0];
    vAxis = normalizeVec3([planeMat[4], planeMat[5], planeMat[6]]) ?? [0, 1, 0];
    planeNormal = normalizeVec3(crossVec3(uAxis, vAxis)) ?? [0, 0, 1];
  } else {
    // Newell normal fallback when no IFCPLANE is provided
    let nx = 0,
      ny = 0,
      nz = 0;
    const pts = bounds.outerLoop;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i]!;
      const b = pts[(i + 1) % pts.length]!;
      nx += (a[1] - b[1]) * (a[2] + b[2]);
      ny += (a[2] - b[2]) * (a[0] + b[0]);
      nz += (a[0] - b[0]) * (a[1] + b[1]);
    }
    const n = normalizeVec3([nx, ny, nz]);
    if (!n) return;
    planeNormal = n;
    origin = pts[0]!;
    const ref: Vec3 = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    uAxis = normalizeVec3(crossVec3(n, ref)) ?? [1, 0, 0];
    vAxis = normalizeVec3(crossVec3(n, uAxis)) ?? [0, 1, 0];
  }

  const faceNormal: Vec3 = effFlip ? [-planeNormal[0], -planeNormal[1], -planeNormal[2]] : planeNormal;

  const project = (p: Vec3): [number, number] => {
    const dx = p[0] - origin[0];
    const dy = p[1] - origin[1];
    const dz = p[2] - origin[2];
    return [dx * uAxis[0] + dy * uAxis[1] + dz * uAxis[2], dx * vAxis[0] + dy * vAxis[1] + dz * vAxis[2]];
  };

  const outer2D = ensureWinding2D(dedupeRing2D(bounds.outerLoop.map(project)), true);
  if (outer2D.length < 3) return;
  const holes2D = bounds.innerLoops
    .map((h) => ensureWinding2D(dedupeRing2D(h.map(project)), false))
    .filter((h) => h.length >= 3);

  const { points, triangles } = triangulatePolygon2D(outer2D, holes2D);
  const to3D = (pt: readonly [number, number]): Vec3 => [
    origin[0] + pt[0] * uAxis[0] + pt[1] * vAxis[0],
    origin[1] + pt[0] * uAxis[1] + pt[1] * vAxis[1],
    origin[2] + pt[0] * uAxis[2] + pt[1] * vAxis[2],
  ];

  for (const [i0, i1, i2] of triangles) {
    const p0 = to3D(points[i0]!);
    const p1 = to3D(points[i1]!);
    const p2 = to3D(points[i2]!);
    if (effFlip) {
      appendFlatTriangle(mesh, p0, p2, p1, faceNormal);
    } else {
      appendFlatTriangle(mesh, p0, p1, p2, faceNormal);
    }
  }
}

function tessellateCylindricalFace(
  mesh: AdvancedBrepMeshBuffers,
  surfaceEnt: IfcEntityRecordLike,
  bounds: ExtractedFaceBounds,
  sameSense: boolean,
  shellFlipNormals: boolean,
  index: IfcIndexLike,
  scale: number,
  uSegments: number,
  vSegments: number,
): void {
  const posMat = resolveOptionalPlacement(argRef(surfaceEnt.args, 0), index);
  const invMat = invertRigidMat4(posMat);
  const radius = (argNum(surfaceEnt.args, 1) ?? 0) * scale;
  if (radius <= 1e-9) return;

  const detSign = mat4Det3(posMat) < 0 ? -1 : 1;
  const effFlip = (!sameSense !== shellFlipNormals) !== detSign < 0;

  const localPts: Vec3[] = [];
  for (const p of bounds.outerLoop) localPts.push(transformPointMat4(p, invMat));
  for (const hole of bounds.innerLoops) {
    for (const p of hole) localPts.push(transformPointMat4(p, invMat));
  }

  let zMin = Infinity;
  let zMax = -Infinity;
  const thetas: number[] = [];
  for (const lp of localPts) {
    if (lp[2] < zMin) zMin = lp[2];
    if (lp[2] > zMax) zMax = lp[2];
    if (Math.hypot(lp[0], lp[1]) > 1e-9) {
      thetas.push(Math.atan2(lp[1], lp[0]));
    }
  }
  if (!Number.isFinite(zMin) || !Number.isFinite(zMax) || zMax - zMin <= 1e-9) {
    zMin = 0;
    zMax = 1;
  }

  const [u0, u1] = inferAngularRange(thetas, bounds.hasFullCircleEdge);
  const uSteps = Math.max(4, Math.ceil((uSegments * Math.abs(u1 - u0)) / (2 * Math.PI)));
  const vSteps = Math.max(1, Math.min(vSegments, 8));

  const points: Vec3[] = [];
  const normals: Vec3[] = [];
  const nSign = effFlip ? -1 : 1;

  for (let i = 0; i <= uSteps; i++) {
    const u = u0 + (i / uSteps) * (u1 - u0);
    const cu = Math.cos(u);
    const su = Math.sin(u);
    const worldN = normalizeVec3(transformVectorMat4([cu * nSign, su * nSign, 0], posMat)) ?? [0, 0, 1];

    for (let j = 0; j <= vSteps; j++) {
      const z = zMin + (j / vSteps) * (zMax - zMin);
      points.push(transformPointMat4([radius * cu, radius * su, z], posMat));
      normals.push(worldN);
    }
  }

  appendParametricGrid(mesh, uSteps, vSteps, points, normals, effFlip);
}

function tessellateSphericalFace(
  mesh: AdvancedBrepMeshBuffers,
  surfaceEnt: IfcEntityRecordLike,
  bounds: ExtractedFaceBounds,
  sameSense: boolean,
  shellFlipNormals: boolean,
  index: IfcIndexLike,
  scale: number,
  uSegments: number,
  vSegments: number,
): void {
  const posMat = resolveOptionalPlacement(argRef(surfaceEnt.args, 0), index);
  const invMat = invertRigidMat4(posMat);
  const radius = (argNum(surfaceEnt.args, 1) ?? 0) * scale;
  if (radius <= 1e-9) return;

  const detSign = mat4Det3(posMat) < 0 ? -1 : 1;
  const effFlip = (!sameSense !== shellFlipNormals) !== detSign < 0;

  const outerLocal = bounds.outerLoop.map((p) => transformPointMat4(p, invMat));
  const allLocal: Vec3[] = [...outerLocal];
  for (const hole of bounds.innerLoops) {
    for (const p of hole) allLocal.push(transformPointMat4(p, invMat));
  }

  let u0 = 0;
  let u1 = 2 * Math.PI;
  let v0 = -Math.PI / 2;
  let v1 = Math.PI / 2;

  if (allLocal.length > 0) {
    let phiMin = Infinity;
    let phiMax = -Infinity;
    const thetas: number[] = [];

    for (const lp of allLocal) {
      const rxy = Math.hypot(lp[0], lp[1]);
      const phi = Math.atan2(lp[2], rxy);
      if (phi < phiMin) phiMin = phi;
      if (phi > phiMax) phiMax = phi;
      if (rxy > 1e-6 * radius) {
        thetas.push(Math.atan2(lp[1], lp[0]));
      }
    }

    [u0, u1] = inferAngularRange(thetas, bounds.hasFullCircleEdge || thetas.length === 0);

    if (phiMax - phiMin > 1e-4) {
      v0 = phiMin;
      v1 = phiMax;
    } else if (outerLocal.length >= 3) {
      // Single latitude circle (e.g. hemisphere dome): choose upper vs lower cap from XY winding
      const areaXY = signedArea2D(outerLocal.map((p) => [p[0], p[1]] as [number, number]));
      const isUpper = areaXY >= 0 === sameSense;
      if (isUpper) {
        v0 = phiMin;
        v1 = Math.PI / 2;
      } else {
        v0 = -Math.PI / 2;
        v1 = phiMax;
      }
    }
  }

  const uSteps = Math.max(4, Math.ceil((uSegments * Math.abs(u1 - u0)) / (2 * Math.PI)));
  const vSteps = Math.max(4, Math.ceil((vSegments * Math.abs(v1 - v0)) / Math.PI));

  const points: Vec3[] = [];
  const normals: Vec3[] = [];
  const nSign = effFlip ? -1 : 1;

  for (let i = 0; i <= uSteps; i++) {
    const u = u0 + (i / uSteps) * (u1 - u0);
    const cu = Math.cos(u);
    const su = Math.sin(u);

    for (let j = 0; j <= vSteps; j++) {
      const v = v0 + (j / vSteps) * (v1 - v0);
      const cv = Math.cos(v);
      const sv = Math.sin(v);
      const lx = cv * cu;
      const ly = cv * su;
      const lz = sv;

      points.push(transformPointMat4([radius * lx, radius * ly, radius * lz], posMat));
      const wn = normalizeVec3(transformVectorMat4([lx * nSign, ly * nSign, lz * nSign], posMat)) ?? [0, 0, 1];
      normals.push(wn);
    }
  }

  appendParametricGrid(mesh, uSteps, vSteps, points, normals, effFlip);
}

function tessellateToroidalFace(
  mesh: AdvancedBrepMeshBuffers,
  surfaceEnt: IfcEntityRecordLike,
  bounds: ExtractedFaceBounds,
  sameSense: boolean,
  shellFlipNormals: boolean,
  index: IfcIndexLike,
  scale: number,
  uSegments: number,
  vSegments: number,
): void {
  const posMat = resolveOptionalPlacement(argRef(surfaceEnt.args, 0), index);
  const invMat = invertRigidMat4(posMat);
  const majorR = (argNum(surfaceEnt.args, 1) ?? 0) * scale;
  const minorR = (argNum(surfaceEnt.args, 2) ?? 0) * scale;
  if (majorR <= 1e-9 || minorR <= 1e-9) return;

  const detSign = mat4Det3(posMat) < 0 ? -1 : 1;
  const effFlip = (!sameSense !== shellFlipNormals) !== detSign < 0;

  const allLocal: Vec3[] = [];
  for (const p of bounds.outerLoop) allLocal.push(transformPointMat4(p, invMat));
  for (const hole of bounds.innerLoops) {
    for (const p of hole) allLocal.push(transformPointMat4(p, invMat));
  }

  let u0 = 0;
  let u1 = 2 * Math.PI;
  let v0 = 0;
  let v1 = 2 * Math.PI;

  if (allLocal.length > 0) {
    const uAngles: number[] = [];
    const vAngles: number[] = [];
    for (const lp of allLocal) {
      const rxy = Math.hypot(lp[0], lp[1]);
      if (rxy > 1e-9) {
        uAngles.push(Math.atan2(lp[1], lp[0]));
      }
      vAngles.push(Math.atan2(lp[2], rxy - majorR));
    }
    [u0, u1] = inferAngularRange(uAngles, false);
    [v0, v1] = inferAngularRange(vAngles, bounds.hasFullCircleEdge);
  }

  const uSteps = Math.max(4, Math.ceil((uSegments * Math.abs(u1 - u0)) / (2 * Math.PI)));
  const vSteps = Math.max(4, Math.ceil((vSegments * Math.abs(v1 - v0)) / (2 * Math.PI)));

  const points: Vec3[] = [];
  const normals: Vec3[] = [];
  const nSign = effFlip ? -1 : 1;

  for (let i = 0; i <= uSteps; i++) {
    const u = u0 + (i / uSteps) * (u1 - u0);
    const cu = Math.cos(u);
    const su = Math.sin(u);

    for (let j = 0; j <= vSteps; j++) {
      const v = v0 + (j / vSteps) * (v1 - v0);
      const cv = Math.cos(v);
      const sv = Math.sin(v);
      const ringR = majorR + minorR * cv;

      points.push(transformPointMat4([ringR * cu, ringR * su, minorR * sv], posMat));
      const wn = normalizeVec3(transformVectorMat4([cv * cu * nSign, cv * su * nSign, sv * nSign], posMat)) ?? [
        0, 0, 1,
      ];
      normals.push(wn);
    }
  }

  appendParametricGrid(mesh, uSteps, vSteps, points, normals, effFlip);
}

function readNurbsSurfaceFromEntity(
  surfaceEnt: IfcEntityRecordLike,
  index: IfcIndexLike,
  scale: number,
): NurbsSurfaceData | null {
  const t = surfaceEnt.type.toUpperCase();
  const uDegree = Math.max(1, Math.round(argNum(surfaceEnt.args, 0) ?? 1));
  const vDegree = Math.max(1, Math.round(argNum(surfaceEnt.args, 1) ?? 1));

  const controlPoints: Vec3[][] = [];
  for (const rowItem of argList(surfaceEnt.args, 2)) {
    if (!rowItem || rowItem.kind !== "list") continue;
    const row: Vec3[] = [];
    for (const ptItem of rowItem.items) {
      if (ptItem && ptItem.kind === "ref") {
        const pt = readCartesianPoint3D(index, ptItem.id, scale);
        if (pt) row.push(pt);
      }
    }
    if (row.length > 0) controlPoints.push(row);
  }

  const nu = controlPoints.length;
  const nv = controlPoints[0]?.length ?? 0;
  if (nu < 2 || nv < 2) return null;

  const uMults = readNumList(argList(surfaceEnt.args, 7));
  const vMults = readNumList(argList(surfaceEnt.args, 8));
  const uKnotsRaw = readNumList(argList(surfaceEnt.args, 9));
  const vKnotsRaw = readNumList(argList(surfaceEnt.args, 10));

  const uKnots = expandKnotVector(uKnotsRaw, uMults, uDegree, nu);
  const vKnots = expandKnotVector(vKnotsRaw, vMults, vDegree, nv);

  let weights: number[][] | undefined;
  if (t === "IFCRATIONALBSPLINESURFACEWITHKNOTS") {
    const wGrid: number[][] = [];
    for (const wRowItem of argList(surfaceEnt.args, 12)) {
      if (!wRowItem || wRowItem.kind !== "list") continue;
      const wRow = readNumList(wRowItem.items);
      if (wRow.length > 0) wGrid.push(wRow);
    }
    if (wGrid.length === nu && wGrid[0]?.length === nv) {
      weights = wGrid;
    }
  }

  return {
    uDegree,
    vDegree,
    controlPoints,
    uKnots,
    vKnots,
    weights,
  };
}

function tessellateNurbsFace(
  mesh: AdvancedBrepMeshBuffers,
  surfaceEnt: IfcEntityRecordLike,
  sameSense: boolean,
  shellFlipNormals: boolean,
  index: IfcIndexLike,
  scale: number,
  uSegments: number,
  vSegments: number,
): void {
  const nurbs = readNurbsSurfaceFromEntity(surfaceEnt, index, scale);
  if (!nurbs) return;

  const nu = nurbs.controlPoints.length;
  const nv = nurbs.controlPoints[0]!.length;
  const p = Math.max(0, Math.min(nurbs.uDegree, nu - 1));
  const q = Math.max(0, Math.min(nurbs.vDegree, nv - 1));
  const u0 = nurbs.uKnots[p] ?? 0;
  const u1 = nurbs.uKnots[nu] ?? 1;
  const v0 = nurbs.vKnots[q] ?? 0;
  const v1 = nurbs.vKnots[nv] ?? 1;

  const uSteps = Math.max(2, uSegments);
  const vSteps = Math.max(2, vSegments);
  const effFlip = !sameSense !== shellFlipNormals;
  const nSign = effFlip ? -1 : 1;

  const points: Vec3[] = [];
  const normals: Vec3[] = [];

  for (let i = 0; i <= uSteps; i++) {
    const u = u0 + (i / uSteps) * (u1 - u0);
    for (let j = 0; j <= vSteps; j++) {
      const v = v0 + (j / vSteps) * (v1 - v0);
      const res = evaluateNurbsSurfaceWithDerivatives(u, v, nurbs);
      points.push(res.point);
      let n = normalizeVec3(crossVec3(res.du, res.dv));
      if (!n) {
        // Fallback: small interior perturbation when evaluating at a degenerate corner/pole
        const ue = u0 + (Math.min(Math.max(i, 0.01), uSteps - 0.01) / uSteps) * (u1 - u0);
        const ve = v0 + (Math.min(Math.max(j, 0.01), vSteps - 0.01) / vSteps) * (v1 - v0);
        const res2 = evaluateNurbsSurfaceWithDerivatives(ue, ve, nurbs);
        n = normalizeVec3(crossVec3(res2.du, res2.dv)) ?? [0, 0, 1];
      }
      normals.push([n[0] * nSign, n[1] * nSign, n[2] * nSign]);
    }
  }

  appendParametricGrid(mesh, uSteps, vSteps, points, normals, effFlip);
}

// ── Face & Shell Traversal ──────────────────────────────────────────────

function tessellateAdvancedFace(
  mesh: AdvancedBrepMeshBuffers,
  faceEnt: IfcEntityRecordLike,
  index: IfcIndexLike,
  scale: number,
  uSegments: number,
  vSegments: number,
  curveSegments: number,
  shellFlipNormals: boolean,
): void {
  const faceType = faceEnt.type.toUpperCase();
  const bounds = extractFaceBounds(faceEnt, index, scale, curveSegments);

  if (faceType === "IFCFACE") {
    tessellatePlanarFace(mesh, null, bounds, true, shellFlipNormals);
    return;
  }

  const surfaceEnt = getEntity(index, argRef(faceEnt.args, 1));
  const sameSense = argEnum(faceEnt.args, 2) !== "F";
  if (!surfaceEnt) {
    tessellatePlanarFace(mesh, null, bounds, sameSense, shellFlipNormals);
    return;
  }

  const st = surfaceEnt.type.toUpperCase();
  if (st === "IFCPLANE") {
    const planeMat = resolveOptionalPlacement(argRef(surfaceEnt.args, 0), index);
    tessellatePlanarFace(mesh, planeMat, bounds, sameSense, shellFlipNormals);
    return;
  }

  if (st === "IFCBSPLINESURFACEWITHKNOTS" || st === "IFCRATIONALBSPLINESURFACEWITHKNOTS") {
    tessellateNurbsFace(mesh, surfaceEnt, sameSense, shellFlipNormals, index, scale, uSegments, vSegments);
    return;
  }

  if (st === "IFCCYLINDRICALSURFACE") {
    tessellateCylindricalFace(
      mesh,
      surfaceEnt,
      bounds,
      sameSense,
      shellFlipNormals,
      index,
      scale,
      uSegments,
      vSegments,
    );
    return;
  }

  if (st === "IFCSPHERICALSURFACE") {
    tessellateSphericalFace(mesh, surfaceEnt, bounds, sameSense, shellFlipNormals, index, scale, uSegments, vSegments);
    return;
  }

  if (st === "IFCTOROIDALSURFACE") {
    tessellateToroidalFace(mesh, surfaceEnt, bounds, sameSense, shellFlipNormals, index, scale, uSegments, vSegments);
    return;
  }

  // Fallback for other planar-bounded surfaces
  tessellatePlanarFace(mesh, null, bounds, sameSense, shellFlipNormals);
}

function tessellateAdvancedShell(
  mesh: AdvancedBrepMeshBuffers,
  shellId: number | null,
  index: IfcIndexLike,
  scale: number,
  uSegments: number,
  vSegments: number,
  curveSegments: number,
  flipNormals: boolean,
): void {
  const shellEnt = getEntity(index, shellId);
  if (!shellEnt) return;
  for (const faceItem of argList(shellEnt.args, 0)) {
    if (!faceItem || faceItem.kind !== "ref") continue;
    const faceEnt = getEntity(index, faceItem.id);
    if (!faceEnt) continue;
    tessellateAdvancedFace(mesh, faceEnt, index, scale, uSegments, vSegments, curveSegments, flipNormals);
  }
}

/**
 * Tessellates an `IFCADVANCEDBREP`, `IFCADVANCEDBREPWITHVOIDS`, `IFCCLOSEDSHELL`,
 * `IFCOPENSHELL`, or `IFCADVANCEDFACE` entity into indexed 3D mesh buffers.
 *
 * Returns `null` if the entity does not exist, is not a supported B-rep/shell/face type,
 * or produces no triangles.
 */
export function tessellateIfcAdvancedBrep(
  brepId: number,
  index: IfcIndexLike,
  options?: AdvancedBrepTessellationOptions,
): AdvancedBrepMeshBuffers | null {
  const ent = index.entitiesById.get(brepId);
  if (!ent) return null;

  const scale = options?.lengthScale ?? (index.units.lengthToMeter || 1);
  const uSegments = Math.max(2, Math.round(options?.uSegments ?? 24));
  const vSegments = Math.max(2, Math.round(options?.vSegments ?? 24));
  const curveSegments = Math.max(4, Math.round(options?.curveSegments ?? 24));
  const mesh = createEmptyBuffers();
  const t = ent.type.toUpperCase();

  if (t === "IFCADVANCEDBREP" || t === "IFCADVANCEDBREPWITHVOIDS") {
    tessellateAdvancedShell(mesh, argRef(ent.args, 0), index, scale, uSegments, vSegments, curveSegments, false);
    if (t === "IFCADVANCEDBREPWITHVOIDS") {
      for (const voidItem of argList(ent.args, 1)) {
        if (voidItem && voidItem.kind === "ref") {
          tessellateAdvancedShell(mesh, voidItem.id, index, scale, uSegments, vSegments, curveSegments, true);
        }
      }
    }
  } else if (t === "IFCCLOSEDSHELL" || t === "IFCOPENSHELL") {
    tessellateAdvancedShell(mesh, ent.id, index, scale, uSegments, vSegments, curveSegments, false);
  } else if (t === "IFCADVANCEDFACE" || t === "IFCFACESURFACE" || t === "IFCFACE") {
    tessellateAdvancedFace(mesh, ent, index, scale, uSegments, vSegments, curveSegments, false);
  } else {
    return null;
  }

  return mesh.indices.length > 0 ? mesh : null;
}
