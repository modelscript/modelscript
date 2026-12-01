// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — 3D Binary Space Partitioning (BSP) CSG Clipping Engine & Mesh Metrics.
 *
 * Implements exact 3D polygon clipping for Union, Subtract (Difference), and Intersect
 * boolean operations on triangulated manifold boundary representations, plus exact
 * signed tetrahedral volume and surface area computation.
 */

import { getDefaultWasmExports } from "@modelscript/runtime";
import type { ManifoldSurfaceMesh } from "./manifold-worker.js";
import type { Vec3 } from "./types.js";

/** Coplanarity distance tolerance in world units for BSP plane classification. */
const CSG_EPSILON = 1e-5;
/** Safety cap for iterative BSP tree depth to prevent pathological infinite splitting loops. */
const MAX_BSP_DEPTH = 16384;

/** A 3D vertex with position and outward unit normal used during BSP polygon clipping. */
export interface CsgVertex {
  /** 3D Cartesian coordinates `[x, y, z]`. */
  pos: [number, number, number];
  /** Outward unit normal vector `[nx, ny, nz]`. */
  normal: [number, number, number];
}

/** Oriented 3D plane defined by `normal · x - w = 0`. */
export interface CsgPlane {
  /** Unit normal vector `[nx, ny, nz]`. */
  normal: [number, number, number];
  /** Signed distance from the origin along `normal`. */
  w: number;
}

/** Convex 3D polygon with coplanar vertices, supporting plane, and boundary-patch tag index. */
export interface CsgPolygon {
  /** Ordered counter-clockwise vertices forming the polygon loop. */
  vertices: CsgVertex[];
  /** Supporting plane of the polygon. */
  plane: CsgPlane;
  /** Index into the mesh's boundary patch tag table (`-1` if untagged). */
  tagIndex: number;
}

/** Returns a deep copy of a {@link CsgVertex}. */
function cloneVertex(v: CsgVertex): CsgVertex {
  return {
    pos: [v.pos[0], v.pos[1], v.pos[2]],
    normal: [v.normal[0], v.normal[1], v.normal[2]],
  };
}

/** Returns a copy of `v` with its normal vector inverted. */
function flipVertex(v: CsgVertex): CsgVertex {
  return {
    pos: [v.pos[0], v.pos[1], v.pos[2]],
    normal: [-v.normal[0], -v.normal[1], -v.normal[2]],
  };
}

/** Linearly interpolates position and normal between vertices `a` and `b` at parameter `t` in `[0, 1]`. */
function interpolateVertex(a: CsgVertex, b: CsgVertex, t: number): CsgVertex {
  const px = a.pos[0] + (b.pos[0] - a.pos[0]) * t;
  const py = a.pos[1] + (b.pos[1] - a.pos[1]) * t;
  const pz = a.pos[2] + (b.pos[2] - a.pos[2]) * t;

  const nx = a.normal[0] + (b.normal[0] - a.normal[0]) * t;
  const ny = a.normal[1] + (b.normal[1] - a.normal[1]) * t;
  const nz = a.normal[2] + (b.normal[2] - a.normal[2]) * t;
  const nLen = Math.hypot(nx, ny, nz) || 1.0;

  return {
    pos: [px, py, pz],
    normal: [nx / nLen, ny / nLen, nz / nLen],
  };
}

/** Computes a normalized {@link CsgPlane} from three non-collinear 3D points, or returns `null` if degenerate. */
export function planeFromPoints(a: Vec3, b: Vec3, c: Vec3): CsgPlane | null {
  const ux = b[0] - a[0];
  const uy = b[1] - a[1];
  const uz = b[2] - a[2];
  const vx = c[0] - a[0];
  const vy = c[1] - a[1];
  const vz = c[2] - a[2];

  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz);
  if (len <= 1e-11) return null;

  const normal: [number, number, number] = [nx / len, ny / len, nz / len];
  const w = normal[0] * a[0] + normal[1] * a[1] + normal[2] * a[2];
  return { normal, w };
}

/** Returns a copy of plane `p` with inverted normal and negated offset `w`. */
function flipPlane(p: CsgPlane): CsgPlane {
  return {
    normal: [-p.normal[0], -p.normal[1], -p.normal[2]],
    w: -p.w,
  };
}

/** Constructs a validated {@link CsgPolygon} from an ordered vertex loop, aligning winding with vertex normals. */
export function createPolygon(vertices: CsgVertex[], tagIndex: number, plane?: CsgPlane): CsgPolygon | null {
  if (vertices.length < 3) return null;
  if (plane) {
    return {
      vertices: vertices.slice(),
      plane: {
        normal: [plane.normal[0], plane.normal[1], plane.normal[2]],
        w: plane.w,
      },
      tagIndex,
    };
  }
  const verts = vertices.slice();
  let computedPlane = planeFromPoints(verts[0]!.pos, verts[1]!.pos, verts[2]!.pos);
  if (!computedPlane) return null;

  // Ensure geometric winding and plane normal match the vertex outward normal if provided
  const vn = verts[0]!.normal;
  const dot = computedPlane.normal[0] * vn[0] + computedPlane.normal[1] * vn[1] + computedPlane.normal[2] * vn[2];
  if (dot < 0) {
    verts.reverse();
    computedPlane = flipPlane(computedPlane);
  }

  return {
    vertices: verts,
    plane: computedPlane,
    tagIndex,
  };
}

