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
  /** Routing layer profile: `"modern"` (M1-M4), `"classic"` (low M4), or `"vintage-nmos"` (strongly M1-M2 planar). */
  techProfile?: "modern" | "classic" | "vintage-nmos" | undefined;
  /** Override routing track pitch in database units (defaults to `placement.siteWidthDb` or `400`). */
  trackPitchDb?: number | undefined;
  /** Override signal wire width in database units (defaults to `min(200, round(trackPitchDb * 0.5))`). */
  wireWidthDb?: number | undefined;
  /** Per-layer signal wire widths `[M1, M2, M3, M4]` in database units. */
  layerWireWidthsDb?: readonly [number, number, number, number] | undefined;
  /** Per-layer routing track strides `[M1, M2, M3, M4]` (e.g. `[1, 1, 2, 2]` for 920nm Sky130 M3/M4 pitch). */
  layerTrackStrides?: readonly [number, number, number, number] | undefined;
  /** Block horizontal M1 signal tracks colliding with stdcell VDD/GND power rails (`|y - railY| < 455`). */
  blockM1PowerRails?: boolean | undefined;
  /** Omit IO-pad tap wires out to perimeter `IO_PAD` macros when assembling a padless macro. */
  padlessMacro?: boolean | undefined;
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
// Metal layers: idx 0 -> M1(5, H), idx 1 -> M2(7, V), idx 2 -> M3(9, H), idx 3 -> M4(11, V), idx 4 -> M5(13, H)
const METAL_LAYERS = [5, 7, 9, 11, 13] as const;
const VIA_LAYERS = [6, 8, 10, 14] as const;

function snapTrack(coord: number): number {
  return Math.round(coord / TRACK_PITCH_DB);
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
  viaXDb?: number | undefined;
  viaYDb?: number | undefined;
}

export interface Sky130PinAccessEntry {
  cellId: string;
  pinName: string;
  net: string;
  mconXDb: number;
  mconYDb: number;
  viaXDb: number;
  viaYDb: number;
  gx: number;
  gy: number;
  skipMcon: boolean;
  verticalFirst?: boolean | undefined;
  ownM1PadBox?: { x0: number; y0: number; x1: number; y1: number } | undefined;
}

interface LocalPinAccessOverride {
  mconX: number;
  mconY: number;
  prefViaX: number;
  prefViaY: number;
  skipMcon?: boolean;
  lockViaPos?: boolean;
  verticalFirst?: boolean;
}

// li1-verified Sky130HD pin landing overrides eliminating same-cell pin proximity (<140nm) and interior met1 collisions.
const SKY130_PIN_ACCESS_OVERRIDES: Record<string, Record<string, LocalPinAccessOverride>> = {
  sky130_fd_sc_hd__nand3_1: {
    B: { mconX: 980, mconY: 920, prefViaX: 920, prefViaY: 920 },
    A: { mconX: 1610, mconY: 1190, prefViaX: 1380, prefViaY: 1380 },
    Y: { mconX: 680, mconY: 1840, prefViaX: 460, prefViaY: 1840 },
  },
  sky130_fd_sc_hd__nor3_1: {
    B: { mconX: 695, mconY: 1530, prefViaX: 920, prefViaY: 1380 },
    C: { mconX: 235, mconY: 1190, prefViaX: 460, prefViaY: 920, verticalFirst: true },
    Y: { mconX: 1085, mconY: 2040, prefViaX: 1380, prefViaY: 1840 },
  },
  sky130_fd_sc_hd__nor2_1: {
    A: { mconX: 1150, mconY: 1190, prefViaX: 920, prefViaY: 920 },
    B: { mconX: 230, mconY: 1190, prefViaX: 460, prefViaY: 920 },
    Y: { mconX: 260, mconY: 1840, prefViaX: 460, prefViaY: 1840 },
  },
  sky130_fd_sc_hd__o21ai_1: {
    A1: { mconX: 280, mconY: 1160, prefViaX: 460, prefViaY: 920 },
    A: { mconX: 280, mconY: 1160, prefViaX: 460, prefViaY: 920 },
    A2: { mconX: 695, mconY: 1840, prefViaX: 460, prefViaY: 1840 },
    B1: { mconX: 1610, mconY: 1530, prefViaX: 1380, prefViaY: 1840 },
    B: { mconX: 1610, mconY: 1530, prefViaX: 1380, prefViaY: 1840 },
    Y: { mconX: 1580, mconY: 920, prefViaX: 1380, prefViaY: 920 },
  },
  sky130_fd_sc_hd__a21oi_1: {
    A1: { mconX: 1150, mconY: 850, prefViaX: 920, prefViaY: 920 },
    A2: { mconX: 1610, mconY: 1190, prefViaX: 1380, prefViaY: 1380 },
    Y: { mconX: 230, mconY: 2040, prefViaX: 460, prefViaY: 1840 },
  },
  sky130_fd_sc_hd__and3_1: {
    B: { mconX: 980, mconY: 2210, prefViaX: 920, prefViaY: 1840 },
    X: { mconX: 2070, mconY: 1840, prefViaX: 1840, prefViaY: 1840 },
    Y: { mconX: 2070, mconY: 1840, prefViaX: 1840, prefViaY: 1840 },
  },
  sky130_fd_sc_hd__or3_1: {
    B: { mconX: 685, mconY: 2210, prefViaX: 460, prefViaY: 1840 },
    X: { mconX: 2065, mconY: 1870, prefViaX: 1840, prefViaY: 1840 },
    Y: { mconX: 2065, mconY: 1870, prefViaX: 1840, prefViaY: 1840 },
  },
  sky130_fd_sc_hd__xnor2_1: {
    A: { mconX: 1015, mconY: 1175, prefViaX: 920, prefViaY: 1380 },
    B: { mconX: 1840, mconY: 1530, prefViaX: 1840, prefViaY: 1380 },
  },
  sky130_fd_sc_hd__xor2_1: {
    B: { mconX: 550, mconY: 1530, prefViaX: 460, prefViaY: 1380 },
  },
  sky130_fd_sc_hd__nand2_1: {
    Y: { mconX: 700, mconY: 1840, prefViaX: 920, prefViaY: 1840 },
  },
  sky130_fd_sc_hd__or2_1: {
    X: { mconX: 1840, mconY: 1940, prefViaX: 1840, prefViaY: 1840 },
  },
  sky130_fd_sc_hd__dfxtp_1: {
    D: { mconX: 1510, mconY: 920, prefViaX: 1380, prefViaY: 920 },
    CLK: { mconX: 265, mconY: 1380, prefViaX: 460, prefViaY: 1380 },
  },
  sky130_fd_sc_hd__dfrtp_1: {
    D: { mconX: 1645, mconY: 660, prefViaX: 1380, prefViaY: 660, lockViaPos: true },
    CLK: { mconX: 265, mconY: 1380, prefViaX: 0, prefViaY: 1380 },
    RESET_B: { mconX: 7360, mconY: 850, prefViaX: 7360, prefViaY: 850, skipMcon: true, lockViaPos: true },
    RST: { mconX: 7360, mconY: 850, prefViaX: 7360, prefViaY: 850, skipMcon: true, lockViaPos: true },
  },
};

// Built-in fallback interior met1 geometries (layer 68/20) for Pass-1 proxy macros before GDS streaming.
const SKY130_INTERIOR_M1_FALLBACK: Record<string, ReadonlyArray<{ x0: number; y0: number; x1: number; y1: number }>> = {
  sky130_fd_sc_hd__dfxtp_1: [
    { x0: 570, y0: 1755, x1: 4530, y1: 1985 },
    { x0: 965, y0: 1415, x1: 4965, y1: 1645 },
  ],
  sky130_fd_sc_hd__dfrtp_1: [
    { x0: 955, y0: 1755, x1: 1245, y1: 1985 },
    { x0: 5965, y0: 1755, x1: 6255, y1: 1985 },
    { x0: 5965, y0: 1075, x1: 6255, y1: 1305 },
    { x0: 3745, y0: 735, x1: 7635, y1: 965 },
    { x0: 550, y0: 1075, x1: 840, y1: 1305 },
    { x0: 1185, y0: 1755, x1: 6075, y1: 1985 },
    { x0: 820, y0: 1075, x1: 6045, y1: 1305 },
    { x0: 7045, y0: 910, x1: 7335, y1: 1280 },
  ],
};

