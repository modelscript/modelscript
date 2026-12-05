// SPDX-License-Identifier: AGPL-3.0-or-later

import { edaBeolDrcBoxScanWasm } from "@modelscript/runtime";
import { getPlacedPinPosition, type PlacementResult } from "./floorplan-place.js";
import { getCellInteriorM1Boxes, type Sky130PinAccessEntry } from "./pin-access.js";

/** Wire segment shape matching `cts-route.ts` `RoutedWireSegment`. */
export interface DetailedWireSegment {
  net: string;
  layer: number; // 5=M1, 7=M2, 9=M3, 11=M4, 13=M5
  widthDb: number;
  points: Array<{ x: number; y: number }>;
  isClock?: boolean | undefined;
}

/** Via shape matching `cts-route.ts` `RoutedVia`. */
export interface DetailedVia {
  net: string;
  viaLayer: number; // 6=VIA1, 8=VIA2, 10=VIA3, 14=VIA4
  xDb: number;
  yDb: number;
}

export interface SpatialBox {
  id: number;
  layer: number; // 68..72 metals, 680/690/700/710 via cuts
  netId: number; // -1 = static obstacle (rail, strap, interior m1), 0 = clock, > 0 = signal netId
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  isSignalRoute?: boolean;
}

export interface BeolMetalLayerRule {
  canonicalLayer: number; // 5=M1, 7=M2, 9=M3, 11=M4, 13=M5
  gdsLayer: number;
  gdsDatatype: number;
  widthDb: number;
  minSpaceDb: number;
  trackStride: number;
  nativePitchDb?: number | undefined;
  minAreaDb2: number;
  minHoleAreaDb2: number;
}

export interface BeolViaLayerRule {
  canonicalViaLayer: number; // 6=VIA1, 8=VIA2, 10=VIA3, 14=VIA4
  gdsCutLayer: number; // spatial hash cut layer key (680..710)
  cutHalfDb: number;
  cutMinSpaceDb: number;
  lowerHalfXDb: number;
  lowerHalfYDb: number;
  upperHalfXDb: number;
  upperHalfYDb: number;
  gdsLowerHalfXDb?: number | undefined;
  gdsLowerHalfYDb?: number | undefined;
  gdsUpperHalfXDb?: number | undefined;
  gdsUpperHalfYDb?: number | undefined;
}

export interface PdkBeolRules {
  pdkId: string;
  hasLocalInterconnectPins: boolean;
  blockM1PowerRails: boolean;
  metals: readonly [BeolMetalLayerRule, BeolMetalLayerRule, BeolMetalLayerRule, BeolMetalLayerRule, BeolMetalLayerRule];
  vias: readonly [BeolViaLayerRule, BeolViaLayerRule, BeolViaLayerRule, BeolViaLayerRule];
}

export const SKY130A_BEOL_RULES: PdkBeolRules = {
  pdkId: "sky130A",
  hasLocalInterconnectPins: true,
  blockM1PowerRails: true,
  metals: [
    {
      canonicalLayer: 5,
      gdsLayer: 68,
      gdsDatatype: 20,
      widthDb: 160,
      minSpaceDb: 145,
      trackStride: 1,
      minAreaDb2: 84_000,
      minHoleAreaDb2: 145_000,
    },
    {
      canonicalLayer: 7,
      gdsLayer: 69,
      gdsDatatype: 20,
      widthDb: 160,
      minSpaceDb: 145,
      trackStride: 1,
      minAreaDb2: 69_000,
      minHoleAreaDb2: 145_000,
    },
    {
      canonicalLayer: 9,
      gdsLayer: 70,
      gdsDatatype: 20,
      widthDb: 300,
      minSpaceDb: 305,
      trackStride: 2,
      minAreaDb2: 242_000,
      minHoleAreaDb2: 0,
    },
    {
      canonicalLayer: 11,
      gdsLayer: 71,
      gdsDatatype: 20,
      widthDb: 300,
      minSpaceDb: 305,
      trackStride: 2,
      minAreaDb2: 242_000,
      minHoleAreaDb2: 0,
    },
    {
      canonicalLayer: 13,
      gdsLayer: 72,
      gdsDatatype: 20,
      widthDb: 1600,
      minSpaceDb: 1610,
      trackStride: 7,
      minAreaDb2: 4_020_000,
      minHoleAreaDb2: 0,
    },
  ],
  vias: [
    {
      canonicalViaLayer: 6,
      gdsCutLayer: 680,
      cutHalfDb: 75,
      cutMinSpaceDb: 175,
      lowerHalfXDb: 130,
      lowerHalfYDb: 160,
      upperHalfXDb: 130,
      upperHalfYDb: 160,
    },
    {
      canonicalViaLayer: 8,
      gdsCutLayer: 690,
      cutHalfDb: 100,
      cutMinSpaceDb: 205,
      lowerHalfXDb: 185,
      lowerHalfYDb: 145,
      upperHalfXDb: 190,
      upperHalfYDb: 190,
    },
    {
      canonicalViaLayer: 10,
      gdsCutLayer: 700,
      cutHalfDb: 100,
      cutMinSpaceDb: 205,
      lowerHalfXDb: 190,
      lowerHalfYDb: 190,
      upperHalfXDb: 190,
      upperHalfYDb: 190,
    },
    {
      canonicalViaLayer: 14,
      gdsCutLayer: 710,
      cutHalfDb: 400,
      cutMinSpaceDb: 810,
      lowerHalfXDb: 590,
      lowerHalfYDb: 590,
      upperHalfXDb: 800,
      upperHalfYDb: 800,
    },
  ],
};

export const GF180MCU_BEOL_RULES: PdkBeolRules = {
  pdkId: "gf180mcuD",
  hasLocalInterconnectPins: false,
  blockM1PowerRails: false,
  metals: [
    {
      canonicalLayer: 5,
      gdsLayer: 5,
      gdsDatatype: 0,
      widthDb: 280,
      minSpaceDb: 280,
      trackStride: 1,
      minAreaDb2: 144_000,
      minHoleAreaDb2: 0,
    },
    {
      canonicalLayer: 7,
      gdsLayer: 7,
      gdsDatatype: 0,
      widthDb: 280,
      minSpaceDb: 280,
      trackStride: 1,
      minAreaDb2: 144_000,
      minHoleAreaDb2: 0,
    },
    {
      canonicalLayer: 9,
      gdsLayer: 9,
      gdsDatatype: 0,
      widthDb: 280,
      minSpaceDb: 280,
      trackStride: 1,
      minAreaDb2: 144_000,
      minHoleAreaDb2: 0,
    },
    {
      canonicalLayer: 11,
      gdsLayer: 11,
      gdsDatatype: 0,
      widthDb: 280,
      minSpaceDb: 280,
      trackStride: 1,
      minAreaDb2: 144_000,
      minHoleAreaDb2: 0,
    },
    {
      canonicalLayer: 13,
      gdsLayer: 13,
      gdsDatatype: 0,
      widthDb: 440,
      minSpaceDb: 460,
      trackStride: 2,
      minAreaDb2: 900_000,
      minHoleAreaDb2: 0,
    },
  ],
  vias: [
    {
      canonicalViaLayer: 6,
      gdsCutLayer: 680,
      cutHalfDb: 130,
      cutMinSpaceDb: 260,
      lowerHalfXDb: 140,
      lowerHalfYDb: 140,
      upperHalfXDb: 140,
      upperHalfYDb: 140,
      gdsLowerHalfXDb: 190,
      gdsLowerHalfYDb: 140,
      gdsUpperHalfXDb: 140,
      gdsUpperHalfYDb: 190,
    },
    {
      canonicalViaLayer: 8,
      gdsCutLayer: 690,
      cutHalfDb: 130,
      cutMinSpaceDb: 260,
      lowerHalfXDb: 140,
      lowerHalfYDb: 140,
      upperHalfXDb: 140,
      upperHalfYDb: 140,
      gdsLowerHalfXDb: 140,
      gdsLowerHalfYDb: 190,
      gdsUpperHalfXDb: 190,
      gdsUpperHalfYDb: 140,
    },
    {
      canonicalViaLayer: 10,
      gdsCutLayer: 700,
      cutHalfDb: 130,
      cutMinSpaceDb: 260,
      lowerHalfXDb: 140,
      lowerHalfYDb: 140,
      upperHalfXDb: 140,
      upperHalfYDb: 140,
      gdsLowerHalfXDb: 190,
      gdsLowerHalfYDb: 140,
      gdsUpperHalfXDb: 140,
      gdsUpperHalfYDb: 190,
    },
    {
      canonicalViaLayer: 14,
      gdsCutLayer: 710,
      cutHalfDb: 130,
      cutMinSpaceDb: 360,
      lowerHalfXDb: 140,
      lowerHalfYDb: 140,
      upperHalfXDb: 140,
      upperHalfYDb: 140,
      gdsLowerHalfXDb: 140,
      gdsLowerHalfYDb: 190,
      gdsUpperHalfXDb: 220,
      gdsUpperHalfYDb: 190,
    },
  ],
};