/** Returns a deep copy of a {@link CsgPolygon}. */
function clonePolygon(p: CsgPolygon): CsgPolygon {
  return {
    vertices: p.vertices.map(cloneVertex),
    plane: {
      normal: [p.plane.normal[0], p.plane.normal[1], p.plane.normal[2]],
      w: p.plane.w,
    },
    tagIndex: p.tagIndex,
  };
}

/** Reverses the vertex winding, vertex normals, and supporting plane of `p` in place. */
function flipPolygon(p: CsgPolygon): void {
  p.vertices.reverse();
  for (let i = 0; i < p.vertices.length; i++) {
    p.vertices[i] = flipVertex(p.vertices[i]!);
  }
  p.plane = flipPlane(p.plane);
}

/** Vertex/polygon classification bitflags relative to a splitting plane. */
const COPLANAR = 0;
const FRONT = 1;
const BACK = 2;
const SPANNING = 3;

interface BspWasmExports {
  memory: { buffer: ArrayBuffer };
  __new?: (bytes: number, id: number) => number;
  alloc?: (size: number) => number;
  free?: (ptr: number) => void;
  atomicChunkAlloc?: (size: number) => number;
  atomicChunkFree?: (ptr: number) => void;
  cad_free_buffer?: (ptr: number) => void;
  cad_mesh_volume_area?: (vertsPtr: number, idxPtr: number, numTris: number, outPtr: number) => void;
  cad_csg_boolean?: (
    op: number,
    vertsAPtr: number,
    idxAPtr: number,
    numTrisA: number,
    vertsBPtr: number,
    idxBPtr: number,
    numTrisB: number,
    outMetaPtr: number,
  ) => number;
  cad_bsp_split_polygon?: (
    nVerts: number,
    inVertsPtr: number,
    planeNormalPtr: number,
    w: number,
    outFrontPtr: number,
    outBackPtr: number,
    outCountsPtr: number,
  ) => number;
}

function getBspWasmExports(): BspWasmExports | null {
  try {
    return (getDefaultWasmExports() as BspWasmExports | null) ?? null;
  } catch {
    return null;
  }
}

function getWasmAllocator(
  wasm: BspWasmExports,
): { alloc: (bytes: number) => number; free: (ptr: number) => void } | null {
  if (typeof wasm.alloc === "function" && typeof wasm.free === "function") {
    return { alloc: wasm.alloc, free: wasm.free };
  }
  if (typeof wasm.atomicChunkAlloc === "function") {
    const freeFn =
      typeof wasm.atomicChunkFree === "function"
        ? wasm.atomicChunkFree
        : typeof wasm.cad_free_buffer === "function"
          ? wasm.cad_free_buffer
          : null;
    if (freeFn) {
      return { alloc: wasm.atomicChunkAlloc, free: freeFn };
    }
  }
  return null;
}

/** Cached WebAssembly linear-memory scratch buffers for `cad_bsp_split_polygon`. */
let bspWasmScratch: {
  wasm: BspWasmExports;
  inVertsPtr: number;
  planeNormalPtr: number;
  outFrontPtr: number;
  outBackPtr: number;
  outCountsPtr: number;
} | null = null;

/** Lazily allocates or reuses linear-memory scratch buffers in `wasm` for polygon splitting. */
function ensureBspWasmScratch(wasm: BspWasmExports) {
  if (bspWasmScratch && bspWasmScratch.wasm === wasm) {
    return bspWasmScratch;
  }
  const alloc =
    typeof wasm.alloc === "function"
      ? wasm.alloc
      : typeof wasm.__new === "function"
        ? (bytes: number): number => wasm.__new!(bytes, 0)
        : null;
  if (!alloc) return null;
  bspWasmScratch = {
    wasm,
    inVertsPtr: alloc(64 * 3 * 8),
    planeNormalPtr: alloc(3 * 8),
    outFrontPtr: alloc(64 * 3 * 8),
    outBackPtr: alloc(64 * 3 * 8),
    outCountsPtr: alloc(2 * 4),
  };
  return bspWasmScratch;
}

let sharedTypesBuffer = new Int32Array(64);
function getTypesBuffer(size: number): Int32Array {
  if (sharedTypesBuffer.length < size) {
    let nextCap = sharedTypesBuffer.length * 2;
    while (nextCap < size) nextCap *= 2;
    sharedTypesBuffer = new Int32Array(nextCap);
  }
  return sharedTypesBuffer;
}

