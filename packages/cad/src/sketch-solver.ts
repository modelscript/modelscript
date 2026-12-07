// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — 2D Geometric Constraint Solver, Profile Loop Extractor & Face Projection.
 *
 * Implements a damped Levenberg-Marquardt nonlinear least-squares solver for
 * parametric 2D engineering sketches, exact DOF/over-constraint rank diagnostics,
 * closed profile loop extraction (with inner hole detection), and host B-Rep face
 * edge projection onto sketch planes.
 */

import type { BrepFaceDescriptor, BrepSubShapeTopology, Vec3 } from "./types.js";

export type SketchDatumName = "XY" | "XZ" | "YZ";

export interface SketchPlaneFrame {
  readonly kind: "datum" | "face";
  readonly datum?: SketchDatumName | undefined;
  readonly componentName?: string | undefined;
  readonly faceId?: string | undefined;
  readonly origin: Vec3;
  readonly normal: Vec3;
  readonly uAxis: Vec3;
  readonly vAxis: Vec3;
}

export interface SketchPoint2D {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly fixed?: boolean | undefined;
  readonly construction?: boolean | undefined;
}

export type SketchEntity2D =
  | {
      readonly id: string;
      readonly kind: "line";
      readonly startId: string;
      readonly endId: string;
      readonly construction?: boolean | undefined;
    }
  | {
      readonly id: string;
      readonly kind: "circle";
      readonly centerId: string;
      readonly radius: number;
      readonly fixedRadius?: boolean | undefined;
      readonly construction?: boolean | undefined;
    }
  | {
      readonly id: string;
      readonly kind: "arc";
      readonly centerId: string;
      readonly startId: string;
      readonly endId: string;
      readonly radius: number;
      readonly ccw?: boolean | undefined;
      readonly fixedRadius?: boolean | undefined;
      readonly construction?: boolean | undefined;
    };

export type SketchConstraint2D =
  | { readonly id: string; readonly kind: "fixed"; readonly pointId: string; readonly x: number; readonly y: number }
  | { readonly id: string; readonly kind: "coincident"; readonly pointA: string; readonly pointB: string }
  | { readonly id: string; readonly kind: "horizontal"; readonly lineId: string }
  | { readonly id: string; readonly kind: "vertical"; readonly lineId: string }
  | { readonly id: string; readonly kind: "parallel"; readonly lineA: string; readonly lineB: string }
  | { readonly id: string; readonly kind: "perpendicular"; readonly lineA: string; readonly lineB: string }
  | { readonly id: string; readonly kind: "equal_length"; readonly lineA: string; readonly lineB: string }
  | { readonly id: string; readonly kind: "equal_radius"; readonly entityA: string; readonly entityB: string }
  | { readonly id: string; readonly kind: "concentric"; readonly entityA: string; readonly entityB: string }
  | { readonly id: string; readonly kind: "tangent"; readonly entityA: string; readonly entityB: string }
  | {
      readonly id: string;
      readonly kind: "distance";
      readonly pointA: string;
      readonly pointB: string;
      readonly value: number;
    }
  | {
      readonly id: string;
      readonly kind: "horizontal_distance";
      readonly pointA: string;
      readonly pointB: string;
      readonly value: number;
    }
  | {
      readonly id: string;
      readonly kind: "vertical_distance";
      readonly pointA: string;
      readonly pointB: string;
      readonly value: number;
    }
  | { readonly id: string; readonly kind: "radius"; readonly entityId: string; readonly value: number }
  | {
      readonly id: string;
      readonly kind: "angle";
      readonly lineA: string;
      readonly lineB: string;
      readonly angleDeg: number;
    }
  | { readonly id: string; readonly kind: "midpoint"; readonly pointId: string; readonly lineId: string }
  | {
      readonly id: string;
      readonly kind: "symmetric";
      readonly pointA: string;
      readonly pointB: string;
      readonly lineId: string;
    }
  | { readonly id: string; readonly kind: "point_on_entity"; readonly pointId: string; readonly entityId: string };

export interface Sketch2DDocument {
  readonly id: string;
  readonly plane: SketchPlaneFrame;
  readonly points: readonly SketchPoint2D[];
  readonly entities: readonly SketchEntity2D[];
  readonly constraints: readonly SketchConstraint2D[];
}

export type SketchSolveStatus = "fully_constrained" | "under_constrained" | "over_constrained" | "inconsistent";

export interface SketchSolveResult {
  readonly converged: boolean;
  readonly iterations: number;
  readonly maxResidual: number;
  readonly dof: number;
  readonly rank: number;
  readonly paramCount: number;
  readonly equationCount: number;
  readonly status: SketchSolveStatus;
  readonly conflictingConstraintIds: readonly string[];
  readonly sketch: Sketch2DDocument;
}

export interface SketchProfileLoop2D {
  readonly id: string;
  readonly points: readonly [number, number][];
  readonly area: number;
  readonly isHole: boolean;
  readonly entityIds: readonly string[];
}

export interface SolveSketchOptions {
  readonly maxIterations?: number | undefined;
  readonly tolerance?: number | undefined;
}

function normalize3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-12) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

/**
 * Creates a canonical datum sketch plane (`XY`, `XZ`, or `YZ`).
 */
export function createDatumPlane(datum: SketchDatumName = "XY"): SketchPlaneFrame {
  if (datum === "XZ") {
    return {
      kind: "datum",
      datum,
      origin: [0, 0, 0],
      normal: [0, -1, 0],
      uAxis: [1, 0, 0],
      vAxis: [0, 0, 1],
    };
  }
  if (datum === "YZ") {
    return {
      kind: "datum",
      datum,
      origin: [0, 0, 0],
      normal: [1, 0, 0],
      uAxis: [0, 1, 0],
      vAxis: [0, 0, 1],
    };
  }
  return {
    kind: "datum",
    datum: "XY",
    origin: [0, 0, 0],
    normal: [0, 0, 1],
    uAxis: [1, 0, 0],
    vAxis: [0, 1, 0],
  };
}

