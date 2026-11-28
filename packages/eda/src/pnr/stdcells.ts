// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiElement, GdsiiPoint, GdsiiStructure } from "@modelscript/gdsii";
import type { StdCellKind } from "../synth/synthesize.js";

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

  // 3. VDD & GND Metal1 power rails (Layer 5)
  elements.push(rectBoundary(5, 0, 2500, widthDb, heightDb));
  elements.push(rectBoundary(5, 0, 0, widthDb, 300));

  const pins: Record<string, StdCellPin> = {};
  const totalSignalPins = inputNames.length + outputNames.length;
  const xStep = Math.max(400, Math.floor((widthDb - 400) / Math.max(1, totalSignalPins)));

  let pinCursor = 0;
  for (const inName of inputNames) {
    const px = Math.min(widthDb - 200, 200 + pinCursor * xStep);
    // Polysilicon gate stripe (Layer 3)
    elements.push(rectBoundary(3, px - 100, 380, px + 100, 2420));
    // Gate contact cut (Layer 4)
    elements.push(rectBoundary(4, px - 90, 1310, px + 90, 1490));
    // Metal1 pin landing pad (Layer 5)
    elements.push(rectBoundary(5, px - 120, 1280, px + 120, 1520));
    pins[inName] = { xDb: px, yDb: 1400, layer: 5 };
    pinCursor += 1;
  }

  for (const outName of outputNames) {
    const px = Math.min(widthDb - 200, 200 + pinCursor * xStep);
    // Active contacts (Layer 4)
    elements.push(rectBoundary(4, px - 90, 720, px + 90, 900));
    elements.push(rectBoundary(4, px - 90, 1880, px + 90, 2060));
    // Metal1 vertical output strap (Layer 5)
    elements.push(rectBoundary(5, px - 120, 680, px + 120, 2100));
    // Via1 + Metal2 output pin tap (Layers 6, 7)
    elements.push(rectBoundary(6, px - 100, 1300, px + 100, 1500));
    elements.push(rectBoundary(7, px - 120, 1280, px + 120, 1520));
    pins[outName] = { xDb: px, yDb: 1400, layer: 7 };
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

export const CLEANROOM_STDCELLS: Record<StdCellKind | "FILL_X1" | "IO_PAD", StdCellMacro> = {
  TIELO: buildStdCellMacro("TIELO", 2, [], ["Y"]),
  TIEHI: buildStdCellMacro("TIEHI", 2, [], ["Y"]),
  INV_X1: buildStdCellMacro("INV_X1", 3, ["A"], ["Y"]),
  BUF_X1: buildStdCellMacro("BUF_X1", 4, ["A"], ["Y"]),
  NAND2_X1: buildStdCellMacro("NAND2_X1", 4, ["A", "B"], ["Y"]),
  NOR2_X1: buildStdCellMacro("NOR2_X1", 4, ["A", "B"], ["Y"]),
  AND2_X1: buildStdCellMacro("AND2_X1", 5, ["A", "B"], ["Y"]),
  OR2_X1: buildStdCellMacro("OR2_X1", 5, ["A", "B"], ["Y"]),
  XOR2_X1: buildStdCellMacro("XOR2_X1", 7, ["A", "B"], ["Y"]),
  MUX2_X1: buildStdCellMacro("MUX2_X1", 7, ["S", "A", "B"], ["Y"]),
  DFF_X1: buildStdCellMacro("DFF_X1", 10, ["D", "CLK"], ["Q"]),
  DFFR_X1: buildStdCellMacro("DFFR_X1", 12, ["D", "CLK", "RST"], ["Q"]),
  FILL_X1: buildStdCellMacro("FILL_X1", 1, [], []),
  IO_PAD: buildIoPadMacro(),
};