/**
 * Splits a convex `CsgPolygon` against a partitioning `CsgPlane`, routing the polygon
 * (or its clipped fragments) into `coplanarFront`, `coplanarBack`, `front`, or `back`.
 *
 * Uses the WebAssembly `cad_bsp_split_polygon` kernel for polygons with `<= 32` vertices
 * and falls back to an exact Sutherland-Hodgman edge-clipping loop in TypeScript.
 */
export function splitPolygon(
  plane: CsgPlane,
  polygon: CsgPolygon,
  coplanarFront: CsgPolygon[],
  coplanarBack: CsgPolygon[],
  front: CsgPolygon[],
  back: CsgPolygon[],
): void {
  const nx = plane.normal[0];
  const ny = plane.normal[1];
  const nz = plane.normal[2];
  const w = plane.w;
  const nVerts = polygon.vertices.length;

  // 1. WebAssembly fast-path for larger convex polygons (9..32 vertices); small triangles/quads run faster inline in TS
  const wasm = nVerts > 8 && nVerts <= 32 ? getBspWasmExports() : null;
  const sc = wasm && typeof wasm.cad_bsp_split_polygon === "function" ? ensureBspWasmScratch(wasm) : null;
  if (wasm && typeof wasm.cad_bsp_split_polygon === "function" && sc) {
    const buf = wasm.memory.buffer as ArrayBuffer;
    const inView = new Float64Array(buf, sc.inVertsPtr, nVerts * 3);
    for (let i = 0; i < nVerts; i++) {
      const v = polygon.vertices[i]!;
      const off = i * 3;
      inView[off] = v.pos[0];
      inView[off + 1] = v.pos[1];
      inView[off + 2] = v.pos[2];
    }
    const pnView = new Float64Array(buf, sc.planeNormalPtr, 3);
    pnView[0] = nx;
    pnView[1] = ny;
    pnView[2] = nz;

    // Classify and clip the polygon in linear memory; returns bitmask of {COPLANAR, FRONT, BACK, SPANNING}
    const polyType: number = wasm.cad_bsp_split_polygon(
      nVerts,
      sc.inVertsPtr,
      sc.planeNormalPtr,
      w,
      sc.outFrontPtr,
      sc.outBackPtr,
      sc.outCountsPtr,
    );

    if (polyType === COPLANAR) {
      // Orient coplanar polygon by normal alignment with the splitting plane
      const dot = nx * polygon.plane.normal[0] + ny * polygon.plane.normal[1] + nz * polygon.plane.normal[2];
      if (dot > 0) coplanarFront.push(polygon);
      else coplanarBack.push(polygon);
      return;
    }
    if (polyType === FRONT) {
      front.push(polygon);
      return;
    }
    if (polyType === BACK) {
      back.push(polygon);
      return;
    }
    if (polyType === SPANNING) {
      const pNorm = polygon.plane.normal;
      let isFlatShaded = true;
      for (let i = 0; i < nVerts; i++) {
        const vn = polygon.vertices[i]!.normal;
        if (
          Math.abs(vn[0] - pNorm[0]) > 1e-5 ||
          Math.abs(vn[1] - pNorm[1]) > 1e-5 ||
          Math.abs(vn[2] - pNorm[2]) > 1e-5
        ) {
          isFlatShaded = false;
          break;
        }
      }
      if (isFlatShaded) {
        // Reconstruct clipped front and back polygons from the WASM output buffers
        const counts = new Int32Array(wasm.memory.buffer, sc.outCountsPtr, 2);
        const fCount = counts[0]!;
        const bCount = counts[1]!;
        if (fCount >= 3) {
          const fView = new Float64Array(wasm.memory.buffer, sc.outFrontPtr, fCount * 3);
          const fVerts: CsgVertex[] = new Array(fCount);
          for (let i = 0; i < fCount; i++) {
            const off = i * 3;
            fVerts[i] = {
              pos: [fView[off]!, fView[off + 1]!, fView[off + 2]!],
              normal: [pNorm[0], pNorm[1], pNorm[2]],
            };
          }
          const fp = createPolygon(fVerts, polygon.tagIndex, polygon.plane);
          if (fp) front.push(fp);
        }
        if (bCount >= 3) {
          const bView = new Float64Array(wasm.memory.buffer, sc.outBackPtr, bCount * 3);
          const bVerts: CsgVertex[] = new Array(bCount);
          for (let i = 0; i < bCount; i++) {
            const off = i * 3;
            bVerts[i] = {
              pos: [bView[off]!, bView[off + 1]!, bView[off + 2]!],
              normal: [pNorm[0], pNorm[1], pNorm[2]],
            };
          }
          const bp = createPolygon(bVerts, polygon.tagIndex, polygon.plane);
          if (bp) back.push(bp);
        }
        return;
      }
    }
  }

  // 2. TypeScript fallback: classify each vertex against the plane with tolerance CSG_EPSILON
  let polygonType = 0;
  const types = getTypesBuffer(nVerts);

  for (let i = 0; i < nVerts; i++) {
    const pos = polygon.vertices[i]!.pos;
    const t = nx * pos[0] + ny * pos[1] + nz * pos[2] - w;
    const type = t < -CSG_EPSILON ? BACK : t > CSG_EPSILON ? FRONT : COPLANAR;
    polygonType |= type;
    types[i] = type;
  }

  // 3. Dispatch according to the combined vertex classification bitmask
  switch (polygonType) {
    case COPLANAR: {
      const dot = nx * polygon.plane.normal[0] + ny * polygon.plane.normal[1] + nz * polygon.plane.normal[2];
      if (dot > 0) {
        coplanarFront.push(polygon);
      } else {
        coplanarBack.push(polygon);
      }
      break;
    }
    case FRONT: {
      front.push(polygon);
      break;
    }
    case BACK: {
      back.push(polygon);
      break;
    }
    case SPANNING: {
      // Walk polygon edges and linearly interpolate intersection vertices where an edge crosses the plane
      const f: CsgVertex[] = [];
      const b: CsgVertex[] = [];
      const len = polygon.vertices.length;
      for (let i = 0; i < len; i++) {
        const j = (i + 1) % len;
        const ti = types[i]!;
        const tj = types[j]!;
        const vi = polygon.vertices[i]!;
        const vj = polygon.vertices[j]!;

        if (ti !== BACK) f.push(vi);
        if (ti !== FRONT) b.push(ti !== BACK ? cloneVertex(vi) : vi);

        if ((ti | tj) === SPANNING) {
          const d0 = nx * vi.pos[0] + ny * vi.pos[1] + nz * vi.pos[2];
          const d1 = nx * vj.pos[0] + ny * vj.pos[1] + nz * vj.pos[2];
          const denom = d1 - d0;
          const t = Math.abs(denom) > 1e-12 ? Math.max(0, Math.min(1, (w - d0) / denom)) : 0.5;
          const vMid = interpolateVertex(vi, vj, t);
          f.push(vMid);
          b.push(cloneVertex(vMid));
        }
      }
      if (f.length >= 3) {
        const fp = createPolygon(f, polygon.tagIndex, polygon.plane);
        if (fp) front.push(fp);
      }
      if (b.length >= 3) {
        const bp = createPolygon(b, polygon.tagIndex, polygon.plane);
        if (bp) back.push(bp);
      }
      break;
    }
  }
}

