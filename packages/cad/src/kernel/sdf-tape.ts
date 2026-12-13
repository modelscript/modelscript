// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Differentiable & Interval SDF Kernel Bridge (`sdf_kernel.wasm`).
 *
 * Wraps the AssemblyScript SoA expression-tape engine to provide:
 *   - Symbolic + differentiable 3D SDF construction (primitives, CSG, smooth blends, lattices)
 *   - Reverse-mode autodiff for exact spatial gradients (∇x f) and parameter sensitivities (∇θ f)
 *   - Sound interval arithmetic bounds for octree pruning & certified clearance
 *   - Autodiff-driven 3D surface drag inversion (`solveSurfaceDrag`)
 */

import { SDF_KERNEL_WASM_BASE64 } from "./sdf-wasm-bytes.generated.js";

const OP_NEG = 10;
const OP_ABS = 11;
const OP_SQRT = 12;
const OP_SQUARE = 13;
const OP_SIN = 14;
const OP_COS = 15;

const OP_ADD = 20;
const OP_SUB = 21;
const OP_MUL = 22;
const OP_DIV = 23;
const OP_MIN = 24;
const OP_MAX = 25;

const OP_SMIN = 30;
const OP_SMAX = 31;

export interface SdfNodeId {
  readonly __brand: "SdfNodeId";
  readonly id: number;
}

export type SdfVal = number | SdfNodeId;
export type SdfVec3 = readonly [SdfNodeId, SdfNodeId, SdfNodeId];
export type Point3Tuple = readonly [number, number, number];
export type IntervalBoxClassification = "outside" | "inside" | "ambiguous";

export interface SdfGradResult {
  readonly distance: number;
  readonly provenanceId: number;
  readonly grad: readonly [number, number, number];
  readonly paramGrads: Record<string, number>;
}

export interface SdfIntervalResult {
  readonly min: number;
  readonly max: number;
  readonly classification: IntervalBoxClassification;
}

export interface SurfaceDragOptions {
  readonly unlockedParams?: readonly string[] | undefined;
  readonly maxIterations?: number | undefined;
  readonly tolerance?: number | undefined;
  readonly damping?: number | undefined;
}

export interface SurfaceDragResult {
  readonly converged: boolean;
  readonly residual: number;
  readonly iterations: number;
  readonly updatedParams: Record<string, number>;
}

export interface DualContourStats {
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly activeCells: number;
  readonly prunedNodes: number;
}

export interface DualContourMeshResult {
  readonly vertices: Float32Array;
  readonly normals: Float32Array;
  readonly indices: Uint32Array;
  readonly provenanceIds: Uint32Array;
  readonly stats: DualContourStats;
}

export interface SdfWasmExports {
  memory: WebAssembly.Memory;
  resetTape(): void;
  allocParam(initialValue: number): number;
  setParam(paramIdx: number, v: number): void;
  getParam(paramIdx: number): number;
  getParamGrad(paramIdx: number): number;
  addConst(v: number, prov: number): number;
  addParam(paramIdx: number, prov: number): number;
  addCoord(axis: number, prov: number): number;
  addUnary(op: number, a: number, prov: number): number;
  addBinary(op: number, a: number, b: number, prov: number): number;
  addTernary(op: number, a: number, b: number, c: number, prov: number): number;
  setProvenance(nodeId: number, prov: number): void;
  getOpCode(id: number): number;
  getArgA(id: number): number;
  getArgB(id: number): number;
  getArgC(id: number): number;
  getConstVal(id: number): number;
  getProvId(id: number): number;
  getOutGradX(): number;
  getOutGradY(): number;
  getOutGradZ(): number;
  getOutProv(): number;
  getOutIvMin(): number;
  getOutIvMax(): number;
  getNodeCount(): number;
  getParamCount(): number;
  getParamsPtr(): number;
  getParamGradsPtr(): number;
  evalForward(rootId: number, x: number, y: number, z: number): number;
  evalWithGradients(rootId: number, x: number, y: number, z: number): number;
  evalInterval(
    rootId: number,
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    zMin: number,
    zMax: number,
  ): void;
  classifyBox(
    rootId: number,
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    zMin: number,
    zMax: number,
  ): number;
  extractDualContour(
    rootId: number,
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    zMin: number,
    zMax: number,
    depth: number,
  ): number;
  getDcVerticesPtr(): number;
  getDcNormalsPtr(): number;
  getDcProvenancePtr(): number;
  getDcIndicesPtr(): number;
  getDcVertexCount(): number;
  getDcTriangleCount(): number;
  getDcActiveCellCount(): number;
  getDcPrunedNodeCount(): number;
  gcsReset(): void;
  gcsAllocVar(initialValue: number, isFixed: number): number;
  gcsSetVar(idx: number, value: number): void;
  gcsGetVar(idx: number): number;
  gcsAddConstraint(
    kind: number,
    i0: number,
    i1: number,
    i2: number,
    i3: number,
    i4: number,
    i5: number,
    i6: number,
    i7: number,
    targetVal: number,
  ): number;
  gcsSolve(maxIter: number, tol: number): number;
  gcsGetResidual(): number;
  gcsGetIterations(): number;
  gcsGetRank(): number;
  gcsGetDof(): number;
  gcsGetEqCount(): number;
  gcsGetStatus(): number;
  shortenTapeForBox(
    rootId: number,
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    zMin: number,
    zMax: number,
  ): number;
  getShortenedNodeCount(): number;
  mates3dReset(): void;
  mates3dAllocBody(tx: number, ty: number, tz: number, rx: number, ry: number, rz: number, isFixed: number): number;
  mates3dAddMate(
    kind: number,
    bodyA: number,
    bodyB: number,
    pAx: number,
    pAy: number,
    pAz: number,
    nAx: number,
    nAy: number,
    nAz: number,
    pBx: number,
    pBy: number,
    pBz: number,
    nBx: number,
    nBy: number,
    nBz: number,
    value: number,
  ): number;
  mates3dSolve(maxIter: number, tol: number): number;
  mates3dGetBodyTx(bodyIdx: number): number;
  mates3dGetBodyTy(bodyIdx: number): number;
  mates3dGetBodyTz(bodyIdx: number): number;
  mates3dGetBodyRx(bodyIdx: number): number;
  mates3dGetBodyRy(bodyIdx: number): number;
  mates3dGetBodyRz(bodyIdx: number): number;
  mates3dGetResidual(): number;
  mates3dGetIterations(): number;
}

