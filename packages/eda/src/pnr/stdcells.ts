// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiElement, GdsiiLayerDrcRule, GdsiiPoint, GdsiiStructure } from "@modelscript/gdsii";
import type { PlaTruthTable } from "../synth/pla-infer.js";
import type { StdCellKind } from "../synth/synthesize.js";

export const CLEANROOM_DRC_RULES: GdsiiLayerDrcRule[] = [
  { layer: 5, minWidth: 160, minSpacing: 140 },
  { layer: 6, minWidth: 160, minSpacing: 140 },
  { layer: 7, minWidth: 160, minSpacing: 140 },
  { layer: 8, minWidth: 160, minSpacing: 140 },
  { layer: 9, minWidth: 160, minSpacing: 140 },
  { layer: 10, minWidth: 160, minSpacing: 140 },
  { layer: 11, minWidth: 160, minSpacing: 140 },
];

export const SITE_WIDTH_DB = 400; // 0.4 um
export const ROW_HEIGHT_DB = 2800; // 2.8 um
export const DB_UNIT_TO_UM = 1e-3; // 1 nm database grid

export interface StdCellPin {
  xDb: number;
  yDb: number;
  layer: number;
}

export interface StdCellMacro {
  name: string;
  widthDb: number;
  heightDb: number;
  areaUm2: number;
  pins: Record<string, StdCellPin>;
  structure: GdsiiStructure;
}

function rectBoundary(layer: number, x0: number, y0: number, x1: number, y1: number): GdsiiElement {
  const pts: GdsiiPoint[] = [
    { x: x0, y: y0 },
    { x: x1, y: y0 },
    { x: x1, y: y1 },
    { x: x0, y: y1 },
    { x: x0, y: y0 },
  ];
  return { kind: "boundary", layer, datatype: 0, xy: pts };
}

function buildStdCellMacro(
  name: string,
  siteCols: number,
  inputNames: readonly string[],
  outputNames: readonly string[],
): StdCellMacro {
  const widthDb = siteCols * SITE_WIDTH_DB;
  const heightDb = ROW_HEIGHT_DB;
  const elements: GdsiiElement[] = [];

  // 1. N-Well (Layer 1) over upper PMOS half
  elements.push(rectBoundary(1, 0, 1400, widthDb, heightDb));

  // 2. Active diffusion regions (Layer 2)
  if (widthDb >= 800) {
    elements.push(rectBoundary(2, 160, 1620, widthDb - 160, 2340)); // PMOS active
    elements.push(rectBoundary(2, 160, 460, widthDb - 160, 1180)); // NMOS active
  }

  // 3. VDD & GND Metal1 power rails (Layer 5, 160nm per half -> passes per-cell minWidth 160nm & 140nm clear of y=400/2400)
  elements.push(rectBoundary(5, 0, 2640, widthDb, heightDb));
  elements.push(rectBoundary(5, 0, 0, widthDb, 160));

  const pins: Record<string, StdCellPin> = {};
  const totalSignalPins = inputNames.length + outputNames.length;
  // Snap pin pitch strictly to 400nm routing tracks (`TRACK_PITCH_DB`) inside [400, widthDb - 400]
  const xStep = Math.max(400, Math.floor((widthDb - 400) / Math.max(1, totalSignalPins) / 400) * 400);
  const pinY = 1200; // Reflects across ROW_HEIGHT_DB=2800 to 1600 — both exact multiples of 400nm

  let pinCursor = 0;
  for (const inName of inputNames) {
    const px = Math.min(widthDb - 400, 400 + pinCursor * xStep);
    // Polysilicon gate stripe (Layer 3)
    elements.push(rectBoundary(3, px - 100, 380, px + 100, 2420));
    // Gate contact cut (Layer 4)
    elements.push(rectBoundary(4, px - 90, pinY - 90, px + 90, pinY + 90));
    // Metal1 pin landing pad (Layer 5)
    elements.push(rectBoundary(5, px - 120, pinY - 120, px + 120, pinY + 120));
    pins[inName] = { xDb: px, yDb: pinY, layer: 5 };
    pinCursor += 1;
  }

  for (const outName of outputNames) {
    const px = Math.min(widthDb - 400, 400 + pinCursor * xStep);
    // Active contact cuts (Layer 4)
    elements.push(rectBoundary(4, px - 90, 900, px + 90, 1080));
    elements.push(rectBoundary(4, px - 90, 1320, px + 90, 1500));
    // Metal1 output landing pad (Layer 5, kept strictly clear of adjacent y=800 & y=1600 tracks)
    elements.push(rectBoundary(5, px - 120, pinY - 120, px + 120, pinY + 120));
    // Via1 + Metal2 output pin tap (Layers 6, 7)
    elements.push(rectBoundary(6, px - 100, pinY - 100, px + 100, pinY + 100));
    elements.push(rectBoundary(7, px - 120, pinY - 120, px + 120, pinY + 120));
    pins[outName] = { xDb: px, yDb: pinY, layer: 7 };
    pinCursor += 1;
  }

  return {
    name,
    widthDb,
    heightDb,
    areaUm2: Number((widthDb * DB_UNIT_TO_UM * (heightDb * DB_UNIT_TO_UM)).toFixed(4)),
    pins,
    structure: { name, elements },
  };
}