/**
 * 3D Binary Space Partitioning (BSP) tree node used for exact polygon clipping
 * in constructive solid geometry boolean operations (`Union`, `Subtract`, `Intersect`).
 */
export class CsgBspNode {
  /** Splitting plane for this BSP subtree. */
  private plane: CsgPlane | null = null;
  /** Front half-space child subtree (`normal · x - w > 0`). */
  private front: CsgBspNode | null = null;
  /** Back half-space child subtree (`normal · x - w < 0`). */
  private back: CsgBspNode | null = null;
  /** Coplanar polygons lying on `plane`. */
  private polygons: CsgPolygon[] = [];

  /** Creates a BSP node and optionally partitions `polygons` into the subtree. */
  constructor(polygons?: CsgPolygon[]) {
    if (polygons && polygons.length > 0) {
      this.build(polygons, 0);
    }
  }

  /** Flips solid and empty space across the entire BSP subtree iteratively. */
  public invert(): void {
    const stack: CsgBspNode[] = [this];
    while (stack.length > 0) {
      const node = stack.pop()!;
      for (let i = 0; i < node.polygons.length; i++) {
        flipPolygon(node.polygons[i]!);
      }
      if (node.plane) {
        node.plane = flipPlane(node.plane);
      }
      const temp = node.front;
      node.front = node.back;
      node.back = temp;
      if (node.front) stack.push(node.front);
      if (node.back) stack.push(node.back);
    }
  }

  /** Iteratively removes all fragments of `polygons` that lie inside this BSP tree's solid volume. */
  public clipPolygons(polygons: CsgPolygon[]): CsgPolygon[] {
    if (!this.plane) return polygons.slice();
    const result: CsgPolygon[] = [];
    const stack: { node: CsgBspNode; polys: CsgPolygon[] }[] = [{ node: this, polys: polygons }];

    while (stack.length > 0) {
      const { node, polys } = stack.pop()!;
      if (!node.plane) {
        for (let i = 0; i < polys.length; i++) {
          result.push(polys[i]!);
        }
        continue;
      }

      const front: CsgPolygon[] = [];
      const back: CsgPolygon[] = [];
      for (let i = 0; i < polys.length; i++) {
        splitPolygon(node.plane, polys[i]!, front, back, front, back);
      }

      if (front.length > 0) {
        if (node.front) {
          stack.push({ node: node.front, polys: front });
        } else {
          for (let i = 0; i < front.length; i++) {
            result.push(front[i]!);
          }
        }
      }
      if (back.length > 0 && node.back) {
        stack.push({ node: node.back, polys: back });
      }
    }

    return result;
  }