export const IHP_SG13G2_BEOL_RULES: PdkBeolRules = {
  pdkId: "ihp-sg13g2",
  hasLocalInterconnectPins: false,
  blockM1PowerRails: false,
  metals: [
    {
      canonicalLayer: 5,
      gdsLayer: 5,
      gdsDatatype: 0,
      widthDb: 160,
      minSpaceDb: 180,
      trackStride: 1,
      minAreaDb2: 90_000,
      minHoleAreaDb2: 0,
    },
    {
      canonicalLayer: 7,
      gdsLayer: 7,
      gdsDatatype: 0,
      widthDb: 200,
      minSpaceDb: 210,
      trackStride: 1,
      minAreaDb2: 144_000,
      minHoleAreaDb2: 0,
    },
    {
      canonicalLayer: 9,
      gdsLayer: 9,
      gdsDatatype: 0,
      widthDb: 200,
      minSpaceDb: 210,
      trackStride: 1,
      minAreaDb2: 144_000,
      minHoleAreaDb2: 0,
    },
    {
      canonicalLayer: 11,
      gdsLayer: 11,
      gdsDatatype: 0,
      widthDb: 200,
      minSpaceDb: 210,
      trackStride: 1,
      minAreaDb2: 144_000,
      minHoleAreaDb2: 0,
    },
    {
      canonicalLayer: 13,
      gdsLayer: 13,
      gdsDatatype: 0,
      widthDb: 420,
      minSpaceDb: 420,
      trackStride: 2,
      minAreaDb2: 900_000,
      minHoleAreaDb2: 0,
    },
  ],
  vias: [
    {
      canonicalViaLayer: 6,
      gdsCutLayer: 680,
      cutHalfDb: 95,
      cutMinSpaceDb: 190,
      lowerHalfXDb: 145,
      lowerHalfYDb: 105,
      upperHalfXDb: 105,
      upperHalfYDb: 145,
    },
    {
      canonicalViaLayer: 8,
      gdsCutLayer: 690,
      cutHalfDb: 95,
      cutMinSpaceDb: 190,
      lowerHalfXDb: 105,
      lowerHalfYDb: 145,
      upperHalfXDb: 145,
      upperHalfYDb: 105,
    },
    {
      canonicalViaLayer: 10,
      gdsCutLayer: 700,
      cutHalfDb: 95,
      cutMinSpaceDb: 190,
      lowerHalfXDb: 145,
      lowerHalfYDb: 105,
      upperHalfXDb: 105,
      upperHalfYDb: 145,
    },
    {
      canonicalViaLayer: 14,
      gdsCutLayer: 710,
      cutHalfDb: 210,
      cutMinSpaceDb: 420,
      lowerHalfXDb: 310,
      lowerHalfYDb: 310,
      upperHalfXDb: 310,
      upperHalfYDb: 310,
    },
  ],
};

/**
 * Derives a `PdkBeolRules` table for any foundry or cleanroom PDK, automatically computing
 * per-layer routing track strides from metal width + minimum spacing vs. site/track pitch.
 */
export function deriveBeolRulesFromPdk(
  pdkId: string,
  trackPitchDb: number,
  layerStack?: ReadonlyArray<{ name: string; gdsLayer: number; gdsDatatype: number }>,
): PdkBeolRules {
  const pitch = Math.max(100, Math.round(trackPitchDb));
  const preset =
    pdkId === "sky130A" || pdkId === "sky130A-sram"
      ? SKY130A_BEOL_RULES
      : pdkId === "gf180mcuD"
        ? GF180MCU_BEOL_RULES
        : pdkId === "ihp-sg13g2"
          ? IHP_SG13G2_BEOL_RULES
          : undefined;
  if (preset) {
    const metals = preset.metals.map((m) => ({
      ...m,
      trackStride: Math.max(1, Math.ceil((m.widthDb + m.minSpaceDb) / pitch)),
    })) as unknown as PdkBeolRules["metals"];
    return { ...preset, metals };
  }

  const w = Math.min(200, Math.round(pitch * 0.5));
  const sp = Math.max(100, pitch - w);
  const metalNames = ["met1", "met2", "met3", "met4", "met5"];
  const canonical = [5, 7, 9, 11, 13];
  const metals = canonical.map((cl, idx) => {
    const entry = layerStack?.find((l) => l.name.toLowerCase() === metalNames[idx]);
    const widthDb = idx === 4 ? w * 2 : w;
    const minSpaceDb = idx === 4 ? sp * 2 : sp;
    return {
      canonicalLayer: cl,
      gdsLayer: entry?.gdsLayer ?? cl,
      gdsDatatype: entry?.gdsDatatype ?? 0,
      widthDb,
      minSpaceDb,
      trackStride: Math.max(1, Math.ceil((widthDb + minSpaceDb) / pitch)),
      minAreaDb2: 0,
      minHoleAreaDb2: 0,
    };
  }) as unknown as PdkBeolRules["metals"];
  const viaHalf = Math.round(w * 0.5);
  const vias = [6, 8, 10, 14].map((vl, idx) => ({
    canonicalViaLayer: vl,
    gdsCutLayer: 680 + idx * 10,
    cutHalfDb: viaHalf,
    cutMinSpaceDb: w,
    lowerHalfXDb: viaHalf,
    lowerHalfYDb: viaHalf,
    upperHalfXDb: viaHalf,
    upperHalfYDb: viaHalf,
  })) as unknown as PdkBeolRules["vias"];

  return {
    pdkId,
    hasLocalInterconnectPins: false,
    blockM1PowerRails: false,
    metals,
    vias,
  };
}

function buildMinSpaceTable(rules: PdkBeolRules): Record<number, number> {
  const table: Record<number, number> = {};
  for (const m of rules.metals) table[m.gdsLayer] = m.minSpaceDb;
  for (const v of rules.vias) table[v.gdsCutLayer] = v.cutMinSpaceDb;
  return table;
}

// Sky130A BEOL minimum spacing table (nm) with +5 nm safety guard band on critical layers
export const SKY130_EXACT_MIN_SPACE_NM: Record<number, number> = buildMinSpaceTable(SKY130A_BEOL_RULES);

const LZ_TO_CLEANROOM_METAL = [5, 7, 9, 11, 13] as const;
const LZ_TO_CLEANROOM_VIA = [6, 8, 10, 14] as const;

function boxDistSq(
  ax0: number,
  ay0: number,
  ax1: number,
  ay1: number,
  bx0: number,
  by0: number,
  bx1: number,
  by1: number,
): number {
  const dx = Math.max(0, ax0 - bx1, bx0 - ax1);
  const dy = Math.max(0, ay0 - by1, by0 - ay1);
  return dx * dx + dy * dy;
}

/**
 * Spatial-hashed 2D bucket index per physical Sky130 layer supporting O(1) polygon queries,
 * fast insertion/removal of routed nets, and zero-allocation collision checks during A*.
 */
export class SpatialLayerIndex {
  public readonly bucketSize = 2000;
  private nextBoxId = 1;
  private readonly layers = new Map<number, Map<number, SpatialBox[]>>();
  private readonly seenStamp = new Int32Array(65536);
  private curStamp = 1;

  private ensureBucketMap(layer: number): Map<number, SpatialBox[]> {
    let m = this.layers.get(layer);
    if (!m) {
      m = new Map<number, SpatialBox[]>();
      this.layers.set(layer, m);
    }
    return m;
  }

  private bucketKey(bx: number, by: number): number {
    return ((bx + 16384) << 15) ^ (by + 16384);
  }

  public addBox(
    layer: number,
    netId: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    isSignalRoute = false,
  ): SpatialBox {
    const id = this.nextBoxId++;
    const box: SpatialBox = { id, layer, netId, x0, y0, x1, y1, isSignalRoute };
    const m = this.ensureBucketMap(layer);
    const bx0 = Math.floor(x0 / this.bucketSize);
    const bx1 = Math.floor(x1 / this.bucketSize);
    const by0 = Math.floor(y0 / this.bucketSize);
    const by1 = Math.floor(y1 / this.bucketSize);
    for (let bx = bx0; bx <= bx1; bx++) {
      for (let by = by0; by <= by1; by++) {
        const key = this.bucketKey(bx, by);
        let arr = m.get(key);
        if (!arr) {
          arr = [];
          m.set(key, arr);
        }
        arr.push(box);
      }
    }
    return box;
  }

  public removeBoxes(boxes: readonly SpatialBox[]): void {
    for (let bi = 0; bi < boxes.length; bi++) {
      const b = boxes[bi]!;
      const m = this.layers.get(b.layer);
      if (!m) continue;
      const bx0 = Math.floor(b.x0 / this.bucketSize);
      const bx1 = Math.floor(b.x1 / this.bucketSize);
      const by0 = Math.floor(b.y0 / this.bucketSize);
      const by1 = Math.floor(b.y1 / this.bucketSize);
      for (let bx = bx0; bx <= bx1; bx++) {
        for (let by = by0; by <= by1; by++) {
          const arr = m.get(this.bucketKey(bx, by));
          if (!arr) continue;
          for (let i = arr.length - 1; i >= 0; i--) {
            if (arr[i]!.id === b.id) {
              arr[i] = arr[arr.length - 1]!;
              arr.pop();
            }
          }
        }
      }
    }
  }

  public getAllBoxes(layer: number): SpatialBox[] {
    const m = this.layers.get(layer);
    if (!m) return [];
    const seen = new Set<number>();
    const out: SpatialBox[] = [];
    for (const arr of m.values()) {
      for (let i = 0; i < arr.length; i++) {
        const b = arr[i]!;
        if (!seen.has(b.id)) {
          seen.add(b.id);
          out.push(b);
        }
      }
    }
    return out;
  }