/**
 * Constructs an orthonormal right-handed sketch plane anchored on a B-Rep face.
 */
export function createFacePlane(face: BrepFaceDescriptor, componentName?: string): SketchPlaneFrame {
  const normal = normalize3(face.normal);
  const upRef: Vec3 = Math.abs(normal[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
  const uAxis = normalize3(cross3(upRef, normal));
  const vAxis = normalize3(cross3(normal, uAxis));
  return {
    kind: "face",
    componentName,
    faceId: face.id,
    origin: [face.centroid[0], face.centroid[1], face.centroid[2]],
    normal,
    uAxis,
    vAxis,
  };
}

/**
 * Converts a 2D sketch coordinate `(u, v)` on `plane` into 3D coordinates.
 */
export function sketchPointTo3D(plane: SketchPlaneFrame, u: number, v: number): Vec3 {
  return [
    plane.origin[0] + plane.uAxis[0] * u + plane.vAxis[0] * v,
    plane.origin[1] + plane.uAxis[1] * u + plane.vAxis[1] * v,
    plane.origin[2] + plane.uAxis[2] * u + plane.vAxis[2] * v,
  ];
}

/**
 * Projects a 3D point onto `plane`'s `(u, v)` local coordinates.
 */
export function projectPointToSketchPlane(plane: SketchPlaneFrame, point: Vec3): [number, number] {
  const dx = point[0] - plane.origin[0];
  const dy = point[1] - plane.origin[1];
  const dz = point[2] - plane.origin[2];
  return [
    dx * plane.uAxis[0] + dy * plane.uAxis[1] + dz * plane.uAxis[2],
    dx * plane.vAxis[0] + dy * plane.vAxis[1] + dz * plane.vAxis[2],
  ];
}

function solveLinearSystem(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  const M = new Float64Array(A);
  const rhs = new Float64Array(b);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col * n + col]!);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(M[row * n + col]!);
      if (val > maxAbs) {
        maxAbs = val;
        pivotRow = row;
      }
    }
    if (maxAbs < 1e-14) return null;

    if (pivotRow !== col) {
      for (let k = col; k < n; k++) {
        const tmp = M[col * n + k]!;
        M[col * n + k] = M[pivotRow * n + k]!;
        M[pivotRow * n + k] = tmp;
      }
      const tmpR = rhs[col]!;
      rhs[col] = rhs[pivotRow]!;
      rhs[pivotRow] = tmpR;
    }

    const pivot = M[col * n + col]!;
    for (let row = col + 1; row < n; row++) {
      const factor = M[row * n + col]! / pivot;
      if (factor === 0) continue;
      for (let k = col; k < n; k++) {
        M[row * n + k] = M[row * n + k]! - factor * M[col * n + k]!;
      }
      rhs[row] = rhs[row]! - factor * rhs[col]!;
    }
  }

  const x = new Float64Array(n);
  for (let row = n - 1; row >= 0; row--) {
    let sum = rhs[row]!;
    for (let col = row + 1; col < n; col++) {
      sum -= M[row * n + col]! * x[col]!;
    }
    x[row] = sum / M[row * n + row]!;
  }
  return x;
}

function computeMatrixRank(J: Float64Array, rows: number, cols: number, tol = 1e-6): number {
  if (rows === 0 || cols === 0) return 0;
  const M = new Float64Array(J);
  let rank = 0;
  let pivotCol = 0;

  for (let r = 0; r < rows && pivotCol < cols; r++) {
    let bestRow = r;
    let bestCol = pivotCol;
    let bestVal = 0;
    for (let rr = r; rr < rows; rr++) {
      for (let cc = pivotCol; cc < cols; cc++) {
        const v = Math.abs(M[rr * cols + cc]!);
        if (v > bestVal) {
          bestVal = v;
          bestRow = rr;
          bestCol = cc;
        }
      }
    }
    if (bestVal <= tol) break;

    if (bestRow !== r) {
      for (let k = 0; k < cols; k++) {
        const tmp = M[r * cols + k]!;
        M[r * cols + k] = M[bestRow * cols + k]!;
        M[bestRow * cols + k] = tmp;
      }
    }
    if (bestCol !== pivotCol) {
      for (let rr = 0; rr < rows; rr++) {
        const tmp = M[rr * cols + pivotCol]!;
        M[rr * cols + pivotCol] = M[rr * cols + bestCol]!;
        M[rr * cols + bestCol] = tmp;
      }
    }

    const piv = M[r * cols + pivotCol]!;
    for (let rr = r + 1; rr < rows; rr++) {
      const factor = M[rr * cols + pivotCol]! / piv;
      if (Math.abs(factor) < 1e-14) continue;
      for (let k = pivotCol; k < cols; k++) {
        M[rr * cols + k] = M[rr * cols + k]! - factor * M[r * cols + k]!;
      }
    }

    rank++;
    pivotCol++;
  }

  return rank;
}

/**
 * Solves all 2D geometric & dimensional constraints on `sketch` using damped
 * Levenberg-Marquardt nonlinear least squares and reports exact DOF diagnostics.
 */