export function isSdfNodeId(value: SdfVal): value is SdfNodeId {
  return typeof value === "object" && value !== null && value.__brand === "SdfNodeId";
}

function makeNodeId(id: number): SdfNodeId {
  if (id === 0xffffffff || id < 0) {
    throw new Error("SDF tape node arena capacity exceeded.");
  }
  return { __brand: "SdfNodeId", id };
}

function decodeBase64Wasm(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    return Uint8Array.from(Buffer.from(base64, "base64"));
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Instantiates a fresh `sdf_kernel.wasm` instance and returns an {@link SdfTapeBuilder}.
 */
export async function createSdfKernel(): Promise<SdfTapeBuilder> {
  const bytes = decodeBase64Wasm(SDF_KERNEL_WASM_BASE64);
  const wasmCopy = new Uint8Array(bytes.byteLength);
  wasmCopy.set(bytes);
  let wasmMemory: WebAssembly.Memory | null = null;
  const liftString = (ptr: number): string => {
    const p = ptr >>> 0;
    if (!p || !wasmMemory) return "";
    const buf = wasmMemory.buffer;
    const lenBytes = new Uint32Array(buf)[(p - 4) >>> 2] ?? 0;
    const u16 = new Uint16Array(buf, p, lenBytes >>> 1);
    return String.fromCharCode(...u16);
  };
  const { instance } = await WebAssembly.instantiate(wasmCopy.buffer, {
    env: {
      abort: (msgPtr: number, filePtr: number, line: number, col: number) => {
        const msg = liftString(msgPtr);
        const file = liftString(filePtr);
        throw new Error(`sdf_kernel.wasm abort: ${msg} at ${file}:${line}:${col}`);
      },
    },
  });
  const exports = instance.exports as unknown as SdfWasmExports;
  wasmMemory = exports.memory;
  return new SdfTapeBuilder(exports);
}

/**
 * Ergonomic TypeScript builder and evaluator over the AssemblyScript SoA SDF tape.
 */
export class SdfTapeBuilder {
  readonly wasm: SdfWasmExports;
  private readonly paramIndices = new Map<string, number>();
  private readonly paramNodes = new Map<string, SdfNodeId>();
  private cachedX: SdfNodeId | null = null;
  private cachedY: SdfNodeId | null = null;
  private cachedZ: SdfNodeId | null = null;

  constructor(wasm: SdfWasmExports) {
    this.wasm = wasm;
    this.wasm.resetTape();
  }

  /** Clears all tape nodes and symbolic parameters in the WASM arena. */
  reset(): void {
    this.wasm.resetTape();
    this.paramIndices.clear();
    this.paramNodes.clear();
    this.cachedX = null;
    this.cachedY = null;
    this.cachedZ = null;
  }

  get nodeCount(): number {
    return this.wasm.getNodeCount();
  }

  get paramCount(): number {
    return this.wasm.getParamCount();
  }

  // ── Parameters & Leaves ──────────────────────────────────────────────────

  /** Registers or retrieves a named symbolic parameter and returns its tape node ID. */
  param(name: string, initialValue = 0): SdfNodeId {
    const existing = this.paramNodes.get(name);
    if (existing !== undefined) {
      return existing;
    }
    const idx = this.wasm.allocParam(initialValue);
    if (idx === 0xffffffff || idx < 0) {
      throw new Error(`SDF parameter capacity exceeded while allocating '${name}'.`);
    }
    const node = makeNodeId(this.wasm.addParam(idx, 0));
    this.paramIndices.set(name, idx);
    this.paramNodes.set(name, node);
    return node;
  }

  setParam(name: string, value: number): void {
    const idx = this.paramIndices.get(name);
    if (idx === undefined) {
      throw new Error(`Unknown SDF parameter '${name}'.`);
    }
    this.wasm.setParam(idx, value);
  }

  getParam(name: string): number {
    const idx = this.paramIndices.get(name);
    if (idx === undefined) {
      throw new Error(`Unknown SDF parameter '${name}'.`);
    }
    return this.wasm.getParam(idx);
  }

  getParams(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [name, idx] of this.paramIndices) {
      out[name] = this.wasm.getParam(idx);
    }
    return out;
  }

  /** Returns parameter names ordered by their WASM parameter slot index. */
  getParamNames(): string[] {
    const ordered: string[] = new Array<string>(this.paramIndices.size);
    for (const [name, idx] of this.paramIndices) {
      ordered[idx] = name;
    }
    return ordered;
  }

  const(value: number, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addConst(value, provenanceId));
  }

  x(): SdfNodeId {
    if (!this.cachedX) {
      this.cachedX = makeNodeId(this.wasm.addCoord(0, 0));
    }
    return this.cachedX;
  }

  y(): SdfNodeId {
    if (!this.cachedY) {
      this.cachedY = makeNodeId(this.wasm.addCoord(1, 0));
    }
    return this.cachedY;
  }

  z(): SdfNodeId {
    if (!this.cachedZ) {
      this.cachedZ = makeNodeId(this.wasm.addCoord(2, 0));
    }
    return this.cachedZ;
  }

  vec3(vx: SdfVal, vy: SdfVal, vz: SdfVal): SdfVec3 {
    return [this.asNode(vx), this.asNode(vy), this.asNode(vz)];
  }

  private asNode(v: SdfVal): SdfNodeId {
    return isSdfNodeId(v) ? v : this.const(v);
  }

  private resolveCoords(coords?: SdfVec3): SdfVec3 {
    return coords ?? [this.x(), this.y(), this.z()];
  }

  setProvenance(node: SdfNodeId, provenanceId: number): SdfNodeId {
    this.wasm.setProvenance(node.id, provenanceId);
    return node;
  }

  // ── Elementary Tape Operations ───────────────────────────────────────────

  neg(a: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addUnary(OP_NEG, this.asNode(a).id, provenanceId));
  }

  abs(a: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addUnary(OP_ABS, this.asNode(a).id, provenanceId));
  }

  sqrt(a: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addUnary(OP_SQRT, this.asNode(a).id, provenanceId));
  }

  square(a: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addUnary(OP_SQUARE, this.asNode(a).id, provenanceId));
  }

  sin(a: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addUnary(OP_SIN, this.asNode(a).id, provenanceId));
  }

  cos(a: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addUnary(OP_COS, this.asNode(a).id, provenanceId));
  }

  add(a: SdfVal, b: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addBinary(OP_ADD, this.asNode(a).id, this.asNode(b).id, provenanceId));
  }

  sub(a: SdfVal, b: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addBinary(OP_SUB, this.asNode(a).id, this.asNode(b).id, provenanceId));
  }

  mul(a: SdfVal, b: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addBinary(OP_MUL, this.asNode(a).id, this.asNode(b).id, provenanceId));
  }

  div(a: SdfVal, b: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addBinary(OP_DIV, this.asNode(a).id, this.asNode(b).id, provenanceId));
  }

  min(a: SdfVal, b: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addBinary(OP_MIN, this.asNode(a).id, this.asNode(b).id, provenanceId));
  }

  max(a: SdfVal, b: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(this.wasm.addBinary(OP_MAX, this.asNode(a).id, this.asNode(b).id, provenanceId));
  }

  smoothMin(a: SdfVal, b: SdfVal, k: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(
      this.wasm.addTernary(OP_SMIN, this.asNode(a).id, this.asNode(b).id, this.asNode(k).id, provenanceId),
    );
  }

  smoothMax(a: SdfVal, b: SdfVal, k: SdfVal, provenanceId = 0): SdfNodeId {
    return makeNodeId(
      this.wasm.addTernary(OP_SMAX, this.asNode(a).id, this.asNode(b).id, this.asNode(k).id, provenanceId),
    );
  }

  // ── Coordinate Warping Transforms ────────────────────────────────────────

  translateCoords(tx: SdfVal, ty: SdfVal, tz: SdfVal, coords?: SdfVec3): SdfVec3 {
    const [px, py, pz] = this.resolveCoords(coords);
    return [this.sub(px, tx), this.sub(py, ty), this.sub(pz, tz)];
  }

  scaleCoords(sx: SdfVal, sy: SdfVal, sz: SdfVal, coords?: SdfVec3): SdfVec3 {
    const [px, py, pz] = this.resolveCoords(coords);
    return [this.div(px, sx), this.div(py, sy), this.div(pz, sz)];
  }

  rotateZCoords(angleRad: SdfVal, coords?: SdfVec3): SdfVec3 {
    const [px, py, pz] = this.resolveCoords(coords);
    const c = this.cos(angleRad);
    const s = this.sin(angleRad);
    return [this.add(this.mul(c, px), this.mul(s, py)), this.sub(this.mul(c, py), this.mul(s, px)), pz];
  }

  rotateYCoords(angleRad: SdfVal, coords?: SdfVec3): SdfVec3 {
    const [px, py, pz] = this.resolveCoords(coords);
    const c = this.cos(angleRad);
    const s = this.sin(angleRad);
    return [this.sub(this.mul(c, px), this.mul(s, pz)), py, this.add(this.mul(s, px), this.mul(c, pz))];
  }

  rotateXCoords(angleRad: SdfVal, coords?: SdfVec3): SdfVec3 {
    const [px, py, pz] = this.resolveCoords(coords);
    const c = this.cos(angleRad);
    const s = this.sin(angleRad);
    return [px, this.add(this.mul(c, py), this.mul(s, pz)), this.sub(this.mul(c, pz), this.mul(s, py))];
  }

  /** Mirrors evaluation coordinates across the X, Y, or Z plane. */
  mirrorCoords(axis: "x" | "y" | "z", coords?: SdfVec3): SdfVec3 {
    const [px, py, pz] = this.resolveCoords(coords);
    if (axis === "x") return [this.abs(px), py, pz];
    if (axis === "y") return [px, this.abs(py), pz];
    return [px, py, this.abs(pz)];
  }

  // ── 3D Primitives & CSG Combinators ──────────────────────────────────────

  /** Exact sphere SDF centered at origin. */
  sphere(radius: SdfVal, provenanceId = 0, coords?: SdfVec3): SdfNodeId {
    const [px, py, pz] = this.resolveCoords(coords);
    const r = this.sqrt(this.add(this.add(this.square(px), this.square(py)), this.square(pz)));
    return this.sub(r, radius, provenanceId);
  }

  /** Exact axis-aligned box SDF centered at origin with full dimensions `(sx, sy, sz)`. */
  box(sx: SdfVal, sy: SdfVal, sz: SdfVal, provenanceId = 0, coords?: SdfVec3): SdfNodeId {
    const [px, py, pz] = this.resolveCoords(coords);
    const qx = this.sub(this.abs(px), this.mul(sx, 0.5));
    const qy = this.sub(this.abs(py), this.mul(sy, 0.5));
    const qz = this.sub(this.abs(pz), this.mul(sz, 0.5));

    const ox = this.max(qx, 0);
    const oy = this.max(qy, 0);
    const oz = this.max(qz, 0);
    const outsideDist = this.sqrt(this.add(this.add(this.square(ox), this.square(oy)), this.square(oz)));
    const insideDist = this.min(this.max(qx, this.max(qy, qz)), 0);
    return this.add(outsideDist, insideDist, provenanceId);
  }

  /** Exact Z-aligned capped cylinder SDF centered at origin with radius and full height. */
  cylinder(radius: SdfVal, height: SdfVal, provenanceId = 0, coords?: SdfVec3): SdfNodeId {
    const [px, py, pz] = this.resolveCoords(coords);
    const rxy = this.sqrt(this.add(this.square(px), this.square(py)));
    const dx = this.sub(rxy, radius);
    const dz = this.sub(this.abs(pz), this.mul(height, 0.5));

    const ox = this.max(dx, 0);
    const oz = this.max(dz, 0);
    const outsideDist = this.sqrt(this.add(this.square(ox), this.square(oz)));
    const insideDist = this.min(this.max(dx, dz), 0);
    return this.add(outsideDist, insideDist, provenanceId);
  }

  /** Exact Z-axis torus SDF lying in the XY plane. */
  torus(majorR: SdfVal, minorR: SdfVal, provenanceId = 0, coords?: SdfVec3): SdfNodeId {
    const [px, py, pz] = this.resolveCoords(coords);
    const rxy = this.sqrt(this.add(this.square(px), this.square(py)));
    const qx = this.sub(rxy, majorR);
    const ringDist = this.sqrt(this.add(this.square(qx), this.square(pz)));
    return this.sub(ringDist, minorR, provenanceId);
  }

  /** Exact half-space SDF `dot(normalize(n), p) + d`. */
  plane(nx: SdfVal, ny: SdfVal, nz: SdfVal, d: SdfVal, provenanceId = 0, coords?: SdfVec3): SdfNodeId {
    const [px, py, pz] = this.resolveCoords(coords);
    if (typeof nx === "number" && typeof ny === "number" && typeof nz === "number") {
      const len = Math.hypot(nx, ny, nz) || 1;
      const ux = nx / len;
      const uy = ny / len;
      const uz = nz / len;
      const dot = this.add(this.add(this.mul(px, ux), this.mul(py, uy)), this.mul(pz, uz));
      return this.add(dot, d, provenanceId);
    }
    const len = this.sqrt(this.add(this.add(this.square(nx), this.square(ny)), this.square(nz)));
    const dot = this.add(this.add(this.mul(px, nx), this.mul(py, ny)), this.mul(pz, nz));
    return this.add(this.div(dot, len), d, provenanceId);
  }

  /** Gyroid TPMS lattice SDF (`|sin(sx)cos(sy) + sin(sy)cos(sz) + sin(sz)cos(sx)| / scale - thickness`). */
  gyroid(scale: SdfVal, thickness: SdfVal, provenanceId = 0, coords?: SdfVec3): SdfNodeId {
    const [px, py, pz] = this.resolveCoords(coords);
    const sx = this.mul(px, scale);
    const sy = this.mul(py, scale);
    const sz = this.mul(pz, scale);
    const t1 = this.mul(this.sin(sx), this.cos(sy));
    const t2 = this.mul(this.sin(sy), this.cos(sz));
    const t3 = this.mul(this.sin(sz), this.cos(sx));
    const field = this.abs(this.add(this.add(t1, t2), t3));
    return this.sub(this.div(field, scale), thickness, provenanceId);
  }

  union(a: SdfNodeId, b: SdfNodeId, provenanceId = 0): SdfNodeId {
    return this.min(a, b, provenanceId);
  }

  subtract(base: SdfNodeId, tool: SdfNodeId, provenanceId = 0): SdfNodeId {
    return this.max(base, this.neg(tool), provenanceId);
  }

  intersect(a: SdfNodeId, b: SdfNodeId, provenanceId = 0): SdfNodeId {
    return this.max(a, b, provenanceId);
  }

  smoothUnion(a: SdfNodeId, b: SdfNodeId, k: SdfVal, provenanceId = 0): SdfNodeId {
    return this.smoothMin(a, b, k, provenanceId);
  }

  smoothSubtract(base: SdfNodeId, tool: SdfNodeId, k: SdfVal, provenanceId = 0): SdfNodeId {
    return this.smoothMax(base, this.neg(tool), k, provenanceId);
  }

  shell(shape: SdfNodeId, thickness: SdfVal, provenanceId = 0): SdfNodeId {
    return this.sub(this.abs(shape), thickness, provenanceId);
  }

  offset(shape: SdfNodeId, distance: SdfVal, provenanceId = 0): SdfNodeId {
    return this.sub(shape, distance, provenanceId);
  }

  // ── 2D Profile Extrusion & Revolution ────────────────────────────────────

  /**
   * Builds a 2D signed distance field for a closed polygon in the `(u, v)` plane.
   * Concrete non-convex polygons are decomposed recursively via convex-hull pockets
   * so all corners remain sharp and free of interior diagonal artifacts.
   */
  polygon2D(
    points: readonly (readonly [SdfVal, SdfVal])[],
    provenanceId = 0,
    coords2D?: readonly [SdfNodeId, SdfNodeId],
  ): SdfNodeId {
    if (points.length < 3) {
      throw new Error(`polygon2D requires at least 3 vertices, got ${points.length}.`);
    }
    const u = coords2D ? coords2D[0] : this.x();
    const v = coords2D ? coords2D[1] : this.y();

    const allConcrete = points.every(([px, py]) => typeof px === "number" && typeof py === "number");
    if (!allConcrete) {
      return this.convexHalfPlaneIntersection2D(points, u, v, provenanceId);
    }

    const pts = ensureCcwNumericPolygon(points as ReadonlyArray<readonly [number, number]>);
    return this.buildNumericPolygon2D(pts, u, v, provenanceId, 0);
  }

  /** Extrudes a 2D SDF (`d2d`) symmetrically along Z (`|z| <= height / 2`). */
  extrude2D(d2d: SdfNodeId, height: SdfVal, provenanceId = 0, pz?: SdfNodeId): SdfNodeId {
    const zCoord = pz ?? this.z();
    const dz = this.sub(this.abs(zCoord), this.mul(height, 0.5));
    const ox = this.max(d2d, 0);
    const oz = this.max(dz, 0);
    const outsideDist = this.sqrt(this.add(this.square(ox), this.square(oz)));
    const insideDist = this.min(this.max(d2d, dz), 0);
    return this.add(outsideDist, insideDist, provenanceId);
  }

  /** Extrudes a closed 2D polygon along Z (`|z| <= height / 2`). */
  extrudePolygon2D(
    points: readonly (readonly [SdfVal, SdfVal])[],
    height: SdfVal,
    provenanceId = 0,
    coords?: SdfVec3,
  ): SdfNodeId {
    const [px, py, pz] = this.resolveCoords(coords);
    const d2d = this.polygon2D(points, provenanceId, [px, py]);
    return this.extrude2D(d2d, height, provenanceId, pz);
  }

  /** Revolves a closed 2D `(r, z)` profile 360° around the Z axis. */
  revolvePolygon2D(points: readonly (readonly [SdfVal, SdfVal])[], provenanceId = 0, coords?: SdfVec3): SdfNodeId {
    const [px, py, pz] = this.resolveCoords(coords);
    const r = this.sqrt(this.add(this.square(px), this.square(py)));
    return this.polygon2D(points, provenanceId, [r, pz]);
  }

  /** Capped frustum / cone SDF along Z (`|z| <= height / 2`) with bottom and top radii. */
  cone(rBottom: SdfVal, rTop: SdfVal, height: SdfVal, provenanceId = 0, coords?: SdfVec3): SdfNodeId {
    const [px, py, pz] = this.resolveCoords(coords);
    const rxy = this.sqrt(this.add(this.square(px), this.square(py)));
    const hHalf = this.mul(height, 0.5);
    const dr = this.sub(rTop, rBottom);
    const len = this.sqrt(this.add(this.square(dr), this.square(height)));
    const slantNum = this.sub(this.mul(this.sub(rxy, rBottom), height), this.mul(this.add(pz, hHalf), dr));
    const slantDist = this.div(slantNum, len);
    const bottomCap = this.sub(this.neg(pz), hHalf);
    const topCap = this.sub(pz, hHalf);
    return this.max(this.max(bottomCap, topCap), slantDist, provenanceId);
  }

  /** Exact 3D capsule SDF spanning segment `(ax, ay, az) -> (bx, by, bz)` with `radius`. */
  capsule(
    ax: SdfVal,
    ay: SdfVal,
    az: SdfVal,
    bx: SdfVal,
    by: SdfVal,
    bz: SdfVal,
    radius: SdfVal,
    provenanceId = 0,
    coords?: SdfVec3,
  ): SdfNodeId {
    const [px, py, pz] = this.resolveCoords(coords);
    const pax = this.sub(px, ax);
    const pay = this.sub(py, ay);
    const paz = this.sub(pz, az);
    const bax = this.sub(bx, ax);
    const bay = this.sub(by, ay);
    const baz = this.sub(bz, az);

    const baDot = this.add(this.add(this.square(bax), this.square(bay)), this.square(baz));
    const paDotBa = this.add(this.add(this.mul(pax, bax), this.mul(pay, bay)), this.mul(paz, baz));
    const h = this.min(this.max(this.div(paDotBa, this.max(baDot, 1e-12)), 0), 1);

    const dx = this.sub(pax, this.mul(bax, h));
    const dy = this.sub(pay, this.mul(bay, h));
    const dz = this.sub(paz, this.mul(baz, h));
    const dist = this.sqrt(this.add(this.add(this.square(dx), this.square(dy)), this.square(dz)));
    return this.sub(dist, radius, provenanceId);
  }

  /** Lofts linearly between two 2D SDF profiles `d2dBottom` and `d2dTop` over `height` along Z. */
  loft2D(d2dBottom: SdfNodeId, d2dTop: SdfNodeId, height: SdfVal, provenanceId = 0, pz?: SdfNodeId): SdfNodeId {
    const zCoord = pz ?? this.z();
    const hHalf = this.mul(height, 0.5);
    const t = this.min(this.max(this.div(this.add(zCoord, hHalf), height), 0), 1);
    const blended = this.add(this.mul(d2dBottom, this.sub(1, t)), this.mul(d2dTop, t));
    return this.extrude2D(blended, height, provenanceId, zCoord);
  }

  /** Runs Fidget-style interval tape shortening over AABB `[min, max]`. */
  shortenForBox(
    root: SdfNodeId,
    min: Point3Tuple,
    max: Point3Tuple,
  ): { originalNodes: number; shortenedNodes: number; reductionRatio: number } {
    const originalNodes = root.id + 1;
    const shortenedNodes = this.wasm.shortenTapeForBox(root.id, min[0], max[0], min[1], max[1], min[2], max[2]) >>> 0;
    const reductionRatio = originalNodes > 0 ? 1 - shortenedNodes / originalNodes : 0;
    return { originalNodes, shortenedNodes, reductionRatio };
  }

  private convexHalfPlaneIntersection2D(
    points: readonly (readonly [SdfVal, SdfVal])[],
    u: SdfNodeId,
    v: SdfNodeId,
    provenanceId: number,
  ): SdfNodeId {
    const n = points.length;
    let acc: SdfNodeId | null = null;
    for (let i = 0; i < n; i++) {
      const [ax, ay] = points[i]!;
      const [bx, by] = points[(i + 1) % n]!;
      const plane = this.ccwEdgeHalfPlane2D(ax, ay, bx, by, u, v);
      acc = acc ? this.max(acc, plane) : plane;
    }
    if (provenanceId !== 0 && acc) {
      this.setProvenance(acc, provenanceId);
    }
    return acc!;
  }

  private ccwEdgeHalfPlane2D(ax: SdfVal, ay: SdfVal, bx: SdfVal, by: SdfVal, u: SdfNodeId, v: SdfNodeId): SdfNodeId {
    if (typeof ax === "number" && typeof ay === "number" && typeof bx === "number" && typeof by === "number") {
      const ex = bx - ax;
      const ey = by - ay;
      const len = Math.hypot(ex, ey) || 1;
      // Outward normal of CCW edge (a -> b) is (ey, -ex) / len
      const nx = ey / len;
      const ny = -ex / len;
      return this.add(this.mul(this.sub(u, ax), nx), this.mul(this.sub(v, ay), ny));
    }
    const ex = this.sub(bx, ax);
    const ey = this.sub(by, ay);
    const len = this.sqrt(this.add(this.square(ex), this.square(ey)));
    const raw = this.sub(this.mul(this.sub(u, ax), ey), this.mul(this.sub(v, ay), ex));
    return this.div(raw, len);
  }

  private buildNumericPolygon2D(
    pts: ReadonlyArray<readonly [number, number]>,
    u: SdfNodeId,
    v: SdfNodeId,
    provenanceId: number,
    depth: number,
  ): SdfNodeId {
    const { hullIndices, pockets } = computeConvexHullAndPockets(pts);
    let hullSdf: SdfNodeId | null = null;
    for (let i = 0; i < hullIndices.length; i++) {
      const a = pts[hullIndices[i]!]!;
      const b = pts[hullIndices[(i + 1) % hullIndices.length]!]!;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-12) continue;
      const hp = this.ccwEdgeHalfPlane2D(a[0], a[1], b[0], b[1], u, v);
      hullSdf = hullSdf ? this.max(hullSdf, hp) : hp;
    }

    let result = hullSdf!;
    if (pockets.length > 0 && depth < 12) {
      for (const pocket of pockets) {
        const pocketSdf = this.buildNumericPocket2D(pocket, u, v, depth + 1);
        if (pocketSdf) {
          result = this.max(result, this.neg(pocketSdf));
        }
      }
    }

    if (provenanceId !== 0) {
      this.setProvenance(result, provenanceId);
    }
    return result;
  }

  private buildNumericPocket2D(
    ccwPocket: ReadonlyArray<readonly [number, number]>,
    u: SdfNodeId,
    v: SdfNodeId,
    depth: number,
  ): SdfNodeId | null {
    if (ccwPocket.length < 3 || Math.abs(signedPolygonArea(ccwPocket)) < 1e-12) {
      return null;
    }
    // Chord connects last vertex back to vertex 0 of ccwPocket
    const chordStart = ccwPocket[ccwPocket.length - 1]!;
    const chordEnd = ccwPocket[0]!;
    const { hullIndices, pockets } = computeConvexHullAndPockets(ccwPocket);

    let hullMinusChord: SdfNodeId | null = null;
    for (let i = 0; i < hullIndices.length; i++) {
      const a = ccwPocket[hullIndices[i]!]!;
      const b = ccwPocket[hullIndices[(i + 1) % hullIndices.length]!]!;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 1e-12) continue;
      const isChord =
        Math.hypot(a[0] - chordStart[0], a[1] - chordStart[1]) < 1e-10 &&
        Math.hypot(b[0] - chordEnd[0], b[1] - chordEnd[1]) < 1e-10;
      if (isChord) continue;
      const hp = this.ccwEdgeHalfPlane2D(a[0], a[1], b[0], b[1], u, v);
      hullMinusChord = hullMinusChord ? this.max(hullMinusChord, hp) : hp;
    }

    if (!hullMinusChord) return null;
    let res = hullMinusChord;
    if (pockets.length > 0 && depth < 12) {
      for (const sub of pockets) {
        const subSdf = this.buildNumericPocket2D(sub, u, v, depth + 1);
        if (subSdf) {
          res = this.max(res, this.neg(subSdf));
        }
      }
    }
    return res;
  }

  // ── Evaluation, Autodiff & Interval Queries ──────────────────────────────

  eval(root: SdfNodeId, point: Point3Tuple): number {
    return this.wasm.evalForward(root.id, point[0], point[1], point[2]);
  }

  evalGrad(root: SdfNodeId, point: Point3Tuple): SdfGradResult {
    const distance = this.wasm.evalWithGradients(root.id, point[0], point[1], point[2]);
    const paramGrads: Record<string, number> = {};
    for (const [name, idx] of this.paramIndices) {
      paramGrads[name] = this.wasm.getParamGrad(idx);
    }
    return {
      distance,
      provenanceId: this.wasm.getOutProv(),
      grad: [this.wasm.getOutGradX(), this.wasm.getOutGradY(), this.wasm.getOutGradZ()],
      paramGrads,
    };
  }

  evalInterval(root: SdfNodeId, min: Point3Tuple, max: Point3Tuple): SdfIntervalResult {
    const cls = this.wasm.classifyBox(root.id, min[0], max[0], min[1], max[1], min[2], max[2]);
    return {
      min: this.wasm.getOutIvMin(),
      max: this.wasm.getOutIvMax(),
      classification: cls > 0 ? "outside" : cls < 0 ? "inside" : "ambiguous",
    };
  }

  /**
   * Solves for symbolic parameter updates so that the zero-level surface passes through
   * `targetPoint` (`f(targetPoint; θ) -> 0`) using exact reverse-mode autodiff `∇θ f`
   * in a damped Gauss-Newton loop with backtracking line search.
   */
  solveSurfaceDrag(root: SdfNodeId, targetPoint: Point3Tuple, options: SurfaceDragOptions = {}): SurfaceDragResult {
    const maxIterations = options.maxIterations ?? 24;
    const tolerance = options.tolerance ?? 1e-9;
    const damping = options.damping ?? 1e-10;
    const activeNames =
      options.unlockedParams !== undefined
        ? options.unlockedParams.filter((name) => this.paramIndices.has(name))
        : Array.from(this.paramIndices.keys());

    let iterations = 0;
    let current = this.evalGrad(root, targetPoint);

    while (iterations < maxIterations && Math.abs(current.distance) > tolerance) {
      const r = current.distance;
      let gradNormSq = 0;
      for (const name of activeNames) {
        const g = current.paramGrads[name] ?? 0;
        gradNormSq += g * g;
      }
      if (gradNormSq < 1e-18) {
        break;
      }

      const scale = -r / (gradNormSq + damping);
      const baseValues = new Map<string, number>();
      for (const name of activeNames) {
        baseValues.set(name, this.getParam(name));
      }

      let alpha = 1.0;
      let accepted = false;
      for (let ls = 0; ls < 10; ls++) {
        for (const name of activeNames) {
          const g = current.paramGrads[name] ?? 0;
          this.setParam(name, (baseValues.get(name) ?? 0) + alpha * scale * g);
        }
        const trialDist = this.eval(root, targetPoint);
        if (Math.abs(trialDist) < Math.abs(r) || Math.abs(trialDist) <= tolerance) {
          accepted = true;
          break;
        }
        alpha *= 0.5;
      }

      if (!accepted) {
        for (const name of activeNames) {
          this.setParam(name, baseValues.get(name) ?? 0);
        }
        break;
      }

      iterations++;
      current = this.evalGrad(root, targetPoint);
    }

    return {
      converged: Math.abs(current.distance) <= tolerance,
      residual: current.distance,
      iterations,
      updatedParams: this.getParams(),
    };
  }

  /**
   * Extracts a sharp-edge-preserving watertight triangle mesh over `[min, max]`
   * at octree depth `depth` (`1..7`, resolution `2^depth`) using interval-pruned
   * Hermite Dual Contouring in WASM.
   */
  extractDualContourMesh(root: SdfNodeId, min: Point3Tuple, max: Point3Tuple, depth = 4): DualContourMeshResult {
    this.wasm.extractDualContour(root.id, min[0], max[0], min[1], max[1], min[2], max[2], depth);
    const vertexCount = this.wasm.getDcVertexCount() >>> 0;
    const triangleCount = this.wasm.getDcTriangleCount() >>> 0;
    const activeCells = this.wasm.getDcActiveCellCount() >>> 0;
    const prunedNodes = this.wasm.getDcPrunedNodeCount() >>> 0;

    const buf = this.wasm.memory.buffer;
    const vPtr = this.wasm.getDcVerticesPtr() >>> 0;
    const nPtr = this.wasm.getDcNormalsPtr() >>> 0;
    const pPtr = this.wasm.getDcProvenancePtr() >>> 0;
    const iPtr = this.wasm.getDcIndicesPtr() >>> 0;

    const vertices = vertexCount > 0 ? new Float32Array(buf, vPtr, vertexCount * 3).slice() : new Float32Array(0);
    const normals = vertexCount > 0 ? new Float32Array(buf, nPtr, vertexCount * 3).slice() : new Float32Array(0);
    const provenanceIds = vertexCount > 0 ? new Uint32Array(buf, pPtr, vertexCount).slice() : new Uint32Array(0);
    const indices = triangleCount > 0 ? new Uint32Array(buf, iPtr, triangleCount * 3).slice() : new Uint32Array(0);

    return {
      vertices,
      normals,
      indices,
      provenanceIds,
      stats: {
        vertexCount,
        triangleCount,
        activeCells,
        prunedNodes,
      },
    };
  }
}

