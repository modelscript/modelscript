// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — TypeScript Bridge for the In-WASM 2D Geometric Constraint Solver.
 */

import type { SdfTapeBuilder } from "./sdf-tape.js";

const GCS_FIXED_VAL = 1;
const GCS_COINCIDENT = 2;
const GCS_HORIZONTAL = 3;
const GCS_VERTICAL = 4;
const GCS_DISTANCE = 5;
const GCS_HORIZ_DIST = 6;
const GCS_VERT_DIST = 7;
const GCS_PARALLEL = 8;
const GCS_PERPENDICULAR = 9;
const GCS_EQUAL_LENGTH = 10;
const GCS_POINT_ON_LINE = 11;
const GCS_MIDPOINT = 12;
const GCS_TANGENT_LINE_CIRCLE = 13;
const GCS_ANGLE = 14;

const INVALID_IDX = 0xffffffff;

export type GcsSolveStatus = "well_constrained" | "under_constrained" | "over_constrained" | "inconsistent";

export interface WasmSketchPoint {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly fixed?: boolean | undefined;
}

export interface WasmSketchLine {
  readonly id: string;
  readonly startId: string;
  readonly endId: string;
}

export interface WasmSketchCircle {
  readonly id: string;
  readonly centerId: string;
  readonly radius: number;
  readonly fixedRadius?: boolean | undefined;
}

export type WasmLineRef = string | readonly [string, string];

export type WasmSketchConstraint =
  | { readonly kind: "fixed"; readonly pointId: string; readonly x: number; readonly y: number }
  | { readonly kind: "coincident"; readonly pointA: string; readonly pointB: string }
  | { readonly kind: "horizontal"; readonly line: WasmLineRef }
  | { readonly kind: "vertical"; readonly line: WasmLineRef }
  | { readonly kind: "distance"; readonly pointA: string; readonly pointB: string; readonly value: number }
  | { readonly kind: "horizontal_distance"; readonly pointA: string; readonly pointB: string; readonly value: number }
  | { readonly kind: "vertical_distance"; readonly pointA: string; readonly pointB: string; readonly value: number }
  | { readonly kind: "parallel"; readonly lineA: WasmLineRef; readonly lineB: WasmLineRef }
  | { readonly kind: "perpendicular"; readonly lineA: WasmLineRef; readonly lineB: WasmLineRef }
  | { readonly kind: "equal_length"; readonly lineA: WasmLineRef; readonly lineB: WasmLineRef }
  | { readonly kind: "point_on_line"; readonly pointId: string; readonly line: WasmLineRef }
  | { readonly kind: "midpoint"; readonly pointId: string; readonly line: WasmLineRef }
  | { readonly kind: "tangent_line_circle"; readonly line: WasmLineRef; readonly circleId: string }
  | { readonly kind: "angle"; readonly lineA: WasmLineRef; readonly lineB: WasmLineRef; readonly angleRad: number };

export interface WasmSketchSpec {
  readonly points: readonly WasmSketchPoint[];
  readonly lines?: readonly WasmSketchLine[] | undefined;
  readonly circles?: readonly WasmSketchCircle[] | undefined;
  readonly constraints: readonly WasmSketchConstraint[];
}

export interface WasmSketchSolveOptions {
  readonly maxIterations?: number | undefined;
  readonly tolerance?: number | undefined;
}

export interface WasmSketchSolveResult {
  readonly converged: boolean;
  readonly status: GcsSolveStatus;
  readonly dof: number;
  readonly rank: number;
  readonly eqCount: number;
  readonly residual: number;
  readonly iterations: number;
  readonly points: Record<string, { readonly x: number; readonly y: number }>;
  readonly radii: Record<string, number>;
}

function mapStatus(code: number): GcsSolveStatus {
  switch (code) {
    case 0:
      return "well_constrained";
    case 1:
      return "under_constrained";
    case 2:
      return "over_constrained";
    default:
      return "inconsistent";
  }
}

/**
 * Solves a 2D parametric sketch constraint system inside `sdf_kernel.wasm`.
 */