  /** Clips all polygons stored in this BSP tree against another BSP tree `bsp`. */
  public clipTo(bsp: CsgBspNode): void {
    const stack: CsgBspNode[] = [this];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node.polygons.length > 0) {
        node.polygons = bsp.clipPolygons(node.polygons);
      }
      if (node.front) stack.push(node.front);
      if (node.back) stack.push(node.back);
    }
  }

  /** Collects and returns all polygons stored in this BSP subtree. */
  public allPolygons(out?: CsgPolygon[]): CsgPolygon[] {
    const polys = out ?? [];
    const stack: CsgBspNode[] = [this];
    while (stack.length > 0) {
      const node = stack.pop()!;
      for (let i = 0; i < node.polygons.length; i++) {
        polys.push(node.polygons[i]!);
      }
      if (node.back) stack.push(node.back);
      if (node.front) stack.push(node.front);
    }
    return polys;
  }

  /** Incrementally inserts `polygons` into this BSP subtree iteratively up to `MAX_BSP_DEPTH`. */
  public build(polygons: CsgPolygon[], depth = 0): void {
    if (polygons.length === 0) return;
    const stack: { node: CsgBspNode; polys: CsgPolygon[]; depth: number }[] = [{ node: this, polys: polygons, depth }];

    while (stack.length > 0) {
      const { node, polys, depth: d } = stack.pop()!;
      if (polys.length === 0) continue;
      if (d >= MAX_BSP_DEPTH) {
        for (let i = 0; i < polys.length; i++) {
          node.polygons.push(polys[i]!);
        }
        continue;
      }

      if (!node.plane) {
        // Choose a splitting plane near the middle of the polygon list
        const midIdx = Math.floor(polys.length / 2);
        const mp = polys[midIdx]!;
        node.plane = {
          normal: [mp.plane.normal[0], mp.plane.normal[1], mp.plane.normal[2]],
          w: mp.plane.w,
        };
      }

      const front: CsgPolygon[] = [];
      const back: CsgPolygon[] = [];

      for (let i = 0; i < polys.length; i++) {
        splitPolygon(node.plane, polys[i]!, node.polygons, node.polygons, front, back);
      }

      if (back.length > 0) {
        if (!node.back) node.back = new CsgBspNode();
        stack.push({ node: node.back, polys: back, depth: d + 1 });
      }
      if (front.length > 0) {
        if (!node.front) node.front = new CsgBspNode();
        stack.push({ node: node.front, polys: front, depth: d + 1 });
      }
    }
  }
}

/** Axis-aligned bounding box of a polygon soup for broad-phase CSG culling. */
interface PolyBounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