export function getCellInteriorM1Boxes(
  macroName: string,
  elements: PlacementResult["cells"][number]["macro"]["structure"]["elements"],
  rowHeightDb: number,
): Array<{ x0: number; y0: number; x1: number; y1: number }> {
  const boxes: Array<{ x0: number; y0: number; x1: number; y1: number }> = [];
  let hasLayer68 = false;
  for (const el of elements) {
    if (el.kind === "boundary" && el.layer === 68 && el.datatype === 20 && el.xy.length >= 3) {
      hasLayer68 = true;
      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (const p of el.xy) {
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      if (maxY <= 245 || minY >= rowHeightDb - 245) continue;
      boxes.push({ x0: minX, y0: minY, x1: maxX, y1: maxY });
    }
  }
  if (!hasLayer68) {
    const fb = SKY130_INTERIOR_M1_FALLBACK[macroName];
    if (fb) {
      for (const b of fb) boxes.push({ ...b });
    }
  }
  return boxes;
}

/**
 * Computes deterministic, DRC-clean Sky130 M1 pin-access coordinates `(mcon -> via1)` for every
 * connected cell pin, resolving rail proximity, interior met1 bars, and inter-pin M1/via1 spacing.
 */
export function computeSky130PinAccessMap(
  placement: PlacementResult,
  trackPitchDb: number,
): Map<string, Sky130PinAccessEntry> {
  const result = new Map<string, Sky130PinAccessEntry>();
  const rowH = placement.rowHeightDb ?? 2720;
  const maxGx = Math.max(4, Math.ceil(placement.dieWidthDb / trackPitchDb) + 2);
  const maxGy = Math.max(4, Math.ceil(placement.dieHeightDb / trackPitchDb) + 2);
  const clampGx = (gx: number): number => (gx < 0 ? 0 : gx > maxGx ? maxGx : gx);
  const clampGy = (gy: number): number => (gy < 0 ? 0 : gy > maxGy ? maxGy : gy);

  const interiorM1ByMacro = new Map<string, Array<{ x0: number; y0: number; x1: number; y1: number }>>();
  const worldInteriorM1: Array<{ x0: number; y0: number; x1: number; y1: number; cellId: string }> = [];
  const intM1Buckets = new Map<number, number[]>();

  for (const cell of placement.cells) {
    let boxes = interiorM1ByMacro.get(cell.macro.name);
    if (!boxes) {
      boxes = getCellInteriorM1Boxes(cell.macro.name, cell.macro.structure.elements, rowH);
      interiorM1ByMacro.set(cell.macro.name, boxes);
    }
    for (const b of boxes) {
      const wx0 = cell.xDb + b.x0;
      const wx1 = cell.xDb + b.x1;
      const wy0 = cell.reflectX ? cell.yDb - b.y1 : cell.yDb + b.y0;
      const wy1 = cell.reflectX ? cell.yDb - b.y0 : cell.yDb + b.y1;
      const idx = worldInteriorM1.length;
      worldInteriorM1.push({ x0: wx0, y0: wy0, x1: wx1, y1: wy1, cellId: cell.id });
      const b0 = Math.floor((wy0 - 400) / rowH);
      const b1 = Math.floor((wy1 + 400) / rowH);
      for (let bi = b0; bi <= b1; bi++) {
        let arr = intM1Buckets.get(bi);
        if (!arr) {
          arr = [];
          intM1Buckets.set(bi, arr);
        }
        arr.push(idx);
      }
    }
  }

  // Record PDN via1 pads so pin via1s never collide with PDN rail stacks
  const m4StrapPitch = trackPitchDb * 2;
  const numStraps = Math.max(2, Math.floor(placement.coreWidthDb / 24000) + 1);
  const pdnMinStrapX = Math.ceil((placement.coreX0Db + m4StrapPitch) / m4StrapPitch) * m4StrapPitch;
  const pdnMaxStrapX = Math.max(
    pdnMinStrapX,
    Math.floor((placement.coreX0Db + placement.coreWidthDb - m4StrapPitch) / m4StrapPitch) * m4StrapPitch,
  );
  const pdnVia1Pts: Array<{ x: number; y: number }> = [];
  for (let s = 0; s < numStraps; s++) {
    const rawSx = Math.round(placement.coreX0Db + (s / Math.max(1, numStraps - 1)) * placement.coreWidthDb);
    const sx = Math.max(pdnMinStrapX, Math.min(pdnMaxStrapX, Math.round(rawSx / m4StrapPitch) * m4StrapPitch));
    for (let r = 0; r <= placement.numRows; r++) {
      if (r % 2 !== s % 2) continue;
      pdnVia1Pts.push({ x: sx, y: placement.coreY0Db + r * rowH });
    }
  }

  interface PlacedPinBox {
    net: string;
    ownerPinKey?: string | undefined;
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    viaCutX?: number | undefined;
    viaCutY?: number | undefined;
  }
  const placedBoxesByBucket = new Map<string, PlacedPinBox[]>();
  const usedTrackKey = new Map<string, string>(); // "gx,gy" -> net

  const addPlacedBox = (b: PlacedPinBox): void => {
    const bx0 = Math.floor(b.x0 / 1000);
    const bx1 = Math.floor(b.x1 / 1000);
    const by0 = Math.floor(b.y0 / 1000);
    const by1 = Math.floor(b.y1 / 1000);
    for (let bx = bx0; bx <= bx1; bx++) {
      for (let by = by0; by <= by1; by++) {
        const key = `${bx},${by}`;
        let arr = placedBoxesByBucket.get(key);
        if (!arr) {
          arr = [];
          placedBoxesByBucket.set(key, arr);
        }
        arr.push(b);
      }
    }
  };

  const nearestRailY = (y: number): number => {
    const rIdx = Math.max(0, Math.min(placement.numRows, Math.round((y - placement.coreY0Db) / rowH)));
    return placement.coreY0Db + rIdx * rowH;
  };

  const boxGapSq = (
    ax0: number,
    ay0: number,
    ax1: number,
    ay1: number,
    bx0: number,
    by0: number,
    bx1: number,
    by1: number,
  ): number => {
    const dx = Math.max(0, ax0 - bx1, bx0 - ax1);
    const dy = Math.max(0, ay0 - by1, by0 - ay1);
    return dx * dx + dy * dy;
  };

  const isPadClear = (
    net: string,
    cellId: string,
    pinName: string,
    px0: number,
    py0: number,
    px1: number,
    py1: number,
    viaCx: number | undefined,
    viaCy: number | undefined,
    isResetBOwnM1: boolean,
  ): boolean => {
    // 1. Power rail M1 clearance (>= 140nm from rail edges y = railY +- 240)
    const r0 = nearestRailY(py0);
    const r1 = nearestRailY(py1);
    if (Math.min(py0 - (r0 + 240), r0 - 240 - py1) < 140 && py0 < r0 + 380 && py1 > r0 - 380) {
      if (Math.abs(py0 - r0) < 380 || Math.abs(py1 - r0) < 380) return false;
    }
    if (r1 !== r0 && (Math.abs(py0 - r1) < 380 || Math.abs(py1 - r1) < 380)) return false;

    // 2. Interior cell met1 clearance (>= 140nm)
    const intRow = Math.floor(((py0 + py1) * 0.5) / rowH);
    for (let rb = intRow - 1; rb <= intRow + 1; rb++) {
      const list = intM1Buckets.get(rb);
      if (!list) continue;
      for (const idx of list) {
        const im = worldInteriorM1[idx]!;
        if (isResetBOwnM1 && im.cellId === cellId && im.y0 <= py1 && im.y1 >= py0 && im.x0 <= px1 && im.x1 >= px0) {
          continue;
        }
        if (boxGapSq(px0, py0, px1, py1, im.x0, im.y0, im.x1, im.y1) < 145 * 145) {
          return false;
        }
      }
    }

    // 3. PDN via1 clearance
    if (viaCx !== undefined && viaCy !== undefined) {
      for (const p of pdnVia1Pts) {
        if (Math.abs(p.x - viaCx) > 600 || Math.abs(p.y - viaCy) > 600) continue;
        if (boxGapSq(px0, py0, px1, py1, p.x - 130, p.y - 160, p.x + 130, p.y + 160) < 145 * 145) {
          return false;
        }
        const vdx = Math.max(0, Math.abs(viaCx - p.x) - 150);
        const vdy = Math.max(0, Math.abs(viaCy - p.y) - 150);
        if (vdx * vdx + vdy * vdy < 175 * 175) return false;
      }
    }

    // 4. Other pins' M1 pads and via1 cuts
    const selfPinKey = `${cellId}:${pinName}`;
    const bx0 = Math.floor((px0 - 200) / 1000);
    const bx1 = Math.floor((px1 + 200) / 1000);
    const by0 = Math.floor((py0 - 200) / 1000);
    const by1 = Math.floor((py1 + 200) / 1000);
    for (let bx = bx0; bx <= bx1; bx++) {
      for (let by = by0; by <= by1; by++) {
        const list = placedBoxesByBucket.get(`${bx},${by}`);
        if (!list) continue;
        for (const ob of list) {
          if (ob.ownerPinKey === selfPinKey) continue;
          const gap = boxGapSq(px0, py0, px1, py1, ob.x0, ob.y0, ob.x1, ob.y1);
          if (ob.net === net) {
            // Same-net metal shapes must either touch/overlap cleanly (gap === 0) or stay >= 145nm apart (no m1.2 notch)
            if (gap > 0 && gap < 145 * 145) return false;
            continue;
          }
          if (gap < 145 * 145) {
            return false;
          }
          if (viaCx !== undefined && viaCy !== undefined && ob.viaCutX !== undefined && ob.viaCutY !== undefined) {
            const vdx = Math.max(0, Math.abs(viaCx - ob.viaCutX) - 150);
            const vdy = Math.max(0, Math.abs(viaCy - ob.viaCutY) - 150);
            if (vdx * vdx + vdy * vdy < 175 * 175) return false;
          }
        }
      }
    }
    void pinName;
    return true;
  };

  interface RawPinWork {
    cell: PlacementResult["cells"][number];
    pinName: string;
    net: string;
    mconXDb: number;
    mconYDb: number;
    prefViaX: number;
    prefViaY: number;
    skipMcon: boolean;
    lockViaPos: boolean;
    isResetBOwnM1: boolean;
  }

  const netEndpointCount = new Map<string, number>();
  for (const io of placement.ioPins) {
    netEndpointCount.set(io.name, (netEndpointCount.get(io.name) ?? 0) + 1);
  }
  for (const cell of placement.cells) {
    for (const pin in cell.inputs) {
      const n = cell.inputs[pin]!;
      netEndpointCount.set(n, (netEndpointCount.get(n) ?? 0) + 1);
    }
    for (const pin in cell.outputs) {
      const n = cell.outputs[pin]!;
      netEndpointCount.set(n, (netEndpointCount.get(n) ?? 0) + 1);
    }
  }

  const allPins: RawPinWork[] = [];
  for (const cell of placement.cells) {
    const cellOverrides = SKY130_PIN_ACCESS_OVERRIDES[cell.macro.name];
    const collectPinMap = (pinRecord: Record<string, string>, isOutput: boolean) => {
      for (const pinName in pinRecord) {
        const net = pinRecord[pinName]!;
        if (isOutput && (netEndpointCount.get(net) ?? 0) < 2) continue;
        const ov = cellOverrides?.[pinName];
        let localMx: number;
        let localMy: number;
        let localVx: number;
        let localVy: number;
        if (ov) {
          localMx = ov.mconX;
          localMy = ov.mconY;
          localVx = ov.prefViaX;
          localVy = ov.prefViaY;
        } else {
          const rawPos = cell.macro.pins[pinName] ?? { xDb: 230, yDb: 1360, layer: 5 };
          localMx = rawPos.xDb;
          localMy = rawPos.yDb;
          localVx = rawPos.xDb;
          localVy = rawPos.yDb;
        }
        const mconXDb = Math.round((cell.xDb + localMx) / 5) * 5;
        const mconYDb = Math.round((cell.reflectX ? cell.yDb - localMy : cell.yDb + localMy) / 5) * 5;
        const prefViaX = Math.round((cell.xDb + localVx) / 5) * 5;
        const prefViaY = Math.round((cell.reflectX ? cell.yDb - localVy : cell.yDb + localVy) / 5) * 5;
        allPins.push({
          cell,
          pinName,
          net,
          mconXDb,
          mconYDb,
          prefViaX,
          prefViaY,
          skipMcon: Boolean(ov?.skipMcon),
          lockViaPos: Boolean(ov?.lockViaPos),
          isResetBOwnM1: cell.macro.name === "sky130_fd_sc_hd__dfrtp_1" && pinName === "RESET_B",
        });
      }
    };
    collectPinMap(cell.inputs, false);
    collectPinMap(cell.outputs, true);
  }

  // Pre-reserve locked / mcon base boxes first so movable via1s route around them
  for (const pw of allPins) {
    if (!pw.skipMcon) {
      addPlacedBox({
        net: pw.net,
        ownerPinKey: `${pw.cell.id}:${pw.pinName}`,
        x0: pw.mconXDb - 115,
        y0: pw.mconYDb - 145,
        x1: pw.mconXDb + 115,
        y1: pw.mconYDb + 145,
      });
    }
  }

  const candDx = [0, -1, 1, -2, 2] as const;
  const candDy = [0, 1, -1, 2, -2, 3, -3] as const;

  for (const pw of allPins) {
    const rowY0 = pw.cell.reflectX ? pw.cell.yDb - rowH : pw.cell.yDb;
    const rowY1 = rowY0 + rowH;
    const cellMinGx = clampGx(Math.ceil((pw.cell.xDb + 130) / trackPitchDb));
    const cellMaxGx = clampGx(Math.floor((pw.cell.xDb + pw.cell.macro.widthDb - 130) / trackPitchDb));
    const baseGx = Math.max(cellMinGx, Math.min(cellMaxGx, clampGx(Math.round(pw.prefViaX / trackPitchDb))));
    const baseGy = clampGy(Math.round(pw.prefViaY / trackPitchDb));

    let chosenGx = baseGx;
    let chosenGy = baseGy;
    let chosenViaX = chosenGx * trackPitchDb;
    let chosenViaY = chosenGy * trackPitchDb;
    let chosenVertFirst: boolean | undefined;
    let found = false;

    if (pw.lockViaPos) {
      chosenGx = clampGx(Math.round(pw.prefViaX / trackPitchDb));
      chosenGy = clampGy(Math.round(pw.prefViaY / trackPitchDb));
      chosenViaX = pw.prefViaX;
      chosenViaY = pw.prefViaY;
      found = true;
    } else {
      let bestCost = Infinity;
      const tryCandidates = (
        dxList: readonly number[],
        dyList: readonly number[],
        enforceCellBounds: boolean,
      ): void => {
        for (const dy of dyList) {
          const gy = clampGy(baseGy + dy);
          const vy = gy * trackPitchDb;
          // Strictly keep M1 escapes inside the cell's own stdcell row so they never cross VPWR/VGND rails
          if (vy < rowY0 + 540 || vy > rowY1 - 540) continue;
          const railY = nearestRailY(vy);
          if (Math.abs(vy - railY) < 540) continue;
          for (const dx of dxList) {
            const gx = clampGx(baseGx + dx);
            if (enforceCellBounds && pw.cell.macro.widthDb >= trackPitchDb * 2 && (gx < cellMinGx || gx > cellMaxGx))
              continue;
            const vx = gx * trackPitchDb;
            const tkOwner = usedTrackKey.get(`${gx},${gy}`);
            if (tkOwner !== undefined && tkOwner !== pw.net) continue;

            const x0 = Math.min(pw.mconXDb - 115, vx - 130);
            const x1 = Math.max(pw.mconXDb + 115, vx + 130);
            const y0 = Math.min(pw.mconYDb - 145, vy - 160);
            const y1 = Math.max(pw.mconYDb + 145, vy + 160);
            const adx = Math.abs(pw.mconXDb - vx);
            const ady = Math.abs(pw.mconYDb - vy);
            let ok = false;
            let candVertFirst: boolean | undefined;
            if (adx < 385 && ady < 445) {
              ok =
                adx >= 160 && ady >= 160
                  ? isPadClear(
                      pw.net,
                      pw.cell.id,
                      pw.pinName,
                      vx - 130,
                      Math.min(pw.mconYDb - 145, vy - 160),
                      vx + 130,
                      Math.max(pw.mconYDb + 145, vy + 160),
                      vx,
                      vy,
                      pw.isResetBOwnM1,
                    ) &&
                    isPadClear(
                      pw.net,
                      pw.cell.id,
                      pw.pinName,
                      Math.min(pw.mconXDb - 115, vx - 130),
                      pw.mconYDb - 145,
                      Math.max(pw.mconXDb + 115, vx + 130),
                      pw.mconYDb + 145,
                      undefined,
                      undefined,
                      pw.isResetBOwnM1,
                    )
                  : isPadClear(pw.net, pw.cell.id, pw.pinName, x0, y0, x1, y1, vx, vy, pw.isResetBOwnM1);
            } else {
              const checkVert = () =>
                isPadClear(
                  pw.net,
                  pw.cell.id,
                  pw.pinName,
                  vx - 130,
                  vy - 160,
                  vx + 130,
                  vy + 160,
                  vx,
                  vy,
                  pw.isResetBOwnM1,
                ) &&
                isPadClear(
                  pw.net,
                  pw.cell.id,
                  pw.pinName,
                  pw.mconXDb - 115,
                  Math.min(pw.mconYDb - 145, vy - 80),
                  pw.mconXDb + 115,
                  Math.max(pw.mconYDb + 145, vy + 80),
                  undefined,
                  undefined,
                  pw.isResetBOwnM1,
                ) &&
                isPadClear(
                  pw.net,
                  pw.cell.id,
                  pw.pinName,
                  Math.min(pw.mconXDb, vx) - 80,
                  vy - 80,
                  Math.max(pw.mconXDb, vx) + 80,
                  vy + 80,
                  undefined,
                  undefined,
                  pw.isResetBOwnM1,
                );
              const checkHoriz = () =>
                isPadClear(
                  pw.net,
                  pw.cell.id,
                  pw.pinName,
                  vx - 130,
                  vy - 160,
                  vx + 130,
                  vy + 160,
                  vx,
                  vy,
                  pw.isResetBOwnM1,
                ) &&
                isPadClear(
                  pw.net,
                  pw.cell.id,
                  pw.pinName,
                  Math.min(pw.mconXDb - 115, vx - 80),
                  pw.mconYDb - 145,
                  Math.max(pw.mconXDb + 115, vx + 80),
                  pw.mconYDb + 145,
                  undefined,
                  undefined,
                  pw.isResetBOwnM1,
                ) &&
                isPadClear(
                  pw.net,
                  pw.cell.id,
                  pw.pinName,
                  vx - 80,
                  Math.min(pw.mconYDb, vy) - 80,
                  vx + 80,
                  Math.max(pw.mconYDb, vy) + 80,
                  undefined,
                  undefined,
                  pw.isResetBOwnM1,
                );
              if (adx >= 385) {
                if (checkVert()) {
                  ok = true;
                  candVertFirst = true;
                } else if (checkHoriz()) {
                  ok = true;
                  candVertFirst = false;
                }
              } else {
                if (checkHoriz()) {
                  ok = true;
                  candVertFirst = false;
                } else if (checkVert()) {
                  ok = true;
                  candVertFirst = true;
                }
              }
            }
            if (!ok) continue;

            const cost = Math.abs(vx - pw.prefViaX) + Math.abs(vy - pw.prefViaY) + (dx === 0 ? 0 : 80);
            if (cost < bestCost) {
              bestCost = cost;
              chosenGx = gx;
              chosenGy = gy;
              chosenViaX = vx;
              chosenViaY = vy;
              chosenVertFirst = candVertFirst;
              found = true;
            }
          }
        }
      };
      tryCandidates(candDx, candDy, true);
      if (!found) {
        tryCandidates(
          [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, -6, 6],
          [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6],
          false,
        );
      }
      if (!found) {
        // Last resort: widen search within the design grid to still preserve full M1 DRC clearance
        const wideD = [-8, 8, -7, 7, -6, 6, -5, 5, -4, 4, -3, 3, -2, 2, -1, 1, 0];
        tryCandidates(wideD, wideD, false);
      }
      if (!found) {
        if (process.env["DEBUG_RRR"]) {
          console.error(
            `[PIN_FALLBACK] ${pw.cell.id}:${pw.pinName} (${pw.cell.macro.name}) net=${pw.net} mcon=(${pw.mconXDb},${pw.mconYDb}) row=[${rowY0}..${rowY1}]`,
          );
        }
        // Ultimate fallback: keep nearest same-row non-rail track not already owned by a foreign pin
        for (const dy of candDy) {
          const gy = clampGy(baseGy + dy);
          const vy = gy * trackPitchDb;
          if (vy < rowY0 + 540 || vy > rowY1 - 540) continue;
          if (Math.abs(vy - nearestRailY(vy)) < 540) continue;
          for (const dx of candDx) {
            const gx = clampGx(baseGx + dx);
            const tkOwner = usedTrackKey.get(`${gx},${gy}`);
            if (tkOwner === undefined || tkOwner === pw.net) {
              chosenGx = gx;
              chosenGy = gy;
              chosenViaX = chosenGx * trackPitchDb;
              chosenViaY = vy;
              found = true;
              break;
            }
          }
          if (found) break;
        }
      }
    }

    usedTrackKey.set(`${chosenGx},${chosenGy}`, pw.net);
    addPlacedBox({
      net: pw.net,
      x0: chosenViaX - 130,
      y0: chosenViaY - 160,
      x1: chosenViaX + 130,
      y1: chosenViaY + 160,
      viaCutX: chosenViaX,
      viaCutY: chosenViaY,
    });
    if (!pw.skipMcon) {
      const fadx = Math.abs(pw.mconXDb - chosenViaX);
      const fady = Math.abs(pw.mconYDb - chosenViaY);
      if (fadx < 385 && fady < 445) {
        if (fadx >= 160 && fady >= 160) {
          addPlacedBox({
            net: pw.net,
            x0: chosenViaX - 130,
            y0: Math.min(pw.mconYDb - 145, chosenViaY - 160),
            x1: chosenViaX + 130,
            y1: Math.max(pw.mconYDb + 145, chosenViaY + 160),
          });
          addPlacedBox({
            net: pw.net,
            x0: Math.min(pw.mconXDb - 115, chosenViaX - 130),
            y0: pw.mconYDb - 145,
            x1: Math.max(pw.mconXDb + 115, chosenViaX + 130),
            y1: pw.mconYDb + 145,
          });
        } else {
          addPlacedBox({
            net: pw.net,
            x0: Math.min(pw.mconXDb - 115, chosenViaX - 130),
            y0: Math.min(pw.mconYDb - 145, chosenViaY - 160),
            x1: Math.max(pw.mconXDb + 115, chosenViaX + 130),
            y1: Math.max(pw.mconYDb + 145, chosenViaY + 160),
          });
        }
      } else if (chosenVertFirst ?? fadx >= 385) {
        addPlacedBox({
          net: pw.net,
          x0: pw.mconXDb - 115,
          y0: Math.min(pw.mconYDb - 145, chosenViaY - 80),
          x1: pw.mconXDb + 115,
          y1: Math.max(pw.mconYDb + 145, chosenViaY + 80),
        });
        addPlacedBox({
          net: pw.net,
          x0: Math.min(pw.mconXDb, chosenViaX) - 80,
          y0: chosenViaY - 80,
          x1: Math.max(pw.mconXDb, chosenViaX) + 80,
          y1: chosenViaY + 80,
        });
      } else {
        addPlacedBox({
          net: pw.net,
          x0: Math.min(pw.mconXDb - 115, chosenViaX - 80),
          y0: pw.mconYDb - 145,
          x1: Math.max(pw.mconXDb + 115, chosenViaX + 80),
          y1: pw.mconYDb + 145,
        });
        addPlacedBox({
          net: pw.net,
          x0: chosenViaX - 80,
          y0: Math.min(pw.mconYDb, chosenViaY) - 80,
          x1: chosenViaX + 80,
          y1: Math.max(pw.mconYDb, chosenViaY) + 80,
        });
      }
    }

    result.set(`${pw.cell.id}:${pw.pinName}`, {
      cellId: pw.cell.id,
      pinName: pw.pinName,
      net: pw.net,
      mconXDb: pw.mconXDb,
      mconYDb: pw.mconYDb,
      viaXDb: chosenViaX,
      viaYDb: chosenViaY,
      gx: chosenGx,
      gy: chosenGy,
      skipMcon: pw.skipMcon,
      verticalFirst: chosenVertFirst,
    });
  }

  return result;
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
  snapTrackFn: (coord: number) => number = snapTrack,
  sky130PinAccess?: ReadonlyMap<string, Sky130PinAccessEntry>,
): Map<string, PinEndpoint[]> {
  const netPins = new Map<string, PinEndpoint[]>();
  const addPin = (
    net: string,
    xDb: number,
    yDb: number,
    gdsLayer: number,
    fixedGx?: number,
    fixedGy?: number,
    viaXDb?: number,
    viaYDb?: number,
  ) => {
    const gx = fixedGx !== undefined ? clampGx(fixedGx) : clampGx(snapTrackFn(xDb));
    const gy = fixedGy !== undefined ? clampGy(fixedGy) : clampGy(snapTrackFn(yDb));
    const lz = layerIndexForGdsLayer(gdsLayer);
    const arr = netPins.get(net);
    const ep: PinEndpoint = { gx, gy, lz, xDb, yDb, viaXDb, viaYDb };
    if (arr) {
      arr.push(ep);
    } else {
      netPins.set(net, [ep]);
    }
  };

  for (const io of placement.ioPins) {
    addPin(io.name, io.xDb, io.yDb, 7);
  }
  for (const cell of placement.cells) {
    for (const pin in cell.inputs) {
      const net = cell.inputs[pin]!;
      const access = sky130PinAccess?.get(`${cell.id}:${pin}`);
      if (access) {
        addPin(net, access.viaXDb, access.viaYDb, 5, access.gx, access.gy, access.viaXDb, access.viaYDb);
      } else {
        const pos = getPlacedPinPosition(cell, pin);
        addPin(net, pos.xDb, pos.yDb, pos.layer);
      }
    }
    for (const pin in cell.outputs) {
      const net = cell.outputs[pin]!;
      const access = sky130PinAccess?.get(`${cell.id}:${pin}`);
      if (access) {
        addPin(net, access.viaXDb, access.viaYDb, 5, access.gx, access.gy, access.viaXDb, access.viaYDb);
      } else {
        const pos = getPlacedPinPosition(cell, pin);
        addPin(net, pos.xDb, pos.yDb, pos.layer);
      }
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
  planeCap: number;
  pinOwnerNetId: Int32Array;
  occCount: Uint16Array;
  soleOwnerNet: Int32Array;
  historyPenalty: Float32Array;
  netSeenStamp: Uint32Array;
  haloSeenStamp: Uint32Array;
  haloCount: Uint16Array;
  haloXorOwner: Int32Array;
  via2HaloCount: Uint16Array;
  via2HaloXorOwner: Int32Array;
  via2HaloSeenStamp: Uint32Array;
  pdnVia2Blocked: Uint8Array;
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

function acquireRouterPool(gridSize: number, planeSize: number): RouterScratchPool {
  if (!sharedRouterPool || sharedRouterPool.cap < gridSize || sharedRouterPool.planeCap < planeSize) {
    const cap = Math.max(gridSize, sharedRouterPool ? sharedRouterPool.cap * 2 : 65536);
    const planeCap = Math.max(planeSize, sharedRouterPool ? sharedRouterPool.planeCap * 2 : 16384);
    sharedRouterPool = {
      cap,
      planeCap,
      pinOwnerNetId: new Int32Array(cap),
      occCount: new Uint16Array(cap),
      soleOwnerNet: new Int32Array(cap),
      historyPenalty: new Float32Array(cap),
      netSeenStamp: new Uint32Array(cap),
      haloSeenStamp: new Uint32Array(cap),
      haloCount: new Uint16Array(cap),
      haloXorOwner: new Int32Array(cap),
      via2HaloCount: new Uint16Array(planeCap),
      via2HaloXorOwner: new Int32Array(planeCap),
      via2HaloSeenStamp: new Uint32Array(planeCap),
      pdnVia2Blocked: new Uint8Array(planeCap),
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
    sharedRouterPool.haloCount.fill(0, 0, gridSize);
    sharedRouterPool.haloXorOwner.fill(0, 0, gridSize);
    sharedRouterPool.via2HaloCount.fill(0, 0, planeSize);
    sharedRouterPool.via2HaloXorOwner.fill(0, 0, planeSize);
    sharedRouterPool.pdnVia2Blocked.fill(0, 0, planeSize);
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
  const useSky130DrcHalos = Boolean(options?.blockM1PowerRails);
  const maxRipupIterations = Math.max(0, options?.maxRipupIterations ?? (useSky130DrcHalos ? 12 : 3));
  const ripupTimeBudgetMs = Math.max(0, options?.ripupTimeBudgetMs ?? (useSky130DrcHalos ? 4500 : 220));

  const baseWires: RoutedWireSegment[] = [];
  const baseVias: RoutedVia[] = [];

  const trackPitchDb = Math.max(100, Math.round(options?.trackPitchDb ?? placement.siteWidthDb ?? TRACK_PITCH_DB));
  const wireWidthDb = Math.max(100, Math.round(options?.wireWidthDb ?? Math.min(200, Math.round(trackPitchDb * 0.5))));
  const layerWidths: readonly [number, number, number, number] = options?.layerWireWidthsDb ?? [
    wireWidthDb,
    wireWidthDb,
    wireWidthDb,
    wireWidthDb,
  ];
  const layerStrides: readonly [number, number, number, number] = options?.layerTrackStrides ?? [1, 1, 1, 1];
  const widthForLayer = (gdsLayer: number): number =>
    gdsLayer === 13 && useSky130DrcHalos ? 1600 : (layerWidths[layerIndexForGdsLayer(gdsLayer)] ?? wireWidthDb);
  const snapTrack = (coord: number): number => Math.round(coord / trackPitchDb);
  const trackToDb = (track: number): number => track * trackPitchDb;

  const numLayers = useSky130DrcHalos ? 5 : 4;
  const maxGx = Math.max(4, Math.ceil(placement.dieWidthDb / trackPitchDb) + 2);
  const maxGy = Math.max(4, Math.ceil(placement.dieHeightDb / trackPitchDb) + 2);
  const strideX = maxGx + 1;
  const strideY = maxGy + 1;
  const planeSize = strideX * strideY;
  const gridSize = planeSize * numLayers;

  // PathFinder grid state (zero-copy WASM linear-memory views when available, else pooled JS typed arrays):
  // pinOwnerNetId: 0 = free, -1 = hard obstruction (M4 strap), -2 = contested pin, >= 1 = sole pin owner netId
  const pool = acquireRouterPool(gridSize, planeSize);
  const wasmRouter =
    !useSky130DrcHalos && options?.useWasm !== false ? tryAcquireWasmRouter(strideX, strideY, numLayers) : null;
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
  const haloSeenStamp = pool.haloSeenStamp;
  const haloCount = pool.haloCount;
  const haloXorOwner = pool.haloXorOwner;
  const via2HaloCount = pool.via2HaloCount;
  const via2HaloXorOwner = pool.via2HaloXorOwner;
  const via2HaloSeenStamp = pool.via2HaloSeenStamp;
  const pdnVia2Blocked = pool.pdnVia2Blocked;
  const via2CenterCount = useSky130DrcHalos ? new Uint8Array(planeSize) : null;
  const via4CenterCount = useSky130DrcHalos ? new Uint8Array(planeSize) : null;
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
      haloSeenStamp.fill(0, 0, gridSize);
      via2HaloSeenStamp.fill(0, 0, planeSize);
      pool.curNetStamp = 1;
    }
  };

  const hasForeignHalo = (idx: number, netId: number): boolean => {
    const hc = haloCount[idx]!;
    return hc > 1 || (hc === 1 && haloXorOwner[idx] !== netId);
  };

  const hasForeignVia2Halo = (gx: number, gy: number, netId: number): boolean => {
    const pIdx = gy * strideX + gx;
    if (pdnVia2Blocked[pIdx] !== 0) return true;
    const vc = via2HaloCount[pIdx]!;
    return vc > 1 || (vc === 1 && via2HaloXorOwner[pIdx] !== netId);
  };

  const isVia2Allowed = (gx: number, gy: number, netId: number): boolean => {
    if (!useSky130DrcHalos) return true;
    const m2Idx = planeSize + gy * strideX + gx;
    const m3Idx = 2 * planeSize + gy * strideX + gx;
    const p2 = pinOwnerNetId[m2Idx]!;
    if (p2 !== 0 && p2 !== netId) return false;
    const p3 = pinOwnerNetId[m3Idx]!;
    if (p3 !== 0 && p3 !== netId) return false;
    if (hasForeignHalo(m3Idx, netId)) return false;
    if (hasForeignVia2Halo(gx, gy, netId)) return false;
    return true;
  };

  const commitHalo3x3 = (
    gx: number,
    gy: number,
    lz: number,
    netId: number,
    outHaloCells: number[],
    radius = 1,
  ): void => {
    const lBase = lz * planeSize;
    if (lz === 4) {
      // M5 tracks are already spaced 7 tracks (3220nm) apart vertically; enforce horizontal end-of-line keepout (+-6 tracks)
      const rowOff = lBase + gy * strideX;
      for (let dx = -6; dx <= 6; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx > maxGx) continue;
        const hIdx = rowOff + nx;
        if (haloSeenStamp[hIdx] === pool.curNetStamp) continue;
        haloSeenStamp[hIdx] = pool.curNetStamp;
        outHaloCells.push(hIdx);
        haloCount[hIdx] = haloCount[hIdx]! + 1;
        haloXorOwner[hIdx] = haloXorOwner[hIdx]! ^ netId;
      }
      return;
    }
    for (let dy = -radius; dy <= radius; dy++) {
      const ny = gy + dy;
      if (ny < 0 || ny > maxGy) continue;
      const rowOff = lBase + ny * strideX;
      for (let dx = -radius; dx <= radius; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx > maxGx) continue;
        const hIdx = rowOff + nx;
        if (haloSeenStamp[hIdx] === pool.curNetStamp) continue;
        haloSeenStamp[hIdx] = pool.curNetStamp;
        outHaloCells.push(hIdx);
        haloCount[hIdx] = haloCount[hIdx]! + 1;
        haloXorOwner[hIdx] = haloXorOwner[hIdx]! ^ netId;
      }
    }
  };

  const commitVia2Halo3x3 = (gx: number, gy: number, netId: number, outVia2HaloCells: number[]): void => {
    if (!useSky130DrcHalos) return;
    // via2 met2 pads are 370x290nm: vertical (460-290=170nm) and diagonal (192nm) neighbors clear m2.2 (140nm) and via2.2 (200nm),
    // so only horizontal +-1 track neighbors (460-370=90nm) require via2 keepout.
    const rowOff = gy * strideX;
    for (let dx = -1; dx <= 1; dx++) {
      const nx = gx + dx;
      if (nx < 0 || nx > maxGx) continue;
      const pIdx = rowOff + nx;
      if (via2HaloSeenStamp[pIdx] === pool.curNetStamp) continue;
      via2HaloSeenStamp[pIdx] = pool.curNetStamp;
      outVia2HaloCells.push(pIdx);
      via2HaloCount[pIdx] = via2HaloCount[pIdx]! + 1;
      via2HaloXorOwner[pIdx] = via2HaloXorOwner[pIdx]! ^ netId;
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

  const commitGridCell = (idx: number, netId: number, netGridCells: number[], netHaloCells?: number[]): void => {
    if (netSeenStamp[idx] === pool.curNetStamp) return;
    netSeenStamp[idx] = pool.curNetStamp;
    netGridCells.push(idx);
    const prevOcc = occCount[idx]!;
    occCount[idx] = prevOcc + 1;
    if (useSky130DrcHalos) {
      soleOwnerNet[idx] = soleOwnerNet[idx]! ^ netId;
      if (prevOcc === 1 && inOverusedCand[idx] === 0) {
        inOverusedCand[idx] = 1;
        overusedCandidates.push(idx);
      }
      const lz = (idx / planeSize) | 0;
      if (lz >= 2 && netHaloCells) {
        const rem = idx - lz * planeSize;
        const gy = (rem / strideX) | 0;
        const gx = rem - gy * strideX;
        commitHalo3x3(gx, gy, lz, netId, netHaloCells);
      }
      return;
    }
    if (prevOcc === 0) {
      soleOwnerNet[idx] = netId;
      if ((layerStrides[2] ?? 1) > 1) {
        const m3Lo = 2 * planeSize;
        const m3Hi = 3 * planeSize;
        if (idx >= m3Lo && idx < m3Hi) {
          const gx = (idx - m3Lo) % strideX;
          if (gx > 0 && occCount[idx - 1] === 0 && pinOwnerNetId[idx - 1] === 0) {
            historyPenalty[idx - 1] = historyPenalty[idx - 1]! + 24;
          }
          if (gx < maxGx && occCount[idx + 1] === 0 && pinOwnerNetId[idx + 1] === 0) {
            historyPenalty[idx + 1] = historyPenalty[idx + 1]! + 24;
          }
        }
      }
    } else {
      soleOwnerNet[idx] = 0;
      if (prevOcc === 1 && inOverusedCand[idx] === 0) {
        inOverusedCand[idx] = 1;
        overusedCandidates.push(idx);
      }
    }
  };

  const uncommitNetCells = (
    netId: number,
    netGridCells: readonly number[],
    netHaloCells?: readonly number[],
    netVia2HaloCells?: readonly number[],
    netVia2Cells?: readonly number[],
    netVia4Cells?: readonly number[],
  ): void => {
    for (let i = 0; i < netGridCells.length; i++) {
      const idx = netGridCells[i]!;
      const prevOcc = occCount[idx]!;
      if (prevOcc > 0) {
        const nextOcc = prevOcc - 1;
        occCount[idx] = nextOcc;
        if (useSky130DrcHalos) {
          soleOwnerNet[idx] = soleOwnerNet[idx]! ^ netId;
        } else if (nextOcc === 0) {
          soleOwnerNet[idx] = 0;
        }
      }
    }
    if (netHaloCells) {
      for (let i = 0; i < netHaloCells.length; i++) {
        const hIdx = netHaloCells[i]!;
        if (haloCount[hIdx]! > 0) {
          haloCount[hIdx] = haloCount[hIdx]! - 1;
          haloXorOwner[hIdx] = haloXorOwner[hIdx]! ^ netId;
        }
      }
    }
    if (netVia2HaloCells) {
      for (let i = 0; i < netVia2HaloCells.length; i++) {
        const pIdx = netVia2HaloCells[i]!;
        if (via2HaloCount[pIdx]! > 0) {
          via2HaloCount[pIdx] = via2HaloCount[pIdx]! - 1;
          via2HaloXorOwner[pIdx] = via2HaloXorOwner[pIdx]! ^ netId;
        }
      }
    }
    if (via2CenterCount && netVia2Cells) {
      for (let i = 0; i < netVia2Cells.length; i++) {
        const pIdx = netVia2Cells[i]!;
        if (via2CenterCount[pIdx]! > 0) via2CenterCount[pIdx] = via2CenterCount[pIdx]! - 1;
      }
    }
    if (via4CenterCount && netVia4Cells) {
      for (let i = 0; i < netVia4Cells.length; i++) {
        const pIdx = netVia4Cells[i]!;
        if (via4CenterCount[pIdx]! > 0) via4CenterCount[pIdx] = via4CenterCount[pIdx]! - 1;
      }
    }
  };

  // Apply per-layer routing track strides (e.g. stride 2 on M3/M4 so 300nm Sky130 tracks sit 920nm apart).
  // When Sky130 DRC halos are enabled, keep stride-2 as a soft packing preference (penalty=6) so odd tracks remain
  // usable locally when 3x3 keepout halos allow.
  const snapLayerTrack = (lz: number, raw: number, maxVal: number): number => {
    const stride = layerStrides[lz] ?? 1;
    const snapped = stride > 1 ? Math.round(raw / stride) * stride : raw;
    return Math.max(0, Math.min(maxVal, snapped));
  };
  const strideOffTrackPen = useSky130DrcHalos ? 6 : 240;
  if ((layerStrides[2] ?? 1) > 1) {
    const m3Stride = layerStrides[2]!;
    const m3Base = 2 * planeSize;
    for (let gy = 0; gy <= maxGy; gy++) {
      if (gy % m3Stride === 0) continue;
      const rowOff = m3Base + gy * strideX;
      for (let gx = 0; gx <= maxGx; gx++)
        historyPenalty[rowOff + gx] = Math.max(historyPenalty[rowOff + gx]!, strideOffTrackPen);
    }
  }
  if ((layerStrides[3] ?? 1) > 1) {
    const m4Stride = layerStrides[3]!;
    const m4BaseLayer = 3 * planeSize;
    for (let gx = 0; gx <= maxGx; gx++) {
      if (gx % m4Stride === 0) continue;
      for (let gy = 0; gy <= maxGy; gy++) {
        const idx = m4BaseLayer + gy * strideX + gx;
        historyPenalty[idx] = Math.max(historyPenalty[idx]!, strideOffTrackPen);
      }
    }
  }

  // Block M1 horizontal signal tracks within 545nm of stdcell VDD/GND power rails & interior met1 obstructions,
  // and restrict M1 to pin-access-only short escapes up to M2.
  const rowH = placement.rowHeightDb ?? 2800;
  const sky130PinAccess = useSky130DrcHalos ? computeSky130PinAccessMap(placement, trackPitchDb) : undefined;
  if (options?.blockM1PowerRails) {
    const coreMinGx = clampGx(snapTrack(placement.coreX0Db));
    const coreMaxGx = clampGx(snapTrack(placement.coreX0Db + placement.coreWidthDb));
    for (let gy = 0; gy <= maxGy; gy++) {
      const yDb = trackToDb(gy);
      let nearRail = false;
      for (let r = 0; r <= placement.numRows; r++) {
        const railY = placement.coreY0Db + r * rowH;
        if (Math.abs(yDb - railY) < 545) {
          nearRail = true;
          break;
        }
      }
      const rowOff = gy * strideX;
      if (nearRail) {
        for (let gx = coreMinGx; gx <= coreMaxGx; gx++) {
          pinOwnerNetId[rowOff + gx] = -1;
        }
      } else {
        for (let gx = coreMinGx; gx <= coreMaxGx; gx++) {
          historyPenalty[rowOff + gx] = Math.max(historyPenalty[rowOff + gx]!, 35);
        }
      }
    }
    const interiorM1Cache = new Map<string, Array<{ x0: number; y0: number; x1: number; y1: number }>>();
    for (const pc of placement.cells) {
      let boxes = interiorM1Cache.get(pc.macro.name);
      if (!boxes) {
        boxes = getCellInteriorM1Boxes(pc.macro.name, pc.macro.structure.elements, rowH);
        interiorM1Cache.set(pc.macro.name, boxes);
      }
      if (boxes.length === 0) continue;
      for (const b of boxes) {
        // Block stdcell interior met1 with >= 255nm X / 300nm Y clearance for via1 260x320nm pads
        const bx0 = pc.xDb + b.x0 - 270;
        const bx1 = pc.xDb + b.x1 + 270;
        const by0 = (pc.reflectX ? pc.yDb - b.y1 : pc.yDb + b.y0) - 300;
        const by1 = (pc.reflectX ? pc.yDb - b.y0 : pc.yDb + b.y1) + 300;
        const gx0 = clampGx(Math.ceil(bx0 / trackPitchDb));
        const gx1 = clampGx(Math.floor(bx1 / trackPitchDb));
        const gy0 = clampGy(Math.ceil(by0 / trackPitchDb));
        const gy1 = clampGy(Math.floor(by1 / trackPitchDb));
        for (let gy = gy0; gy <= gy1; gy++) {
          const rowOff = gy * strideX;
          for (let gx = gx0; gx <= gx1; gx++) {
            pinOwnerNetId[rowOff + gx] = -1;
          }
        }
      }
    }
  }

  // Reserve vertical M4 (lz = 3) power strap columns emitted by tapeout assembly (including ±1 track clearance for 400nm strap width)
  const numStraps = Math.max(2, Math.floor(placement.coreWidthDb / 24000) + 1);
  const strapMinGy = clampGy(Math.floor((placement.coreY0Db - 600) / trackPitchDb));
  const strapMaxGy = clampGy(Math.ceil((placement.coreY0Db + placement.coreHeightDb + 600) / trackPitchDb));
  const m4Base = 3 * planeSize;
  const strapCols = new Set<number>();
  const m4StrapPitch = (layerStrides[3] ?? 1) > 1 ? trackPitchDb * 2 : trackPitchDb;
  const strapInset = useSky130DrcHalos ? m4StrapPitch : 0;
  const minStrapX = Math.ceil((placement.coreX0Db + strapInset) / m4StrapPitch) * m4StrapPitch;
  const maxStrapX = Math.max(
    minStrapX,
    Math.floor((placement.coreX0Db + placement.coreWidthDb - strapInset) / m4StrapPitch) * m4StrapPitch,
  );
  for (let s = 0; s < numStraps; s++) {
    const rawSx = Math.round(placement.coreX0Db + (s / Math.max(1, numStraps - 1)) * placement.coreWidthDb);
    const sx = Math.max(minStrapX, Math.min(maxStrapX, Math.round(rawSx / m4StrapPitch) * m4StrapPitch));
    const sgx = clampGx(snapTrack(sx));
    strapCols.add(sgx);
    for (let dx = -1; dx <= 1; dx++) {
      const gx = sgx + dx;
      if (gx < 0 || gx > maxGx) continue;
      for (let gy = strapMinGy; gy <= strapMaxGy; gy++) {
        pinOwnerNetId[m4Base + gy * strideX + gx] = -1;
      }
    }
    if (options?.blockM1PowerRails) {
      for (let r = 0; r <= placement.numRows; r++) {
        if (r % 2 !== s % 2) continue;
        const ry = placement.coreY0Db + r * rowH;
        // Block M2 signals colliding with PDN via1/via2 pads (370x320) at (sx, ry), plus +-1 track M2 via2 halo
        const m2y0 = clampGy(Math.ceil((ry - 460) / trackPitchDb));
        const m2y1 = clampGy(Math.floor((ry + 460) / trackPitchDb));
        for (let gy = m2y0; gy <= m2y1; gy++) {
          pinOwnerNetId[planeSize + gy * strideX + sgx] = -1;
          for (let dx = -1; dx <= 1; dx++) {
            const nx = sgx + dx;
            if (nx >= 0 && nx <= maxGx) {
              pdnVia2Blocked[gy * strideX + nx] = 1;
            }
          }
        }
        // Block M3 signals colliding with PDN via2/via3 pad (400x620) + 300nm m3.2 + 190nm signal pad = 690nm X, 800nm Y
        const m3x0 = clampGx(Math.ceil((sx - 690) / trackPitchDb));
        const m3x1 = clampGx(Math.floor((sx + 690) / trackPitchDb));
        const m3y0 = clampGy(Math.ceil((ry - 800) / trackPitchDb));
        const m3y1 = clampGy(Math.floor((ry + 800) / trackPitchDb));
        for (let gy = m3y0; gy <= m3y1; gy++) {
          const rowOff = 2 * planeSize + gy * strideX;
          for (let gx = m3x0; gx <= m3x1; gx++) {
            pinOwnerNetId[rowOff + gx] = -1;
          }
        }
      }
    }
  }
  // Reserve M5 (lz = 4) tracks to gy % 7 === 0 (3220nm pitch >= 1600nm width + 1600nm space)
  if (useSky130DrcHalos && numLayers >= 5) {
    const m5Base = 4 * planeSize;
    for (let gy = 0; gy <= maxGy; gy++) {
      if (gy % 7 === 0) continue;
      const rowOff = m5Base + gy * strideX;
      for (let gx = 0; gx <= maxGx; gx++) {
        pinOwnerNetId[rowOff + gx] = -1;
      }
    }
  }

  // Emit IO pin tap wires: horizontal M3 + VIA2 for West/East pads, vertical M2 for North/South pads
  if (!options?.padlessMacro) {
    for (const io of placement.ioPins) {
      const padCx = io.padXDb + 3000;
      const padCy = io.padYDb + 3000;
      const isVerticalTap = Math.abs(io.xDb - padCx) < Math.abs(io.yDb - padCy);
      if (isVerticalTap) {
        baseWires.push({
          net: io.name,
          layer: 7,
          widthDb: widthForLayer(7),
          points: [
            { x: io.xDb, y: io.yDb },
            { x: io.xDb, y: padCy },
          ],
        });
      } else {
        baseWires.push({
          net: io.name,
          layer: 9,
          widthDb: widthForLayer(9),
          points: [
            { x: io.xDb, y: io.yDb },
            { x: padCx, y: io.yDb },
          ],
        });
        baseVias.push({ net: io.name, viaLayer: 8, xDb: io.xDb, yDb: io.yDb });
      }
    }
  }

  const netPins = collectPlacementPins(placement, clampGx, clampGy, snapTrack, sky130PinAccess);
  if (options?.blockM1PowerRails && !sky130PinAccess) {
    for (const eps of netPins.values()) {
      for (const ep of eps) {
        if (ep.lz !== 0) continue;
        if (pinOwnerNetId[cellIndex(ep.gx, ep.gy, 0)] !== -1) continue;
        const railIdx = Math.max(0, Math.min(placement.numRows, Math.round((ep.yDb - placement.coreY0Db) / rowH)));
        const nearestRailY = placement.coreY0Db + railIdx * rowH;
        const step = ep.yDb >= nearestRailY ? 1 : -1;
        let resolvedGy: number | null = null;
        for (let d = 1; d <= 3; d++) {
          const cand = ep.gy + step * d;
          if (cand >= 0 && cand <= maxGy && pinOwnerNetId[cellIndex(ep.gx, cand, 0)] !== -1) {
            resolvedGy = cand;
            break;
          }
        }
        if (resolvedGy === null) {
          for (let d = 1; d <= 3; d++) {
            const cand = ep.gy - step * d;
            if (cand >= 0 && cand <= maxGy && pinOwnerNetId[cellIndex(ep.gx, cand, 0)] !== -1) {
              resolvedGy = cand;
              break;
            }
          }
        }
        if (resolvedGy !== null) {
          ep.gy = resolvedGy;
        }
      }
    }
  }

  let clockSinks = 0;
  let clkNetId = 0;
  const clkGridCells: number[] = [];
  const clkHaloCells: number[] = [];
  const clkVia2HaloCells: number[] = [];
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

  // Shield interior of multi-row PLA_ROM and REGFILE_* macros on M1-M3 (leaving perimeter pin rows open)
  // so signal wires route around the Decode PLA / Register-File array face without blocking North IO escape.
  for (const pc of placement.cells) {
    if (pc.cellType !== "PLA_ROM" && !pc.macro.name.startsWith("REGFILE_")) continue;
    const gx0 = clampGx(snapTrack(pc.xDb + 1200));
    const gx1 = clampGx(snapTrack(pc.xDb + pc.macro.widthDb - 1200));
    const gy0 = clampGy(snapTrack(pc.yDb + 1200));
    const gy1 = clampGy(snapTrack(pc.yDb + pc.macro.heightDb - 1200));
    for (let lz = 0; lz < 3; lz++) {
      const layerBase = lz * planeSize;
      const pen = lz < 2 ? 48 : 28;
      for (let gy = gy0; gy <= gy1; gy++) {
        const rowBase = layerBase + gy * strideX;
        for (let gx = gx0; gx <= gx1; gx++) {
          const idx = rowBase + gx;
          historyPenalty[idx] = Math.max(historyPenalty[idx]!, pen);
        }
      }
    }
  }

  // When inter-region whitespace routing channels exist, add a gentle M2/M3 preference for
  // routing highways inside the channels so inter-block buses bundle cleanly in the gutters.
  if (placement.routingChannels && placement.routingChannels.length > 0) {
    const inChannel = new Uint8Array(planeSize);
    for (const ch of placement.routingChannels) {
      const gx0 = clampGx(snapTrack(ch.x0Db));
      const gx1 = clampGx(snapTrack(ch.x1Db));
      const gy0 = clampGy(snapTrack(ch.y0Db));
      const gy1 = clampGy(snapTrack(ch.y1Db));
      for (let gy = gy0; gy <= gy1; gy++) {
        const rowBase = gy * strideX;
        for (let gx = gx0; gx <= gx1; gx++) {
          inChannel[rowBase + gx] = 1;
        }
      }
    }
    const coreGx0 = clampGx(snapTrack(placement.coreX0Db));
    const coreGx1 = clampGx(snapTrack(placement.coreX0Db + placement.coreWidthDb));
    const coreGy0 = clampGy(snapTrack(placement.coreY0Db));
    const coreGy1 = clampGy(snapTrack(placement.coreY0Db + placement.coreHeightDb));
    for (let lz = 1; lz <= 2; lz++) {
      const layerBase = lz * planeSize;
      for (let gy = coreGy0; gy <= coreGy1; gy++) {
        const rowBase = gy * strideX;
        for (let gx = coreGx0; gx <= coreGx1; gx++) {
          if (!inChannel[rowBase + gx]) {
            historyPenalty[layerBase + rowBase + gx] = Math.max(historyPenalty[layerBase + rowBase + gx]!, 1.5);
          }
        }
      }
    }
  }

  // In `"classic"` / `"vintage-nmos"` tech profiles, bias upper metal layers so signal routes
  // stay on lower layers (M1-M2/M3) unless needed to resolve congestion, keeping the die readable in 3D.
  if (options?.techProfile === "classic" || options?.techProfile === "vintage-nmos") {
    const m4Penalty = options.techProfile === "vintage-nmos" ? 36 : (layerStrides[2] ?? 1) > 1 ? 6 : 18;
    const m4Base = 3 * planeSize;
    for (let i = 0; i < planeSize; i++) {
      historyPenalty[m4Base + i] = Math.max(historyPenalty[m4Base + i]!, m4Penalty);
    }
    if (options.techProfile === "vintage-nmos") {
      const m3Base = 2 * planeSize;
      for (let i = 0; i < planeSize; i++) {
        historyPenalty[m3Base + i] = Math.max(historyPenalty[m3Base + i]!, 14);
      }
    }
  }

  const isLargeDie = sortedNets.length > 1500;
  const effectiveRipupBudgetMs =
    options?.ripupTimeBudgetMs !== undefined
      ? ripupTimeBudgetMs
      : useSky130DrcHalos
        ? 4500
        : isLargeDie
          ? 160
          : ripupTimeBudgetMs;

  const isPinRowGy = new Uint8Array(strideY);
  for (const { netId, eps } of sortedNets) {
    for (const ep of eps) {
      isPinRowGy[ep.gy] = 1;
      const idx = cellIndex(ep.gx, ep.gy, ep.lz);
      const cur = pinOwnerNetId[idx]!;
      if (cur === 0) pinOwnerNetId[idx] = netId;
      else if (cur !== netId && cur !== -1) pinOwnerNetId[idx] = -2;
      if (useSky130DrcHalos && ep.lz === 0) {
        const m2Idx = cellIndex(ep.gx, ep.gy, 1);
        const cur2 = pinOwnerNetId[m2Idx]!;
        if (cur2 === 0) pinOwnerNetId[m2Idx] = netId;
        else if (cur2 !== netId && cur2 !== -1) pinOwnerNetId[m2Idx] = -2;
        // Gently bias M3 wires off pin via2 ceilings & M2 passing wires off immediate pin neighbors
        const m3Idx = cellIndex(ep.gx, ep.gy, 2);
        historyPenalty[m3Idx] = Math.max(historyPenalty[m3Idx]!, 12);
        for (let dy = -1; dy <= 1; dy++) {
          const ny = ep.gy + dy;
          if (ny < 0 || ny > maxGy) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = ep.gx + dx;
            if (nx < 0 || nx > maxGx) continue;
            const n2 = cellIndex(nx, ny, 1);
            historyPenalty[n2] = Math.max(historyPenalty[n2]!, 3);
          }
        }
      }
    }
  }
  if (useSky130DrcHalos) {
    const m3Base = 2 * planeSize;
    const coreGx0 = clampGx(snapTrack(placement.coreX0Db));
    const coreGx1 = clampGx(snapTrack(placement.coreX0Db + placement.coreWidthDb));
    for (let gy = 0; gy <= maxGy; gy++) {
      if (isPinRowGy[gy] === 0) continue;
      const rowOff = m3Base + gy * strideX;
      for (let gx = coreGx0; gx <= coreGx1; gx++) {
        historyPenalty[rowOff + gx] = Math.max(historyPenalty[rowOff + gx]!, 3);
      }
    }
    pool.historyDirtyEnd = gridSize;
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
        if (useSky130DrcHalos && p.lz === 0) {
          const m2Idx = cellIndex(p.gx, p.gy, 1);
          if (pinOwnerNetId[m2Idx] === 0) pinOwnerNetId[m2Idx] = clkNetId;
        }
      }

      const minClkGx = clampGx(Math.floor(minX / trackPitchDb));
      const maxClkGx = clampGx(Math.ceil(maxX / trackPitchDb));
      const m3Base = 2 * planeSize;
      const m2Base = 1 * planeSize;

      const pickSafeClkM3Gy = (targetRawGy: number): number => {
        const snapped = snapLayerTrack(2, targetRawGy, maxGy);
        if (!useSky130DrcHalos) return snapped;
        const isSafeRow = (gy: number): boolean => {
          for (let r = 0; r <= placement.numRows; r++) {
            const ry = placement.coreY0Db + r * rowH;
            if (Math.abs(trackToDb(gy) - ry) < 800) return false;
          }
          return true;
        };
        const countPinHits = (gy: number): number => {
          let hits = 0;
          const rowOff = m3Base + gy * strideX;
          for (let gx = minClkGx; gx <= maxClkGx; gx++) {
            if (pinOwnerNetId[rowOff + gx] !== 0) hits++;
          }
          return hits;
        };
        let bestGy = -1;
        let bestScore = Infinity;
        for (let d = 0; d <= 12; d++) {
          const cands = d === 0 ? [snapped] : [snapped + d, snapped - d];
          for (const g of cands) {
            if (g < 0 || g > maxGy || !isSafeRow(g)) continue;
            const sc = countPinHits(g) * 100 + d;
            if (sc < bestScore) {
              bestScore = sc;
              bestGy = g;
            }
          }
        }
        return bestGy >= 0 ? bestGy : snapped;
      };

      let upperGy = pickSafeClkM3Gy(snapTrack(placement.coreY0Db + placement.coreHeightDb * 0.25));
      let lowerGy = pickSafeClkM3Gy(snapTrack(placement.coreY0Db + placement.coreHeightDb * 0.75));
      if (useSky130DrcHalos && Math.abs(upperGy - lowerGy) < 2) {
        lowerGy = pickSafeClkM3Gy(upperGy + 4);
      }

      const isClkM2ColFree = (gx: number, gyLo: number, gyHi: number, selfEpGy: number, selfLz: number): boolean => {
        for (let gy = gyLo; gy <= gyHi; gy++) {
          if (gy === selfEpGy && (selfLz === 1 || useSky130DrcHalos)) continue;
          const pOwner = pinOwnerNetId[m2Base + gy * strideX + gx]!;
          if (pOwner !== 0 && pOwner !== clkNetId) return false;
        }
        return true;
      };

      const seenClkVia1 = new Set<string>();
      const seenClkVia2 = new Set<string>();
      const clkVia2ByGy = new Map<number, Set<number>>();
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
          if (useSky130DrcHalos) {
            const gx = clampGx(snapTrack(xDb));
            const gy = clampGy(snapTrack(yDb));
            commitGridCell(m2Base + gy * strideX + gx, clkNetId, clkGridCells, clkHaloCells);
            commitGridCell(m3Base + gy * strideX + gx, clkNetId, clkGridCells, clkHaloCells);
            commitVia2Halo3x3(gx, gy, clkNetId, clkVia2HaloCells);
          }
          const gx = clampGx(snapTrack(xDb));
          const gy = clampGy(snapTrack(yDb));
          let set = clkVia2ByGy.get(gy);
          if (!set) {
            set = new Set<number>();
            clkVia2ByGy.set(gy, set);
          }
          set.add(gx);
        }
      };

      const seenClkVia3 = new Set<string>();
      const addClkVia3 = (xDb: number, yDb: number): void => {
        const key = `${xDb},${yDb}`;
        if (!seenClkVia3.has(key)) {
          seenClkVia3.add(key);
          baseVias.push({ net: clkNet, viaLayer: 10, xDb, yDb });
          if (useSky130DrcHalos) {
            const gx = clampGx(snapTrack(xDb));
            const gy = clampGy(snapTrack(yDb));
            commitGridCell(m3Base + gy * strideX + gx, clkNetId, clkGridCells, clkHaloCells);
            commitGridCell(m4Base + gy * strideX + gx, clkNetId, clkGridCells, clkHaloCells);
          }
        }
      };

      const isClkTargetVia2Clear = (gx: number, targetGy: number): boolean => {
        if (!useSky130DrcHalos) return true;
        if (pdnVia2Blocked[targetGy * strideX + gx] !== 0) return false;
        const pM2 = pinOwnerNetId[m2Base + targetGy * strideX + gx]!;
        if (pM2 !== 0 && pM2 !== clkNetId) return false;
        const pM3 = pinOwnerNetId[m3Base + targetGy * strideX + gx]!;
        if (pM3 !== 0 && pM3 !== clkNetId) return false;
        const set = clkVia2ByGy.get(targetGy);
        if (set && (set.has(gx - 1) || set.has(gx + 1))) return false;
        return true;
      };

      const isClkM4ColFree = (gx: number, gyLo: number, gyHi: number): boolean => {
        if (strapCols.has(gx) || strapCols.has(gx - 1) || strapCols.has(gx + 1)) return false;
        for (let gy = gyLo; gy <= gyHi; gy++) {
          const idx = m4Base + gy * strideX + gx;
          if (pinOwnerNetId[idx] !== 0 || occCount[idx] !== 0 || hasForeignHalo(idx, clkNetId)) return false;
        }
        return true;
      };

      const emitClkBranch = (ep: PinEndpoint, targetGy: number, usedCols: { minGx: number; maxGx: number }): void => {
        const targetY = trackToDb(targetGy);
        const epX = trackToDb(ep.gx);
        const epY = trackToDb(ep.gy);
        const viaX = ep.viaXDb ?? epX;
        const viaY = ep.viaYDb ?? epY;
        const gyLo = Math.min(targetGy, ep.gy);
        const gyHi = Math.max(targetGy, ep.gy);

        const pIdx = cellIndex(ep.gx, ep.gy, ep.lz);
        if (pinOwnerNetId[pIdx] === 0) pinOwnerNetId[pIdx] = clkNetId;
        commitGridCell(pIdx, clkNetId, clkGridCells, clkHaloCells);
        if (useSky130DrcHalos && ep.lz === 0) {
          commitGridCell(m2Base + ep.gy * strideX + ep.gx, clkNetId, clkGridCells, clkHaloCells);
        }
        if (ep.lz === 0 && viaY !== epY) {
          baseWires.push({
            net: clkNet,
            layer: 7,
            widthDb: widthForLayer(7),
            points: [
              { x: viaX, y: viaY },
              { x: epX, y: epY },
            ],
            isClock: true,
          });
        }

        const directM2Ok =
          ep.gy === targetGy
            ? isClkTargetVia2Clear(ep.gx, targetGy)
            : isClkM2ColFree(ep.gx, gyLo, gyHi, ep.gy, ep.lz) && isClkTargetVia2Clear(ep.gx, targetGy);

        // Prefer M4 vertical drops on Sky130 whenever M2 is blocked or span exceeds 12 tracks, keeping M2 open for pin escapes
        if (useSky130DrcHalos && ep.gy !== targetGy && (!directM2Ok || gyHi - gyLo > 12)) {
          let m4Gx = -1;
          for (let d = 0; d <= 16; d++) {
            const cands = d === 0 ? [ep.gx] : [ep.gx + d, ep.gx - d];
            for (const cand of cands) {
              if (cand < 0 || cand > maxGx) continue;
              if (!isClkM4ColFree(cand, gyLo, gyHi)) continue;
              if (pdnVia2Blocked[ep.gy * strideX + ep.gx] !== 0) continue;
              const vSet = clkVia2ByGy.get(ep.gy);
              if (vSet && (vSet.has(ep.gx - 1) || vSet.has(ep.gx + 1))) continue;
              if (
                cand !== ep.gx &&
                (hasForeignHalo(m3Base + ep.gy * strideX + cand, clkNetId) ||
                  pinOwnerNetId[m3Base + ep.gy * strideX + cand] !== 0)
              )
                continue;
              m4Gx = cand;
              break;
            }
            if (m4Gx >= 0) break;
          }
          if (m4Gx >= 0) {
            const m4X = trackToDb(m4Gx);
            if (ep.lz === 0) addClkVia1(viaX, viaY);
            addClkVia2(epX, epY);
            if (m4Gx !== ep.gx) {
              baseWires.push({
                net: clkNet,
                layer: 9,
                widthDb: widthForLayer(9),
                points: [
                  { x: epX, y: epY },
                  { x: m4X, y: epY },
                ],
                isClock: true,
              });
              const sx = ep.gx <= m4Gx ? 1 : -1;
              for (let gx = ep.gx; ; gx += sx) {
                commitGridCell(m3Base + ep.gy * strideX + gx, clkNetId, clkGridCells, clkHaloCells);
                if (gx === m4Gx) break;
              }
            }
            addClkVia3(m4X, epY);
            baseWires.push({
              net: clkNet,
              layer: 11,
              widthDb: widthForLayer(11),
              points: [
                { x: m4X, y: epY },
                { x: m4X, y: targetY },
              ],
              isClock: true,
            });
            for (let gy = gyLo; gy <= gyHi; gy++) {
              commitGridCell(m4Base + gy * strideX + m4Gx, clkNetId, clkGridCells, clkHaloCells);
            }
            addClkVia3(m4X, targetY);
            if (m4Gx < usedCols.minGx) usedCols.minGx = m4Gx;
            if (m4Gx > usedCols.maxGx) usedCols.maxGx = m4Gx;
            return;
          }
        }

        let branchGx = ep.gx;
        if (!directM2Ok) {
          for (let d = 1; d <= 32; d++) {
            const pRight = ep.gx + d;
            if (
              pRight <= maxGx &&
              isClkM2ColFree(pRight, gyLo, gyHi, -1, -1) &&
              isClkTargetVia2Clear(pRight, targetGy) &&
              (!useSky130DrcHalos ||
                (!hasForeignHalo(m3Base + ep.gy * strideX + pRight, clkNetId) &&
                  pinOwnerNetId[m3Base + ep.gy * strideX + pRight] === 0))
            ) {
              branchGx = pRight;
              break;
            }
            const pLeft = ep.gx - d;
            if (
              pLeft >= 0 &&
              isClkM2ColFree(pLeft, gyLo, gyHi, -1, -1) &&
              isClkTargetVia2Clear(pLeft, targetGy) &&
              (!useSky130DrcHalos ||
                (!hasForeignHalo(m3Base + ep.gy * strideX + pLeft, clkNetId) &&
                  pinOwnerNetId[m3Base + ep.gy * strideX + pLeft] === 0))
            ) {
              branchGx = pLeft;
              break;
            }
          }
        }

        const branchX = trackToDb(branchGx);
        if (branchGx < usedCols.minGx) usedCols.minGx = branchGx;
        if (branchGx > usedCols.maxGx) usedCols.maxGx = branchGx;

        if (branchGx !== ep.gx) {
          // Dogleg around foreign M2 signal pin via M3 at ep.gy
          if (ep.lz === 0) addClkVia1(viaX, viaY);
          addClkVia2(epX, epY);
          baseWires.push({
            net: clkNet,
            layer: 9,
            widthDb: widthForLayer(9),
            points: [
              { x: epX, y: epY },
              { x: branchX, y: epY },
            ],
            isClock: true,
          });
          addClkVia2(branchX, epY);
          const sx = ep.gx <= branchGx ? 1 : -1;
          for (let gx = ep.gx; ; gx += sx) {
            commitGridCell(m3Base + ep.gy * strideX + gx, clkNetId, clkGridCells, clkHaloCells);
            if (gx === branchGx) break;
          }
        } else if (ep.lz === 0) {
          addClkVia1(viaX, viaY);
        }

        if (epY !== targetY) {
          baseWires.push({
            net: clkNet,
            layer: 7,
            widthDb: widthForLayer(7),
            points: [
              { x: branchX, y: targetY },
              { x: branchX, y: epY },
            ],
            isClock: true,
          });
        }
        addClkVia2(branchX, targetY);

        for (let gy = gyLo; gy <= gyHi; gy++) {
          commitGridCell(m2Base + gy * strideX + branchGx, clkNetId, clkGridCells, clkHaloCells);
        }
      };

      if (clkEndpoints.length >= 16 && upperGy !== lowerGy) {
        // 2-level balanced H-tree: 2 horizontal M3 sub-spines + central M4 vertical trunk
        const rawCenterGx = snapLayerTrack(3, Math.round((minClkGx + maxClkGx) * 0.5), maxGx);
        const m4Step = layerStrides[3] ?? 1;
        const isCenterGxClear = (gx: number): boolean => {
          if (strapCols.has(gx)) return false;
          if (
            useSky130DrcHalos &&
            (strapCols.has(gx - 1) || strapCols.has(gx + 1) || strapCols.has(gx - 2) || strapCols.has(gx + 2))
          ) {
            return false;
          }
          return true;
        };
        let centerGx = rawCenterGx;
        if (!isCenterGxClear(centerGx)) {
          for (let d = m4Step; d <= maxGx; d += m4Step) {
            if (rawCenterGx + d <= maxGx && isCenterGxClear(rawCenterGx + d)) {
              centerGx = rawCenterGx + d;
              break;
            }
            if (rawCenterGx - d >= 0 && isCenterGxClear(rawCenterGx - d)) {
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

        const spineMinX = trackToDb(usedCols.minGx);
        const spineMaxX = trackToDb(usedCols.maxGx);

        baseWires.push({
          net: clkNet,
          layer: 9,
          widthDb: Math.max(240, widthForLayer(9)),
          points: [
            { x: spineMinX, y: upperY },
            { x: spineMaxX, y: upperY },
          ],
          isClock: true,
        });
        baseWires.push({
          net: clkNet,
          layer: 9,
          widthDb: Math.max(240, widthForLayer(9)),
          points: [
            { x: spineMinX, y: lowerY },
            { x: spineMaxX, y: lowerY },
          ],
          isClock: true,
        });
        baseWires.push({
          net: clkNet,
          layer: 11,
          widthDb: widthForLayer(11),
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
          if (pinOwnerNetId[uIdx] === 0) commitGridCell(uIdx, clkNetId, clkGridCells, clkHaloCells);
          const lIdx = m3Base + lowerGy * strideX + gx;
          if (pinOwnerNetId[lIdx] === 0) commitGridCell(lIdx, clkNetId, clkGridCells, clkHaloCells);
        }
        const trunkGyLo = Math.min(upperGy, lowerGy);
        const trunkGyHi = Math.max(upperGy, lowerGy);
        for (let gy = trunkGyLo; gy <= trunkGyHi; gy++) {
          const tIdx = m4Base + gy * strideX + centerGx;
          if (pinOwnerNetId[tIdx] === 0) commitGridCell(tIdx, clkNetId, clkGridCells, clkHaloCells);
        }
      } else {
        // Single horizontal M3 spine for small clock trees (< 16 sinks)
        const spineGy = pickSafeClkM3Gy(snapTrack(placement.coreY0Db + placement.coreHeightDb * 0.5));
        const spineY = trackToDb(spineGy);
        const usedCols = { minGx: minClkGx, maxGx: maxClkGx };

        for (const ep of clkEndpoints) {
          emitClkBranch(ep, spineGy, usedCols);
        }

        const spineMinX = trackToDb(usedCols.minGx);
        const spineMaxX = trackToDb(usedCols.maxGx);

        baseWires.push({
          net: clkNet,
          layer: 9,
          widthDb: Math.max(240, widthForLayer(9)),
          points: [
            { x: spineMinX, y: spineY },
            { x: spineMaxX, y: spineY },
          ],
          isClock: true,
        });

        for (let gx = usedCols.minGx; gx <= usedCols.maxGx; gx++) {
          const idx = m3Base + spineGy * strideX + gx;
          if (pinOwnerNetId[idx] === 0) commitGridCell(idx, clkNetId, clkGridCells, clkHaloCells);
        }
      }
    }
  }

  let activeNetWires: RoutedWireSegment[] = [];
  let activeNetVias: RoutedVia[] = [];
  let activeNetGridCells: number[] = [];
  let activeNetHaloCells: number[] = [];
  let activeNetVia2HaloCells: number[] = [];
  let activeNetUsedFallback = false;
  let activeNetId = 0;

  const emitViaStack = (net: string, xDb: number, yDb: number, fromLz: number, toLz: number): void => {
    if (fromLz === toLz) return;
    const lo = fromLz < toLz ? fromLz : toLz;
    const hi = fromLz < toLz ? toLz : fromLz;
    const gx = clampGx(snapTrack(xDb));
    const gy = clampGy(snapTrack(yDb));
    if (useSky130DrcHalos && activeNetId > 0) {
      for (let l = lo; l <= hi; l++) {
        commitGridCell(l * planeSize + gy * strideX + gx, activeNetId, activeNetGridCells, activeNetHaloCells);
      }
    }
    for (let l = lo; l < hi; l++) {
      const viaLayer = VIA_LAYERS[l]!;
      activeNetVias.push({ net, viaLayer, xDb, yDb });
      if (useSky130DrcHalos && viaLayer === 8 && activeNetId > 0) {
        commitVia2Halo3x3(gx, gy, activeNetId, activeNetVia2HaloCells);
      }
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
        widthDb: widthForLayer(9),
        points: [
          { x: axDb, y: ayDb },
          { x: midX, y: midY },
        ],
      });
      const sx = a.gx <= b.gx ? 1 : -1;
      for (let gx = a.gx; ; gx += sx) {
        commitGridCell(m3Base + a.gy * strideX + gx, netId, activeNetGridCells, activeNetHaloCells);
        if (gx === b.gx) break;
      }
    }
    if (midY !== byDb) {
      activeNetWires.push({
        net,
        layer: 7, // M2 vertical
        widthDb: widthForLayer(7),
        points: [
          { x: midX, y: midY },
          { x: bxDb, y: byDb },
        ],
      });
      activeNetVias.push({ net, viaLayer: 8, xDb: midX, yDb: midY });
      if (useSky130DrcHalos) commitVia2Halo3x3(b.gx, a.gy, netId, activeNetVia2HaloCells);
      const sy = a.gy <= b.gy ? 1 : -1;
      for (let gy = a.gy; ; gy += sy) {
        commitGridCell(m2Base + gy * strideX + b.gx, netId, activeNetGridCells, activeNetHaloCells);
        if (gy === b.gy) break;
      }
    }
    if (a.lz === 0) activeNetVias.push({ net, viaLayer: 6, xDb: a.viaXDb ?? axDb, yDb: a.viaYDb ?? ayDb });
    if (b.lz === 0) activeNetVias.push({ net, viaLayer: 6, xDb: b.viaXDb ?? bxDb, yDb: b.viaYDb ?? byDb });
  };

  const hasSameNetVia2Adj = (gx: number, gy: number): boolean => {
    if (!via2CenterCount) return false;
    const rowOff = gy * strideX;
    if (gx > 0 && via2CenterCount[rowOff + gx - 1] !== 0) return true;
    if (gx < maxGx && via2CenterCount[rowOff + gx + 1] !== 0) return true;
    return false;
  };

  const hasForeignVia4M4Pad = (gx: number, gy: number, netId: number): boolean => {
    if (!via4CenterCount) return false;
    const ym = gy % 7;
    if (ym >= 2 && ym <= 5) return false;
    const m5BaseL = 4 * planeSize;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = gy + dy;
      if (ny < 0 || ny > maxGy || ny % 7 !== 0) continue;
      const rowOff = ny * strideX;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = gx + dx;
        if (nx < 0 || nx > maxGx) continue;
        if (via4CenterCount[rowOff + nx] !== 0) {
          const m5Idx = m5BaseL + rowOff + nx;
          if (occCount[m5Idx] !== 1 || soleOwnerNet[m5Idx] !== netId) return true;
        }
      }
    }
    return false;
  };

  const isPatternCellFree = (idx: number, netId: number): boolean => {
    const pOwner = pinOwnerNetId[idx]!;
    if (pOwner !== 0 && pOwner !== netId) return false;
    if (historyPenalty[idx]! >= 50) return false;
    if (useSky130DrcHalos) {
      if (hasForeignHalo(idx, netId)) return false;
      const lz = (idx / planeSize) | 0;
      if (lz === 2 && (layerStrides[2] ?? 1) > 1) {
        const gy = ((idx - lz * planeSize) / strideX) | 0;
        if (gy % layerStrides[2]! !== 0) return false;
      } else if (lz === 3) {
        const rem = idx - lz * planeSize;
        const gy = (rem / strideX) | 0;
        const gx = rem - gy * strideX;
        if ((layerStrides[3] ?? 1) > 1 && gx % layerStrides[3]! !== 0) return false;
        if (hasForeignVia4M4Pad(gx, gy, netId)) return false;
      }
    }
    const occ = occCount[idx]!;
    return occ === 0 || (occ === 1 && soleOwnerNet[idx] === netId);
  };

  const scorePatternCell = (idx: number, netId: number, presentPenalty: number): number => {
    const pOwner = pinOwnerNetId[idx]!;
    if (pOwner !== 0 && pOwner !== netId) return Infinity;
    if (useSky130DrcHalos) {
      const lz = (idx / planeSize) | 0;
      if (lz === 3) {
        const rem = idx - lz * planeSize;
        const gy = (rem / strideX) | 0;
        const gx = rem - gy * strideX;
        if (hasForeignVia4M4Pad(gx, gy, netId)) return Infinity;
      }
    }
    const occ = occCount[idx]!;
    const hCost = 1.0 + historyPenalty[idx]!;
    const haloPen = useSky130DrcHalos && hasForeignHalo(idx, netId) ? 24 + presentPenalty * 12 : 0;
    if (occ === 0) return hCost + haloPen;
    if (occ === 1 && soleOwnerNet[idx] === netId) return 0.5 + haloPen;
    return hCost * (useSky130DrcHalos ? 60 + presentPenalty * 30 * occ : 1 + presentPenalty * occ) + haloPen;
  };

  const scorePatternViaStack = (
    gx: number,
    gy: number,
    fromLz: number,
    toLz: number,
    netId: number,
    presentPenalty: number,
    requireFree: boolean,
  ): number => {
    if (!useSky130DrcHalos || fromLz === toLz) return 0;
    const lo = fromLz < toLz ? fromLz : toLz;
    const hi = fromLz < toLz ? toLz : fromLz;
    let total = 0;
    for (let l = lo + 1; l < hi; l++) {
      const idx = l * planeSize + gy * strideX + gx;
      if (requireFree) {
        if (!isPatternCellFree(idx, netId)) return Infinity;
      } else {
        const c = scorePatternCell(idx, netId, presentPenalty);
        if (c === Infinity) return Infinity;
        total += c;
      }
    }
    if (lo <= 1 && hi >= 2) {
      if (requireFree) {
        if (!isVia2Allowed(gx, gy, netId)) return Infinity;
      } else {
        if (pdnVia2Blocked[gy * strideX + gx] !== 0) return Infinity;
        if (hasForeignVia2Halo(gx, gy, netId) || hasSameNetVia2Adj(gx, gy)) return 28 + presentPenalty * 14;
      }
    }
    return total;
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
        commitGridCell(hBase + y0 * strideX + x, netId, activeNetGridCells, activeNetHaloCells);
        if (x === x1) break;
      }
      if (y0 !== y1) {
        const sy = y0 <= y1 ? 1 : -1;
        for (let y = y0; ; y += sy) {
          commitGridCell(vBase + y * strideX + x1, netId, activeNetGridCells, activeNetHaloCells);
          if (y === y1) break;
        }
      }
      if (x0 !== x1) {
        activeNetWires.push({
          net,
          layer: METAL_LAYERS[hLz]!,
          widthDb: widthForLayer(METAL_LAYERS[hLz]!),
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
          widthDb: widthForLayer(METAL_LAYERS[vLz]!),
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
      commitGridCell(vBase + y * strideX + x0, netId, activeNetGridCells, activeNetHaloCells);
      if (y === y1) break;
    }
    if (x0 !== x1) {
      const sx = x0 <= x1 ? 1 : -1;
      for (let x = x0; ; x += sx) {
        commitGridCell(hBase + y1 * strideX + x, netId, activeNetGridCells, activeNetHaloCells);
        if (x === x1) break;
      }
    }
    if (y0 !== y1) {
      activeNetWires.push({
        net,
        layer: METAL_LAYERS[vLz]!,
        widthDb: widthForLayer(METAL_LAYERS[vLz]!),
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
        widthDb: widthForLayer(METAL_LAYERS[hLz]!),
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
      if (x0 !== x1) {
        const vc1 = scorePatternViaStack(x0, y0, src.lz, hLz, netId, presentPenalty, requireFree);
        if (vc1 === Infinity) return Infinity;
        total += vc1;
        const vc2 = scorePatternViaStack(x1, y0, hLz, y0 !== y1 ? vLz : dst.lz, netId, presentPenalty, requireFree);
        if (vc2 === Infinity) return Infinity;
        total += vc2;
      } else {
        const vc1 = scorePatternViaStack(x0, y0, src.lz, vLz, netId, presentPenalty, requireFree);
        if (vc1 === Infinity) return Infinity;
        total += vc1;
      }
      if (y0 !== y1) {
        const vc3 = scorePatternViaStack(x1, y1, vLz, dst.lz, netId, presentPenalty, requireFree);
        if (vc3 === Infinity) return Infinity;
        total += vc3;
      }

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

    if (y0 !== y1) {
      const vc1 = scorePatternViaStack(x0, y0, src.lz, vLz, netId, presentPenalty, requireFree);
      if (vc1 === Infinity) return Infinity;
      total += vc1;
      const vc2 = scorePatternViaStack(x0, y1, vLz, x0 !== x1 ? hLz : dst.lz, netId, presentPenalty, requireFree);
      if (vc2 === Infinity) return Infinity;
      total += vc2;
    } else {
      const vc1 = scorePatternViaStack(x0, y0, src.lz, hLz, netId, presentPenalty, requireFree);
      if (vc1 === Infinity) return Infinity;
      total += vc1;
    }
    if (x0 !== x1) {
      const vc3 = scorePatternViaStack(x1, y1, hLz, dst.lz, netId, presentPenalty, requireFree);
      if (vc3 === Infinity) return Infinity;
      total += vc3;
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
      commitGridCell(vBase + y * strideX + x0, netId, activeNetGridCells, activeNetHaloCells);
      if (y === midGy) break;
    }
    for (let x = x0; ; x += sx) {
      commitGridCell(hBase + midGy * strideX + x, netId, activeNetGridCells, activeNetHaloCells);
      if (x === x1) break;
    }
    for (let y = midGy; ; y += sy2) {
      commitGridCell(vBase + y * strideX + x1, netId, activeNetGridCells, activeNetHaloCells);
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
      widthDb: widthForLayer(METAL_LAYERS[vLz]!),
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
        widthDb: widthForLayer(METAL_LAYERS[hLz]!),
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
      widthDb: widthForLayer(METAL_LAYERS[vLz]!),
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

    const vc1 = scorePatternViaStack(x0, y0, src.lz, vLz, netId, presentPenalty, requireFree);
    if (vc1 === Infinity) return Infinity;
    total += vc1;
    if (x0 !== x1) {
      const vc2 = scorePatternViaStack(x0, midGy, vLz, hLz, netId, presentPenalty, requireFree);
      if (vc2 === Infinity) return Infinity;
      total += vc2;
      const vc3 = scorePatternViaStack(x1, midGy, hLz, vLz, netId, presentPenalty, requireFree);
      if (vc3 === Infinity) return Infinity;
      total += vc3;
    }
    const vc4 = scorePatternViaStack(x1, y1, vLz, dst.lz, netId, presentPenalty, requireFree);
    if (vc4 === Infinity) return Infinity;
    total += vc4;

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
    allowHalosOnly = false,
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
              widthDb: widthForLayer(METAL_LAYERS[prevLz]!),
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
            widthDb: widthForLayer(METAL_LAYERS[currLz]!),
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
          widthDb: widthForLayer(METAL_LAYERS[lastLz]!),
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

    pool.searchGen += 2;
    if (pool.searchGen >= 0x7ffffff0) {
      vStamp.fill(0, 0, gridSize);
      pool.searchGen = 1;
    }
    const gen = pool.searchGen;
    const closedGen = gen + 1;
    heap.clear();

    const startIdx = cellIndex(src.gx, src.gy, src.lz);
    const goalIdx = cellIndex(dst.gx, dst.gy, dst.lz);
    const isRescue = allowCongested && presentPenalty < 0;
    const isUnweightedRescue = allowCongested && presentPenalty <= -2;
    const effPen = isRescue ? 0 : presentPenalty;
    // Keep heuristic modest in clean search; tighten during halo-only / congested searches to focus toward dst
    const hScale = useSky130DrcHalos
      ? allowCongested
        ? isRescue
          ? 5.0
          : 4.0
        : allowHalosOnly
          ? 3.2
          : 2.6
      : allowCongested
        ? 1.55
        : 1.35;
    vStamp[startIdx] = gen;
    gArr[startIdx] = 0;
    pArr[startIdx] = -1;
    heap.push(startIdx, manhattan * hScale + Math.abs(dst.lz - src.lz) * 2);

    let foundIdx = -1;
    let expansions = 0;

    while (heap.length > 0 && (useSky130DrcHalos ? expansions < maxExpansions : expansions++ < maxExpansions)) {
      const currIdx = heap.popId();
      if (useSky130DrcHalos) {
        if (vStamp[currIdx] === closedGen) continue;
        vStamp[currIdx] = closedGen;
        expansions++;
      }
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
      // On Sky130, strongly prefer M3 (H) and M4 (V) for global routing, while keeping M2 horizontal affordable (4.0)
      // for short local detours around M3/M4 keepout halos instead of violating m3.2/m4.2.
      const dirPenalty = useSky130DrcHalos ? 1 : currLz === 3 ? (isEco ? 1.4 : 3.2) : currLz === 2 ? 1.15 : 1;
      const horizCost = useSky130DrcHalos
        ? currLz === 2
          ? 1.0
          : currLz === 4
            ? 0.8
            : currLz === 1
              ? 4.0
              : 10.0
        : ((currLz & 1) === 0 ? 1 : 3.5) * dirPenalty;
      const vertCost = useSky130DrcHalos
        ? currLz === 3
          ? 1.0
          : currLz === 1
            ? 2.4
            : currLz === 4
              ? 16.0
              : 10.0
        : ((currLz & 1) === 0 ? 3.5 : 1) * dirPenalty;
      const minLzAllowed = useSky130DrcHalos ? 1 : 0;

      const m4PadBlocked = (gx: number, gy: number): boolean =>
        useSky130DrcHalos && currLz === 3 && hasForeignVia4M4Pad(gx, gy, netId);
      if (!useSky130DrcHalos || currLz >= 1) {
        const allowM5Halo = currLz !== 4;
        if (currGx + 1 <= maxBx && !m4PadBlocked(currGx + 1, currGy)) {
          const nbIdx = currIdx + 1;
          const pOwner = pinOwnerNetId[nbIdx]!;
          if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
            const occ = occCount[nbIdx]!;
            const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
            const haloOther = useSky130DrcHalos && currLz >= 2 && hasForeignHalo(nbIdx, netId);
            if (
              (!sharedOther && (!haloOther || (allowHalosOnly && allowM5Halo))) ||
              (allowCongested && (allowM5Halo || !haloOther))
            ) {
              const hCost = isUnweightedRescue ? 1.0 : 1.0 + historyPenalty[nbIdx]!;
              let mult =
                nbIdx === goalIdx
                  ? 1
                  : sharedOther
                    ? hCost *
                      (useSky130DrcHalos
                        ? isRescue
                          ? 8 * occ
                          : 48 + Math.min(effPen, 32) * 8 * occ
                        : 1 + effPen * occ)
                    : occ === 0
                      ? hCost
                      : 1;
              if (haloOther)
                mult += isRescue
                  ? 1.5
                  : allowHalosOnly
                    ? 24 + Math.min(effPen, 16) * 2.0
                    : 24 + Math.min(effPen, 16) * 4.0;
              const nextG = currG + horizCost * mult;
              if (vStamp[nbIdx] !== closedGen && (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!)) {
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
        if (currGx - 1 >= minBx && !m4PadBlocked(currGx - 1, currGy)) {
          const nbIdx = currIdx - 1;
          const pOwner = pinOwnerNetId[nbIdx]!;
          if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
            const occ = occCount[nbIdx]!;
            const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
            const haloOther = useSky130DrcHalos && currLz >= 2 && hasForeignHalo(nbIdx, netId);
            if (
              (!sharedOther && (!haloOther || (allowHalosOnly && allowM5Halo))) ||
              (allowCongested && (allowM5Halo || !haloOther))
            ) {
              const hCost = isUnweightedRescue ? 1.0 : 1.0 + historyPenalty[nbIdx]!;
              let mult =
                nbIdx === goalIdx
                  ? 1
                  : sharedOther
                    ? hCost *
                      (useSky130DrcHalos
                        ? isRescue
                          ? 8 * occ
                          : 48 + Math.min(effPen, 32) * 8 * occ
                        : 1 + effPen * occ)
                    : occ === 0
                      ? hCost
                      : 1;
              if (haloOther)
                mult += isRescue
                  ? 1.5
                  : allowHalosOnly
                    ? 24 + Math.min(effPen, 16) * 2.0
                    : 24 + Math.min(effPen, 16) * 4.0;
              const nextG = currG + horizCost * mult;
              if (vStamp[nbIdx] !== closedGen && (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!)) {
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
        if (currGy + 1 <= maxBy && !m4PadBlocked(currGx, currGy + 1)) {
          const nbIdx = currIdx + strideX;
          const pOwner = pinOwnerNetId[nbIdx]!;
          if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
            const occ = occCount[nbIdx]!;
            const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
            const haloOther = useSky130DrcHalos && currLz >= 2 && hasForeignHalo(nbIdx, netId);
            if (
              (!sharedOther && (!haloOther || (allowHalosOnly && allowM5Halo))) ||
              (allowCongested && (allowM5Halo || !haloOther))
            ) {
              const hCost = isUnweightedRescue ? 1.0 : 1.0 + historyPenalty[nbIdx]!;
              let mult =
                nbIdx === goalIdx
                  ? 1
                  : sharedOther
                    ? hCost *
                      (useSky130DrcHalos
                        ? isRescue
                          ? 8 * occ
                          : 48 + Math.min(effPen, 32) * 8 * occ
                        : 1 + effPen * occ)
                    : occ === 0
                      ? hCost
                      : 1;
              if (haloOther)
                mult += isRescue
                  ? 1.5
                  : allowHalosOnly
                    ? 24 + Math.min(effPen, 16) * 2.0
                    : 24 + Math.min(effPen, 16) * 4.0;
              const nextG = currG + vertCost * mult;
              if (vStamp[nbIdx] !== closedGen && (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!)) {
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
        if (currGy - 1 >= minBy && !m4PadBlocked(currGx, currGy - 1)) {
          const nbIdx = currIdx - strideX;
          const pOwner = pinOwnerNetId[nbIdx]!;
          if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
            const occ = occCount[nbIdx]!;
            const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
            const haloOther = useSky130DrcHalos && currLz >= 2 && hasForeignHalo(nbIdx, netId);
            if (
              (!sharedOther && (!haloOther || (allowHalosOnly && allowM5Halo))) ||
              (allowCongested && (allowM5Halo || !haloOther))
            ) {
              const hCost = isUnweightedRescue ? 1.0 : 1.0 + historyPenalty[nbIdx]!;
              let mult =
                nbIdx === goalIdx
                  ? 1
                  : sharedOther
                    ? hCost *
                      (useSky130DrcHalos
                        ? isRescue
                          ? 8 * occ
                          : 48 + Math.min(effPen, 32) * 8 * occ
                        : 1 + effPen * occ)
                    : occ === 0
                      ? hCost
                      : 1;
              if (haloOther)
                mult += isRescue
                  ? 1.5
                  : allowHalosOnly
                    ? 24 + Math.min(effPen, 16) * 2.0
                    : 24 + Math.min(effPen, 16) * 4.0;
              const nextG = currG + vertCost * mult;
              if (vStamp[nbIdx] !== closedGen && (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!)) {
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
      }
      const isVia4Valid = (gx: number, gy: number, netId: number, checkHalo: boolean): boolean => {
        if (gy % 7 !== 0 || (gx & 1) !== 0) return false;
        if (
          strapCols.has(gx) ||
          strapCols.has(gx - 1) ||
          strapCols.has(gx + 1) ||
          strapCols.has(gx - 2) ||
          strapCols.has(gx + 2)
        ) {
          return false;
        }
        if (via4CenterCount) {
          const rowOff = gy * strideX;
          for (let dx = -3; dx <= 3; dx++) {
            if (dx === 0) continue;
            const nx = gx + dx;
            if (nx >= 0 && nx <= maxGx && via4CenterCount[rowOff + nx] !== 0) return false;
          }
        }
        // Physical M4 pad of via4 is 1180x1180 (+-590nm): ALWAYS block +-1 track foreign M4 wire overlap (real short)
        const m4BaseL = 3 * planeSize;
        const padRad = checkHalo ? 2 : 1;
        for (let dy = -padRad; dy <= padRad; dy++) {
          const ny = gy + dy;
          if (ny < 0 || ny > maxGy) continue;
          for (let dx = -padRad; dx <= padRad; dx++) {
            const nx = gx + dx;
            if (nx < 0 || nx > maxGx) continue;
            const m4Idx = m4BaseL + ny * strideX + nx;
            const o = occCount[m4Idx]!;
            if (o > 1 || (o === 1 && soleOwnerNet[m4Idx] !== netId)) return false;
          }
        }
        if (checkHalo) {
          // M5 via4 pad is 1600x1600 -> require +-6 tracks clear horizontally on M5
          const m5Row = 4 * planeSize + gy * strideX;
          for (let dx = -6; dx <= 6; dx++) {
            const nx = gx + dx;
            if (nx < 0 || nx > maxGx) continue;
            if (hasForeignHalo(m5Row + nx, netId)) return false;
          }
        }
        return true;
      };
      if (currLz + 1 < numLayers) {
        const nbIdx = currIdx + planeSize;
        const pOwner = pinOwnerNetId[nbIdx]!;
        if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
          const isVia2 = useSky130DrcHalos && currLz === 1;
          const isVia4 = useSky130DrcHalos && currLz === 3;
          const hardPdnVia2 = isVia2 && pdnVia2Blocked[currGy * strideX + currGx] !== 0;
          const hardVia4 = isVia4 && !isVia4Valid(currGx, currGy, netId, true);
          const hardM4Pad = useSky130DrcHalos && currLz + 1 === 3 && hasForeignVia4M4Pad(currGx, currGy, netId);
          if (!hardPdnVia2 && !hardVia4 && !hardM4Pad) {
            const occ = occCount[nbIdx]!;
            const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
            const haloOther = useSky130DrcHalos && currLz + 1 >= 2 && hasForeignHalo(nbIdx, netId);
            const via2Other =
              isVia2 && (hasForeignVia2Halo(currGx, currGy, netId) || hasSameNetVia2Adj(currGx, currGy));
            const blockVia2Halo = via2Other && !allowCongested;
            const allowM5NbHalo = currLz + 1 !== 4;
            if (
              !blockVia2Halo &&
              ((!sharedOther && (!haloOther || (allowHalosOnly && allowM5NbHalo))) ||
                (allowCongested && (allowM5NbHalo || !haloOther)))
            ) {
              const hCost = isUnweightedRescue ? 1.0 : 1.0 + historyPenalty[nbIdx]!;
              let mult =
                nbIdx === goalIdx
                  ? 1
                  : sharedOther
                    ? hCost *
                      (useSky130DrcHalos
                        ? isRescue
                          ? 8 * occ
                          : 48 + Math.min(effPen, 32) * 8 * occ
                        : 1 + effPen * occ)
                    : occ === 0
                      ? hCost
                      : 1;
              if (haloOther)
                mult += isRescue
                  ? 1.5
                  : allowHalosOnly
                    ? 24 + Math.min(effPen, 16) * 2.0
                    : 24 + Math.min(effPen, 16) * 4.0;
              if (via2Other) mult += isRescue ? 2 : 40 + Math.min(effPen, 32) * 8;
              const upViaCost = useSky130DrcHalos
                ? currLz === 3
                  ? 4
                  : currLz === 2
                    ? 3
                    : isVia2 && (layerStrides[2] ?? 1) > 1 && currGy % layerStrides[2]! !== 0
                      ? 12
                      : 2
                : currLz === 2
                  ? isEco
                    ? 8
                    : 32
                  : 4;
              const nextG = currG + upViaCost * mult;
              if (vStamp[nbIdx] !== closedGen && (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!)) {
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
      }
      if (currLz - 1 >= minLzAllowed) {
        const nbIdx = currIdx - planeSize;
        const pOwner = pinOwnerNetId[nbIdx]!;
        if (nbIdx === goalIdx || pOwner === 0 || pOwner === netId) {
          const isVia2 = useSky130DrcHalos && currLz === 2;
          const isVia4 = useSky130DrcHalos && currLz === 4;
          const hardPdnVia2 = isVia2 && pdnVia2Blocked[currGy * strideX + currGx] !== 0;
          const hardVia4 = isVia4 && !isVia4Valid(currGx, currGy, netId, true);
          const hardM4Pad = useSky130DrcHalos && currLz - 1 === 3 && hasForeignVia4M4Pad(currGx, currGy, netId);
          if (!hardPdnVia2 && !hardVia4 && !hardM4Pad) {
            const occ = occCount[nbIdx]!;
            const sharedOther = nbIdx !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nbIdx] === netId);
            const haloOther = useSky130DrcHalos && currLz - 1 >= 2 && hasForeignHalo(nbIdx, netId);
            const via2Other =
              isVia2 && (hasForeignVia2Halo(currGx, currGy, netId) || hasSameNetVia2Adj(currGx, currGy));
            const blockVia2Halo = via2Other && !allowCongested;
            if (!blockVia2Halo && ((!sharedOther && (!haloOther || allowHalosOnly)) || allowCongested)) {
              const hCost = isUnweightedRescue ? 1.0 : 1.0 + historyPenalty[nbIdx]!;
              let mult =
                nbIdx === goalIdx
                  ? 1
                  : sharedOther
                    ? hCost *
                      (useSky130DrcHalos
                        ? isRescue
                          ? 8 * occ
                          : 48 + Math.min(effPen, 32) * 8 * occ
                        : 1 + effPen * occ)
                    : occ === 0
                      ? hCost
                      : 1;
              if (haloOther)
                mult += isRescue
                  ? 1.5
                  : allowHalosOnly
                    ? 24 + Math.min(effPen, 16) * 2.0
                    : 24 + Math.min(effPen, 16) * 4.0;
              if (via2Other) mult += isRescue ? 2 : 40 + Math.min(effPen, 32) * 8;
              const downViaCost = useSky130DrcHalos
                ? currLz === 4
                  ? 4
                  : isVia2 && (layerStrides[2] ?? 1) > 1 && currGy % layerStrides[2]! !== 0
                    ? 12
                    : 2
                : 4;
              const nextG = currG + downViaCost * mult;
              if (vStamp[nbIdx] !== closedGen && (vStamp[nbIdx] !== gen || nextG < gArr[nbIdx]!)) {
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
    }

    if (foundIdx < 0) return false;

    // Reconstruct path and commit grid occupancy
    pathGx.length = 0;
    pathGy.length = 0;
    pathLz.length = 0;
    let cur = foundIdx;
    while (cur >= 0) {
      commitGridCell(cur, netId, activeNetGridCells, activeNetHaloCells);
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
            widthDb: widthForLayer(METAL_LAYERS[prevLz]!),
            points: [
              { x: trackToDb(pathGx[runStart]!), y: trackToDb(pathGy[runStart]!) },
              { x: trackToDb(pathGx[i - 1]!), y: trackToDb(pathGy[i - 1]!) },
            ],
          });
        }
        const viaIdx = prevLz < currLz ? prevLz : currLz;
        const vx = pathGx[i - 1]!;
        const vy = pathGy[i - 1]!;
        activeNetVias.push({
          net,
          viaLayer: VIA_LAYERS[viaIdx]!,
          xDb: trackToDb(vx),
          yDb: trackToDb(vy),
        });
        if (useSky130DrcHalos && VIA_LAYERS[viaIdx] === 8) {
          commitVia2Halo3x3(vx, vy, netId, activeNetVia2HaloCells);
        } else if (useSky130DrcHalos && VIA_LAYERS[viaIdx] === 14) {
          commitHalo3x3(vx, vy, 3, netId, activeNetHaloCells, 2);
        }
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
          widthDb: widthForLayer(METAL_LAYERS[currLz]!),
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
        widthDb: widthForLayer(METAL_LAYERS[lastLz]!),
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

    const vc1 = scorePatternViaStack(x0, y0, src.lz, hLz, netId, presentPenalty, requireFree);
    if (vc1 === Infinity) return Infinity;
    total += vc1;
    if (y0 !== y1) {
      const vc2 = scorePatternViaStack(midGx, y0, hLz, vLz, netId, presentPenalty, requireFree);
      if (vc2 === Infinity) return Infinity;
      total += vc2;
      const vc3 = scorePatternViaStack(midGx, y1, vLz, hLz, netId, presentPenalty, requireFree);
      if (vc3 === Infinity) return Infinity;
      total += vc3;
    }
    const vc4 = scorePatternViaStack(x1, y1, hLz, dst.lz, netId, presentPenalty, requireFree);
    if (vc4 === Infinity) return Infinity;
    total += vc4;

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
      commitGridCell(hBase + y0 * strideX + x, netId, activeNetGridCells, activeNetHaloCells);
      if (x === midGx) break;
    }
    for (let y = y0; ; y += sy) {
      commitGridCell(vBase + y * strideX + midGx, netId, activeNetGridCells, activeNetHaloCells);
      if (y === y1) break;
    }
    for (let x = midGx; ; x += sx2) {
      commitGridCell(hBase + y1 * strideX + x, netId, activeNetGridCells, activeNetHaloCells);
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
      widthDb: widthForLayer(METAL_LAYERS[hLz]!),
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
        widthDb: widthForLayer(METAL_LAYERS[vLz]!),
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
      widthDb: widthForLayer(METAL_LAYERS[hLz]!),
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
  const dbgStats = {
    fastPat: 0,
    escFail: 0,
    cleanAStar: 0,
    haloOnly: 0,
    shortsTight: 0,
    congWide: 0,
    congFull: 0,
    congPat: 0,
    fb: 0,
  };
  const escQueue = new Int32Array(128);

  /**
   * Fast <=96-node BFS from `ep` checking whether it can escape a local pocket without wire shorts (`occ > 0`).
   * Prevents 80k-node full-die searches when an endpoint is completely enclosed.
   */
  const canEscapeCleanly = (ep: PinEndpoint, netId: number, other: PinEndpoint): boolean => {
    const startIdx = cellIndex(ep.gx, ep.gy, ep.lz);
    const goalIdx = cellIndex(other.gx, other.gy, other.lz);
    const vStamp = pool.visitStamp;
    pool.searchGen += 1;
    if (pool.searchGen >= 0x7ffffff0) {
      vStamp.fill(0, 0, gridSize);
      pool.searchGen = 1;
    }
    const gen = pool.searchGen;
    vStamp[startIdx] = gen;
    escQueue[0] = startIdx;
    let qh = 0;
    let qt = 1;
    const minLzAllowed = useSky130DrcHalos ? 1 : 0;
    while (qh < qt && qt < 96) {
      const cur = escQueue[qh++]!;
      if (cur === goalIdx) return true;
      const lz = (cur / planeSize) | 0;
      const rem = cur - lz * planeSize;
      const gy = (rem / strideX) | 0;
      const gx = rem - gy * strideX;
      const tryPush = (nb: number, isVia2: boolean, vx: number, vy: number): void => {
        if (vStamp[nb] === gen) return;
        const pOwner = pinOwnerNetId[nb]!;
        if (nb !== goalIdx && pOwner !== 0 && pOwner !== netId) return;
        if (isVia2 && pdnVia2Blocked[vy * strideX + vx] !== 0) return;
        const occ = occCount[nb]!;
        if (nb !== goalIdx && occ > 0 && !(occ === 1 && soleOwnerNet[nb] === netId)) return;
        vStamp[nb] = gen;
        if (qt < 96) escQueue[qt++] = nb;
      };
      if (gx + 1 <= maxGx) tryPush(cur + 1, false, 0, 0);
      if (gx - 1 >= 0) tryPush(cur - 1, false, 0, 0);
      if (gy + 1 <= maxGy) tryPush(cur + strideX, false, 0, 0);
      if (gy - 1 >= 0) tryPush(cur - strideX, false, 0, 0);
      if (lz + 1 < (useSky130DrcHalos ? 4 : numLayers)) tryPush(cur + planeSize, useSky130DrcHalos && lz === 1, gx, gy);
      if (lz - 1 >= minLzAllowed) tryPush(cur - planeSize, useSky130DrcHalos && lz === 2, gx, gy);
    }
    return qt >= 96;
  };

  const routeTwoPin = (
    netId: number,
    net: string,
    src: PinEndpoint,
    dst: PinEndpoint,
    negotiationActive: boolean,
    presentPenalty: number,
    haloCleanupOnly = false,
  ): void => {
    if (src.gx === dst.gx && src.gy === dst.gy) {
      emitViaStack(net, trackToDb(src.gx), trackToDb(src.gy), src.lz, dst.lz);
      return;
    }

    // Fast path: when Sky130 DRC halos are active, all pins are pre-escaped to M2, so route M2/M3/M4 only.
    const manhattan = Math.abs(dst.gx - src.gx) + Math.abs(dst.gy - src.gy);
    if (!useSky130DrcHalos && manhattan <= 16) {
      if (tryPatternRouteL(netId, net, src, dst, 0, 1, true)) return;
      if (tryPatternRouteL(netId, net, src, dst, 0, 1, false)) return;
    }
    if (tryPatternRouteL(netId, net, src, dst, 2, 1, true)) return;
    if (tryPatternRouteL(netId, net, src, dst, 2, 1, false)) return;
    if (!useSky130DrcHalos && manhattan <= 48) {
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
    if ((isEco && manhattan > 64) || (useSky130DrcHalos && manhattan > 24)) {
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
      if (!useSky130DrcHalos) {
        checkL(0, 1, true);
        checkL(0, 1, false);
        checkZ(0, 1, midGy);
        for (let d = -2; d <= 2; d++) {
          if (d === 0) continue;
          checkZ(0, 1, src.gy + d);
          checkZ(0, 1, dst.gy + d);
        }
        if (!isEco) {
          const midGx = (src.gx + dst.gx) >> 1;
          checkZX(0, 1, midGx);
        }
      }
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
    const narrowExp = isEco ? 220 : useSky130DrcHalos ? 2400 : 480;
    if (!negotiationActive || (useSky130DrcHalos && !isLargeDie) || haloCleanupOnly) {
      if (useSky130DrcHalos) {
        const skyEscOk = haloCleanupOnly
          ? true
          : canEscapeCleanly(dst, netId, src) && canEscapeCleanly(src, netId, dst);
        if (!skyEscOk) dbgStats.escFail++;
        if (skyEscOk) {
          const cleanMargin = Math.max(28, Math.min(isLargeDie ? 48 : 80, manhattan + 16));
          if (
            runAStar(netId, net, src, dst, false, 0, cleanMargin, haloCleanupOnly ? 8000 : isLargeDie ? 4500 : 12000)
          ) {
            dbgStats.cleanAStar++;
            return;
          }
          if (haloCleanupOnly) {
            if (
              runAStar(
                netId,
                net,
                src,
                dst,
                false,
                presentPenalty,
                Math.max(24, Math.min(64, manhattan + 12)),
                6000,
                true,
              )
            ) {
              dbgStats.haloOnly++;
              return;
            }
            activeNetUsedFallback = true;
            return;
          }
          const haloMargin = Math.max(24, Math.min(isLargeDie ? 56 : 96, manhattan + 16));
          if (runAStar(netId, net, src, dst, false, presentPenalty, haloMargin, isLargeDie ? 3500 : 8000, true)) {
            dbgStats.haloOnly++;
            return;
          }
          if (
            !isLargeDie &&
            manhattan > 80 &&
            runAStar(netId, net, src, dst, false, presentPenalty, Math.max(maxGx, maxGy), 12000, true)
          ) {
            dbgStats.haloOnly++;
            return;
          }
        } else if (haloCleanupOnly) {
          activeNetUsedFallback = true;
          return;
        }
      } else if (manhattan <= 96) {
        if (runAStar(netId, net, src, dst, false, 0, 12, isEco ? 180 : 320)) return;
      }
    }
    if (haloCleanupOnly) {
      activeNetUsedFallback = true;
      return;
    }
    if (useSky130DrcHalos) {
      const tightMargin = Math.max(10, Math.min(isLargeDie ? 24 : 24, manhattan));
      const tightExp = isLargeDie ? 4500 : 12000;
      if (runAStar(netId, net, src, dst, allowCong, pen, tightMargin, tightExp)) {
        dbgStats.shortsTight++;
        return;
      }
      const fullMargin = Math.max(maxGx, maxGy);
      if (runAStar(netId, net, src, dst, true, pen, fullMargin, isLargeDie ? 8000 : 16000)) {
        dbgStats.congFull++;
        return;
      }
      if (runAStar(netId, net, src, dst, true, -1, fullMargin, isLargeDie ? 16000 : 24000)) {
        dbgStats.congFull++;
        return;
      }
      if (allowCong && tryBestCongestedPatternRoute()) {
        dbgStats.congPat++;
        return;
      }
      if (runAStar(netId, net, src, dst, true, -2, fullMargin, Math.max(planeSize, isLargeDie ? 32000 : 40000))) {
        dbgStats.congFull++;
        return;
      }
      dbgStats.fb++;
      if (process.env["DEBUG_RRR"]) {
        const sIdx = cellIndex(src.gx, src.gy, src.lz);
        const dIdx = cellIndex(dst.gx, dst.gy, dst.lz);
        const nbInfo = (gx: number, gy: number) => [
          pinOwnerNetId[cellIndex(gx + 1, gy, 1)],
          pinOwnerNetId[cellIndex(gx - 1, gy, 1)],
          pinOwnerNetId[cellIndex(gx, gy + 1, 1)],
          pinOwnerNetId[cellIndex(gx, gy - 1, 1)],
          pinOwnerNetId[cellIndex(gx, gy, 2)],
          pdnVia2Blocked[gy * strideX + gx],
        ];
        console.error(
          `[FB] net=${net}(${netId}) src=(${src.gx},${src.gy},${src.lz}) occ=${occCount[sIdx]} nb=${JSON.stringify(nbInfo(src.gx, src.gy))} dst=(${dst.gx},${dst.gy},${dst.lz}) occ=${occCount[dIdx]} nb=${JSON.stringify(nbInfo(dst.gx, dst.gy))}`,
        );
      }
      emitOrthogonalFallback(netId, net, src, dst);
      return;
    }
    if (manhattan <= 120) {
      if (runAStar(netId, net, src, dst, allowCong, pen, 14, narrowExp)) return;
      if (allowCong && tryBestCongestedPatternRoute()) return;
    } else {
      if (allowCong && tryBestCongestedPatternRoute()) return;
      if (manhattan <= 380 && runAStar(netId, net, src, dst, allowCong, pen, 14, narrowExp)) return;
    }
    const hasStride2 = (layerStrides[2] ?? 1) > 1 || (layerStrides[3] ?? 1) > 1;
    const wideExpansions = isEco
      ? Math.max(280, Math.min(500, manhattan * 2 + 100))
      : hasStride2
        ? Math.max(4000, Math.min(9000, manhattan * 6 + 600))
        : isLargeDie
          ? Math.max(1000, Math.min(2400, manhattan * 3 + 250))
          : Math.max(1200, Math.min(2800, manhattan * 3 + 300));
    if (runAStar(netId, net, src, dst, allowCong, pen, 28, wideExpansions)) return;

    emitOrthogonalFallback(netId, net, src, dst);
  };

  interface NetRouteRecord {
    netId: number;
    wires: RoutedWireSegment[];
    vias: RoutedVia[];
    gridCells: number[];
    haloCells: number[];
    via2HaloCells: number[];
    via2Cells: number[];
    via4Cells: number[];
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
            netId,
            wires: prevNet === net ? cachedWires : cachedWires.map((w) => ({ ...w, net })),
            vias: prevNet === net ? cachedVias : cachedVias.map((v) => ({ ...v, net })),
            gridCells: committedCells,
            haloCells: [],
            via2HaloCells: [],
            via2Cells: [],
            via4Cells: [],
            usedFallback: false,
          };
        } else {
          for (let k = 0; k < wireGridCells.length; k++) {
            commitGridCellNoTrack(wireGridCells[k]!, netId);
          }
          netRecords[netIdx] = {
            netId,
            wires: prevNet === net ? cachedWires : cachedWires.map((w) => ({ ...w, net })),
            vias: prevNet === net ? cachedVias : cachedVias.map((v) => ({ ...v, net })),
            gridCells: emptyGridCells,
            haloCells: [],
            via2HaloCells: [],
            via2Cells: [],
            via4Cells: [],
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

  const routeSingleNet = (
    netIdx: number,
    negotiationActive: boolean,
    presentPenalty: number,
    haloCleanupOnly = false,
  ): void => {
    const { net, netId, eps } = sortedNets[netIdx]!;
    activeNetWires = [];
    activeNetVias = [];
    activeNetGridCells = [];
    activeNetHaloCells = [];
    activeNetVia2HaloCells = [];
    activeNetUsedFallback = false;
    activeNetId = netId;
    beginNetStamp();

    let routeEps = eps;
    if (useSky130DrcHalos) {
      const m2Base = planeSize;
      const seenPinKeys = new Set<string>();
      routeEps = new Array(eps.length);
      for (let i = 0; i < eps.length; i++) {
        const ep = eps[i]!;
        if (ep.lz !== 0) {
          routeEps[i] = ep;
          continue;
        }
        const gxDb = trackToDb(ep.gx);
        const gyDb = trackToDb(ep.gy);
        const vx = ep.viaXDb ?? gxDb;
        const vy = ep.viaYDb ?? gyDb;
        const key = `${vx}:${vy}`;
        if (!seenPinKeys.has(key)) {
          seenPinKeys.add(key);
          activeNetVias.push({ net, viaLayer: 6, xDb: vx, yDb: vy });
          if (vx !== gxDb && vy !== gyDb) {
            activeNetWires.push({
              net,
              layer: 7,
              widthDb: widthForLayer(7),
              points: [
                { x: vx, y: vy },
                { x: gxDb, y: vy },
                { x: gxDb, y: gyDb },
              ],
            });
          } else if (vx !== gxDb || vy !== gyDb) {
            activeNetWires.push({
              net,
              layer: 7,
              widthDb: widthForLayer(7),
              points: [
                { x: vx, y: vy },
                { x: gxDb, y: gyDb },
              ],
            });
          }
        }
        commitGridCell(m2Base + ep.gy * strideX + ep.gx, netId, activeNetGridCells, activeNetHaloCells);
        routeEps[i] = { ...ep, lz: 1 };
      }
    }

    const k = routeEps.length;
    if (k === 2) {
      routeTwoPin(netId, net, routeEps[0]!, routeEps[1]!, negotiationActive, presentPenalty, haloCleanupOnly);
    } else {
      if (k > primInTree.length) {
        primInTree = new Uint8Array(k);
        primMinDist = new Int32Array(k);
        primNearest = new Int32Array(k);
      }

      primInTree.fill(0, 0, k);
      primInTree[0] = 1;
      const e0 = routeEps[0]!;
      for (let j = 1; j < k; j++) {
        const ej = routeEps[j]!;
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
        const eu = routeEps[bestU]!;
        routeTwoPin(netId, net, routeEps[primNearest[bestU]!]!, eu, negotiationActive, presentPenalty, haloCleanupOnly);
        if (haloCleanupOnly && activeNetUsedFallback) break;

        for (let v = 1; v < k; v++) {
          if (primInTree[v] === 0) {
            const ev = routeEps[v]!;
            const d = Math.abs(eu.gx - ev.gx) + Math.abs(eu.gy - ev.gy);
            if (d < primMinDist[v]!) {
              primMinDist[v] = d;
              primNearest[v] = bestU;
            }
          }
        }
      }
    }

    const via2Cells: number[] = [];
    const via4Cells: number[] = [];
    if (useSky130DrcHalos) {
      for (let vi = 0; vi < activeNetVias.length; vi++) {
        const v = activeNetVias[vi]!;
        if (v.viaLayer === 8) {
          const pIdx = clampGy(snapTrack(v.yDb)) * strideX + clampGx(snapTrack(v.xDb));
          if (!via2Cells.includes(pIdx)) {
            via2Cells.push(pIdx);
            if (via2CenterCount) via2CenterCount[pIdx] = via2CenterCount[pIdx]! + 1;
          }
        } else if (v.viaLayer === 14) {
          const pIdx = clampGy(snapTrack(v.yDb)) * strideX + clampGx(snapTrack(v.xDb));
          if (!via4Cells.includes(pIdx)) {
            via4Cells.push(pIdx);
            if (via4CenterCount) via4CenterCount[pIdx] = via4CenterCount[pIdx]! + 1;
          }
        }
      }
    }

    netRecords[netIdx] = {
      netId,
      wires: activeNetWires,
      vias: activeNetVias,
      gridCells: activeNetGridCells,
      haloCells: activeNetHaloCells,
      via2HaloCells: activeNetVia2HaloCells,
      via2Cells,
      via4Cells,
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

  // PathFinder negotiated-congestion rip-up & reroute loop (budget measured after Pass 0)
  const tRipupStart = performance.now();
  if (process.env["DEBUG_RRR"]) {
    console.error(`[Pass0 stats]`, dbgStats);
  }
  const ripupBudgetMs = useSky130DrcHalos
    ? Math.max(effectiveRipupBudgetMs, isLargeDie ? 18000 : 6500)
    : effectiveRipupBudgetMs;
  if (useSky130DrcHalos) {
    const phaseADeadline = tRipupStart + ripupBudgetMs;
    const recommitNetCells = (rec: NetRouteRecord): void => {
      for (let i = 0; i < rec.gridCells.length; i++) {
        const idx = rec.gridCells[i]!;
        const prev = occCount[idx]!;
        occCount[idx] = prev + 1;
        soleOwnerNet[idx] = soleOwnerNet[idx]! ^ rec.netId;
        if (prev === 1 && inOverusedCand[idx] === 0) {
          inOverusedCand[idx] = 1;
          overusedCandidates.push(idx);
        }
      }
      for (let i = 0; i < rec.haloCells.length; i++) {
        const hIdx = rec.haloCells[i]!;
        haloCount[hIdx] = haloCount[hIdx]! + 1;
        haloXorOwner[hIdx] = haloXorOwner[hIdx]! ^ rec.netId;
      }
      for (let i = 0; i < rec.via2HaloCells.length; i++) {
        const pIdx = rec.via2HaloCells[i]!;
        via2HaloCount[pIdx] = via2HaloCount[pIdx]! + 1;
        via2HaloXorOwner[pIdx] = via2HaloXorOwner[pIdx]! ^ rec.netId;
      }
      if (via2CenterCount) {
        for (let i = 0; i < rec.via2Cells.length; i++) {
          const pIdx = rec.via2Cells[i]!;
          via2CenterCount[pIdx] = via2CenterCount[pIdx]! + 1;
        }
      }
      if (via4CenterCount) {
        for (let i = 0; i < rec.via4Cells.length; i++) {
          const pIdx = rec.via4Cells[i]!;
          via4CenterCount[pIdx] = via4CenterCount[pIdx]! + 1;
        }
      }
    };

    const scoreNetConflicts = (rec: NetRouteRecord): { shorts: number; halos: number } => {
      let shorts = 0;
      let halos = 0;
      const cells = rec.gridCells;
      for (let ci = 0; ci < cells.length; ci++) {
        const idx = cells[ci]!;
        const occ = occCount[idx]!;
        if (occ > 1) shorts += occ - 1;
        const lz = (idx / planeSize) | 0;
        if (lz >= 2 && hasForeignHalo(idx, rec.netId)) halos++;
      }
      for (let vi = 0; vi < rec.via2Cells.length; vi++) {
        const pIdx = rec.via2Cells[vi]!;
        const gy = (pIdx / strideX) | 0;
        const gx = pIdx - gy * strideX;
        if (hasForeignVia2Halo(gx, gy, rec.netId)) halos++;
      }
      return { shorts, halos };
    };

    // Phase A: sequential rip-up & reroute to eliminate wire shorts and fallbacks
    let prevPhaseAOverused = Infinity;
    let plateauCount = 0;
    for (let iter = 0; iter < Math.max(maxRipupIterations, 10); iter++) {
      const overusedCount = refreshOverusedCells();
      const remainingMs = phaseADeadline - performance.now();
      if (remainingMs <= 40) break;
      options?.checkCancelled?.();

      const targets: Array<{ netIdx: number; score: number }> = [];
      let fallbackCount = 0;
      for (let netIdx = 0; netIdx < sortedNets.length; netIdx++) {
        const rec = netRecords[netIdx];
        if (!rec) continue;
        let score = rec.usedFallback ? 1000 : 0;
        if (rec.usedFallback) fallbackCount++;
        const cells = rec.gridCells;
        for (let ci = 0; ci < cells.length; ci++) {
          const occ = occCount[cells[ci]!]!;
          if (occ > 1) score += occ - 1;
        }
        if (score > 0) targets.push({ netIdx, score });
      }
      if (process.env["DEBUG_RRR"]) {
        const sample = targets.slice(0, 6).map((t) => {
          const n = sortedNets[t.netIdx]!;
          const rec = netRecords[t.netIdx]!;
          const st = scoreNetConflicts(rec);
          const ov = rec.gridCells
            .filter((idx) => occCount[idx]! > 1)
            .slice(0, 2)
            .map((idx) => {
              const lz = (idx / planeSize) | 0;
              const rem = idx - lz * planeSize;
              const gy = (rem / strideX) | 0;
              const gx = rem - gy * strideX;
              return `(${gx},${gy},${lz}:p=${pinOwnerNetId[idx]})`;
            });
          return `${n.net}(s=${st.shorts},h=${st.halos}@${ov.join("+")})`;
        });
        console.error(
          `[RRR-A iter=${iter}] overused=${overusedCount} fb=${fallbackCount} targets=${targets.length} remMs=${remainingMs.toFixed(0)} pen=${presentPenalty.toFixed(1)} top=${sample.join(",")}`,
        );
      }
      if (overusedCount === 0 && fallbackCount === 0) break;

      if (overusedCount >= prevPhaseAOverused && fallbackCount === 0) {
        plateauCount++;
      } else {
        plateauCount = 0;
      }
      prevPhaseAOverused = overusedCount;

      if (gridSize > pool.historyDirtyEnd) pool.historyDirtyEnd = gridSize;
      for (let i = 0; i < overusedCount; i++) {
        const idx = overusedCandidates[i]!;
        historyPenalty[idx] = historyPenalty[idx]! + 2.0 * (occCount[idx]! - 1);
      }

      targets.sort((a, b) => b.score - a.score);
      presentPenalty = Math.min(presentPenalty * 2.0, 2048);

      // When sequential 1-by-1 RRR hits a deadlock plateau, rip up colliding nets plus immediate blocking neighbors together
      if (plateauCount === 1 && targets.length <= 48) {
        const targetSet = new Set<number>(targets.map((t) => t.netIdx));
        if (targets.length <= 16) {
          const hotPts: Array<{ gx: number; gy: number }> = [];
          for (const t of targets) {
            const r = netRecords[t.netIdx]!;
            for (const idx of r.gridCells) {
              if (occCount[idx]! > 1) {
                const lz = (idx / planeSize) | 0;
                const rem = idx - lz * planeSize;
                const gy = (rem / strideX) | 0;
                const gx = rem - gy * strideX;
                hotPts.push({ gx, gy });
              }
            }
          }
          for (let ni = 0; ni < sortedNets.length && targetSet.size < 36; ni++) {
            if (targetSet.has(ni)) continue;
            const r = netRecords[ni];
            if (!r) continue;
            let near = false;
            for (let ci = 0; ci < r.gridCells.length && !near; ci++) {
              const idx = r.gridCells[ci]!;
              const lz = (idx / planeSize) | 0;
              const rem = idx - lz * planeSize;
              const gy = (rem / strideX) | 0;
              const gx = rem - gy * strideX;
              for (const hp of hotPts) {
                if (Math.abs(gx - hp.gx) <= 2 && Math.abs(gy - hp.gy) <= 2) {
                  near = true;
                  break;
                }
              }
            }
            if (near) targetSet.add(ni);
          }
        }
        const batchIdx = [...targetSet].sort((a, b) => a - b);
        const saved = batchIdx.map((ni) => netRecords[ni]!);
        for (const ni of batchIdx) {
          const oldRec = netRecords[ni]!;
          uncommitNetCells(
            oldRec.netId,
            oldRec.gridCells,
            oldRec.haloCells,
            oldRec.via2HaloCells,
            oldRec.via2Cells,
            oldRec.via4Cells,
          );
          netRecords[ni] = null;
          reusedNetIds.delete(oldRec.netId);
        }
        for (let bi = batchIdx.length - 1; bi >= 0; bi--) {
          routeSingleNet(batchIdx[bi]!, true, presentPenalty);
        }
        const newOverused = refreshOverusedCells();
        if (newOverused > overusedCount) {
          for (const ni of batchIdx) {
            const cur = netRecords[ni];
            if (cur)
              uncommitNetCells(
                cur.netId,
                cur.gridCells,
                cur.haloCells,
                cur.via2HaloCells,
                cur.via2Cells,
                cur.via4Cells,
              );
          }
          for (let bi = 0; bi < batchIdx.length; bi++) {
            recommitNetCells(saved[bi]!);
            netRecords[batchIdx[bi]!] = saved[bi]!;
          }
        }
        continue;
      }
      if (plateauCount >= 2) break;

      for (let ti = 0; ti < targets.length; ti++) {
        if ((ti & 15) === 0) {
          options?.checkCancelled?.();
          if (phaseADeadline - performance.now() <= 40) break;
        }
        const netIdx = targets[ti]!.netIdx;
        const oldRec = netRecords[netIdx];
        if (!oldRec) continue;
        const oldStats = scoreNetConflicts(oldRec);
        if (!oldRec.usedFallback && oldStats.shorts === 0) continue;

        uncommitNetCells(
          oldRec.netId,
          oldRec.gridCells,
          oldRec.haloCells,
          oldRec.via2HaloCells,
          oldRec.via2Cells,
          oldRec.via4Cells,
        );
        netRecords[netIdx] = null;
        reusedNetIds.delete(oldRec.netId);
        routeSingleNet(netIdx, true, presentPenalty);

        const newRec = netRecords[netIdx]!;
        const newStats = scoreNetConflicts(newRec);
        const oldCost = (oldRec.usedFallback ? 1 : 0) * 10000 + oldStats.shorts;
        const newCost = (newRec.usedFallback ? 1 : 0) * 10000 + newStats.shorts;
        if (newCost > oldCost) {
          uncommitNetCells(
            newRec.netId,
            newRec.gridCells,
            newRec.haloCells,
            newRec.via2HaloCells,
            newRec.via2Cells,
            newRec.via4Cells,
          );
          recommitNetCells(oldRec);
          netRecords[netIdx] = oldRec;
        }
      }
    }

    // Phase B: monotonic sequential rip-up & reroute to clear M3/M4 and via2 halos without creating shorts
    const phaseBDeadline = Math.max(tRipupStart + ripupBudgetMs, performance.now() + (isLargeDie ? 4000 : 2000));
    for (let iter = 0; iter < 8; iter++) {
      const remainingMs = phaseBDeadline - performance.now();
      if (remainingMs <= 40) break;
      options?.checkCancelled?.();

      const targets: Array<{ netIdx: number; halos: number }> = [];
      for (let netIdx = 0; netIdx < sortedNets.length; netIdx++) {
        const rec = netRecords[netIdx];
        if (!rec) continue;
        const st = scoreNetConflicts(rec);
        if (st.halos > 0) targets.push({ netIdx, halos: st.halos });
      }
      if (process.env["DEBUG_RRR"]) {
        console.error(
          `[RRR-B iter=${iter}] overused=${refreshOverusedCells()} haloTargets=${targets.length} remMs=${remainingMs.toFixed(0)}`,
        );
      }
      if (targets.length === 0) break;

      let improved = 0;
      targets.sort((a, b) => b.halos - a.halos);
      for (let ti = 0; ti < targets.length; ti++) {
        if ((ti & 15) === 0) {
          options?.checkCancelled?.();
          if (phaseBDeadline - performance.now() <= 40) break;
        }
        const netIdx = targets[ti]!.netIdx;
        const oldRec = netRecords[netIdx];
        if (!oldRec) continue;
        const oldStats = scoreNetConflicts(oldRec);
        if (oldStats.halos === 0) continue;

        for (let ci = 0; ci < oldRec.gridCells.length; ci++) {
          const idx = oldRec.gridCells[ci]!;
          const lz = (idx / planeSize) | 0;
          if (lz >= 2 && hasForeignHalo(idx, oldRec.netId)) {
            historyPenalty[idx] = historyPenalty[idx]! + 20.0;
          }
        }
        for (let vi = 0; vi < oldRec.via2Cells.length; vi++) {
          const pIdx = oldRec.via2Cells[vi]!;
          const gy = (pIdx / strideX) | 0;
          const gx = pIdx - gy * strideX;
          if (hasForeignVia2Halo(gx, gy, oldRec.netId)) {
            historyPenalty[planeSize + pIdx] = historyPenalty[planeSize + pIdx]! + 24.0;
            historyPenalty[2 * planeSize + pIdx] = historyPenalty[2 * planeSize + pIdx]! + 24.0;
          }
        }
        if (gridSize > pool.historyDirtyEnd) pool.historyDirtyEnd = gridSize;

        uncommitNetCells(
          oldRec.netId,
          oldRec.gridCells,
          oldRec.haloCells,
          oldRec.via2HaloCells,
          oldRec.via2Cells,
          oldRec.via4Cells,
        );
        netRecords[netIdx] = null;
        reusedNetIds.delete(oldRec.netId);
        // Pass negotiationActive=false for small/medium designs so Phase B executes clean zero-halo search first
        routeSingleNet(netIdx, false, Math.max(presentPenalty, 64), true);

        const newRec = netRecords[netIdx]!;
        const newStats = scoreNetConflicts(newRec);
        const worse =
          (newRec.usedFallback ? 1 : 0) > (oldRec.usedFallback ? 1 : 0) ||
          newStats.shorts > oldStats.shorts ||
          (newStats.shorts === oldStats.shorts && newStats.halos >= oldStats.halos);
        if (worse) {
          uncommitNetCells(
            newRec.netId,
            newRec.gridCells,
            newRec.haloCells,
            newRec.via2HaloCells,
            newRec.via2Cells,
            newRec.via4Cells,
          );
          recommitNetCells(oldRec);
          netRecords[netIdx] = oldRec;
        } else {
          improved++;
        }
      }
      if (improved === 0) break;
    }
  } else {
    for (let iter = 0; iter < maxRipupIterations; iter++) {
      const overusedCount = refreshOverusedCells();
      if (overusedCount === 0) break;
      const remainingMs = effectiveRipupBudgetMs - (performance.now() - tRipupStart);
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
          uncommitNetCells(rec.netId, rec.gridCells, rec.haloCells, rec.via2HaloCells);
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