export function solveSketch2D(sketch: Sketch2DDocument, options?: SolveSketchOptions): SketchSolveResult {
  const maxIterations = options?.maxIterations ?? 60;
  const tolerance = options?.tolerance ?? 1e-8;

  const ptIndexById = new Map<string, number>();
  sketch.points.forEach((p, idx) => ptIndexById.set(p.id, idx));

  const entById = new Map<string, SketchEntity2D>();
  const entIndexById = new Map<string, number>();
  sketch.entities.forEach((e, idx) => {
    entById.set(e.id, e);
    entIndexById.set(e.id, idx);
  });

  // Pack free variables into theta
  const ptParamOffset = new Int32Array(sketch.points.length).fill(-1);
  const entRadiusOffset = new Int32Array(sketch.entities.length).fill(-1);
  const initialParams: number[] = [];

  for (let i = 0; i < sketch.points.length; i++) {
    const p = sketch.points[i]!;
    if (!p.fixed) {
      ptParamOffset[i] = initialParams.length;
      initialParams.push(p.x, p.y);
    }
  }
  for (let i = 0; i < sketch.entities.length; i++) {
    const e = sketch.entities[i]!;
    if ((e.kind === "circle" || e.kind === "arc") && !e.fixedRadius) {
      entRadiusOffset[i] = initialParams.length;
      initialParams.push(Math.max(1e-4, e.radius));
    }
  }

  const paramCount = initialParams.length;
  const theta = Float64Array.from(initialParams);

  const getXY = (t: Float64Array, pointId: string): [number, number] | null => {
    const idx = ptIndexById.get(pointId);
    if (idx === undefined) return null;
    const off = ptParamOffset[idx]!;
    if (off >= 0) return [t[off]!, t[off + 1]!];
    const p = sketch.points[idx]!;
    return [p.x, p.y];
  };

  const getRadius = (t: Float64Array, entId: string): number | null => {
    const idx = entIndexById.get(entId);
    if (idx === undefined) return null;
    const e = sketch.entities[idx]!;
    if (e.kind !== "circle" && e.kind !== "arc") return null;
    const off = entRadiusOffset[idx]!;
    return off >= 0 ? Math.abs(t[off]!) : e.radius;
  };

  // Pre-choose tangent sign for smooth circle-line & circle-circle tangency
  const tangentSigns = new Map<string, number>();
  for (const c of sketch.constraints) {
    if (c.kind !== "tangent") continue;
    const eA = entById.get(c.entityA);
    const eB = entById.get(c.entityB);
    if (!eA || !eB) continue;
    if (
      (eA.kind === "line" && (eB.kind === "circle" || eB.kind === "arc")) ||
      (eB.kind === "line" && (eA.kind === "circle" || eA.kind === "arc"))
    ) {
      const line = eA.kind === "line" ? eA : (eB as Extract<SketchEntity2D, { kind: "line" }>);
      const circ = eA.kind === "line" ? (eB as Extract<SketchEntity2D, { kind: "circle" | "arc" }>) : eA;
      const p1 = getXY(theta, line.startId);
      const p2 = getXY(theta, line.endId);
      const cp = getXY(theta, circ.centerId);
      if (p1 && p2 && cp) {
        const cross = (p2[0] - p1[0]) * (cp[1] - p1[1]) - (p2[1] - p1[1]) * (cp[0] - p1[0]);
        tangentSigns.set(c.id, cross >= 0 ? 1 : -1);
      }
    } else if ((eA.kind === "circle" || eA.kind === "arc") && (eB.kind === "circle" || eB.kind === "arc")) {
      const cA = getXY(theta, eA.centerId);
      const cB = getXY(theta, eB.centerId);
      if (cA && cB) {
        const dist = Math.hypot(cB[0] - cA[0], cB[1] - cA[1]);
        const extErr = Math.abs(dist - (eA.radius + eB.radius));
        const intErr = Math.abs(dist - Math.abs(eA.radius - eB.radius));
        tangentSigns.set(c.id, extErr <= intErr ? 1 : -1);
      }
    }
  }

  interface ResidualSlice {
    readonly constraintId: string;
    readonly start: number;
    readonly count: number;
  }

  const evalResiduals = (t: Float64Array): { r: Float64Array; slices: ResidualSlice[] } => {
    const out: number[] = [];
    const slices: ResidualSlice[] = [];

    const pushSlice = (constraintId: string, vals: readonly number[]): void => {
      slices.push({ constraintId, start: out.length, count: vals.length });
      for (const v of vals) out.push(v);
    };

    // Enforce arc start/end points remain on arc circle radius
    for (const ent of sketch.entities) {
      if (ent.kind !== "arc") continue;
      const cp = getXY(t, ent.centerId);
      const sp = getXY(t, ent.startId);
      const ep = getXY(t, ent.endId);
      const r = getRadius(t, ent.id);
      if (cp && sp && ep && r !== null) {
        pushSlice(`__arc_r_${ent.id}`, [
          Math.hypot(sp[0] - cp[0], sp[1] - cp[1]) - r,
          Math.hypot(ep[0] - cp[0], ep[1] - cp[1]) - r,
        ]);
      }
    }

    for (const c of sketch.constraints) {
      switch (c.kind) {
        case "fixed": {
          const p = getXY(t, c.pointId);
          if (p) pushSlice(c.id, [p[0] - c.x, p[1] - c.y]);
          break;
        }
        case "coincident": {
          const a = getXY(t, c.pointA);
          const b = getXY(t, c.pointB);
          if (a && b) pushSlice(c.id, [a[0] - b[0], a[1] - b[1]]);
          break;
        }
        case "horizontal": {
          const l = entById.get(c.lineId);
          if (l?.kind === "line") {
            const a = getXY(t, l.startId);
            const b = getXY(t, l.endId);
            if (a && b) pushSlice(c.id, [a[1] - b[1]]);
          }
          break;
        }
        case "vertical": {
          const l = entById.get(c.lineId);
          if (l?.kind === "line") {
            const a = getXY(t, l.startId);
            const b = getXY(t, l.endId);
            if (a && b) pushSlice(c.id, [a[0] - b[0]]);
          }
          break;
        }
        case "parallel":
        case "perpendicular":
        case "equal_length":
        case "angle": {
          const lA = entById.get(c.lineA);
          const lB = entById.get(c.lineB);
          if (lA?.kind === "line" && lB?.kind === "line") {
            const a1 = getXY(t, lA.startId);
            const a2 = getXY(t, lA.endId);
            const b1 = getXY(t, lB.startId);
            const b2 = getXY(t, lB.endId);
            if (a1 && a2 && b1 && b2) {
              const dax = a2[0] - a1[0];
              const day = a2[1] - a1[1];
              const dbx = b2[0] - b1[0];
              const dby = b2[1] - b1[1];
              const lenA = Math.hypot(dax, day);
              const lenB = Math.hypot(dbx, dby);
              const denom = Math.max(1e-4, lenA * lenB);
              if (c.kind === "parallel") {
                pushSlice(c.id, [(dax * dby - day * dbx) / denom]);
              } else if (c.kind === "perpendicular") {
                pushSlice(c.id, [(dax * dbx + day * dby) / denom]);
              } else if (c.kind === "equal_length") {
                pushSlice(c.id, [lenA - lenB]);
              } else {
                const rad = (c.angleDeg * Math.PI) / 180;
                const crossN = (dax * dby - day * dbx) / denom;
                const dotN = (dax * dbx + day * dby) / denom;
                pushSlice(c.id, [crossN * Math.cos(rad) - dotN * Math.sin(rad)]);
              }
            }
          }
          break;
        }
        case "equal_radius": {
          const rA = getRadius(t, c.entityA);
          const rB = getRadius(t, c.entityB);
          if (rA !== null && rB !== null) pushSlice(c.id, [rA - rB]);
          break;
        }
        case "concentric": {
          const eA = entById.get(c.entityA);
          const eB = entById.get(c.entityB);
          if (eA && eB && (eA.kind === "circle" || eA.kind === "arc") && (eB.kind === "circle" || eB.kind === "arc")) {
            const cA = getXY(t, eA.centerId);
            const cB = getXY(t, eB.centerId);
            if (cA && cB) pushSlice(c.id, [cA[0] - cB[0], cA[1] - cB[1]]);
          }
          break;
        }
        case "tangent": {
          const eA = entById.get(c.entityA);
          const eB = entById.get(c.entityB);
          const sign = tangentSigns.get(c.id) ?? 1;
          if (eA && eB) {
            if (
              (eA.kind === "line" && (eB.kind === "circle" || eB.kind === "arc")) ||
              (eB.kind === "line" && (eA.kind === "circle" || eA.kind === "arc"))
            ) {
              const line = eA.kind === "line" ? eA : (eB as Extract<SketchEntity2D, { kind: "line" }>);
              const circ = eA.kind === "line" ? (eB as Extract<SketchEntity2D, { kind: "circle" | "arc" }>) : eA;
              const p1 = getXY(t, line.startId);
              const p2 = getXY(t, line.endId);
              const cp = getXY(t, circ.centerId);
              const r = getRadius(t, circ.id);
              if (p1 && p2 && cp && r !== null) {
                const dx = p2[0] - p1[0];
                const dy = p2[1] - p1[1];
                const len = Math.max(1e-6, Math.hypot(dx, dy));
                const signedDist = (dx * (cp[1] - p1[1]) - dy * (cp[0] - p1[0])) / len;
                pushSlice(c.id, [signedDist - sign * r]);
              }
            } else if ((eA.kind === "circle" || eA.kind === "arc") && (eB.kind === "circle" || eB.kind === "arc")) {
              const cA = getXY(t, eA.centerId);
              const cB = getXY(t, eB.centerId);
              const rA = getRadius(t, eA.id);
              const rB = getRadius(t, eB.id);
              if (cA && cB && rA !== null && rB !== null) {
                const dist = Math.hypot(cB[0] - cA[0], cB[1] - cA[1]);
                const targetDist = sign >= 0 ? rA + rB : Math.abs(rA - rB);
                pushSlice(c.id, [dist - targetDist]);
              }
            }
          }
          break;
        }
        case "distance":
        case "horizontal_distance":
        case "vertical_distance": {
          const a = getXY(t, c.pointA);
          const b = getXY(t, c.pointB);
          if (a && b) {
            if (c.kind === "distance") {
              pushSlice(c.id, [Math.hypot(b[0] - a[0], b[1] - a[1]) - c.value]);
            } else if (c.kind === "horizontal_distance") {
              pushSlice(c.id, [b[0] - a[0] - c.value]);
            } else {
              pushSlice(c.id, [b[1] - a[1] - c.value]);
            }
          }
          break;
        }
        case "radius": {
          const r = getRadius(t, c.entityId);
          if (r !== null) pushSlice(c.id, [r - c.value]);
          break;
        }
        case "midpoint": {
          const p = getXY(t, c.pointId);
          const l = entById.get(c.lineId);
          if (p && l?.kind === "line") {
            const a = getXY(t, l.startId);
            const b = getXY(t, l.endId);
            if (a && b) {
              pushSlice(c.id, [p[0] - 0.5 * (a[0] + b[0]), p[1] - 0.5 * (a[1] + b[1])]);
            }
          }
          break;
        }
        case "symmetric": {
          const a = getXY(t, c.pointA);
          const b = getXY(t, c.pointB);
          const l = entById.get(c.lineId);
          if (a && b && l?.kind === "line") {
            const l1 = getXY(t, l.startId);
            const l2 = getXY(t, l.endId);
            if (l1 && l2) {
              const dx = l2[0] - l1[0];
              const dy = l2[1] - l1[1];
              const len = Math.max(1e-6, Math.hypot(dx, dy));
              const mx = 0.5 * (a[0] + b[0]);
              const my = 0.5 * (a[1] + b[1]);
              const midOnLine = (dx * (my - l1[1]) - dy * (mx - l1[0])) / len;
              const abPerpLine = ((b[0] - a[0]) * dx + (b[1] - a[1]) * dy) / len;
              pushSlice(c.id, [midOnLine, abPerpLine]);
            }
          }
          break;
        }
        case "point_on_entity": {
          const p = getXY(t, c.pointId);
          const ent = entById.get(c.entityId);
          if (p && ent?.kind === "line") {
            const l1 = getXY(t, ent.startId);
            const l2 = getXY(t, ent.endId);
            if (l1 && l2) {
              const dx = l2[0] - l1[0];
              const dy = l2[1] - l1[1];
              const len = Math.max(1e-6, Math.hypot(dx, dy));
              pushSlice(c.id, [(dx * (p[1] - l1[1]) - dy * (p[0] - l1[0])) / len]);
            }
          } else if (p && (ent?.kind === "circle" || ent?.kind === "arc")) {
            const cp = getXY(t, ent.centerId);
            const r = getRadius(t, ent.id);
            if (cp && r !== null) {
              pushSlice(c.id, [Math.hypot(p[0] - cp[0], p[1] - cp[1]) - r]);
            }
          }
          break;
        }
      }
    }

    return { r: Float64Array.from(out), slices };
  };

  const computeJacobian = (t: Float64Array, eqCount: number): Float64Array => {
    const J = new Float64Array(eqCount * paramCount);
    const h = 1e-6;
    const tPert = new Float64Array(t);
    for (let col = 0; col < paramCount; col++) {
      const orig = t[col]!;
      tPert[col] = orig + h;
      const rPlus = evalResiduals(tPert).r;
      tPert[col] = orig - h;
      const rMinus = evalResiduals(tPert).r;
      tPert[col] = orig;
      const inv2h = 0.5 / h;
      for (let row = 0; row < eqCount; row++) {
        J[row * paramCount + col] = ((rPlus[row] ?? 0) - (rMinus[row] ?? 0)) * inv2h;
      }
    }
    return J;
  };

  let cur = evalResiduals(theta);
  const equationCount = cur.r.length;

  let lambda = 1e-3;
  let iterations = 0;

  const maxAbsOf = (arr: Float64Array): number => {
    let m = 0;
    for (let i = 0; i < arr.length; i++) {
      const a = Math.abs(arr[i]!);
      if (a > m) m = a;
    }
    return m;
  };

  const sqNormOf = (arr: Float64Array): number => {
    let s = 0;
    for (let i = 0; i < arr.length; i++) s += arr[i]! * arr[i]!;
    return s;
  };

  let maxResidual = maxAbsOf(cur.r);
  let curCost = 0.5 * sqNormOf(cur.r);

  if (paramCount > 0 && equationCount > 0 && maxResidual > tolerance) {
    for (let iter = 0; iter < maxIterations; iter++) {
      iterations = iter + 1;
      const J = computeJacobian(theta, equationCount);

      // Normal equations: A = J^T J, g = -J^T r
      const A = new Float64Array(paramCount * paramCount);
      const g = new Float64Array(paramCount);
      for (let i = 0; i < paramCount; i++) {
        let gi = 0;
        for (let row = 0; row < equationCount; row++) {
          gi -= J[row * paramCount + i]! * cur.r[row]!;
        }
        g[i] = gi;
        for (let j = i; j < paramCount; j++) {
          let sum = 0;
          for (let row = 0; row < equationCount; row++) {
            sum += J[row * paramCount + i]! * J[row * paramCount + j]!;
          }
          A[i * paramCount + j] = sum;
          A[j * paramCount + i] = sum;
        }
      }

      let accepted = false;
      for (let attempt = 0; attempt < 8; attempt++) {
        const damped = new Float64Array(A);
        for (let i = 0; i < paramCount; i++) {
          const diag = Math.max(1.0, A[i * paramCount + i]!);
          damped[i * paramCount + i] = A[i * paramCount + i]! + lambda * diag;
        }
        const delta = solveLinearSystem(damped, g, paramCount);
        if (!delta) {
          lambda *= 10;
          continue;
        }

        const stepNorm = maxAbsOf(delta);
        const trial = new Float64Array(theta);
        for (let i = 0; i < paramCount; i++) trial[i] = trial[i]! + delta[i]!;

        const trialEval = evalResiduals(trial);
        const trialCost = 0.5 * sqNormOf(trialEval.r);

        if (trialCost < curCost || stepNorm < 1e-12) {
          theta.set(trial);
          cur = trialEval;
          curCost = trialCost;
          maxResidual = maxAbsOf(cur.r);
          lambda = Math.max(1e-9, lambda * 0.3);
          accepted = true;
          break;
        }
        lambda = Math.min(1e9, lambda * 5);
      }

      if (!accepted || maxResidual <= tolerance) {
        break;
      }
    }
  }

  // Final rank & conflict diagnostics
  const finalJ = paramCount > 0 && equationCount > 0 ? computeJacobian(theta, equationCount) : new Float64Array(0);
  const rank = computeMatrixRank(finalJ, equationCount, paramCount, 1e-5);
  const dof = Math.max(0, paramCount - rank);

  const conflictingConstraintIds: string[] = [];
  for (const s of cur.slices) {
    if (s.constraintId.startsWith("__arc_r_")) continue;
    let sliceMax = 0;
    for (let k = 0; k < s.count; k++) {
      sliceMax = Math.max(sliceMax, Math.abs(cur.r[s.start + k]!));
    }
    if (sliceMax > 1e-4) {
      conflictingConstraintIds.push(s.constraintId);
    }
  }

  const converged = maxResidual <= 1e-4;
  let status: SketchSolveStatus;
  if (!converged) {
    status = "inconsistent";
  } else if (equationCount > rank) {
    status = "over_constrained";
  } else if (dof === 0) {
    status = "fully_constrained";
  } else {
    status = "under_constrained";
  }

  const solvedPoints: SketchPoint2D[] = sketch.points.map((p, idx) => {
    const off = ptParamOffset[idx]!;
    if (off < 0) return p;
    return { ...p, x: theta[off]!, y: theta[off + 1]! };
  });

  const solvedEntities: SketchEntity2D[] = sketch.entities.map((e, idx) => {
    const off = entRadiusOffset[idx]!;
    if (off < 0 || (e.kind !== "circle" && e.kind !== "arc")) return e;
    return { ...e, radius: Math.max(1e-4, Math.abs(theta[off]!)) };
  });

  return {
    converged,
    iterations,
    maxResidual,
    dof,
    rank,
    paramCount,
    equationCount,
    status,
    conflictingConstraintIds,
    sketch: {
      ...sketch,
      points: solvedPoints,
      entities: solvedEntities,
    },
  };
}

