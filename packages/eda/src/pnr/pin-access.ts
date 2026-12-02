// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PlacementResult } from "./floorplan-place.js";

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
    B: { mconX: 980, mconY: 2235, prefViaX: 920, prefViaY: 1840 },
    X: { mconX: 2110, mconY: 1855, prefViaX: 1840, prefViaY: 1840 },
    Y: { mconX: 2110, mconY: 1855, prefViaX: 1840, prefViaY: 1840 },
  },
  sky130_fd_sc_hd__or3_1: {
    B: { mconX: 685, mconY: 2235, prefViaX: 460, prefViaY: 1840 },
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
    D: { mconX: 1645, mconY: 750, prefViaX: 1380, prefViaY: 660, lockViaPos: true },
    CLK: { mconX: 265, mconY: 1380, prefViaX: 0, prefViaY: 1380 },
    RESET_B: { mconX: 7360, mconY: 850, prefViaX: 7360, prefViaY: 850, skipMcon: true, lockViaPos: true },
    RST: { mconX: 7360, mconY: 850, prefViaX: 7360, prefViaY: 850, skipMcon: true, lockViaPos: true },
  },
};

// Built-in fallback interior met1 geometries (layer 68/20) for Pass-1 proxy macros before GDS streaming.
export const SKY130_INTERIOR_M1_FALLBACK: Record<
  string,
  ReadonlyArray<{ x0: number; y0: number; x1: number; y1: number }>
> = {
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

interface Box2D {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function getMacroLi1Anchors(
  elements: PlacementResult["cells"][number]["macro"]["structure"]["elements"],
  pinX: number,
  pinY: number,
  rowH: number,
): Array<{ x: number; y: number }> {
  const anchors: Array<{ x: number; y: number }> = [];
  for (const el of elements) {
    if (el.kind !== "boundary" || el.layer !== 67 || el.datatype !== 20 || el.xy.length < 3) continue;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of el.xy) {
      if (p.x < x0) x0 = p.x;
      if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.y > y1) y1 = p.y;
    }
    if (y1 <= 260 || y0 >= rowH - 260) continue;
    if (pinX >= x0 - 10 && pinX <= x1 + 10 && pinY >= y0 - 10 && pinY <= y1 + 10) {
      const cx = Math.round(((x0 + x1) * 0.5) / 5) * 5;
      const cy = Math.round(((y0 + y1) * 0.5) / 5) * 5;
      anchors.push({ x: cx, y: cy });
      if (y1 - y0 >= 680) {
        anchors.push({ x: cx, y: Math.round((y0 + 180) / 5) * 5 });
        anchors.push({ x: cx, y: Math.round((y1 - 180) / 5) * 5 });
      }
      if (x1 - x0 >= 680) {
        anchors.push({ x: Math.round((x0 + 180) / 5) * 5, y: cy });
        anchors.push({ x: Math.round((x1 - 180) / 5) * 5, y: cy });
      }
    }
  }
  return anchors;
}

interface DynamicPinBox extends Box2D {
  pinIdx: number;
  net: string;
  viaCutX?: number | undefined;
  viaCutY?: number | undefined;
}

interface PinCandidate {
  mconXDb: number;
  mconYDb: number;
  gx: number;
  gy: number;
  viaXDb: number;
  viaYDb: number;
  verticalFirst?: boolean | undefined;
  cost: number;
  boxes: DynamicPinBox[];
}

interface RawPinWork {
  pinIdx: number;
  pinKey: string;
  cell: PlacementResult["cells"][number];
  pinName: string;
  net: string;
  anchors: Array<{
    mconXDb: number;
    mconYDb: number;
    prefViaX: number;
    prefViaY: number;
    vertHint?: boolean | undefined;
  }>;
  skipMcon: boolean;
  lockViaPos: boolean;
  isResetBOwnM1: boolean;
  candidates: PinCandidate[];
}

