// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview OpenSCAD Language Evaluator & Constructive Solid Geometry (CSG) Engine.
 *
 * Academic Citations:
 * - Requicha, A. A. (1980). Representations for rigid solids: Theory, methods, and systems.
 *   ACM Computing Surveys, 12(4), 437-464. https://doi.org/10.1145/356827.356833
 * - Foley, J. D., Van Dam, A., Feiner, S. K., & Hughes, J. F. (1996). Computer Graphics:
 *   Principles and Practice (2nd ed.). Addison-Wesley. Chapter 12: Constructive Solid Geometry.
 * - Kienzle, M. (2009). OpenSCAD: The Programmers Solid 3D CAD Modeller. https://openscad.org
 *
 * ModelScript Architectural Rationale:
 * Cyber-physical systems (CPS) require tight co-design between 1D lumped-parameter dynamic models
 * (Modelica) and 3D geometric packaging (CAD/CFD). Physical properties such as mass, moments of inertia,
 * thermal dissipation area, and hydraulic flow restrictions depend directly on 3D geometry.
 * The SCAD evaluator executes declarative OpenSCAD models, resolving parametric modules, loops, and
 * mathematical transformations into normalized CSG solid trees (`@modelscript/cad`) for downstream
 * OpenCascade B-Rep evaluation, STEP (ISO 10303) export, and 3D CFD meshing.
 *
 * ModelScript Modifications:
 * - Augments geometric primitives with CFD boundary patch tags (`tagPatch`, `BoundaryPatchType`:
 *   inlet, outlet, wall, symmetry) to directly link 3D geometry with SU2/OpenFOAM CFD boundary conditions.
 * - Injects bidirectional parameter bindings between Modelica simulation parameters and SCAD variables.
 * - Preserves AST source mapping (`SolidSourceMetadata`) on generated solids for interactive visual picking in the 3D IDE.
 */

import {
  box,
  chamfer,
  compileToStep,
  computeSolidAABB,
  cylinder,
  fillet,
  intersect,
  invertAffineExpression,
  linearExtrude,
  ManifoldWorker,
  mirror,
  parseObjMesh,
  parseStlMesh,
  polyhedron,
  resetNameCounter,
  revolve,
  rotate,
  scale,
  SolidKind,
  sphere,
  subtract,
  tagPatch,
  torus,
  translate,
  union,
  type AABB,
  type BoundaryPatchType,
  type LoadedMeshBuffers,
  type ManifoldSurfaceMesh,
  type Solid,
  type SolidSourceMetadata,
  type Vec3,
} from "@modelscript/cad";

import { parseXml, type XmlElement } from "@modelscript/dsl/xml";
import type { UnifiedWorkspace } from "@modelscript/runtime";
import type { ScadModifierChar } from "./feature-tree.js";
import { resolveScadDependencyInfo } from "./indexing.js";
import { ScadPatcher, type ScadCstNode, type ScadCstTree } from "./patcher.js";

export type ScadValue = number | string | boolean | undefined | ScadValue[];

interface ScadCallableDef {
  params: string[];
  defaults: Map<string, ScadValue>;
  defaultExprs?: Map<string, ScadCstNode> | undefined;
  bodyNode: ScadCstNode;
  scope: Scope;
}

/**
 * Options for configuring an OpenSCAD evaluation run, such as externally injected variables
 * and cross-file workspace resolution.
 */
export interface ScadEvaluationOptions {
  /** Optional map of initial variable bindings (e.g., synchronized from Modelica parameters). */
  variables?: Record<string, ScadValue> | undefined;
  /** Optional multi-file `UnifiedWorkspace` for resolving `include <...>` and `use <...>` directives. */
  workspace?: UnifiedWorkspace | undefined;
  /** Optional alias for `workspace` (`UnifiedWorkspace`) for resolving `include <...>` and `use <...>` directives. */
  workspaceIndex?: UnifiedWorkspace | undefined;
  /** Optional document URI for relative dependency resolution in `workspace`. */
  uri?: string | undefined;
  /** Optional synchronous file content resolver for `import(...)` and `surface(...)`. */
  resolveFile?: ((filename: string) => string | undefined) | undefined;
}

/**
 * Standard named color palette mapped to normalized RGBA `[r, g, b, a]` tuples in `[0, 1]`.
 */
const NAMED_COLORS: Record<string, [number, number, number, number]> = {
  red: [0.9, 0.2, 0.2, 1],
  green: [0.2, 0.8, 0.3, 1],
  blue: [0.2, 0.45, 0.95, 1],
  yellow: [0.95, 0.85, 0.2, 1],
  cyan: [0.2, 0.85, 0.9, 1],
  magenta: [0.9, 0.25, 0.85, 1],
  orange: [0.95, 0.55, 0.15, 1],
  white: [0.95, 0.95, 0.95, 1],
  gray: [0.6, 0.63, 0.68, 1],
  grey: [0.6, 0.63, 0.68, 1],
  silver: [0.75, 0.78, 0.82, 1],
  black: [0.15, 0.15, 0.18, 1],
  gold: [0.92, 0.75, 0.2, 1],
  steelblue: [0.27, 0.51, 0.71, 1],
};

/**
 * Parses an OpenSCAD `color()` argument (named color string, hex string, or RGB/RGBA array)
 * into a normalized `[r, g, b, a]` tuple with components clamped to `[0, 1]`.
 */
function parseScadColor(arg0: ScadValue, alphaArg?: ScadValue): [number, number, number, number] | undefined {
  const alpha = typeof alphaArg === "number" ? Math.max(0, Math.min(1, alphaArg)) : undefined;
  if (typeof arg0 === "string") {
    const key = arg0.toLowerCase().trim();
    const named = NAMED_COLORS[key];
    if (named) {
      return [named[0], named[1], named[2], alpha ?? named[3]];
    }
    if (key.startsWith("#") && (key.length === 7 || key.length === 9)) {
      const r = parseInt(key.slice(1, 3), 16) / 255;
      const g = parseInt(key.slice(3, 5), 16) / 255;
      const b = parseInt(key.slice(5, 7), 16) / 255;
      const a = key.length === 9 ? parseInt(key.slice(7, 9), 16) / 255 : (alpha ?? 1);
      return [r, g, b, a];
    }
  }
  if (Array.isArray(arg0) && arg0.length >= 3) {
    let r = Number(arg0[0] ?? 0.7);
    let g = Number(arg0[1] ?? 0.7);
    let b = Number(arg0[2] ?? 0.7);
    const a = arg0[3] !== undefined ? Number(arg0[3]) : (alpha ?? 1);
    if (r > 1 || g > 1 || b > 1) {
      r /= 255;
      g /= 255;
      b /= 255;
    }
    return [
      Math.max(0, Math.min(1, r)),
      Math.max(0, Math.min(1, g)),
      Math.max(0, Math.min(1, b)),
      Math.max(0, Math.min(1, a)),
    ];
  }
  return undefined;
}

/**
 * Returns a shallow frozen copy of `solid` with an updated RGBA `color` attached to `sourceMetadata`.
 */
function withSolidColor(solid: Solid, color?: [number, number, number, number]): Solid {
  if (!color) return solid;
  return Object.freeze({
    ...solid,
    sourceMetadata: {
      ...(solid.sourceMetadata ?? {}),
      color,
    },
  }) as Solid;
}

/**
 * Hierarchical lexical environment storing OpenSCAD variables, functions, and modules.
 */
class Scope {
  public variables = new Map<string, ScadValue>();
  public functions = new Map<string, ScadCallableDef>();
  public modules = new Map<string, ScadCallableDef>();
  public childrenSolids?: Solid[] | undefined;

  constructor(public parent: Scope | null = null) {
    if (!parent) {
      this.initBuiltins();
    }
  }

  /**
   * Initializes OpenSCAD special variables (`$fn`, `$fa`, `$fs`, `$t`) and `PI` in the root scope.
   */
  private initBuiltins(): void {
    this.variables.set("$fn", 32);
    this.variables.set("$fa", 12);
    this.variables.set("$fs", 2);
    this.variables.set("$t", 0);
    this.variables.set("PI", Math.PI);
  }

  /**
   * Resolves a variable value by walking up the lexical scope chain.
   */
  getVar(name: string): ScadValue {
    if (this.variables.has(name)) return this.variables.get(name);
    if (this.parent) return this.parent.getVar(name);
    return undefined;
  }

  /**
   * Binds or updates a variable in the current scope.
   */
  setVar(name: string, val: ScadValue): void {
    this.variables.set(name, val);
  }

  /**
   * Resolves a user-defined function signature by walking up the scope chain.
   */
  getFunc(name: string): ScadCallableDef | undefined {
    if (this.functions.has(name)) return this.functions.get(name);
    if (this.parent) return this.parent.getFunc(name);
    return undefined;
  }

  /**
   * Resolves a user-defined module signature by walking up the scope chain.
   */
  getModule(name: string): ScadCallableDef | undefined {
    if (this.modules.has(name)) return this.modules.get(name);
    if (this.parent) return this.parent.getModule(name);
    return undefined;
  }

  /**
   * Resolves child solids passed to a user-defined module instantiation for `children()`.
   */
  getChildren(): Solid[] {
    if (this.childrenSolids !== undefined) return this.childrenSolids;
    if (this.parent) return this.parent.getChildren();
    return [];
  }
}

/**
 * Applies OpenSCAD intrinsic XYZ Euler angle rotations (`[rx, ry, rz]` in degrees) sequentially to a solid.
 */
function applyEulerRotation(solid: Solid, rot: Vec3, sourceMeta?: SolidSourceMetadata): Solid {
  let s = solid;
  if (rot[0]) s = rotate(s, [1, 0, 0], rot[0], sourceMeta);
  if (rot[1]) s = rotate(s, [0, 1, 0], rot[1], sourceMeta);
  if (rot[2]) s = rotate(s, [0, 0, 1], rot[2], sourceMeta);
  if (!rot[0] && !rot[1] && !rot[2] && sourceMeta) {
    s = rotate(s, [0, 0, 1], 0, sourceMeta);
  }
  return s;
}

/**
 * Extracts unique 3D vertices from a Solid by evaluating its surface mesh.
 */