export function solveSketchWasm(
  builder: SdfTapeBuilder,
  spec: WasmSketchSpec,
  options: WasmSketchSolveOptions = {},
): WasmSketchSolveResult {
  const { wasm } = builder;
  wasm.gcsReset();

  const ptVars = new Map<string, { xVar: number; yVar: number }>();
  for (const pt of spec.points) {
    const fixedFlag = pt.fixed ? 1 : 0;
    const xVar = wasm.gcsAllocVar(pt.x, fixedFlag);
    const yVar = wasm.gcsAllocVar(pt.y, fixedFlag);
    if (xVar === INVALID_IDX || yVar === INVALID_IDX) {
      throw new Error(`WASM GCS variable capacity exceeded while adding point '${pt.id}'.`);
    }
    ptVars.set(pt.id, { xVar, yVar });
  }

  const lineMap = new Map<string, readonly [string, string]>();
  for (const ln of spec.lines ?? []) {
    lineMap.set(ln.id, [ln.startId, ln.endId]);
  }

  const circleVars = new Map<string, { centerId: string; rVar: number }>();
  for (const c of spec.circles ?? []) {
    const rVar = wasm.gcsAllocVar(c.radius, c.fixedRadius ? 1 : 0);
    if (rVar === INVALID_IDX) {
      throw new Error(`WASM GCS variable capacity exceeded while adding circle '${c.id}'.`);
    }
    circleVars.set(c.id, { centerId: c.centerId, rVar });
  }

  const getPt = (id: string): { xVar: number; yVar: number } => {
    const v = ptVars.get(id);
    if (!v) throw new Error(`Unknown sketch point '${id}'.`);
    return v;
  };

  const getLinePts = (ref: WasmLineRef): [{ xVar: number; yVar: number }, { xVar: number; yVar: number }] => {
    const pair = typeof ref === "string" ? lineMap.get(ref) : ref;
    if (!pair) throw new Error(`Unknown sketch line '${String(ref)}'.`);
    return [getPt(pair[0]), getPt(pair[1])];
  };

  const addC = (kind: number, i0 = 0, i1 = 0, i2 = 0, i3 = 0, i4 = 0, i5 = 0, i6 = 0, i7 = 0, val = 0): void => {
    const idx = wasm.gcsAddConstraint(kind, i0, i1, i2, i3, i4, i5, i6, i7, val);
    if (idx === INVALID_IDX) {
      throw new Error("WASM GCS constraint capacity exceeded.");
    }
  };

  for (const c of spec.constraints) {
    switch (c.kind) {
      case "fixed": {
        const p = getPt(c.pointId);
        addC(GCS_FIXED_VAL, p.xVar, 0, 0, 0, 0, 0, 0, 0, c.x);
        addC(GCS_FIXED_VAL, p.yVar, 0, 0, 0, 0, 0, 0, 0, c.y);
        break;
      }
      case "coincident": {
        const a = getPt(c.pointA);
        const b = getPt(c.pointB);
        addC(GCS_COINCIDENT, a.xVar, a.yVar, b.xVar, b.yVar);
        break;
      }
      case "horizontal": {
        const [a, b] = getLinePts(c.line);
        addC(GCS_HORIZONTAL, a.yVar, b.yVar);
        break;
      }
      case "vertical": {
        const [a, b] = getLinePts(c.line);
        addC(GCS_VERTICAL, a.xVar, b.xVar);
        break;
      }
      case "distance": {
        const a = getPt(c.pointA);
        const b = getPt(c.pointB);
        addC(GCS_DISTANCE, a.xVar, a.yVar, b.xVar, b.yVar, 0, 0, 0, 0, c.value);
        break;
      }
      case "horizontal_distance": {
        const a = getPt(c.pointA);
        const b = getPt(c.pointB);
        addC(GCS_HORIZ_DIST, a.xVar, b.xVar, 0, 0, 0, 0, 0, 0, c.value);
        break;
      }
      case "vertical_distance": {
        const a = getPt(c.pointA);
        const b = getPt(c.pointB);
        addC(GCS_VERT_DIST, a.yVar, b.yVar, 0, 0, 0, 0, 0, 0, c.value);
        break;
      }
      case "parallel": {
        const [a, b] = getLinePts(c.lineA);
        const [d, e] = getLinePts(c.lineB);
        addC(GCS_PARALLEL, a.xVar, a.yVar, b.xVar, b.yVar, d.xVar, d.yVar, e.xVar, e.yVar);
        break;
      }
      case "perpendicular": {
        const [a, b] = getLinePts(c.lineA);
        const [d, e] = getLinePts(c.lineB);
        addC(GCS_PERPENDICULAR, a.xVar, a.yVar, b.xVar, b.yVar, d.xVar, d.yVar, e.xVar, e.yVar);
        break;
      }
      case "equal_length": {
        const [a, b] = getLinePts(c.lineA);
        const [d, e] = getLinePts(c.lineB);
        addC(GCS_EQUAL_LENGTH, a.xVar, a.yVar, b.xVar, b.yVar, d.xVar, d.yVar, e.xVar, e.yVar);
        break;
      }
      case "point_on_line": {
        const p = getPt(c.pointId);
        const [a, b] = getLinePts(c.line);
        addC(GCS_POINT_ON_LINE, p.xVar, p.yVar, a.xVar, a.yVar, b.xVar, b.yVar);
        break;
      }
      case "midpoint": {
        const m = getPt(c.pointId);
        const [a, b] = getLinePts(c.line);
        addC(GCS_MIDPOINT, m.xVar, m.yVar, a.xVar, a.yVar, b.xVar, b.yVar);
        break;
      }
      case "tangent_line_circle": {
        const [a, b] = getLinePts(c.line);
        const circ = circleVars.get(c.circleId);
        if (!circ) throw new Error(`Unknown sketch circle '${c.circleId}'.`);
        const center = getPt(circ.centerId);
        addC(GCS_TANGENT_LINE_CIRCLE, a.xVar, a.yVar, b.xVar, b.yVar, center.xVar, center.yVar, circ.rVar);
        break;
      }
      case "angle": {
        const [a, b] = getLinePts(c.lineA);
        const [d, e] = getLinePts(c.lineB);
        addC(GCS_ANGLE, a.xVar, a.yVar, b.xVar, b.yVar, d.xVar, d.yVar, e.xVar, e.yVar, c.angleRad);
        break;
      }
    }
  }

  const maxIter = options.maxIterations ?? 80;
  const tol = options.tolerance ?? 1e-8;
  const statusCode = wasm.gcsSolve(maxIter, tol);
  const status = mapStatus(statusCode);

  const points: Record<string, { readonly x: number; readonly y: number }> = {};
  for (const [id, vars] of ptVars) {
    points[id] = {
      x: wasm.gcsGetVar(vars.xVar),
      y: wasm.gcsGetVar(vars.yVar),
    };
  }

  const radii: Record<string, number> = {};
  for (const [id, c] of circleVars) {
    radii[id] = wasm.gcsGetVar(c.rVar);
  }

  return {
    converged: status !== "inconsistent",
    status,
    dof: wasm.gcsGetDof(),
    rank: wasm.gcsGetRank(),
    eqCount: wasm.gcsGetEqCount() >>> 0,
    residual: wasm.gcsGetResidual(),
    iterations: wasm.gcsGetIterations() >>> 0,
    points,
    radii,
  };
}

