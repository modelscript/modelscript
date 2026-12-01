// SPDX-License-Identifier: AGPL-3.0-or-later

import { getDefaultWasmExports } from "@modelscript/runtime";
import { getPlacedPinPosition, type PlacementResult } from "./floorplan-place.js";

export interface RoutedWireSegment {
  net: string;
  layer: number; // 5=M1, 7=M2, 9=M3, 11=M4
  widthDb: number;
  points: Array<{ x: number; y: number }>;
  isClock?: boolean | undefined;
}

export interface RoutedVia {
  net: string;
  viaLayer: number; // 6=VIA1, 8=VIA2, 10=VIA3
  xDb: number;
  yDb: number;
}

export interface RoutingResult {
  wires: RoutedWireSegment[];
  vias: RoutedVia[];
  totalWirelengthUm: number;
  viaCount: number;
  clockSinks: number;
  fallbackNetCount: number;
  shortCount: number;
}

export interface RouteDesignOptions {
  ecoSeed?: { prevPlacement: PlacementResult; prevRouting: RoutingResult } | undefined;
  checkCancelled?: (() => void) | undefined;
  maxRipupIterations?: number | undefined;
  ripupTimeBudgetMs?: number | undefined;
  /** Use WebAssembly linear-memory 3D PathFinder A* kernel when available (default: true). */
  useWasm?: boolean | undefined;
  /** Route multi-bit bus nets contiguously in bit order for parallel river-routing (default: true). */
  busBundledRouting?: boolean | undefined;
  /** Routing layer profile: `"modern"` (M1-M4) or `"classic"` (penalizes M4 so lower layers stay clean). */
  techProfile?: "modern" | "classic" | undefined;
}

interface EdaRouterWasmExports {
  memory?: unknown;
  eda_router_init?: ((strideX: number, strideY: number, numLayers: number) => number) | undefined;
  eda_router_get_pin_owner_ptr?: (() => number) | undefined;
  eda_router_get_occ_ptr?: (() => number) | undefined;
  eda_router_get_sole_owner_ptr?: (() => number) | undefined;
  eda_router_get_history_ptr?: (() => number) | undefined;
  eda_router_get_path_ptr?: (() => number) | undefined;
  eda_router_astar?:
    | ((
        netId: number,
        srcGx: number,
        srcGy: number,
        srcLz: number,
        dstGx: number,
        dstGy: number,
        dstLz: number,
        allowCongested: number,
        presentPenalty: number,
        boxMargin: number,
        maxExpansions: number,
        isEco: number,
      ) => number)
    | undefined;
}

interface WasmRouterContext {
  memory: WebAssembly.Memory;
  pinOwnerPtr: number;
  occPtr: number;
  soleOwnerPtr: number;
  historyPtr: number;
  getPathPtr: () => number;
  astar: NonNullable<EdaRouterWasmExports["eda_router_astar"]>;
}

function tryAcquireWasmRouter(strideX: number, strideY: number, numLayers: number): WasmRouterContext | null {
  try {
    const raw = getDefaultWasmExports() as unknown as EdaRouterWasmExports | null | undefined;
    if (
      !raw ||
      !(raw.memory instanceof WebAssembly.Memory) ||
      typeof raw.eda_router_init !== "function" ||
      typeof raw.eda_router_get_pin_owner_ptr !== "function" ||
      typeof raw.eda_router_get_occ_ptr !== "function" ||
      typeof raw.eda_router_get_sole_owner_ptr !== "function" ||
      typeof raw.eda_router_get_history_ptr !== "function" ||
      typeof raw.eda_router_get_path_ptr !== "function" ||
      typeof raw.eda_router_astar !== "function"
    ) {
      return null;
    }
    if (raw.eda_router_init(strideX, strideY, numLayers) !== 1) return null;
    return {
      memory: raw.memory,
      pinOwnerPtr: raw.eda_router_get_pin_owner_ptr(),
      occPtr: raw.eda_router_get_occ_ptr(),
      soleOwnerPtr: raw.eda_router_get_sole_owner_ptr(),
      historyPtr: raw.eda_router_get_history_ptr(),
      getPathPtr: raw.eda_router_get_path_ptr,
      astar: raw.eda_router_astar,
    };
  } catch {
    return null;
  }
}

const TRACK_PITCH_DB = 400; // 0.4 um routing pitch
const WIRE_WIDTH_DB = 200; // 0.2 um wire width
// Metal layers: idx 0 -> M1(5, H), idx 1 -> M2(7, V), idx 2 -> M3(9, H), idx 3 -> M4(11, V)
const METAL_LAYERS = [5, 7, 9, 11] as const;
const VIA_LAYERS = [6, 8, 10] as const;

function snapTrack(coord: number): number {
  return Math.round(coord / TRACK_PITCH_DB);
}

function trackToDb(track: number): number {
  return track * TRACK_PITCH_DB;
}

function layerIndexForGdsLayer(layer: number): number {
  const idx = METAL_LAYERS.indexOf(layer as (typeof METAL_LAYERS)[number]);
  return idx >= 0 ? idx : 1;
}

interface PinEndpoint {
  gx: number;
  gy: number;
  lz: number;
  xDb: number;
  yDb: number;
}

const Z_MID_DY_OFFSETS = [1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6] as const;
const Z_M1_DY_OFFSETS = [1, -1, 2, -2, 3, -3] as const;
const Z_MID_DX_OFFSETS = [1, -1, 2, -2, 3, -3, 4, -4] as const;

function packTwoPinEndpointSig(eps: readonly PinEndpoint[]): number {
  if (eps.length !== 2) return -1;
  const a = eps[0]!;
  const b = eps[1]!;
  if (
    a.gx < 0 ||
    a.gx >= 2048 ||
    a.gy < 0 ||
    a.gy >= 2048 ||
    a.lz < 0 ||
    a.lz >= 4 ||
    b.gx < 0 ||
    b.gx >= 2048 ||
    b.gy < 0 ||
    b.gy >= 2048 ||
    b.lz < 0 ||
    b.lz >= 4
  ) {
    return -1;
  }
  const first = a.gx < b.gx || (a.gx === b.gx && (a.gy < b.gy || (a.gy === b.gy && a.lz <= b.lz))) ? a : b;
  const second = first === a ? b : a;
  return ((((first.gx * 2048 + first.gy) * 4 + first.lz) * 2048 + second.gx) * 2048 + second.gy) * 4 + second.lz;
}

interface PreparedExactNetEntry {
  sigNum: number;
  sigStr: string | null;
  wires: RoutedWireSegment[];
  vias: RoutedVia[];
}

interface PreparedSigNetEntry {
  prevNet: string;
  wires: RoutedWireSegment[];
  vias: RoutedVia[];
  ambiguous: boolean;
}

interface PreparedEcoSeed {
  prevPlacement: PlacementResult;
  strideX: number;
  strideY: number;
  prevClockNet: string | undefined;
  prevClockSig: string;
  prevClockWires: RoutedWireSegment[];
  prevClockVias: RoutedVia[];
  prevExactByNet: Map<string, PreparedExactNetEntry>;
  prevBySig2Pin: Map<number, PreparedSigNetEntry>;
  prevBySigStr: Map<string, PreparedSigNetEntry>;
}

const preparedEcoSeedCache = new WeakMap<RoutingResult, PreparedEcoSeed>();

function buildEndpointSignature(eps: readonly PinEndpoint[]): string {
  if (eps.length === 2) {
    const a = eps[0]!;
    const b = eps[1]!;
    if (a.gx === b.gx && a.gy === b.gy && a.lz === b.lz) {
      return `${a.gx},${a.gy},${a.lz}`;
    }
    const first = a.gx < b.gx || (a.gx === b.gx && (a.gy < b.gy || (a.gy === b.gy && a.lz <= b.lz))) ? a : b;
    const second = first === a ? b : a;
    return `${first.gx},${first.gy},${first.lz};${second.gx},${second.gy},${second.lz}`;
  }
  const sorted = [...eps].sort((a, b) => a.gx - b.gx || a.gy - b.gy || a.lz - b.lz);
  const parts: string[] = [];
  let prevGx = -1;
  let prevGy = -1;
  let prevLz = -1;
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i]!;
    if (e.gx === prevGx && e.gy === prevGy && e.lz === prevLz) continue;
    prevGx = e.gx;
    prevGy = e.gy;
    prevLz = e.lz;
    parts.push(`${e.gx},${e.gy},${e.lz}`);
  }
  return parts.join(";");
}

function collectPlacementPins(
  placement: PlacementResult,
  clampGx: (gx: number) => number,
  clampGy: (gy: number) => number,
): Map<string, PinEndpoint[]> {
  const netPins = new Map<string, PinEndpoint[]>();
  const addPin = (net: string, xDb: number, yDb: number, gdsLayer: number) => {
    const gx = clampGx(snapTrack(xDb));
    const gy = clampGy(snapTrack(yDb));
    const lz = layerIndexForGdsLayer(gdsLayer);
    const arr = netPins.get(net);
    if (arr) {
      arr.push({ gx, gy, lz, xDb, yDb });
    } else {
      netPins.set(net, [{ gx, gy, lz, xDb, yDb }]);
    }
  };

  for (const io of placement.ioPins) {
    addPin(io.name, io.xDb, io.yDb, 7);
  }
  for (const cell of placement.cells) {
    for (const pin in cell.inputs) {
      const net = cell.inputs[pin]!;
      const pos = getPlacedPinPosition(cell, pin);
      addPin(net, pos.xDb, pos.yDb, pos.layer);
    }
    for (const pin in cell.outputs) {
      const net = cell.outputs[pin]!;
      const pos = getPlacedPinPosition(cell, pin);
      addPin(net, pos.xDb, pos.yDb, pos.layer);
    }
  }
  return netPins;
}

/**
 * Allocation-free binary min-heap for flat grid indices used by 3D A* routing.
 */
class FlatMinHeap {
  private ids: Int32Array;
  private prios: Float32Array;
  public length = 0;

  constructor(initialCapacity = 1024) {
    this.ids = new Int32Array(initialCapacity);
    this.prios = new Float32Array(initialCapacity);
  }

  public clear(): void {
    this.length = 0;
  }

  public push(id: number, prio: number): void {
    if (this.length >= this.ids.length) {
      const nextCap = this.ids.length * 2;
      const nextIds = new Int32Array(nextCap);
      const nextPrios = new Float32Array(nextCap);
      nextIds.set(this.ids);
      nextPrios.set(this.prios);
      this.ids = nextIds;
      this.prios = nextPrios;
    }
    let idx = this.length++;
    while (idx > 0) {
      const parent = (idx - 1) >> 1;
      if (this.prios[parent]! <= prio) break;
      this.ids[idx] = this.ids[parent]!;
      this.prios[idx] = this.prios[parent]!;
      idx = parent;
    }
    this.ids[idx] = id;
    this.prios[idx] = prio;
  }

  public popId(): number {
    const topId = this.ids[0]!;
    const n = --this.length;
    if (n > 0) {
      const lastId = this.ids[n]!;
      const lastPrio = this.prios[n]!;
      let idx = 0;
      const half = n >> 1;
      while (idx < half) {
        let child = (idx << 1) + 1;
        const right = child + 1;
        if (right < n && this.prios[right]! < this.prios[child]!) {
          child = right;
        }
        if (lastPrio <= this.prios[child]!) break;
        this.ids[idx] = this.ids[child]!;
        this.prios[idx] = this.prios[child]!;
        idx = child;
      }
      this.ids[idx] = lastId;
      this.prios[idx] = lastPrio;
    }
    return topId;
  }
}

interface RouterScratchPool {
  cap: number;
  pinOwnerNetId: Int32Array;
  occCount: Uint16Array;
  soleOwnerNet: Int32Array;
  historyPenalty: Float32Array;
  netSeenStamp: Uint32Array;
  inOverusedCand: Uint8Array;
  ecoBlockedGrid: Uint8Array;
  visitStamp: Uint32Array;
  gScore: Float32Array;
  parentGrid: Int32Array;
  heap: FlatMinHeap;
  curNetStamp: number;
  searchGen: number;
  historyDirtyEnd: number;
}

let sharedRouterPool: RouterScratchPool | null = null;