function extractSolidVertices(solid: Solid): Vec3[] {
  const mesh = ManifoldWorker.evaluateSolid(solid);
  const verts = mesh.vertices;
  const out: Vec3[] = [];
  const seen = new Set<string>();
  for (let i = 0; i + 2 < verts.length; i += 3) {
    const x = verts[i]!;
    const y = verts[i + 1]!;
    const z = verts[i + 2]!;
    const key = `${Math.round(x * 1e4)},${Math.round(y * 1e4)},${Math.round(z * 1e4)}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push([x, y, z]);
    }
  }
  return out;
}

/**
 * Subsamples a point cloud to at most `maxPoints` extreme vertices along uniformly distributed
 * unit-sphere directions, preserving exact convex hull support points while bounding complexity.
 */
function extractExtremeVertices(pts: Vec3[], maxPoints = 64): Vec3[] {
  if (pts.length <= maxPoints) return pts;
  const selected = new Map<number, Vec3>();
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < maxPoints; i++) {
    const z = 1 - (2 * (i + 0.5)) / maxPoints;
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    const theta = i * goldenAngle;
    const dx = r * Math.cos(theta);
    const dy = r * Math.sin(theta);
    let bestIdx = 0;
    let bestDot = -Infinity;
    for (let j = 0; j < pts.length; j++) {
      const p = pts[j]!;
      const dot = p[0] * dx + p[1] * dy + p[2] * z;
      if (dot > bestDot) {
        bestDot = dot;
        bestIdx = j;
      }
    }
    selected.set(bestIdx, pts[bestIdx]!);
  }
  return Array.from(selected.values());
}

/**
 * Computes the 3D Convex Hull of a set of 3D points using an incremental beneath-beyond
 * (Quickhull) polyhedral algorithm, returning outward-oriented triangular faces.
 */
function computeConvexHull3D(rawPoints: Vec3[]): { points: Vec3[]; faces: number[][] } | null {
  const pts = extractExtremeVertices(rawPoints, 96);
  if (pts.length < 4) return null;

  const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a: Vec3, b: Vec3): Vec3 => [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
  const dot = (a: Vec3, b: Vec3): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const normSq = (a: Vec3): number => dot(a, a);

  // 1. Find two most distant points
  let i0 = 0;
  let i1 = 1;
  let maxDistSq = -1;
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const d2 = normSq(sub(pts[i]!, pts[j]!));
      if (d2 > maxDistSq) {
        maxDistSq = d2;
        i0 = i;
        i1 = j;
      }
    }
  }
  if (maxDistSq < 1e-10) return null;

  // 2. Find point i2 maximizing distance to line (i0, i1)
  const lineDir = sub(pts[i1]!, pts[i0]!);
  let i2 = -1;
  let maxAreaSq = -1;
  for (let i = 0; i < pts.length; i++) {
    if (i === i0 || i === i1) continue;
    const areaSq = normSq(cross(lineDir, sub(pts[i]!, pts[i0]!)));
    if (areaSq > maxAreaSq) {
      maxAreaSq = areaSq;
      i2 = i;
    }
  }
  if (i2 === -1 || maxAreaSq < 1e-10) return null;

  // 3. Find point i3 maximizing distance to plane (i0, i1, i2)
  const baseNormal = cross(sub(pts[i1]!, pts[i0]!), sub(pts[i2]!, pts[i0]!));
  let i3 = -1;
  let maxVol = -1;
  for (let i = 0; i < pts.length; i++) {
    if (i === i0 || i === i1 || i === i2) continue;
    const vol = Math.abs(dot(baseNormal, sub(pts[i]!, pts[i0]!)));
    if (vol > maxVol) {
      maxVol = vol;
      i3 = i;
    }
  }
  if (i3 === -1 || maxVol < 1e-8) return null;

  interface HullFace {
    a: number;
    b: number;
    c: number;
    normal: Vec3;
  }

  const makeFace = (a: number, b: number, c: number, insidePt: Vec3): HullFace => {
    let n = cross(sub(pts[b]!, pts[a]!), sub(pts[c]!, pts[a]!));
    const len = Math.hypot(n[0], n[1], n[2]) || 1;
    n = [n[0] / len, n[1] / len, n[2] / len];
    if (dot(n, sub(insidePt, pts[a]!)) > 0) {
      return { a, b: c, c: b, normal: [-n[0], -n[1], -n[2]] };
    }
    return { a, b, c, normal: n };
  };

  const centroid: Vec3 = [
    (pts[i0]![0] + pts[i1]![0] + pts[i2]![0] + pts[i3]![0]) / 4,
    (pts[i0]![1] + pts[i1]![1] + pts[i2]![1] + pts[i3]![1]) / 4,
    (pts[i0]![2] + pts[i1]![2] + pts[i2]![2] + pts[i3]![2]) / 4,
  ];

  let faces: HullFace[] = [
    makeFace(i0, i1, i2, pts[i3]!),
    makeFace(i0, i2, i3, pts[i1]!),
    makeFace(i0, i3, i1, pts[i2]!),
    makeFace(i1, i3, i2, pts[i0]!),
  ];

  // 4. Incrementally add remaining points
  for (let pIdx = 0; pIdx < pts.length; pIdx++) {
    if (pIdx === i0 || pIdx === i1 || pIdx === i2 || pIdx === i3) continue;
    const p = pts[pIdx]!;

    const visibleIdx = new Set<number>();
    for (let f = 0; f < faces.length; f++) {
      const face = faces[f]!;
      if (dot(face.normal, sub(p, pts[face.a]!)) > 1e-6) {
        visibleIdx.add(f);
      }
    }
    if (visibleIdx.size === 0) continue;

    const visibleEdges = new Set<string>();
    const edgeList: [number, number][] = [];
    for (const f of visibleIdx) {
      const face = faces[f]!;
      const edges: [number, number][] = [
        [face.a, face.b],
        [face.b, face.c],
        [face.c, face.a],
      ];
      for (const [u, v] of edges) {
        visibleEdges.add(`${u},${v}`);
        edgeList.push([u, v]);
      }
    }

    const horizon: [number, number][] = [];
    for (const [u, v] of edgeList) {
      if (!visibleEdges.has(`${v},${u}`)) {
        horizon.push([u, v]);
      }
    }

    if (horizon.length < 3) continue;
    faces = faces.filter((_, idx) => !visibleIdx.has(idx));
    for (const [u, v] of horizon) {
      faces.push(makeFace(u, v, pIdx, centroid));
    }
  }

  const usedMap = new Map<number, number>();
  const compactPoints: Vec3[] = [];
  const compactFaces: number[][] = [];
  for (const f of faces) {
    const mapIdx = (orig: number): number => {
      let mapped = usedMap.get(orig);
      if (mapped === undefined) {
        mapped = compactPoints.length;
        usedMap.set(orig, mapped);
        compactPoints.push(pts[orig]!);
      }
      return mapped;
    };
    compactFaces.push([mapIdx(f.a), mapIdx(f.b), mapIdx(f.c)]);
  }

  return compactFaces.length >= 4 ? { points: compactPoints, faces: compactFaces } : null;
}

/**
 * Offsets a 2D polygon by distance `d` along mitered outward edge normals.
 */
function offsetPolygon2D(poly: [number, number][], d: number): [number, number][] {
  const n = poly.length;
  if (n < 3 || Math.abs(d) < 1e-9) return poly;

  let signedArea2 = 0;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = poly[i]!;
    const [x1, y1] = poly[(i + 1) % n]!;
    signedArea2 += x0 * y1 - x1 * y0;
  }
  const orient = signedArea2 >= 0 ? 1 : -1;

  const out: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const prev = poly[(i - 1 + n) % n]!;
    const curr = poly[i]!;
    const next = poly[(i + 1) % n]!;

    const e1x = curr[0] - prev[0];
    const e1y = curr[1] - prev[1];
    const l1 = Math.hypot(e1x, e1y) || 1;
    const n1x = (orient * e1y) / l1;
    const n1y = (-orient * e1x) / l1;

    const e2x = next[0] - curr[0];
    const e2y = next[1] - curr[1];
    const l2 = Math.hypot(e2x, e2y) || 1;
    const n2x = (orient * e2y) / l2;
    const n2y = (-orient * e2x) / l2;

    const bx = n1x + n2x;
    const by = n1y + n2y;
    const dotN = n1x * n2x + n1y * n2y;
    const denom = 1 + dotN;
    const miterScale = denom > 0.25 ? d / denom : d;
    out.push([curr[0] + bx * miterScale, curr[1] + by * miterScale]);
  }
  return out;
}

/**
 * Extracts a 2D polygon profile `[x, y][]` from a 2D `ExtrusionSolid` or transformed 2D solid tree.
 */
function extract2DProfile(solid: Solid): [number, number][] | null {
  switch (solid.kind) {
    case SolidKind.Extrusion:
      return solid.polygon.map(([x, y]) => [x, y]);
    case SolidKind.Transform: {
      const inner = extract2DProfile(solid.child);
      if (!inner) return null;
      const m = solid.matrix;
      return inner.map(([x, y]) => [m[0] * x + m[4] * y + m[12], m[1] * x + m[5] * y + m[13]]);
    }
    case SolidKind.TaggedPatch:
      return extract2DProfile(solid.child);
    case SolidKind.Union:
      return extract2DProfile(solid.left);
    default:
      return null;
  }
}

/**
 * Revolves a 2D profile `poly` around the Z axis over `angleDeg` degrees with `fn` segments
 * into a watertight `PolyhedronSolid`.
 */
function buildRotateExtrudeSolid(poly: [number, number][], angleDeg: number, fn: number): Solid | null {
  if (poly.length < 3) return null;

  let signedArea2 = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i]!;
    const [x1, y1] = poly[(i + 1) % poly.length]!;
    signedArea2 += x0 * y1 - x1 * y0;
  }
  const orderedPoly = signedArea2 >= 0 ? poly : [...poly].reverse();
  const M = orderedPoly.length;

  const clampedAngle = Math.max(-360, Math.min(360, Number.isFinite(angleDeg) ? angleDeg : 360));
  const absAngle = Math.abs(clampedAngle) || 360;
  const isFull = absAngle >= 359.999;
  const steps = Math.max(3, Math.ceil((fn * absAngle) / 360));
  const ringCount = isFull ? steps : steps + 1;
  const dirSign = clampedAngle < 0 ? -1 : 1;

  const points: Vec3[] = [];
  for (let s = 0; s < ringCount; s++) {
    const theta = (dirSign * ((s / steps) * (absAngle * Math.PI))) / 180;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    for (let k = 0; k < M; k++) {
      const [px, py] = orderedPoly[k]!;
      const r = Math.max(1e-4, Math.abs(px));
      points.push([r * cosT, r * sinT, py]);
    }
  }

  const faces: number[][] = [];
  for (let s = 0; s < steps; s++) {
    const nextRing = isFull ? (s + 1) % steps : s + 1;
    const r0 = s * M;
    const r1 = nextRing * M;
    for (let k = 0; k < M; k++) {
      const nextK = (k + 1) % M;
      const v00 = r0 + k;
      const v10 = r1 + k;
      const v11 = r1 + nextK;
      const v01 = r0 + nextK;
      if (dirSign > 0) {
        faces.push([v00, v10, v11]);
        faces.push([v00, v11, v01]);
      } else {
        faces.push([v00, v11, v10]);
        faces.push([v00, v01, v11]);
      }
    }
  }

  if (!isFull) {
    const endOffset = steps * M;
    for (let k = 1; k < M - 1; k++) {
      if (dirSign > 0) {
        faces.push([0, k + 1, k]);
        faces.push([endOffset, endOffset + k, endOffset + k + 1]);
      } else {
        faces.push([0, k, k + 1]);
        faces.push([endOffset, endOffset + k + 1, endOffset + k]);
      }
    }
  }

  return polyhedron({ points, faces });
}

/**
 * Computes the 2D counter-clockwise convex hull of a set of XY points using Andrew's monotone chain.
 */
function computeConvexHull2D(rawPoints: [number, number][]): [number, number][] {
  if (rawPoints.length < 3) return rawPoints;
  const dedup = new Map<string, [number, number]>();
  for (const p of rawPoints) {
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    const key = `${Math.round(p[0] * 1e4)},${Math.round(p[1] * 1e4)}`;
    if (!dedup.has(key)) dedup.set(key, p);
  }
  const pts = Array.from(dedup.values()).sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));
  if (pts.length < 3) return pts;

  const cross = (o: [number, number], a: [number, number], b: [number, number]): number =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower: [number, number][] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 1e-9) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: [number, number][] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i]!;
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 1e-9) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

function polygonSignedArea2D(poly: [number, number][]): number {
  let area2 = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x0, y0] = poly[i]!;
    const [x1, y1] = poly[(i + 1) % poly.length]!;
    area2 += x0 * y1 - x1 * y0;
  }
  return area2 * 0.5;
}

function simplifyCollinearLoop2D(loop: [number, number][]): [number, number][] {
  if (loop.length <= 3) return loop;
  const out: [number, number][] = [];
  const n = loop.length;
  for (let i = 0; i < n; i++) {
    const prev = loop[(i - 1 + n) % n]!;
    const curr = loop[i]!;
    const next = loop[(i + 1) % n]!;
    const dx1 = curr[0] - prev[0];
    const dy1 = curr[1] - prev[1];
    const dx2 = next[0] - curr[0];
    const dy2 = next[1] - curr[1];
    const cross = Math.abs(dx1 * dy2 - dy1 * dx2);
    const lenProd = Math.hypot(dx1, dy1) * Math.hypot(dx2, dy2);
    if (lenProd < 1e-12 || cross / lenProd > 1e-4) {
      out.push(curr);
    }
  }
  return out.length >= 3 ? out : loop;
}

/**
 * Slices a evaluated 3D triangle mesh against the `z = 0` plane (`projection(cut = true)`),
 * intersecting all straddling triangles into oriented 2D segments and stitching them into
 * closed outer (CCW) and hole (CW) polygon loops.
 */
function sliceMeshAtZ0(mesh: ManifoldSurfaceMesh): {
  outerLoops: [number, number][][];
  holeLoops: [number, number][][];
  cutPoints: [number, number][];
} {
  const verts = mesh.vertices;
  const idx = mesh.indices;
  const segments: Array<{ start: [number, number]; end: [number, number] }> = [];
  const cutPoints: [number, number][] = [];

  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 2; i < verts.length; i += 3) {
    const z = verts[i]!;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minZ) || minZ > 1e-6 || maxZ < -1e-6) {
    return { outerLoops: [], holeLoops: [], cutPoints: [] };
  }

  // Symbolic perturbation so exact z === 0 vertices resolve unambiguously to +eps
  const effZ = (z: number): number => (Math.abs(z) < 1e-9 ? 1e-7 : z);

  const intersectEdge = (ax: number, ay: number, az: number, bx: number, by: number, bz: number): [number, number] => {
    const t = -az / (bz - az);
    return [ax + t * (bx - ax), ay + t * (by - ay)];
  };

  for (let f = 0; f + 2 < idx.length; f += 3) {
    const i0 = idx[f]! * 3;
    const i1 = idx[f + 1]! * 3;
    const i2 = idx[f + 2]! * 3;

    const x0 = verts[i0]!;
    const y0 = verts[i0 + 1]!;
    const z0 = effZ(verts[i0 + 2]!);
    const x1 = verts[i1]!;
    const y1 = verts[i1 + 1]!;
    const z1 = effZ(verts[i1 + 2]!);
    const x2 = verts[i2]!;
    const y2 = verts[i2 + 1]!;
    const z2 = effZ(verts[i2 + 2]!);

    const s0 = z0 > 0;
    const s1 = z1 > 0;
    const s2 = z2 > 0;
    if (s0 === s1 && s1 === s2) continue;

    // Oriented segment runs from (+ -> -) edge crossing to (- -> +) edge crossing,
    // which yields CCW outer boundaries and CW inner holes when viewed from +Z.
    let pPosToNeg: [number, number] | null = null;
    let pNegToPos: [number, number] | null = null;

    const edges: Array<[number, number, number, boolean, number, number, number, boolean]> = [
      [x0, y0, z0, s0, x1, y1, z1, s1],
      [x1, y1, z1, s1, x2, y2, z2, s2],
      [x2, y2, z2, s2, x0, y0, z0, s0],
    ];
    for (const [ax, ay, az, sa, bx, by, bz, sb] of edges) {
      if (sa === sb) continue;
      const pt = intersectEdge(ax, ay, az, bx, by, bz);
      if (sa && !sb) pPosToNeg = pt;
      else pNegToPos = pt;
    }

    if (pPosToNeg && pNegToPos) {
      const segLen = Math.hypot(pNegToPos[0] - pPosToNeg[0], pNegToPos[1] - pPosToNeg[1]);
      if (segLen > 1e-7) {
        segments.push({ start: pPosToNeg, end: pNegToPos });
        cutPoints.push(pPosToNeg, pNegToPos);
      }
    }
  }

  if (segments.length === 0) {
    return { outerLoops: [], holeLoops: [], cutPoints };
  }

  // Stitch directed segments into closed 2D loops
  const quantKey = (p: [number, number]): string => `${Math.round(p[0] * 1e3)},${Math.round(p[1] * 1e3)}`;
  const startBuckets = new Map<string, number[]>();
  for (let i = 0; i < segments.length; i++) {
    const key = quantKey(segments[i]!.start);
    const bucket = startBuckets.get(key);
    if (bucket) bucket.push(i);
    else startBuckets.set(key, [i]);
  }

  const used = new Uint8Array(segments.length);
  const outerLoops: [number, number][][] = [];
  const holeLoops: [number, number][][] = [];

  for (let startIdx = 0; startIdx < segments.length; startIdx++) {
    if (used[startIdx]) continue;
    used[startIdx] = 1;
    const firstSeg = segments[startIdx]!;
    const loop: [number, number][] = [firstSeg.start];
    let currEnd = firstSeg.end;
    const originKey = quantKey(firstSeg.start);
    let closed = false;

    for (let step = 0; step <= segments.length; step++) {
      const endKey = quantKey(currEnd);
      if (endKey === originKey && loop.length >= 3) {
        closed = true;
        break;
      }
      // Find next unused segment starting near currEnd
      let nextIdx = -1;
      const exactBucket = startBuckets.get(endKey);
      if (exactBucket) {
        for (const cand of exactBucket) {
          if (!used[cand]) {
            nextIdx = cand;
            break;
          }
        }
      }
      if (nextIdx === -1) {
        // Fallback: search nearest unused segment start within tolerance
        let bestDist = 1e-2;
        for (let cand = 0; cand < segments.length; cand++) {
          if (used[cand]) continue;
          const d = Math.hypot(segments[cand]!.start[0] - currEnd[0], segments[cand]!.start[1] - currEnd[1]);
          if (d < bestDist) {
            bestDist = d;
            nextIdx = cand;
          }
        }
      }
      if (nextIdx === -1) {
        if (Math.hypot(currEnd[0] - firstSeg.start[0], currEnd[1] - firstSeg.start[1]) < 1e-2 && loop.length >= 3) {
          closed = true;
        }
        break;
      }
      used[nextIdx] = 1;
      loop.push(currEnd);
      currEnd = segments[nextIdx]!.end;
    }

    if (closed && loop.length >= 3) {
      const simplified = simplifyCollinearLoop2D(loop);
      const area = polygonSignedArea2D(simplified);
      if (area > 1e-6) {
        outerLoops.push(simplified);
      } else if (area < -1e-6) {
        holeLoops.push([...simplified].reverse());
      }
    }
  }

  return { outerLoops, holeLoops, cutPoints };
}

/**
 * Projects a 3D solid onto the XY plane (`projection(cut = false)` or `projection(cut = true)`).
 */
function projectSolidToZ0(solid: Solid, cut: boolean): Solid | null {
  if (cut) {
    const mesh = ManifoldWorker.evaluateSolid(solid);
    const { outerLoops, holeLoops, cutPoints } = sliceMeshAtZ0(mesh);
    if (outerLoops.length > 0) {
      let acc: Solid = linearExtrude(outerLoops[0]!, 1.0);
      for (let i = 1; i < outerLoops.length; i++) {
        acc = union(acc, linearExtrude(outerLoops[i]!, 1.0));
      }
      for (const hole of holeLoops) {
        acc = subtract(acc, linearExtrude(hole, 1.0));
      }
      return acc;
    }
    if (cutPoints.length >= 3) {
      const hull = computeConvexHull2D(cutPoints);
      if (hull.length >= 3 && Math.abs(polygonSignedArea2D(hull)) > 1e-6) {
        return linearExtrude(hull, 1.0);
      }
    }
    return null;
  }

  // cut === false: recursively project Union branches so disjoint / L-shaped parts keep true footprints
  if (solid.kind === SolidKind.Union) {
    const leftProj = projectSolidToZ0(solid.left, false);
    const rightProj = projectSolidToZ0(solid.right, false);
    if (leftProj && rightProj) return union(leftProj, rightProj);
    return leftProj ?? rightProj;
  }

  const mesh = ManifoldWorker.evaluateSolid(solid);
  const verts = mesh.vertices;
  const xyPts: [number, number][] = [];
  for (let i = 0; i + 2 < verts.length; i += 3) {
    xyPts.push([verts[i]!, verts[i + 1]!]);
  }
  const hull = computeConvexHull2D(xyPts);
  if (hull.length >= 3 && Math.abs(polygonSignedArea2D(hull)) > 1e-6) {
    return linearExtrude(hull, 1.0);
  }
  return null;
}

/**
 * Compact 5×7 vector stroke font (coordinates on `[0..4] × [0..6]`, baseline at `y = 0`, cap height `y = 6`).
 * Covers uppercase A–Z, lowercase a–z, digits 0–9, and common ASCII punctuation.
 */
const STROKE_FONT_5X7: Record<string, Array<Array<[number, number]>>> = {
  // Uppercase A–Z
  A: [
    [
      [0, 0],
      [2, 6],
      [4, 0],
    ],
    [
      [0.75, 2.2],
      [3.25, 2.2],
    ],
  ],
  B: [
    [
      [0, 0],
      [0, 6],
      [2.8, 6],
      [3.8, 5.2],
      [3.8, 4],
      [2.8, 3.2],
      [0, 3.2],
    ],
    [
      [2.8, 3.2],
      [4, 2.4],
      [4, 0.9],
      [2.8, 0],
      [0, 0],
    ],
  ],
  C: [
    [
      [4, 5],
      [3, 6],
      [1, 6],
      [0, 5],
      [0, 1],
      [1, 0],
      [3, 0],
      [4, 1],
    ],
  ],
  D: [
    [
      [0, 0],
      [0, 6],
      [2.5, 6],
      [4, 4.5],
      [4, 1.5],
      [2.5, 0],
      [0, 0],
    ],
  ],
  E: [
    [
      [4, 6],
      [0, 6],
      [0, 0],
      [4, 0],
    ],
    [
      [0, 3.2],
      [3, 3.2],
    ],
  ],
  F: [
    [
      [4, 6],
      [0, 6],
      [0, 0],
    ],
    [
      [0, 3.2],
      [3, 3.2],
    ],
  ],
  G: [
    [
      [4, 5],
      [3, 6],
      [1, 6],
      [0, 5],
      [0, 1],
      [1, 0],
      [3, 0],
      [4, 1],
      [4, 3],
      [2.2, 3],
    ],
  ],
  H: [
    [
      [0, 0],
      [0, 6],
    ],
    [
      [4, 0],
      [4, 6],
    ],
    [
      [0, 3.2],
      [4, 3.2],
    ],
  ],
  I: [
    [
      [1, 6],
      [3, 6],
    ],
    [
      [2, 6],
      [2, 0],
    ],
    [
      [1, 0],
      [3, 0],
    ],
  ],
  J: [
    [
      [1, 6],
      [3.5, 6],
      [3.5, 1.2],
      [2.5, 0],
      [1, 0],
      [0, 1.2],
    ],
  ],
  K: [
    [
      [0, 0],
      [0, 6],
    ],
    [
      [4, 6],
      [0, 2.8],
      [4, 0],
    ],
  ],
  L: [
    [
      [0, 6],
      [0, 0],
      [4, 0],
    ],
  ],
  M: [
    [
      [0, 0],
      [0, 6],
      [2, 2.5],
      [4, 6],
      [4, 0],
    ],
  ],
  N: [
    [
      [0, 0],
      [0, 6],
      [4, 0],
      [4, 6],
    ],
  ],
  O: [
    [
      [1, 0],
      [3, 0],
      [4, 1],
      [4, 5],
      [3, 6],
      [1, 6],
      [0, 5],
      [0, 1],
      [1, 0],
    ],
  ],
  P: [
    [
      [0, 0],
      [0, 6],
      [2.8, 6],
      [4, 5],
      [4, 3.8],
      [2.8, 2.8],
      [0, 2.8],
    ],
  ],
  Q: [
    [
      [1, 0],
      [3, 0],
      [4, 1],
      [4, 5],
      [3, 6],
      [1, 6],
      [0, 5],
      [0, 1],
      [1, 0],
    ],
    [
      [2.4, 1.6],
      [4.2, -0.4],
    ],
  ],
  R: [
    [
      [0, 0],
      [0, 6],
      [2.8, 6],
      [4, 5],
      [4, 3.8],
      [2.8, 2.8],
      [0, 2.8],
    ],
    [
      [2.2, 2.8],
      [4, 0],
    ],
  ],
  S: [
    [
      [4, 5],
      [3, 6],
      [1, 6],
      [0, 5],
      [0, 4],
      [1, 3.2],
      [3, 2.8],
      [4, 2],
      [4, 1],
      [3, 0],
      [1, 0],
      [0, 1],
    ],
  ],
  T: [
    [
      [0, 6],
      [4, 6],
    ],
    [
      [2, 6],
      [2, 0],
    ],
  ],
  U: [
    [
      [0, 6],
      [0, 1.2],
      [1, 0],
      [3, 0],
      [4, 1.2],
      [4, 6],
    ],
  ],
  V: [
    [
      [0, 6],
      [2, 0],
      [4, 6],
    ],
  ],
  W: [
    [
      [0, 6],
      [0.8, 0],
      [2, 3.2],
      [3.2, 0],
      [4, 6],
    ],
  ],
  X: [
    [
      [0, 6],
      [4, 0],
    ],
    [
      [4, 6],
      [0, 0],
    ],
  ],
  Y: [
    [
      [0, 6],
      [2, 3],
      [4, 6],
    ],
    [
      [2, 3],
      [2, 0],
    ],
  ],
  Z: [
    [
      [0, 6],
      [4, 6],
      [0, 0],
      [4, 0],
    ],
  ],

  // Lowercase a–z
  a: [
    [
      [0.6, 3.6],
      [1.6, 4.2],
      [3, 4.2],
      [3.8, 3.4],
      [3.8, 0],
    ],
    [
      [3.8, 2.3],
      [1.2, 2.3],
      [0.2, 1.5],
      [0.2, 0.7],
      [1.2, 0],
      [2.8, 0],
      [3.8, 0.9],
    ],
  ],
  b: [
    [
      [0.4, 6],
      [0.4, 0],
    ],
    [
      [0.4, 3.2],
      [1.4, 4.2],
      [2.8, 4.2],
      [3.8, 3.2],
      [3.8, 1],
      [2.8, 0],
      [1.4, 0],
      [0.4, 1],
    ],
  ],
  c: [
    [
      [3.8, 3.4],
      [2.8, 4.2],
      [1.2, 4.2],
      [0.2, 3.2],
      [0.2, 1],
      [1.2, 0],
      [2.8, 0],
      [3.8, 0.8],
    ],
  ],
  d: [
    [
      [3.6, 6],
      [3.6, 0],
    ],
    [
      [3.6, 3.2],
      [2.6, 4.2],
      [1.2, 4.2],
      [0.2, 3.2],
      [0.2, 1],
      [1.2, 0],
      [2.6, 0],
      [3.6, 1],
    ],
  ],
  e: [
    [
      [0.2, 2.2],
      [3.8, 2.2],
      [3.8, 3.2],
      [2.8, 4.2],
      [1.2, 4.2],
      [0.2, 3.2],
      [0.2, 1],
      [1.2, 0],
      [3.2, 0],
    ],
  ],
  f: [
    [
      [3.6, 5.4],
      [2.8, 6],
      [2, 6],
      [1.4, 5.2],
      [1.4, 0],
    ],
    [
      [0.4, 3.8],
      [3, 3.8],
    ],
  ],
  g: [
    [
      [3.6, 4.2],
      [3.6, -1.2],
      [2.6, -2],
      [1, -2],
      [0.4, -1.4],
    ],
    [
      [3.6, 3.2],
      [2.6, 4.2],
      [1.2, 4.2],
      [0.2, 3.2],
      [0.2, 1],
      [1.2, 0],
      [2.6, 0],
      [3.6, 1],
    ],
  ],
  h: [
    [
      [0.4, 6],
      [0.4, 0],
    ],
    [
      [0.4, 3.2],
      [1.4, 4.2],
      [2.8, 4.2],
      [3.6, 3.2],
      [3.6, 0],
    ],
  ],
  i: [
    [
      [2, 4],
      [2, 0],
    ],
    [[2, 5.5]],
  ],
  j: [
    [
      [2.4, 4],
      [2.4, -1.2],
      [1.6, -2],
      [0.8, -1.6],
    ],
    [[2.4, 5.5]],
  ],
  k: [
    [
      [0.4, 6],
      [0.4, 0],
    ],
    [
      [3.6, 4.2],
      [0.4, 1.8],
      [3.6, 0],
    ],
  ],
  l: [
    [
      [2, 6],
      [2, 0.5],
      [2.8, 0],
    ],
  ],
  m: [
    [
      [0.2, 4.2],
      [0.2, 0],
    ],
    [
      [0.2, 3.4],
      [1.1, 4.2],
      [1.8, 3.4],
      [1.8, 0],
    ],
    [
      [1.8, 3.4],
      [2.8, 4.2],
      [3.8, 3.4],
      [3.8, 0],
    ],
  ],
  n: [
    [
      [0.4, 4.2],
      [0.4, 0],
    ],
    [
      [0.4, 3.2],
      [1.4, 4.2],
      [2.8, 4.2],
      [3.6, 3.2],
      [3.6, 0],
    ],
  ],
  o: [
    [
      [1.2, 0],
      [2.8, 0],
      [3.8, 1],
      [3.8, 3.2],
      [2.8, 4.2],
      [1.2, 4.2],
      [0.2, 3.2],
      [0.2, 1],
      [1.2, 0],
    ],
  ],
  p: [
    [
      [0.4, 4.2],
      [0.4, -2],
    ],
    [
      [0.4, 3.2],
      [1.4, 4.2],
      [2.8, 4.2],
      [3.8, 3.2],
      [3.8, 1],
      [2.8, 0],
      [1.4, 0],
      [0.4, 1],
    ],
  ],
  q: [
    [
      [3.6, 4.2],
      [3.6, -2],
    ],
    [
      [3.6, 3.2],
      [2.6, 4.2],
      [1.2, 4.2],
      [0.2, 3.2],
      [0.2, 1],
      [1.2, 0],
      [2.6, 0],
      [3.6, 1],
    ],
  ],
  r: [
    [
      [0.6, 4.2],
      [0.6, 0],
    ],
    [
      [0.6, 2.8],
      [1.8, 4.2],
      [3.2, 4.2],
      [3.8, 3.6],
    ],
  ],
  s: [
    [
      [3.6, 3.5],
      [2.8, 4.2],
      [1.2, 4.2],
      [0.4, 3.5],
      [0.4, 2.8],
      [1.2, 2.2],
      [2.8, 1.9],
      [3.6, 1.3],
      [3.6, 0.7],
      [2.8, 0],
      [1.2, 0],
      [0.4, 0.7],
    ],
  ],
  t: [
    [
      [1.8, 5.8],
      [1.8, 0.8],
      [2.6, 0],
      [3.4, 0.3],
    ],
    [
      [0.6, 4],
      [3.2, 4],
    ],
  ],
  u: [
    [
      [0.4, 4.2],
      [0.4, 1],
      [1.2, 0],
      [2.6, 0],
      [3.6, 1],
    ],
    [
      [3.6, 4.2],
      [3.6, 0],
    ],
  ],
  v: [
    [
      [0.2, 4.2],
      [2, 0],
      [3.8, 4.2],
    ],
  ],
  w: [
    [
      [0, 4.2],
      [1, 0],
      [2, 2.4],
      [3, 0],
      [4, 4.2],
    ],
  ],
  x: [
    [
      [0.4, 4.2],
      [3.6, 0],
    ],
    [
      [3.6, 4.2],
      [0.4, 0],
    ],
  ],
  y: [
    [
      [0.4, 4.2],
      [2, 0.2],
    ],
    [
      [3.6, 4.2],
      [1.2, -2],
    ],
  ],
  z: [
    [
      [0.4, 4.2],
      [3.6, 4.2],
      [0.4, 0],
      [3.6, 0],
    ],
  ],

  // Digits 0–9
  "0": [
    [
      [1, 0],
      [3, 0],
      [4, 1],
      [4, 5],
      [3, 6],
      [1, 6],
      [0, 5],
      [0, 1],
      [1, 0],
    ],
    [
      [0.5, 1.2],
      [3.5, 4.8],
    ],
  ],
  "1": [
    [
      [1, 4.8],
      [2.2, 6],
      [2.2, 0],
    ],
    [
      [1, 0],
      [3.4, 0],
    ],
  ],
  "2": [
    [
      [0.2, 4.8],
      [1.2, 6],
      [2.8, 6],
      [3.8, 5],
      [3.8, 3.8],
      [0, 0],
      [4, 0],
    ],
  ],
  "3": [
    [
      [0.4, 5.2],
      [1.2, 6],
      [2.8, 6],
      [3.8, 5],
      [3.8, 4],
      [2.4, 3.1],
      [3.8, 2.2],
      [3.8, 1],
      [2.8, 0],
      [1.2, 0],
      [0.2, 0.9],
    ],
  ],
  "4": [
    [
      [3, 0],
      [3, 6],
      [0, 2],
      [4, 2],
    ],
  ],
  "5": [
    [
      [3.8, 6],
      [0.4, 6],
      [0.2, 3.4],
      [2.8, 3.4],
      [3.8, 2.4],
      [3.8, 1],
      [2.8, 0],
      [1, 0],
      [0.2, 0.9],
    ],
  ],
  "6": [
    [
      [3.6, 5.4],
      [2.6, 6],
      [1, 6],
      [0, 4.6],
      [0, 1],
      [1, 0],
      [3, 0],
      [4, 1],
      [4, 2.4],
      [3, 3.3],
      [0, 3.3],
    ],
  ],
  "7": [
    [
      [0, 6],
      [4, 6],
      [1.2, 0],
    ],
  ],
  "8": [
    [
      [1, 3.1],
      [3, 3.1],
      [3.8, 4],
      [3.8, 5],
      [3, 6],
      [1, 6],
      [0.2, 5],
      [0.2, 4],
      [1, 3.1],
    ],
    [
      [1, 3.1],
      [0, 2.2],
      [0, 1],
      [1, 0],
      [3, 0],
      [4, 1],
      [4, 2.2],
      [3, 3.1],
    ],
  ],
  "9": [
    [
      [0.4, 0.6],
      [1.4, 0],
      [3, 0],
      [4, 1.4],
      [4, 5],
      [3, 6],
      [1, 6],
      [0, 5],
      [0, 3.6],
      [1, 2.7],
      [4, 2.7],
    ],
  ],

  // Punctuation & symbols
  ".": [[[2, 0.3]]],
  ",": [
    [
      [2.2, 0.4],
      [1.6, -0.8],
    ],
  ],
  ":": [[[2, 4]], [[2, 1]]],
  ";": [
    [[2, 4]],
    [
      [2.2, 1],
      [1.6, -0.5],
    ],
  ],
  "!": [
    [
      [2, 6],
      [2, 1.8],
    ],
    [[2, 0.3]],
  ],
  "?": [
    [
      [0.4, 4.8],
      [1.4, 6],
      [2.8, 6],
      [3.8, 5],
      [3.8, 4],
      [2, 2.6],
      [2, 1.8],
    ],
    [[2, 0.3]],
  ],
  "-": [
    [
      [0.6, 3],
      [3.4, 3],
    ],
  ],
  "+": [
    [
      [2, 4.6],
      [2, 1.4],
    ],
    [
      [0.4, 3],
      [3.6, 3],
    ],
  ],
  "=": [
    [
      [0.4, 3.9],
      [3.6, 3.9],
    ],
    [
      [0.4, 2.1],
      [3.6, 2.1],
    ],
  ],
  "/": [
    [
      [0.4, 0],
      [3.6, 6],
    ],
  ],
  "\\": [
    [
      [0.4, 6],
      [3.6, 0],
    ],
  ],
  _: [
    [
      [0, -0.4],
      [4, -0.4],
    ],
  ],
  "(": [
    [
      [2.8, 6],
      [1.4, 4.5],
      [1.4, 1.5],
      [2.8, 0],
    ],
  ],
  ")": [
    [
      [1.2, 6],
      [2.6, 4.5],
      [2.6, 1.5],
      [1.2, 0],
    ],
  ],
  "[": [
    [
      [3, 6],
      [1.4, 6],
      [1.4, 0],
      [3, 0],
    ],
  ],
  "]": [
    [
      [1, 6],
      [2.6, 6],
      [2.6, 0],
      [1, 0],
    ],
  ],
  "{": [
    [
      [3, 6],
      [2, 5.4],
      [2, 3.6],
      [1, 3],
      [2, 2.4],
      [2, 0.6],
      [3, 0],
    ],
  ],
  "}": [
    [
      [1, 6],
      [2, 5.4],
      [2, 3.6],
      [3, 3],
      [2, 2.4],
      [2, 0.6],
      [1, 0],
    ],
  ],
  "<": [
    [
      [3.4, 5],
      [0.6, 3],
      [3.4, 1],
    ],
  ],
  ">": [
    [
      [0.6, 5],
      [3.4, 3],
      [0.6, 1],
    ],
  ],
  "*": [
    [
      [2, 5],
      [2, 1],
    ],
    [
      [0.4, 4],
      [3.6, 2],
    ],
    [
      [0.4, 2],
      [3.6, 4],
    ],
  ],
  "#": [
    [
      [1.2, 6],
      [0.8, 0],
    ],
    [
      [3.2, 6],
      [2.8, 0],
    ],
    [
      [0.2, 4.2],
      [3.8, 4.2],
    ],
    [
      [0, 1.8],
      [3.6, 1.8],
    ],
  ],
  "@": [
    [
      [3.2, 2.2],
      [2.4, 3.2],
      [1.4, 3.2],
      [1, 2.2],
      [1.4, 1.4],
      [2.6, 1.4],
      [3.2, 2.2],
      [3.6, 1.4],
      [4, 2.6],
      [4, 4.6],
      [3, 5.8],
      [1, 5.8],
      [0, 4.6],
      [0, 1.2],
      [1, 0],
      [3.4, 0],
    ],
  ],
  "%": [
    [
      [0.4, 0],
      [3.6, 6],
    ],
    [[0.8, 5.2]],
    [[3.2, 0.8]],
  ],
  "&": [
    [
      [3.8, 0],
      [0.6, 4],
      [0.6, 5.2],
      [1.4, 6],
      [2.4, 6],
      [3, 5.2],
      [3, 4.4],
      [0.2, 1.6],
      [0.2, 0.8],
      [1.2, 0],
      [2.4, 0],
      [3.8, 2],
    ],
  ],
  "'": [
    [
      [2, 6],
      [1.8, 4.5],
    ],
  ],
  '"': [
    [
      [1.3, 6],
      [1.3, 4.6],
    ],
    [
      [2.7, 6],
      [2.7, 4.6],
    ],
  ],
  "~": [
    [
      [0.2, 3],
      [1.1, 3.8],
      [2.9, 2.2],
      [3.8, 3],
    ],
  ],
  "^": [
    [
      [0.6, 4.2],
      [2, 6],
      [3.4, 4.2],
    ],
  ],
  "|": [
    [
      [2, 6],
      [2, 0],
    ],
  ],
  $: [
    [
      [3.6, 5],
      [2.6, 5.6],
      [1.2, 5.6],
      [0.4, 4.8],
      [0.4, 3.8],
      [1.4, 3.1],
      [2.8, 2.8],
      [3.6, 2],
      [3.6, 1],
      [2.6, 0.4],
      [1.2, 0.4],
      [0.4, 1.1],
    ],
    [
      [2, 6.4],
      [2, -0.4],
    ],
  ],
};

function buildStrokeSegmentQuad(x0: number, y0: number, x1: number, y1: number, halfWidth: number): [number, number][] {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.hypot(dx, dy);
  if (len < 1e-6) {
    const r = halfWidth * 1.15;
    return [
      [x0 - r, y0 - r],
      [x0 + r, y0 - r],
      [x0 + r, y0 + r],
      [x0 - r, y0 + r],
    ];
  }
  const tx = dx / len;
  const ty = dy / len;
  const nx = -ty * halfWidth;
  const ny = tx * halfWidth;
  // Extend slightly along tangent so polyline corners meet cleanly without notches
  const ax = x0 - tx * halfWidth * 0.85;
  const ay = y0 - ty * halfWidth * 0.85;
  const bx = x1 + tx * halfWidth * 0.85;
  const by = y1 + ty * halfWidth * 0.85;
  return [
    [ax - nx, ay - ny],
    [bx - nx, by - ny],
    [bx + nx, by + ny],
    [ax + nx, ay + ny],
  ];
}

/**
 * Generates clean 2D extruded vector stroke glyph solids for OpenSCAD `text()`.
 */
function buildVectorTextSolid(
  txt: string,
  size: number,
  halign: string,
  valign: string,
  spacing: number,
  direction: string,
): Solid | null {
  const scaleY = size / 6;
  const scaleX = scaleY * 0.92;
  const strokeHalfW = Math.max(0.05, size * 0.065);
  const charW = 4 * scaleX;
  const charAdvance = size * 0.78 * Math.max(0.25, spacing);
  const lineAdvance = size * 1.25 * Math.max(0.25, spacing);

  const isVertical = direction === "ttb" || direction === "btt";
  const chars = direction === "rtl" ? [...txt].reverse() : [...txt];

  const rawQuads: [number, number][][] = [];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i]!;
    if (ch === " " || ch === "\t" || ch === "\n") continue;
    const glyph = STROKE_FONT_5X7[ch] ?? STROKE_FONT_5X7[ch.toUpperCase()];
    const ox = isVertical ? 0 : i * charAdvance;
    const oy = isVertical ? (direction === "ttb" ? (chars.length - 1 - i) * lineAdvance : i * lineAdvance) : 0;

    if (!glyph) {
      // Unrecognized glyph: draw clean hollow box outline (4 strokes) instead of solid block
      const outline: Array<[number, number]> = [
        [ox, oy],
        [ox + charW, oy],
        [ox + charW, oy + size],
        [ox, oy + size],
        [ox, oy],
      ];
      for (let s = 0; s < outline.length - 1; s++) {
        rawQuads.push(
          buildStrokeSegmentQuad(outline[s]![0], outline[s]![1], outline[s + 1]![0], outline[s + 1]![1], strokeHalfW),
        );
      }
      continue;
    }

    for (const polyline of glyph) {
      if (polyline.length === 1) {
        const [gx, gy] = polyline[0]!;
        const px = ox + gx * scaleX;
        const py = oy + gy * scaleY;
        rawQuads.push(buildStrokeSegmentQuad(px, py, px, py, strokeHalfW));
      } else {
        for (let s = 0; s < polyline.length - 1; s++) {
          const [gx0, gy0] = polyline[s]!;
          const [gx1, gy1] = polyline[s + 1]!;
          rawQuads.push(
            buildStrokeSegmentQuad(
              ox + gx0 * scaleX,
              oy + gy0 * scaleY,
              ox + gx1 * scaleX,
              oy + gy1 * scaleY,
              strokeHalfW,
            ),
          );
        }
      }
    }
  }

  if (rawQuads.length === 0) return null;

  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const quad of rawQuads) {
    for (const [qx, qy] of quad) {
      if (qx < minX) minX = qx;
      if (qx > maxX) maxX = qx;
      if (qy < minY) minY = qy;
      if (qy > maxY) maxY = qy;
    }
  }

  const dx = halign === "center" ? -(minX + maxX) / 2 : halign === "right" ? -maxX : 0;
  const dy = valign === "center" ? -(minY + maxY) / 2 : valign === "top" ? -maxY : valign === "bottom" ? -minY : 0;

  const strokeSolids: Solid[] = rawQuads.map((quad) =>
    linearExtrude(dx === 0 && dy === 0 ? quad : quad.map(([qx, qy]): [number, number] => [qx + dx, qy + dy]), 1.0),
  );

  // Balanced binary union tree keeps CSG tree shallow for fast evaluation
  let level = strokeSolids;
  while (level.length > 1) {
    const next: Solid[] = [];
    for (let i = 0; i < level.length; i += 2) {
      if (i + 1 < level.length) next.push(union(level[i]!, level[i + 1]!));
      else next.push(level[i]!);
    }
    level = next;
  }
  return level[0]!;
}

/**
 * Converts indexed `LoadedMeshBuffers` (`.stl` or `.obj`) into a deduplicated `PolyhedronSolid`.
 */
function loadedMeshToSolid(mesh: LoadedMeshBuffers, center: boolean, scaleFactor = 1): Solid | null {
  const verts = mesh.vertices;
  const idx = mesh.indices;
  if (verts.length < 9 || idx.length < 3) return null;

  const s = Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : 1;
  const pointMap = new Map<string, number>();
  const points: Vec3[] = [];
  const remap = new Uint32Array(Math.floor(verts.length / 3));

  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;

  for (let v = 0; v < remap.length; v++) {
    const x = verts[v * 3]! * s;
    const y = verts[v * 3 + 1]! * s;
    const z = verts[v * 3 + 2]! * s;
    const key = `${Math.round(x * 1e6)},${Math.round(y * 1e6)},${Math.round(z * 1e6)}`;
    let mapped = pointMap.get(key);
    if (mapped === undefined) {
      mapped = points.length;
      pointMap.set(key, mapped);
      points.push([x, y, z]);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    remap[v] = mapped;
  }

  const faces: number[][] = [];
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const a = remap[idx[i]!]!;
    const b = remap[idx[i + 1]!]!;
    const c = remap[idx[i + 2]!]!;
    if (a !== b && b !== c && c !== a) {
      faces.push([a, b, c]);
    }
  }
  if (points.length < 3 || faces.length === 0) return null;

  if (center && Number.isFinite(minX)) {
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    for (let i = 0; i < points.length; i++) {
      const p = points[i]!;
      points[i] = [p[0] - cx, p[1] - cy, p[2] - cz];
    }
  }

  return polyhedron({ points, faces });
}

function getSvgAttr(el: XmlElement, name: string): string | undefined {
  const lower = name.toLowerCase();
  return el.attributes.find((a) => a.name.toLowerCase() === lower)?.value;
}

function parseSvgNumericList(raw: string): number[] {
  const nums: number[] = [];
  const matches = raw.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g);
  if (!matches) return nums;
  for (const m of matches) {
    const n = Number.parseFloat(m);
    if (Number.isFinite(n)) nums.push(n);
  }
  return nums;
}

/**
 * Parses basic SVG `<polygon>`, `<rect>`, and `<circle>` elements into 2D extruded `@modelscript/cad` solids.
 */
function importSvgToSolid(svgText: string, center: boolean, fn: number): Solid | null {
  const parsed = parseXml(svgText);
  if (!parsed.root) return null;

  const shapeSolids: Solid[] = [];
  const visit = (el: XmlElement) => {
    const idx = el.name.indexOf(":");
    const tag = (idx >= 0 ? el.name.slice(idx + 1) : el.name).toLowerCase();
    if (tag === "polygon" || tag === "polyline") {
      const nums = parseSvgNumericList(getSvgAttr(el, "points") ?? "");
      const poly: [number, number][] = [];
      for (let i = 0; i + 1 < nums.length; i += 2) {
        poly.push([nums[i]!, nums[i + 1]!]);
      }
      if (poly.length >= 3) {
        shapeSolids.push(linearExtrude(poly, 1.0));
      }
    } else if (tag === "rect") {
      const x = Number.parseFloat(getSvgAttr(el, "x") ?? "0") || 0;
      const y = Number.parseFloat(getSvgAttr(el, "y") ?? "0") || 0;
      const w = Number.parseFloat(getSvgAttr(el, "width") ?? "0") || 0;
      const h = Number.parseFloat(getSvgAttr(el, "height") ?? "0") || 0;
      if (w > 0 && h > 0) {
        shapeSolids.push(
          linearExtrude(
            [
              [x, y],
              [x + w, y],
              [x + w, y + h],
              [x, y + h],
            ],
            1.0,
          ),
        );
      }
    } else if (tag === "circle") {
      const cx = Number.parseFloat(getSvgAttr(el, "cx") ?? "0") || 0;
      const cy = Number.parseFloat(getSvgAttr(el, "cy") ?? "0") || 0;
      const r = Number.parseFloat(getSvgAttr(el, "r") ?? "0") || 0;
      if (r > 0) {
        const segs = Math.max(8, fn);
        const poly: [number, number][] = [];
        for (let i = 0; i < segs; i++) {
          const th = (i / segs) * 2 * Math.PI;
          poly.push([cx + r * Math.cos(th), cy + r * Math.sin(th)]);
        }
        shapeSolids.push(linearExtrude(poly, 1.0));
      }
    }
    for (const ch of el.children) visit(ch);
  };

  visit(parsed.root);
  if (shapeSolids.length === 0) return null;

  let acc = shapeSolids[0]!;
  for (let i = 1; i < shapeSolids.length; i++) {
    acc = union(acc, shapeSolids[i]!);
  }
  if (center) {
    const aabb = computeSolidAABB(acc);
    acc = translate(acc, [-(aabb.min[0] + aabb.max[0]) * 0.5, -(aabb.min[1] + aabb.max[1]) * 0.5, 0]);
  }
  return acc;
}

/**
 * Generates a watertight heightmap `PolyhedronSolid` from a whitespace-delimited elevation matrix.
 */
function buildSurfaceSolid(matrixText: string, center: boolean, invert: boolean): Solid | null {
  const rows: number[][] = [];
  for (const rawLine of matrixText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const vals = trimmed
      .split(/\s+/)
      .map((t) => Number.parseFloat(t))
      .filter((n) => Number.isFinite(n));
    if (vals.length >= 2) {
      rows.push(vals);
    }
  }

  const rowCount = rows.length;
  if (rowCount < 2) return null;
  const colCount = Math.min(...rows.map((r) => r.length));
  if (colCount < 2) return null;

  let minH = Infinity;
  const zGrid: number[][] = [];
  for (let r = 0; r < rowCount; r++) {
    const zRow: number[] = [];
    for (let c = 0; c < colCount; c++) {
      const rawZ = rows[r]![c]!;
      const z = invert ? -rawZ : rawZ;
      if (z < minH) minH = z;
      zRow.push(z);
    }
    zGrid.push(zRow);
  }

  const baseZ = minH > 0 ? 0 : minH - 1;
  const ox = center ? -(colCount - 1) * 0.5 : 0;
  const oy = center ? -(rowCount - 1) * 0.5 : 0;

  const points: Vec3[] = [];
  for (let r = 0; r < rowCount; r++) {
    for (let c = 0; c < colCount; c++) {
      points.push([ox + c, oy + r, zGrid[r]![c]!]);
    }
  }
  const nTop = rowCount * colCount;
  for (let r = 0; r < rowCount; r++) {
    for (let c = 0; c < colCount; c++) {
      points.push([ox + c, oy + r, baseZ]);
    }
  }

  const topIdx = (r: number, c: number) => r * colCount + c;
  const botIdx = (r: number, c: number) => nTop + r * colCount + c;
  const faces: number[][] = [];

  // Top & bottom surfaces
  for (let r = 0; r < rowCount - 1; r++) {
    for (let c = 0; c < colCount - 1; c++) {
      const t00 = topIdx(r, c);
      const t10 = topIdx(r, c + 1);
      const t01 = topIdx(r + 1, c);
      const t11 = topIdx(r + 1, c + 1);
      faces.push([t00, t10, t11], [t00, t11, t01]);

      const b00 = botIdx(r, c);
      const b10 = botIdx(r, c + 1);
      const b01 = botIdx(r + 1, c);
      const b11 = botIdx(r + 1, c + 1);
      faces.push([b00, b11, b10], [b00, b01, b11]);
    }
  }

  // South wall (r = 0, outward -Y) and North wall (r = rowCount - 1, outward +Y)
  for (let c = 0; c < colCount - 1; c++) {
    const tS0 = topIdx(0, c);
    const tS1 = topIdx(0, c + 1);
    const bS0 = botIdx(0, c);
    const bS1 = botIdx(0, c + 1);
    faces.push([bS0, bS1, tS1], [bS0, tS1, tS0]);

    const rLast = rowCount - 1;
    const tN0 = topIdx(rLast, c);
    const tN1 = topIdx(rLast, c + 1);
    const bN0 = botIdx(rLast, c);
    const bN1 = botIdx(rLast, c + 1);
    faces.push([bN0, tN1, bN1], [bN0, tN0, tN1]);
  }

  // West wall (c = 0, outward -X) and East wall (c = colCount - 1, outward +X)
  for (let r = 0; r < rowCount - 1; r++) {
    const tW0 = topIdx(r, 0);
    const tW1 = topIdx(r + 1, 0);
    const bW0 = botIdx(r, 0);
    const bW1 = botIdx(r + 1, 0);
    faces.push([bW0, tW1, bW1], [bW0, tW0, tW1]);

    const cLast = colCount - 1;
    const tE0 = topIdx(r, cLast);
    const tE1 = topIdx(r + 1, cLast);
    const bE0 = botIdx(r, cLast);
    const bE1 = botIdx(r + 1, cLast);
    faces.push([bE0, bE1, tE1], [bE0, tE1, tE0]);
  }

  return polyhedron({ points, faces });
}

/**
 * Recursively decomposes `Union` nodes (including across `Transform` / `TaggedPatch` wrappers)
 * so Minkowski sums distribute over unions: `minkowski(A ∪ B, C) = minkowski(A, C) ∪ minkowski(B, C)`.
 */
function decomposeUnionSolids(solid: Solid): Solid[] {
  switch (solid.kind) {
    case SolidKind.Union:
      return [...decomposeUnionSolids(solid.left), ...decomposeUnionSolids(solid.right)];
    case SolidKind.Transform: {
      const parts = decomposeUnionSolids(solid.child);
      if (parts.length <= 1) return [solid];
      return parts.map((p) => Object.freeze({ ...solid, child: p }) as Solid);
    }
    case SolidKind.TaggedPatch: {
      const parts = decomposeUnionSolids(solid.child);
      if (parts.length <= 1) return [solid];
      return parts.map((p) => Object.freeze({ ...solid, child: p }) as Solid);
    }
    default:
      return [solid];
  }
}

function minkowskiConvexPair(a: Solid, b: Solid): Solid {
  const aVerts = extractExtremeVertices(extractSolidVertices(a), 48);
  const bVerts = extractExtremeVertices(extractSolidVertices(b), 32);
  const sumVerts: Vec3[] = [];
  for (const [ax, ay, az] of aVerts) {
    for (const [bx, by, bz] of bVerts) {
      sumVerts.push([ax + bx, ay + by, az + bz]);
    }
  }
  const minkData = computeConvexHull3D(sumVerts);
  if (minkData) {
    return polyhedron(minkData);
  }
  return union(a, b);
}

function minkowskiPair(a: Solid, b: Solid): Solid {
  const partsA = decomposeUnionSolids(a);
  const partsB = decomposeUnionSolids(b);
  if (partsA.length === 1 && partsB.length === 1) {
    return minkowskiConvexPair(partsA[0]!, partsB[0]!);
  }
  if (partsA.length * partsB.length > 64) {
    return minkowskiConvexPair(a, b);
  }
  const results: Solid[] = [];
  for (const pa of partsA) {
    for (const pb of partsB) {
      results.push(minkowskiConvexPair(pa, pb));
    }
  }
  let acc = results[0]!;
  for (let i = 1; i < results.length; i++) {
    acc = union(acc, results[i]!);
  }
  return acc;
}

/**
 * Interpreter that evaluates OpenSCAD CST nodes into `@modelscript/cad` CSG `Solid` trees.
 */
export class ScadEvaluator {
  private static readonly MAX_CALL_DEPTH = 64;
  /** Upper bound on elements produced by a single `[a:s:b]` range, guarding against runaway loops. */
  private static readonly MAX_RANGE_ELEMENTS = 256;
  private globalScope: Scope;
  private workspace?: UnifiedWorkspace | undefined;
  private currentUri?: string | undefined;
  private resolveFile?: ((filename: string) => string | undefined) | undefined;
  private activeDirectiveStack = new Set<string>();
  private callDepth = 0;
  private isolatedSolids: Solid[] = [];
  private ghostSolids: Solid[] = [];

  constructor(options?: ScadEvaluationOptions) {
    this.globalScope = new Scope();
    this.workspace = options?.workspace ?? options?.workspaceIndex;
    this.currentUri = options?.uri;
    this.resolveFile = options?.resolveFile;
    if (options?.variables) {
      for (const [k, v] of Object.entries(options.variables)) {
        this.globalScope.setVar(k, v);
      }
    }
  }

  /**
   * Returns a snapshot of all variables in the global scope.
   */
  public getVariables(): Record<string, ScadValue> {
    const out: Record<string, ScadValue> = {};
    for (const [k, v] of this.globalScope.variables.entries()) {
      out[k] = v;
    }
    return out;
  }

  /**
   * Returns debug (`#`) and background (`%`) ghost solids collected during the most recent evaluation.
   */
  public getGhostSolids(): Solid[] {
    return [...this.ghostSolids];
  }

  /**
   * Returns true if any `!` (root/isolate) modifier was encountered during the most recent evaluation.
   */
  public hasIsolatedRoot(): boolean {
    return this.isolatedSolids.length > 0;
  }

  /**
   * Evaluates a parsed SourceFile CST root node into a list of top-level Solid parts.
   */
  public evaluateParts(rootNode: ScadCstNode): Solid[] {
    this.isolatedSolids = [];
    this.ghostSolids = [];
    const solids: Solid[] = [];
    this.evaluateStatements(rootNode, this.globalScope, solids);
    if (this.isolatedSolids.length > 0) {
      return [...this.isolatedSolids];
    }
    if (solids.length === 0 && this.ghostSolids.length === 0 && this.globalScope.modules.size > 0) {
      for (const [modName, modDef] of this.globalScope.modules) {
        const modScope = new Scope(modDef.scope);
        for (const pName of modDef.params) {
          let val = modDef.defaults.get(pName);
          const defExpr = modDef.defaultExprs?.get(pName);
          if (val === undefined && defExpr) {
            val = this.evaluateExpression(defExpr, modScope);
          }
          modScope.setVar(pName, val);
        }
        const modSolids: Solid[] = [];
        this.evaluateStatement(modDef.bodyNode, modScope, modSolids);
        if (this.isolatedSolids.length > 0) {
          return [...this.isolatedSolids];
        }
        for (const s of modSolids) {
          solids.push(s.name ? s : (Object.freeze({ ...s, name: modName }) as Solid));
        }
      }
    }
    return solids;
  }

  /**
   * Evaluates a parsed SourceFile CST root node into a combined Solid geometry tree.
   */
  public evaluate(rootNode: ScadCstNode): Solid | null {
    const solids = this.evaluateParts(rootNode);

    if (solids.length === 0) return null;
    if (solids.length === 1) return solids[0]!;

    // Combine multiple top-level solids via union
    let acc = solids[0]!;
    for (let i = 1; i < solids.length; i++) {
      acc = union(acc, solids[i]!);
    }
    return acc;
  }

  private extractDirectiveTarget(stmtNode: ScadCstNode): string | null {
    const text = stmtNode.text.trim();
    const open = text.indexOf("<");
    const close = open !== -1 ? text.indexOf(">", open + 1) : -1;
    if (open !== -1 && close !== -1) {
      return text.slice(open + 1, close).trim();
    }
    return null;
  }

  private resolveDirectiveCst(targetPath: string): { uri: string; rootNode: ScadCstNode } | null {
    if (!this.workspace) return null;
    const depInfo = resolveScadDependencyInfo(this.workspace, targetPath, this.currentUri);
    if (!depInfo?.sourceText) return null;
    if (this.activeDirectiveStack.has(depInfo.uri)) return null;
    return {
      uri: depInfo.uri,
      rootNode: parseScadSource(depInfo.sourceText),
    };
  }

  private resolveExternalFileContent(filename: string): string | undefined {
    if (!filename) return undefined;
    if (this.resolveFile) {
      const resolved = this.resolveFile(filename);
      if (resolved !== undefined) return resolved;
    }
    if (this.workspace) {
      const direct = this.workspace.getDocument(filename)?.text;
      if (direct !== undefined) return direct;
      const depInfo = resolveScadDependencyInfo(this.workspace, filename, this.currentUri);
      if (depInfo?.sourceText !== undefined) return depInfo.sourceText;
    }
    return undefined;
  }

  /**
   * Evaluates all child statements of a block or root node in order, pre-scanning and hoisting
   * `use`/`include`, `function`, and `module` declarations before evaluating variables and geometry statements.
   */
  private evaluateStatements(containerNode: ScadCstNode, scope: Scope, outSolids: Solid[]): void {
    // Pass 1a: Hoist function and module declarations from `use <...>` and `include <...>` directives,
    // plus local `function` declarations so functions and module defaults can call them regardless of order
    for (let i = 0; i < containerNode.childCount; i++) {
      let stmt = containerNode.child(i);
      if (!stmt) continue;
      if (stmt.type === "Statement") stmt = stmt.child(0);
      if (!stmt) continue;

      if (stmt.type === "UseStatement") {
        const target = this.extractDirectiveTarget(stmt);
        const resolved = target ? this.resolveDirectiveCst(target) : null;
        if (resolved) {
          const prevUri = this.currentUri;
          this.currentUri = resolved.uri;
          this.activeDirectiveStack.add(resolved.uri);
          try {
            const useScope = new Scope();
            const discardedSolids: Solid[] = [];
            this.evaluateStatements(resolved.rootNode, useScope, discardedSolids);
            for (const [k, fnDef] of useScope.functions.entries()) {
              scope.functions.set(k, fnDef);
            }
            for (const [k, modDef] of useScope.modules.entries()) {
              scope.modules.set(k, modDef);
            }
          } finally {
            this.activeDirectiveStack.delete(resolved.uri);
            this.currentUri = prevUri;
          }
        }
      } else if (stmt.type === "IncludeStatement") {
        const target = this.extractDirectiveTarget(stmt);
        const resolved = target ? this.resolveDirectiveCst(target) : null;
        if (resolved) {
          for (let j = 0; j < resolved.rootNode.childCount; j++) {
            let incStmt = resolved.rootNode.child(j);
            if (incStmt?.type === "Statement") incStmt = incStmt.child(0);
            if (incStmt?.type === "FunctionDeclaration") {
              this.registerFunctionDeclaration(incStmt, scope);
            } else if (incStmt?.type === "ModuleDeclaration") {
              this.registerModuleDeclaration(incStmt, scope);
            }
          }
        }
      } else if (stmt.type === "FunctionDeclaration") {
        this.registerFunctionDeclaration(stmt, scope);
      }
    }

    // Pass 1b: Hoist module declarations before evaluating geometry statements
    for (let i = 0; i < containerNode.childCount; i++) {
      let stmt = containerNode.child(i);
      if (!stmt) continue;
      if (stmt.type === "Statement") stmt = stmt.child(0);
      if (stmt && stmt.type === "ModuleDeclaration") {
        this.registerModuleDeclaration(stmt, scope);
      }
    }

    // Pass 2: Evaluate variable assignments, include statements, control flow, and geometry statements in order
    const pendingPortTags: { portName: string; portType: BoundaryPatchType; normal?: Vec3 | undefined }[] = [];
    let pendingModifier: ScadModifierChar | null = null;
    for (let i = 0; i < containerNode.childCount; i++) {
      const stmt = containerNode.child(i);
      if (!stmt) continue;
      const modChar = this.extractModifierChar(stmt);
      if (modChar) {
        pendingModifier = modChar;
        continue;
      }
      if (
        stmt.type === "{" ||
        stmt.type === "}" ||
        stmt.type === "Comment" ||
        stmt.type === "LINE_COMMENT" ||
        stmt.type === "BLOCK_COMMENT"
      ) {
        continue;
      }
      const standaloneTag = this.tryExtractStandaloneTagPort(stmt, scope);
      if (standaloneTag) {
        pendingPortTags.push(standaloneTag);
        pendingModifier = null;
        continue;
      }
      const activeMod = pendingModifier;
      pendingModifier = null;
      const prevLen = outSolids.length;
      this.evaluateStatement(stmt, scope, outSolids, activeMod);
      if (pendingPortTags.length > 0 && outSolids.length > prevLen) {
        let tagged = outSolids[prevLen]!;
        for (const tag of pendingPortTags) {
          tagged = tagPatch(tagged, tag);
        }
        outSolids[prevLen] = tagged;
        pendingPortTags.length = 0;
      }
    }
    if (pendingPortTags.length > 0 && outSolids.length > 0) {
      const lastIdx = outSolids.length - 1;
      let tagged = outSolids[lastIdx]!;
      for (const tag of pendingPortTags) {
        tagged = tagPatch(tagged, tag);
      }
      outSolids[lastIdx] = tagged;
    }
  }

  /**
   * Returns the OpenSCAD modifier character (`*`, `!`, `#`, `%`) if `node` is a modifier CST token
   * or parser-recovered `ERROR` node representing a single modifier prefix, otherwise `null`.
   */
  private extractModifierChar(node: ScadCstNode | null | undefined): ScadModifierChar | null {
    if (!node) return null;
    const txt = node.text.trim();
    if (txt === "*" || txt === "!" || txt === "#" || txt === "%") {
      if (node.type === "Modifier" || node.type === "ERROR" || node.type === txt) {
        return txt;
      }
    }
    return null;
  }

  /**
   * Checks whether `targetChild` is immediately preceded inside `parent` by an OpenSCAD modifier token.
   */
  private findPrecedingModifier(parent: ScadCstNode, targetChild: ScadCstNode): ScadModifierChar | null {
    const targetStart = targetChild.startIndex ?? targetChild.startOffset;
    let targetIdx = -1;
    for (let i = 0; i < parent.childCount; i++) {
      const ch = parent.child(i);
      if (!ch) continue;
      if (
        ch === targetChild ||
        (targetStart !== undefined && (ch.startIndex ?? ch.startOffset) === targetStart && ch.type === targetChild.type)
      ) {
        targetIdx = i;
        break;
      }
    }
    for (let i = targetIdx - 1; i >= 0; i--) {
      const prev = parent.child(i);
      if (!prev) continue;
      if (prev.type === "Comment" || prev.type === "LINE_COMMENT" || prev.type === "BLOCK_COMMENT") {
        continue;
      }
      return this.extractModifierChar(prev);
    }
    return null;
  }

  /**
   * Detects a standalone `tag_port("name", "type");` statement (parsed as `PrefixSolid` with an
   * empty `;` child statement) so its boundary patch tag can be attached to the next solid in the block.
   */
  private tryExtractStandaloneTagPort(
    stmtNode: ScadCstNode,
    scope: Scope,
  ): { portName: string; portType: BoundaryPatchType; normal?: Vec3 | undefined } | null {
    const inner = stmtNode.type === "Statement" ? stmtNode.child(0) : stmtNode;
    if (!inner || inner.type !== "PrefixSolid") return null;
    const opNode = this.findChildByType(inner, "TagPortOp");
    if (!opNode) return null;
    const childNode = this.findChildByType(inner, "Statement") ?? this.findChildByType(inner, "BlockStatement");
    if (childNode && childNode.text.trim() !== ";") return null;

    const argListNode = this.findChildByType(opNode, "ArgumentList");
    const args = this.evaluateArgumentList(argListNode, scope);
    const portName = String(args.positional[0] ?? args.named.get("name") ?? "port");
    const portType = (args.positional[1] ?? args.named.get("type") ?? "mechanical_flange") as BoundaryPatchType;
    const rawNorm = args.positional[2] ?? args.named.get("normal");
    const normal: Vec3 | undefined = Array.isArray(rawNorm)
      ? [Number(rawNorm[0] ?? 0), Number(rawNorm[1] ?? 0), Number(rawNorm[2] ?? 1)]
      : undefined;
    return { portName, portType, normal };
  }

  private registerModuleDeclaration(stmtNode: ScadCstNode, scope: Scope): void {
    const nameNode = this.findChildByType(stmtNode, "IDENTIFIER");
    const paramListNode = this.findChildByType(stmtNode, "ParameterList");
    const bodyNode = this.findChildByType(stmtNode, "Statement") ?? this.findChildByType(stmtNode, "BlockStatement");
    if (nameNode && bodyNode) {
      const { params, defaults, defaultExprs } = this.parseParameters(paramListNode, scope);
      scope.modules.set(nameNode.text.trim(), { params, defaults, defaultExprs, bodyNode, scope });
    }
  }

  private registerFunctionDeclaration(stmtNode: ScadCstNode, scope: Scope): void {
    const nameNode = this.findChildByType(stmtNode, "IDENTIFIER");
    const paramListNode = this.findChildByType(stmtNode, "ParameterList");
    const exprNode = this.findChildByType(stmtNode, "Expression");
    if (nameNode && exprNode) {
      const { params, defaults, defaultExprs } = this.parseParameters(paramListNode, scope);
      scope.functions.set(nameNode.text.trim(), { params, defaults, defaultExprs, bodyNode: exprNode, scope });
    }
  }

  /**
   * Dispatches evaluation for a single statement node (declarations, control flow, prefix or chained solids),
   * applying OpenSCAD modifier prefixes (`*`, `!`, `#`, `%`) when present.
   */
  private evaluateStatement(
    stmtNode: ScadCstNode,
    scope: Scope,
    outSolids: Solid[],
    modifier?: ScadModifierChar | null,
  ): void {
    if (this.extractModifierChar(stmtNode)) {
      return;
    }

    const type = stmtNode.type;

    if (type === "Statement" || type === "OperatorChildStatement") {
      let effectiveMod: ScadModifierChar | null = modifier ?? null;
      let inner: ScadCstNode | null = null;
      for (let i = 0; i < stmtNode.childCount; i++) {
        const ch = stmtNode.child(i);
        if (!ch) continue;
        const chMod = this.extractModifierChar(ch);
        if (chMod) {
          effectiveMod = chMod;
          continue;
        }
        if (!inner) {
          inner = ch;
        }
      }
      if (inner) this.evaluateStatement(inner, scope, outSolids, effectiveMod);
      return;
    }

    if (modifier === "*") {
      return;
    }

    if (modifier === "!" || modifier === "#" || modifier === "%") {
      const localSolids: Solid[] = [];
      this.evaluateStatementInner(stmtNode, scope, localSolids);
      if (modifier === "!") {
        this.isolatedSolids.push(...localSolids);
        outSolids.push(...localSolids);
      } else if (modifier === "#") {
        this.ghostSolids.push(...localSolids);
        outSolids.push(...localSolids);
      } else if (modifier === "%") {
        this.ghostSolids.push(...localSolids);
      }
      return;
    }

    this.evaluateStatementInner(stmtNode, scope, outSolids);
  }

  private evaluateStatementInner(stmtNode: ScadCstNode, scope: Scope, outSolids: Solid[]): void {
    const type = stmtNode.type;

    if (type === "UseStatement") {
      return;
    }

    if (type === "IncludeStatement") {
      const target = this.extractDirectiveTarget(stmtNode);
      const resolved = target ? this.resolveDirectiveCst(target) : null;
      if (resolved) {
        const prevUri = this.currentUri;
        this.currentUri = resolved.uri;
        this.activeDirectiveStack.add(resolved.uri);
        try {
          this.evaluateStatements(resolved.rootNode, scope, outSolids);
        } finally {
          this.activeDirectiveStack.delete(resolved.uri);
          this.currentUri = prevUri;
        }
      }
      return;
    }

    if (type === "VariableDeclaration") {
      const nameNode = this.findChildByType(stmtNode, "IDENTIFIER");
      const exprNode = this.findChildByType(stmtNode, "Expression");
      if (nameNode && exprNode) {
        const val = this.evaluateExpression(exprNode, scope);
        scope.setVar(nameNode.text.trim(), val);
      }
      return;
    }

    if (type === "ModuleDeclaration") {
      this.registerModuleDeclaration(stmtNode, scope);
      return;
    }

    if (type === "FunctionDeclaration") {
      this.registerFunctionDeclaration(stmtNode, scope);
      return;
    }

    if (type === "IfStatement") {
      const condNode = this.findChildByType(stmtNode, "Expression");
      const condVal = condNode ? this.evaluateExpression(condNode, scope) : false;
      const stmts: ScadCstNode[] = [];
      for (let i = 0; i < stmtNode.childCount; i++) {
        const c = stmtNode.child(i);
        if (c && (c.type === "Statement" || c.type === "BlockStatement")) stmts.push(c);
      }
      if (condVal && stmts[0]) {
        const branchMod = this.findPrecedingModifier(stmtNode, stmts[0]);
        this.evaluateStatement(stmts[0], scope, outSolids, branchMod);
      } else if (!condVal && stmts[1]) {
        const branchMod = this.findPrecedingModifier(stmtNode, stmts[1]);
        this.evaluateStatement(stmts[1], scope, outSolids, branchMod);
      }
      return;
    }

    if (type === "ForStatement") {
      const varNode = this.findChildByType(stmtNode, "IDENTIFIER");
      const exprNode = this.findChildByType(stmtNode, "Expression");
      const bodyNode = this.findChildByType(stmtNode, "Statement") ?? this.findChildByType(stmtNode, "BlockStatement");
      if (varNode && exprNode && bodyNode) {
        const bodyMod = this.findPrecedingModifier(stmtNode, bodyNode);
        const rangeOrList = this.evaluateExpression(exprNode, scope);
        const loopScope = new Scope(scope);
        if (Array.isArray(rangeOrList)) {
          for (const item of rangeOrList) {
            loopScope.setVar(varNode.text.trim(), item);
            this.evaluateStatement(bodyNode, loopScope, outSolids, bodyMod);
          }
        }
      }
      return;
    }

    if (type === "BlockStatement") {
      const blockScope = new Scope(scope);
      this.evaluateStatements(stmtNode, blockScope, outSolids);
      return;
    }

    if (type === "ChainedSolidStatement") {
      const chained = this.findChildByType(stmtNode, "ChainedSolid");
      if (chained) {
        const solid = this.evaluateChainedSolid(chained, scope);
        if (solid) outSolids.push(solid);
      }
      return;
    }

    if (type === "PrefixSolid") {
      const solid = this.evaluatePrefixSolid(stmtNode, scope);
      if (solid) outSolids.push(solid);
      return;
    }

    // Direct primitive or solid
    const solid = this.tryEvaluateSolid(stmtNode, scope);
    if (solid) outSolids.push(solid);
  }

  /**
   * Evaluates a fluent method-chained solid expression (`cube(...).translate(...).fillet(...)`),
   * recording source byte ranges on each transformation step for interactive 3D gizmo writeback.
   */
  private evaluateChainedSolid(chainedNode: ScadCstNode, scope: Scope): Solid | null {
    const primaryNode = this.findChildByType(chainedNode, "PrimarySolid");
    if (!primaryNode) return null;

    let currentSolid = this.evaluatePrimarySolid(primaryNode, scope);
    if (!currentSolid) return null;

    // Evaluate method calls in sequence
    for (let i = 0; i < chainedNode.childCount; i++) {
      const c = chainedNode.child(i);
      if (!c || c.type !== "MethodCall") continue;

      const methodNameNode = this.findChildByType(c, "MethodName") ?? this.findChildByType(c, "IDENTIFIER");
      const argListNode = this.findChildByType(c, "ArgumentList");
      const methodName = methodNameNode ? methodNameNode.text.trim() : "";
      const args = this.evaluateArgumentList(argListNode, scope);
      const startOffset = c.startIndex ?? c.startOffset ?? 0;
      const endOffset = c.endIndex ?? c.endOffset ?? 0;

      const sourceMeta: SolidSourceMetadata = {
        transformMethod: methodName,
        argIndex: 0,
        startOffset,
        endOffset,
        translateRange: methodName === "translate" ? { startOffset, endOffset, isFluent: true } : undefined,
        rotateRange: methodName === "rotate" ? { startOffset, endOffset, isFluent: true } : undefined,
        scaleRange: methodName === "scale" ? { startOffset, endOffset, isFluent: true } : undefined,
      };

      currentSolid = this.applyMethod(currentSolid, methodName, args, sourceMeta);
    }

    return currentSolid;
  }

  /**
   * Evaluates OpenSCAD `rotate` arguments supporting both Euler vector syntax (`rotate([rx, ry, rz])`)
   * and scalar/axis-angle syntax (`rotate(a)` or `rotate(a = 45, v = [0, 1, 0])`).
   */
  private applyScadRotation(
    target: Solid,
    args: { positional: ScadValue[]; named: Map<string, ScadValue> },
    sourceMeta?: SolidSourceMetadata,
  ): Solid {
    const aArg = args.positional[0] ?? args.named.get("a");
    const vArg = args.positional[1] ?? args.named.get("v");

    if (typeof aArg === "number") {
      const axis: Vec3 = Array.isArray(vArg)
        ? [Number(vArg[0] ?? 0), Number(vArg[1] ?? 0), Number(vArg[2] ?? 0)]
        : [0, 0, 1];
      const len = Math.hypot(axis[0], axis[1], axis[2]) || 1;
      const normAxis: Vec3 = [axis[0] / len, axis[1] / len, axis[2] / len];
      const eulerApprox: Vec3 = [normAxis[0] * aArg, normAxis[1] * aArg, normAxis[2] * aArg];
      const meta = sourceMeta ? { ...sourceMeta, rotation: eulerApprox } : { rotation: eulerApprox };
      return rotate(target, normAxis, aArg, meta);
    }

    const vecSource = Array.isArray(aArg) ? aArg : Array.isArray(vArg) ? vArg : [0, 0, 0];
    const vec: Vec3 = [Number(vecSource[0] ?? 0), Number(vecSource[1] ?? 0), Number(vecSource[2] ?? 0)];
    return applyEulerRotation(target, vec, sourceMeta ? { ...sourceMeta, rotation: vec } : { rotation: vec });
  }

  /**
   * Recursively updates 2D `ExtrusionSolid` leaf nodes inside boolean and transform CSG subtrees
   * with the target `linear_extrude` height, twist, and scale parameters.
   */
  private applyLinearExtrudeToTree(solid: Solid, height: number, twist?: number, scaleVal?: number): Solid {
    switch (solid.kind) {
      case SolidKind.Extrusion:
        return linearExtrude(solid.polygon, height, {
          twist: twist ?? solid.twist,
          scale: scaleVal ?? solid.scale,
          name: solid.name,
          sourceMetadata: solid.sourceMetadata,
        });
      case SolidKind.Union:
        return union(
          this.applyLinearExtrudeToTree(solid.left, height, twist, scaleVal),
          this.applyLinearExtrudeToTree(solid.right, height, twist, scaleVal),
        );
      case SolidKind.Subtract:
        return subtract(
          this.applyLinearExtrudeToTree(solid.left, height, twist, scaleVal),
          this.applyLinearExtrudeToTree(solid.right, height, twist, scaleVal),
        );
      case SolidKind.Intersect:
        return intersect(
          this.applyLinearExtrudeToTree(solid.left, height, twist, scaleVal),
          this.applyLinearExtrudeToTree(solid.right, height, twist, scaleVal),
        );
      case SolidKind.Transform:
        return Object.freeze({
          ...solid,
          child: this.applyLinearExtrudeToTree(solid.child, height, twist, scaleVal),
        }) as Solid;
      case SolidKind.TaggedPatch:
        return tagPatch(this.applyLinearExtrudeToTree(solid.child, height, twist, scaleVal), solid.tag);
      default:
        return solid;
    }
  }

  /**
   * Recursively offsets 2D/extruded profiles within a solid tree using edge-normal offsetting.
   */
  private applyOffsetToTree(solid: Solid, d: number): Solid {
    if (Math.abs(d) <= 1e-9) return solid;
    switch (solid.kind) {
      case SolidKind.Extrusion: {
        if (solid.polygon.length >= 3) {
          const offsetPoly = offsetPolygon2D(
            solid.polygon.map(([x, y]) => [x, y]),
            d,
          );
          return linearExtrude(offsetPoly, solid.height ?? 1.0, {
            twist: solid.twist,
            scale: solid.scale,
            name: solid.name,
            sourceMetadata: solid.sourceMetadata,
          });
        }
        return solid;
      }
      case SolidKind.Cylinder: {
        const newR = Math.max(1e-4, solid.radius + d);
        return cylinder({ radius: newR, height: solid.height, segments: solid.segments });
      }
      case SolidKind.Box: {
        return box({
          width: Math.max(1e-4, solid.width + 2 * d),
          height: solid.height,
          depth: Math.max(1e-4, solid.depth + 2 * d),
        });
      }
      case SolidKind.Transform:
        return Object.freeze({
          ...solid,
          child: this.applyOffsetToTree(solid.child, d),
        }) as Solid;
      case SolidKind.Union:
      case SolidKind.Subtract:
      case SolidKind.Intersect:
        return Object.freeze({
          ...solid,
          left: this.applyOffsetToTree(solid.left, d),
          right: this.applyOffsetToTree(solid.right, d),
        }) as Solid;
      case SolidKind.TaggedPatch:
        return tagPatch(this.applyOffsetToTree(solid.child, d), solid.tag);
      default:
        return solid;
    }
  }

  /**
   * Decomposes a 4x3 or 4x4 affine transformation matrix into scale, rotation (axis-angle),
   * mirror (if negative determinant), and translation.
   */
  private applyMultmatrix(
    target: Solid,
    args: { positional: ScadValue[]; named: Map<string, ScadValue> },
    sourceMeta?: SolidSourceMetadata,
  ): Solid {
    const m = args.positional[0] ?? args.named.get("m");
    if (!Array.isArray(m) || m.length < 3) return target;
    const r0 = Array.isArray(m[0]) ? m[0] : [1, 0, 0, 0];
    const r1 = Array.isArray(m[1]) ? m[1] : [0, 1, 0, 0];
    const r2 = Array.isArray(m[2]) ? m[2] : [0, 0, 1, 0];
    const m00 = Number(r0[0] ?? 1),
      m01 = Number(r0[1] ?? 0),
      m02 = Number(r0[2] ?? 0),
      tx = Number(r0[3] ?? 0);
    const m10 = Number(r1[0] ?? 0),
      m11 = Number(r1[1] ?? 1),
      m12 = Number(r1[2] ?? 0),
      ty = Number(r1[3] ?? 0);
    const m20 = Number(r2[0] ?? 0),
      m21 = Number(r2[1] ?? 0),
      m22 = Number(r2[2] ?? 1),
      tz = Number(r2[3] ?? 0);

    let sx = Math.hypot(m00, m10, m20) || 1;
    const sy = Math.hypot(m01, m11, m21) || 1;
    const sz = Math.hypot(m02, m12, m22) || 1;

    const det = m00 * (m11 * m22 - m12 * m21) - m01 * (m10 * m22 - m12 * m20) + m02 * (m10 * m21 - m11 * m20);
    if (det < 0) sx = -sx;

    const u00 = m00 / sx,
      u01 = m01 / sy,
      u02 = m02 / sz;
    const u10 = m10 / sx,
      u11 = m11 / sy,
      u12 = m12 / sz;
    const u20 = m20 / sx,
      u21 = m21 / sy,
      u22 = m22 / sz;

    const trace = u00 + u11 + u22;
    let qx = 0,
      qy = 0,
      qz = 0,
      qw = 1;
    if (trace > 0) {
      const s = 0.5 / Math.sqrt(trace + 1.0);
      qw = 0.25 / s;
      qx = (u21 - u12) * s;
      qy = (u02 - u20) * s;
      qz = (u10 - u01) * s;
    } else if (u00 > u11 && u00 > u22) {
      const s = 2.0 * Math.sqrt(1.0 + u00 - u11 - u22);
      qw = (u21 - u12) / s;
      qx = 0.25 * s;
      qy = (u01 + u10) / s;
      qz = (u02 + u20) / s;
    } else if (u11 > u22) {
      const s = 2.0 * Math.sqrt(1.0 + u11 - u00 - u22);
      qw = (u02 - u20) / s;
      qx = (u01 + u10) / s;
      qy = 0.25 * s;
      qz = (u12 + u21) / s;
    } else {
      const s = 2.0 * Math.sqrt(1.0 + u22 - u00 - u11);
      qw = (u10 - u01) / s;
      qx = (u02 + u20) / s;
      qy = (u12 + u21) / s;
      qz = 0.25 * s;
    }
    const qLen = Math.hypot(qx, qy, qz, qw) || 1;
    qx /= qLen;
    qy /= qLen;
    qz /= qLen;
    qw /= qLen;

    let transformed = target;
    if (sx < 0) {
      transformed = mirror(transformed, [1, 0, 0], sourceMeta);
      sx = -sx;
    }
    if (Math.abs(sx - 1) > 1e-6 || Math.abs(sy - 1) > 1e-6 || Math.abs(sz - 1) > 1e-6) {
      transformed = scale(transformed, [sx, sy, sz], sourceMeta);
    }
    const rotAngleDeg = (2 * Math.acos(Math.min(1, Math.max(-1, qw))) * 180) / Math.PI;
    if (Math.abs(rotAngleDeg) > 1e-4 && Math.abs(rotAngleDeg - 360) > 1e-4) {
      const sinHalf = Math.hypot(qx, qy, qz);
      if (sinHalf > 1e-6) {
        transformed = rotate(transformed, [qx / sinHalf, qy / sinHalf, qz / sinHalf], rotAngleDeg, sourceMeta);
      }
    }
    if (Math.abs(tx) > 1e-9 || Math.abs(ty) > 1e-9 || Math.abs(tz) > 1e-9) {
      transformed = translate(transformed, [tx, ty, tz], {
        ...sourceMeta,
        translation: [tx, ty, tz],
      });
    }
    return transformed;
  }

  /**
   * Resizes a target solid to match `newsize = [x, y, z]` using bounding-box ratios and `auto` flags.
   */
  private applyResize(
    target: Solid,
    args: { positional: ScadValue[]; named: Map<string, ScadValue> },
    sourceMeta?: SolidSourceMetadata,
  ): Solid {
    const newSizeVal = args.positional[0] ?? args.named.get("newsize");
    if (!Array.isArray(newSizeVal)) return target;
    const autoVal = args.positional[1] ?? args.named.get("auto") ?? false;
    const autoFlags: [boolean, boolean, boolean] = Array.isArray(autoVal)
      ? [Boolean(autoVal[0]), Boolean(autoVal[1]), Boolean(autoVal[2])]
      : [Boolean(autoVal), Boolean(autoVal), Boolean(autoVal)];

    const targetSize: [number, number, number] = [
      Number(newSizeVal[0] ?? 0),
      Number(newSizeVal[1] ?? 0),
      Number(newSizeVal[2] ?? 0),
    ];

    const bbox = computeSolidAABB(target);
    const curSize: [number, number, number] = [
      Math.max(1e-6, bbox.max[0] - bbox.min[0]),
      Math.max(1e-6, bbox.max[1] - bbox.min[1]),
      Math.max(1e-6, bbox.max[2] - bbox.min[2]),
    ];

    let explicitRatio = 1.0;
    for (let i = 0; i < 3; i++) {
      if (targetSize[i]! > 0) {
        explicitRatio = targetSize[i]! / curSize[i]!;
        break;
      }
    }
    const vec: Vec3 = [
      targetSize[0] > 0 ? targetSize[0] / curSize[0] : autoFlags[0] ? explicitRatio : 1.0,
      targetSize[1] > 0 ? targetSize[1] / curSize[1] : autoFlags[1] ? explicitRatio : 1.0,
      targetSize[2] > 0 ? targetSize[2] / curSize[2] : autoFlags[2] ? explicitRatio : 1.0,
    ];
    return scale(target, vec, sourceMeta ? { ...sourceMeta, scale: vec } : { scale: vec });
  }

  /**
   * Applies a single fluent CAD transformation or feature operation (`fillet`, `chamfer`, `translate`,
   * `rotate`, `scale`, `resize`, `mirror`, `color`) to `target`.
   */
  private applyMethod(
    target: Solid,
    method: string,
    args: { positional: ScadValue[]; named: Map<string, ScadValue> },
    sourceMeta?: SolidSourceMetadata,
  ): Solid {
    switch (method) {
      case "fillet": {
        const r = typeof args.positional[0] === "number" ? args.positional[0] : Number(args.named.get("r") ?? 1.0);
        return fillet(target, r);
      }
      case "chamfer": {
        const d = typeof args.positional[0] === "number" ? args.positional[0] : Number(args.named.get("d") ?? 1.0);
        return chamfer(target, d);
      }
      case "translate": {
        const v = args.positional[0] ?? args.named.get("v") ?? [0, 0, 0];
        const vec: Vec3 = Array.isArray(v)
          ? [Number(v[0] ?? 0), Number(v[1] ?? 0), Number(v[2] ?? 0)]
          : [Number(v), 0, 0];
        return translate(target, vec, sourceMeta ? { ...sourceMeta, translation: vec } : { translation: vec });
      }
      case "rotate": {
        return this.applyScadRotation(target, args, sourceMeta);
      }
      case "scale": {
        const v = args.positional[0] ?? args.named.get("v") ?? [1, 1, 1];
        const vec: Vec3 = Array.isArray(v)
          ? [Number(v[0] ?? 1), Number(v[1] ?? 1), Number(v[2] ?? 1)]
          : [Number(v), Number(v), Number(v)];
        return scale(target, vec, sourceMeta ? { ...sourceMeta, scale: vec } : { scale: vec });
      }
      case "resize": {
        return this.applyResize(target, args, sourceMeta);
      }
      case "mirror": {
        const v = args.positional[0] ?? args.named.get("v") ?? [0, 0, 1];
        const vec: Vec3 = Array.isArray(v)
          ? [Number(v[0] ?? 0), Number(v[1] ?? 0), Number(v[2] ?? 1)]
          : [Number(v), 0, 0];
        return mirror(target, vec, sourceMeta);
      }
      case "color": {
        const cArg = args.positional[0] ?? args.named.get("c");
        const alphaArg = args.positional[1] ?? args.named.get("alpha");
        return withSolidColor(target, parseScadColor(cArg, alphaArg));
      }
      default:
        return target;
    }
  }

  /**
   * Unwraps a `PrimarySolid` CST node and evaluates its underlying primitive or module call.
   */
  private evaluatePrimarySolid(primaryNode: ScadCstNode, scope: Scope): Solid | null {
    const inner = primaryNode.child(0);
    if (!inner) return null;
    return this.tryEvaluateSolid(inner, scope);
  }

  /**
   * Evaluates a prefix-style OpenSCAD operation (`linear_extrude`, `rotate_extrude`, `tag_port`,
   * `union`, `difference`, `intersection`, `hull`, `minkowski`, `translate`, `rotate`, `scale`,
   * `resize`, `mirror`, `multmatrix`, `color`, `offset`) applied to a child statement or block.
   */
  private evaluatePrefixSolid(prefixNode: ScadCstNode, scope: Scope): Solid | null {
    const opNode =
      this.findChildByType(prefixNode, "TransformOp") ??
      this.findChildByType(prefixNode, "LinearExtrudeOp") ??
      this.findChildByType(prefixNode, "BooleanOp") ??
      this.findChildByType(prefixNode, "TagPortOp") ??
      this.findChildByType(prefixNode, "ModuleInstantiation");
    const childNode =
      this.findChildByType(prefixNode, "Statement") ??
      this.findChildByType(prefixNode, "OperatorChildStatement") ??
      this.findChildByType(prefixNode, "BlockStatement");

    if (!opNode || !childNode) return null;

    const childMod = this.findPrecedingModifier(prefixNode, childNode);

    if (opNode.type === "ModuleInstantiation") {
      if (childMod === "*") {
        return this.tryEvaluateSolid(opNode, scope);
      }
      return this.tryEvaluateSolid(opNode, scope, childNode);
    }

    const opText = opNode.text.trim();

    // 0. LinearExtrudeOp: linear_extrude(height, twist, scale, center)
    if (opText.startsWith("linear_extrude")) {
      const argListNode = this.findChildByType(opNode, "ArgumentList");
      const args = this.evaluateArgumentList(argListNode, scope);
      const height = Number(args.positional[0] ?? args.named.get("height") ?? 10);
      const twist = args.named.has("twist") ? Number(args.named.get("twist")) : undefined;
      const scaleVal = args.named.has("scale") ? Number(args.named.get("scale")) : undefined;
      const center = Boolean(args.named.get("center") ?? false);

      const childSolids: Solid[] = [];
      this.evaluateStatement(childNode, scope, childSolids, childMod);
      if (childSolids.length > 0) {
        let combined = childSolids[0]!;
        for (let i = 1; i < childSolids.length; i++) {
          combined = union(combined, childSolids[i]!);
        }
        const extruded = this.applyLinearExtrudeToTree(combined, height, twist, scaleVal);
        return center ? translate(extruded, [0, 0, -height / 2]) : extruded;
      }
      return null;
    }

    // 0b. RotateExtrudeOp: rotate_extrude(angle, $fn)
    if (opText.startsWith("rotate_extrude")) {
      const argListNode = this.findChildByType(opNode, "ArgumentList");
      const args = this.evaluateArgumentList(argListNode, scope);
      const angle = Number(args.positional[0] ?? args.named.get("angle") ?? 360);
      const fn = Math.max(8, Number(args.named.get("$fn") ?? scope.getVar("$fn") ?? 24));

      const childSolids: Solid[] = [];
      this.evaluateStatement(childNode, scope, childSolids, childMod);
      if (childSolids.length > 0) {
        const first = childSolids[0]!;
        const profile = extract2DProfile(first);
        if (profile && profile.length >= 3) {
          if (Math.abs(angle) >= 359.999 && profile.every(([r]) => r >= -1e-4)) {
            return revolve(profile, angle, { segments: fn });
          }
          const revolved = buildRotateExtrudeSolid(profile, angle, fn);
          if (revolved) return revolved;
        }
        return first;
      }
      return null;
    }

    // Collect child solids (recording ghost range so transforms also position nested #/% ghosts)
    const ghostStart = this.ghostSolids.length;
    const childSolids: Solid[] = [];
    this.evaluateStatement(childNode, scope, childSolids, childMod);

    // 1. TagPortOp: tag_port("name", "type", normal)
    if (opNode.type === "TagPortOp" || opText.startsWith("tag_port")) {
      if (childSolids.length === 0) return null;
      const argListNode = this.findChildByType(opNode, "ArgumentList");
      const args = this.evaluateArgumentList(argListNode, scope);
      const portName = String(args.positional[0] ?? args.named.get("name") ?? "port");
      const portType = (args.positional[1] ?? args.named.get("type") ?? "mechanical_flange") as BoundaryPatchType;
      const rawNorm = args.positional[2] ?? args.named.get("normal");
      const normal: Vec3 | undefined = Array.isArray(rawNorm)
        ? [Number(rawNorm[0] ?? 0), Number(rawNorm[1] ?? 0), Number(rawNorm[2] ?? 1)]
        : undefined;

      let combinedChild = childSolids[0]!;
      for (let i = 1; i < childSolids.length; i++) {
        combinedChild = union(combinedChild, childSolids[i]!);
      }
      return tagPatch(combinedChild, { portName, portType, normal });
    }

    // 2. BooleanOp: union, difference, intersection, hull, minkowski
    if (opNode.type === "BooleanOp" || /^(union|difference|intersection|hull|minkowski)/.test(opText)) {
      if (childSolids.length === 0) return null;
      if (opText.startsWith("union")) {
        let acc = childSolids[0]!;
        for (let i = 1; i < childSolids.length; i++) {
          acc = union(acc, childSolids[i]!);
        }
        return acc;
      }
      if (opText.startsWith("hull")) {
        const allVerts: Vec3[] = [];
        for (const s of childSolids) {
          allVerts.push(...extractSolidVertices(s));
        }
        const hullData = computeConvexHull3D(allVerts);
        if (hullData) {
          return polyhedron(hullData);
        }
        let acc = childSolids[0]!;
        for (let i = 1; i < childSolids.length; i++) {
          acc = union(acc, childSolids[i]!);
        }
        return acc;
      }
      if (opText.startsWith("minkowski")) {
        if (childSolids.length === 1) return childSolids[0]!;
        let acc = childSolids[0]!;
        for (let i = 1; i < childSolids.length; i++) {
          acc = minkowskiPair(acc, childSolids[i]!);
        }
        return acc;
      }
      if (opText.startsWith("difference")) {
        let acc = childSolids[0]!;
        for (let i = 1; i < childSolids.length; i++) {
          acc = subtract(acc, childSolids[i]!);
        }
        return acc;
      }
      if (opText.startsWith("intersection")) {
        let acc = childSolids[0]!;
        for (let i = 1; i < childSolids.length; i++) {
          acc = intersect(acc, childSolids[i]!);
        }
        return acc;
      }
    }

    // 3. TransformOp: translate, rotate, scale, resize, mirror, multmatrix, color, offset
    const hasNewGhosts = this.ghostSolids.length > ghostStart;
    if (childSolids.length === 0 && !hasNewGhosts) return null;

    const argListNode = this.findChildByType(opNode, "ArgumentList");
    const args = this.evaluateArgumentList(argListNode, scope);

    if (opText.startsWith("color")) {
      if (childSolids.length === 0) return null;
      let combinedChild = childSolids[0]!;
      for (let i = 1; i < childSolids.length; i++) {
        combinedChild = union(combinedChild, childSolids[i]!);
      }
      const cArg = args.positional[0] ?? args.named.get("c");
      const alphaArg = args.positional[1] ?? args.named.get("alpha");
      return withSolidColor(combinedChild, parseScadColor(cArg, alphaArg));
    }

    const startOffset = opNode.startIndex ?? opNode.startOffset ?? 0;
    const endOffset = opNode.endIndex ?? opNode.endOffset ?? 0;
    const transformMethod = opText.startsWith("translate")
      ? "translate"
      : opText.startsWith("rotate")
        ? "rotate"
        : opText.startsWith("scale")
          ? "scale"
          : opText.startsWith("mirror")
            ? "mirror"
            : opText.startsWith("multmatrix")
              ? "multmatrix"
              : undefined;

    const sourceMeta: SolidSourceMetadata = {
      transformMethod,
      argIndex: 0,
      startOffset,
      endOffset,
      translateRange: transformMethod === "translate" ? { startOffset, endOffset, isFluent: false } : undefined,
      rotateRange: transformMethod === "rotate" ? { startOffset, endOffset, isFluent: false } : undefined,
      scaleRange: transformMethod === "scale" ? { startOffset, endOffset, isFluent: false } : undefined,
    };

    const applyTransform = (target: Solid): Solid => {
      if (opText.startsWith("translate")) {
        const v = args.positional[0] ?? args.named.get("v") ?? [0, 0, 0];
        const vec: Vec3 = Array.isArray(v)
          ? [Number(v[0] ?? 0), Number(v[1] ?? 0), Number(v[2] ?? 0)]
          : [Number(v), 0, 0];
        return translate(target, vec, { ...sourceMeta, translation: vec });
      }
      if (opText.startsWith("rotate")) {
        return this.applyScadRotation(target, args, sourceMeta);
      }
      if (opText.startsWith("scale")) {
        const v = args.positional[0] ?? args.named.get("v") ?? [1, 1, 1];
        const vec: Vec3 = Array.isArray(v)
          ? [Number(v[0] ?? 1), Number(v[1] ?? 1), Number(v[2] ?? 1)]
          : [Number(v), Number(v), Number(v)];
        return scale(target, vec, { ...sourceMeta, scale: vec });
      }
      if (opText.startsWith("resize")) {
        return this.applyResize(target, args, sourceMeta);
      }
      if (opText.startsWith("mirror")) {
        const v = args.positional[0] ?? args.named.get("v") ?? [0, 0, 1];
        const vec: Vec3 = Array.isArray(v)
          ? [Number(v[0] ?? 0), Number(v[1] ?? 0), Number(v[2] ?? 1)]
          : [Number(v), 0, 0];
        return mirror(target, vec, sourceMeta);
      }
      if (opText.startsWith("multmatrix")) {
        return this.applyMultmatrix(target, args, sourceMeta);
      }
      if (opText.startsWith("offset")) {
        const d = Number(args.positional[0] ?? args.named.get("r") ?? args.named.get("delta") ?? 0);
        return this.applyOffsetToTree(target, d);
      }
      return target;
    };

    for (let g = ghostStart; g < this.ghostSolids.length; g++) {
      this.ghostSolids[g] = applyTransform(this.ghostSolids[g]!);
    }

    if (childSolids.length === 0) return null;
    let combinedChild = childSolids[0]!;
    for (let i = 1; i < childSolids.length; i++) {
      combinedChild = union(combinedChild, childSolids[i]!);
    }
    return applyTransform(combinedChild);
  }

  /**
   * Collects all `IDENTIFIER` token texts within a subtree, using fast zero-allocation
   * WASM linear-memory traversal when available.
   */
  private collectIdentifiers(node: ScadCstNode | null | undefined): string[] {
    const list: string[] = [];
    // Fast path: walk WASM linear-memory CST directly without allocating intermediate wrapper nodes
    if (node && typeof node.ptr === "number" && node.ptr > 0 && node.tree?.mem32 && node.tree?.facade?.syntaxNames) {
      const mem32: Uint32Array = node.tree.mem32;
      const maxBytePtr = mem32.length * 4;
      if (node.ptr + 12 > maxBytePtr) return list;
      const syntaxNames: string[] = node.tree.facade.syntaxNames;
      const enc = node.tree.facade.getInputEncoding ? node.tree.facade.getInputEncoding() : (node.tree._encoding ?? 1);
      const div = enc === 1 || enc === 2 ? 2 : enc === 3 || enc === 4 ? 4 : 1;

      const ptrStack: number[] = [];
      const offsetStack: number[] = [];
      const visited = new Set<number>([node.ptr]);
      const rootIsLeaf = ((mem32[node.ptr >>> 2]! >>> 16) & 8192) !== 0;
      let curPtr = rootIsLeaf ? 0 : mem32[(node.ptr + 12) >>> 2]!;
      let curOff = (node._startOffset ?? 0) + (node._cachedPad ?? 0);

      while (true) {
        if (curPtr !== 0 && curPtr + 12 <= maxBytePtr && !visited.has(curPtr)) {
          visited.add(curPtr);
          const tf = mem32[curPtr >>> 2]!;
          const tid = tf & 0xffff;
          const tName = syntaxNames[tid] || "";
          const flags = tf >>> 16;
          const isLeaf = (flags & 8192) !== 0;
          const w1 = mem32[(curPtr + 4) >>> 2]!;
          const len = isLeaf ? w1 & 0xfff : w1;
          const pad = isLeaf ? (w1 >>> 12) & 0xfff : mem32[(curPtr + 8) >>> 2]!;
          const isInv = (flags & 4) !== 0;

          if (!isInv && tName === "IDENTIFIER" && node.tree.sourceCode) {
            const s = Math.floor((curOff + pad) / div);
            const e = Math.floor((curOff + pad + len) / div);
            list.push(node.tree.sourceCode.substring(s, e).trim());
          }

          const nextPtr = isLeaf ? mem32[(curPtr + 8) >>> 2]! : mem32[(curPtr + 16) >>> 2]!;
          const nextOff = curOff + pad + len;
          const grandChildPtr = isLeaf ? 0 : mem32[(curPtr + 12) >>> 2]!;

          if (grandChildPtr !== 0 && grandChildPtr + 12 <= maxBytePtr && !visited.has(grandChildPtr)) {
            if (nextPtr !== 0 && nextPtr + 12 <= maxBytePtr && !visited.has(nextPtr)) {
              ptrStack.push(nextPtr);
              offsetStack.push(nextOff);
            }
            curPtr = grandChildPtr;
            curOff = curOff + pad;
          } else {
            curPtr = nextPtr;
            curOff = nextOff;
          }
        } else {
          if (ptrStack.length === 0) break;
          curPtr = ptrStack.pop()!;
          curOff = offsetStack.pop()!;
        }
      }
      return list;
    }

    const visit = (n: ScadCstNode | null | undefined) => {
      if (!n) return;
      if (n.type === "IDENTIFIER") {
        list.push(n.text.trim());
      }
      for (let i = 0; i < n.childCount; i++) {
        visit(n.child(i));
      }
    };
    visit(node);
    return list;
  }

  /**
   * Resolves the single free driving variable name for an individual primitive slot expression.
   * Returns `undefined` for numeric literals, multi-variable formulas (`w1 + w2`), or non-affine
   * formulas (`r * r`, `sin(x)`) so unrelated slots are never mis-attributed.
   */
  private extractSlotVariable(exprNode: ScadCstNode | null | undefined): string | undefined {
    if (!exprNode) return undefined;
    const unique = Array.from(new Set(this.collectIdentifiers(exprNode)));
    if (unique.length !== 1) return undefined;
    const exprText = exprNode.text.trim();
    const inv = invertAffineExpression(exprText, 0);
    if (inv.locked || inv.kind !== "single_var_affine") return undefined;
    return inv.variableName ?? unique[0];
  }

  /**
   * Evaluates a 3D/2D primitive (`cube`, `cylinder`, `sphere`, `polyhedron`, `polygon`, `square`, `circle`)
   * or user-defined `ModuleInstantiation` into a `Solid` with attached source metadata.
   */
  private tryEvaluateSolid(node: ScadCstNode, scope: Scope, externalChildStmt?: ScadCstNode | null): Solid | null {
    const type = node.type;

    if (type === "CubePrimitive") {
      const argListNode = this.findChildByType(node, "ArgumentList");
      const args = this.evaluateArgumentList(argListNode, scope);
      const size = args.positional[0] ?? args.named.get("size") ?? [1, 1, 1];
      const center = args.named.get("center") ?? false;
      const w = Number(Array.isArray(size) ? (size[0] ?? 1) : size);
      const h = Number(Array.isArray(size) ? (size[1] ?? 1) : size);
      const d = Number(Array.isArray(size) ? (size[2] ?? 1) : size);

      let paramName: string | undefined;
      let dimensionParams: [string | undefined, string | undefined, string | undefined] | undefined;
      if (argListNode) {
        const sizeArg = ScadPatcher.findArgumentByNameOrPos(argListNode, "size", 0);
        const vecNode = sizeArg ? ScadPatcher.findDescendantByTypeStatic(sizeArg, "VectorLiteral") : null;
        if (vecNode) {
          const elems = ScadPatcher.collectVectorElements(vecNode);
          const dx = this.extractSlotVariable(elems[0]);
          const dy = this.extractSlotVariable(elems[1]);
          const dz = this.extractSlotVariable(elems[2]);
          if (dx || dy || dz) {
            dimensionParams = [dx, dy, dz];
            paramName = dx ?? dy ?? dz;
          }
        } else if (sizeArg) {
          const expr = ScadPatcher.findArgumentExpression(sizeArg);
          const sideVar = this.extractSlotVariable(expr);
          if (sideVar) {
            paramName = sideVar;
            dimensionParams = [sideVar, sideVar, sideVar];
          }
        }
      }

      const startOffset = node.startIndex ?? node.startOffset;
      const endOffset = node.endIndex ?? node.endOffset;
      const sourceMeta: SolidSourceMetadata = {
        parameterName: paramName,
        dimensionParams,
        dimensions: [w, h, d],
        startOffset,
        endOffset,
        primitiveStartOffset: startOffset,
        primitiveEndOffset: endOffset,
      };

      const b = box({ width: w, height: h, depth: d, sourceMetadata: sourceMeta });
      if (center) return b;
      return translate(b, [w / 2, h / 2, d / 2]);
    }

    if (type === "CylinderPrimitive") {
      const argListNode = this.findChildByType(node, "ArgumentList");
      const args = this.evaluateArgumentList(argListNode, scope);
      const h = Number(args.positional[0] ?? args.named.get("h") ?? 1);
      const rDefault = Number(
        args.named.get("r") ?? (args.named.has("d") ? Number(args.named.get("d")) / 2 : (args.positional[1] ?? 1)),
      );
      const hasR1 = args.named.has("r1") || args.named.has("d1");
      const hasR2 = args.named.has("r2") || args.named.has("d2");
      const r1 = hasR1 ? Number(args.named.get("r1") ?? Number(args.named.get("d1")) / 2) : rDefault;
      const r2 = hasR2
        ? Number(args.named.get("r2") ?? Number(args.named.get("d2")) / 2)
        : args.positional[2] !== undefined
          ? Number(args.positional[2])
          : rDefault;
      const rAvg = (r1 + r2) / 2 || rDefault;

      const fn = args.named.get("$fn") ?? scope.getVar("$fn") ?? 24;
      const center = args.named.get("center") ?? false;

      let paramName: string | undefined;
      let dimensionParams: [string | undefined, string | undefined, string | undefined] | undefined;
      if (argListNode) {
        const hArg = ScadPatcher.findArgumentByNameOrPos(argListNode, "h", 0);
        const rArg =
          ScadPatcher.findArgumentByName(argListNode, "r") ??
          ScadPatcher.findArgumentByName(argListNode, "d") ??
          ScadPatcher.findArgumentByName(argListNode, "r1") ??
          ScadPatcher.findArgumentByName(argListNode, "d1") ??
          ScadPatcher.findArgumentByNameOrPos(argListNode, "r", 1);
        const hId = this.extractSlotVariable(hArg ? ScadPatcher.findArgumentExpression(hArg) : null);
        const rId = this.extractSlotVariable(rArg ? ScadPatcher.findArgumentExpression(rArg) : null);
        if (rId || hId) {
          dimensionParams = [rId, hId, rId];
          paramName = rId ?? hId;
        }
      }

      const startOffset = node.startIndex ?? node.startOffset;
      const endOffset = node.endIndex ?? node.endOffset;
      const sourceMeta: SolidSourceMetadata = {
        parameterName: paramName,
        dimensionParams,
        dimensions: [rAvg, h, rAvg],
        startOffset,
        endOffset,
        primitiveStartOffset: startOffset,
        primitiveEndOffset: endOffset,
      };

      const c = cylinder({
        radius: rAvg,
        radiusBottom: r1,
        radiusTop: r2,
        height: h,
        segments: Math.max(8, Number(fn)),
        sourceMetadata: sourceMeta,
      });
      if (center) return c;
      return translate(c, [0, 0, h / 2]);
    }

    if (type === "SpherePrimitive") {
      const argListNode = this.findChildByType(node, "ArgumentList");
      const args = this.evaluateArgumentList(argListNode, scope);
      const r = Number(
        args.positional[0] ?? args.named.get("r") ?? (args.named.has("d") ? Number(args.named.get("d")) / 2 : 1),
      );
      const fn = args.named.get("$fn") ?? scope.getVar("$fn") ?? 16;

      let paramName: string | undefined;
      if (argListNode) {
        const rArg =
          ScadPatcher.findArgumentByName(argListNode, "r") ??
          ScadPatcher.findArgumentByName(argListNode, "d") ??
          ScadPatcher.findArgumentByNameOrPos(argListNode, "r", 0);
        paramName = this.extractSlotVariable(rArg ? ScadPatcher.findArgumentExpression(rArg) : null);
      }

      const startOffset = node.startIndex ?? node.startOffset;
      const endOffset = node.endIndex ?? node.endOffset;
      const sourceMeta: SolidSourceMetadata = {
        parameterName: paramName,
        dimensionParams: paramName ? [paramName, paramName, paramName] : undefined,
        dimensions: [r, r, r],
        startOffset,
        endOffset,
        primitiveStartOffset: startOffset,
        primitiveEndOffset: endOffset,
      };

      return sphere({
        radius: r,
        widthSegments: Math.max(8, Number(fn)),
        heightSegments: Math.max(6, Math.floor(Number(fn) / 2)),
        sourceMetadata: sourceMeta,
      });
    }

    if (type === "PolyhedronPrimitive") {
      const argListNode = this.findChildByType(node, "ArgumentList");
      const args = this.evaluateArgumentList(argListNode, scope);
      const rawPoints = args.positional[0] ?? args.named.get("points") ?? [];
      const rawFaces = args.positional[1] ?? args.named.get("faces") ?? args.named.get("triangles") ?? [];

      const pts: Vec3[] = [];
      if (Array.isArray(rawPoints)) {
        for (const p of rawPoints) {
          if (Array.isArray(p) && p.length >= 3) {
            pts.push([Number(p[0] ?? 0), Number(p[1] ?? 0), Number(p[2] ?? 0)]);
          }
        }
      }
      const faces: number[][] = [];
      if (Array.isArray(rawFaces)) {
        for (const f of rawFaces) {
          if (Array.isArray(f) && f.length >= 3) {
            faces.push(f.map((idx) => Number(idx)));
          }
        }
      }

      const startOffset = node.startIndex ?? node.startOffset;
      const endOffset = node.endIndex ?? node.endOffset;
      return polyhedron({
        points: pts,
        faces,
        sourceMetadata: {
          startOffset,
          endOffset,
          primitiveStartOffset: startOffset,
          primitiveEndOffset: endOffset,
        },
      });
    }

    if (type === "PolygonPrimitive") {
      const args = this.evaluateArgumentList(this.findChildByType(node, "ArgumentList"), scope);
      const points = args.positional[0] ?? args.named.get("points") ?? [];
      const poly: [number, number][] = [];
      if (Array.isArray(points)) {
        for (const pt of points) {
          if (Array.isArray(pt) && pt.length >= 2) {
            poly.push([Number(pt[0] ?? 0), Number(pt[1] ?? 0)]);
          }
        }
      }
      if (poly.length < 3) {
        return null;
      }
      return linearExtrude(poly, 1.0);
    }

    if (type === "SquarePrimitive") {
      const args = this.evaluateArgumentList(this.findChildByType(node, "ArgumentList"), scope);
      const size = args.positional[0] ?? args.named.get("size") ?? [1, 1];
      const center = args.named.get("center") ?? false;
      const w = Array.isArray(size) ? Number(size[0] ?? 1) : Number(size);
      const h = Array.isArray(size) ? Number(size[1] ?? 1) : Number(size);
      const poly: [number, number][] = center
        ? [
            [-w / 2, -h / 2],
            [w / 2, -h / 2],
            [w / 2, h / 2],
            [-w / 2, h / 2],
          ]
        : [
            [0, 0],
            [w, 0],
            [w, h],
            [0, h],
          ];
      return linearExtrude(poly, 1.0);
    }

    if (type === "CirclePrimitive") {
      const args = this.evaluateArgumentList(this.findChildByType(node, "ArgumentList"), scope);
      const r = Number(
        args.named.get("r") ?? (args.named.has("d") ? Number(args.named.get("d")) / 2 : (args.positional[0] ?? 1)),
      );
      const fn = Math.max(8, Number(args.named.get("$fn") ?? scope.getVar("$fn") ?? 24));
      const poly: [number, number][] = [];
      for (let i = 0; i < fn; i++) {
        const th = (i / fn) * 2 * Math.PI;
        poly.push([r * Math.cos(th), r * Math.sin(th)]);
      }
      return linearExtrude(poly, 1.0);
    }

    if (type === "ModuleInstantiation") {
      const nameNode = this.findChildByType(node, "IDENTIFIER");
      if (!nameNode) return null;
      const modName = nameNode.text.trim();
      const argListNode = this.findChildByType(node, "ArgumentList");
      const args = this.evaluateArgumentList(argListNode, scope);

      // Evaluate any child statements attached to this module instantiation (`mod() { ... }`)
      const childStmt =
        externalChildStmt ??
        this.findChildByType(node, "Statement") ??
        this.findChildByType(node, "OperatorChildStatement") ??
        this.findChildByType(node, "BlockStatement");
      const evaluateAttachedChildren = (): Solid[] => {
        const instChildren: Solid[] = [];
        if (childStmt) {
          const unwrappedChild =
            childStmt.type === "Statement" || childStmt.type === "OperatorChildStatement"
              ? (childStmt.child(0) ?? childStmt)
              : childStmt;
          if (unwrappedChild.type === "BlockStatement") {
            let pendingMod: ScadModifierChar | null = null;
            for (let i = 0; i < unwrappedChild.childCount; i++) {
              const ch = unwrappedChild.child(i);
              if (!ch || ch.type === "{" || ch.type === "}") continue;
              const modChar = this.extractModifierChar(ch);
              if (modChar) {
                pendingMod = modChar;
                continue;
              }
              this.evaluateStatement(ch, scope, instChildren, pendingMod);
              pendingMod = null;
            }
          } else {
            this.evaluateStatement(childStmt, scope, instChildren);
          }
        }
        return instChildren;
      };

      // Built-in children() module inside user-defined modules
      if (modName === "children") {
        const childList = scope.getChildren();
        if (childList.length === 0) return null;
        if (args.positional.length > 0 && args.positional[0] !== undefined) {
          const rawIdx = args.positional[0];
          if (Array.isArray(rawIdx)) {
            const selected = rawIdx.map((idx) => childList[Number(idx)]).filter((s): s is Solid => s !== undefined);
            if (selected.length === 0) return null;
            let acc = selected[0]!;
            for (let i = 1; i < selected.length; i++) acc = union(acc, selected[i]!);
            return acc;
          }
          return childList[Number(rawIdx)] ?? null;
        }
        if (childList.length === 1) return childList[0]!;
        let acc = childList[0]!;
        for (let i = 1; i < childList.length; i++) {
          acc = union(acc, childList[i]!);
        }
        return acc;
      }

      if (modName === "echo") {
        return null;
      }

      if (modName === "assert") {
        if (!args.positional[0]) {
          throw new Error(String(args.positional[1] ?? "OpenSCAD assert() failed"));
        }
        const attached = evaluateAttachedChildren();
        if (attached.length === 0) return null;
        let acc = attached[0]!;
        for (let i = 1; i < attached.length; i++) acc = union(acc, attached[i]!);
        return acc;
      }

      if (modName === "render") {
        const attached = evaluateAttachedChildren();
        if (attached.length === 0) return null;
        let acc = attached[0]!;
        for (let i = 1; i < attached.length; i++) acc = union(acc, attached[i]!);
        return acc;
      }

      if (modName === "resize") {
        const attached = evaluateAttachedChildren();
        if (attached.length === 0) return null;
        let acc = attached[0]!;
        for (let i = 1; i < attached.length; i++) acc = union(acc, attached[i]!);
        return this.applyResize(acc, args);
      }

      if (modName === "projection") {
        const attached = evaluateAttachedChildren();
        if (attached.length === 0) return null;
        let acc = attached[0]!;
        for (let i = 1; i < attached.length; i++) acc = union(acc, attached[i]!);
        const cut = Boolean(args.positional[0] ?? args.named.get("cut") ?? false);
        return projectSolidToZ0(acc, cut);
      }

      if (modName === "text") {
        const txt = String(args.positional[0] ?? args.named.get("text") ?? "");
        if (!txt) return null;
        const size = Math.max(0.5, Number(args.positional[1] ?? args.named.get("size") ?? 10));
        const halign = String(args.named.get("halign") ?? "left");
        const valign = String(args.named.get("valign") ?? "baseline");
        const spacing = Number(args.named.get("spacing") ?? 1);
        const direction = String(args.named.get("direction") ?? "ltr");
        return buildVectorTextSolid(txt, size, halign, valign, Number.isFinite(spacing) ? spacing : 1, direction);
      }

      if (modName === "torus") {
        const R = Number(args.positional[0] ?? args.named.get("R") ?? args.named.get("majorRadius") ?? 10);
        const r = Number(args.positional[1] ?? args.named.get("r") ?? args.named.get("minorRadius") ?? 2);
        return torus({ major: R, minor: r });
      }

      if (modName === "import") {
        const file = String(args.positional[0] ?? args.named.get("file") ?? "").trim();
        const fileContent = this.resolveExternalFileContent(file);
        if (!fileContent) return null;
        const center = Boolean(args.named.get("center") ?? false);
        const scaleFactor = Number(args.named.get("scale") ?? 1);
        const ext = file.split(".").pop()?.toLowerCase() ?? "";
        const fn = Math.max(8, Number(args.named.get("$fn") ?? scope.getVar("$fn") ?? 24));
        if (ext === "stl" || (ext === "" && /^\s*solid\b/i.test(fileContent))) {
          return loadedMeshToSolid(parseStlMesh(fileContent), center, scaleFactor);
        }
        if (ext === "obj" || (ext === "" && /^\s*(?:v|vn|f)\s+/m.test(fileContent))) {
          return loadedMeshToSolid(parseObjMesh(fileContent), center, scaleFactor);
        }
        if (ext === "svg" || fileContent.trimStart().startsWith("<")) {
          const svgSolid = importSvgToSolid(fileContent, center, fn);
          if (svgSolid && Number.isFinite(scaleFactor) && scaleFactor > 0 && scaleFactor !== 1) {
            return scale(svgSolid, [scaleFactor, scaleFactor, 1]);
          }
          return svgSolid;
        }
        return null;
      }

      if (modName === "surface") {
        const file = String(args.positional[0] ?? args.named.get("file") ?? "").trim();
        const fileContent = this.resolveExternalFileContent(file);
        if (!fileContent) return null;
        const center = Boolean(args.positional[1] ?? args.named.get("center") ?? false);
        const invert = Boolean(args.positional[2] ?? args.named.get("invert") ?? false);
        return buildSurfaceSolid(fileContent, center, invert);
      }

      const modDef = scope.getModule(modName);
      if (!modDef) return null;
      if (this.callDepth >= ScadEvaluator.MAX_CALL_DEPTH) {
        return null;
      }

      const instChildren = evaluateAttachedChildren();

      const modScope = new Scope(modDef.scope);
      modScope.childrenSolids = instChildren;
      modScope.setVar("$children", instChildren.length);
      for (let i = 0; i < modDef.params.length; i++) {
        const pName = modDef.params[i]!;
        let val = args.positional[i];
        if (val === undefined && args.named.has(pName)) val = args.named.get(pName);
        if (val === undefined && modDef.defaults.has(pName)) val = modDef.defaults.get(pName);
        const defExpr = modDef.defaultExprs?.get(pName);
        if (val === undefined && defExpr) {
          val = this.evaluateExpression(defExpr, modScope);
        }
        modScope.setVar(pName, val);
      }
      // Also allow special variables like $fn passed as named arguments to module calls
      for (const [k, v] of args.named.entries()) {
        if (k.startsWith("$") || !modDef.params.includes(k)) {
          modScope.setVar(k, v);
        }
      }

      const modSolids: Solid[] = [];
      this.callDepth++;
      try {
        this.evaluateStatement(modDef.bodyNode, modScope, modSolids);
      } finally {
        this.callDepth--;
      }
      if (modSolids.length === 0) return null;
      if (modSolids.length === 1) {
        const single = modSolids[0]!;
        return Object.freeze({ ...single, name: modName }) as Solid;
      }

      let acc = modSolids[0]!;
      for (let i = 1; i < modSolids.length; i++) {
        acc = union(acc, modSolids[i]!);
      }
      return Object.freeze({ ...acc, name: modName }) as Solid;
    }

    return null;
  }

  // ── Expressions ──────────────────────────────────────────────────────────

  private isExpressionChild(c: ScadCstNode | null | undefined): c is ScadCstNode {
    if (!c) return false;
    const t = c.type;
    if (t === "[" || t === "]" || t === "(" || t === ")" || t === "," || t === ":" || t === "?" || t === ";") {
      return false;
    }
    const txt = c.text.trim();
    if (
      c.childCount === 0 &&
      (txt === "[" || txt === "]" || txt === "(" || txt === ")" || txt === "," || txt === ":" || txt === "?")
    ) {
      return false;
    }
    return true;
  }

  /**
   * Evaluates an OpenSCAD expression CST node (literals, vectors, ranges, arithmetic, conditionals,
   * built-in math/vector/string functions, and user-defined function calls) within `scope`.
   */
  public evaluateExpression(exprNode: ScadCstNode, scope: Scope): ScadValue {
    const type = exprNode.type;

    if (type === "Expression" || type === "PrimaryExpression") {
      if (exprNode.childCount === 0) {
        const text = exprNode.text.trim();
        if (/^[+-]?[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?$/.test(text)) {
          return parseFloat(text);
        }
        if (text === "true") return true;
        if (text === "false") return false;
        if (text === "undef") return undefined;
        return scope.getVar(text);
      }
      const inner = exprNode.child(0);
      return inner ? this.evaluateExpression(inner, scope) : undefined;
    }

    if (type === "NUMBER") {
      return parseFloat(exprNode.text);
    }

    if (type === "STRING") {
      const raw = exprNode.text;
      return raw.slice(1, -1).replace(/\\"/g, '"');
    }

    if (type === "BOOLEAN") {
      return exprNode.text === "true";
    }

    if (type === "UNDEF") {
      return undefined;
    }

    if (type === "IDENTIFIER") {
      const name = exprNode.text.trim();
      return scope.getVar(name);
    }

    if (type === "LetExpression") {
      const letScope = new Scope(scope);
      const argList = this.findChildByType(exprNode, "ArgumentList");
      if (argList) {
        for (let i = 0; i < argList.childCount; i++) {
          const arg = argList.child(i);
          if (!arg || arg.type !== "Argument") continue;
          const nameNode = this.findChildByType(arg, "IDENTIFIER");
          const valNode = this.findChildByType(arg, "Expression");
          if (nameNode && valNode) {
            letScope.setVar(nameNode.text.trim(), this.evaluateExpression(valNode, letScope));
          }
        }
      }
      let bodyExpr: ScadCstNode | null = null;
      for (let i = exprNode.childCount - 1; i >= 0; i--) {
        const c = exprNode.child(i);
        if (c && (c.type === "Expression" || c.type.endsWith("Expression"))) {
          bodyExpr = c;
          break;
        }
      }
      return bodyExpr ? this.evaluateExpression(bodyExpr, letScope) : undefined;
    }

    if (type === "ListComprehension") {
      const varNode = this.findChildByType(exprNode, "IDENTIFIER");
      const exprChildren: ScadCstNode[] = [];
      let hasIfToken = false;
      for (let i = 0; i < exprNode.childCount; i++) {
        const c = exprNode.child(i);
        if (!c) continue;
        if (c.type === "if" || (c.childCount === 0 && c.text.trim() === "if")) {
          hasIfToken = true;
        } else if (c.type === "Expression" || c.type.endsWith("Expression")) {
          exprChildren.push(c);
        }
      }
      const rangeNode = exprChildren[0];
      const condNode = exprChildren.length >= 3 ? (hasIfToken ? exprChildren[1] : exprChildren[2]) : undefined;
      const bodyNode = exprChildren.length >= 3 ? (hasIfToken ? exprChildren[2] : exprChildren[1]) : exprChildren[1];
      if (!varNode || !rangeNode || !bodyNode) return [];
      const rangeVal = this.evaluateExpression(rangeNode, scope);
      if (!Array.isArray(rangeVal)) return [];
      const compScope = new Scope(scope);
      const out: ScadValue[] = [];
      for (const item of rangeVal) {
        compScope.setVar(varNode.text.trim(), item);
        if (condNode && !this.evaluateExpression(condNode, compScope)) continue;
        out.push(this.evaluateExpression(bodyNode, compScope));
      }
      return out;
    }

    if (type === "VectorLiteral") {
      const elements: ScadValue[] = [];
      for (let i = 0; i < exprNode.childCount; i++) {
        const c = exprNode.child(i);
        if (this.isExpressionChild(c)) {
          if (c.type === "ListComprehension") {
            const compVals = this.evaluateExpression(c, scope);
            if (Array.isArray(compVals)) elements.push(...compVals);
          } else {
            elements.push(this.evaluateExpression(c, scope));
          }
        }
      }
      return elements;
    }

    if (type === "RangeLiteral") {
      const exprs: ScadValue[] = [];
      for (let i = 0; i < exprNode.childCount; i++) {
        const c = exprNode.child(i);
        if (this.isExpressionChild(c)) {
          exprs.push(this.evaluateExpression(c, scope));
        }
      }
      const start = Number(exprs[0] ?? 0);
      let step = 1;
      let end = start;
      if (exprs.length === 2) {
        end = Number(exprs[1]);
        if (end < start) step = -1;
      } else if (exprs.length >= 3) {
        step = Number(exprs[1]);
        end = Number(exprs[2]);
      }
      const result: number[] = [];
      const maxElements = ScadEvaluator.MAX_RANGE_ELEMENTS;
      const tooLarge = (): never => {
        throw new RangeError(`OpenSCAD range [${start}:${step}:${end}] exceeds ${maxElements} elements.`);
      };
      if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(step)) return result;
      if (step > 0) {
        for (let v = start; v <= end + 1e-9; v += step) {
          if (result.length >= maxElements) tooLarge();
          result.push(Math.abs(v - Math.round(v)) < 1e-9 ? Math.round(v) : v);
        }
      } else if (step < 0) {
        for (let v = start; v >= end - 1e-9; v += step) {
          if (result.length >= maxElements) tooLarge();
          result.push(Math.abs(v - Math.round(v)) < 1e-9 ? Math.round(v) : v);
        }
      }
      return result;
    }

    if (type === "BinaryExpression") {
      const exprs: ScadValue[] = [];
      let op = "";
      for (let i = 0; i < exprNode.childCount; i++) {
        const c = exprNode.child(i);
        if (!c) continue;
        const trimmed = c.text.trim();
        if (c.childCount === 0 && /^(\+|-|\*|\/|%|\^|==|!=|<|<=|>|>=|&&|\|\|)$/.test(trimmed)) {
          op = trimmed;
        } else if (this.isExpressionChild(c)) {
          exprs.push(this.evaluateExpression(c, scope));
        }
      }
      const left = exprs[0];
      const right = exprs[1];

      // Vector arithmetic support
      if (Array.isArray(left) && Array.isArray(right) && left.length === right.length) {
        if (op === "+") return left.map((v, i) => Number(v) + Number(right[i]));
        if (op === "-") return left.map((v, i) => Number(v) - Number(right[i]));
        if (op === "*") return left.map((v, i) => Number(v) * Number(right[i]));
        if (op === "/") return left.map((v, i) => Number(v) / Number(right[i]));
      }
      if (Array.isArray(left) && typeof right === "number") {
        if (op === "*") return left.map((v) => Number(v) * right);
        if (op === "/") return left.map((v) => Number(v) / right);
        if (op === "+") return left.map((v) => Number(v) + right);
        if (op === "-") return left.map((v) => Number(v) - right);
      }
      if (typeof left === "number" && Array.isArray(right)) {
        if (op === "*") return right.map((v) => left * Number(v));
      }

      const lNum = Number(left);
      const rNum = Number(right);

      switch (op) {
        case "+":
          return typeof left === "string" || typeof right === "string" ? `${left ?? ""}${right ?? ""}` : lNum + rNum;
        case "-":
          return lNum - rNum;
        case "*":
          return lNum * rNum;
        case "/":
          return rNum !== 0 ? lNum / rNum : 0;
        case "%":
          return lNum % rNum;
        case "^":
          return Math.pow(lNum, rNum);
        case "==":
          return left === right;
        case "!=":
          return left !== right;
        case "<":
          return lNum < rNum;
        case "<=":
          return lNum <= rNum;
        case ">":
          return lNum > rNum;
        case ">=":
          return lNum >= rNum;
        case "&&":
          return Boolean(left && right);
        case "||":
          return Boolean(left || right);
        default:
          return left;
      }
    }

    if (type === "UnaryExpression") {
      const op = exprNode.child(0)?.text.trim() ?? "";
      const valNode = this.findChildByType(exprNode, "Expression") ?? exprNode.child(1);
      const val = valNode ? this.evaluateExpression(valNode, scope) : 0;
      if (op === "!") return !val;
      if (op === "-") return Array.isArray(val) ? val.map((v) => -Number(v)) : -Number(val);
      if (op === "+") return Array.isArray(val) ? val.map((v) => Number(v)) : Number(val);
      return val;
    }

    if (type === "ConditionalExpression" || type === "TernaryExpression") {
      const exprs: ScadCstNode[] = [];
      for (let i = 0; i < exprNode.childCount; i++) {
        const c = exprNode.child(i);
        if (this.isExpressionChild(c)) {
          exprs.push(c);
        }
      }
      const cond = exprs[0] ? this.evaluateExpression(exprs[0], scope) : false;
      if (cond && exprs[1]) return this.evaluateExpression(exprs[1], scope);
      if (!cond && exprs[2]) return this.evaluateExpression(exprs[2], scope);
      return undefined;
    }

    if (type === "PostfixExpression") {
      const first = exprNode.child(0);
      if (!first) return undefined;

      const second = exprNode.child(1);
      if (second?.text === "[") {
        const target = this.evaluateExpression(first, scope);
        const idxNode = this.findChildByType(exprNode, "Expression") ?? exprNode.child(2);
        const idx = idxNode ? this.evaluateExpression(idxNode, scope) : 0;
        if (Array.isArray(target)) return target[Number(idx)];
        if (typeof target === "string") return target[Number(idx)];
        return undefined;
      }

      if (second?.text === ".") {
        const target = this.evaluateExpression(first, scope);
        const prop = exprNode.child(2)?.text.trim();
        if (Array.isArray(target)) {
          if (prop === "x") return target[0];
          if (prop === "y") return target[1];
          if (prop === "z") return target[2];
        }
        return undefined;
      }

      if (second?.text === "(") {
        const funcName = first.text.trim();
        const argListNode = this.findChildByType(exprNode, "ArgumentList");
        const args = this.evaluateArgumentList(argListNode, scope);

        // Built-in math functions (degrees for trig)
        const rad = (d: number) => (d * Math.PI) / 180;
        const deg = (r: number) => (r * 180) / Math.PI;
        const x = args.positional[0];
        const xNum = Number(x);
        const yNum = Number(args.positional[1]);
        const posNums = args.positional.map((v) => Number(v));

        switch (funcName) {
          case "sin":
            return Math.sin(rad(xNum));
          case "cos":
            return Math.cos(rad(xNum));
          case "tan":
            return Math.tan(rad(xNum));
          case "asin":
            return deg(Math.asin(xNum));
          case "acos":
            return deg(Math.acos(xNum));
          case "atan":
            return deg(Math.atan(xNum));
          case "atan2":
            return deg(Math.atan2(xNum, yNum));
          case "sqrt":
            return Math.sqrt(xNum);
          case "pow":
            return Math.pow(xNum, yNum);
          case "abs":
            return Math.abs(xNum);
          case "min":
            return Math.min(...posNums);
          case "max":
            return Math.max(...posNums);
          case "floor":
            return Math.floor(xNum);
          case "ceil":
            return Math.ceil(xNum);
          case "round":
            return Math.round(xNum);
          case "ln":
            return Math.log(xNum);
          case "log":
            return Math.log10(xNum);
          case "exp":
            return Math.exp(xNum);
          case "sign":
            return Math.sign(xNum);
          case "len":
            return Array.isArray(x) || typeof x === "string" ? x.length : 0;
          case "norm":
            return Array.isArray(x) ? Math.hypot(...x.map((v: ScadValue) => Number(v) || 0)) : Math.abs(Number(x) || 0);
          case "cross": {
            const b = args.positional[1];
            if (Array.isArray(x) && Array.isArray(b)) {
              if (x.length === 3 && b.length === 3) {
                return [
                  Number(x[1]) * Number(b[2]) - Number(x[2]) * Number(b[1]),
                  Number(x[2]) * Number(b[0]) - Number(x[0]) * Number(b[2]),
                  Number(x[0]) * Number(b[1]) - Number(x[1]) * Number(b[0]),
                ];
              }
              if (x.length === 2 && b.length === 2) {
                return Number(x[0]) * Number(b[1]) - Number(x[1]) * Number(b[0]);
              }
            }
            return [0, 0, 0];
          }
          case "concat": {
            const out: ScadValue[] = [];
            for (const item of args.positional) {
              if (Array.isArray(item)) out.push(...item);
              else if (item !== undefined) out.push(item);
            }
            return out;
          }
          case "lookup": {
            const key = Number(x);
            const table = args.positional[1];
            if (!Array.isArray(table) || table.length === 0) return 0;
            const sorted = [...table]
              .filter((row): row is ScadValue[] => Array.isArray(row) && row.length >= 2)
              .sort((a, b) => Number(a[0]) - Number(b[0]));
            if (sorted.length === 0) return 0;
            const firstRow = sorted[0]!;
            const lastRow = sorted[sorted.length - 1]!;
            if (key <= Number(firstRow[0])) return Number(firstRow[1]);
            if (key >= Number(lastRow[0])) return Number(lastRow[1]);
            for (let i = 0; i < sorted.length - 1; i++) {
              const r0 = sorted[i]!;
              const r1 = sorted[i + 1]!;
              const x0 = Number(r0[0]);
              const y0 = Number(r0[1]);
              const x1 = Number(r1[0]);
              const y1 = Number(r1[1]);
              if (key >= x0 && key <= x1) {
                if (x1 === x0) return y0;
                return y0 + ((key - x0) / (x1 - x0)) * (y1 - y0);
              }
            }
            return 0;
          }
          case "str":
            return args.positional.map((v) => (v === undefined ? "undef" : String(v))).join("");
          case "chr":
            return args.positional
              .flat()
              .map((code) => String.fromCharCode(Number(code) || 0))
              .join("");
          case "ord":
            return typeof x === "string" && x.length > 0 ? x.charCodeAt(0) : undefined;
          case "search": {
            const matchVal = x;
            const target = args.positional[1];
            if (typeof matchVal === "string" && typeof target === "string") {
              const idx = target.indexOf(matchVal);
              return idx >= 0 ? [idx] : [];
            }
            if (Array.isArray(target)) {
              const indices: number[] = [];
              for (let i = 0; i < target.length; i++) {
                const elem = target[i];
                if (elem === matchVal || (Array.isArray(elem) && elem[0] === matchVal)) {
                  indices.push(i);
                  break;
                }
              }
              return indices;
            }
            return [];
          }
          case "version":
            return [2024, 1, 0];
          case "version_num":
            return 20240100;
          case "is_undef":
            return x === undefined;
          case "is_bool":
            return typeof x === "boolean";
          case "is_num":
            return typeof x === "number" && !Number.isNaN(x);
          case "is_string":
            return typeof x === "string";
          case "is_list":
            return Array.isArray(x);
          case "is_function":
            return typeof x === "function";
          case "rands": {
            const minVal = Number(x) || 0;
            const maxVal = Number(args.positional[1]) || 1;
            const count = Math.max(0, Math.floor(Number(args.positional[2]) || 0));
            let seed = Number(args.positional[3] ?? 12345) || 12345;
            const out: number[] = [];
            for (let i = 0; i < count; i++) {
              seed = (seed * 1664525 + 1013904223) >>> 0;
              const u = seed / 0xffffffff;
              out.push(minVal + u * (maxVal - minVal));
            }
            return out;
          }
        }

        const userFunc = scope.getFunc(funcName);
        if (userFunc) {
          if (this.callDepth >= ScadEvaluator.MAX_CALL_DEPTH) {
            return undefined;
          }
          const fnScope = new Scope(userFunc.scope);
          for (let i = 0; i < userFunc.params.length; i++) {
            const p = userFunc.params[i]!;
            let v = args.positional[i];
            if (v === undefined && args.named.has(p)) v = args.named.get(p);
            if (v === undefined && userFunc.defaults.has(p)) v = userFunc.defaults.get(p);
            const defExpr = userFunc.defaultExprs?.get(p);
            if (v === undefined && defExpr) {
              v = this.evaluateExpression(defExpr, fnScope);
            }
            fnScope.setVar(p, v);
          }
          this.callDepth++;
          try {
            return this.evaluateExpression(userFunc.bodyNode, fnScope);
          } finally {
            this.callDepth--;
          }
        }
      }
    }

    if (type === "ParenthesizedExpression") {
      const inner = this.findChildByType(exprNode, "Expression");
      return inner ? this.evaluateExpression(inner, scope) : undefined;
    }

    return undefined;
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  /**
   * Evaluates an `ArgumentList` CST node into positional values and named `key = value` bindings.
   */
  private evaluateArgumentList(
    argListNode: ScadCstNode | null | undefined,
    scope: Scope,
  ): { positional: ScadValue[]; named: Map<string, ScadValue> } {
    const positional: ScadValue[] = [];
    const named = new Map<string, ScadValue>();
    if (!argListNode) return { positional, named };

    for (let i = 0; i < argListNode.childCount; i++) {
      const arg = argListNode.child(i);
      if (!arg || arg.type !== "Argument") continue;

      const nameNode = this.findChildByType(arg, "IDENTIFIER");
      const exprNode = this.findChildByType(arg, "Expression") ?? this.findChildByType(arg, "PrimaryExpression");
      if (nameNode && exprNode && arg.childCount >= 3 && arg.child(1)?.text === "=") {
        named.set(nameNode.text.trim(), this.evaluateExpression(exprNode, scope));
      } else if (exprNode) {
        positional.push(this.evaluateExpression(exprNode, scope));
      }
    }

    return { positional, named };
  }

  /**
   * Parses a `ParameterList` CST node into ordered parameter names and evaluated default values.
   */
  private parseParameters(
    paramListNode: ScadCstNode | null | undefined,
    scope: Scope,
  ): { params: string[]; defaults: Map<string, ScadValue>; defaultExprs: Map<string, ScadCstNode> } {
    const params: string[] = [];
    const defaults = new Map<string, ScadValue>();
    const defaultExprs = new Map<string, ScadCstNode>();
    if (!paramListNode) return { params, defaults, defaultExprs };

    for (let i = 0; i < paramListNode.childCount; i++) {
      const p = paramListNode.child(i);
      if (!p || p.type !== "Parameter") continue;

      const nameNode = this.findChildByType(p, "IDENTIFIER");
      const defNode = this.findChildByType(p, "Expression");
      if (nameNode) {
        const name = nameNode.text.trim();
        params.push(name);
        if (defNode) {
          defaultExprs.set(name, defNode);
          const evaluated = this.evaluateExpression(defNode, scope);
          if (evaluated !== undefined) {
            defaults.set(name, evaluated);
          }
        }
      }
    }

    return { params, defaults, defaultExprs };
  }

  /**
   * Finds the first direct child node matching `targetType`, utilizing WASM linear-memory
   * pointer traversal when uncached to avoid allocating sibling CST node wrappers.
   */
  private findChildByType(node: ScadCstNode | null | undefined, targetType: string): ScadCstNode | null {
    if (!node) return null;
    if (
      typeof node.ptr === "number" &&
      node.ptr > 0 &&
      node.tree?.mem32 &&
      node.tree?.facade?.syntaxNames &&
      !(node as unknown as { _cachedChildren?: unknown })._cachedChildren
    ) {
      const mem32: Uint32Array = node.tree.mem32;
      const maxBytePtr = mem32.length * 4;
      if (node.ptr + 12 > maxBytePtr) return null;
      const syntaxNames: string[] = node.tree.facade.syntaxNames;
      type ScadCstNodeConstructor = new (
        tree: ScadCstTree,
        ptr: number,
        startOffset: number,
        parent: ScadCstNode | null,
        pad: number,
        len: number,
        typeId: number,
        fieldId: number,
      ) => ScadCstNode;
      const NodeCtor = node.constructor as unknown as ScadCstNodeConstructor;

      const ptrStack: number[] = [];
      const offsetStack: number[] = [];
      const visited = new Set<number>([node.ptr]);
      const rootIsLeaf = ((mem32[node.ptr >>> 2]! >>> 16) & 8192) !== 0;
      let curPtr = rootIsLeaf ? 0 : mem32[(node.ptr + 12) >>> 2]!;
      let curOff = (node._startOffset ?? 0) + (node._cachedPad ?? 0);

      while (true) {
        if (curPtr !== 0 && curPtr + 12 <= maxBytePtr && !visited.has(curPtr)) {
          visited.add(curPtr);
          const tf = mem32[curPtr >>> 2]!;
          const tid = tf & 0xffff;
          const tName = syntaxNames[tid] || "";
          const flags = tf >>> 16;
          const isLeaf = (flags & 8192) !== 0;
          const w1 = mem32[(curPtr + 4) >>> 2]!;
          const len = isLeaf ? w1 & 0xfff : w1;
          const pad = isLeaf ? (w1 >>> 12) & 0xfff : mem32[(curPtr + 8) >>> 2]!;
          const isInv = (flags & 4) !== 0;

          const nextPtr = isLeaf ? mem32[(curPtr + 8) >>> 2]! : mem32[(curPtr + 16) >>> 2]!;
          const nextOff = curOff + pad + len;

          if (tName.startsWith("_") || isInv) {
            if (nextPtr !== 0 && nextPtr + 12 <= maxBytePtr && !visited.has(nextPtr)) {
              ptrStack.push(nextPtr);
              offsetStack.push(nextOff);
            }
            curPtr = isLeaf ? 0 : mem32[(curPtr + 12) >>> 2]!;
            curOff = curOff + pad;
            continue;
          } else if (tName === targetType) {
            return new NodeCtor(node.tree, curPtr, curOff, node, pad, len, tid, -1);
          }

          curOff = nextOff;
          curPtr = nextPtr;
        } else {
          if (ptrStack.length === 0) break;
          curPtr = ptrStack.pop()!;
          curOff = offsetStack.pop()!;
        }
      }
      return null;
    }

    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c && c.type === targetType) return c;
    }
    return null;
  }
}

// ── Synchronous OpenSCAD Parser & High-Level Evaluator ───────────────────────

interface ScadToken {
  type: "ident" | "number" | "string" | "op" | "punct" | "directive" | "eof";
  text: string;
  start: number;
  end: number;
}

class SyntheticScadCstNode implements ScadCstNode {
  public type: string;
  public text: string;
  public startIndex: number;
  public endIndex: number;
  public startOffset: number;
  public endOffset: number;
  public children: ScadCstNode[];

  constructor(type: string, text: string, children: ScadCstNode[] = [], start = 0, end = text.length) {
    this.type = type;
    this.text = text;
    this.children = children;
    this.startIndex = start;
    this.endIndex = end;
    this.startOffset = start;
    this.endOffset = end;
  }

  get childCount(): number {
    return this.children.length;
  }

  child(index: number): ScadCstNode | null {
    return this.children[index] ?? null;
  }
}

function tokenizeScad(source: string): ScadToken[] {
  const tokens: ScadToken[] = [];
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    // include <...> or use <...> directive
    if (
      (source.startsWith("include", i) && /[ \t<]/.test(source[i + 7] ?? "")) ||
      (source.startsWith("use", i) && /[ \t<]/.test(source[i + 3] ?? ""))
    ) {
      const kwLen = source.startsWith("include", i) ? 7 : 3;
      let j = i + kwLen;
      while (j < n && (source[j] === " " || source[j] === "\t")) j++;
      if (source[j] === "<") {
        const closeAngle = source.indexOf(">", j + 1);
        if (closeAngle !== -1) {
          tokens.push({
            type: "directive",
            text: source.slice(i, closeAngle + 1),
            start: i,
            end: closeAngle + 1,
          });
          i = closeAngle + 1;
          continue;
        }
      }
    }
    // Modifiers (!, #, %, *) before statements — treat ! as op when in expression, or skip modifier prefix if needed
    // String literal
    if (ch === '"') {
      const start = i;
      i++;
      while (i < n && source[i] !== '"') {
        if (source[i] === "\\") i++;
        i++;
      }
      if (i < n) i++;
      tokens.push({ type: "string", text: source.slice(start, i), start, end: i });
      continue;
    }
    // Number literal
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
      const start = i;
      while (i < n && /[0-9]/.test(source[i]!)) i++;
      if (i < n && source[i] === "." && source[i + 1] !== ".") {
        i++;
        while (i < n && /[0-9]/.test(source[i]!)) i++;
      }
      if (i < n && (source[i] === "e" || source[i] === "E")) {
        i++;
        if (i < n && (source[i] === "+" || source[i] === "-")) i++;
        while (i < n && /[0-9]/.test(source[i]!)) i++;
      }
      tokens.push({ type: "number", text: source.slice(start, i), start, end: i });
      continue;
    }
    // Identifier or $special
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(source[i]!)) i++;
      tokens.push({ type: "ident", text: source.slice(start, i), start, end: i });
      continue;
    }
    // Two-character operators
    const two = source.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "&&" || two === "||") {
      tokens.push({ type: "op", text: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }
    // Single-character operators (including OpenSCAD modifiers *, !, #, %)
    if ("+-*/%^<>!?=#".includes(ch)) {
      tokens.push({ type: "op", text: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    // Punctuation
    if ("(){}[],:;.".includes(ch)) {
      tokens.push({ type: "punct", text: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    // Skip visual modifiers like #, %
    i++;
  }

  tokens.push({ type: "eof", text: "", start: n, end: n });
  return tokens;
}

const PRIMITIVE_MAP: Record<string, string> = {
  cube: "CubePrimitive",
  cylinder: "CylinderPrimitive",
  sphere: "SpherePrimitive",
  polyhedron: "PolyhedronPrimitive",
  polygon: "PolygonPrimitive",
  circle: "CirclePrimitive",
  square: "SquarePrimitive",
};

const TRANSFORM_OPS = new Set(["translate", "rotate", "scale", "mirror", "multmatrix", "color", "offset"]);
const BOOLEAN_OPS = new Set(["union", "difference", "intersection", "hull", "minkowski"]);
const EXTRUDE_OPS = new Set(["linear_extrude", "rotate_extrude"]);

/**
 * Parses OpenSCAD source code synchronously into a CST tree compatible with `ScadEvaluator`.
 */
export function parseScadSource(source: string): ScadCstNode {
  const tokens = tokenizeScad(source);
  let pos = 0;

  const peek = (offset = 0): ScadToken => tokens[pos + offset] ?? tokens[tokens.length - 1]!;
  const next = (): ScadToken => {
    const tok = peek();
    if (pos < tokens.length - 1) pos++;
    return tok;
  };
  const matchText = (txt: string): boolean => {
    if (peek().text === txt) {
      next();
      return true;
    }
    return false;
  };

  const wrapExpr = (node: ScadCstNode): ScadCstNode => {
    if (node.type === "Expression") return node;
    return new SyntheticScadCstNode("Expression", node.text, [node], node.startIndex, node.endIndex);
  };

  function parseExpression(): ScadCstNode {
    const startTok = peek();
    if (startTok.type === "ident" && startTok.text === "let" && peek(1).text === "(") {
      next(); // 'let'
      next(); // '('
      const argList = parseArgumentList();
      matchText(")");
      const body = parseExpression();
      return wrapExpr(
        new SyntheticScadCstNode(
          "LetExpression",
          source.slice(startTok.start, body.endIndex),
          [argList, body],
          startTok.start,
          body.endIndex,
        ),
      );
    }
    const cond = parseLogicalOr();
    if (matchText("?")) {
      const thenBranch = parseExpression();
      matchText(":");
      const elseBranch = parseExpression();
      return wrapExpr(
        new SyntheticScadCstNode(
          "ConditionalExpression",
          source.slice(cond.startIndex ?? 0, elseBranch.endIndex ?? 0),
          [cond, new SyntheticScadCstNode("?", "?"), thenBranch, new SyntheticScadCstNode(":", ":"), elseBranch],
          cond.startIndex,
          elseBranch.endIndex,
        ),
      );
    }
    return wrapExpr(cond);
  }

  function parseLogicalOr(): ScadCstNode {
    let left = parseLogicalAnd();
    while (peek().text === "||") {
      const opTok = next();
      const right = parseLogicalAnd();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode("||", opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseLogicalAnd(): ScadCstNode {
    let left = parseEquality();
    while (peek().text === "&&") {
      const opTok = next();
      const right = parseEquality();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode("&&", opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseEquality(): ScadCstNode {
    let left = parseRelational();
    while (peek().text === "==" || peek().text === "!=") {
      const opTok = next();
      const right = parseRelational();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode(opTok.text, opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseRelational(): ScadCstNode {
    let left = parseAdditive();
    while (peek().text === "<" || peek().text === "<=" || peek().text === ">" || peek().text === ">=") {
      const opTok = next();
      const right = parseAdditive();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode(opTok.text, opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseAdditive(): ScadCstNode {
    let left = parseMultiplicative();
    while (peek().text === "+" || peek().text === "-") {
      const opTok = next();
      const right = parseMultiplicative();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode(opTok.text, opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseMultiplicative(): ScadCstNode {
    let left = parsePower();
    while (peek().text === "*" || peek().text === "/" || peek().text === "%") {
      const opTok = next();
      const right = parsePower();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode(opTok.text, opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parsePower(): ScadCstNode {
    const left = parseUnary();
    if (peek().text === "^") {
      const opTok = next();
      const right = parsePower();
      return new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode("^", opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseUnary(): ScadCstNode {
    if (peek().text === "-" || peek().text === "+" || peek().text === "!") {
      const opTok = next();
      const operand = parseUnary();
      return new SyntheticScadCstNode(
        "UnaryExpression",
        source.slice(opTok.start, operand.endIndex ?? opTok.end),
        [new SyntheticScadCstNode(opTok.text, opTok.text, [], opTok.start, opTok.end), wrapExpr(operand)],
        opTok.start,
        operand.endIndex,
      );
    }
    return parsePostfix();
  }

  function parsePostfix(): ScadCstNode {
    let expr = parsePrimary();
    while (true) {
      if (peek().text === "(") {
        const openTok = next();
        const argList = parseArgumentList();
        const closeTok = matchText(")") ? tokens[pos - 1]! : openTok;
        expr = new SyntheticScadCstNode(
          "PostfixExpression",
          source.slice(expr.startIndex ?? 0, closeTok.end),
          [expr, new SyntheticScadCstNode("(", "("), argList, new SyntheticScadCstNode(")", ")")],
          expr.startIndex,
          closeTok.end,
        );
      } else if (peek().text === "[") {
        const openTok = next();
        const idxExpr = parseExpression();
        const closeTok = matchText("]") ? tokens[pos - 1]! : openTok;
        expr = new SyntheticScadCstNode(
          "PostfixExpression",
          source.slice(expr.startIndex ?? 0, closeTok.end),
          [expr, new SyntheticScadCstNode("[", "["), wrapExpr(idxExpr), new SyntheticScadCstNode("]", "]")],
          expr.startIndex,
          closeTok.end,
        );
      } else if (peek().text === ".") {
        next();
        const propTok = next();
        expr = new SyntheticScadCstNode(
          "PostfixExpression",
          source.slice(expr.startIndex ?? 0, propTok.end),
          [
            expr,
            new SyntheticScadCstNode(".", "."),
            new SyntheticScadCstNode("IDENTIFIER", propTok.text, [], propTok.start, propTok.end),
          ],
          expr.startIndex,
          propTok.end,
        );
      } else {
        break;
      }
    }
    return expr;
  }

  function parsePrimary(): ScadCstNode {
    const tok = peek();
    if (tok.type === "number") {
      next();
      return new SyntheticScadCstNode("NUMBER", tok.text, [], tok.start, tok.end);
    }
    if (tok.type === "string") {
      next();
      return new SyntheticScadCstNode("STRING", tok.text, [], tok.start, tok.end);
    }
    if (tok.type === "ident") {
      next();
      if (tok.text === "true" || tok.text === "false") {
        return new SyntheticScadCstNode("BOOLEAN", tok.text, [], tok.start, tok.end);
      }
      if (tok.text === "undef") {
        return new SyntheticScadCstNode("UNDEF", tok.text, [], tok.start, tok.end);
      }
      return new SyntheticScadCstNode("IDENTIFIER", tok.text, [], tok.start, tok.end);
    }
    if (tok.text === "(") {
      const openTok = next();
      const inner = parseExpression();
      const closeTok = matchText(")") ? tokens[pos - 1]! : openTok;
      return new SyntheticScadCstNode(
        "ParenthesizedExpression",
        source.slice(openTok.start, closeTok.end),
        [new SyntheticScadCstNode("(", "("), wrapExpr(inner), new SyntheticScadCstNode(")", ")")],
        openTok.start,
        closeTok.end,
      );
    }
    if (tok.text === "[") {
      const openTok = next();
      if (matchText("]")) {
        const closeTok = tokens[pos - 1]!;
        return new SyntheticScadCstNode("VectorLiteral", "[]", [], openTok.start, closeTok.end);
      }
      // Check for list comprehension `[for (v = range) ...]`
      if (peek().text === "for") {
        next(); // 'for'
        matchText("(");
        const varTok = next();
        matchText("=");
        const rangeExpr = parseExpression();
        matchText(")");
        let condExpr: ScadCstNode | undefined;
        if (peek().text === "if") {
          next();
          matchText("(");
          condExpr = parseExpression();
          matchText(")");
        }
        const bodyExpr = parseExpression();
        const closeTok = matchText("]") ? tokens[pos - 1]! : openTok;
        const compChildren: ScadCstNode[] = [
          new SyntheticScadCstNode("IDENTIFIER", varTok.text, [], varTok.start, varTok.end),
          wrapExpr(rangeExpr),
          wrapExpr(bodyExpr),
        ];
        if (condExpr) compChildren.push(wrapExpr(condExpr));
        const compNode = new SyntheticScadCstNode(
          "ListComprehension",
          source.slice(openTok.start, closeTok.end),
          compChildren,
          openTok.start,
          closeTok.end,
        );
        return new SyntheticScadCstNode(
          "VectorLiteral",
          source.slice(openTok.start, closeTok.end),
          [compNode],
          openTok.start,
          closeTok.end,
        );
      }
      const firstExpr = parseExpression();
      if (matchText(":")) {
        const secondExpr = parseExpression();
        const rangeChildren: ScadCstNode[] = [
          new SyntheticScadCstNode("[", "["),
          wrapExpr(firstExpr),
          new SyntheticScadCstNode(":", ":"),
          wrapExpr(secondExpr),
        ];
        if (matchText(":")) {
          const thirdExpr = parseExpression();
          rangeChildren.push(new SyntheticScadCstNode(":", ":"), wrapExpr(thirdExpr));
        }
        const closeTok = matchText("]") ? tokens[pos - 1]! : openTok;
        rangeChildren.push(new SyntheticScadCstNode("]", "]"));
        return new SyntheticScadCstNode(
          "RangeLiteral",
          source.slice(openTok.start, closeTok.end),
          rangeChildren,
          openTok.start,
          closeTok.end,
        );
      }
      const vecChildren: ScadCstNode[] = [new SyntheticScadCstNode("[", "["), wrapExpr(firstExpr)];
      while (matchText(",")) {
        if (peek().text === "]") break;
        vecChildren.push(new SyntheticScadCstNode(",", ","));
        vecChildren.push(wrapExpr(parseExpression()));
      }
      const closeTok = matchText("]") ? tokens[pos - 1]! : openTok;
      vecChildren.push(new SyntheticScadCstNode("]", "]"));
      return new SyntheticScadCstNode(
        "VectorLiteral",
        source.slice(openTok.start, closeTok.end),
        vecChildren,
        openTok.start,
        closeTok.end,
      );
    }
    next();
    return new SyntheticScadCstNode("UNDEF", "undef", [], tok.start, tok.end);
  }

  function parseArgumentList(): ScadCstNode {
    const start = peek().start;
    const args: ScadCstNode[] = [];
    while (peek().type !== "eof" && peek().text !== ")") {
      const argStart = peek().start;
      if (peek().type === "ident" && peek(1).text === "=") {
        const nameTok = next();
        next(); // '='
        const valExpr = parseExpression();
        args.push(
          new SyntheticScadCstNode(
            "Argument",
            source.slice(argStart, valExpr.endIndex ?? nameTok.end),
            [
              new SyntheticScadCstNode("IDENTIFIER", nameTok.text, [], nameTok.start, nameTok.end),
              new SyntheticScadCstNode("=", "="),
              wrapExpr(valExpr),
            ],
            argStart,
            valExpr.endIndex,
          ),
        );
      } else {
        const valExpr = parseExpression();
        args.push(
          new SyntheticScadCstNode(
            "Argument",
            source.slice(argStart, valExpr.endIndex ?? argStart),
            [wrapExpr(valExpr)],
            argStart,
            valExpr.endIndex,
          ),
        );
      }
      if (!matchText(",")) break;
    }
    const end = peek().start;
    return new SyntheticScadCstNode("ArgumentList", source.slice(start, end), args, start, end);
  }

  function parseParameterList(): ScadCstNode {
    const start = peek().start;
    const params: ScadCstNode[] = [];
    while (peek().type !== "eof" && peek().text !== ")") {
      if (peek().type !== "ident") {
        next();
        continue;
      }
      const nameTok = next();
      const paramChildren: ScadCstNode[] = [
        new SyntheticScadCstNode("IDENTIFIER", nameTok.text, [], nameTok.start, nameTok.end),
      ];
      let endPos = nameTok.end;
      if (matchText("=")) {
        paramChildren.push(new SyntheticScadCstNode("=", "="));
        const defExpr = parseExpression();
        paramChildren.push(wrapExpr(defExpr));
        endPos = defExpr.endIndex ?? endPos;
      }
      params.push(
        new SyntheticScadCstNode(
          "Parameter",
          source.slice(nameTok.start, endPos),
          paramChildren,
          nameTok.start,
          endPos,
        ),
      );
      if (!matchText(",")) break;
    }
    const end = peek().start;
    return new SyntheticScadCstNode("ParameterList", source.slice(start, end), params, start, end);
  }

  function parseBlockStatement(): ScadCstNode {
    const openTok = next(); // '{'
    const children: ScadCstNode[] = [new SyntheticScadCstNode("{", "{", [], openTok.start, openTok.end)];
    while (peek().type !== "eof" && peek().text !== "}") {
      const stmt = parseStatement();
      if (stmt) children.push(stmt);
    }
    const closeTok = matchText("}") ? tokens[pos - 1]! : openTok;
    children.push(new SyntheticScadCstNode("}", "}", [], closeTok.start, closeTok.end));
    return new SyntheticScadCstNode(
      "BlockStatement",
      source.slice(openTok.start, closeTok.end),
      children,
      openTok.start,
      closeTok.end,
    );
  }

  function parseStatement(): ScadCstNode | null {
    while (matchText(";")) {
      // skip empty semicolons
    }
    const tok = peek();
    if (tok.type === "eof" || tok.text === "}") return null;

    // Preserve OpenSCAD suppress/root/debug/background modifiers (*, !, #, %) before statements
    if (tok.type === "op" && (tok.text === "*" || tok.text === "!" || tok.text === "#" || tok.text === "%")) {
      const modTok = next();
      const modNode = new SyntheticScadCstNode("Modifier", modTok.text, [], modTok.start, modTok.end);
      const innerStmt = parseStatement();
      if (!innerStmt) return null;
      const endPos = innerStmt.endIndex ?? modTok.end;
      return new SyntheticScadCstNode(
        "Statement",
        source.slice(modTok.start, endPos),
        [modNode, innerStmt],
        modTok.start,
        endPos,
      );
    }

    if (peek().type === "directive") {
      const dirTok = next();
      const stmtType = dirTok.text.startsWith("include") ? "IncludeStatement" : "UseStatement";
      const termType = dirTok.text.startsWith("include") ? "INCLUDE_DIRECTIVE" : "USE_DIRECTIVE";
      const dirNode = new SyntheticScadCstNode(
        stmtType,
        dirTok.text,
        [new SyntheticScadCstNode(termType, dirTok.text, [], dirTok.start, dirTok.end)],
        dirTok.start,
        dirTok.end,
      );
      return new SyntheticScadCstNode("Statement", dirTok.text, [dirNode], dirTok.start, dirTok.end);
    }

    if (peek().text === "{") {
      const blk = parseBlockStatement();
      return new SyntheticScadCstNode("Statement", blk.text, [blk], blk.startIndex, blk.endIndex);
    }

    // module declaration
    if (peek().type === "ident" && peek().text === "module") {
      const modStart = next().start;
      const nameTok = next();
      matchText("(");
      const paramList = parseParameterList();
      matchText(")");
      const body = parseStatement();
      const endPos = body?.endIndex ?? nameTok.end;
      const decl = new SyntheticScadCstNode(
        "ModuleDeclaration",
        source.slice(modStart, endPos),
        [
          new SyntheticScadCstNode("IDENTIFIER", nameTok.text, [], nameTok.start, nameTok.end),
          paramList,
          ...(body ? [body] : []),
        ],
        modStart,
        endPos,
      );
      return new SyntheticScadCstNode("Statement", decl.text, [decl], modStart, endPos);
    }

    // function declaration
    if (peek().type === "ident" && peek().text === "function") {
      const fnStart = next().start;
      const nameTok = next();
      matchText("(");
      const paramList = parseParameterList();
      matchText(")");
      matchText("=");
      const bodyExpr = parseExpression();
      matchText(";");
      const endPos = bodyExpr.endIndex ?? nameTok.end;
      const decl = new SyntheticScadCstNode(
        "FunctionDeclaration",
        source.slice(fnStart, endPos),
        [
          new SyntheticScadCstNode("IDENTIFIER", nameTok.text, [], nameTok.start, nameTok.end),
          paramList,
          wrapExpr(bodyExpr),
        ],
        fnStart,
        endPos,
      );
      return new SyntheticScadCstNode("Statement", decl.text, [decl], fnStart, endPos);
    }

    // if statement
    if (peek().type === "ident" && peek().text === "if") {
      const ifStart = next().start;
      matchText("(");
      const condExpr = parseExpression();
      matchText(")");
      const thenStmt = parseStatement();
      const children: ScadCstNode[] = [wrapExpr(condExpr)];
      if (thenStmt) children.push(thenStmt);
      let endPos = thenStmt?.endIndex ?? condExpr.endIndex ?? ifStart;
      if (peek().type === "ident" && peek().text === "else") {
        next();
        const elseStmt = parseStatement();
        if (elseStmt) {
          children.push(elseStmt);
          endPos = elseStmt.endIndex ?? endPos;
        }
      }
      const ifNode = new SyntheticScadCstNode("IfStatement", source.slice(ifStart, endPos), children, ifStart, endPos);
      return new SyntheticScadCstNode("Statement", ifNode.text, [ifNode], ifStart, endPos);
    }

    // for statement (supports single or comma-separated multiple loop variables)
    if (peek().type === "ident" && peek().text === "for") {
      const forStart = next().start;
      matchText("(");
      const bindings: { nameTok: ScadToken; rangeExpr: ScadCstNode }[] = [];
      while (peek().type !== "eof" && peek().text !== ")") {
        const vTok = next();
        matchText("=");
        const rExpr = parseExpression();
        bindings.push({ nameTok: vTok, rangeExpr: rExpr });
        if (!matchText(",")) break;
      }
      matchText(")");
      let bodyStmt = parseStatement();
      const endPos = bodyStmt?.endIndex ?? forStart;
      for (let b = bindings.length - 1; b >= 0; b--) {
        const { nameTok, rangeExpr } = bindings[b]!;
        const forNode = new SyntheticScadCstNode(
          "ForStatement",
          source.slice(forStart, endPos),
          [
            new SyntheticScadCstNode("IDENTIFIER", nameTok.text, [], nameTok.start, nameTok.end),
            wrapExpr(rangeExpr),
            ...(bodyStmt ? [bodyStmt] : []),
          ],
          forStart,
          endPos,
        );
        bodyStmt = new SyntheticScadCstNode("Statement", forNode.text, [forNode], forStart, endPos);
      }
      return bodyStmt;
    }

    // variable assignment (`name = expr;`)
    if (peek().type === "ident" && peek(1).text === "=") {
      const varTok = next();
      next(); // '='
      const valExpr = parseExpression();
      matchText(";");
      const endPos = valExpr.endIndex ?? varTok.end;
      const decl = new SyntheticScadCstNode(
        "VariableDeclaration",
        source.slice(varTok.start, endPos),
        [new SyntheticScadCstNode("IDENTIFIER", varTok.text, [], varTok.start, varTok.end), wrapExpr(valExpr)],
        varTok.start,
        endPos,
      );
      return new SyntheticScadCstNode("Statement", decl.text, [decl], varTok.start, endPos);
    }

    // Prefix operator or primitive/module call
    if (peek().type === "ident" && peek(1).text === "(") {
      const opTok = next();
      const opName = opTok.text;
      next(); // '('
      const argList = parseArgumentList();
      const closeParen = matchText(")") ? tokens[pos - 1]! : opTok;
      const callEnd = closeParen.end;
      const callText = source.slice(opTok.start, callEnd);

      // Check if prefix operator (TransformOp, BooleanOp, LinearExtrudeOp, TagPortOp)
      if (TRANSFORM_OPS.has(opName) || BOOLEAN_OPS.has(opName) || EXTRUDE_OPS.has(opName) || opName === "tag_port") {
        const opType = TRANSFORM_OPS.has(opName)
          ? "TransformOp"
          : BOOLEAN_OPS.has(opName)
            ? "BooleanOp"
            : EXTRUDE_OPS.has(opName)
              ? "LinearExtrudeOp"
              : "TagPortOp";
        const opNode = new SyntheticScadCstNode(opType, callText, [argList], opTok.start, callEnd);
        let childStmt: ScadCstNode;
        if (matchText(";")) {
          childStmt = new SyntheticScadCstNode("Statement", ";", [], callEnd, callEnd + 1);
        } else {
          childStmt = parseStatement() ?? new SyntheticScadCstNode("Statement", ";", [], callEnd, callEnd);
        }
        const prefixEnd = childStmt.endIndex ?? callEnd;
        const prefixNode = new SyntheticScadCstNode(
          "PrefixSolid",
          source.slice(opTok.start, prefixEnd),
          [opNode, childStmt],
          opTok.start,
          prefixEnd,
        );
        return new SyntheticScadCstNode("Statement", prefixNode.text, [prefixNode], opTok.start, prefixEnd);
      }

      // Otherwise it is a primitive (`cube`, `cylinder`, `sphere`, ...) or `ModuleInstantiation`
      const primType = PRIMITIVE_MAP[opName] ?? "ModuleInstantiation";
      const primChildren: ScadCstNode[] = [
        new SyntheticScadCstNode("IDENTIFIER", opName, [], opTok.start, opTok.end),
        argList,
      ];

      // Check if user-defined module instantiation has a child block or child statement (`my_mod() { ... }` or `my_mod() cube(5);`)
      if (
        primType === "ModuleInstantiation" &&
        peek().text !== ";" &&
        peek().text !== "." &&
        peek().text !== "}" &&
        peek().type !== "eof"
      ) {
        const modChildStmt = parseStatement();
        if (modChildStmt) {
          primChildren.push(modChildStmt);
        }
      }

      const primNode = new SyntheticScadCstNode(primType, callText, primChildren, opTok.start, callEnd);
      const primarySolid = new SyntheticScadCstNode("PrimarySolid", callText, [primNode], opTok.start, callEnd);
      const chainedChildren: ScadCstNode[] = [primarySolid];
      let chainEnd = callEnd;

      // Fluent method calls (`.translate(...).fillet(...)`)
      while (peek().text === ".") {
        const dotTok = next();
        const methodTok = next();
        matchText("(");
        const mArgs = parseArgumentList();
        const mClose = matchText(")") ? tokens[pos - 1]! : methodTok;
        chainEnd = mClose.end;
        chainedChildren.push(
          new SyntheticScadCstNode(
            "MethodCall",
            source.slice(dotTok.start, chainEnd),
            [new SyntheticScadCstNode("MethodName", methodTok.text, [], methodTok.start, methodTok.end), mArgs],
            dotTok.start,
            chainEnd,
          ),
        );
      }

      matchText(";");
      const chainedSolid = new SyntheticScadCstNode(
        "ChainedSolid",
        source.slice(opTok.start, chainEnd),
        chainedChildren,
        opTok.start,
        chainEnd,
      );
      const stmtNode = new SyntheticScadCstNode(
        "ChainedSolidStatement",
        source.slice(opTok.start, chainEnd),
        [chainedSolid],
        opTok.start,
        chainEnd,
      );
      return new SyntheticScadCstNode("Statement", stmtNode.text, [stmtNode], opTok.start, chainEnd);
    }

    // Fallback: advance one token to avoid infinite loop
    next();
    return null;
  }

  const rootChildren: ScadCstNode[] = [];
  while (peek().type !== "eof") {
    const stmt = parseStatement();
    if (stmt) rootChildren.push(stmt);
  }
  return new SyntheticScadCstNode("SourceFile", source, rootChildren, 0, source.length);
}

/**
 * Result of `evaluateScad`, combining the root CSG `Solid` properties with convenience
 * accessors for tessellated mesh data, bounding box, variables, and STEP export.
 */
export type ScadEvaluationResult = Solid & {
  /** The combined root CSG `Solid` (or `null` if the script produced no geometry). */
  readonly solid: Solid | null;
  /** Top-level `Solid` parts produced by the script. */
  readonly solids: Solid[];
  /** Leaf primitive `Solid` nodes collected across the CSG tree. */
  readonly primitives: Solid[];
  /** Evaluated global scope variables (`Record<string, ScadValue>`). */
  readonly variables: Record<string, ScadValue>;
  /** Lazily tessellated 2-manifold surface mesh (`vertices`, `indices`, `normals`, `tags`). */
  readonly mesh: ManifoldSurfaceMesh;
  /** Lazily tessellated vertex coordinates (`Float32Array`). */
  readonly vertices: Float32Array;
  /** Lazily tessellated triangle vertex indices (`Uint32Array`). */
  readonly indices: Uint32Array;
  /** Lazily tessellated vertex normals (`Float32Array`). */
  readonly normals: Float32Array;
  /** Number of triangles in the tessellated surface mesh. */
  readonly triangleCount: number;
  /** Axis-aligned bounding box `{ min: Vec3, max: Vec3 }`. */
  readonly boundingBox: AABB;
  /** Alias for `boundingBox`. */
  readonly bounds: AABB;
  /** Compiles the evaluated CSG solid into an ISO 10303-21 STEP B-Rep string. */
  toStep(): string;
};

function collectLeafPrimitives(solid: Solid | null, out: Solid[]): void {
  if (!solid) return;
  switch (solid.kind) {
    case SolidKind.Union:
    case SolidKind.Subtract:
    case SolidKind.Intersect:
      collectLeafPrimitives(solid.left, out);
      collectLeafPrimitives(solid.right, out);
      break;
    case SolidKind.Transform:
    case SolidKind.TaggedPatch:
    case SolidKind.Fillet:
    case SolidKind.Chamfer:
      collectLeafPrimitives(solid.child, out);
      break;
    default:
      out.push(solid);
      break;
  }
}

/**
 * Synchronously parses (if given OpenSCAD source text) and evaluates an OpenSCAD model into
 * a CSG `Solid` augmented with lazy mesh, bounding-box, variable, and STEP export accessors.
 */
export function evaluateScad(
  sourceOrRoot: string | ScadCstNode,
  options?: ScadEvaluationOptions,
): ScadEvaluationResult {
  resetNameCounter();
  const rootNode = typeof sourceOrRoot === "string" ? parseScadSource(sourceOrRoot) : sourceOrRoot;
  const evaluator = new ScadEvaluator(options);
  const solids = evaluator.evaluateParts(rootNode);
  let combined: Solid | null = null;
  if (solids.length === 1) {
    combined = solids[0]!;
  } else if (solids.length > 1) {
    combined = solids[0]!;
    for (let i = 1; i < solids.length; i++) {
      combined = union(combined, solids[i]!);
    }
  }

  const variables = evaluator.getVariables();
  const primitives: Solid[] = [];
  for (const s of solids) collectLeafPrimitives(s, primitives);

  let cachedMesh: ManifoldSurfaceMesh | undefined;
  const getMesh = (): ManifoldSurfaceMesh => {
    if (!cachedMesh) {
      cachedMesh = combined
        ? ManifoldWorker.evaluateSolid(combined)
        : {
            vertices: new Float32Array(0),
            indices: new Uint32Array(0),
            normals: new Float32Array(0),
            faceTagIndices: new Uint32Array(0),
            tags: [],
          };
    }
    return cachedMesh;
  };

  let cachedBBox: AABB | undefined;
  const getBBox = (): AABB => {
    if (!cachedBBox) {
      cachedBBox = combined ? computeSolidAABB(combined) : { min: [0, 0, 0], max: [0, 0, 0] };
    }
    return cachedBBox;
  };

  const baseTarget: Record<string, unknown> = combined ? { ...combined } : { kind: "empty", name: "empty" };

  Object.defineProperties(baseTarget, {
    solid: { get: () => combined, enumerable: false },
    solids: { get: () => solids, enumerable: false },
    primitives: { get: () => primitives, enumerable: false },
    variables: { get: () => variables, enumerable: false },
    mesh: { get: getMesh, enumerable: false },
    vertices: { get: () => getMesh().vertices, enumerable: false },
    indices: { get: () => getMesh().indices, enumerable: false },
    normals: { get: () => getMesh().normals, enumerable: false },
    triangleCount: { get: () => Math.floor(getMesh().indices.length / 3), enumerable: false },
    boundingBox: { get: getBBox, enumerable: false },
    bounds: { get: getBBox, enumerable: false },
    toStep: {
      value: () => {
        if (!combined) throw new Error("No solid geometry generated");
        return compileToStep(combined);
      },
      enumerable: false,
    },
  });

  return baseTarget as unknown as ScadEvaluationResult;
}
