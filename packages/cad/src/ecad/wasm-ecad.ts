// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Isomorphic (Node + Browser + WebWorker) TypeScript wrapper for ECAD WASM kernels
 * in `pcb_kernel.wasm`:
 *   - `wasmEcadAstarRouteGrid`: multi-layer octilinear PCB grid A* routing
 *   - `wasmEcadZoneFillRasterize`: 2D copper zone rasterization & BFS component labeling
 */

import { PCB_KERNEL_WASM_BASE64 } from "./pcb-wasm-bytes.generated.js";

export const ASTAR_FLAG_STATIC_BLOCKED = 1;
export const ASTAR_FLAG_OWN_CENTER = 2;
export const ASTAR_FLAG_OCC_BLOCKED = 4;

export enum ZonePadShapeCode {
  Circle = 0,
  Rect = 1,
  Oval = 2,
  RoundRect = 3,
}

interface RawEcadWasmExports {
  readonly memory: WebAssembly.Memory;
  ecad_alloc(bytes: number): number;
  ecad_free(ptr: number): void;
  ecad_astarRouteGrid(
    nx: number,
    ny: number,
    nz: number,
    gridStepMm: number,
    viaCost: number,
    bendCost: number,
    maxExpansions: number,
    goalCenterGx: number,
    goalCenterGy: number,
    cellFlagsPtr: number,
    cellCostPtr: number,
    viaFlagsPtr: number,
    viaCostPtr: number,
    startCellsPtr: number,
    startCount: number,
    goalCellsPtr: number,
    goalCount: number,
    outPathPtr: number,
    outPathCap: number,
  ): number;
  ecad_zoneFillRasterize(
    nx: number,
    ny: number,
    minX: number,
    minY: number,
    stepX: number,
    stepY: number,
    zoneVertsPtr: number,
    zoneVertCount: number,
    outlineVertsPtr: number,
    outlineVertCount: number,
    holeVertsPtr: number,
    holeMetaPtr: number,
    holeCount: number,
    segPtr: number,
    segCount: number,
    padPtr: number,
    padCount: number,
    thermalPadPtr: number,
    thermalPadCount: number,
    outMaskPtr: number,
    outCompIdsPtr: number,
    outCompCountsPtr: number,
    outCompAnchoredPtr: number,
    seedCellsPtr: number,
    seedCount: number,
  ): number;
}