function signedPolygonArea2D(pts: readonly [number, number][]): number {
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i]!;
    const [x1, y1] = pts[(i + 1) % pts.length]!;
    area2 += x0 * y1 - x1 * y0;
  }
  return area2 * 0.5;
}

function pointInPolygon2D(pt: readonly [number, number], poly: readonly [number, number][]): boolean {
  let inside = false;
  const [px, py] = pt;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-18) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Extracts closed profile polygon loops from non-construction sketch entities
 * and flags inner loops enclosed by outer loops as `isHole: true`.
 */
export function extractClosedProfiles2D(sketch: Sketch2DDocument, circleSegments = 32): SketchProfileLoop2D[] {
  const ptById = new Map<string, SketchPoint2D>();
  for (const p of sketch.points) ptById.set(p.id, p);

  const rawLoops: Array<{ id: string; points: [number, number][]; entityIds: string[] }> = [];

  // 1. Standalone circles form closed loops
  for (const ent of sketch.entities) {
    if (ent.construction || ent.kind !== "circle") continue;
    const center = ptById.get(ent.centerId);
    if (!center || ent.radius <= 1e-6) continue;
    const pts: [number, number][] = [];
    for (let i = 0; i < circleSegments; i++) {
      const a = (i / circleSegments) * Math.PI * 2;
      pts.push([center.x + ent.radius * Math.cos(a), center.y + ent.radius * Math.sin(a)]);
    }
    rawLoops.push({ id: `loop_${ent.id}`, points: pts, entityIds: [ent.id] });
  }

  // 2. Chain connected line/arc edges into closed loops by point ID
  const chainable = sketch.entities.filter(
    (e): e is Extract<SketchEntity2D, { kind: "line" | "arc" }> =>
      !e.construction && (e.kind === "line" || e.kind === "arc"),
  );

  // Also merge coincident points via spatial key so touching endpoints form closed chains
  const spatialKey = (ptId: string): string => {
    const p = ptById.get(ptId);
    if (!p) return ptId;
    return `${Math.round(p.x * 1e4)},${Math.round(p.y * 1e4)}`;
  };

  const adj = new Map<string, number[]>();
  for (let i = 0; i < chainable.length; i++) {
    const e = chainable[i]!;
    const ks = spatialKey(e.startId);
    const ke = spatialKey(e.endId);
    let l1 = adj.get(ks);
    if (!l1) {
      l1 = [];
      adj.set(ks, l1);
    }
    l1.push(i);
    if (ke !== ks) {
      let l2 = adj.get(ke);
      if (!l2) {
        l2 = [];
        adj.set(ke, l2);
      }
      l2.push(i);
    }
  }

  const used = new Uint8Array(chainable.length);
  for (let startIdx = 0; startIdx < chainable.length; startIdx++) {
    if (used[startIdx]) continue;
    const e0 = chainable[startIdx]!;
    used[startIdx] = 1;
    const startKey = spatialKey(e0.startId);
    let curKey = spatialKey(e0.endId);
    const loopPts: [number, number][] = [];
    const loopEnts: string[] = [e0.id];

    const pushEntityVerts = (ent: Extract<SketchEntity2D, { kind: "line" | "arc" }>, reversed: boolean): void => {
      const pStart = ptById.get(reversed ? ent.endId : ent.startId);
      const pEnd = ptById.get(reversed ? ent.startId : ent.endId);
      if (!pStart || !pEnd) return;
      if (ent.kind === "line") {
        loopPts.push([pStart.x, pStart.y]);
        return;
      }
      const cp = ptById.get(ent.centerId);
      if (!cp) {
        loopPts.push([pStart.x, pStart.y]);
        return;
      }
      const a0 = Math.atan2(pStart.y - cp.y, pStart.x - cp.x);
      const a1 = Math.atan2(pEnd.y - cp.y, pEnd.x - cp.x);
      const ccw = reversed ? !(ent.ccw ?? true) : (ent.ccw ?? true);
      let sweep = a1 - a0;
      if (ccw && sweep <= 0) sweep += Math.PI * 2;
      if (!ccw && sweep >= 0) sweep -= Math.PI * 2;
      const steps = Math.max(4, Math.ceil((Math.abs(sweep) / (Math.PI * 2)) * circleSegments));
      for (let s = 0; s < steps; s++) {
        const ang = a0 + (sweep * s) / steps;
        loopPts.push([cp.x + ent.radius * Math.cos(ang), cp.y + ent.radius * Math.sin(ang)]);
      }
    };

    pushEntityVerts(e0, false);

    let closed = curKey === startKey;
    let guard = 0;
    while (!closed && guard++ < chainable.length + 2) {
      const candidates = (adj.get(curKey) ?? []).filter((idx) => !used[idx]);
      if (candidates.length === 0) break;
      const nxtIdx = candidates[0]!;
      used[nxtIdx] = 1;
      const nxt = chainable[nxtIdx]!;
      loopEnts.push(nxt.id);
      const ks = spatialKey(nxt.startId);
      const reversed = ks !== curKey;
      pushEntityVerts(nxt, reversed);
      curKey = reversed ? ks : spatialKey(nxt.endId);
      if (curKey === startKey) closed = true;
    }

    if (closed && loopPts.length >= 3) {
      rawLoops.push({ id: `loop_${rawLoops.length}`, points: loopPts, entityIds: loopEnts });
    }
  }

  const areas = rawLoops.map((l) => signedPolygonArea2D(l.points));
  return rawLoops.map((l, idx) => {
    const absArea = Math.abs(areas[idx]!);
    const orderedPts = areas[idx]! >= 0 ? l.points : [...l.points].reverse();
    const probe = orderedPts[0]!;
    let depth = 0;
    for (let j = 0; j < rawLoops.length; j++) {
      if (j === idx || Math.abs(areas[j]!) <= absArea + 1e-6) continue;
      if (pointInPolygon2D(probe, rawLoops[j]!.points)) depth++;
    }
    return {
      id: l.id,
      points: orderedPts,
      area: absArea,
      isHole: depth % 2 === 1,
      entityIds: l.entityIds,
    };
  });
}