  /**
   * Checks a candidate rectangle on `layer` against all foreign-net geometries within `minSpace`.
   * Returns `{ shorts, spacings }` without allocating temporary objects on clean paths via tuple unpacking.
   */
  public countConflicts(
    layer: number,
    netId: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    minSpace: number,
  ): { shorts: number; spacings: number } {
    const m = this.layers.get(layer);
    if (!m || m.size === 0) return { shorts: 0, spacings: 0 };

    if (this.seenStamp.length <= this.nextBoxId) {
      // rare growth outside hot path
      const next = new Int32Array(Math.max(this.nextBoxId + 4096, this.seenStamp.length * 2));
      this.seenStamp.set(next.subarray(0, 0));
      (this as unknown as { seenStamp: Int32Array }).seenStamp = next;
    }
    this.curStamp += 1;
    if (this.curStamp >= 0x7ffffff0) {
      this.seenStamp.fill(0);
      this.curStamp = 1;
    }
    const stamp = this.curStamp;

    const minSq = minSpace * minSpace;
    const bx0 = Math.floor((x0 - minSpace) / this.bucketSize);
    const bx1 = Math.floor((x1 + minSpace) / this.bucketSize);
    const by0 = Math.floor((y0 - minSpace) / this.bucketSize);
    const by1 = Math.floor((y1 + minSpace) / this.bucketSize);

    let shorts = 0;
    let spacings = 0;
    for (let bx = bx0; bx <= bx1; bx++) {
      for (let by = by0; by <= by1; by++) {
        const arr = m.get(this.bucketKey(bx, by));
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const o = arr[i]!;
          if (o.netId === netId) continue;
          if (this.seenStamp[o.id] === stamp) continue;
          this.seenStamp[o.id] = stamp;

          const dx = x0 > o.x1 ? x0 - o.x1 : o.x0 > x1 ? o.x0 - x1 : 0;
          if (dx >= minSpace) continue;
          const dy = y0 > o.y1 ? y0 - o.y1 : o.y0 > y1 ? o.y0 - y1 : 0;
          if (dy >= minSpace) continue;
          if (dx === 0 && dy === 0) {
            shorts += 1;
          } else if (dx * dx + dy * dy < minSq) {
            spacings += 1;
          }
        }
      }
    }
    return { shorts, spacings };
  }

  /**
   * Packed zero-allocation fast-path returning `shorts * 1048576 + spacings` (or `0` when clean).
   */
  public checkBoxConflictPacked(
    layer: number,
    netId: number,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    minSpace: number,
    checkSameNetDistinct = false,
  ): number {
    const m = this.layers.get(layer);
    if (!m || m.size === 0) return 0;

    if (this.seenStamp.length <= this.nextBoxId) {
      const next = new Int32Array(Math.max(this.nextBoxId + 8192, this.seenStamp.length * 2));
      (this as unknown as { seenStamp: Int32Array }).seenStamp = next;
    }
    this.curStamp += 1;
    if (this.curStamp >= 0x7ffffff0) {
      this.seenStamp.fill(0);
      this.curStamp = 1;
    }
    const stamp = this.curStamp;

    const minSq = minSpace * minSpace;
    const bx0 = Math.floor((x0 - minSpace) / this.bucketSize);
    const bx1 = Math.floor((x1 + minSpace) / this.bucketSize);
    const by0 = Math.floor((y0 - minSpace) / this.bucketSize);
    const by1 = Math.floor((y1 + minSpace) / this.bucketSize);

    let shorts = 0;
    let spacings = 0;
    for (let bx = bx0; bx <= bx1; bx++) {
      for (let by = by0; by <= by1; by++) {
        const arr = m.get(this.bucketKey(bx, by));
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
          const o = arr[i]!;
          if (
            o.netId === netId &&
            (!checkSameNetDistinct || (o.x0 === x0 && o.y0 === y0 && o.x1 === x1 && o.y1 === y1))
          ) {
            continue;
          }
          if (this.seenStamp[o.id] === stamp) continue;
          this.seenStamp[o.id] = stamp;

          const dx = x0 > o.x1 ? x0 - o.x1 : o.x0 > x1 ? o.x0 - x1 : 0;
          if (dx >= minSpace) continue;
          const dy = y0 > o.y1 ? y0 - o.y1 : o.y0 > y1 ? o.y0 - y1 : 0;
          if (dy >= minSpace) continue;
          if (dx === 0 && dy === 0) {
            shorts += 1;
          } else if (dx * dx + dy * dy < minSq) {
            spacings += 1;
          }
        }
      }
    }
    return shorts * 1048576 + spacings;
  }
}

export interface BeolDrcViolationReport {
  totalShorts: number;
  totalSpacingViolations: number;
  byLayer: Record<number, { shorts: number; spacing: number }>;
  conflictingNetIds: Set<number>;
  netViolationScore: Map<number, number>;
  conflictPairs: Map<number, Map<number, number>>;
}

/**
 * Computes exact polygon spacing and overlap (short) violations across all Sky130 BEOL metal and via layers.
 */
export function detectExactBeolDrcViolations(
  index: SpatialLayerIndex,
  minSpaceTable: Record<number, number> = SKY130_EXACT_MIN_SPACE_NM,
): BeolDrcViolationReport {
  const byLayer: Record<number, { shorts: number; spacing: number }> = {};
  const conflictingNetIds = new Set<number>();
  const netViolationScore = new Map<number, number>();
  const conflictPairs = new Map<number, Map<number, number>>();
  const recordPairWeight = (na: number, nb: number, weight: number): void => {
    let ma = conflictPairs.get(na);
    if (!ma) {
      ma = new Map<number, number>();
      conflictPairs.set(na, ma);
    }
    ma.set(nb, (ma.get(nb) ?? 0) + weight);
    let mb = conflictPairs.get(nb);
    if (!mb) {
      mb = new Map<number, number>();
      conflictPairs.set(nb, mb);
    }
    mb.set(na, (mb.get(na) ?? 0) + weight);
  };
  let totalShorts = 0;
  let totalSpacingViolations = 0;
  const WASM_BEOL_DRC_BOX_THRESHOLD = 64;

  for (const [layerStr, minSpace] of Object.entries(minSpaceTable)) {
    const layer = Number(layerStr);
    const boxes = index.getAllBoxes(layer);
    if (boxes.length < 2) continue;

    const minSq = minSpace * minSpace;
    let layerShorts = 0;
    let layerSpacing = 0;
    const n = boxes.length;

    const recordViolation = (a: SpatialBox, b: SpatialBox, dSq: number): void => {
      const distinctNets = a.netId !== b.netId;
      const weight = dSq === 0 ? 1000 : 1;
      if (dSq === 0) {
        layerShorts += 1;
      } else {
        layerSpacing += 1;
      }
      if (a.isSignalRoute && a.netId > 0) {
        conflictingNetIds.add(a.netId);
        netViolationScore.set(a.netId, (netViolationScore.get(a.netId) ?? 0) + weight);
      }
      if (distinctNets && b.isSignalRoute && b.netId > 0) {
        conflictingNetIds.add(b.netId);
        netViolationScore.set(b.netId, (netViolationScore.get(b.netId) ?? 0) + weight);
      }
      if (distinctNets && a.isSignalRoute && b.isSignalRoute && a.netId > 0 && b.netId > 0) {
        recordPairWeight(a.netId, b.netId, weight);
      }
    };

    if (n >= WASM_BEOL_DRC_BOX_THRESHOLD && minSpace > 0) {
      const order = Array.from({ length: n }, (_, i) => i);
      order.sort((ia, ib) => boxes[ia]!.x0 - boxes[ib]!.x0);
      const packed = new Float64Array(n * 6);
      for (let i = 0; i < n; i++) {
        const b = boxes[order[i]!]!;
        const off = i * 6;
        packed[off] = b.x0;
        packed[off + 1] = b.y0;
        packed[off + 2] = b.x1;
        packed[off + 3] = b.y1;
        packed[off + 4] = b.netId;
        packed[off + 5] = layer;
      }
      const minSqArr = new Float64Array([minSq]);
      const maxPossiblePairs = Math.floor((n * (n - 1)) / 2);
      let pairCap = Math.min(maxPossiblePairs, Math.max(256, n * 4));
      let outPairs = new Int32Array(pairCap * 2);
      let pairCount = edaBeolDrcBoxScanWasm(packed, n, minSqArr, undefined, outPairs, pairCap);
      while (pairCount >= pairCap && pairCap < maxPossiblePairs) {
        pairCap = Math.min(maxPossiblePairs, pairCap * 4);
        outPairs = new Int32Array(pairCap * 2);
        pairCount = edaBeolDrcBoxScanWasm(packed, n, minSqArr, undefined, outPairs, pairCap);
      }
      const normalizedPairs: Array<{ lo: number; hi: number; a: SpatialBox; b: SpatialBox; dSq: number }> = [];
      for (let p = 0; p < pairCount; p++) {
        const origI = order[outPairs[p * 2]!]!;
        const origJ = order[outPairs[p * 2 + 1]!]!;
        const a = boxes[origI]!;
        const b = boxes[origJ]!;
        if (a.netId <= 0 && !a.isSignalRoute && b.netId <= 0 && !b.isSignalRoute) continue;
        const dSq = boxDistSq(a.x0, a.y0, a.x1, a.y1, b.x0, b.y0, b.x1, b.y1);
        if (dSq >= minSq) continue;
        const aStartsFirst =
          !(a.netId <= 0 && !a.isSignalRoute) && (origI < origJ || (b.netId <= 0 && !b.isSignalRoute));
        const firstIdx = aStartsFirst ? origI : origJ;
        const secondIdx = aStartsFirst ? origJ : origI;
        normalizedPairs.push({
          lo: firstIdx,
          hi: secondIdx,
          a: boxes[firstIdx]!,
          b: boxes[secondIdx]!,
          dSq,
        });
      }
      normalizedPairs.sort((p1, p2) => p1.lo - p2.lo || p1.hi - p2.hi);
      for (let p = 0; p < normalizedPairs.length; p++) {
        const item = normalizedPairs[p]!;
        recordViolation(item.a, item.b, item.dSq);
      }
    } else {
      const bucketSize = 2000;
      const grid = new Map<string, number[]>();
      for (let i = 0; i < n; i++) {
        const b = boxes[i]!;
        const bx0 = Math.floor(b.x0 / bucketSize);
        const bx1 = Math.floor(b.x1 / bucketSize);
        const by0 = Math.floor(b.y0 / bucketSize);
        const by1 = Math.floor(b.y1 / bucketSize);
        for (let bx = bx0; bx <= bx1; bx++) {
          for (let by = by0; by <= by1; by++) {
            const k = `${bx},${by}`;
            let arr = grid.get(k);
            if (!arr) {
              arr = [];
              grid.set(k, arr);
            }
            arr.push(i);
          }
        }
      }

      const seenPairs = new Set<number>();

      for (let i = 0; i < n; i++) {
        const a = boxes[i]!;
        if (a.netId <= 0 && !a.isSignalRoute) continue; // static-to-static cell obstacles are skipped
        const bx0 = Math.floor((a.x0 - minSpace) / bucketSize);
        const bx1 = Math.floor((a.x1 + minSpace) / bucketSize);
        const by0 = Math.floor((a.y0 - minSpace) / bucketSize);
        const by1 = Math.floor((a.y1 + minSpace) / bucketSize);

        for (let bx = bx0; bx <= bx1; bx++) {
          for (let by = by0; by <= by1; by++) {
            const arr = grid.get(`${bx},${by}`);
            if (!arr) continue;
            for (let k = 0; k < arr.length; k++) {
              const j = arr[k]!;
              const b = boxes[j]!;
              if (
                a.netId === b.netId &&
                (layer !== 710 || (a.x0 === b.x0 && a.y0 === b.y0 && a.x1 === b.x1 && a.y1 === b.y1))
              ) {
                continue;
              }
              // Skip m1 static-to-static rail/interior obstacles
              if (a.netId < 0 && b.netId < 0) continue;
              // Skip static PDN M1 rail vs pinAccess M1 only if unrelated; check all signal route boxes strictly
              const lo = i < j ? i : j;
              const hi = i < j ? j : i;
              const pairKey = lo * n + hi;
              if (seenPairs.has(pairKey)) continue;

              const dSq = boxDistSq(a.x0, a.y0, a.x1, a.y1, b.x0, b.y0, b.x1, b.y1);
              if (dSq >= minSq) continue;
              seenPairs.add(pairKey);
              recordViolation(a, b, dSq);
            }
          }
        }
      }
    }

    if (layerShorts > 0 || layerSpacing > 0) {
      byLayer[layer] = { shorts: layerShorts, spacing: layerSpacing };
      totalShorts += layerShorts;
      totalSpacingViolations += layerSpacing;
    }
  }

  return { totalShorts, totalSpacingViolations, byLayer, conflictingNetIds, netViolationScore, conflictPairs };
}