/** Computes the axis-aligned bounding box enclosing all vertices in `polys`. */
function computePolygonBounds(polys: CsgPolygon[]): PolyBounds {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity;
  let maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (let i = 0; i < polys.length; i++) {
    const verts = polys[i]!.vertices;
    for (let j = 0; j < verts.length; j++) {
      const p = verts[j]!.pos;
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
      if (p[2] < minZ) minZ = p[2];
      if (p[2] > maxZ) maxZ = p[2];
    }
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

/** Returns true if two axis-aligned bounding boxes overlap within `CSG_EPSILON`. */
function boundsOverlap(a: PolyBounds, b: PolyBounds): boolean {
  return (
    a.maxX >= b.minX - CSG_EPSILON &&
    a.minX <= b.maxX + CSG_EPSILON &&
    a.maxY >= b.minY - CSG_EPSILON &&
    a.minY <= b.maxY + CSG_EPSILON &&
    a.maxZ >= b.minZ - CSG_EPSILON &&
    a.minZ <= b.maxZ + CSG_EPSILON
  );
}

/**
 * Validates and counts packed triangles for a flat-shaded `CsgPolygon[]` mesh with uniform `tagIndex`.
 * Returns `null` if any polygon is invalid, non-flat-shaded, or has a different `tagIndex`.
 */
function countFlatUniformPolygons(
  polys: CsgPolygon[],
  expectedTag: number,
): { numVerts: number; numTris: number } | null {
  let numVerts = 0;
  let numTris = 0;
  for (let i = 0; i < polys.length; i++) {
    const poly = polys[i]!;
    if (poly.tagIndex !== expectedTag) return null;
    const verts = poly.vertices;
    if (verts.length < 3) return null;
    const pn = poly.plane.normal;
    if (
      !Number.isFinite(pn[0]) ||
      !Number.isFinite(pn[1]) ||
      !Number.isFinite(pn[2]) ||
      !Number.isFinite(poly.plane.w)
    ) {
      return null;
    }
    for (let j = 0; j < verts.length; j++) {
      const v = verts[j]!;
      if (!Number.isFinite(v.pos[0]) || !Number.isFinite(v.pos[1]) || !Number.isFinite(v.pos[2])) {
        return null;
      }
      if (
        Math.abs(v.normal[0] - pn[0]) > 1e-4 ||
        Math.abs(v.normal[1] - pn[1]) > 1e-4 ||
        Math.abs(v.normal[2] - pn[2]) > 1e-4
      ) {
        return null;
      }
    }
    numVerts += verts.length;
    numTris += verts.length - 2;
  }
  return { numVerts, numTris };
}

function packPolygonsIntoWasm(polys: CsgPolygon[], vertsView: Float64Array, idxView: Uint32Array): void {
  let vCursor = 0;
  let tCursor = 0;
  for (let i = 0; i < polys.length; i++) {
    const verts = polys[i]!.vertices;
    const baseV = vCursor;
    for (let j = 0; j < verts.length; j++) {
      const p = verts[j]!.pos;
      const vOff = vCursor * 3;
      vertsView[vOff] = p[0];
      vertsView[vOff + 1] = p[1];
      vertsView[vOff + 2] = p[2];
      vCursor++;
    }
    for (let k = 1; k < verts.length - 1; k++) {
      const tOff = tCursor * 3;
      idxView[tOff] = baseV;
      idxView[tOff + 1] = baseV + k;
      idxView[tOff + 2] = baseV + k + 1;
      tCursor++;
    }
  }
}

/**
 * Executes whole-tree CSG boolean (`op`: 0=union, 1=subtract, 2=intersect) in WASM linear memory.
 * Falls back (`null`) when WASM exports are unavailable, polygons carry mixed per-face tags
 * (since `cad_csg_boolean` does not carry per-face tag indices), or normals are smooth/non-flat.
 */
function tryWasmCsgBoolean(op: 0 | 1 | 2, leftPolys: CsgPolygon[], rightPolys: CsgPolygon[]): CsgPolygon[] | null {
  // The runtime WASM BSP kernel truncates trees at depth 64, which leaves convex meshes
  // with >64 non-coplanar faces (e.g. spheres) unclipped. Route larger meshes to the
  // unbounded iterative TS BSP path.
  if (leftPolys.length > 48 || rightPolys.length > 48) {
    return null;
  }
  const wasm = getBspWasmExports();
  if (!wasm || typeof wasm.cad_csg_boolean !== "function" || typeof wasm.cad_free_buffer !== "function") {
    return null;
  }
  const allocator = getWasmAllocator(wasm);
  if (!allocator) return null;

  const uniformTag = leftPolys[0]?.tagIndex ?? rightPolys[0]?.tagIndex ?? 0;
  const statsA = countFlatUniformPolygons(leftPolys, uniformTag);
  if (!statsA || statsA.numTris <= 0) return null;
  const statsB = countFlatUniformPolygons(rightPolys, uniformTag);
  if (!statsB || statsB.numTris <= 0) return null;

  let vertsAPtr = 0;
  let idxAPtr = 0;
  let vertsBPtr = 0;
  let idxBPtr = 0;
  let outMetaPtr = 0;
  let outVertsPtr = 0;
  let outIdxPtr = 0;

  try {
    vertsAPtr = allocator.alloc(statsA.numVerts * 24);
    idxAPtr = allocator.alloc(statsA.numTris * 12);
    vertsBPtr = allocator.alloc(statsB.numVerts * 24);
    idxBPtr = allocator.alloc(statsB.numTris * 12);
    outMetaPtr = allocator.alloc(16);
    if (!vertsAPtr || !idxAPtr || !vertsBPtr || !idxBPtr || !outMetaPtr) {
      return null;
    }

    const buf = wasm.memory.buffer as ArrayBuffer;
    packPolygonsIntoWasm(
      leftPolys,
      new Float64Array(buf, vertsAPtr, statsA.numVerts * 3),
      new Uint32Array(buf, idxAPtr, statsA.numTris * 3),
    );
    packPolygonsIntoWasm(
      rightPolys,
      new Float64Array(buf, vertsBPtr, statsB.numVerts * 3),
      new Uint32Array(buf, idxBPtr, statsB.numTris * 3),
    );

    const ret = wasm.cad_csg_boolean(
      op,
      vertsAPtr,
      idxAPtr,
      statsA.numTris,
      vertsBPtr,
      idxBPtr,
      statsB.numTris,
      outMetaPtr,
    );
    if (ret < 0) return null;

    const metaBuf = wasm.memory.buffer as ArrayBuffer;
    const meta = new Int32Array(metaBuf, outMetaPtr, 4);
    outVertsPtr = meta[0]! >>> 0;
    outIdxPtr = meta[1]! >>> 0;
    const numOutVerts = meta[2]!;
    const numOutTris = meta[3]!;

    if (ret === 0 || numOutTris <= 0 || outVertsPtr === 0 || outIdxPtr === 0) {
      return [];
    }

    const vView = new Float64Array(metaBuf, outVertsPtr, numOutVerts * 3);
    const iView = new Uint32Array(metaBuf, outIdxPtr, numOutTris * 3);
    const result: CsgPolygon[] = [];

    for (let t = 0; t < numOutTris; t++) {
      const tOff = t * 3;
      const i0 = iView[tOff]! * 3;
      const i1 = iView[tOff + 1]! * 3;
      const i2 = iView[tOff + 2]! * 3;

      const p0: [number, number, number] = [vView[i0]!, vView[i0 + 1]!, vView[i0 + 2]!];
      const p1: [number, number, number] = [vView[i1]!, vView[i1 + 1]!, vView[i1 + 2]!];
      const p2: [number, number, number] = [vView[i2]!, vView[i2 + 1]!, vView[i2 + 2]!];

      const plane = planeFromPoints(p0, p1, p2);
      if (!plane) continue;
      const n = plane.normal;
      result.push({
        vertices: [
          { pos: p0, normal: [n[0], n[1], n[2]] },
          { pos: p1, normal: [n[0], n[1], n[2]] },
          { pos: p2, normal: [n[0], n[1], n[2]] },
        ],
        plane,
        tagIndex: uniformTag,
      });
    }

    return result;
  } catch {
    return null;
  } finally {
    if (outVertsPtr) wasm.cad_free_buffer(outVertsPtr);
    if (outIdxPtr) wasm.cad_free_buffer(outIdxPtr);
    if (outMetaPtr) allocator.free(outMetaPtr);
    if (idxBPtr) allocator.free(idxBPtr);
    if (vertsBPtr) allocator.free(vertsBPtr);
    if (idxAPtr) allocator.free(idxAPtr);
    if (vertsAPtr) allocator.free(vertsAPtr);
  }
}

/** Computes the boolean CSG union ($A \cup B$) of two closed polygon meshes using 3D BSP clipping. */
export function csgUnion(leftPolys: CsgPolygon[], rightPolys: CsgPolygon[]): CsgPolygon[] {
  if (leftPolys.length === 0) return rightPolys.map(clonePolygon);
  if (rightPolys.length === 0) return leftPolys.map(clonePolygon);

  const boundsA = computePolygonBounds(leftPolys);
  const boundsB = computePolygonBounds(rightPolys);
  if (!boundsOverlap(boundsA, boundsB)) {
    return [...leftPolys.map(clonePolygon), ...rightPolys.map(clonePolygon)];
  }

  const wasmResult = tryWasmCsgBoolean(0, leftPolys, rightPolys);
  if (wasmResult !== null) return wasmResult;

  const a = new CsgBspNode(leftPolys.map(clonePolygon));
  const b = new CsgBspNode(rightPolys.map(clonePolygon));
  a.clipTo(b);
  b.clipTo(a);
  b.invert();
  b.clipTo(a);
  b.invert();
  a.build(b.allPolygons());
  return a.allPolygons();
}

/** Computes the boolean CSG difference ($A \setminus B$) of two closed polygon meshes using 3D BSP clipping. */
export function csgSubtract(leftPolys: CsgPolygon[], rightPolys: CsgPolygon[]): CsgPolygon[] {
  if (leftPolys.length === 0) return [];
  if (rightPolys.length === 0) return leftPolys.map(clonePolygon);

  const boundsA = computePolygonBounds(leftPolys);
  const boundsB = computePolygonBounds(rightPolys);
  if (!boundsOverlap(boundsA, boundsB)) {
    return leftPolys.map(clonePolygon);
  }

  const wasmResult = tryWasmCsgBoolean(1, leftPolys, rightPolys);
  if (wasmResult !== null) return wasmResult;

  const a = new CsgBspNode(leftPolys.map(clonePolygon));
  const b = new CsgBspNode(rightPolys.map(clonePolygon));
  a.invert();
  a.clipTo(b);
  b.clipTo(a);
  b.invert();
  b.clipTo(a);
  b.invert();
  a.build(b.allPolygons());
  a.invert();
  return a.allPolygons();
}

/** Computes the boolean CSG intersection ($A \cap B$) of two closed polygon meshes using 3D BSP clipping. */
export function csgIntersect(leftPolys: CsgPolygon[], rightPolys: CsgPolygon[]): CsgPolygon[] {
  if (leftPolys.length === 0 || rightPolys.length === 0) return [];

  const boundsA = computePolygonBounds(leftPolys);
  const boundsB = computePolygonBounds(rightPolys);
  if (!boundsOverlap(boundsA, boundsB)) {
    return [];
  }

  const wasmResult = tryWasmCsgBoolean(2, leftPolys, rightPolys);
  if (wasmResult !== null) return wasmResult;

  const a = new CsgBspNode(leftPolys.map(clonePolygon));
  const b = new CsgBspNode(rightPolys.map(clonePolygon));
  a.invert();
  b.clipTo(a);
  b.invert();
  a.clipTo(b);
  b.clipTo(a);
  a.build(b.allPolygons());
  a.invert();
  return a.allPolygons();
}

/**
 * Computes exact signed volume and total surface area of a watertight triangle mesh
 * using the divergence theorem (signed tetrahedral volume from the origin).
 */
export function computeMeshVolumeAndArea(mesh: ManifoldSurfaceMesh): {
  volume: number;
  surfaceArea: number;
} {
  const { vertices, indices } = mesh;
  if (indices.length === 0 || vertices.length === 0) {
    return { volume: 0, surfaceArea: 0 };
  }

  const numVerts = Math.floor(vertices.length / 3);
  const numTris = Math.floor(indices.length / 3);
  const wasm = indices.length % 3 === 0 && numTris > 0 && numVerts > 0 ? getBspWasmExports() : null;
  const allocator = wasm && typeof wasm.cad_mesh_volume_area === "function" ? getWasmAllocator(wasm) : null;

  if (wasm && typeof wasm.cad_mesh_volume_area === "function" && allocator) {
    let vertsPtr = 0;
    let idxPtr = 0;
    let outPtr = 0;
    try {
      vertsPtr = allocator.alloc(numVerts * 24);
      idxPtr = allocator.alloc(numTris * 12);
      outPtr = allocator.alloc(16);
      if (vertsPtr && idxPtr && outPtr) {
        const buf = wasm.memory.buffer as ArrayBuffer;
        const vertsView = new Float64Array(buf, vertsPtr, numVerts * 3);
        let valid = true;
        for (let i = 0; i < numVerts * 3; i++) {
          const val = vertices[i]!;
          if (!Number.isFinite(val)) {
            valid = false;
            break;
          }
          vertsView[i] = val;
        }
        if (valid) {
          const idxView = new Uint32Array(buf, idxPtr, numTris * 3);
          for (let i = 0; i < numTris * 3; i++) {
            const idx = indices[i]!;
            if (idx >= numVerts) {
              valid = false;
              break;
            }
            idxView[i] = idx;
          }
        }
        if (valid) {
          wasm.cad_mesh_volume_area(vertsPtr, idxPtr, numTris, outPtr);
          const outView = new Float64Array(wasm.memory.buffer as ArrayBuffer, outPtr, 2);
          const volume = outView[0]!;
          const surfaceArea = outView[1]!;
          if (Number.isFinite(volume) && Number.isFinite(surfaceArea)) {
            return { volume, surfaceArea };
          }
        }
      }
    } catch {
      // Fallback to TypeScript implementation
    } finally {
      if (outPtr) allocator.free(outPtr);
      if (idxPtr) allocator.free(idxPtr);
      if (vertsPtr) allocator.free(vertsPtr);
    }
  }

  let signedVol6 = 0;
  let totalArea = 0;

  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i]! * 3;
    const i1 = indices[i + 1]! * 3;
    const i2 = indices[i + 2]! * 3;

    const x0 = vertices[i0]!,
      y0 = vertices[i0 + 1]!,
      z0 = vertices[i0 + 2]!;
    const x1 = vertices[i1]!,
      y1 = vertices[i1 + 1]!,
      z1 = vertices[i1 + 2]!;
    const x2 = vertices[i2]!,
      y2 = vertices[i2 + 1]!,
      z2 = vertices[i2 + 2]!;

    // Cross product p1 x p2 for signed tetrahedron volume with origin
    const cx = y1 * z2 - z1 * y2;
    const cy = z1 * x2 - x1 * z2;
    const cz = x1 * y2 - y1 * x2;
    signedVol6 += x0 * cx + y0 * cy + z0 * cz;

    // Triangle surface area = 0.5 * ||(p1 - p0) x (p2 - p0)||
    const ux = x1 - x0,
      uy = y1 - y0,
      uz = z1 - z0;
    const vx = x2 - x0,
      vy = y2 - y0,
      vz = z2 - z0;
    const nx = uy * vz - uz * vy;
    const ny = uz * vx - ux * vz;
    const nz = ux * vy - uy * vx;
    totalArea += 0.5 * Math.hypot(nx, ny, nz);
  }

  return {
    volume: Math.abs(signedVol6) / 6.0,
    surfaceArea: totalArea,
  };
}

/** Computes exact signed volume of a watertight triangle mesh via `computeMeshVolumeAndArea`. */
export function computeMeshVolume(mesh: ManifoldSurfaceMesh): number {
  return computeMeshVolumeAndArea(mesh).volume;
}

/** Computes total surface area of a triangle mesh via `computeMeshVolumeAndArea`. */
export function computeMeshSurfaceArea(mesh: ManifoldSurfaceMesh): number {
  return computeMeshVolumeAndArea(mesh).surfaceArea;
}