/**
 * Projects edges belonging to a host B-Rep face onto `plane` as fixed construction geometry
 * so sketches on a face can snap or constrain directly to existing solid boundaries.
 */
export function projectFaceBoundaryToSketch(
  topology: BrepSubShapeTopology,
  faceId: string,
  plane: SketchPlaneFrame,
): { points: SketchPoint2D[]; entities: SketchEntity2D[] } {
  const points: SketchPoint2D[] = [];
  const entities: SketchEntity2D[] = [];
  const pointKeyMap = new Map<string, string>();

  const getOrAddProjectedPoint = (pos: Vec3): string => {
    const [u, v] = projectPointToSketchPlane(plane, pos);
    const key = `${Math.round(u * 1e4)},${Math.round(v * 1e4)}`;
    const existing = pointKeyMap.get(key);
    if (existing) return existing;
    const id = `proj_pt_${points.length}`;
    pointKeyMap.set(key, id);
    points.push({ id, x: u, y: v, fixed: true, construction: true });
    return id;
  };

  for (const edge of topology.edges) {
    if (edge.adjacentFaces[0] !== faceId && edge.adjacentFaces[1] !== faceId) continue;
    for (let i = 1; i < edge.points.length; i++) {
      const a = getOrAddProjectedPoint(edge.points[i - 1]!);
      const b = getOrAddProjectedPoint(edge.points[i]!);
      if (a === b) continue;
      entities.push({
        id: `proj_edge_${entities.length}`,
        kind: "line",
        startId: a,
        endId: b,
        construction: true,
      });
    }
  }

  return { points, entities };
}