class DetailedMinHeap {
  private ids: Int32Array;
  private fScores: Float64Array;
  public length = 0;

  constructor(cap = 4096) {
    this.ids = new Int32Array(cap);
    this.fScores = new Float64Array(cap);
  }

  public clear(): void {
    this.length = 0;
  }

  public push(id: number, f: number): void {
    if (this.length >= this.ids.length) {
      const nextCap = this.ids.length * 2;
      const ni = new Int32Array(nextCap);
      ni.set(this.ids);
      this.ids = ni;
      const nf = new Float64Array(nextCap);
      nf.set(this.fScores);
      this.fScores = nf;
    }
    let idx = this.length++;
    this.ids[idx] = id;
    this.fScores[idx] = f;
    while (idx > 0) {
      const p = (idx - 1) >> 1;
      if (this.fScores[p]! <= f) break;
      this.ids[idx] = this.ids[p]!;
      this.fScores[idx] = this.fScores[p]!;
      this.ids[p] = id;
      this.fScores[p] = f;
      idx = p;
    }
  }

  public popId(): number {
    const top = this.ids[0]!;
    const last = --this.length;
    if (last > 0) {
      const lastId = this.ids[last]!;
      const lastF = this.fScores[last]!;
      let idx = 0;
      const half = last >> 1;
      while (idx < half) {
        let c = (idx << 1) + 1;
        const r = c + 1;
        if (r < last && this.fScores[r]! < this.fScores[c]!) c = r;
        if (lastF <= this.fScores[c]!) break;
        this.ids[idx] = this.ids[c]!;
        this.fScores[idx] = this.fScores[c]!;
        idx = c;
      }
      this.ids[idx] = lastId;
      this.fScores[idx] = lastF;
    }
    return top;
  }
}

export interface DetailedRouteLegalizerOptions {
  trackPitchDb: number;
  maxTimeMs?: number | undefined;
  sky130PinAccess?: ReadonlyMap<string, Sky130PinAccessEntry> | undefined;
  padlessMacro?: boolean | undefined;
  beolRules?: PdkBeolRules | undefined;
  checkCancelled?: (() => void) | undefined;
}

export interface DetailedRouteLegalizeResult {
  wires: DetailedWireSegment[];
  vias: DetailedVia[];
  wirelengthUm: number;
  remainingBeolShorts: number;
  remainingBeolSpacings: number;
  reroutedNets: number;
}

function wireSegmentToBox(
  w: DetailedWireSegment,
  p0: { x: number; y: number },
  p1: { x: number; y: number },
  canonToGdsMetal: Readonly<Record<number, number>>,
): {
  layer: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
} {
  const layer = canonToGdsMetal[w.layer] ?? w.layer;
  const hw = Math.round(w.widthDb * 0.5);
  return {
    layer,
    x0: Math.min(p0.x, p1.x) - hw,
    y0: Math.min(p0.y, p1.y) - hw,
    x1: Math.max(p0.x, p1.x) + hw,
    y1: Math.max(p0.y, p1.y) + hw,
  };
}

function viaRuleIndex(viaLayer: number): number {
  return viaLayer === 6 ? 0 : viaLayer === 8 ? 1 : viaLayer === 10 ? 2 : 3;
}

function addViaToIndex(
  index: SpatialLayerIndex,
  rules: PdkBeolRules,
  viaLayer: number,
  xDb: number,
  yDb: number,
  netId: number,
  isSignalRoute: boolean,
  outBoxes?: SpatialBox[],
): void {
  const vi = viaRuleIndex(viaLayer);
  const vr = rules.vias[vi]!;
  const loMetal = rules.metals[vi]!.gdsLayer;
  const hiMetal = rules.metals[vi + 1]!.gdsLayer;
  const push = (layer: number, hx: number, hy: number) => {
    const bx = index.addBox(layer, netId, xDb - hx, yDb - hy, xDb + hx, yDb + hy, isSignalRoute);
    if (outBoxes) outBoxes.push(bx);
  };
  push(vr.gdsCutLayer, vr.cutHalfDb, vr.cutHalfDb);
  push(loMetal, vr.lowerHalfXDb, vr.lowerHalfYDb);
  push(hiMetal, vr.upperHalfXDb, vr.upperHalfYDb);
}

function checkViaConflictPacked(
  index: SpatialLayerIndex,
  rules: PdkBeolRules,
  viaLayer: number,
  xDb: number,
  yDb: number,
  netId: number,
): number {
  const vi = viaRuleIndex(viaLayer);
  const vr = rules.vias[vi]!;
  const loM = rules.metals[vi]!;
  const hiM = rules.metals[vi + 1]!;
  return (
    index.checkBoxConflictPacked(
      vr.gdsCutLayer,
      netId,
      xDb - vr.cutHalfDb,
      yDb - vr.cutHalfDb,
      xDb + vr.cutHalfDb,
      yDb + vr.cutHalfDb,
      vr.cutMinSpaceDb,
      viaLayer === 14,
    ) +
    index.checkBoxConflictPacked(
      loM.gdsLayer,
      netId,
      xDb - vr.lowerHalfXDb,
      yDb - vr.lowerHalfYDb,
      xDb + vr.lowerHalfXDb,
      yDb + vr.lowerHalfYDb,
      loM.minSpaceDb,
    ) +
    index.checkBoxConflictPacked(
      hiM.gdsLayer,
      netId,
      xDb - vr.upperHalfXDb,
      yDb - vr.upperHalfYDb,
      xDb + vr.upperHalfXDb,
      yDb + vr.upperHalfYDb,
      hiM.minSpaceDb,
    )
  );
}

/**
 * Polygon-exact detailed router & DRC legalizer over `SpatialLayerIndex`.
 * Identifies every signal net with exact BEOL shorts or spacing violations, rips them up cleanly
 * from the polygon spatial index, and reroutes them via polygon-checked 3D A* enforcing zero
 * spacing violations & zero shorts whenever a legal path exists.
 */