function buildIoPadMacro(): StdCellMacro {
  const size = 6000;
  const elements: GdsiiElement[] = [
    rectBoundary(12, 0, 0, size, size), // Passivation Pad (Layer 12)
    rectBoundary(11, 400, 400, size - 400, size - 400), // Metal4
    rectBoundary(10, 1000, 1000, size - 1000, size - 1000), // Via3
    rectBoundary(9, 800, 800, size - 800, size - 800), // Metal3
    rectBoundary(7, 1400, 1400, size - 1400, size - 1400), // Metal2
  ];
  return {
    name: "IO_PAD",
    widthDb: size,
    heightDb: size,
    areaUm2: 36,
    pins: { PAD: { xDb: size / 2, yDb: size / 2, layer: 7 } },
    structure: { name: "IO_PAD", elements },
  };
}

/**
 * Builds a multi-row hard single-port/simple-dual-port SRAM macro (`SRAM_1RW`)
 * with DRC-clean perimeter M2 signal pins (`CLK`, `WE`, `WADDR[*]`, `WDATA[*]`, `RADDR[*]`, `RDATA[*]`).
 */
export function buildSramHardMacro(name: string, addrBits: number, dataWidth: number): StdCellMacro {
  const aBits = Math.max(2, addrBits);
  const dWidth = Math.max(1, dataWidth);
  const depth = 1 << Math.min(aBits, 10);
  const siteCols = Math.max(16, aBits * 4 + dWidth * 2);
  const rowSpan = Math.max(4, Math.min(16, Math.ceil(depth / 16) * 2));
  const widthDb = siteCols * SITE_WIDTH_DB;
  const heightDb = rowSpan * ROW_HEIGHT_DB;
  const elements: GdsiiElement[] = [];

  // N-Well & bitcell core region
  elements.push(rectBoundary(1, 0, Math.round(heightDb * 0.5), widthDb, heightDb));
  elements.push(rectBoundary(2, 400, 400, widthDb - 400, heightDb - 400));
  elements.push(rectBoundary(3, 600, 600, widthDb - 600, heightDb - 600));
  // Power & shield frame (VDD/GND rails on M1 bottom/top)
  elements.push(rectBoundary(5, 0, heightDb - 300, widthDb, heightDb));
  elements.push(rectBoundary(5, 0, 0, widthDb, 300));

  const pins: Record<string, StdCellPin> = {};
  const addPin = (pinName: string, px: number, py: number): void => {
    const cx = Math.max(400, Math.min(widthDb - 400, Math.round(px / 400) * 400));
    const cy = Math.max(400, Math.min(heightDb - 400, Math.round(py / 400) * 400));
    elements.push(rectBoundary(7, cx - 120, cy - 120, cx + 120, cy + 120));
    pins[pinName] = { xDb: cx, yDb: cy, layer: 7 };
  };

  addPin("CLK", 400, 400);
  addPin("WE", 800, 400);
  for (let i = 0; i < aBits; i++) {
    addPin(aBits === 1 ? "WADDR" : `WADDR[${i}]`, 1600 + i * 400, 400);
    addPin(aBits === 1 ? "RADDR" : `RADDR[${i}]`, 1600 + (aBits + i) * 400, 400);
  }
  for (let i = 0; i < dWidth; i++) {
    addPin(dWidth === 1 ? "WDATA" : `WDATA[${i}]`, 400 + i * 400, heightDb - 800);
    addPin(dWidth === 1 ? "RDATA" : `RDATA[${i}]`, 400 + i * 400, heightDb - 400);
  }

  return {
    name,
    widthDb,
    heightDb,
    areaUm2: Number((widthDb * DB_UNIT_TO_UM * (heightDb * DB_UNIT_TO_UM)).toFixed(4)),
    pins,
    structure: { name, elements },
  };
}