export type EntityDofStatus = "under" | "fully" | "over";

/**
 * Classifies every sketch point and entity as `"under" | "fully" | "over"`
 * constrained for Shapr3D/Onshape-style DOF feedback coloring.
 */
export function classifySketchEntityDof(solved: SketchSolveResult): {
  points: Record<string, EntityDofStatus>;
  entities: Record<string, EntityDofStatus>;
} {
  const points: Record<string, EntityDofStatus> = {};
  const entities: Record<string, EntityDofStatus> = {};
  const status: EntityDofStatus =
    solved.status === "over_constrained" || solved.status === "inconsistent"
      ? "over"
      : solved.status === "fully_constrained"
        ? "fully"
        : "under";

  const conflictSet = new Set(solved.conflictingConstraintIds);
  const conflictedPoints = new Set<string>();
  const conflictedEntities = new Set<string>();

  for (const c of solved.sketch.constraints) {
    if (!conflictSet.has(c.id)) continue;
    if ("pointId" in c) conflictedPoints.add(c.pointId);
    if ("pointA" in c) {
      conflictedPoints.add(c.pointA);
      conflictedPoints.add(c.pointB);
    }
    if ("lineId" in c) conflictedEntities.add(c.lineId);
    if ("lineA" in c) {
      conflictedEntities.add(c.lineA);
      conflictedEntities.add(c.lineB);
    }
    if ("entityId" in c) conflictedEntities.add(c.entityId);
    if ("entityA" in c) {
      conflictedEntities.add(c.entityA);
      conflictedEntities.add(c.entityB);
    }
  }

  for (const pt of solved.sketch.points) {
    points[pt.id] = pt.fixed ? "fully" : conflictedPoints.has(pt.id) ? "over" : status;
  }
  for (const ent of solved.sketch.entities) {
    entities[ent.id] = conflictedEntities.has(ent.id) ? "over" : status;
  }
  return { points, entities };
}