// ── In-WASM 3D Rigid-Body Assembly Mate Solver ───────────────────────────────

const MATE3D_COINCIDENT = 1;
const MATE3D_COAXIAL = 2;
const MATE3D_PLANAR = 3;
const MATE3D_DISTANCE = 4;

export interface WasmBodyPose {
  readonly tx: number;
  readonly ty: number;
  readonly tz: number;
  readonly rx: number;
  readonly ry: number;
  readonly rz: number;
}

export interface WasmAssemblyBody {
  readonly id: string;
  readonly pose?: Partial<WasmBodyPose> | undefined;
  readonly fixed?: boolean | undefined;
}

export type WasmAssemblyMate =
  | {
      readonly kind: "coincident";
      readonly bodyA: string;
      readonly pointA: readonly [number, number, number];
      readonly bodyB: string;
      readonly pointB: readonly [number, number, number];
    }
  | {
      readonly kind: "coaxial";
      readonly bodyA: string;
      readonly pointA: readonly [number, number, number];
      readonly axisA: readonly [number, number, number];
      readonly bodyB: string;
      readonly pointB: readonly [number, number, number];
      readonly axisB: readonly [number, number, number];
    }
  | {
      readonly kind: "planar";
      readonly bodyA: string;
      readonly pointA: readonly [number, number, number];
      readonly normalA: readonly [number, number, number];
      readonly bodyB: string;
      readonly pointB: readonly [number, number, number];
      readonly normalB: readonly [number, number, number];
      readonly offset?: number | undefined;
    }
  | {
      readonly kind: "distance";
      readonly bodyA: string;
      readonly pointA: readonly [number, number, number];
      readonly bodyB: string;
      readonly pointB: readonly [number, number, number];
      readonly distance: number;
    };