function acquireRouterPool(gridSize: number): RouterScratchPool {
  if (!sharedRouterPool || sharedRouterPool.cap < gridSize) {
    const cap = Math.max(gridSize, sharedRouterPool ? sharedRouterPool.cap * 2 : 65536);
    sharedRouterPool = {
      cap,
      pinOwnerNetId: new Int32Array(cap),
      occCount: new Uint16Array(cap),
      soleOwnerNet: new Int32Array(cap),
      historyPenalty: new Float32Array(cap),
      netSeenStamp: new Uint32Array(cap),
      inOverusedCand: new Uint8Array(cap),
      ecoBlockedGrid: new Uint8Array(cap),
      visitStamp: new Uint32Array(cap),
      gScore: new Float32Array(cap),
      parentGrid: new Int32Array(cap),
      heap: new FlatMinHeap(4096),
      curNetStamp: 0,
      searchGen: 0,
      historyDirtyEnd: 0,
    };
  } else {
    sharedRouterPool.pinOwnerNetId.fill(0, 0, gridSize);
    sharedRouterPool.occCount.fill(0, 0, gridSize);
    sharedRouterPool.soleOwnerNet.fill(0, 0, gridSize);
    sharedRouterPool.inOverusedCand.fill(0, 0, gridSize);
    if (sharedRouterPool.historyDirtyEnd > 0) {
      sharedRouterPool.historyPenalty.fill(0, 0, Math.min(sharedRouterPool.cap, sharedRouterPool.historyDirtyEnd));
      sharedRouterPool.historyDirtyEnd = 0;
    }
  }
  return sharedRouterPool;
}

/**
 * Performs Clock-Tree Synthesis (H-tree/trunk) and 4-layer (M1-M4) pattern + 3D grid A* routing
 * with via insertion over a placed standard-cell layout.
 */