/** Projects a single 3D edge polyline onto `plane` as fixed construction geometry ("Use / Convert Entities"). */
export function projectEdgeToSketch(
  edgePoints: readonly Vec3[],
  plane: SketchPlaneFrame,
  prefix = "proj_use",
): { points: SketchPoint2D[]; entities: SketchEntity2D[] } {
  const points: SketchPoint2D[] = [];
  const entities: SketchEntity2D[] = [];
  for (let i = 0; i < edgePoints.length; i++) {
    const [x, y] = projectPointToSketchPlane(plane, edgePoints[i]!);
    points.push({ id: `${prefix}_p_${i}`, x, y, fixed: true, construction: true });
    if (i > 0) {
      entities.push({
        id: `${prefix}_e_${i}`,
        kind: "line",
        startId: `${prefix}_p_${i - 1}`,
        endId: `${prefix}_p_${i}`,
        construction: true,
      });
    }
  }
  return { points, entities };
}

/** Creates two parallel lines + end arcs forming a capsule slot centered between `a` and `b`. */
export function createSlotEntities(
  ax: number,
  ay: number,
  bx: number,
  by: number,
  radius: number,
  prefix = "slot",
): { points: SketchPoint2D[]; entities: SketchEntity2D[] } {
  const dx = bx - ax;
  const dy = by - ay;
  const len = Math.hypot(dx, dy) || 1;
  const nx = (-dy / len) * radius;
  const ny = (dx / len) * radius;
  const points: SketchPoint2D[] = [
    { id: `${prefix}_ca`, x: ax, y: ay },
    { id: `${prefix}_cb`, x: bx, y: by },
    { id: `${prefix}_p0`, x: ax + nx, y: ay + ny },
    { id: `${prefix}_p1`, x: bx + nx, y: by + ny },
    { id: `${prefix}_p2`, x: bx - nx, y: by - ny },
    { id: `${prefix}_p3`, x: ax - nx, y: ay - ny },
  ];
  const entities: SketchEntity2D[] = [
    { id: `${prefix}_l1`, kind: "line", startId: `${prefix}_p0`, endId: `${prefix}_p1` },
    {
      id: `${prefix}_a1`,
      kind: "arc",
      centerId: `${prefix}_cb`,
      startId: `${prefix}_p2`,
      endId: `${prefix}_p1`,
      radius,
      ccw: true,
    },
    { id: `${prefix}_l2`, kind: "line", startId: `${prefix}_p2`, endId: `${prefix}_p3` },
    {
      id: `${prefix}_a2`,
      kind: "arc",
      centerId: `${prefix}_ca`,
      startId: `${prefix}_p0`,
      endId: `${prefix}_p3`,
      radius,
      ccw: true,
    },
  ];
  return { points, entities };
}