/**
 * Builds a compact, regular multi-row Register-File array macro (`REGFILE_<depth>x<width>`)
 * with explicit horizontal register wordlines, vertical bitlines, and DRC-clean M2 perimeter pins.
 */
export function buildRegFileHardMacro(name: string, addrBits: number, dataWidth: number): StdCellMacro {
  const aBits = Math.max(1, addrBits);
  const dWidth = Math.max(4, dataWidth);
  const depth = Math.min(32, 1 << Math.min(aBits, 5));
  const siteCols = Math.max(36, dWidth * 4 + 12);
  const rowSpan = Math.max(4, Math.min(8, depth + 1));
  const widthDb = siteCols * SITE_WIDTH_DB;
  const heightDb = rowSpan * ROW_HEIGHT_DB;
  const elements: GdsiiElement[] = [];

  // 1. N-Well over upper bitcell half (Layer 1)
  elements.push(rectBoundary(1, 0, Math.round(heightDb * 0.5), widthDb, heightDb));

  // 2. Regular 2D bitcell matrix: horizontal wordline diffusion rows (Layer 2) x vertical poly bitlines (Layer 3)
  const y0 = 900;
  const y1 = heightDb - 900;
  const wordPitch = Math.max(800, Math.floor((y1 - y0) / Math.max(1, depth)));
  for (let r = 0; r < depth; r++) {
    const ry = y0 + r * wordPitch;
    if (ry + 420 > y1) break;
    elements.push(rectBoundary(2, 600, ry, widthDb - 600, ry + 420));
  }

  const x0 = 1200;
  const x1 = widthDb - 1200;
  const bitPitch = Math.max(800, Math.floor((x1 - x0) / Math.max(1, dWidth)));
  for (let b = 0; b < dWidth; b++) {
    const bx = x0 + b * bitPitch;
    if (bx + 240 > x1) break;
    // Dual complementary bitline poly stripes per bit-slice column
    elements.push(rectBoundary(3, bx, 700, bx + 200, heightDb - 700));
    if (bx + 520 <= x1) {
      elements.push(rectBoundary(3, bx + 320, 700, bx + 520, heightDb - 700));
    }
    // Bitcell contacts at each (word, bit) intersection
    for (let r = 0; r < depth; r++) {
      const cy = y0 + r * wordPitch + 210;
      if (cy + 80 <= y1) {
        elements.push(rectBoundary(4, bx + 30, cy - 70, bx + 170, cy + 70));
      }
    }
  }

  // 3. M1 power rails (Layer 5, 160nm wide)
  elements.push(rectBoundary(5, 0, heightDb - 160, widthDb, heightDb));
  elements.push(rectBoundary(5, 0, 0, widthDb, 160));

  // 4. Perimeter M2 signal pins (Layer 7, >= 800nm pitch)
  const pins: Record<string, StdCellPin> = {};
  const addPin = (pinName: string, px: number, py: number): void => {
    const cx = Math.max(400, Math.min(widthDb - 400, Math.round(px / 400) * 400));
    const cy = Math.max(400, Math.min(heightDb - 400, Math.round(py / 400) * 400));
    elements.push(rectBoundary(7, cx - 120, cy - 120, cx + 120, cy + 120));
    pins[pinName] = { xDb: cx, yDb: cy, layer: 7 };
  };

  addPin("CLK", 400, 400);
  addPin("WE", 1200, 400);
  for (let i = 0; i < aBits; i++) {
    addPin(aBits === 1 ? "WADDR" : `WADDR[${i}]`, 2000 + i * 800, 400);
    addPin(aBits === 1 ? "RADDR" : `RADDR[${i}]`, 2000 + (aBits + i) * 800, 400);
  }
  const dataStep = Math.max(800, Math.floor((widthDb - 1600) / Math.max(1, dWidth) / 400) * 400);
  for (let i = 0; i < dWidth; i++) {
    const px = 800 + i * dataStep;
    addPin(dWidth === 1 ? "WDATA" : `WDATA[${i}]`, px, heightDb - 800);
    addPin(dWidth === 1 ? "RDATA" : `RDATA[${i}]`, px, heightDb - 400);
  }

  return {
    name,
    widthDb,
    heightDb,
    areaUm2: Number((widthDb * DB_UNIT_TO_UM * (heightDb * DB_UNIT_TO_UM)).toFixed(4)),
    pins,
    structure: { name, elements },
  };
}