function decodeBase64(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = globalThis.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

let cachedModule: WebAssembly.Module | null = null;
let cachedExports: RawEcadWasmExports | null = null;

function getEcadWasmExports(): RawEcadWasmExports {
  if (cachedExports) return cachedExports;
  const g = globalThis as Record<string, unknown>;
  let shared = g["__msKernelCoreExports"] as RawEcadWasmExports | undefined;
  if (!shared && typeof process !== "undefined") {
    const proc = process as unknown as { getBuiltinModule?: (id: string) => unknown };
    const fs = proc.getBuiltinModule?.("node:fs") as typeof import("node:fs") | undefined;
    const path = proc.getBuiltinModule?.("node:path") as typeof import("node:path") | undefined;
    const url = proc.getBuiltinModule?.("node:url") as typeof import("node:url") | undefined;
    if (fs && path && url) {
      const here = path.dirname(url.fileURLToPath(import.meta.url));
      const candidates = [
        path.resolve(here, "../../../../packages/dsl/dist/modelscript-core.wasm"),
        path.resolve(here, "../../../../dsl/dist/modelscript-core.wasm"),
        path.resolve(here, "../../../dsl/dist/modelscript-core.wasm"),
        path.resolve(process.cwd(), "packages/dsl/dist/modelscript-core.wasm"),
      ];
      const found = candidates.find((p) => fs.existsSync(p));
      if (found) {
        const mod = new WebAssembly.Module(fs.readFileSync(found));
        const inst = new WebAssembly.Instance(mod, {
          env: {
            abort(_msg: number, _file: number, line: number, col: number) {
              throw new Error(`modelscript-core.wasm abort at ${line}:${col}`);
            },
            trace: () => {},
            seed: () => 0.5,
          },
          engine: { debugLog: () => {} },
        });
        shared = inst.exports as unknown as RawEcadWasmExports;
        g["__msKernelCoreExports"] = shared;
      }
    }
  }
  if (shared && typeof shared.ecad_alloc === "function") {
    cachedExports = shared;
    return cachedExports;
  }
  if (!cachedModule) {
    const bytes = decodeBase64(PCB_KERNEL_WASM_BASE64);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    cachedModule = new WebAssembly.Module(copy);
  }
  const instance = new WebAssembly.Instance(cachedModule, {
    env: {
      abort(_msg: number, _file: number, line: number, col: number) {
        throw new Error(`pcb_kernel.wasm abort at ${line}:${col}`);
      },
    },
  });
  cachedExports = instance.exports as unknown as RawEcadWasmExports;
  return cachedExports;
}

export function isEcadWasmAvailable(): boolean {
  try {
    const raw = getEcadWasmExports();
    return (
      typeof raw.ecad_alloc === "function" &&
      typeof raw.ecad_free === "function" &&
      typeof raw.ecad_astarRouteGrid === "function" &&
      typeof raw.ecad_zoneFillRasterize === "function"
    );
  } catch {
    return false;
  }
}

// ── 1. Multi-Layer Grid A* Wrapper ───────────────────────────────────────────

export interface WasmAstarRouteGridInput {
  nx: number;
  ny: number;
  nz: number;
  gridStepMm: number;
  viaCost: number;
  bendCost: number;
  maxExpansions?: number | undefined;
  goalCenterGx: number;
  goalCenterGy: number;
  /**
   * Per-cell bitflags (`u8[nx * ny * nz]`):
   *   - bit 0 (`1`): statically blocked (goal cells override)
   *   - bit 1 (`2`): own-net center cell (`0.15x` step cost)
   *   - bit 2 (`4`): occupancy/congestion blocked (strict non-overlap)
   */
  cellFlags?: Uint8Array | undefined;
  /**
   * Alternative net-ID occupancy (`i32[nx * ny * nz]`) when `cellFlags` is omitted.
   * With `targetNetId` specified, `-1` and `targetNetId` are free; others are blocked.
   * Without `targetNetId`, `0` is free and nonzero values are blocked.
   */
  occupancy?: Int32Array | undefined;
  targetNetId?: number | undefined;
  /** Optional additive congestion + history cost (`f32[nx * ny * nz]`). */
  cellCost?: Float32Array | undefined;
  /** Optional planar via-block mask (`u8[nx * ny]`, nonzero blocks via). */
  viaFlags?: Uint8Array | undefined;
  /** Optional additive via congestion + history cost (`f32[nx * ny]`). */
  viaCostGrid?: Float32Array | undefined;
  /** Start cell linear indices (`z * nx * ny + y * nx + x`). */
  startCells: Int32Array | readonly number[];
  /** Goal cell linear indices (`z * nx * ny + y * nx + x`). */
  goalCells: Int32Array | readonly number[];
}

function toInt32Array(arr: Int32Array | readonly number[]): Int32Array {
  if (arr instanceof Int32Array) return arr;
  const out = new Int32Array(arr.length);
  for (let i = 0; i < arr.length; i++) out[i] = arr[i]!;
  return out;
}

function buildFlagsFromOccupancy(occupancy: Int32Array, targetNetId: number | undefined): Uint8Array {
  const out = new Uint8Array(occupancy.length);
  if (targetNetId === undefined) {
    for (let i = 0; i < occupancy.length; i++) {
      if (occupancy[i] !== 0) out[i] = ASTAR_FLAG_STATIC_BLOCKED;
    }
  } else {
    for (let i = 0; i < occupancy.length; i++) {
      const v = occupancy[i]!;
      if (v !== -1 && v !== targetNetId) out[i] = ASTAR_FLAG_STATIC_BLOCKED;
    }
  }
  return out;
}

/**
 * Runs multi-layer octilinear grid A* in `pcb_kernel.wasm`.
 * Returns packed `[x0, y0, layer0, x1, y1, layer1, ...]` waypoints (`Int32Array`)
 * from start to goal, or `null` if no path exists.
 */
export function wasmEcadAstarRouteGrid(input: WasmAstarRouteGridInput): Int32Array | null {
  const { nx, ny, nz } = input;
  const planeSize = nx * ny;
  const totalCells = planeSize * nz;
  if (nx <= 0 || ny <= 0 || nz <= 0 || totalCells <= 0) return null;

  const startArr = toInt32Array(input.startCells);
  const goalArr = toInt32Array(input.goalCells);
  if (startArr.length === 0 || goalArr.length === 0) return null;

  const cellFlags =
    input.cellFlags ??
    (input.occupancy ? buildFlagsFromOccupancy(input.occupancy, input.targetNetId) : new Uint8Array(totalCells));
  if (cellFlags.length < totalCells) {
    throw new Error(`wasmEcadAstarRouteGrid: cellFlags length (${cellFlags.length}) < totalCells (${totalCells})`);
  }

  const maxExpansions = Math.max(1, input.maxExpansions ?? Math.max(40_000, totalCells * 2));
  const outPathCap = Math.max(1, Math.min(totalCells, maxExpansions));

  const raw = getEcadWasmExports();

  let cellFlagsPtr = 0;
  let cellCostPtr = 0;
  let viaFlagsPtr = 0;
  let viaCostPtr = 0;
  let startCellsPtr = 0;
  let goalCellsPtr = 0;
  let outPathPtr = 0;

  try {
    // CRITICAL: Allocate ALL WASM buffers BEFORE constructing any TypedArray view on memory.buffer
    cellFlagsPtr = raw.ecad_alloc(totalCells) >>> 0;
    if (input.cellCost && input.cellCost.length >= totalCells) {
      cellCostPtr = raw.ecad_alloc(totalCells * 4) >>> 0;
    }
    if (input.viaFlags && input.viaFlags.length >= planeSize) {
      viaFlagsPtr = raw.ecad_alloc(planeSize) >>> 0;
    }
    if (input.viaCostGrid && input.viaCostGrid.length >= planeSize) {
      viaCostPtr = raw.ecad_alloc(planeSize * 4) >>> 0;
    }
    startCellsPtr = raw.ecad_alloc(startArr.length * 4) >>> 0;
    goalCellsPtr = raw.ecad_alloc(goalArr.length * 4) >>> 0;
    outPathPtr = raw.ecad_alloc(outPathCap * 3 * 4) >>> 0;

    const inBuf = raw.memory.buffer;
    new Uint8Array(inBuf, cellFlagsPtr, totalCells).set(cellFlags.subarray(0, totalCells));
    if (cellCostPtr !== 0 && input.cellCost) {
      new Float32Array(inBuf, cellCostPtr, totalCells).set(input.cellCost.subarray(0, totalCells));
    }
    if (viaFlagsPtr !== 0 && input.viaFlags) {
      new Uint8Array(inBuf, viaFlagsPtr, planeSize).set(input.viaFlags.subarray(0, planeSize));
    }
    if (viaCostPtr !== 0 && input.viaCostGrid) {
      new Float32Array(inBuf, viaCostPtr, planeSize).set(input.viaCostGrid.subarray(0, planeSize));
    }
    new Int32Array(inBuf, startCellsPtr, startArr.length).set(startArr);
    new Int32Array(inBuf, goalCellsPtr, goalArr.length).set(goalArr);

    const pathLen = raw.ecad_astarRouteGrid(
      nx,
      ny,
      nz,
      input.gridStepMm,
      input.viaCost,
      input.bendCost,
      maxExpansions,
      input.goalCenterGx,
      input.goalCenterGy,
      cellFlagsPtr,
      cellCostPtr,
      viaFlagsPtr,
      viaCostPtr,
      startCellsPtr,
      startArr.length,
      goalCellsPtr,
      goalArr.length,
      outPathPtr,
      outPathCap,
    );

    if (pathLen <= 0) return null;

    // Re-read memory.buffer after WASM call (internal scratch may have grown memory)
    const outBuf = raw.memory.buffer;
    return new Int32Array(outBuf, outPathPtr, pathLen * 3).slice();
  } finally {
    if (outPathPtr !== 0) raw.ecad_free(outPathPtr);
    if (goalCellsPtr !== 0) raw.ecad_free(goalCellsPtr);
    if (startCellsPtr !== 0) raw.ecad_free(startCellsPtr);
    if (viaCostPtr !== 0) raw.ecad_free(viaCostPtr);
    if (viaFlagsPtr !== 0) raw.ecad_free(viaFlagsPtr);
    if (cellCostPtr !== 0) raw.ecad_free(cellCostPtr);
    if (cellFlagsPtr !== 0) raw.ecad_free(cellFlagsPtr);
  }
}

// ── 2. Copper Zone-Fill Rasterizer Wrapper ───────────────────────────────────

export interface WasmZonePolygonExclusion {
  vertices: readonly (readonly [number, number])[];
  clearance?: number | undefined;
}

export interface WasmZoneFillInput {
  nx: number;
  ny: number;
  minX: number;
  minY: number;
  stepX: number;
  stepY: number;
  zoneVertices: Float64Array | readonly (readonly [number, number])[];
  outlineVertices?: Float64Array | readonly (readonly [number, number])[] | undefined;
  /** Polygon cutouts (board outline holes, keepouts, priority exclusions). */
  exclusions?: readonly WasmZonePolygonExclusion[] | undefined;
  /** Pre-packed hole/exclusion vertices `[x0, y0, ...]` (used when `exclusions` is omitted). */
  holeVerts?: Float64Array | undefined;
  /** Pre-packed hole metadata, stride 7: `[vertStart, vertCount, minX, minY, maxX, maxY, clearance]`. */
  holeMeta?: Float64Array | undefined;
  /** Prepared obstacle segments, stride 6: `[ax, ay, dx, dy, lenSq, clearanceSq]`. */
  segments?: Float64Array | undefined;
  /** Prepared foreign pads, stride 9: `[cx, cy, cos, sin, hx, hy, r, clearance, shape]`. */
  pads?: Float64Array | undefined;
  /** Prepared thermal-relief pads, stride 10: `[cx, cy, cos, sin, hx, hy, r, thermalGap, bridgeHalfW, shape]`. */
  thermalPads?: Float64Array | undefined;
  /** Whether to run 4-connected BFS component labeling in WASM (default `false`). */
  labelComponents?: boolean | undefined;
  /** Optional linear cell indices (`r * nx + c`) marking anchor seeds for BFS components. */
  seedCells?: Int32Array | readonly number[] | undefined;
}

export interface WasmZoneFillResult {
  mask: Uint8Array;
  filledCount: number;
  numComponents?: number | undefined;
  componentIds?: Int32Array | undefined;
  componentCounts?: Int32Array | undefined;
  componentAnchored?: Uint8Array | undefined;
}

function packPolygonVertices(verts: Float64Array | readonly (readonly [number, number])[]): Float64Array {
  if (verts instanceof Float64Array) return verts;
  const out = new Float64Array(verts.length * 2);
  for (let i = 0; i < verts.length; i++) {
    const pt = verts[i]!;
    out[i * 2] = pt[0];
    out[i * 2 + 1] = pt[1];
  }
  return out;
}

function packExclusions(exclusions: readonly WasmZonePolygonExclusion[]): {
  holeVerts: Float64Array;
  holeMeta: Float64Array;
  holeCount: number;
} {
  let totalVerts = 0;
  let validCount = 0;
  for (const ex of exclusions) {
    if (ex.vertices.length >= 3) {
      totalVerts += ex.vertices.length;
      validCount++;
    }
  }
  const holeVerts = new Float64Array(totalVerts * 2);
  const holeMeta = new Float64Array(validCount * 7);
  let vertOffset = 0;
  let metaIdx = 0;

  for (const ex of exclusions) {
    const n = ex.vertices.length;
    if (n < 3) continue;
    let bMinX = Infinity;
    let bMinY = Infinity;
    let bMaxX = -Infinity;
    let bMaxY = -Infinity;
    for (let i = 0; i < n; i++) {
      const pt = ex.vertices[i]!;
      const x = pt[0];
      const y = pt[1];
      holeVerts[(vertOffset + i) * 2] = x;
      holeVerts[(vertOffset + i) * 2 + 1] = y;
      if (x < bMinX) bMinX = x;
      if (x > bMaxX) bMaxX = x;
      if (y < bMinY) bMinY = y;
      if (y > bMaxY) bMaxY = y;
    }
    const clr = Math.max(0, ex.clearance ?? 0);
    const mBase = metaIdx * 7;
    holeMeta[mBase] = vertOffset;
    holeMeta[mBase + 1] = n;
    holeMeta[mBase + 2] = bMinX - clr;
    holeMeta[mBase + 3] = bMinY - clr;
    holeMeta[mBase + 4] = bMaxX + clr;
    holeMeta[mBase + 5] = bMaxY + clr;
    holeMeta[mBase + 6] = clr;
    vertOffset += n;
    metaIdx++;
  }

  return { holeVerts, holeMeta, holeCount: validCount };
}

/**
 * Rasterizes a 2D copper zone onto an `(nx x ny)` grid in `pcb_kernel.wasm`,
 * optionally running 4-connected BFS connected-component labeling with seed anchoring.
 */
export function wasmEcadZoneFillRasterize(input: WasmZoneFillInput): WasmZoneFillResult {
  const { nx, ny } = input;
  const totalCells = nx * ny;
  if (nx <= 0 || ny <= 0 || totalCells <= 0) {
    return { mask: new Uint8Array(0), filledCount: 0 };
  }

  const zoneVerts = packPolygonVertices(input.zoneVertices);
  const zoneVertCount = Math.floor(zoneVerts.length / 2);
  if (zoneVertCount < 3) {
    return { mask: new Uint8Array(totalCells), filledCount: 0 };
  }

  const outlineVerts = input.outlineVertices ? packPolygonVertices(input.outlineVertices) : null;
  const outlineVertCount = outlineVerts ? Math.floor(outlineVerts.length / 2) : 0;

  let holeVerts: Float64Array | null = null;
  let holeMeta: Float64Array | null = null;
  let holeCount = 0;
  if (input.exclusions && input.exclusions.length > 0) {
    const packed = packExclusions(input.exclusions);
    holeVerts = packed.holeVerts;
    holeMeta = packed.holeMeta;
    holeCount = packed.holeCount;
  } else if (input.holeVerts && input.holeMeta) {
    holeVerts = input.holeVerts;
    holeMeta = input.holeMeta;
    holeCount = Math.floor(holeMeta.length / 7);
  }

  const segArr = input.segments ?? null;
  const segCount = segArr ? Math.floor(segArr.length / 6) : 0;
  const padArr = input.pads ?? null;
  const padCount = padArr ? Math.floor(padArr.length / 9) : 0;
  const thermalArr = input.thermalPads ?? null;
  const thermalCount = thermalArr ? Math.floor(thermalArr.length / 10) : 0;

  const labelComponents = input.labelComponents === true;
  const seedArr = input.seedCells ? toInt32Array(input.seedCells) : null;
  const seedCount = seedArr ? seedArr.length : 0;

  const raw = getEcadWasmExports();

  let zoneVertsPtr = 0;
  let outlineVertsPtr = 0;
  let holeVertsPtr = 0;
  let holeMetaPtr = 0;
  let segPtr = 0;
  let padPtr = 0;
  let thermalPadPtr = 0;
  let outMaskPtr = 0;
  let outCompIdsPtr = 0;
  let outCompCountsPtr = 0;
  let outCompAnchoredPtr = 0;
  let seedCellsPtr = 0;

  try {
    // CRITICAL: Allocate ALL WASM buffers BEFORE constructing any TypedArray view on memory.buffer
    zoneVertsPtr = raw.ecad_alloc(zoneVerts.byteLength) >>> 0;
    if (outlineVerts && outlineVertCount >= 3) {
      outlineVertsPtr = raw.ecad_alloc(outlineVerts.byteLength) >>> 0;
    }
    if (holeCount > 0 && holeVerts && holeMeta && holeVerts.length > 0) {
      holeVertsPtr = raw.ecad_alloc(holeVerts.byteLength) >>> 0;
      holeMetaPtr = raw.ecad_alloc(holeMeta.byteLength) >>> 0;
    }
    if (segCount > 0 && segArr) {
      segPtr = raw.ecad_alloc(segCount * 6 * 8) >>> 0;
    }
    if (padCount > 0 && padArr) {
      padPtr = raw.ecad_alloc(padCount * 9 * 8) >>> 0;
    }
    if (thermalCount > 0 && thermalArr) {
      thermalPadPtr = raw.ecad_alloc(thermalCount * 10 * 8) >>> 0;
    }
    outMaskPtr = raw.ecad_alloc(totalCells) >>> 0;
    if (labelComponents) {
      outCompIdsPtr = raw.ecad_alloc(totalCells * 4) >>> 0;
      outCompCountsPtr = raw.ecad_alloc(totalCells * 4) >>> 0;
      outCompAnchoredPtr = raw.ecad_alloc(totalCells) >>> 0;
      if (seedCount > 0 && seedArr) {
        seedCellsPtr = raw.ecad_alloc(seedCount * 4) >>> 0;
      }
    }

    const inBuf = raw.memory.buffer;
    new Float64Array(inBuf, zoneVertsPtr, zoneVertCount * 2).set(zoneVerts.subarray(0, zoneVertCount * 2));
    if (outlineVertsPtr !== 0 && outlineVerts) {
      new Float64Array(inBuf, outlineVertsPtr, outlineVertCount * 2).set(
        outlineVerts.subarray(0, outlineVertCount * 2),
      );
    }
    if (holeVertsPtr !== 0 && holeMetaPtr !== 0 && holeVerts && holeMeta) {
      new Float64Array(inBuf, holeVertsPtr, holeVerts.length).set(holeVerts);
      new Float64Array(inBuf, holeMetaPtr, holeCount * 7).set(holeMeta.subarray(0, holeCount * 7));
    }
    if (segPtr !== 0 && segArr) {
      new Float64Array(inBuf, segPtr, segCount * 6).set(segArr.subarray(0, segCount * 6));
    }
    if (padPtr !== 0 && padArr) {
      new Float64Array(inBuf, padPtr, padCount * 9).set(padArr.subarray(0, padCount * 9));
    }
    if (thermalPadPtr !== 0 && thermalArr) {
      new Float64Array(inBuf, thermalPadPtr, thermalCount * 10).set(thermalArr.subarray(0, thermalCount * 10));
    }
    if (seedCellsPtr !== 0 && seedArr) {
      new Int32Array(inBuf, seedCellsPtr, seedCount).set(seedArr);
    }

    const ret = raw.ecad_zoneFillRasterize(
      nx,
      ny,
      input.minX,
      input.minY,
      input.stepX,
      input.stepY,
      zoneVertsPtr,
      zoneVertCount,
      outlineVertsPtr,
      outlineVertCount,
      holeVertsPtr,
      holeMetaPtr,
      holeCount,
      segPtr,
      segCount,
      padPtr,
      padCount,
      thermalPadPtr,
      thermalCount,
      outMaskPtr,
      outCompIdsPtr,
      outCompCountsPtr,
      outCompAnchoredPtr,
      seedCellsPtr,
      seedCount,
    );

    // Re-read memory.buffer after WASM call (internal scratch may have grown memory)
    const outBuf = raw.memory.buffer;
    const mask = new Uint8Array(outBuf, outMaskPtr, totalCells).slice();

    if (!labelComponents) {
      return { mask, filledCount: ret };
    }

    const numComponents = ret;
    const componentIds = new Int32Array(outBuf, outCompIdsPtr, totalCells).slice();
    const componentCounts = new Int32Array(outBuf, outCompCountsPtr, numComponents).slice();
    const componentAnchored = new Uint8Array(outBuf, outCompAnchoredPtr, numComponents).slice();
    let filledCount = 0;
    for (let i = 0; i < numComponents; i++) filledCount += componentCounts[i]!;

    return {
      mask,
      filledCount,
      numComponents,
      componentIds,
      componentCounts,
      componentAnchored,
    };
  } finally {
    if (seedCellsPtr !== 0) raw.ecad_free(seedCellsPtr);
    if (outCompAnchoredPtr !== 0) raw.ecad_free(outCompAnchoredPtr);
    if (outCompCountsPtr !== 0) raw.ecad_free(outCompCountsPtr);
    if (outCompIdsPtr !== 0) raw.ecad_free(outCompIdsPtr);
    if (outMaskPtr !== 0) raw.ecad_free(outMaskPtr);
    if (thermalPadPtr !== 0) raw.ecad_free(thermalPadPtr);
    if (padPtr !== 0) raw.ecad_free(padPtr);
    if (segPtr !== 0) raw.ecad_free(segPtr);
    if (holeMetaPtr !== 0) raw.ecad_free(holeMetaPtr);
    if (holeVertsPtr !== 0) raw.ecad_free(holeVertsPtr);
    if (outlineVertsPtr !== 0) raw.ecad_free(outlineVertsPtr);
    if (zoneVertsPtr !== 0) raw.ecad_free(zoneVertsPtr);
  }
}