export interface WasmAssemblyMatesSpec {
  readonly bodies: readonly WasmAssemblyBody[];
  readonly mates: readonly WasmAssemblyMate[];
}

export interface WasmAssemblyMatesResult {
  readonly converged: boolean;
  readonly residual: number;
  readonly iterations: number;
  readonly bodies: Record<string, WasmBodyPose>;
}

/**
 * Solves 3D rigid-body assembly mates (`coincident`, `coaxial`, `planar`, `distance`)
 * inside `sdf_kernel.wasm`.
 */
export function solveAssemblyMatesWasm(
  builder: SdfTapeBuilder,
  spec: WasmAssemblyMatesSpec,
  options: WasmSketchSolveOptions = {},
): WasmAssemblyMatesResult {
  const { wasm } = builder;
  wasm.mates3dReset();

  const bodyIndices = new Map<string, number>();
  for (const b of spec.bodies) {
    const p = b.pose ?? {};
    const idx = wasm.mates3dAllocBody(
      p.tx ?? 0,
      p.ty ?? 0,
      p.tz ?? 0,
      p.rx ?? 0,
      p.ry ?? 0,
      p.rz ?? 0,
      b.fixed ? 1 : 0,
    );
    if (idx === INVALID_IDX) {
      throw new Error(`WASM 3D mate body capacity exceeded at '${b.id}'.`);
    }
    bodyIndices.set(b.id, idx);
  }

  const getBody = (id: string): number => {
    const idx = bodyIndices.get(id);
    if (idx === undefined) throw new Error(`Unknown assembly body '${id}'.`);
    return idx;
  };

  for (const m of spec.mates) {
    const bA = getBody(m.bodyA);
    const bB = getBody(m.bodyB);
    let rc = 0;
    switch (m.kind) {
      case "coincident":
        rc = wasm.mates3dAddMate(
          MATE3D_COINCIDENT,
          bA,
          bB,
          m.pointA[0],
          m.pointA[1],
          m.pointA[2],
          0,
          0,
          1,
          m.pointB[0],
          m.pointB[1],
          m.pointB[2],
          0,
          0,
          1,
          0,
        );
        break;
      case "coaxial":
        rc = wasm.mates3dAddMate(
          MATE3D_COAXIAL,
          bA,
          bB,
          m.pointA[0],
          m.pointA[1],
          m.pointA[2],
          m.axisA[0],
          m.axisA[1],
          m.axisA[2],
          m.pointB[0],
          m.pointB[1],
          m.pointB[2],
          m.axisB[0],
          m.axisB[1],
          m.axisB[2],
          0,
        );
        break;
      case "planar":
        rc = wasm.mates3dAddMate(
          MATE3D_PLANAR,
          bA,
          bB,
          m.pointA[0],
          m.pointA[1],
          m.pointA[2],
          m.normalA[0],
          m.normalA[1],
          m.normalA[2],
          m.pointB[0],
          m.pointB[1],
          m.pointB[2],
          m.normalB[0],
          m.normalB[1],
          m.normalB[2],
          m.offset ?? 0,
        );
        break;
      case "distance":
        rc = wasm.mates3dAddMate(
          MATE3D_DISTANCE,
          bA,
          bB,
          m.pointA[0],
          m.pointA[1],
          m.pointA[2],
          0,
          0,
          1,
          m.pointB[0],
          m.pointB[1],
          m.pointB[2],
          0,
          0,
          1,
          m.distance,
        );
        break;
    }
    if (rc === INVALID_IDX) {
      throw new Error("WASM 3D mate capacity exceeded.");
    }
  }

  const ok = wasm.mates3dSolve(options.maxIterations ?? 80, options.tolerance ?? 1e-7);
  const bodies: Record<string, WasmBodyPose> = {};
  for (const [id, idx] of bodyIndices) {
    bodies[id] = {
      tx: wasm.mates3dGetBodyTx(idx),
      ty: wasm.mates3dGetBodyTy(idx),
      tz: wasm.mates3dGetBodyTz(idx),
      rx: wasm.mates3dGetBodyRx(idx),
      ry: wasm.mates3dGetBodyRy(idx),
      rz: wasm.mates3dGetBodyRz(idx),
    };
  }

  return {
    converged: ok === 1,
    residual: wasm.mates3dGetResidual(),
    iterations: wasm.mates3dGetIterations() >>> 0,
    bodies,
  };
}