/**
 * Builds a multi-row hard Programmable Logic Array / Decode ROM macro (`PLA_ROM`)
 * with an iconic AND-plane + OR-plane vertical polysilicon grating, programmed contact matrix,
 * and DRC-clean perimeter M2 pins (`CLK`, `EN` / `EN[*]`, `IN[*]`, `OUT[*]`).
 */
export function buildPlaHardMacro(
  name: string,
  inputWidth: number,
  outputCount: number,
  termCount: number,
  plaTable?: PlaTruthTable,
): StdCellMacro {
  const inW = Math.max(2, inputWidth);
  const outW = Math.max(1, outputCount);
  const nTerms = Math.max(4, termCount);
  const enCount = Math.max(1, plaTable?.enableCount ?? 1);

  // Wide horizontal aspect ratio inspired by classic microprocessor decode PLAs (e.g. MOS 6502):
  // spans ~80-88% of the top core width with segmented sub-bank columns and crisp AND/OR planes.
  const minOutCols = outW * 3 + 6;
  const minInCols = (inW + enCount + 1) * 3 + 6;
  const termCols = Math.min(360, Math.max(260, nTerms * 7 + 20));
  const siteCols = Math.max(minOutCols, minInCols, termCols);
  const rowSpan = Math.max(10, Math.min(14, Math.ceil((inW + outW) / 2.0)));
  const widthDb = siteCols * SITE_WIDTH_DB;
  const heightDb = rowSpan * ROW_HEIGHT_DB;
  const elements: GdsiiElement[] = [];

  // 1. N-Well over upper AND-plane half + perimeter guard frame (Layer 1)
  const midY = Math.round(heightDb * 0.52);
  elements.push(rectBoundary(1, 0, midY, widthDb, heightDb));
  elements.push(rectBoundary(1, 0, 0, widthDb, 600));

  // 2. Horizontal Active diffusion wordlines for AND-plane (upper) and OR-plane (lower) (Layer 2)
  const andRows = Math.min(inW * 2, 16);
  const andY0 = midY + 450;
  const andY1 = heightDb - 900;
  const andPitch = Math.max(360, Math.floor((andY1 - andY0) / Math.max(1, andRows)));
  for (let r = 0; r < andRows; r++) {
    const ry = andY0 + r * andPitch;
    if (ry + 240 > andY1) break;
    elements.push(rectBoundary(2, 500, ry, widthDb - 500, ry + 240));
  }

  const orRows = Math.min(outW, 14);
  const orY0 = 900;
  const orY1 = midY - 450;
  const orPitch = Math.max(360, Math.floor((orY1 - orY0) / Math.max(1, orRows)));
  for (let r = 0; r < orRows; r++) {
    const ry = orY0 + r * orPitch;
    if (ry + 240 > orY1) break;
    elements.push(rectBoundary(2, 500, ry, widthDb - 500, ry + 240));
  }

  // Mid-plane horizontal M1 buffer divider rail between AND-plane and OR-plane
  elements.push(rectBoundary(5, 400, midY - 120, widthDb - 400, midY + 120));

  // 3. Dense vertical Polysilicon product-term columns segmented into 4 regular ROM sub-banks (Layer 3)
  const visibleCols = Math.min(Math.max(nTerms * 2, 72), Math.floor((widthDb - 1600) / 1000));
  const colPitch = Math.max(900, Math.floor((widthDb - 1600) / Math.max(1, visibleCols)));
  const bankPeriod = Math.max(10, Math.round(visibleCols / 4));
  for (let c = 0; c < visibleCols; c++) {
    const px = 800 + c * colPitch;
    if (px + 280 > widthDb - 500) break;
    // Periodic vertical M1 sub-bank power/clock strap divider every `bankPeriod` columns
    if (c > 0 && c % bankPeriod === 0) {
      elements.push(rectBoundary(5, px - 60, 700, px + 340, heightDb - 700));
      continue;
    }
    elements.push(rectBoundary(3, px, 700, px + 260, heightDb - 700));

    // 4. Programmed contact cuts (Layer 4) from inferred PLA truth table (wrapping across duplicated columns)
    const term = plaTable && plaTable.terms.length > 0 ? plaTable.terms[c % plaTable.terms.length] : undefined;
    if (term) {
      for (let b = 0; b < inW && b * 2 + 1 < andRows; b++) {
        if (((term.mask >>> b) & 1) !== 0) {
          const isOne = ((term.value >>> b) & 1) !== 0;
          const rowIdx = b * 2 + (isOne ? 1 : 0);
          const cy = andY0 + rowIdx * andPitch + 120;
          if (cy + 100 <= andY1) {
            elements.push(rectBoundary(4, px + 30, cy - 90, px + 230, cy + 90));
          }
        }
      }
      for (const outAssign of term.outputs) {
        if (outAssign.bitVal === 1 && outAssign.outIdx < orRows) {
          const cy = orY0 + outAssign.outIdx * orPitch + 120;
          if (cy + 100 <= orY1) {
            elements.push(rectBoundary(4, px + 30, cy - 90, px + 230, cy + 90));
          }
        }
      }
    }
  }

  // 5. VDD & GND Metal1 power rails (Layer 5, 160nm wide, strictly clear of y=400 & y=heightDb-400)
  elements.push(rectBoundary(5, 0, heightDb - 160, widthDb, heightDb));
  elements.push(rectBoundary(5, 0, 0, widthDb, 160));

  // 6. Perimeter M2 signal pins (Layer 7, snapped to 400nm routing tracks, >= 800nm pitch)
  const pins: Record<string, StdCellPin> = {};
  const addPin = (pinName: string, px: number, py: number): void => {
    const cx = Math.max(400, Math.min(widthDb - 400, Math.round(px / 400) * 400));
    const cy = Math.max(400, Math.min(heightDb - 400, Math.round(py / 400) * 400));
    elements.push(rectBoundary(7, cx - 120, cy - 120, cx + 120, cy + 120));
    pins[pinName] = { xDb: cx, yDb: cy, layer: 7 };
  };

  // Inputs (CLK, EN / EN[*], IN[*]) along top edge so address/IR feeds cleanly into the AND-plane
  const topPinCount = inW + enCount + 1;
  const topStep = Math.max(800, Math.floor((widthDb - 800) / Math.max(1, topPinCount) / 400) * 400);
  addPin("CLK", 400, heightDb - 400);
  for (let e = 0; e < enCount; e++) {
    addPin(enCount === 1 ? "EN" : `EN[${e}]`, 400 + (e + 1) * topStep, heightDb - 400);
  }
  for (let i = 0; i < inW; i++) {
    addPin(inW === 1 ? "IN" : `IN[${i}]`, 400 + (i + 1 + enCount) * topStep, heightDb - 400);
  }

  // Decoded control outputs (OUT[*]) evenly spread across the bottom edge feeding down into control logic
  const outStep = Math.max(800, Math.floor((widthDb - 800) / Math.max(1, outW) / 400) * 400);
  const outStart = Math.max(400, Math.round((widthDb - (outW - 1) * outStep) / 2 / 400) * 400);
  for (let i = 0; i < outW; i++) {
    addPin(outW === 1 ? "OUT" : `OUT[${i}]`, outStart + i * outStep, 400);
  }

  return {
    name,
    widthDb,
    heightDb,
    areaUm2: Number((widthDb * DB_UNIT_TO_UM * (heightDb * DB_UNIT_TO_UM)).toFixed(4)),
    pins,
    structure: { name, elements },
  };
}