export function legalizeBeolDetailedRouting(
  placement: PlacementResult,
  wiresIn: readonly DetailedWireSegment[],
  viasIn: readonly DetailedVia[],
  options: DetailedRouteLegalizerOptions,
): DetailedRouteLegalizeResult {
  const tStart = performance.now();
  const rules = options.beolRules ?? SKY130A_BEOL_RULES;
  const minSpaceTable = buildMinSpaceTable(rules);
  const canonToGdsMetal: Record<number, number> = {
    5: rules.metals[0].gdsLayer,
    7: rules.metals[1].gdsLayer,
    9: rules.metals[2].gdsLayer,
    11: rules.metals[3].gdsLayer,
    13: rules.metals[4].gdsLayer,
  };
  const m1GdsLayer = rules.metals[0].gdsLayer;
  const m2GdsLayer = rules.metals[1].gdsLayer;
  const m3GdsLayer = rules.metals[2].gdsLayer;
  const m4GdsLayer = rules.metals[3].gdsLayer;
  const trackPitchDb = Math.max(100, Math.round(options.trackPitchDb));
  const maxGx = Math.max(4, Math.ceil(placement.dieWidthDb / trackPitchDb) + 2);
  const maxGy = Math.max(4, Math.ceil(placement.dieHeightDb / trackPitchDb) + 2);
  const strideX = maxGx + 1;
  const strideY = maxGy + 1;
  const planeSize = strideX * strideY;
  const numLayers = 5;
  const gridSize = planeSize * numLayers;
  const snap = (c: number) => Math.round(c / trackPitchDb);
  const clampGx = (gx: number) => (gx < 0 ? 0 : gx > maxGx ? maxGx : gx);
  const clampGy = (gy: number) => (gy < 0 ? 0 : gy > maxGy ? maxGy : gy);
  const m3PitchYDb = rules.metals[2].nativePitchDb ?? trackPitchDb;
  const m4PitchXDb = rules.metals[3].nativePitchDb ?? trackPitchDb;
  const useNativeM3Pitch = m3PitchYDb > trackPitchDb;
  const useNativeM4Pitch = m4PitchXDb > trackPitchDb;
  const useNativeBeolPitches = useNativeM3Pitch || useNativeM4Pitch;
  const maxGxM4 = useNativeM4Pitch ? Math.max(4, Math.ceil(placement.dieWidthDb / m4PitchXDb) + 1) : maxGx;
  const maxGyM3 = useNativeM3Pitch ? Math.max(4, Math.ceil(placement.dieHeightDb / m3PitchYDb) + 1) : maxGy;
  const clampGxM4 = (gx: number) => (gx < 0 ? 0 : gx > maxGxM4 ? maxGxM4 : gx);
  const clampGyM3 = (gy: number) => (gy < 0 ? 0 : gy > maxGyM3 ? maxGyM3 : gy);
  const layerXToDb = (lz: number, gx: number): number =>
    gx * (lz === 3 && useNativeM4Pitch ? m4PitchXDb : trackPitchDb);
  const layerYToDb = (lz: number, gy: number): number =>
    gy * (lz === 2 && useNativeM3Pitch ? m3PitchYDb : trackPitchDb);
  const snapGxFor = (x: number, lz: number): number =>
    lz === 3 && useNativeM4Pitch ? clampGxM4(Math.round(x / m4PitchXDb)) : clampGx(snap(x));
  const snapGyFor = (y: number, lz: number): number =>
    lz === 2 && useNativeM3Pitch ? clampGyM3(Math.round(y / m3PitchYDb)) : clampGy(snap(y));
  const m2GyToM3 = (gyM2: number): number =>
    useNativeM3Pitch ? clampGyM3(Math.round((gyM2 * trackPitchDb) / m3PitchYDb)) : gyM2;
  const m3GyToM2 = (gyM3: number): number =>
    useNativeM3Pitch ? clampGy(Math.round((gyM3 * m3PitchYDb) / trackPitchDb)) : gyM3;
  const m3GxToM4 = (gxM3: number): number =>
    useNativeM4Pitch ? clampGxM4(Math.round((gxM3 * trackPitchDb) / m4PitchXDb)) : gxM3;
  const m4GxToM3 = (gxM4: number): number =>
    useNativeM4Pitch ? clampGx(Math.round((gxM4 * m4PitchXDb) / trackPitchDb)) : gxM4;
  const m4GxToM5 = (gxM4: number): number =>
    useNativeM4Pitch ? clampGx(Math.round((gxM4 * m4PitchXDb) / trackPitchDb)) : gxM4;
  const m5GxToM4 = (gxM5: number): number =>
    useNativeM4Pitch ? clampGxM4(Math.round((gxM5 * trackPitchDb) / m4PitchXDb)) : gxM5;

  const index = new SpatialLayerIndex();
  const rowH = placement.rowHeightDb ?? 2720;

  // Assign stable numeric net IDs (clockNet = 0 -> fixed, signal nets >= 1)
  const netToId = new Map<string, number>();
  const idToNet: string[] = [];
  const clockNet = placement.netlist.clockNet;
  if (clockNet) netToId.set(clockNet, 0);
  const getNetId = (net: string): number => {
    const existing = netToId.get(net);
    if (existing !== undefined) return existing;
    const id = idToNet.length + 1;
    idToNet.push(net);
    netToId.set(net, id);
    return id;
  };

  // 1. Seed static obstacles: cell power rails + interior M1 + PDN M4 straps + PDN vias
  const coreX0 = placement.coreX0Db;
  const coreX1 = coreX0 + placement.coreWidthDb;
  if (rules.blockM1PowerRails) {
    for (let r = 0; r <= placement.numRows; r++) {
      const ry = placement.coreY0Db + r * rowH;
      index.addBox(m1GdsLayer, -1, coreX0 - 160, ry - 240, coreX1 + 160, ry + 240, false);
    }
  }

  if (rules.hasLocalInterconnectPins) {
    const m1InteriorCache = new Map<string, Array<{ x0: number; y0: number; x1: number; y1: number }>>();
    for (const cell of placement.cells) {
      let boxes = m1InteriorCache.get(cell.macro.name);
      if (!boxes) {
        boxes = getCellInteriorM1Boxes(cell.macro.name, cell.macro.structure.elements, rowH);
        m1InteriorCache.set(cell.macro.name, boxes);
      }
      const resetNet =
        cell.macro.name === "sky130_fd_sc_hd__dfrtp_1" ? (cell.inputs["RESET_B"] ?? cell.inputs["RST"]) : undefined;
      const resetEntry = resetNet
        ? (options.sky130PinAccess?.get(`${cell.id}:RESET_B`) ?? options.sky130PinAccess?.get(`${cell.id}:RST`))
        : undefined;
      const resetNid = resetNet ? getNetId(resetNet) : -1;
      for (const b of boxes) {
        const wx0 = cell.xDb + b.x0;
        const wx1 = cell.xDb + b.x1;
        const wy0 = cell.reflectX ? cell.yDb - b.y1 : cell.yDb + b.y0;
        const wy1 = cell.reflectX ? cell.yDb - b.y0 : cell.yDb + b.y1;
        const isOwnResetM1 =
          resetEntry !== undefined &&
          resetNid > 0 &&
          resetEntry.mconXDb >= wx0 - 160 &&
          resetEntry.mconXDb <= wx1 + 160 &&
          resetEntry.mconYDb >= wy0 - 180 &&
          resetEntry.mconYDb <= wy1 + 180;
        index.addBox(m1GdsLayer, isOwnResetM1 ? resetNid : -1, wx0, wy0, wx1, wy1, false);
      }
    }
  }

  if (rules.hasLocalInterconnectPins || placement.cells.length > 0) {
    const isSky130Pdn = rules.hasLocalInterconnectPins;
    const numStraps = Math.max(2, Math.floor(placement.coreWidthDb / 24000) + 1);
    const m4StrapPitch = useNativeM4Pitch ? m4PitchXDb : trackPitchDb * Math.max(1, rules.metals[3].trackStride);
    const strapInset = isSky130Pdn ? m4StrapPitch : 0;
    const minStrapX = Math.ceil((coreX0 + strapInset) / m4StrapPitch) * m4StrapPitch;
    const maxStrapX = Math.max(minStrapX, Math.floor((coreX1 - strapInset) / m4StrapPitch) * m4StrapPitch);
    const pdnY0 = placement.coreY0Db - (isSky130Pdn ? 600 : 0);
    const pdnY1 = placement.coreY0Db + placement.coreHeightDb + (isSky130Pdn ? 600 : 0);
    for (let s = 0; s < numStraps; s++) {
      const rawSx = Math.round(coreX0 + (s / Math.max(1, numStraps - 1)) * placement.coreWidthDb);
      const sx = Math.max(minStrapX, Math.min(maxStrapX, Math.round(rawSx / m4StrapPitch) * m4StrapPitch));
      index.addBox(m4GdsLayer, -1, sx - 200, pdnY0, sx + 200, pdnY1, false);
      if (!isSky130Pdn) continue;
      for (let r = 0; r <= placement.numRows; r++) {
        if (r % 2 !== s % 2) continue;
        const ry = placement.coreY0Db + r * rowH;
        addViaToIndex(index, rules, 6, sx, ry, -1, false);
        addViaToIndex(index, rules, 8, sx, ry, -1, false);
        index.addBox(m3GdsLayer, -1, sx - 200, ry - 310, sx + 200, ry + 310, false);
        addViaToIndex(index, rules, 10, sx, ry, -1, false);
      }
    }
  }

  // Seed M2 pin access pads for all placed signal & clock pins as fixed anchors (same-net shapes don't conflict)
  const netEndpoints = new Map<number, Array<{ gx: number; gy: number; lz: number }>>();
  const netEpSet = new Map<number, Set<number>>();
  const addEp = (netId: number, gx: number, gy: number, lz: number) => {
    if (netId <= 0) return;
    let s = netEpSet.get(netId);
    if (!s) {
      s = new Set<number>();
      netEpSet.set(netId, s);
    }
    const key = lz * planeSize + gy * strideX + gx;
    if (s.has(key)) return;
    s.add(key);
    let arr = netEndpoints.get(netId);
    if (!arr) {
      arr = [];
      netEndpoints.set(netId, arr);
    }
    arr.push({ gx, gy, lz });
  };

  if (options.sky130PinAccess) {
    for (const entry of options.sky130PinAccess.values()) {
      const nid = getNetId(entry.net);
      if (entry.skipMcon) {
        addEp(nid, clampGx(snap(entry.viaXDb)), clampGy(snap(entry.viaYDb)), 0);
      } else {
        addViaToIndex(index, rules, 6, entry.viaXDb, entry.viaYDb, nid, false);
        addEp(nid, entry.gx, entry.gy, 1);
      }
    }
  } else if (!rules.hasLocalInterconnectPins && placement.cells.length > 0) {
    for (const cell of placement.cells) {
      const addCellPins = (pinRecord: Readonly<Record<string, string>>) => {
        for (const pin in pinRecord) {
          const net = pinRecord[pin]!;
          const nid = getNetId(net);
          const pos = getPlacedPinPosition(cell, pin);
          const lz = pos.layer === 5 ? 0 : pos.layer === 7 ? 1 : pos.layer === 9 ? 2 : pos.layer === 11 ? 3 : 4;
          const gx = snapGxFor(pos.xDb, lz);
          const gy = snapGyFor(pos.yDb, lz);
          const px = layerXToDb(lz, gx);
          const py = layerYToDb(lz, gy);
          const metalRule = rules.metals[lz]!;
          const hw = Math.round(metalRule.widthDb * 0.5);
          index.addBox(metalRule.gdsLayer, nid, px - hw, py - hw, px + hw, py + hw, false);
          addEp(nid, gx, gy, lz);
        }
      };
      addCellPins(cell.inputs);
      addCellPins(cell.outputs);
    }
  }
  const ioLz = options.padlessMacro ? 1 : 2;
  for (const io of placement.ioPins) {
    const nid = getNetId(io.name);
    if (options.padlessMacro) {
      const ioMetal = rules.metals[ioLz]!;
      const ioHw = Math.round(ioMetal.widthDb * 0.5);
      const ix = options.sky130PinAccess ? io.xDb : layerXToDb(ioLz, snapGxFor(io.xDb, ioLz));
      const iy = options.sky130PinAccess ? io.yDb : layerYToDb(ioLz, snapGyFor(io.yDb, ioLz));
      if (options.sky130PinAccess) {
        index.addBox(m2GdsLayer, nid, io.xDb - 135, io.yDb - 160, io.xDb + 135, io.yDb + 160, false);
      } else {
        index.addBox(ioMetal.gdsLayer, nid, ix - ioHw, iy - ioHw, ix + ioHw, iy + ioHw, false);
      }
    }
    addEp(nid, snapGxFor(io.xDb, ioLz), snapGyFor(io.yDb, ioLz), ioLz);
  }

  // Group initial wires and vias by net
  const fixedWires: DetailedWireSegment[] = [];
  const fixedVias: DetailedVia[] = [];
  const netWires = new Map<number, DetailedWireSegment[]>();
  const netVias = new Map<number, DetailedVia[]>();
  const netBoxes = new Map<number, SpatialBox[]>();

  const freezeM1AndVia1 = rules.hasLocalInterconnectPins || options.sky130PinAccess !== undefined;

  // Preserve IO tap wires and (for Sky130 li1-pin flows) M1 pin-escape wires as fixed per-net infrastructure
  for (let wi = 0; wi < wiresIn.length; wi++) {
    const w = wiresIn[wi]!;
    const nid = getNetId(w.net);
    const isFixed =
      w.isClock ||
      nid === 0 ||
      (freezeM1AndVia1 && w.layer === 5) ||
      (w.layer === 7 &&
        options.sky130PinAccess !== undefined &&
        w.points.length >= 2 &&
        (w.points[0]!.x % trackPitchDb !== 0 || w.points[0]!.y % trackPitchDb !== 0));
    if (isFixed) {
      fixedWires.push(w);
      for (let i = 1; i < w.points.length; i++) {
        const bx = wireSegmentToBox(w, w.points[i - 1]!, w.points[i]!, canonToGdsMetal);
        index.addBox(bx.layer, nid, bx.x0, bx.y0, bx.x1, bx.y1, false);
      }
      continue;
    }
    let arr = netWires.get(nid);
    if (!arr) {
      arr = [];
      netWires.set(nid, arr);
    }
    arr.push(w);
    let bArr = netBoxes.get(nid);
    if (!bArr) {
      bArr = [];
      netBoxes.set(nid, bArr);
    }
    for (let i = 1; i < w.points.length; i++) {
      const bx = wireSegmentToBox(w, w.points[i - 1]!, w.points[i]!, canonToGdsMetal);
      bArr.push(index.addBox(bx.layer, nid, bx.x0, bx.y0, bx.x1, bx.y1, true));
    }
  }

  for (let vi = 0; vi < viasIn.length; vi++) {
    const v = viasIn[vi]!;
    const nid = getNetId(v.net);
    const isFixedPinVia =
      nid === 0 ||
      (freezeM1AndVia1 && v.viaLayer === 6) ||
      (v.viaLayer === 8 &&
        placement.ioPins.some(
          (io) => io.name === v.net && io.xDb === v.xDb && io.yDb === v.yDb && !options.padlessMacro,
        ));
    if (isFixedPinVia) {
      fixedVias.push(v);
      addViaToIndex(index, rules, v.viaLayer, v.xDb, v.yDb, nid, false);
      continue;
    }
    let arr = netVias.get(nid);
    if (!arr) {
      arr = [];
      netVias.set(nid, arr);
    }
    arr.push(v);
    let bArr = netBoxes.get(nid);
    if (!bArr) {
      bArr = [];
      netBoxes.set(nid, bArr);
    }
    addViaToIndex(index, rules, v.viaLayer, v.xDb, v.yDb, nid, true, bArr);
  }

  // Fallback endpoints from initial signal wires if `sky130PinAccess` wasn't supplied and net lacks placement pins
  if (!options.sky130PinAccess) {
    for (const [nid, ws] of netWires) {
      if ((netEndpoints.get(nid)?.length ?? 0) >= 2) continue;
      for (const w of ws) {
        const lz = w.layer === 5 ? 0 : w.layer === 7 ? 1 : w.layer === 9 ? 2 : w.layer === 11 ? 3 : 4;
        for (const pt of w.points) {
          addEp(nid, snapGxFor(pt.x, lz), snapGyFor(pt.y, lz), lz);
        }
      }
    }
  }

  let report = detectExactBeolDrcViolations(index, minSpaceTable);
  const initialTotal = report.totalShorts * 1000 + report.totalSpacingViolations;
  if (initialTotal === 0) {
    let wl = 0;
    for (const w of wiresIn) {
      for (let i = 1; i < w.points.length; i++) {
        wl += Math.abs(w.points[i]!.x - w.points[i - 1]!.x) + Math.abs(w.points[i]!.y - w.points[i - 1]!.y);
      }
    }
    return {
      wires: [...wiresIn],
      vias: [...viasIn],
      wirelengthUm: Number((wl * 1e-3).toFixed(2)),
      remainingBeolShorts: 0,
      remainingBeolSpacings: 0,
      reroutedNets: 0,
    };
  }

  const isCi = typeof process !== "undefined" && Boolean(process.env?.["CI"]);
  const maxTimeMs = options.maxTimeMs ?? (isCi ? 60000 : idToNet.length > 1500 ? 24000 : 20000);
  const deadline = tStart + maxTimeMs;

  // Shared A* scratch arrays for polygon-exact rerouting
  const vStamp = new Int32Array(gridSize);
  const gArr = new Float64Array(gridSize);
  const pArr = new Int32Array(gridSize);
  const heap = new DetailedMinHeap(4096);
  let searchGen = 1;

  const evalPathCost = (
    nid: number,
    a: { gx: number; gy: number; lz: number },
    b: { gx: number; gy: number; lz: number },
    allowSpacings: boolean,
    allowShorts: boolean,
    boxMargin: number,
    maxExpansions: number,
  ): {
    ok: boolean;
    wires: DetailedWireSegment[];
    vias: DetailedVia[];
    boxes: SpatialBox[];
    shorts: number;
    spacings: number;
  } | null => {
    const netName = idToNet[nid - 1]!;
    if (a.gx === b.gx && a.gy === b.gy && a.lz === b.lz) {
      return { ok: true, wires: [], vias: [], boxes: [], shorts: 0, spacings: 0 };
    }

    const srcX = layerXToDb(a.lz, a.gx);
    const srcY = layerYToDb(a.lz, a.gy);
    const dstX = layerXToDb(b.lz, b.gx);
    const dstY = layerYToDb(b.lz, b.gy);
    const marginDb = boxMargin * trackPitchDb;
    const minXDb = Math.max(0, Math.min(srcX, dstX) - marginDb);
    const maxXDb = Math.min(maxGx * trackPitchDb, Math.max(srcX, dstX) + marginDb);
    const minYDb = Math.max(0, Math.min(srcY, dstY) - marginDb);
    const maxYDb = Math.min(maxGy * trackPitchDb, Math.max(srcY, dstY) + marginDb);
    const minBx = clampGx(Math.floor(minXDb / trackPitchDb));
    const maxBx = clampGx(Math.ceil(maxXDb / trackPitchDb));
    const minBy = clampGy(Math.floor(minYDb / trackPitchDb));
    const maxBy = clampGy(Math.ceil(maxYDb / trackPitchDb));

    searchGen += 2;
    if (searchGen >= 0x7ffffff0) {
      vStamp.fill(0);
      searchGen = 1;
    }
    const openGen = searchGen;
    const closedGen = openGen + 1;
    heap.clear();

    const startIdx = a.lz * planeSize + a.gy * strideX + a.gx;
    const goalIdx = b.lz * planeSize + b.gy * strideX + b.gx;
    vStamp[startIdx] = openGen;
    gArr[startIdx] = 0;
    pArr[startIdx] = -1;
    const manhattan = (Math.abs(dstX - srcX) + Math.abs(dstY - srcY)) / trackPitchDb;
    heap.push(startIdx, manhattan * 1.6 + Math.abs(b.lz - a.lz) * 2.5);

    let foundIdx = -1;
    let expansions = 0;
    const minLz = rules.blockM1PowerRails ? 1 : 0;
    const m3Stride = Math.max(1, rules.metals[2].trackStride);
    const m4Stride = Math.max(1, rules.metals[3].trackStride);
    const topMetalStride = Math.max(1, rules.metals[4].trackStride);

    const buildTransition = (
      fromLz: number,
      fromGx: number,
      fromGy: number,
      toLz: number,
    ): {
      nbGx: number;
      nbGy: number;
      vLayer: number;
      vxDb: number;
      vyDb: number;
      stubs: Array<{ lz: number; p0: { x: number; y: number }; p1: { x: number; y: number } }>;
    } => {
      const up = toLz > fromLz;
      const nbGx = up
        ? fromLz === 2
          ? m3GxToM4(fromGx)
          : fromLz === 3
            ? m4GxToM5(fromGx)
            : fromGx
        : fromLz === 3
          ? m4GxToM3(fromGx)
          : fromLz === 4
            ? m5GxToM4(fromGx)
            : fromGx;
      const nbGy = up
        ? fromLz === 1
          ? m2GyToM3(fromGy)
          : fromLz === 2
            ? m3GyToM2(fromGy)
            : fromGy
        : fromLz === 2
          ? m3GyToM2(fromGy)
          : fromLz === 3
            ? m2GyToM3(fromGy)
            : fromGy;
      const loLz = up ? fromLz : toLz;
      const vLayer = LZ_TO_CLEANROOM_VIA[loLz]!;
      const mLoGx = up ? fromGx : nbGx;
      const mLoGy = up ? fromGy : nbGy;
      const mHiGx = up ? nbGx : fromGx;
      const mHiGy = up ? nbGy : fromGy;
      const stubs: Array<{ lz: number; p0: { x: number; y: number }; p1: { x: number; y: number } }> = [];
      let vxDb: number;
      let vyDb: number;
      if (!useNativeBeolPitches || loLz === 0) {
        vxDb = layerXToDb(fromLz, fromGx);
        vyDb = layerYToDb(fromLz, fromGy);
      } else if (loLz === 1) {
        vxDb = layerXToDb(2, mHiGx);
        vyDb = layerYToDb(2, mHiGy);
        const m2YDb = layerYToDb(1, mLoGy);
        if (m2YDb !== vyDb) {
          stubs.push({ lz: 1, p0: { x: vxDb, y: m2YDb }, p1: { x: vxDb, y: vyDb } });
        }
      } else if (loLz === 2) {
        vxDb = layerXToDb(3, mHiGx);
        vyDb = layerYToDb(2, mLoGy);
        const m3XDb = layerXToDb(2, mLoGx);
        const m4YDb = layerYToDb(3, mHiGy);
        if (m3XDb !== vxDb) {
          stubs.push({ lz: 2, p0: { x: m3XDb, y: vyDb }, p1: { x: vxDb, y: vyDb } });
        }
        if (m4YDb !== vyDb) {
          stubs.push({ lz: 3, p0: { x: vxDb, y: vyDb }, p1: { x: vxDb, y: m4YDb } });
        }
      } else {
        vxDb = layerXToDb(3, mLoGx);
        vyDb = layerYToDb(4, mHiGy);
        const m5XDb = layerXToDb(4, mHiGx);
        if (m5XDb !== vxDb) {
          stubs.push({ lz: 4, p0: { x: vxDb, y: vyDb }, p1: { x: m5XDb, y: vyDb } });
        }
      }
      return { nbGx, nbGy, vLayer, vxDb, vyDb, stubs };
    };

    while (heap.length > 0 && expansions < maxExpansions) {
      const cur = heap.popId();
      if (vStamp[cur] === closedGen) continue;
      vStamp[cur] = closedGen;
      expansions += 1;

      if (cur === goalIdx) {
        foundIdx = cur;
        break;
      }

      const currLz = (cur / planeSize) | 0;
      const rem = cur - currLz * planeSize;
      const currGy = (rem / strideX) | 0;
      const currGx = rem - currGy * strideX;
      const currG = gArr[cur]!;
      const metalRule = rules.metals[currLz]!;
      const gdsLayer = metalRule.gdsLayer;
      const hw = Math.round(metalRule.widthDb * 0.5);
      const minSp = metalRule.minSpaceDb;

      const currX = layerXToDb(currLz, currGx);
      const currY = layerYToDb(currLz, currGy);
      const stepXDb = currLz === 3 && useNativeM4Pitch ? m4PitchXDb : trackPitchDb;
      const stepYDb = currLz === 2 && useNativeM3Pitch ? m3PitchYDb : trackPitchDb;
      const minCurBx = currLz === 3 && useNativeM4Pitch ? clampGxM4(Math.floor(minXDb / m4PitchXDb)) : minBx;
      const maxCurBx = currLz === 3 && useNativeM4Pitch ? clampGxM4(Math.ceil(maxXDb / m4PitchXDb)) : maxBx;
      const minCurBy = currLz === 2 && useNativeM3Pitch ? clampGyM3(Math.floor(minYDb / m3PitchYDb)) : minBy;
      const maxCurBy = currLz === 2 && useNativeM3Pitch ? clampGyM3(Math.ceil(maxYDb / m3PitchYDb)) : maxBy;

      const horizCost =
        (currLz === 2 ? 1.0 : currLz === 4 ? 0.9 : currLz === 1 ? 3.2 : 9.0) +
        (currLz === 2 && !useNativeM3Pitch && m3Stride > 1 && currGy % m3Stride !== 0 ? 6 : 0);
      const vertCost =
        (currLz === 3 ? 1.0 : currLz === 1 ? 2.0 : currLz === 4 ? 14.0 : 9.0) +
        (currLz === 3 && !useNativeM4Pitch && m4Stride > 1 && currGx % m4Stride !== 0 ? 6 : 0);

      const tryStep = (
        nbIdx: number,
        nx: number,
        ny: number,
        x0: number,
        y0: number,
        x1: number,
        y1: number,
        stepBase: number,
      ) => {
        if (vStamp[nbIdx] === closedGen) return;
        const packed = index.checkBoxConflictPacked(gdsLayer, nid, x0, y0, x1, y1, minSp);
        const sh = (packed / 1048576) | 0;
        const sp = packed - sh * 1048576;
        if (sh > 0 && !allowShorts) return;
        if (sp > 0 && !allowSpacings) return;
        const nextG = currG + stepBase + sh * 12000 + sp * 350;
        if (vStamp[nbIdx] !== openGen || nextG < gArr[nbIdx]!) {
          vStamp[nbIdx] = openGen;
          gArr[nbIdx] = nextG;
          pArr[nbIdx] = cur;
          const h =
            ((Math.abs(dstX - layerXToDb(currLz, nx)) + Math.abs(dstY - layerYToDb(currLz, ny))) / trackPitchDb) * 1.6 +
            Math.abs(b.lz - currLz) * 2.5;
          heap.push(nbIdx, nextG + h);
        }
      };

      if (currGx + 1 <= maxCurBx) {
        tryStep(cur + 1, currGx + 1, currGy, currX - hw, currY - hw, currX + stepXDb + hw, currY + hw, horizCost);
      }
      if (currGx - 1 >= minCurBx) {
        tryStep(cur - 1, currGx - 1, currGy, currX - stepXDb - hw, currY - hw, currX + hw, currY + hw, horizCost);
      }
      if (currGy + 1 <= maxCurBy) {
        tryStep(cur + strideX, currGx, currGy + 1, currX - hw, currY - hw, currX + hw, currY + stepYDb + hw, vertCost);
      }
      if (currGy - 1 >= minCurBy) {
        tryStep(cur - strideX, currGx, currGy - 1, currX - hw, currY - stepYDb - hw, currX + hw, currY + hw, vertCost);
      }

      const tryViaTransition = (toLz: number, vCost: number): void => {
        const tr = buildTransition(currLz, currGx, currGy, toLz);
        if (toLz === 4 && tr.nbGy % topMetalStride !== 0) return;
        if (currLz === 4 && toLz === 3) {
          let anc = pArr[cur]!;
          let steps = 0;
          while (anc >= 0 && steps < 4) {
            const alz = (anc / planeSize) | 0;
            if (alz === 3) {
              const arem = anc - alz * planeSize;
              const agy = (arem / strideX) | 0;
              const agx = arem - agy * strideX;
              if (
                Math.abs(tr.vxDb - layerXToDb(3, agx)) < rules.vias[3]!.cutHalfDb * 2 + rules.vias[3]!.cutMinSpaceDb &&
                Math.abs(tr.vyDb - layerYToDb(3, agy)) < rules.vias[3]!.cutHalfDb * 2 + rules.vias[3]!.cutMinSpaceDb
              ) {
                return;
              }
              break;
            }
            anc = pArr[anc]!;
            steps += 1;
          }
        }
        const nbIdx = toLz * planeSize + tr.nbGy * strideX + tr.nbGx;
        if (vStamp[nbIdx] === closedGen) return;
        const packed = checkViaConflictPacked(index, rules, tr.vLayer, tr.vxDb, tr.vyDb, nid);
        let sh = (packed / 1048576) | 0;
        let sp = packed - sh * 1048576;
        for (const st of tr.stubs) {
          const stRule = rules.metals[st.lz]!;
          const shw = Math.round(stRule.widthDb * 0.5);
          const spk = index.checkBoxConflictPacked(
            stRule.gdsLayer,
            nid,
            Math.min(st.p0.x, st.p1.x) - shw,
            Math.min(st.p0.y, st.p1.y) - shw,
            Math.max(st.p0.x, st.p1.x) + shw,
            Math.max(st.p0.y, st.p1.y) + shw,
            stRule.minSpaceDb,
          );
          const ssh = (spk / 1048576) | 0;
          const ssp = spk - ssh * 1048576;
          sh += ssh;
          sp += ssp;
        }
        if ((sh === 0 || allowShorts) && (sp === 0 || allowSpacings)) {
          const nextG = currG + vCost + sh * 12000 + sp * 350;
          if (vStamp[nbIdx] !== openGen || nextG < gArr[nbIdx]!) {
            vStamp[nbIdx] = openGen;
            gArr[nbIdx] = nextG;
            pArr[nbIdx] = cur;
            const h =
              ((Math.abs(dstX - layerXToDb(toLz, tr.nbGx)) + Math.abs(dstY - layerYToDb(toLz, tr.nbGy))) /
                trackPitchDb) *
                1.6 +
              Math.abs(b.lz - toLz) * 2.5;
            heap.push(nbIdx, nextG + h);
          }
        }
      };

      if (currLz + 1 < numLayers) {
        tryViaTransition(currLz + 1, currLz === 1 ? 2.5 : currLz === 2 ? 3.5 : 5.0);
      }

      if (currLz - 1 >= minLz) {
        tryViaTransition(currLz - 1, currLz === 2 ? 2.5 : currLz === 3 ? 3.5 : 5.0);
      }
    }

    if (foundIdx < 0) return null;

    const pGx: number[] = [];
    const pGy: number[] = [];
    const pLz: number[] = [];
    let cIdx = foundIdx;
    while (cIdx >= 0) {
      const lz = (cIdx / planeSize) | 0;
      const rem = cIdx - lz * planeSize;
      const gy = (rem / strideX) | 0;
      const gx = rem - gy * strideX;
      pGx.push(gx);
      pGy.push(gy);
      pLz.push(lz);
      cIdx = pArr[cIdx]!;
    }
    pGx.reverse();
    pGy.reverse();
    pLz.reverse();

    const outWires: DetailedWireSegment[] = [];
    const outVias: DetailedVia[] = [];
    const outBoxes: SpatialBox[] = [];
    let totalSh = 0;
    let totalSp = 0;

    let runStart = 0;
    let runDx = 0;
    let runDy = 0;
    const emitPointSeg = (lz: number, p0: { x: number; y: number }, p1: { x: number; y: number }) => {
      const seg: DetailedWireSegment = {
        net: netName,
        layer: LZ_TO_CLEANROOM_METAL[lz]!,
        widthDb: rules.metals[lz]!.widthDb,
        points: [p0, p1],
      };
      outWires.push(seg);
      const bx = wireSegmentToBox(seg, p0, p1, canonToGdsMetal);
      const c = index.countConflicts(bx.layer, nid, bx.x0, bx.y0, bx.x1, bx.y1, minSpaceTable[bx.layer]!);
      totalSh += c.shorts;
      totalSp += c.spacings;
      outBoxes.push(index.addBox(bx.layer, nid, bx.x0, bx.y0, bx.x1, bx.y1, true));
    };
    const emitSeg = (lz: number, i0: number, i1: number) => {
      if (i1 <= i0) return;
      emitPointSeg(
        lz,
        { x: layerXToDb(lz, pGx[i0]!), y: layerYToDb(lz, pGy[i0]!) },
        { x: layerXToDb(lz, pGx[i1]!), y: layerYToDb(lz, pGy[i1]!) },
      );
    };

    for (let i = 1; i < pGx.length; i++) {
      const prevLz = pLz[i - 1]!;
      const currLz = pLz[i]!;
      if (currLz !== prevLz) {
        emitSeg(prevLz, runStart, i - 1);
        const tr = buildTransition(prevLz, pGx[i - 1]!, pGy[i - 1]!, currLz);
        for (const st of tr.stubs) {
          emitPointSeg(st.lz, st.p0, st.p1);
        }
        outVias.push({ net: netName, viaLayer: tr.vLayer, xDb: tr.vxDb, yDb: tr.vyDb });
        const vc = checkViaConflictPacked(index, rules, tr.vLayer, tr.vxDb, tr.vyDb, nid);
        const vsh = (vc / 1048576) | 0;
        const vsp = vc - vsh * 1048576;
        totalSh += vsh;
        totalSp += vsp;
        addViaToIndex(index, rules, tr.vLayer, tr.vxDb, tr.vyDb, nid, true, outBoxes);
        runStart = i;
        runDx = 0;
        runDy = 0;
      } else {
        const dx = Math.sign(pGx[i]! - pGx[i - 1]!);
        const dy = Math.sign(pGy[i]! - pGy[i - 1]!);
        if (runDx === 0 && runDy === 0) {
          runDx = dx;
          runDy = dy;
        } else if (dx !== runDx || dy !== runDy) {
          emitSeg(currLz, runStart, i - 1);
          runStart = i - 1;
          runDx = dx;
          runDy = dy;
        }
      }
    }
    emitSeg(pLz[pLz.length - 1]!, runStart, pGx.length - 1);

    return { ok: true, wires: outWires, vias: outVias, boxes: outBoxes, shorts: totalSh, spacings: totalSp };
  };

  const routeNetMst = (
    nid: number,
    hasShort = false,
  ):
    | {
        ok: true;
        wires: DetailedWireSegment[];
        vias: DetailedVia[];
        boxes: SpatialBox[];
        score: number;
        shorts: number;
      }
    | { ok: false; boxes: SpatialBox[] } => {
    const eps = netEndpoints.get(nid);
    if (!eps || eps.length < 2) return { ok: false, boxes: [] };
    const k = eps.length;
    const inTree = new Uint8Array(k);
    const minDist = new Int32Array(k);
    const nearest = new Int32Array(k);
    inTree[0] = 1;
    for (let j = 1; j < k; j++) {
      minDist[j] = Math.abs(eps[j]!.gx - eps[0]!.gx) + Math.abs(eps[j]!.gy - eps[0]!.gy);
      nearest[j] = 0;
    }

    const newWires: DetailedWireSegment[] = [];
    const newVias: DetailedVia[] = [];
    const newBoxes: SpatialBox[] = [];
    let newShorts = 0;
    let newSpacings = 0;

    for (let edge = 1; edge < k; edge++) {
      let bestU = -1;
      let bestD = Infinity;
      for (let u = 1; u < k; u++) {
        if (inTree[u] === 0 && minDist[u]! < bestD) {
          bestD = minDist[u]!;
          bestU = u;
        }
      }
      if (bestU < 0) break;
      inTree[bestU] = 1;
      const srcEp = eps[nearest[bestU]!]!;
      const dstEp = eps[bestU]!;
      const mh = Math.abs(dstEp.gx - srcEp.gx) + Math.abs(dstEp.gy - srcEp.gy);

      // Try strict 0-spacing/0-short search first, then spacing-relaxed, then short-relaxed
      const strictMargin = hasShort ? Math.max(24, Math.min(56, mh + 20)) : Math.max(16, Math.min(40, mh + 12));
      const noShortMargin = hasShort ? Math.max(24, Math.min(56, mh + 20)) : Math.max(20, Math.min(48, mh + 16));
      const noShortExps = hasShort ? 10000 : 5500;
      let segRes = evalPathCost(nid, srcEp, dstEp, false, false, strictMargin, hasShort ? 7500 : 4500);
      if (!segRes) {
        segRes = evalPathCost(nid, srcEp, dstEp, true, false, noShortMargin, noShortExps);
      }
      if (!segRes) {
        segRes = evalPathCost(nid, srcEp, dstEp, true, true, Math.max(maxGx, maxGy), 12000);
      }
      if (!segRes) {
        return { ok: false, boxes: newBoxes };
      }
      for (const w of segRes.wires) newWires.push(w);
      for (const v of segRes.vias) newVias.push(v);
      for (const bx of segRes.boxes) newBoxes.push(bx);
      newShorts += segRes.shorts;
      newSpacings += segRes.spacings;

      for (let v = 1; v < k; v++) {
        if (inTree[v] === 0) {
          const d = Math.abs(eps[v]!.gx - dstEp.gx) + Math.abs(eps[v]!.gy - dstEp.gy);
          if (d < minDist[v]!) {
            minDist[v] = d;
            nearest[v] = bestU;
          }
        }
      }
    }

    return {
      ok: true,
      wires: newWires,
      vias: newVias,
      boxes: newBoxes,
      score: newShorts * 1000 + newSpacings,
      shorts: newShorts,
    };
  };

  const restoreNetBoxes = (nid: number, saved: SpatialBox[]): void => {
    const restoredBoxes: SpatialBox[] = [];
    for (const b of saved) {
      restoredBoxes.push(index.addBox(b.layer, b.netId, b.x0, b.y0, b.x1, b.y1, true));
    }
    netBoxes.set(nid, restoredBoxes);
  };

  let reroutedNets = 0;
  const maxPasses = report.totalShorts === 0 ? 6 : 4;
  for (let pass = 0; pass < maxPasses; pass++) {
    if (performance.now() >= deadline) break;
    options.checkCancelled?.();

    const targets = [...report.conflictingNetIds].sort(
      (a, b) => (report.netViolationScore.get(b) ?? 0) - (report.netViolationScore.get(a) ?? 0),
    );
    if (targets.length === 0) break;

    let improvedCount = 0;
    for (let ti = 0; ti < targets.length; ti++) {
      if ((ti & 7) === 0) {
        options.checkCancelled?.();
        if (performance.now() >= deadline) break;
      }
      const nid = targets[ti]!;
      const eps = netEndpoints.get(nid);
      if (!eps || eps.length < 2) continue;

      const oldBoxes = netBoxes.get(nid) ?? [];
      const oldScore = report.netViolationScore.get(nid) ?? 0;
      if (oldScore === 0) continue;
      const oldShorts = Math.floor(oldScore / 1000);

      index.removeBoxes(oldBoxes);
      const routed = routeNetMst(nid, oldShorts > 0);
      if (!routed.ok || routed.shorts > oldShorts || routed.score >= oldScore) {
        index.removeBoxes(routed.boxes);
        restoreNetBoxes(nid, oldBoxes);
      } else {
        netWires.set(nid, routed.wires);
        netVias.set(nid, routed.vias);
        netBoxes.set(nid, routed.boxes);
        improvedCount += 1;
        reroutedNets += 1;
      }
    }

    report = detectExactBeolDrcViolations(index, minSpaceTable);
    if (improvedCount === 0) break;
  }

  // Pairwise rip-up pass when 1-net rip-up stops improving on mutually blocking adjacent signal tracks
  if ((report.totalShorts > 0 || report.totalSpacingViolations > 0) && performance.now() < deadline) {
    const pairTargets = [...report.conflictingNetIds]
      .sort((a, b) => (report.netViolationScore.get(b) ?? 0) - (report.netViolationScore.get(a) ?? 0))
      .slice(0, report.totalShorts === 0 ? 120 : 40);
    const touchedInPair = new Set<number>();
    let pairImproved = 0;
    for (let ti = 0; ti < pairTargets.length; ti++) {
      if ((ti & 3) === 0) {
        options.checkCancelled?.();
        if (performance.now() >= deadline) break;
      }
      const nid = pairTargets[ti]!;
      if (touchedInPair.has(nid)) continue;
      const epsA = netEndpoints.get(nid);
      if (!epsA || epsA.length < 2) continue;
      const nbrs = report.conflictPairs.get(nid);
      if (!nbrs || nbrs.size === 0) continue;

      let bestNbr = -1;
      let bestWeight = 0;
      for (const [nb, w] of nbrs) {
        if (touchedInPair.has(nb)) continue;
        const epsB = netEndpoints.get(nb);
        if (!epsB || epsB.length < 2) continue;
        if (w > bestWeight) {
          bestWeight = w;
          bestNbr = nb;
        }
      }
      if (bestNbr < 0) continue;

      const oldBoxesA = netBoxes.get(nid) ?? [];
      const oldBoxesB = netBoxes.get(bestNbr) ?? [];
      const oldPairScore =
        (report.netViolationScore.get(nid) ?? 0) + (report.netViolationScore.get(bestNbr) ?? 0) - bestWeight;
      const oldPairShorts = Math.floor(oldPairScore / 1000);

      index.removeBoxes(oldBoxesA);
      index.removeBoxes(oldBoxesB);

      const resA = routeNetMst(nid, (report.netViolationScore.get(nid) ?? 0) >= 1000);
      if (!resA.ok) {
        index.removeBoxes(resA.boxes);
        restoreNetBoxes(nid, oldBoxesA);
        restoreNetBoxes(bestNbr, oldBoxesB);
        continue;
      }
      const resB = routeNetMst(bestNbr, (report.netViolationScore.get(bestNbr) ?? 0) >= 1000);
      if (!resB.ok || resA.shorts + resB.shorts > oldPairShorts || resA.score + resB.score >= oldPairScore) {
        index.removeBoxes(resB.boxes);
        index.removeBoxes(resA.boxes);
        restoreNetBoxes(nid, oldBoxesA);
        restoreNetBoxes(bestNbr, oldBoxesB);
        continue;
      }

      netWires.set(nid, resA.wires);
      netVias.set(nid, resA.vias);
      netBoxes.set(nid, resA.boxes);
      netWires.set(bestNbr, resB.wires);
      netVias.set(bestNbr, resB.vias);
      netBoxes.set(bestNbr, resB.boxes);
      touchedInPair.add(nid);
      touchedInPair.add(bestNbr);
      pairImproved += 1;
      reroutedNets += 2;
    }
    if (pairImproved > 0) {
      report = detectExactBeolDrcViolations(index, minSpaceTable);
    }
  }

  const finalWires: DetailedWireSegment[] = [...fixedWires];
  const finalVias: DetailedVia[] = [...fixedVias];
  for (const ws of netWires.values()) {
    for (let i = 0; i < ws.length; i++) finalWires.push(ws[i]!);
  }
  for (const vs of netVias.values()) {
    for (let i = 0; i < vs.length; i++) finalVias.push(vs[i]!);
  }

  let wirelengthDb = 0;
  for (let wi = 0; wi < finalWires.length; wi++) {
    const pts = finalWires[wi]!.points;
    for (let i = 1; i < pts.length; i++) {
      wirelengthDb += Math.abs(pts[i]!.x - pts[i - 1]!.x) + Math.abs(pts[i]!.y - pts[i - 1]!.y);
    }
  }

  return {
    wires: finalWires,
    vias: finalVias,
    wirelengthUm: Number((wirelengthDb * 1e-3).toFixed(2)),
    remainingBeolShorts: report.totalShorts,
    remainingBeolSpacings: report.totalSpacingViolations,
    reroutedNets,
  };
}

/** Backwards-compatible alias for `legalizeBeolDetailedRouting`. */
export const legalizeSky130DetailedRouting: typeof legalizeBeolDetailedRouting = legalizeBeolDetailedRouting;