export function routePlacedDesign(placement: PlacementResult, options?: RouteDesignOptions): RoutingResult {
  const tRouteStart = performance.now();
  const maxRipupIterations = Math.max(0, options?.maxRipupIterations ?? 3);
  const ripupTimeBudgetMs = Math.max(0, options?.ripupTimeBudgetMs ?? 220);

  const baseWires: RoutedWireSegment[] = [];
  const baseVias: RoutedVia[] = [];

  const maxGx = Math.max(4, Math.ceil(placement.dieWidthDb / TRACK_PITCH_DB) + 2);
  const maxGy = Math.max(4, Math.ceil(placement.dieHeightDb / TRACK_PITCH_DB) + 2);
  const strideX = maxGx + 1;
  const strideY = maxGy + 1;
  const planeSize = strideX * strideY;
  const gridSize = planeSize * METAL_LAYERS.length;

  // PathFinder grid state (zero-copy WASM linear-memory views when available, else pooled JS typed arrays):
  // pinOwnerNetId: 0 = free, -1 = hard obstruction (M4 strap), -2 = contested pin, >= 1 = sole pin owner netId
  const pool = acquireRouterPool(gridSize);
  const wasmRouter = options?.useWasm !== false ? tryAcquireWasmRouter(strideX, strideY, METAL_LAYERS.length) : null;
  let wasmLastBuf: ArrayBufferLike | null = wasmRouter ? wasmRouter.memory.buffer : null;
  let pinOwnerNetId = wasmRouter
    ? new Int32Array(wasmRouter.memory.buffer, wasmRouter.pinOwnerPtr, gridSize)
    : pool.pinOwnerNetId;
  let occCount = wasmRouter ? new Uint16Array(wasmRouter.memory.buffer, wasmRouter.occPtr, gridSize) : pool.occCount;
  let soleOwnerNet = wasmRouter
    ? new Int32Array(wasmRouter.memory.buffer, wasmRouter.soleOwnerPtr, gridSize)
    : pool.soleOwnerNet;
  let historyPenalty = wasmRouter
    ? new Float32Array(wasmRouter.memory.buffer, wasmRouter.historyPtr, gridSize)
    : pool.historyPenalty;
  const refreshWasmRouterViews = (): void => {
    if (!wasmRouter || wasmRouter.memory.buffer === wasmLastBuf) return;
    wasmLastBuf = wasmRouter.memory.buffer;
    pinOwnerNetId = new Int32Array(wasmLastBuf, wasmRouter.pinOwnerPtr, gridSize);
    occCount = new Uint16Array(wasmLastBuf, wasmRouter.occPtr, gridSize);
    soleOwnerNet = new Int32Array(wasmLastBuf, wasmRouter.soleOwnerPtr, gridSize);
    historyPenalty = new Float32Array(wasmLastBuf, wasmRouter.historyPtr, gridSize);
  };
  const netSeenStamp = pool.netSeenStamp;
  const inOverusedCand = pool.inOverusedCand;
  const overusedCandidates: number[] = [];
  const heap = pool.heap;

  const cellIndex = (gx: number, gy: number, lz: number): number => lz * planeSize + gy * strideX + gx;
  const clampGx = (gx: number): number => (gx < 0 ? 0 : gx > maxGx ? maxGx : gx);
  const clampGy = (gy: number): number => (gy < 0 ? 0 : gy > maxGy ? maxGy : gy);

  const beginNetStamp = (): void => {
    pool.curNetStamp += 1;
    if (pool.curNetStamp >= 0x7ffffff0) {
      netSeenStamp.fill(0, 0, gridSize);
      pool.curNetStamp = 1;
    }
  };

  const commitGridCellNoTrack = (idx: number, netId: number): void => {
    if (netSeenStamp[idx] === pool.curNetStamp) return;
    netSeenStamp[idx] = pool.curNetStamp;
    const prevOcc = occCount[idx]!;
    occCount[idx] = prevOcc + 1;
    if (prevOcc === 0) {
      soleOwnerNet[idx] = netId;
    } else {
      soleOwnerNet[idx] = 0;
      if (prevOcc === 1 && inOverusedCand[idx] === 0) {
        inOverusedCand[idx] = 1;
        overusedCandidates.push(idx);
      }
    }
  };

  const commitGridCell = (idx: number, netId: number, netGridCells: number[]): void => {
    if (netSeenStamp[idx] === pool.curNetStamp) return;
    netSeenStamp[idx] = pool.curNetStamp;
    netGridCells.push(idx);
    const prevOcc = occCount[idx]!;
    occCount[idx] = prevOcc + 1;
    if (prevOcc === 0) {
      soleOwnerNet[idx] = netId;
    } else {
      soleOwnerNet[idx] = 0;
      if (prevOcc === 1 && inOverusedCand[idx] === 0) {
        inOverusedCand[idx] = 1;
        overusedCandidates.push(idx);
      }
    }
  };

  const uncommitNetCells = (netGridCells: readonly number[]): void => {
    for (let i = 0; i < netGridCells.length; i++) {
      const idx = netGridCells[i]!;
      const prevOcc = occCount[idx]!;
      if (prevOcc > 0) {
        const nextOcc = prevOcc - 1;
        occCount[idx] = nextOcc;
        if (nextOcc === 0) soleOwnerNet[idx] = 0;
      }
    }
  };

  // Reserve vertical M4 (lz = 3) power strap columns emitted by tapeout assembly (including ±1 track clearance for 400nm strap width)
  const numStraps = Math.max(2, Math.floor(placement.coreWidthDb / 24000) + 1);
  const strapMinGy = clampGy(snapTrack(placement.coreY0Db));
  const strapMaxGy = clampGy(snapTrack(placement.coreY0Db + placement.coreHeightDb));
  const m4Base = 3 * planeSize;
  const strapCols = new Set<number>();
  for (let s = 0; s < numStraps; s++) {
    const sx = Math.round(placement.coreX0Db + (s / Math.max(1, numStraps - 1)) * placement.coreWidthDb);
    const sgx = clampGx(snapTrack(sx));
    strapCols.add(sgx);
    for (let dx = -1; dx <= 1; dx++) {
      const gx = sgx + dx;
      if (gx < 0 || gx > maxGx) continue;
      for (let gy = strapMinGy; gy <= strapMaxGy; gy++) {
        pinOwnerNetId[m4Base + gy * strideX + gx] = -1;
      }
    }
  }

  // Emit IO pin tap wires: horizontal M3 + VIA2 for West/East pads, vertical M2 for North/South pads
  for (const io of placement.ioPins) {
    const padCx = io.padXDb + 3000;
    const padCy = io.padYDb + 3000;
    const isVerticalTap = Math.abs(io.xDb - padCx) < Math.abs(io.yDb - padCy);
    if (isVerticalTap) {
      baseWires.push({
        net: io.name,
        layer: 7,
        widthDb: WIRE_WIDTH_DB,
        points: [
          { x: io.xDb, y: io.yDb },
          { x: io.xDb, y: padCy },
        ],
      });
    } else {
      baseWires.push({
        net: io.name,
        layer: 9,
        widthDb: WIRE_WIDTH_DB,
        points: [
          { x: io.xDb, y: io.yDb },
          { x: padCx, y: io.yDb },
        ],
      });
      baseVias.push({ net: io.name, viaLayer: 8, xDb: io.xDb, yDb: io.yDb });
    }
  }

  const netPins = collectPlacementPins(placement, clampGx, clampGy);

  let clockSinks = 0;
  let clkNetId = 0;
  const clkGridCells: number[] = [];
  const clkNet = placement.netlist.clockNet;
  const clkEndpoints = clkNet ? netPins.get(clkNet) : undefined;
  const curClockSig = clkEndpoints && clkEndpoints.length >= 2 ? buildEndpointSignature(clkEndpoints) : "";
  if (clkNet && clkEndpoints) {
    clkNetId = 1;
    clockSinks = clkEndpoints.length;
    netPins.delete(clkNet);
  }
  let nextNetId = clkNetId > 0 ? 2 : 1;

  // 1. Sort signal nets by HPWL (with optional multi-bit bus bundling so adjacent bus bits
  // claim parallel tracks contiguously) and reserve ONLY exact pin cells (ep.gx, ep.gy, ep.lz)
  // so CTS and signal routes never collide with foreign pins while M2 tracks pass overhead of M1 pins.
  const rawNets = [...netPins.entries()]
    .filter(([, eps]) => eps.length >= 2)
    .map(([net, eps]) => {
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const e of eps) {
        if (e.gx < minX) minX = e.gx;
        if (e.gx > maxX) maxX = e.gx;
        if (e.gy < minY) minY = e.gy;
        if (e.gy > maxY) maxY = e.gy;
      }
      const m = /^(.+)\[(\d+)\]$/.exec(net);
      return {
        net,
        netId: nextNetId++,
        eps,
        hpwl: maxX - minX + (maxY - minY),
        busRoot: m ? m[1]! : "",
        busBit: m ? Number(m[2]) : -1,
      };
    });

  if (options?.busBundledRouting === true || (options?.busBundledRouting !== false && rawNets.length >= 64)) {
    const busStats = new Map<string, { count: number; hpwlSum: number }>();
    for (const n of rawNets) {
      if (!n.busRoot) continue;
      const st = busStats.get(n.busRoot);
      if (st) {
        st.count += 1;
        st.hpwlSum += n.hpwl;
      } else {
        busStats.set(n.busRoot, { count: 1, hpwlSum: n.hpwl });
      }
    }
    rawNets.sort((a, b) => {
      const aBus = a.busRoot ? busStats.get(a.busRoot) : undefined;
      const bBus = b.busRoot ? busStats.get(b.busRoot) : undefined;
      const aKey = aBus && aBus.count >= 4 ? aBus.hpwlSum / aBus.count : a.hpwl;
      const bKey = bBus && bBus.count >= 4 ? bBus.hpwlSum / bBus.count : b.hpwl;
      if (aKey !== bKey) return aKey - bKey;
      if (a.busRoot && a.busRoot === b.busRoot) return a.busBit - b.busBit;
      if (a.busRoot !== b.busRoot) return a.busRoot < b.busRoot ? -1 : 1;
      return a.hpwl - b.hpwl || a.eps[0]!.gx - b.eps[0]!.gx || a.eps[0]!.gy - b.eps[0]!.gy;
    });
  } else {
    rawNets.sort((a, b) => a.hpwl - b.hpwl || a.eps[0]!.gx - b.eps[0]!.gx || a.eps[0]!.gy - b.eps[0]!.gy);
  }
  const sortedNets = rawNets;

  // Penalize interior of multi-row PLA_ROM hard macros on M1-M3 (leaving perimeter pin rows open)
  // so signal wires route around the Decode PLA array instead of obscuring its AND/OR-plane structure.
  for (const pc of placement.cells) {
    if (pc.cellType !== "PLA_ROM") continue;
    const gx0 = clampGx(snapTrack(pc.xDb + 800));
    const gx1 = clampGx(snapTrack(pc.xDb + pc.macro.widthDb - 800));
    const gy0 = clampGy(snapTrack(pc.yDb + 800));
    const gy1 = clampGy(snapTrack(pc.yDb + pc.macro.heightDb - 800));
    for (let lz = 0; lz < 3; lz++) {
      const layerBase = lz * planeSize;
      for (let gy = gy0; gy <= gy1; gy++) {
        const rowBase = layerBase + gy * strideX;
        for (let gx = gx0; gx <= gx1; gx++) {
          historyPenalty[rowBase + gx] = Math.max(historyPenalty[rowBase + gx]!, 32);
        }
      }
    }
  }

  // In `"classic"` tech profile, bias M4 (lz=3) with a non-zero history penalty so signal routes
  // stay on lower metal layers (M1-M3) unless needed to resolve congestion, keeping the die readable in 3D.
  if (options?.techProfile === "classic") {
    const m4Base = 3 * planeSize;
    for (let i = 0; i < planeSize; i++) {
      historyPenalty[m4Base + i] = Math.max(historyPenalty[m4Base + i]!, 18);
    }
  }

  const isLargeDie = sortedNets.length > 1500;
  const effectiveRipupBudgetMs =
    options?.ripupTimeBudgetMs !== undefined ? ripupTimeBudgetMs : isLargeDie ? 160 : ripupTimeBudgetMs;

  const isPinRowGy = new Uint8Array(strideY);
  for (const { netId, eps } of sortedNets) {
    for (const ep of eps) {
      isPinRowGy[ep.gy] = 1;
      const idx = cellIndex(ep.gx, ep.gy, ep.lz);
      const cur = pinOwnerNetId[idx]!;
      if (cur === 0) pinOwnerNetId[idx] = netId;
      else if (cur !== netId && cur !== -1) pinOwnerNetId[idx] = -2;
    }
  }

  let ecoPrep: PreparedEcoSeed | undefined;
  if (options?.ecoSeed) {
    const { prevPlacement, prevRouting } = options.ecoSeed;
    const cachedPrep = preparedEcoSeedCache.get(prevRouting);
    if (
      cachedPrep &&
      cachedPrep.prevPlacement === prevPlacement &&
      cachedPrep.strideX === strideX &&
      cachedPrep.strideY === strideY
    ) {
      ecoPrep = cachedPrep;
    } else {
      const prevNetPins = collectPlacementPins(prevPlacement, clampGx, clampGy);
      const prevClockNet = prevPlacement.netlist.clockNet;
      const prevClockEps = prevClockNet ? prevNetPins.get(prevClockNet) : undefined;
      const prevClockSig = prevClockEps && prevClockEps.length >= 2 ? buildEndpointSignature(prevClockEps) : "";
      if (prevClockNet) {
        prevNetPins.delete(prevClockNet);
      }

      const prevIoTapWires = new Map<string, { x0: number; y0: number; x1: number; y1: number; layer: number }>();
      const prevIoTapViaCoords = new Map<string, { x: number; y: number }>();
      for (const io of prevPlacement.ioPins) {
        const padCx = io.padXDb + 3000;
        const padCy = io.padYDb + 3000;
        const isVert = Math.abs(io.xDb - padCx) < Math.abs(io.yDb - padCy);
        prevIoTapWires.set(io.name, {
          x0: io.xDb,
          y0: io.yDb,
          x1: isVert ? io.xDb : padCx,
          y1: isVert ? padCy : io.yDb,
          layer: isVert ? 7 : 9,
        });
        if (!isVert) {
          prevIoTapViaCoords.set(io.name, { x: io.xDb, y: io.yDb });
        }
      }

      const prevClockWires: RoutedWireSegment[] = [];
      const prevClockVias: RoutedVia[] = [];
      const prevNetWires = new Map<string, RoutedWireSegment[]>();
      for (let wi = 0; wi < prevRouting.wires.length; wi++) {
        const w = prevRouting.wires[wi]!;
        if (w.isClock || (prevClockNet && w.net === prevClockNet)) {
          prevClockWires.push(w);
          continue;
        }
        const tap = prevIoTapWires.get(w.net);
        if (
          tap &&
          w.layer === tap.layer &&
          w.points.length === 2 &&
          w.points[0]!.x === tap.x0 &&
          w.points[0]!.y === tap.y0 &&
          w.points[1]!.x === tap.x1 &&
          w.points[1]!.y === tap.y1
        ) {
          prevIoTapWires.delete(w.net);
          continue;
        }
        let arr = prevNetWires.get(w.net);
        if (!arr) {
          arr = [];
          prevNetWires.set(w.net, arr);
        }
        arr.push(w);
      }

      const prevNetVias = new Map<string, RoutedVia[]>();
      for (let vi = 0; vi < prevRouting.vias.length; vi++) {
        const v = prevRouting.vias[vi]!;
        if (prevClockNet && v.net === prevClockNet) {
          prevClockVias.push(v);
          continue;
        }
        if (v.viaLayer === 8) {
          const tv = prevIoTapViaCoords.get(v.net);
          if (tv && tv.x === v.xDb && tv.y === v.yDb) {
            prevIoTapViaCoords.delete(v.net);
            continue;
          }
        }
        let arr = prevNetVias.get(v.net);
        if (!arr) {
          arr = [];
          prevNetVias.set(v.net, arr);
        }
        arr.push(v);
      }

      const prevExactByNet = new Map<string, PreparedExactNetEntry>();
      const prevBySig2Pin = new Map<number, PreparedSigNetEntry>();
      const prevBySigStr = new Map<string, PreparedSigNetEntry>();
      for (const [net, eps] of prevNetPins) {
        if (eps.length < 2) continue;
        const wiresForNet = prevNetWires.get(net) ?? [];
        const viasForNet = prevNetVias.get(net) ?? [];
        const sigNum = packTwoPinEndpointSig(eps);
        if (sigNum >= 0) {
          prevExactByNet.set(net, { sigNum, sigStr: null, wires: wiresForNet, vias: viasForNet });
          const existing = prevBySig2Pin.get(sigNum);
          if (!existing) {
            prevBySig2Pin.set(sigNum, {
              prevNet: net,
              wires: wiresForNet,
              vias: viasForNet,
              ambiguous: false,
            });
          } else {
            existing.ambiguous = true;
          }
        } else {
          const sigStr = buildEndpointSignature(eps);
          prevExactByNet.set(net, { sigNum: -1, sigStr, wires: wiresForNet, vias: viasForNet });
          const existing = prevBySigStr.get(sigStr);
          if (!existing) {
            prevBySigStr.set(sigStr, {
              prevNet: net,
              wires: wiresForNet,
              vias: viasForNet,
              ambiguous: false,
            });
          } else {
            existing.ambiguous = true;
          }
        }
      }

      ecoPrep = {
        prevPlacement,
        strideX,
        strideY,
        prevClockNet,
        prevClockSig,
        prevClockWires,
        prevClockVias,
        prevExactByNet,
        prevBySig2Pin,
        prevBySigStr,
      };
      preparedEcoSeedCache.set(prevRouting, ecoPrep);
    }
  }

  const clockChanged = !ecoPrep || ecoPrep.prevClockSig !== curClockSig || ecoPrep.prevClockNet !== clkNet;

  // 2. Clock-Tree Synthesis (2-level balanced H-tree for >=16 sinks, single M3 spine for <16 sinks;
  // or direct clock-tree reuse during ECO when clock topology and tracks are collision-free)
  if (clkNet && clkEndpoints && clkEndpoints.length >= 2) {
    let reusedPrevClock = false;
    if (ecoPrep && !clockChanged && ecoPrep.prevClockWires.length > 0) {
      const reusedClkCells: number[] = [];
      let clkCollision = false;
      for (let wi = 0; wi < ecoPrep.prevClockWires.length && !clkCollision; wi++) {
        const w = ecoPrep.prevClockWires[wi]!;
        const lz = layerIndexForGdsLayer(w.layer);
        const lBase = lz * planeSize;
        for (let pi = 1; pi < w.points.length && !clkCollision; pi++) {
          const p0 = w.points[pi - 1]!;
          const p1 = w.points[pi]!;
          const gx0 = clampGx(snapTrack(p0.x));
          const gy0 = clampGy(snapTrack(p0.y));
          const gx1 = clampGx(snapTrack(p1.x));
          const gy1 = clampGy(snapTrack(p1.y));
          if (gx0 !== gx1 && gy0 !== gy1) {
            clkCollision = true;
            break;
          }
          const sx = gx0 <= gx1 ? 1 : -1;
          const sy = gy0 <= gy1 ? 1 : -1;
          for (let gx = gx0; ; gx += sx) {
            for (let gy = gy0; ; gy += sy) {
              const idx = lBase + gy * strideX + gx;
              const pOwner = pinOwnerNetId[idx]!;
              if (pOwner !== 0 && pOwner !== clkNetId) {
                clkCollision = true;
                break;
              }
              reusedClkCells.push(idx);
              if (gy === gy1) break;
            }
            if (clkCollision || gx === gx1) break;
          }
        }
      }
      if (!clkCollision) {
        beginNetStamp();
        for (let ei = 0; ei < clkEndpoints.length; ei++) {
          const ep = clkEndpoints[ei]!;
          const pIdx = cellIndex(ep.gx, ep.gy, ep.lz);
          if (pinOwnerNetId[pIdx] === 0) pinOwnerNetId[pIdx] = clkNetId;
          commitGridCell(pIdx, clkNetId, clkGridCells);
        }
        for (let ci = 0; ci < reusedClkCells.length; ci++) {
          commitGridCell(reusedClkCells[ci]!, clkNetId, clkGridCells);
        }
        for (let wi = 0; wi < ecoPrep.prevClockWires.length; wi++) {
          baseWires.push(ecoPrep.prevClockWires[wi]!);
        }
        for (let vi = 0; vi < ecoPrep.prevClockVias.length; vi++) {
          baseVias.push(ecoPrep.prevClockVias[vi]!);
        }
        reusedPrevClock = true;
      }
    }

    if (!reusedPrevClock) {
      beginNetStamp();
      let minX = Infinity;
      let maxX = -Infinity;
      for (const p of clkEndpoints) {
        if (p.xDb < minX) minX = p.xDb;
        if (p.xDb > maxX) maxX = p.xDb;
      }

      const minClkGx = clampGx(Math.floor(minX / TRACK_PITCH_DB));
      const maxClkGx = clampGx(Math.ceil(maxX / TRACK_PITCH_DB));
      const m3Base = 2 * planeSize;
      const m2Base = 1 * planeSize;
      const upperGy = clampGy(snapTrack(placement.coreY0Db + placement.coreHeightDb * 0.25));
      const lowerGy = clampGy(snapTrack(placement.coreY0Db + placement.coreHeightDb * 0.75));

      const isClkM2ColFree = (gx: number, gyLo: number, gyHi: number, selfEpGy: number, selfLz: number): boolean => {
        for (let gy = gyLo; gy <= gyHi; gy++) {
          if (gy === selfEpGy && selfLz === 1) continue;
          const pOwner = pinOwnerNetId[m2Base + gy * strideX + gx]!;
          if (pOwner !== 0 && pOwner !== clkNetId) return false;
        }
        return true;
      };

      const seenClkVia1 = new Set<string>();
      const seenClkVia2 = new Set<string>();
      const addClkVia1 = (xDb: number, yDb: number): void => {
        const key = `${xDb},${yDb}`;
        if (!seenClkVia1.has(key)) {
          seenClkVia1.add(key);
          baseVias.push({ net: clkNet, viaLayer: 6, xDb, yDb });
        }
      };
      const addClkVia2 = (xDb: number, yDb: number): void => {
        const key = `${xDb},${yDb}`;
        if (!seenClkVia2.has(key)) {
          seenClkVia2.add(key);
          baseVias.push({ net: clkNet, viaLayer: 8, xDb, yDb });
        }
      };

      const emitClkBranch = (ep: PinEndpoint, targetGy: number, usedCols: { minGx: number; maxGx: number }): void => {
        const targetY = trackToDb(targetGy);
        const epX = trackToDb(ep.gx);
        const epY = trackToDb(ep.gy);
        const gyLo = Math.min(targetGy, ep.gy);
        const gyHi = Math.max(targetGy, ep.gy);

        const pIdx = cellIndex(ep.gx, ep.gy, ep.lz);
        if (pinOwnerNetId[pIdx] === 0) pinOwnerNetId[pIdx] = clkNetId;
        commitGridCell(pIdx, clkNetId, clkGridCells);

        let branchGx = ep.gx;
        if (ep.gy !== targetGy && !isClkM2ColFree(ep.gx, gyLo, gyHi, ep.gy, ep.lz)) {
          for (let d = 1; d <= 12; d++) {
            if (ep.gx + d <= maxGx && isClkM2ColFree(ep.gx + d, gyLo, gyHi, -1, -1)) {
              branchGx = ep.gx + d;
              break;
            }
            if (ep.gx - d >= 0 && isClkM2ColFree(ep.gx - d, gyLo, gyHi, -1, -1)) {
              branchGx = ep.gx - d;
              break;
            }
          }
        }

        const branchX = trackToDb(branchGx);
        if (branchGx < usedCols.minGx) usedCols.minGx = branchGx;
        if (branchGx > usedCols.maxGx) usedCols.maxGx = branchGx;

        if (branchGx !== ep.gx) {
          // Dogleg around foreign M2 signal pin via M3 at ep.gy
          if (ep.lz === 0) addClkVia1(epX, epY);
          addClkVia2(epX, epY);
          baseWires.push({
            net: clkNet,
            layer: 9,
            widthDb: WIRE_WIDTH_DB,
            points: [
              { x: epX, y: epY },
              { x: branchX, y: epY },
            ],
            isClock: true,
          });
          addClkVia2(branchX, epY);
          const sx = ep.gx <= branchGx ? 1 : -1;
          for (let gx = ep.gx; ; gx += sx) {
            commitGridCell(m3Base + ep.gy * strideX + gx, clkNetId, clkGridCells);
            if (gx === branchGx) break;
          }
        } else if (ep.lz === 0) {
          addClkVia1(epX, epY);
        }

        if (epY !== targetY) {
          baseWires.push({
            net: clkNet,
            layer: 7,
            widthDb: WIRE_WIDTH_DB,
            points: [
              { x: branchX, y: targetY },
              { x: branchX, y: epY },
            ],
            isClock: true,
          });
        }
        addClkVia2(branchX, targetY);

        for (let gy = gyLo; gy <= gyHi; gy++) {
          commitGridCell(m2Base + gy * strideX + branchGx, clkNetId, clkGridCells);
        }
      };

      if (clkEndpoints.length >= 16 && upperGy !== lowerGy) {
        // 2-level balanced H-tree: 2 horizontal M3 sub-spines + central M4 vertical trunk
        const rawCenterGx = clampGx(Math.round((minClkGx + maxClkGx) * 0.5));
        let centerGx = rawCenterGx;
        if (strapCols.has(centerGx)) {
          for (let d = 1; d <= maxGx; d++) {
            if (rawCenterGx + d <= maxGx && !strapCols.has(rawCenterGx + d)) {
              centerGx = rawCenterGx + d;
              break;
            }
            if (rawCenterGx - d >= 0 && !strapCols.has(rawCenterGx - d)) {
              centerGx = rawCenterGx - d;
              break;
            }
          }
        }

        const upperY = trackToDb(upperGy);
        const lowerY = trackToDb(lowerGy);
        const centerX = trackToDb(centerGx);
        const usedCols = { minGx: Math.min(minClkGx, centerGx), maxGx: Math.max(maxClkGx, centerGx) };

        for (const ep of clkEndpoints) {
          const targetGy = Math.abs(ep.gy - upperGy) <= Math.abs(ep.gy - lowerGy) ? upperGy : lowerGy;
          emitClkBranch(ep, targetGy, usedCols);
        }

        const spineMinX = Math.min(minX, trackToDb(usedCols.minGx));
        const spineMaxX = Math.max(maxX, trackToDb(usedCols.maxGx));

        baseWires.push({
          net: clkNet,
          layer: 9,
          widthDb: 240,
          points: [
            { x: spineMinX, y: upperY },
            { x: spineMaxX, y: upperY },
          ],
          isClock: true,
        });
        baseWires.push({
          net: clkNet,
          layer: 9,
          widthDb: 240,
          points: [
            { x: spineMinX, y: lowerY },
            { x: spineMaxX, y: lowerY },
          ],
          isClock: true,
        });
        baseWires.push({
          net: clkNet,
          layer: 11,
          widthDb: WIRE_WIDTH_DB,
          points: [
            { x: centerX, y: upperY },
            { x: centerX, y: lowerY },
          ],
          isClock: true,
        });
        baseVias.push({ net: clkNet, viaLayer: 10, xDb: centerX, yDb: upperY });
        baseVias.push({ net: clkNet, viaLayer: 10, xDb: centerX, yDb: lowerY });

        for (let gx = usedCols.minGx; gx <= usedCols.maxGx; gx++) {
          const uIdx = m3Base + upperGy * strideX + gx;
          if (pinOwnerNetId[uIdx] === 0) commitGridCell(uIdx, clkNetId, clkGridCells);
          const lIdx = m3Base + lowerGy * strideX + gx;
          if (pinOwnerNetId[lIdx] === 0) commitGridCell(lIdx, clkNetId, clkGridCells);
        }
        const trunkGyLo = Math.min(upperGy, lowerGy);
        const trunkGyHi = Math.max(upperGy, lowerGy);
        for (let gy = trunkGyLo; gy <= trunkGyHi; gy++) {
          const tIdx = m4Base + gy * strideX + centerGx;
          if (pinOwnerNetId[tIdx] === 0) commitGridCell(tIdx, clkNetId, clkGridCells);
        }
      } else {
        // Single horizontal M3 spine for small clock trees (< 16 sinks)
        const spineGy = clampGy(snapTrack(placement.coreY0Db + placement.coreHeightDb * 0.5));
        const spineY = trackToDb(spineGy);
        const usedCols = { minGx: minClkGx, maxGx: maxClkGx };

        for (const ep of clkEndpoints) {
          emitClkBranch(ep, spineGy, usedCols);
        }

        const spineMinX = Math.min(minX, trackToDb(usedCols.minGx));
        const spineMaxX = Math.max(maxX, trackToDb(usedCols.maxGx));

        baseWires.push({
          net: clkNet,
          layer: 9,
          widthDb: 240,
          points: [
            { x: spineMinX, y: spineY },
            { x: spineMaxX, y: spineY },
          ],
          isClock: true,
        });

        for (let gx = usedCols.minGx; gx <= usedCols.maxGx; gx++) {
          const idx = m3Base + spineGy * strideX + gx;
          if (pinOwnerNetId[idx] === 0) commitGridCell(idx, clkNetId, clkGridCells);
        }
      }
    }
  }

  let activeNetWires: RoutedWireSegment[] = [];
  let activeNetVias: RoutedVia[] = [];
  let activeNetGridCells: number[] = [];
  let activeNetUsedFallback = false;

  const emitViaStack = (net: string, xDb: number, yDb: number, fromLz: number, toLz: number): void => {
    if (fromLz === toLz) return;
    const lo = fromLz < toLz ? fromLz : toLz;
    const hi = fromLz < toLz ? toLz : fromLz;
    for (let l = lo; l < hi; l++) {
      activeNetVias.push({ net, viaLayer: VIA_LAYERS[l]!, xDb, yDb });
    }
  };

  const emitOrthogonalFallback = (netId: number, net: string, a: PinEndpoint, b: PinEndpoint) => {
    activeNetUsedFallback = true;

    const axDb = trackToDb(a.gx);
    const ayDb = trackToDb(a.gy);
    const bxDb = trackToDb(b.gx);
    const byDb = trackToDb(b.gy);
    const midX = bxDb;
    const midY = ayDb;
    const m3Base = 2 * planeSize;
    const m2Base = 1 * planeSize;

    if (axDb !== midX) {
      activeNetWires.push({
        net,
        layer: 9, // M3 horizontal
        widthDb: WIRE_WIDTH_DB,
        points: [
          { x: axDb, y: ayDb },
          { x: midX, y: midY },
        ],
      });
      const sx = a.gx <= b.gx ? 1 : -1;
      for (let gx = a.gx; ; gx += sx) {
        commitGridCell(m3Base + a.gy * strideX + gx, netId, activeNetGridCells);
        if (gx === b.gx) break;
      }
    }
    if (midY !== byDb) {
      activeNetWires.push({
        net,
        layer: 7, // M2 vertical
        widthDb: WIRE_WIDTH_DB,
        points: [
          { x: midX, y: midY },
          { x: bxDb, y: byDb },
        ],
      });
      activeNetVias.push({ net, viaLayer: 8, xDb: midX, yDb: midY });
      const sy = a.gy <= b.gy ? 1 : -1;
      for (let gy = a.gy; ; gy += sy) {
        commitGridCell(m2Base + gy * strideX + b.gx, netId, activeNetGridCells);
        if (gy === b.gy) break;
      }
    }
    if (a.lz === 0) activeNetVias.push({ net, viaLayer: 6, xDb: axDb, yDb: ayDb });
    if (b.lz === 0) activeNetVias.push({ net, viaLayer: 6, xDb: bxDb, yDb: byDb });
  };

  const isPatternCellFree = (idx: number, netId: number): boolean => {
    const pOwner = pinOwnerNetId[idx]!;
    if (pOwner !== 0 && pOwner !== netId) return false;
    const occ = occCount[idx]!;
    return occ === 0 || (occ === 1 && soleOwnerNet[idx] === netId);
  };

  const scorePatternCell = (idx: number, netId: number, presentPenalty: number): number => {
    const pOwner = pinOwnerNetId[idx]!;
    if (pOwner !== 0 && pOwner !== netId) return Infinity;
    const occ = occCount[idx]!;
    const hCost = 1.0 + historyPenalty[idx]!;
    if (occ === 0) return hCost;
    if (occ === 1 && soleOwnerNet[idx] === netId) return 0.5;
    return hCost * (1 + presentPenalty * occ);
  };

  const commitAndEmitPatternL = (
    netId: number,
    net: string,
    src: PinEndpoint,
    dst: PinEndpoint,
    hLz: number,
    vLz: number,
    horizFirst: boolean,
  ): void => {
    const x0 = src.gx;
    const y0 = src.gy;
    const x1 = dst.gx;
    const y1 = dst.gy;
    const hBase = hLz * planeSize;
    const vBase = vLz * planeSize;
    const sxDb = trackToDb(x0);
    const syDb = trackToDb(y0);
    const dxDb = trackToDb(x1);
    const dyDb = trackToDb(y1);

    if (horizFirst) {
      const sx = x0 <= x1 ? 1 : -1;
      for (let x = x0; ; x += sx) {
        commitGridCell(hBase + y0 * strideX + x, netId, activeNetGridCells);
        if (x === x1) break;
      }
      if (y0 !== y1) {
        const sy = y0 <= y1 ? 1 : -1;
        for (let y = y0; ; y += sy) {
          commitGridCell(vBase + y * strideX + x1, netId, activeNetGridCells);
          if (y === y1) break;
        }
      }
      if (x0 !== x1) {
        activeNetWires.push({
          net,
          layer: METAL_LAYERS[hLz]!,
          widthDb: WIRE_WIDTH_DB,
          points: [
            { x: sxDb, y: syDb },
            { x: dxDb, y: syDb },
          ],
        });
        emitViaStack(net, sxDb, syDb, src.lz, hLz);
        emitViaStack(net, dxDb, syDb, hLz, y0 !== y1 ? vLz : dst.lz);
      } else {
        emitViaStack(net, sxDb, syDb, src.lz, vLz);
      }
      if (y0 !== y1) {
        activeNetWires.push({
          net,
          layer: METAL_LAYERS[vLz]!,
          widthDb: WIRE_WIDTH_DB,
          points: [
            { x: dxDb, y: syDb },
            { x: dxDb, y: dyDb },
          ],
        });
        emitViaStack(net, dxDb, dyDb, vLz, dst.lz);
      }
      return;
    }

    const sy = y0 <= y1 ? 1 : -1;
    for (let y = y0; ; y += sy) {
      commitGridCell(vBase + y * strideX + x0, netId, activeNetGridCells);
      if (y === y1) break;
    }
    if (x0 !== x1) {
      const sx = x0 <= x1 ? 1 : -1;
      for (let x = x0; ; x += sx) {
        commitGridCell(hBase + y1 * strideX + x, netId, activeNetGridCells);
        if (x === x1) break;
      }
    }
    if (y0 !== y1) {
      activeNetWires.push({
        net,
        layer: METAL_LAYERS[vLz]!,
        widthDb: WIRE_WIDTH_DB,
        points: [
          { x: sxDb, y: syDb },
          { x: sxDb, y: dyDb },
        ],
      });
      emitViaStack(net, sxDb, syDb, src.lz, vLz);
      emitViaStack(net, sxDb, dyDb, vLz, x0 !== x1 ? hLz : dst.lz);
    } else {
      emitViaStack(net, sxDb, syDb, src.lz, hLz);
    }
    if (x0 !== x1) {
      activeNetWires.push({
        net,
        layer: METAL_LAYERS[hLz]!,
        widthDb: WIRE_WIDTH_DB,
        points: [
          { x: sxDb, y: dyDb },
          { x: dxDb, y: dyDb },
        ],
      });
      emitViaStack(net, dxDb, dyDb, hLz, dst.lz);
    }
  };

  const scorePatternL = (
    netId: number,
    src: PinEndpoint,
    dst: PinEndpoint,
    hLz: number,
    vLz: number,
    horizFirst: boolean,
    presentPenalty: number,
    requireFree: boolean,
  ): number => {
    const x0 = src.gx;
    const y0 = src.gy;
    const x1 = dst.gx;
    const y1 = dst.gy;
    const hBase = hLz * planeSize;
    const vBase = vLz * planeSize;
    let total = 0;

    if (horizFirst) {
      const sx = x0 <= x1 ? 1 : -1;
      for (let x = x0; ; x += sx) {
        if (!(x === x0 && hLz === src.lz) && !(x === x1 && y0 === y1 && hLz === dst.lz)) {
          const idx = hBase + y0 * strideX + x;
          if (requireFree) {
            if (!isPatternCellFree(idx, netId)) return Infinity;
          } else {
            const c = scorePatternCell(idx, netId, presentPenalty);
            if (c === Infinity) return Infinity;
            total += c;
          }
        }
        if (x === x1) break;
      }
      if (y0 !== y1) {
        const sy = y0 <= y1 ? 1 : -1;
        for (let y = y0; ; y += sy) {
          if (!(y === y1 && vLz === dst.lz)) {
            const idx = vBase + y * strideX + x1;
            if (requireFree) {
              if (!isPatternCellFree(idx, netId)) return Infinity;
            } else {
              const c = scorePatternCell(idx, netId, presentPenalty);
              if (c === Infinity) return Infinity;
              total += c;
            }
          }
          if (y === y1) break;
        }
      }
      return (
        total +
        4 *
          (Math.abs(src.lz - hLz) + (y0 !== y1 ? Math.abs(hLz - vLz) + Math.abs(vLz - dst.lz) : Math.abs(hLz - dst.lz)))
      );
    }

    const sy = y0 <= y1 ? 1 : -1;
    for (let y = y0; ; y += sy) {
      if (!(y === y0 && vLz === src.lz) && !(y === y1 && x0 === x1 && vLz === dst.lz)) {
        const idx = vBase + y * strideX + x0;
        if (requireFree) {
          if (!isPatternCellFree(idx, netId)) return Infinity;
        } else {
          const c = scorePatternCell(idx, netId, presentPenalty);
          if (c === Infinity) return Infinity;
          total += c;
        }
      }
      if (y === y1) break;
    }
    if (x0 !== x1) {
      const sx = x0 <= x1 ? 1 : -1;
      for (let x = x0; ; x += sx) {
        if (!(x === x1 && hLz === dst.lz)) {
          const idx = hBase + y1 * strideX + x;
          if (requireFree) {
            if (!isPatternCellFree(idx, netId)) return Infinity;
          } else {
            const c = scorePatternCell(idx, netId, presentPenalty);
            if (c === Infinity) return Infinity;
            total += c;
          }
        }
        if (x === x1) break;
      }
    }
    return (
      total +
      4 * (Math.abs(src.lz - vLz) + (x0 !== x1 ? Math.abs(vLz - hLz) + Math.abs(hLz - dst.lz) : Math.abs(vLz - dst.lz)))
    );
  };

  /**
   * Attempts collision-free 1-bend L-shape pattern routing on preferred-direction metal layers
   * (H on even layer, V on odd layer) before invoking 3D grid A*.
   */
  const tryPatternRouteL = (
    netId: number,
    net: string,
    src: PinEndpoint,
    dst: PinEndpoint,
    hLz: number,
    vLz: number,
    horizFirst: boolean,
  ): boolean => {
    if (scorePatternL(netId, src, dst, hLz, vLz, horizFirst, 0, true) === Infinity) return false;
    commitAndEmitPatternL(netId, net, src, dst, hLz, vLz, horizFirst);
    return true;
  };

  const commitAndEmitPatternZ = (
    netId: number,
    net: string,
    src: PinEndpoint,
    dst: PinEndpoint,
    hLz: number,
    vLz: number,
    midGy: number,
  ): void => {
    const x0 = src.gx;
    const y0 = src.gy;
    const x1 = dst.gx;
    const y1 = dst.gy;
    if (midGy === y0) {
      commitAndEmitPatternL(netId, net, src, dst, hLz, vLz, true);
      return;
    }
    if (midGy === y1) {
      commitAndEmitPatternL(netId, net, src, dst, hLz, vLz, false);
      return;
    }
    const hBase = hLz * planeSize;
    const vBase = vLz * planeSize;
    const sy1 = y0 <= midGy ? 1 : -1;
    const sx = x0 <= x1 ? 1 : -1;
    const sy2 = midGy <= y1 ? 1 : -1;
    for (let y = y0; ; y += sy1) {
      commitGridCell(vBase + y * strideX + x0, netId, activeNetGridCells);
      if (y === midGy) break;
    }
    for (let x = x0; ; x += sx) {
      commitGridCell(hBase + midGy * strideX + x, netId, activeNetGridCells);
      if (x === x1) break;
    }
    for (let y = midGy; ; y += sy2) {
      commitGridCell(vBase + y * strideX + x1, netId, activeNetGridCells);
      if (y === y1) break;
    }

    const sxDb = trackToDb(x0);
    const syDb = trackToDb(y0);
    const dxDb = trackToDb(x1);
    const dyDb = trackToDb(y1);
    const midYDb = trackToDb(midGy);

    emitViaStack(net, sxDb, syDb, src.lz, vLz);
    activeNetWires.push({
      net,
      layer: METAL_LAYERS[vLz]!,
      widthDb: WIRE_WIDTH_DB,
      points: [
        { x: sxDb, y: syDb },
        { x: sxDb, y: midYDb },
      ],
    });
    if (x0 !== x1) {
      emitViaStack(net, sxDb, midYDb, vLz, hLz);
      activeNetWires.push({
        net,
        layer: METAL_LAYERS[hLz]!,
        widthDb: WIRE_WIDTH_DB,
        points: [
          { x: sxDb, y: midYDb },
          { x: dxDb, y: midYDb },
        ],
      });
      emitViaStack(net, dxDb, midYDb, hLz, vLz);
    }
    activeNetWires.push({
      net,
      layer: METAL_LAYERS[vLz]!,
      widthDb: WIRE_WIDTH_DB,
      points: [
        { x: dxDb, y: midYDb },
        { x: dxDb, y: dyDb },
      ],
    });
    emitViaStack(net, dxDb, dyDb, vLz, dst.lz);
  };

  const scorePatternZ = (
    netId: number,
    src: PinEndpoint,
    dst: PinEndpoint,
    hLz: number,
    vLz: number,
    midGy: number,
    presentPenalty: number,
    requireFree: boolean,
  ): number => {
    if (midGy < 0 || midGy > maxGy) return Infinity;
    const x0 = src.gx;
    const y0 = src.gy;
    const x1 = dst.gx;
    const y1 = dst.gy;
    if (midGy === y0) return scorePatternL(netId, src, dst, hLz, vLz, true, presentPenalty, requireFree);
    if (midGy === y1) return scorePatternL(netId, src, dst, hLz, vLz, false, presentPenalty, requireFree);

    const hBase = hLz * planeSize;
    const vBase = vLz * planeSize;
    let total = 0;

    const sy1 = y0 <= midGy ? 1 : -1;
    for (let y = y0; ; y += sy1) {
      if (!(y === y0 && vLz === src.lz)) {
        const idx = vBase + y * strideX + x0;
        if (requireFree) {
          if (!isPatternCellFree(idx, netId)) return Infinity;
        } else {
          const c = scorePatternCell(idx, netId, presentPenalty);
          if (c === Infinity) return Infinity;
          total += c;
        }
      }
      if (y === midGy) break;
    }
    const sx = x0 <= x1 ? 1 : -1;
    for (let x = x0; ; x += sx) {
      const idx = hBase + midGy * strideX + x;
      if (requireFree) {
        if (!isPatternCellFree(idx, netId)) return Infinity;
      } else {
        const c = scorePatternCell(idx, netId, presentPenalty);
        if (c === Infinity) return Infinity;
        total += c;
      }
      if (x === x1) break;
    }
    const sy2 = midGy <= y1 ? 1 : -1;
    for (let y = midGy; ; y += sy2) {
      if (!(y === y1 && vLz === dst.lz)) {
        const idx = vBase + y * strideX + x1;
        if (requireFree) {
          if (!isPatternCellFree(idx, netId)) return Infinity;
        } else {
          const c = scorePatternCell(idx, netId, presentPenalty);
          if (c === Infinity) return Infinity;
          total += c;
        }
      }
      if (y === y1) break;
    }
    return total + 4 * (Math.abs(src.lz - vLz) + Math.abs(vLz - dst.lz) + (x0 !== x1 ? 2 * Math.abs(vLz - hLz) : 0));
  };

  /**
   * Attempts collision-free 3-segment Z-shape channel routing using an off-row horizontal track `midGy`
   * on `hLz` (even) and vertical drops on `vLz` (odd) at `x0` and `x1`, unlocking inter-row tracks.
   */
  const tryPatternRouteZ = (
    netId: number,
    net: string,
    src: PinEndpoint,
    dst: PinEndpoint,
    hLz: number,
    vLz: number,
    midGy: number,
  ): boolean => {
    if (scorePatternZ(netId, src, dst, hLz, vLz, midGy, 0, true) === Infinity) return false;
    commitAndEmitPatternZ(netId, net, src, dst, hLz, vLz, midGy);
    return true;
  };

  // Reusable path scratch arrays for A* reconstruction
  const pathGx: number[] = [];
  const pathGy: number[] = [];
  const pathLz: number[] = [];

  const runAStar = (
    netId: number,
    net: string,
    src: PinEndpoint,
    dst: PinEndpoint,
    allowCongested: boolean,
    presentPenalty: number,
    boxMargin: number,
    maxExpansions: number,
  ): boolean => {
    if (wasmRouter) {
      const wLen = wasmRouter.astar(
        netId,
        src.gx,
        src.gy,
        src.lz,
        dst.gx,
        dst.gy,
        dst.lz,
        allowCongested ? 1 : 0,
        presentPenalty,
        boxMargin,
        maxExpansions,
        isEco ? 1 : 0,
      );
      refreshWasmRouterViews();
      if (wLen <= 0) return false;
      const wPath = new Int32Array(wasmRouter.memory.buffer, wasmRouter.getPathPtr(), wLen);
      pathGx.length = 0;
      pathGy.length = 0;
      pathLz.length = 0;
      for (let i = 0; i < wLen; i++) {
        const cur = wPath[i]!;
        commitGridCell(cur, netId, activeNetGridCells);
        const lz = (cur / planeSize) | 0;
        const rem = cur - lz * planeSize;
        const gy = (rem / strideX) | 0;
        const gx = rem - gy * strideX;
        pathGx.push(gx);
        pathGy.push(gy);
        pathLz.push(lz);
      }
      // Emit collinear-simplified 2-point orthogonal segments
      let runStart = 0;
      let runDx = 0;
      let runDy = 0;
      for (let i = 1; i < wLen; i++) {
        const prevLz = pathLz[i - 1]!;
        const currLz = pathLz[i]!;
        if (currLz !== prevLz) {
          if (i - 1 > runStart) {
            activeNetWires.push({
              net,
              layer: METAL_LAYERS[prevLz]!,
              widthDb: WIRE_WIDTH_DB,
              points: [
                { x: trackToDb(pathGx[runStart]!), y: trackToDb(pathGy[runStart]!) },
                { x: trackToDb(pathGx[i - 1]!), y: trackToDb(pathGy[i - 1]!) },
              ],
            });
          }
          emitViaStack(net, trackToDb(pathGx[i]!), trackToDb(pathGy[i]!), prevLz, currLz);
          runStart = i;
          runDx = 0;
          runDy = 0;
          continue;
        }
        const dx = pathGx[i]! - pathGx[i - 1]!;
        const dy = pathGy[i]! - pathGy[i - 1]!;
        if (runDx === 0 && runDy === 0) {
          runDx = dx;
          runDy = dy;
        } else if (dx !== runDx || dy !== runDy) {
          activeNetWires.push({
            net,
            layer: METAL_LAYERS[currLz]!,
            widthDb: WIRE_WIDTH_DB,
            points: [
              { x: trackToDb(pathGx[runStart]!), y: trackToDb(pathGy[runStart]!) },
              { x: trackToDb(pathGx[i - 1]!), y: trackToDb(pathGy[i - 1]!) },
            ],
          });
          runStart = i - 1;
          runDx = dx;
          runDy = dy;
        }
      }
      if (wLen - 1 > runStart) {
        const lastLz = pathLz[wLen - 1]!;
        activeNetWires.push({
          net,
          layer: METAL_LAYERS[lastLz]!,
          widthDb: WIRE_WIDTH_DB,
          points: [
            { x: trackToDb(pathGx[runStart]!), y: trackToDb(pathGy[runStart]!) },
            { x: trackToDb(pathGx[wLen - 1]!), y: trackToDb(pathGy[wLen - 1]!) },
          ],
        });
      }
      return true;
    }

    const manhattan = Math.abs(dst.gx - src.gx) + Math.abs(dst.gy - src.gy);
    const minBx = Math.max(0, Math.min(src.gx, dst.gx) - boxMargin);
    const maxBx = Math.min(maxGx, Math.max(src.gx, dst.gx) + boxMargin);
    const minBy = Math.max(0, Math.min(src.gy, dst.gy) - boxMargin);
    const maxBy = Math.min(maxGy, Math.max(src.gy, dst.gy) + boxMargin);

    const vStamp = pool.visitStamp;
    const gArr = pool.gScore;
    const pArr = pool.parentGrid;

    pool.searchGen += 1;
    if (pool.searchGen >= 0x7ffffff0) {
      vStamp.fill(0, 0, gridSize);
      pool.searchGen = 1;
    }
    const gen = pool.searchGen;
    heap.clear();

    const startIdx = cellIndex(src.gx, src.gy, src.lz);
    const goalIdx = cellIndex(dst.gx, dst.gy, dst.lz);
    // Keep heuristic modest so A* willingly detours around occupied tracks instead of tunneling through them
    const hScale = allowCongested ? 1.55 : 1.35;
    vStamp[startIdx] = gen;
    gArr[startIdx] = 0;
    pArr[startIdx] = -1;
    heap.push(startIdx, manhattan * hScale + Math.abs(dst.lz - src.lz) * 2);

    let foundIdx = -1;
    let expansions = 0;

    while (heap.length > 0 && expansions++ < maxExpansions) {
      const currIdx = heap.popId();
      if (currIdx === goalIdx) {
        foundIdx = currIdx;
        break;
      }

      const currLz = (currIdx / planeSize) | 0;
      const rem = currIdx - currLz * planeSize;
      const currGy = (rem / strideX) | 0;
      const currGx = rem - currGy * strideX;
      const currG = gArr[currIdx]!;

      // Preferred direction: even layers (M1=0, M3=2) horizontal, odd layers (M2=1, M4=3) vertical
      // Reserve top-level M4 for power grid, clock spine, and genuine vertical overflow
      const dirPenalty = currLz === 3 ? (isEco ? 1.4 : 3.2) : currLz === 2 ? 1.15 : 1;
      const horizCost = ((currLz & 1) === 0 ? 1 : 3.5) * dirPenalty;
      const vertCost = ((currLz & 1) === 0 ? 3.5 : 1) * dirPenalty;

      if (currGx + 1 <= maxBx) {
        const nbIdx = currIdx + 1;
        const pOwner = pinOwnerNetId[nbIdx]!;
        if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
          const occ = occCount[nbIdx]!;
          const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
          if (!sharedOther || allowCongested) {
            const hCost = 1.0 + historyPenalty[nbIdx]!;
            const mult =
              nbIdx === goalIdx ? 1 : sharedOther ? hCost * (1 + presentPenalty * occ) : occ === 0 ? hCost : 1;
            const nextG = currG + horizCost * mult;
            if (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!) {
              vStamp[nbIdx] = gen;
              gArr[nbIdx] = nextG;
              pArr[nbIdx] = currIdx;
              const h =
                (Math.abs(dst.gx - (currGx + 1)) + Math.abs(dst.gy - currGy)) * hScale +
                Math.abs(dst.lz - currLz) * 3.5;
              heap.push(nbIdx, nextG + h);
            }
          }
        }
      }
      if (currGx - 1 >= minBx) {
        const nbIdx = currIdx - 1;
        const pOwner = pinOwnerNetId[nbIdx]!;
        if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
          const occ = occCount[nbIdx]!;
          const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
          if (!sharedOther || allowCongested) {
            const hCost = 1.0 + historyPenalty[nbIdx]!;
            const mult =
              nbIdx === goalIdx ? 1 : sharedOther ? hCost * (1 + presentPenalty * occ) : occ === 0 ? hCost : 1;
            const nextG = currG + horizCost * mult;
            if (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!) {
              vStamp[nbIdx] = gen;
              gArr[nbIdx] = nextG;
              pArr[nbIdx] = currIdx;
              const h =
                (Math.abs(dst.gx - (currGx - 1)) + Math.abs(dst.gy - currGy)) * hScale +
                Math.abs(dst.lz - currLz) * 3.5;
              heap.push(nbIdx, nextG + h);
            }
          }
        }
      }
      if (currGy + 1 <= maxBy) {
        const nbIdx = currIdx + strideX;
        const pOwner = pinOwnerNetId[nbIdx]!;
        if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
          const occ = occCount[nbIdx]!;
          const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
          if (!sharedOther || allowCongested) {
            const hCost = 1.0 + historyPenalty[nbIdx]!;
            const mult =
              nbIdx === goalIdx ? 1 : sharedOther ? hCost * (1 + presentPenalty * occ) : occ === 0 ? hCost : 1;
            const nextG = currG + vertCost * mult;
            if (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!) {
              vStamp[nbIdx] = gen;
              gArr[nbIdx] = nextG;
              pArr[nbIdx] = currIdx;
              const h =
                (Math.abs(dst.gx - currGx) + Math.abs(dst.gy - (currGy + 1))) * hScale +
                Math.abs(dst.lz - currLz) * 3.5;
              heap.push(nbIdx, nextG + h);
            }
          }
        }
      }
      if (currGy - 1 >= minBy) {
        const nbIdx = currIdx - strideX;
        const pOwner = pinOwnerNetId[nbIdx]!;
        if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
          const occ = occCount[nbIdx]!;
          const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
          if (!sharedOther || allowCongested) {
            const hCost = 1.0 + historyPenalty[nbIdx]!;
            const mult =
              nbIdx === goalIdx ? 1 : sharedOther ? hCost * (1 + presentPenalty * occ) : occ === 0 ? hCost : 1;
            const nextG = currG + vertCost * mult;
            if (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!) {
              vStamp[nbIdx] = gen;
              gArr[nbIdx] = nextG;
              pArr[nbIdx] = currIdx;
              const h =
                (Math.abs(dst.gx - currGx) + Math.abs(dst.gy - (currGy - 1))) * hScale +
                Math.abs(dst.lz - currLz) * 3.5;
              heap.push(nbIdx, nextG + h);
            }
          }
        }
      }
      if (currLz + 1 < METAL_LAYERS.length) {
        const nbIdx = currIdx + planeSize;
        const pOwner = pinOwnerNetId[nbIdx]!;
        if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
          const occ = occCount[nbIdx]!;
          const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
          if (!sharedOther || allowCongested) {
            const hCost = 1.0 + historyPenalty[nbIdx]!;
            const mult =
              nbIdx === goalIdx ? 1 : sharedOther ? hCost * (1 + presentPenalty * occ) : occ === 0 ? hCost : 1;
            const upViaCost = currLz === 2 ? (isEco ? 8 : 32) : 4;
            const nextG = currG + upViaCost * mult;
            if (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!) {
              vStamp[nbIdx] = gen;
              gArr[nbIdx] = nextG;
              pArr[nbIdx] = currIdx;
              const h =
                (Math.abs(dst.gx - currGx) + Math.abs(dst.gy - currGy)) * hScale +
                Math.abs(dst.lz - (currLz + 1)) * 3.5;
              heap.push(nbIdx, nextG + h);
            }
          }
        }
      }
      if (currLz - 1 >= 0) {
        const nbIdx = currIdx - planeSize;
        const pOwner = pinOwnerNetId[nbIdx]!;
        if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
          const occ = occCount[nbIdx]!;
          const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
          if (!sharedOther || allowCongested) {
            const hCost = 1.0 + historyPenalty[nbIdx]!;
            const mult =
              nbIdx === goalIdx ? 1 : sharedOther ? hCost * (1 + presentPenalty * occ) : occ === 0 ? hCost : 1;
            const downViaCost = 4;
            const nextG = currG + downViaCost * mult;
            if (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!) {
              vStamp[nbIdx] = gen;
              gArr[nbIdx] = nextG;
              pArr[nbIdx] = currIdx;
              const h =
                (Math.abs(dst.gx - currGx) + Math.abs(dst.gy - currGy)) * hScale +
                Math.abs(dst.lz - (currLz - 1)) * 3.5;
              heap.push(nbIdx, nextG + h);
            }
          }
        }
      }
    }

    if (foundIdx < 0) return false;

    // Reconstruct path and commit grid occupancy
    pathGx.length = 0;
    pathGy.length = 0;
    pathLz.length = 0;
    let cur = foundIdx;
    while (cur >= 0) {
      commitGridCell(cur, netId, activeNetGridCells);
      const lz = (cur / planeSize) | 0;
      const rem = cur - lz * planeSize;
      const gy = (rem / strideX) | 0;
      const gx = rem - gy * strideX;
      pathGx.push(gx);
      pathGy.push(gy);
      pathLz.push(lz);
      cur = pArr[cur]!;
    }
    pathGx.reverse();
    pathGy.reverse();
    pathLz.reverse();

    // Emit collinear-simplified 2-point orthogonal segments so GDSII & 3D extraction hit the box fast-path
    const pLen = pathGx.length;
    let runStart = 0;
    let runDx = 0;
    let runDy = 0;
    for (let i = 1; i < pLen; i++) {
      const prevLz = pathLz[i - 1]!;
      const currLz = pathLz[i]!;
      const stepDx = Math.sign(pathGx[i]! - pathGx[i - 1]!);
      const stepDy = Math.sign(pathGy[i]! - pathGy[i - 1]!);
      if (currLz !== prevLz) {
        if (i - 1 > runStart) {
          activeNetWires.push({
            net,
            layer: METAL_LAYERS[prevLz]!,
            widthDb: WIRE_WIDTH_DB,
            points: [
              { x: trackToDb(pathGx[runStart]!), y: trackToDb(pathGy[runStart]!) },
              { x: trackToDb(pathGx[i - 1]!), y: trackToDb(pathGy[i - 1]!) },
            ],
          });
        }
        const viaIdx = prevLz < currLz ? prevLz : currLz;
        activeNetVias.push({
          net,
          viaLayer: VIA_LAYERS[viaIdx]!,
          xDb: trackToDb(pathGx[i - 1]!),
          yDb: trackToDb(pathGy[i - 1]!),
        });
        runStart = i;
        runDx = 0;
        runDy = 0;
      } else if (runDx === 0 && runDy === 0) {
        runDx = stepDx;
        runDy = stepDy;
      } else if (stepDx !== runDx || stepDy !== runDy) {
        activeNetWires.push({
          net,
          layer: METAL_LAYERS[currLz]!,
          widthDb: WIRE_WIDTH_DB,
          points: [
            { x: trackToDb(pathGx[runStart]!), y: trackToDb(pathGy[runStart]!) },
            { x: trackToDb(pathGx[i - 1]!), y: trackToDb(pathGy[i - 1]!) },
          ],
        });
        runStart = i - 1;
        runDx = stepDx;
        runDy = stepDy;
      }
    }
    if (pLen - 1 > runStart) {
      const lastLz = pathLz[pLen - 1]!;
      activeNetWires.push({
        net,
        layer: METAL_LAYERS[lastLz]!,
        widthDb: WIRE_WIDTH_DB,
        points: [
          { x: trackToDb(pathGx[runStart]!), y: trackToDb(pathGy[runStart]!) },
          { x: trackToDb(pathGx[pLen - 1]!), y: trackToDb(pathGy[pLen - 1]!) },
        ],
      });
    }
    return true;
  };

  const scorePatternZX = (
    netId: number,
    src: PinEndpoint,
    dst: PinEndpoint,
    hLz: number,
    vLz: number,
    midGx: number,
    presentPenalty: number,
    requireFree: boolean,
  ): number => {
    if (midGx < 0 || midGx > maxGx) return Infinity;
    const x0 = src.gx;
    const y0 = src.gy;
    const x1 = dst.gx;
    const y1 = dst.gy;
    if (midGx === x0) return scorePatternL(netId, src, dst, hLz, vLz, false, presentPenalty, requireFree);
    if (midGx === x1) return scorePatternL(netId, src, dst, hLz, vLz, true, presentPenalty, requireFree);

    const hBase = hLz * planeSize;
    const vBase = vLz * planeSize;
    let total = 0;

    const sx1 = x0 <= midGx ? 1 : -1;
    for (let x = x0; ; x += sx1) {
      if (!(x === x0 && hLz === src.lz)) {
        const idx = hBase + y0 * strideX + x;
        if (requireFree) {
          if (!isPatternCellFree(idx, netId)) return Infinity;
        } else {
          const c = scorePatternCell(idx, netId, presentPenalty);
          if (c === Infinity) return Infinity;
          total += c;
        }
      }
      if (x === midGx) break;
    }
    const sy = y0 <= y1 ? 1 : -1;
    for (let y = y0; ; y += sy) {
      const idx = vBase + y * strideX + midGx;
      if (requireFree) {
        if (!isPatternCellFree(idx, netId)) return Infinity;
      } else {
        const c = scorePatternCell(idx, netId, presentPenalty);
        if (c === Infinity) return Infinity;
        total += c;
      }
      if (y === y1) break;
    }
    const sx2 = midGx <= x1 ? 1 : -1;
    for (let x = midGx; ; x += sx2) {
      if (!(x === x1 && hLz === dst.lz)) {
        const idx = hBase + y1 * strideX + x;
        if (requireFree) {
          if (!isPatternCellFree(idx, netId)) return Infinity;
        } else {
          const c = scorePatternCell(idx, netId, presentPenalty);
          if (c === Infinity) return Infinity;
          total += c;
        }
      }
      if (x === x1) break;
    }
    return total + 4 * (Math.abs(src.lz - hLz) + Math.abs(hLz - dst.lz) + (y0 !== y1 ? 2 * Math.abs(hLz - vLz) : 0));
  };

  const commitAndEmitPatternZX = (
    netId: number,
    net: string,
    src: PinEndpoint,
    dst: PinEndpoint,
    hLz: number,
    vLz: number,
    midGx: number,
  ): void => {
    const x0 = src.gx;
    const y0 = src.gy;
    const x1 = dst.gx;
    const y1 = dst.gy;
    if (midGx === x0) {
      commitAndEmitPatternL(netId, net, src, dst, hLz, vLz, false);
      return;
    }
    if (midGx === x1) {
      commitAndEmitPatternL(netId, net, src, dst, hLz, vLz, true);
      return;
    }

    const hBase = hLz * planeSize;
    const vBase = vLz * planeSize;
    const sx1 = x0 <= midGx ? 1 : -1;
    const sy = y0 <= y1 ? 1 : -1;
    const sx2 = midGx <= x1 ? 1 : -1;

    for (let x = x0; ; x += sx1) {
      commitGridCell(hBase + y0 * strideX + x, netId, activeNetGridCells);
      if (x === midGx) break;
    }
    for (let y = y0; ; y += sy) {
      commitGridCell(vBase + y * strideX + midGx, netId, activeNetGridCells);
      if (y === y1) break;
    }
    for (let x = midGx; ; x += sx2) {
      commitGridCell(hBase + y1 * strideX + x, netId, activeNetGridCells);
      if (x === x1) break;
    }

    const sxDb = trackToDb(x0);
    const syDb = trackToDb(y0);
    const dxDb = trackToDb(x1);
    const dyDb = trackToDb(y1);
    const midXDb = trackToDb(midGx);

    emitViaStack(net, sxDb, syDb, src.lz, hLz);
    activeNetWires.push({
      net,
      layer: METAL_LAYERS[hLz]!,
      widthDb: WIRE_WIDTH_DB,
      points: [
        { x: sxDb, y: syDb },
        { x: midXDb, y: syDb },
      ],
    });
    if (y0 !== y1) {
      emitViaStack(net, midXDb, syDb, hLz, vLz);
      activeNetWires.push({
        net,
        layer: METAL_LAYERS[vLz]!,
        widthDb: WIRE_WIDTH_DB,
        points: [
          { x: midXDb, y: syDb },
          { x: midXDb, y: dyDb },
        ],
      });
      emitViaStack(net, midXDb, dyDb, vLz, hLz);
    }
    activeNetWires.push({
      net,
      layer: METAL_LAYERS[hLz]!,
      widthDb: WIRE_WIDTH_DB,
      points: [
        { x: midXDb, y: dyDb },
        { x: dxDb, y: dyDb },
      ],
    });
    emitViaStack(net, dxDb, dyDb, hLz, dst.lz);
  };

  /**
   * Attempts collision-free 3-segment X-jog Z-route using an intermediate vertical column `midGx`
   * on `vLz` (odd) and horizontal arms on `hLz` (even).
   */
  const tryPatternRouteZX = (
    netId: number,
    net: string,
    src: PinEndpoint,
    dst: PinEndpoint,
    hLz: number,
    vLz: number,
    midGx: number,
  ): boolean => {
    if (scorePatternZX(netId, src, dst, hLz, vLz, midGx, 0, true) === Infinity) return false;
    commitAndEmitPatternZX(netId, net, src, dst, hLz, vLz, midGx);
    return true;
  };

  const isEco = options?.ecoSeed !== undefined;

  const routeTwoPin = (
    netId: number,
    net: string,
    src: PinEndpoint,
    dst: PinEndpoint,
    negotiationActive: boolean,
    presentPenalty: number,
  ): void => {
    if (src.gx === dst.gx && src.gy === dst.gy) {
      emitViaStack(net, trackToDb(src.gx), trackToDb(src.gy), src.lz, dst.lz);
      return;
    }

    // Fast path: prefer local M1+M2 and intermediate M3+M2 routing before escalating to M4
    const manhattan = Math.abs(dst.gx - src.gx) + Math.abs(dst.gy - src.gy);
    if (manhattan <= 16) {
      if (tryPatternRouteL(netId, net, src, dst, 0, 1, true)) return;
      if (tryPatternRouteL(netId, net, src, dst, 0, 1, false)) return;
    }
    if (tryPatternRouteL(netId, net, src, dst, 2, 1, true)) return;
    if (tryPatternRouteL(netId, net, src, dst, 2, 1, false)) return;
    if (manhattan <= 48) {
      // Off-pin M1 horizontal Z-channels route local & inter-row connections cleanly on M1+M2
      for (let i = 0; i < Z_M1_DY_OFFSETS.length; i++) {
        const dy = Z_M1_DY_OFFSETS[i]!;
        const gyA = src.gy + dy;
        if (gyA >= 0 && gyA <= maxGy && isPinRowGy[gyA] === 0) {
          if (tryPatternRouteZ(netId, net, src, dst, 0, 1, gyA)) return;
        }
        const gyB = dst.gy + dy;
        if (gyB >= 0 && gyB <= maxGy && isPinRowGy[gyB] === 0) {
          if (tryPatternRouteZ(netId, net, src, dst, 0, 1, gyB)) return;
        }
      }
    }
    for (let i = 0; i < Z_MID_DY_OFFSETS.length; i++) {
      const dy = Z_MID_DY_OFFSETS[i]!;
      if (tryPatternRouteZ(netId, net, src, dst, 2, 1, src.gy + dy)) return;
      if (tryPatternRouteZ(netId, net, src, dst, 2, 1, dst.gy + dy)) return;
    }
    for (let i = 0; i < Z_MID_DX_OFFSETS.length; i++) {
      const dx = Z_MID_DX_OFFSETS[i]!;
      if (tryPatternRouteZX(netId, net, src, dst, 2, 1, src.gx + dx)) return;
      if (tryPatternRouteZX(netId, net, src, dst, 2, 1, dst.gx + dx)) return;
    }
    if (isEco && manhattan > 64) {
      if (tryPatternRouteL(netId, net, src, dst, 2, 3, true)) return;
      if (tryPatternRouteL(netId, net, src, dst, 2, 3, false)) return;
    }

    const tryBestCongestedPatternRoute = (): boolean => {
      let bestCost = Infinity;
      let bestKind: "L" | "Z" | "ZX" = "L";
      let bestHLz = 2;
      let bestVLz = 1;
      let bestHorizFirst = true;
      let bestMidCoord = 0;

      const checkL = (hLz: number, vLz: number, horizFirst: boolean) => {
        const raw = scorePatternL(netId, src, dst, hLz, vLz, horizFirst, presentPenalty, false);
        const c = raw === Infinity ? Infinity : raw + (vLz === 3 ? 64 : 0);
        if (c < bestCost) {
          bestCost = c;
          bestKind = "L";
          bestHLz = hLz;
          bestVLz = vLz;
          bestHorizFirst = horizFirst;
        }
      };
      const checkZ = (hLz: number, vLz: number, midGy: number) => {
        const raw = scorePatternZ(netId, src, dst, hLz, vLz, midGy, presentPenalty, false);
        const c = raw === Infinity ? Infinity : raw + (vLz === 3 ? 64 : 0);
        if (c < bestCost) {
          bestCost = c;
          bestKind = "Z";
          bestHLz = hLz;
          bestVLz = vLz;
          bestMidCoord = midGy;
        }
      };
      const checkZX = (hLz: number, vLz: number, midGx: number) => {
        const raw = scorePatternZX(netId, src, dst, hLz, vLz, midGx, presentPenalty, false);
        const c = raw === Infinity ? Infinity : raw + (vLz === 3 ? 64 : 0);
        if (c < bestCost) {
          bestCost = c;
          bestKind = "ZX";
          bestHLz = hLz;
          bestVLz = vLz;
          bestMidCoord = midGx;
        }
      };

      checkL(2, 1, true);
      checkL(2, 1, false);
      const midGy = (src.gy + dst.gy) >> 1;
      checkZ(2, 1, midGy);
      for (let d = -2; d <= 2; d++) {
        if (d === 0) continue;
        checkZ(2, 1, src.gy + d);
        checkZ(2, 1, dst.gy + d);
      }
      if (!isEco) {
        const midGx = (src.gx + dst.gx) >> 1;
        checkZX(2, 1, midGx);
        for (let d = -2; d <= 2; d++) {
          if (d === 0) continue;
          checkZX(2, 1, src.gx + d);
          checkZX(2, 1, dst.gx + d);
        }
      }
      // Only consider M4 (vLz=3) when lower M2/M3 channels have significant congestion
      checkL(2, 3, true);
      checkL(2, 3, false);
      checkZ(2, 3, midGy);
      for (let d = -2; d <= 2; d++) {
        if (d === 0) continue;
        checkZ(2, 3, src.gy + d);
        checkZ(2, 3, dst.gy + d);
      }
      if (bestCost === Infinity && !isEco) {
        const midGx = (src.gx + dst.gx) >> 1;
        checkZX(2, 3, midGx);
        for (let d = -2; d <= 2; d++) {
          if (d === 0) continue;
          checkZX(2, 3, src.gx + d);
          checkZX(2, 3, dst.gx + d);
        }
      }

      if (bestCost === Infinity) return false;
      if (bestKind === "L") {
        commitAndEmitPatternL(netId, net, src, dst, bestHLz, bestVLz, bestHorizFirst);
      } else if (bestKind === "Z") {
        commitAndEmitPatternZ(netId, net, src, dst, bestHLz, bestVLz, bestMidCoord);
      } else {
        commitAndEmitPatternZX(netId, net, src, dst, bestHLz, bestVLz, bestMidCoord);
      }
      return true;
    };

    const allowCong = negotiationActive || maxRipupIterations > 0;
    const pen = allowCong ? presentPenalty * 4.5 : 0;
    if (isEco) {
      if (!negotiationActive && manhattan <= 36) {
        if (runAStar(netId, net, src, dst, false, 0, 6, 48)) return;
      }
      if (allowCong && tryBestCongestedPatternRoute()) return;
      if (runAStar(netId, net, src, dst, allowCong, pen, 16, 180)) return;
      emitOrthogonalFallback(netId, net, src, dst);
      return;
    }
    const narrowExp = isEco ? 220 : 480;
    if (!negotiationActive && manhattan <= 96) {
      if (runAStar(netId, net, src, dst, false, 0, 12, isEco ? 180 : 320)) return;
    }
    if (manhattan <= 120) {
      if (runAStar(netId, net, src, dst, allowCong, pen, 14, narrowExp)) return;
      if (allowCong && tryBestCongestedPatternRoute()) return;
    } else {
      if (allowCong && tryBestCongestedPatternRoute()) return;
      if (manhattan <= 380 && runAStar(netId, net, src, dst, allowCong, pen, 14, narrowExp)) return;
    }
    const wideExpansions = isEco
      ? Math.max(280, Math.min(500, manhattan * 2 + 100))
      : isLargeDie
        ? Math.max(1000, Math.min(2400, manhattan * 3 + 250))
        : Math.max(1200, Math.min(2800, manhattan * 3 + 300));
    if (runAStar(netId, net, src, dst, allowCong, pen, 28, wideExpansions)) return;

    emitOrthogonalFallback(netId, net, src, dst);
  };

  interface NetRouteRecord {
    wires: RoutedWireSegment[];
    vias: RoutedVia[];
    gridCells: number[];
    usedFallback: boolean;
  }
  const netRecords: Array<NetRouteRecord | null> = new Array(sortedNets.length).fill(null);

  // Optional ECO seed reuse pass (matches both net name + endpoint signature and shifted ephemeral nets)
  const reusedNetIds = new Set<number>();
  if (ecoPrep) {
    const { prevExactByNet, prevBySig2Pin, prevBySigStr } = ecoPrep;

    interface EcoMatchCandidate {
      prevNet: string;
      wires: RoutedWireSegment[];
      vias: RoutedVia[];
    }
    const candidates: Array<EcoMatchCandidate | null> = new Array(sortedNets.length);
    const ecoBlockedGrid = pool.ecoBlockedGrid;
    ecoBlockedGrid.fill(0, 0, gridSize);

    for (let netIdx = 0; netIdx < sortedNets.length; netIdx++) {
      const { net, eps } = sortedNets[netIdx]!;
      const curSigNum = packTwoPinEndpointSig(eps);
      const curSigStr = curSigNum >= 0 ? null : buildEndpointSignature(eps);
      let match: EcoMatchCandidate | null = null;

      const exact = prevExactByNet.get(net);
      const exactMatches =
        exact !== undefined &&
        (curSigNum >= 0 ? exact.sigNum === curSigNum : exact.sigNum < 0 && exact.sigStr === curSigStr);
      if (exactMatches) {
        if (exact.wires.length > 0 || exact.vias.length > 0) {
          match = { prevNet: net, wires: exact.wires, vias: exact.vias };
        }
      } else {
        const bySig = curSigNum >= 0 ? prevBySig2Pin.get(curSigNum) : prevBySigStr.get(curSigStr!);
        if (bySig && !bySig.ambiguous && (bySig.wires.length > 0 || bySig.vias.length > 0)) {
          match = { prevNet: bySig.prevNet, wires: bySig.wires, vias: bySig.vias };
        }
      }

      candidates[netIdx] = match;
      if (!match) {
        for (let ei = 0; ei < eps.length; ei++) {
          const ep = eps[ei]!;
          ecoBlockedGrid[cellIndex(ep.gx, ep.gy, ep.lz)] = 1;
        }
      }
    }

    const wireGridCells: number[] = [];
    const emptyGridCells: number[] = [];
    const willRunRipup = maxRipupIterations > 0 && effectiveRipupBudgetMs > 40;
    for (let netIdx = 0; netIdx < sortedNets.length; netIdx++) {
      if ((netIdx & 63) === 0) options?.checkCancelled?.();
      const candidate = candidates[netIdx];
      if (!candidate) continue;

      const { net, netId } = sortedNets[netIdx]!;
      const { prevNet, wires: cachedWires, vias: cachedVias } = candidate;

      wireGridCells.length = 0;
      let collides = false;
      for (let wi = 0; wi < cachedWires.length && !collides; wi++) {
        const w = cachedWires[wi]!;
        const lz = layerIndexForGdsLayer(w.layer);
        const lBase = lz * planeSize;
        for (let pi = 1; pi < w.points.length && !collides; pi++) {
          const p0 = w.points[pi - 1]!;
          const p1 = w.points[pi]!;
          const gx0 = clampGx(snapTrack(p0.x));
          const gy0 = clampGy(snapTrack(p0.y));
          const gx1 = clampGx(snapTrack(p1.x));
          const gy1 = clampGy(snapTrack(p1.y));
          const sx = gx0 <= gx1 ? 1 : -1;
          const sy = gy0 <= gy1 ? 1 : -1;
          if (gx0 === gx1 || gy0 === gy1) {
            for (let gx = gx0; ; gx += sx) {
              for (let gy = gy0; ; gy += sy) {
                const idx = lBase + gy * strideX + gx;
                const pOwner = pinOwnerNetId[idx]!;
                const occ = occCount[idx]!;
                if (
                  pOwner === -1 ||
                  ecoBlockedGrid[idx] === 1 ||
                  (clockChanged && clkNetId > 0 && occ > 0 && soleOwnerNet[idx] === clkNetId)
                ) {
                  collides = true;
                  break;
                }
                wireGridCells.push(idx);
                if (gy === gy1) break;
              }
              if (collides || gx === gx1) break;
            }
          } else {
            collides = true;
          }
        }
      }

      if (!collides) {
        beginNetStamp();
        if (willRunRipup) {
          const committedCells: number[] = [];
          for (let k = 0; k < wireGridCells.length; k++) {
            commitGridCell(wireGridCells[k]!, netId, committedCells);
          }
          netRecords[netIdx] = {
            wires: prevNet === net ? cachedWires : cachedWires.map((w) => ({ ...w, net })),
            vias: prevNet === net ? cachedVias : cachedVias.map((v) => ({ ...v, net })),
            gridCells: committedCells,
            usedFallback: false,
          };
        } else {
          for (let k = 0; k < wireGridCells.length; k++) {
            commitGridCellNoTrack(wireGridCells[k]!, netId);
          }
          netRecords[netIdx] = {
            wires: prevNet === net ? cachedWires : cachedWires.map((w) => ({ ...w, net })),
            vias: prevNet === net ? cachedVias : cachedVias.map((v) => ({ ...v, net })),
            gridCells: emptyGridCells,
            usedFallback: false,
          };
        }
        reusedNetIds.add(netId);
      }
    }
  }

  // Reusable typed-array buffers for zero-allocation O(k^2) Prim MST
  let primInTree = new Uint8Array(64);
  let primMinDist = new Int32Array(64);
  let primNearest = new Int32Array(64);

  const routeSingleNet = (netIdx: number, negotiationActive: boolean, presentPenalty: number): void => {
    const { net, netId, eps } = sortedNets[netIdx]!;
    activeNetWires = [];
    activeNetVias = [];
    activeNetGridCells = [];
    activeNetUsedFallback = false;
    beginNetStamp();

    const k = eps.length;
    if (k === 2) {
      routeTwoPin(netId, net, eps[0]!, eps[1]!, negotiationActive, presentPenalty);
    } else {
      if (k > primInTree.length) {
        primInTree = new Uint8Array(k);
        primMinDist = new Int32Array(k);
        primNearest = new Int32Array(k);
      }

      primInTree.fill(0, 0, k);
      primInTree[0] = 1;
      const e0 = eps[0]!;
      for (let j = 1; j < k; j++) {
        const ej = eps[j]!;
        primMinDist[j] = Math.abs(e0.gx - ej.gx) + Math.abs(e0.gy - ej.gy);
        primNearest[j] = 0;
      }

      for (let step = 1; step < k; step++) {
        let bestU = -1;
        let bestD = 0x7fffffff;
        for (let j = 1; j < k; j++) {
          if (primInTree[j] === 0 && primMinDist[j]! < bestD) {
            bestD = primMinDist[j]!;
            bestU = j;
          }
        }
        if (bestU < 0) break;
        primInTree[bestU] = 1;
        const eu = eps[bestU]!;
        routeTwoPin(netId, net, eps[primNearest[bestU]!]!, eu, negotiationActive, presentPenalty);

        for (let v = 1; v < k; v++) {
          if (primInTree[v] === 0) {
            const ev = eps[v]!;
            const d = Math.abs(eu.gx - ev.gx) + Math.abs(eu.gy - ev.gy);
            if (d < primMinDist[v]!) {
              primMinDist[v] = d;
              primNearest[v] = bestU;
            }
          }
        }
      }
    }

    netRecords[netIdx] = {
      wires: activeNetWires,
      vias: activeNetVias,
      gridCells: activeNetGridCells,
      usedFallback: activeNetUsedFallback,
    };
  };

  let presentPenalty = 1.5;
  for (let netIdx = 0; netIdx < sortedNets.length; netIdx++) {
    if ((netIdx & 63) === 0) options?.checkCancelled?.();
    const { netId } = sortedNets[netIdx]!;
    if (reusedNetIds.has(netId)) continue;
    routeSingleNet(netIdx, false, presentPenalty);
  }

  const refreshOverusedCells = (): number => {
    let writePos = 0;
    for (let i = 0; i < overusedCandidates.length; i++) {
      const idx = overusedCandidates[i]!;
      if (occCount[idx]! > 1) {
        overusedCandidates[writePos++] = idx;
      } else {
        inOverusedCand[idx] = 0;
      }
    }
    overusedCandidates.length = writePos;
    return writePos;
  };

  // PathFinder negotiated-congestion rip-up & reroute loop
  for (let iter = 0; iter < maxRipupIterations; iter++) {
    const overusedCount = refreshOverusedCells();
    if (overusedCount === 0) break;
    const remainingMs = effectiveRipupBudgetMs - (performance.now() - tRouteStart);
    if (remainingMs <= 40) break;
    options?.checkCancelled?.();

    const collidingNonReused: Array<{ netIdx: number; overuseScore: number }> = [];
    const collidingReused: Array<{ netIdx: number; overuseScore: number }> = [];
    const allowReusedScan = !isEco || (iter > 0 && overusedCount <= 64);

    for (let netIdx = 0; netIdx < sortedNets.length; netIdx++) {
      const rec = netRecords[netIdx];
      if (!rec) continue;
      const { netId } = sortedNets[netIdx]!;
      const isReused = reusedNetIds.has(netId);
      if (isReused && !allowReusedScan) continue;
      const cells = rec.gridCells;
      let overuseScore = 0;
      for (let ci = 0; ci < cells.length; ci++) {
        const occ = occCount[cells[ci]!]!;
        if (occ > 1) overuseScore += occ - 1;
      }
      if (overuseScore > 0) {
        if (isReused) {
          collidingReused.push({ netIdx, overuseScore });
        } else {
          collidingNonReused.push({ netIdx, overuseScore });
        }
      }
    }

    const batch =
      collidingNonReused.length > 0 && (!allowReusedScan || iter === 0)
        ? collidingNonReused
        : collidingNonReused.length > 0
          ? collidingNonReused.concat(collidingReused)
          : collidingReused;
    if (batch.length === 0) break;

    if (overusedCount > 0 && gridSize > pool.historyDirtyEnd) {
      pool.historyDirtyEnd = gridSize;
    }
    for (let i = 0; i < overusedCount; i++) {
      const idx = overusedCandidates[i]!;
      historyPenalty[idx] = historyPenalty[idx]! + 0.85 * (occCount[idx]! - 1);
    }

    batch.sort((a, b) => b.overuseScore - a.overuseScore);
    const maxBatchForBudget = Math.max(16, Math.min(400, Math.floor(remainingMs * 2)));
    if (batch.length > maxBatchForBudget) {
      batch.length = maxBatchForBudget;
    }

    for (let bi = 0; bi < batch.length; bi++) {
      const netIdx = batch[bi]!.netIdx;
      const rec = netRecords[netIdx];
      if (rec) {
        uncommitNetCells(rec.gridCells);
        netRecords[netIdx] = null;
      }
      reusedNetIds.delete(sortedNets[netIdx]!.netId);
    }

    presentPenalty *= 2.0;

    for (let bi = 0; bi < batch.length; bi++) {
      if ((bi & 31) === 0) options?.checkCancelled?.();
      routeSingleNet(batch[bi]!.netIdx, true, presentPenalty);
    }
    if (isEco && overusedCount > 64) break;
  }

  const shortCount = refreshOverusedCells();
  let fallbackNetCount = 0;
  const wires: RoutedWireSegment[] = baseWires;
  const vias: RoutedVia[] = baseVias;
  for (let netIdx = 0; netIdx < sortedNets.length; netIdx++) {
    const rec = netRecords[netIdx];
    if (!rec) continue;
    if (rec.usedFallback) fallbackNetCount += 1;
    for (let wi = 0; wi < rec.wires.length; wi++) wires.push(rec.wires[wi]!);
    for (let vi = 0; vi < rec.vias.length; vi++) vias.push(rec.vias[vi]!);
  }

  let wirelengthDb = 0;
  for (let wi = 0; wi < wires.length; wi++) {
    const pts = wires[wi]!.points;
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      wirelengthDb += Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    }
  }

  return {
    wires,
    vias,
    totalWirelengthUm: Number((wirelengthDb * 1e-3).toFixed(2)),
    viaCount: vias.length,
    clockSinks,
    fallbackNetCount,
    shortCount,
  };
}