export const CLEANROOM_STDCELLS: Record<StdCellKind | "FILL_X1" | "IO_PAD", StdCellMacro> = {
  TIELO: buildStdCellMacro("TIELO", 2, [], ["Y"]),
  TIEHI: buildStdCellMacro("TIEHI", 2, [], ["Y"]),
  INV_X1: buildStdCellMacro("INV_X1", 3, ["A"], ["Y"]),
  INV_X2: buildStdCellMacro("INV_X2", 4, ["A"], ["Y"]),
  BUF_X1: buildStdCellMacro("BUF_X1", 4, ["A"], ["Y"]),
  BUF_X2: buildStdCellMacro("BUF_X2", 6, ["A"], ["Y"]),
  BUF_X4: buildStdCellMacro("BUF_X4", 8, ["A"], ["Y"]),
  NAND2_X1: buildStdCellMacro("NAND2_X1", 4, ["A", "B"], ["Y"]),
  NOR2_X1: buildStdCellMacro("NOR2_X1", 4, ["A", "B"], ["Y"]),
  AND2_X1: buildStdCellMacro("AND2_X1", 5, ["A", "B"], ["Y"]),
  OR2_X1: buildStdCellMacro("OR2_X1", 5, ["A", "B"], ["Y"]),
  NAND3_X1: buildStdCellMacro("NAND3_X1", 5, ["A", "B", "C"], ["Y"]),
  NOR3_X1: buildStdCellMacro("NOR3_X1", 5, ["A", "B", "C"], ["Y"]),
  AND3_X1: buildStdCellMacro("AND3_X1", 6, ["A", "B", "C"], ["Y"]),
  OR3_X1: buildStdCellMacro("OR3_X1", 6, ["A", "B", "C"], ["Y"]),
  XOR2_X1: buildStdCellMacro("XOR2_X1", 7, ["A", "B"], ["Y"]),
  XNOR2_X1: buildStdCellMacro("XNOR2_X1", 7, ["A", "B"], ["Y"]),
  MUX2_X1: buildStdCellMacro("MUX2_X1", 7, ["S", "A", "B"], ["Y"]),
  AOI21_X1: buildStdCellMacro("AOI21_X1", 5, ["A1", "A2", "B"], ["Y"]),
  OAI21_X1: buildStdCellMacro("OAI21_X1", 5, ["A1", "A2", "B"], ["Y"]),
  DFF_X1: buildStdCellMacro("DFF_X1", 10, ["D", "CLK"], ["Q"]),
  DFFR_X1: buildStdCellMacro("DFFR_X1", 12, ["D", "CLK", "RST"], ["Q"]),
  SRAM_1RW: buildSramHardMacro("SRAM_1RW", 4, 8),
  PLA_ROM: buildPlaHardMacro("PLA_ROM", 8, 16, 32),
  FILL_X1: buildStdCellMacro("FILL_X1", 1, [], []),
  IO_PAD: buildIoPadMacro(),
};