function boxGapSq(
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

function buildPinEscapeBoxes(
  pinIdx: number,
  net: string,
  mconXDb: number,
  mconYDb: number,
  viaXDb: number,
  viaYDb: number,
  skipMcon: boolean,
  vertFirst?: boolean,
): DynamicPinBox[] {
  const boxes: DynamicPinBox[] = [
    {
      pinIdx,
      net,
      x0: viaXDb - 130,
      y0: viaYDb - 160,
      x1: viaXDb + 130,
      y1: viaYDb + 160,
      viaCutX: viaXDb,
      viaCutY: viaYDb,
    },
  ];
  if (skipMcon) return boxes;

  const adx = Math.abs(mconXDb - viaXDb);
  const ady = Math.abs(mconYDb - viaYDb);
  if (adx < 385 && ady < 445) {
    if (adx >= 160 && ady >= 160) {
      boxes.push({
        pinIdx,
        net,
        x0: viaXDb - 130,
        y0: Math.min(mconYDb - 145, viaYDb - 160),
        x1: viaXDb + 130,
        y1: Math.max(mconYDb + 145, viaYDb + 160),
      });
      boxes.push({
        pinIdx,
        net,
        x0: Math.min(mconXDb - 115, viaXDb - 130),
        y0: mconYDb - 145,
        x1: Math.max(mconXDb + 115, viaXDb + 130),
        y1: mconYDb + 145,
      });
    } else {
      boxes.push({
        pinIdx,
        net,
        x0: Math.min(mconXDb - 115, viaXDb - 130),
        y0: Math.min(mconYDb - 145, viaYDb - 160),
        x1: Math.max(mconXDb + 115, viaXDb + 130),
        y1: Math.max(mconYDb + 145, viaYDb + 160),
      });
    }
  } else if (vertFirst ?? adx >= 385) {
    boxes.push({
      pinIdx,
      net,
      x0: mconXDb - 115,
      y0: Math.min(mconYDb - 145, viaYDb - 80),
      x1: mconXDb + 115,
      y1: Math.max(mconYDb + 145, viaYDb + 80),
    });
    boxes.push({
      pinIdx,
      net,
      x0: Math.min(mconXDb, viaXDb) - 80,
      y0: viaYDb - 80,
      x1: Math.max(mconXDb, viaXDb) + 80,
      y1: viaYDb + 80,
    });
  } else {
    boxes.push({
      pinIdx,
      net,
      x0: Math.min(mconXDb - 115, viaXDb - 80),
      y0: mconYDb - 145,
      x1: Math.max(mconXDb + 115, viaXDb + 80),
      y1: mconYDb + 145,
    });
    boxes.push({
      pinIdx,
      net,
      x0: viaXDb - 80,
      y0: Math.min(mconYDb, viaYDb) - 80,
      x1: viaXDb + 80,
      y1: Math.max(mconYDb, viaYDb) + 80,
    });
  }
  return boxes;
}

/**
 * Multi-candidate MRV + 1-swap backtracking Sky130 M1 pin-access solver.
 * Enumerates up to 6 legal `(mcon -> via1)` candidates per pin from overrides and `li1` geometry,
 * honoring rails (`railY ± 240nm`), cell-interior `met1` (`>=145nm`), PDN `via1`, and neighboring pins.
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

  const interiorM1ByMacro = new Map<string, Box2D[]>();
  const worldInteriorM1: Array<Box2D & { cellId: string }> = [];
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

  const nearestRailY = (y: number): number => {
    const rIdx = Math.max(0, Math.min(placement.numRows, Math.round((y - placement.coreY0Db) / rowH)));
    return placement.coreY0Db + rIdx * rowH;
  };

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
        const rawPos = cell.macro.pins[pinName] ?? { xDb: 230, yDb: 1360, layer: 5 };
        const li1Anchors = getMacroLi1Anchors(cell.macro.structure.elements, rawPos.xDb, rawPos.yDb, rowH);

        const rawLocalAnchors: Array<{
          mx: number;
          my: number;
          vx: number;
          vy: number;
          vertHint?: boolean | undefined;
        }> = [];
        if (ov) {
          rawLocalAnchors.push({
            mx: ov.mconX,
            my: ov.mconY,
            vx: ov.prefViaX,
            vy: ov.prefViaY,
            vertHint: ov.verticalFirst,
          });
        } else {
          rawLocalAnchors.push({ mx: rawPos.xDb, my: rawPos.yDb, vx: rawPos.xDb, vy: rawPos.yDb });
          for (const a of li1Anchors) {
            if (!rawLocalAnchors.some((p) => Math.abs(p.mx - a.x) < 90 && Math.abs(p.my - a.y) < 90)) {
              rawLocalAnchors.push({ mx: a.x, my: a.y, vx: a.x, vy: a.y });
            }
          }
        }

        const anchors = rawLocalAnchors.slice(0, 3).map((a) => ({
          mconXDb: Math.round((cell.xDb + a.mx) / 5) * 5,
          mconYDb: Math.round((cell.reflectX ? cell.yDb - a.my : cell.yDb + a.my) / 5) * 5,
          prefViaX: Math.round((cell.xDb + a.vx) / 5) * 5,
          prefViaY: Math.round((cell.reflectX ? cell.yDb - a.vy : cell.yDb + a.vy) / 5) * 5,
          vertHint: a.vertHint,
        }));

        const pinIdx = allPins.length;
        allPins.push({
          pinIdx,
          pinKey: `${cell.id}:${pinName}`,
          cell,
          pinName,
          net,
          anchors,
          skipMcon: Boolean(ov?.skipMcon),
          lockViaPos: Boolean(ov?.lockViaPos),
          isResetBOwnM1: cell.macro.name === "sky130_fd_sc_hd__dfrtp_1" && pinName === "RESET_B",
          candidates: [],
        });
      }
    };
    collectPinMap(cell.inputs, false);
    collectPinMap(cell.outputs, true);
  }

  const fixedMconByBucket = new Map<
    string,
    Array<{ pinIdx: number; net: string; x0: number; y0: number; x1: number; y1: number }>
  >();
  for (const pw of allPins) {
    if (pw.skipMcon) continue;
    const a0 = pw.anchors[0]!;
    const fx0 = a0.mconXDb - 115;
    const fy0 = a0.mconYDb - 145;
    const fx1 = a0.mconXDb + 115;
    const fy1 = a0.mconYDb + 145;
    const bx0 = Math.floor(fx0 / 1000);
    const bx1 = Math.floor(fx1 / 1000);
    const by0 = Math.floor(fy0 / 1000);
    const by1 = Math.floor(fy1 / 1000);
    for (let bx = bx0; bx <= bx1; bx++) {
      for (let by = by0; by <= by1; by++) {
        const key = `${bx},${by}`;
        let arr = fixedMconByBucket.get(key);
        if (!arr) {
          arr = [];
          fixedMconByBucket.set(key, arr);
        }
        arr.push({ pinIdx: pw.pinIdx, net: pw.net, x0: fx0, y0: fy0, x1: fx1, y1: fy1 });
      }
    }
  }

  // Static clearance check (rails, interior met1, PDN via1, other pins' fixed primary mcon bases)
  const isBoxStaticClear = (
    pw: RawPinWork,
    px0: number,
    py0: number,
    px1: number,
    py1: number,
    viaCx: number | undefined,
    viaCy: number | undefined,
  ): boolean => {
    const fbx0 = Math.floor((px0 - 200) / 1000);
    const fbx1 = Math.floor((px1 + 200) / 1000);
    const fby0 = Math.floor((py0 - 200) / 1000);
    const fby1 = Math.floor((py1 + 200) / 1000);
    for (let bx = fbx0; bx <= fbx1; bx++) {
      for (let by = fby0; by <= fby1; by++) {
        const list = fixedMconByBucket.get(`${bx},${by}`);
        if (!list) continue;
        for (const fm of list) {
          if (fm.pinIdx === pw.pinIdx) continue;
          const gap = boxGapSq(px0, py0, px1, py1, fm.x0, fm.y0, fm.x1, fm.y1);
          if (fm.net === pw.net) {
            if (gap > 0 && gap < 145 * 145) return false;
            continue;
          }
          if (gap < 145 * 145) return false;
        }
      }
    }
    const r0 = nearestRailY(py0);
    const r1 = nearestRailY(py1);
    if (Math.min(py0 - (r0 + 240), r0 - 240 - py1) < 140 && py0 < r0 + 380 && py1 > r0 - 380) {
      if (Math.abs(py0 - r0) < 380 || Math.abs(py1 - r0) < 380) return false;
    }
    if (r1 !== r0 && (Math.abs(py0 - r1) < 380 || Math.abs(py1 - r1) < 380)) return false;

    const intRow = Math.floor(((py0 + py1) * 0.5) / rowH);
    for (let rb = intRow - 1; rb <= intRow + 1; rb++) {
      const list = intM1Buckets.get(rb);
      if (!list) continue;
      for (const idx of list) {
        const im = worldInteriorM1[idx]!;
        if (
          pw.isResetBOwnM1 &&
          im.cellId === pw.cell.id &&
          im.y0 <= py1 &&
          im.y1 >= py0 &&
          im.x0 <= px1 &&
          im.x1 >= px0
        ) {
          continue;
        }
        if (boxGapSq(px0, py0, px1, py1, im.x0, im.y0, im.x1, im.y1) < 145 * 145) return false;
      }
    }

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
    return true;
  };

  // Pre-generate static-legal candidates per pin: Tier 1 keeps cell-local bounds [-2..2]; Tier 2 searches [-6..6].
  const tier1Dx = [0, -1, 1, -2, 2] as const;
  const tier1Dy = [0, 1, -1, 2, -2, 3, -3] as const;
  const tier2Dx = [0, -1, 1, -2, 2, -3, 3, -4, 4, -5, 5, -6, 6] as const;
  const tier2Dy = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6] as const;

  for (const pw of allPins) {
    const rowY0 = pw.cell.reflectX ? pw.cell.yDb - rowH : pw.cell.yDb;
    const rowY1 = rowY0 + rowH;
    const cellMinGx = clampGx(Math.ceil((pw.cell.xDb + 130) / trackPitchDb));
    const cellMaxGx = clampGx(Math.floor((pw.cell.xDb + pw.cell.macro.widthDb - 130) / trackPitchDb));

    if (pw.lockViaPos) {
      const a0 = pw.anchors[0]!;
      const gx = clampGx(Math.round(a0.prefViaX / trackPitchDb));
      const gy = clampGy(Math.round(a0.prefViaY / trackPitchDb));
      pw.candidates.push({
        mconXDb: a0.mconXDb,
        mconYDb: a0.mconYDb,
        gx,
        gy,
        viaXDb: a0.prefViaX,
        viaYDb: a0.prefViaY,
        verticalFirst: a0.vertHint,
        cost: 0,
        boxes: buildPinEscapeBoxes(
          pw.pinIdx,
          pw.net,
          a0.mconXDb,
          a0.mconYDb,
          a0.prefViaX,
          a0.prefViaY,
          pw.skipMcon,
          a0.vertHint,
        ),
      });
      continue;
    }

    const seenCand = new Set<string>();
    const rawCands: PinCandidate[] = [];

    const collectTier = (
      dxList: readonly number[],
      dyList: readonly number[],
      enforceCellBounds: boolean,
      tierPenalty: number,
    ): void => {
      for (let ai = 0; ai < pw.anchors.length; ai++) {
        const anch = pw.anchors[ai]!;
        const baseGx = Math.max(cellMinGx, Math.min(cellMaxGx, clampGx(Math.round(anch.prefViaX / trackPitchDb))));
        const baseGy = clampGy(Math.round(anch.prefViaY / trackPitchDb));

        for (const dy of dyList) {
          const gy = clampGy(baseGy + dy);
          const vy = gy * trackPitchDb;
          if (vy < rowY0 + 540 || vy > rowY1 - 540) continue;
          if (Math.abs(vy - nearestRailY(vy)) < 540) continue;

          for (const dx of dxList) {
            const gx = clampGx(baseGx + dx);
            if (enforceCellBounds && pw.cell.macro.widthDb >= trackPitchDb * 2 && (gx < cellMinGx || gx > cellMaxGx)) {
              continue;
            }
            const vx = gx * trackPitchDb;
            const ck = `${anch.mconXDb},${anch.mconYDb}:${gx},${gy}`;
            if (seenCand.has(ck)) continue;
            seenCand.add(ck);

            const adx = Math.abs(anch.mconXDb - vx);
            const ady = Math.abs(anch.mconYDb - vy);
            const vertOrder: Array<boolean | undefined> =
              adx < 385 && ady < 445 ? [undefined] : adx >= 385 ? [true, false] : [false, true];

            for (const vf of vertOrder) {
              const boxes = buildPinEscapeBoxes(pw.pinIdx, pw.net, anch.mconXDb, anch.mconYDb, vx, vy, pw.skipMcon, vf);
              let ok = true;
              for (const b of boxes) {
                if (!isBoxStaticClear(pw, b.x0, b.y0, b.x1, b.y1, b.viaCutX, b.viaCutY)) {
                  ok = false;
                  break;
                }
              }
              if (!ok) continue;
              const cost =
                tierPenalty +
                Math.abs(vx - anch.prefViaX) +
                Math.abs(vy - anch.prefViaY) +
                (dx === 0 ? 0 : 80) +
                ai * 260;
              rawCands.push({
                mconXDb: anch.mconXDb,
                mconYDb: anch.mconYDb,
                gx,
                gy,
                viaXDb: vx,
                viaYDb: vy,
                verticalFirst: vf,
                cost,
                boxes,
              });
              break;
            }
          }
        }
      }
    };

    collectTier(tier1Dx, tier1Dy, true, 0);
    collectTier(tier2Dx, tier2Dy, false, 5000);

    rawCands.sort((a, b) => a.cost - b.cost);
    // Preserve all Tier-1 cell-local candidates + up to 8 Tier-2 overflow candidates
    const tier1 = rawCands.filter((c) => c.cost < 5000);
    const tier2 = rawCands.filter((c) => c.cost >= 5000).slice(0, 8);
    pw.candidates.push(...tier1, ...tier2);
  }

  // Dynamic spatial occupancy structure supporting commit + uncommit for 1-swap backtracking
  const placedBoxesByBucket = new Map<string, DynamicPinBox[]>();
  const usedTrackKey = new Map<string, { pinIdx: number; net: string }>();
  const assignedCandIdx = new Int32Array(allPins.length).fill(-1);
  const assignedCandidate = new Array<PinCandidate | null>(allPins.length).fill(null);

  const insertBoxes = (boxes: readonly DynamicPinBox[]): void => {
    for (const b of boxes) {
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
    }
  };

  const removeBoxesForPin = (pinIdx: number, boxes: readonly DynamicPinBox[]): void => {
    for (const b of boxes) {
      const bx0 = Math.floor(b.x0 / 1000);
      const bx1 = Math.floor(b.x1 / 1000);
      const by0 = Math.floor(b.y0 / 1000);
      const by1 = Math.floor(b.y1 / 1000);
      for (let bx = bx0; bx <= bx1; bx++) {
        for (let by = by0; by <= by1; by++) {
          const arr = placedBoxesByBucket.get(`${bx},${by}`);
          if (!arr) continue;
          for (let i = arr.length - 1; i >= 0; i--) {
            if (arr[i]!.pinIdx === pinIdx) arr.splice(i, 1);
          }
        }
      }
    }
  };

  const commitPinCand = (pw: RawPinWork, cIdx: number, cand: PinCandidate): void => {
    assignedCandIdx[pw.pinIdx] = cIdx;
    assignedCandidate[pw.pinIdx] = cand;
    usedTrackKey.set(`${cand.gx},${cand.gy}`, { pinIdx: pw.pinIdx, net: pw.net });
    insertBoxes(cand.boxes);
  };

  const uncommitPin = (pw: RawPinWork): PinCandidate | null => {
    const old = assignedCandidate[pw.pinIdx];
    if (!old) return null;
    const tk = usedTrackKey.get(`${old.gx},${old.gy}`);
    if (tk && tk.pinIdx === pw.pinIdx) usedTrackKey.delete(`${old.gx},${old.gy}`);
    removeBoxesForPin(pw.pinIdx, old.boxes);
    assignedCandIdx[pw.pinIdx] = -1;
    assignedCandidate[pw.pinIdx] = null;
    return old;
  };

  const findBlockingPins = (pw: RawPinWork, cand: PinCandidate): Set<number> => {
    const blockers = new Set<number>();
    const tk = usedTrackKey.get(`${cand.gx},${cand.gy}`);
    if (tk && tk.pinIdx !== pw.pinIdx && tk.net !== pw.net) {
      blockers.add(tk.pinIdx);
    }
    for (const b of cand.boxes) {
      const bx0 = Math.floor((b.x0 - 200) / 1000);
      const bx1 = Math.floor((b.x1 + 200) / 1000);
      const by0 = Math.floor((b.y0 - 200) / 1000);
      const by1 = Math.floor((b.y1 + 200) / 1000);
      for (let bx = bx0; bx <= bx1; bx++) {
        for (let by = by0; by <= by1; by++) {
          const list = placedBoxesByBucket.get(`${bx},${by}`);
          if (!list) continue;
          for (const ob of list) {
            if (ob.pinIdx === pw.pinIdx) continue;
            const gap = boxGapSq(b.x0, b.y0, b.x1, b.y1, ob.x0, ob.y0, ob.x1, ob.y1);
            if (ob.net === b.net) {
              if (gap > 0 && gap < 145 * 145) blockers.add(ob.pinIdx);
              continue;
            }
            if (gap < 145 * 145) {
              blockers.add(ob.pinIdx);
              continue;
            }
            if (
              b.viaCutX !== undefined &&
              b.viaCutY !== undefined &&
              ob.viaCutX !== undefined &&
              ob.viaCutY !== undefined
            ) {
              const vdx = Math.max(0, Math.abs(b.viaCutX - ob.viaCutX) - 150);
              const vdy = Math.max(0, Math.abs(b.viaCutY - ob.viaCutY) - 150);
              if (vdx * vdx + vdy * vdy < 175 * 175) blockers.add(ob.pinIdx);
            }
          }
        }
      }
    }
    return blockers;
  };

  // Solve locked pins first, then preserve spatial cell-placement order (`pinIdx`) so Tier-1 cell-local bounds hold
  const order = [...allPins].sort((a, b) => {
    if (a.lockViaPos !== b.lockViaPos) return a.lockViaPos ? -1 : 1;
    return a.pinIdx - b.pinIdx;
  });

  for (const pw of order) {
    let placed = false;
    // Try Tier-1 candidates first (`cost < 5000`), then 1-swap on Tier-1 before spilling into Tier-2
    for (let ci = 0; ci < pw.candidates.length; ci++) {
      const c = pw.candidates[ci]!;
      if (c.cost >= 5000) break;
      if (findBlockingPins(pw, c).size === 0) {
        commitPinCand(pw, ci, c);
        placed = true;
        break;
      }
    }
    if (placed) continue;

    // 1-swap backtracking across all candidates before Tier-2
    for (let ci = 0; ci < pw.candidates.length && !placed; ci++) {
      const c = pw.candidates[ci]!;
      const blockers = findBlockingPins(pw, c);
      if (blockers.size === 0) {
        commitPinCand(pw, ci, c);
        placed = true;
        break;
      }
      if (blockers.size !== 1) continue;
      const bIdx = [...blockers][0]!;
      const bPw = allPins[bIdx]!;
      if (bPw.lockViaPos || bPw.candidates.length <= 1) continue;

      const oldBCidx = assignedCandIdx[bIdx]!;
      const oldBCand = uncommitPin(bPw)!;
      commitPinCand(pw, ci, c);

      let bReplaced = false;
      for (let bi = 0; bi < bPw.candidates.length; bi++) {
        if (bi === oldBCidx) continue;
        const alt = bPw.candidates[bi]!;
        if (findBlockingPins(bPw, alt).size === 0) {
          commitPinCand(bPw, bi, alt);
          bReplaced = true;
          break;
        }
      }
      if (bReplaced) {
        placed = true;
      } else {
        uncommitPin(pw);
        commitPinCand(bPw, oldBCidx, oldBCand);
      }
    }
    if (placed) continue;

    // Expanded wide fallback search (preserving static + dynamic DRC clearance if possible)
    const rowY0 = pw.cell.reflectX ? pw.cell.yDb - rowH : pw.cell.yDb;
    const rowY1 = rowY0 + rowH;
    const anch = pw.anchors[0]!;
    const baseGx = clampGx(Math.round(anch.prefViaX / trackPitchDb));
    const baseGy = clampGy(Math.round(anch.prefViaY / trackPitchDb));
    const wideD = [-8, 8, -7, 7, -6, 6, -5, 5, -4, 4, -3, 3, -2, 2, -1, 1, 0];
    outerWide: for (const dy of wideD) {
      const gy = clampGy(baseGy + dy);
      const vy = gy * trackPitchDb;
      if (vy < rowY0 + 540 || vy > rowY1 - 540) continue;
      if (Math.abs(vy - nearestRailY(vy)) < 540) continue;
      for (const dx of wideD) {
        const gx = clampGx(baseGx + dx);
        const vx = gx * trackPitchDb;
        const boxes = buildPinEscapeBoxes(
          pw.pinIdx,
          pw.net,
          anch.mconXDb,
          anch.mconYDb,
          vx,
          vy,
          pw.skipMcon,
          anch.vertHint,
        );
        let ok = true;
        for (const b of boxes) {
          if (!isBoxStaticClear(pw, b.x0, b.y0, b.x1, b.y1, b.viaCutX, b.viaCutY)) {
            ok = false;
            break;
          }
        }
        if (!ok) continue;
        const cand: PinCandidate = {
          mconXDb: anch.mconXDb,
          mconYDb: anch.mconYDb,
          gx,
          gy,
          viaXDb: vx,
          viaYDb: vy,
          verticalFirst: anch.vertHint,
          cost: 9999,
          boxes,
        };
        if (findBlockingPins(pw, cand).size === 0) {
          commitPinCand(pw, 999, cand);
          placed = true;
          break outerWide;
        }
      }
    }

    if (!placed) {
      if (process.env["DEBUG_RRR"]) {
        console.error(
          `[PIN_FALLBACK] ${pw.cell.id}:${pw.pinName} (${pw.cell.macro.name}) net=${pw.net} mcon=(${anch.mconXDb},${anch.mconYDb}) row=[${rowY0}..${rowY1}]`,
        );
      }
      let fallbackGx = baseGx;
      let fallbackGy = baseGy;
      let fallbackVx = fallbackGx * trackPitchDb;
      let fallbackVy = fallbackGy * trackPitchDb;
      outerLast: for (const dy of tier1Dy) {
        const gy = clampGy(baseGy + dy);
        const vy = gy * trackPitchDb;
        if (vy < rowY0 + 540 || vy > rowY1 - 540) continue;
        if (Math.abs(vy - nearestRailY(vy)) < 540) continue;
        for (const dx of tier1Dx) {
          const gx = clampGx(baseGx + dx);
          const tk = usedTrackKey.get(`${gx},${gy}`);
          if (!tk || tk.net === pw.net) {
            fallbackGx = gx;
            fallbackGy = gy;
            fallbackVx = gx * trackPitchDb;
            fallbackVy = vy;
            break outerLast;
          }
        }
      }
      const cand: PinCandidate = {
        mconXDb: anch.mconXDb,
        mconYDb: anch.mconYDb,
        gx: fallbackGx,
        gy: fallbackGy,
        viaXDb: fallbackVx,
        viaYDb: fallbackVy,
        verticalFirst: anch.vertHint,
        cost: 99999,
        boxes: buildPinEscapeBoxes(
          pw.pinIdx,
          pw.net,
          anch.mconXDb,
          anch.mconYDb,
          fallbackVx,
          fallbackVy,
          pw.skipMcon,
          anch.vertHint,
        ),
      };
      commitPinCand(pw, -1, cand);
    }
  }

  for (const pw of allPins) {
    const c = assignedCandidate[pw.pinIdx]!;
    result.set(pw.pinKey, {
      cellId: pw.cell.id,
      pinName: pw.pinName,
      net: pw.net,
      mconXDb: c.mconXDb,
      mconYDb: c.mconYDb,
      viaXDb: c.viaXDb,
      viaYDb: c.viaYDb,
      gx: c.gx,
      gy: c.gy,
      skipMcon: pw.skipMcon,
      verticalFirst: c.verticalFirst,
    });
  }

  return result;
}