function signedPolygonArea(pts: ReadonlyArray<readonly [number, number]>): number {
  let area2 = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i]!;
    const [x2, y2] = pts[(i + 1) % pts.length]!;
    area2 += x1 * y2 - x2 * y1;
  }
  return 0.5 * area2;
}

function ensureCcwNumericPolygon(pts: ReadonlyArray<readonly [number, number]>): Array<readonly [number, number]> {
  const copy = pts.map(([x, y]) => [x, y] as const);
  if (signedPolygonArea(copy) < 0) {
    copy.reverse();
  }
  return copy;
}

function cross2D(o: readonly [number, number], a: readonly [number, number], b: readonly [number, number]): number {
  return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
}

function computeConvexHullAndPockets(pts: ReadonlyArray<readonly [number, number]>): {
  hullIndices: number[];
  pockets: Array<Array<readonly [number, number]>>;
} {
  const n = pts.length;
  const indexed = pts.map((p, idx) => ({ p, idx }));
  indexed.sort((a, b) => (a.p[0] !== b.p[0] ? a.p[0] - b.p[0] : a.p[1] - b.p[1]));

  const lower: number[] = [];
  for (const item of indexed) {
    while (lower.length >= 2) {
      const c = cross2D(pts[lower[lower.length - 2]!]!, pts[lower[lower.length - 1]!]!, item.p);
      if (c < -1e-11) {
        lower.pop();
      } else {
        break;
      }
    }
    lower.push(item.idx);
  }

  const upper: number[] = [];
  for (let i = indexed.length - 1; i >= 0; i--) {
    const item = indexed[i]!;
    while (upper.length >= 2) {
      const c = cross2D(pts[upper[upper.length - 2]!]!, pts[upper[upper.length - 1]!]!, item.p);
      if (c < -1e-11) {
        upper.pop();
      } else {
        break;
      }
    }
    upper.push(item.idx);
  }

  lower.pop();
  upper.pop();
  const rawHull = lower.concat(upper);
  // Deduplicate adjacent indices and order monotonically by polygon vertex order
  const hullSet = new Set(rawHull);
  const hullIndices: number[] = [];
  for (let i = 0; i < n; i++) {
    if (hullSet.has(i)) {
      hullIndices.push(i);
    }
  }

  const pockets: Array<Array<readonly [number, number]>> = [];
  if (hullIndices.length < n && hullIndices.length >= 3) {
    for (let h = 0; h < hullIndices.length; h++) {
      const start = hullIndices[h]!;
      const end = hullIndices[(h + 1) % hullIndices.length]!;
      const gap = (end - start + n) % n;
      if (gap > 1) {
        // Chain from start -> ... -> end runs CW around pocket interior; reverse to make it CCW
        const chain: Array<readonly [number, number]> = [];
        for (let step = gap; step >= 0; step--) {
          chain.push(pts[(start + step) % n]!);
        }
        if (Math.abs(signedPolygonArea(chain)) > 1e-12) {
          pockets.push(chain);
        }
      }
    }
  }

  return { hullIndices, pockets };
}