/** Mirrors selected sketch entities across a reference line, adding `symmetric` constraints. */
export function mirrorSketchEntities(doc: Sketch2DDocument, axisLineId: string): Sketch2DDocument {
  const axis = doc.entities.find((e) => e.id === axisLineId && e.kind === "line");
  if (!axis || axis.kind !== "line") return doc;
  const pMap = new Map(doc.points.map((p) => [p.id, p]));
  const a1 = pMap.get(axis.startId);
  const a2 = pMap.get(axis.endId);
  if (!a1 || !a2) return doc;
  const dx = a2.x - a1.x;
  const dy = a2.y - a1.y;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-12) return doc;

  const newPoints = [...doc.points];
  const newEntities = [...doc.entities];
  const newConstraints = [...doc.constraints];
  const mirroredPtMap = new Map<string, string>();

  const reflectPt = (ptId: string): string => {
    const existing = mirroredPtMap.get(ptId);
    if (existing) return existing;
    if (ptId === axis.startId || ptId === axis.endId) return ptId;
    const p = pMap.get(ptId);
    if (!p) return ptId;
    const vx = p.x - a1.x;
    const vy = p.y - a1.y;
    const t = (vx * dx + vy * dy) / len2;
    const px = a1.x + t * dx;
    const py = a1.y + t * dy;
    const newId = `${ptId}_mir_${newPoints.length}`;
    newPoints.push({ id: newId, x: 2 * px - p.x, y: 2 * py - p.y, construction: p.construction });
    newConstraints.push({
      id: `sym_${newConstraints.length}`,
      kind: "symmetric",
      pointA: ptId,
      pointB: newId,
      lineId: axisLineId,
    });
    mirroredPtMap.set(ptId, newId);
    return newId;
  };

  for (const e of doc.entities) {
    if (e.id === axisLineId || e.construction) continue;
    if (e.kind === "line") {
      newEntities.push({
        id: `${e.id}_mir_${newEntities.length}`,
        kind: "line",
        startId: reflectPt(e.startId),
        endId: reflectPt(e.endId),
      });
    } else if (e.kind === "circle") {
      newEntities.push({
        id: `${e.id}_mir_${newEntities.length}`,
        kind: "circle",
        centerId: reflectPt(e.centerId),
        radius: e.radius,
      });
    }
  }

  return {
    ...doc,
    points: newPoints,
    entities: newEntities,
    constraints: newConstraints,
  };
}

/** Creates a linear 2D sketch pattern across `count` instances spaced by `[dx, dy]`. */
export function patternSketchEntities(doc: Sketch2DDocument, dx: number, dy: number, count: number): Sketch2DDocument {
  const safeCount = Math.max(1, Math.floor(count));
  const pMap = new Map(doc.points.map((p) => [p.id, p]));
  const newPoints = [...doc.points];
  const newEntities = [...doc.entities];

  for (let k = 1; k < safeCount; k++) {
    const offX = dx * k;
    const offY = dy * k;
    const ptRemap = new Map<string, string>();
    const clonePt = (ptId: string): string => {
      const hit = ptRemap.get(ptId);
      if (hit) return hit;
      const src = pMap.get(ptId);
      if (!src) return ptId;
      const nid = `${ptId}_pat_${k}`;
      ptRemap.set(ptId, nid);
      newPoints.push({ id: nid, x: src.x + offX, y: src.y + offY, construction: src.construction });
      return nid;
    };

    for (const e of doc.entities) {
      if (e.construction) continue;
      if (e.kind === "line") {
        newEntities.push({
          id: `${e.id}_pat_${k}`,
          kind: "line",
          startId: clonePt(e.startId),
          endId: clonePt(e.endId),
        });
      } else if (e.kind === "circle") {
        newEntities.push({
          id: `${e.id}_pat_${k}`,
          kind: "circle",
          centerId: clonePt(e.centerId),
          radius: e.radius,
        });
      }
    }
  }
  return { ...doc, points: newPoints, entities: newEntities };
}
