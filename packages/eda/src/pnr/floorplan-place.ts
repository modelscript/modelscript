// SPDX-License-Identifier: AGPL-3.0-or-later

import type { MappedGateCell, MappedGateNetlist } from "../synth/synthesize.js";
import { runElectrostaticGlobalPlacement } from "./electrostatic-place.js";
import { CLEANROOM_STDCELLS, ROW_HEIGHT_DB, SITE_WIDTH_DB, type StdCellMacro } from "./stdcells.js";

export interface PlacedCellInstance {
  id: string;
  cellType: string;
  macro: StdCellMacro;
  xDb: number;
  yDb: number;
  rowIndex: number;
  reflectX: boolean;
  inputs: Record<string, string>;
  outputs: Record<string, string>;
}

export interface PlacedIoPin {
  name: string;
  direction: "input" | "output";
  xDb: number;
  yDb: number;
  padXDb: number;
  padYDb: number;
}

export interface PlacementResult {
  netlist: MappedGateNetlist;
  coreX0Db: number;
  coreY0Db: number;
  coreWidthDb: number;
  coreHeightDb: number;
  dieWidthDb: number;
  dieHeightDb: number;
  numRows: number;
  utilization: number;
  cells: PlacedCellInstance[];
  fillers: Array<{ xDb: number; yDb: number; reflectX: boolean }>;
  ioPins: PlacedIoPin[];
  hpwlUm: number;
}

export function getPlacedPinPosition(
  cell: PlacedCellInstance,
  pinName: string,
): { xDb: number; yDb: number; layer: number } {
  const pin = cell.macro.pins[pinName] ?? Object.values(cell.macro.pins)[0] ?? { xDb: 200, yDb: 1400, layer: 5 };
  return {
    xDb: cell.xDb + pin.xDb,
    yDb: cell.reflectX ? cell.yDb - pin.yDb : cell.yDb + pin.yDb,
    layer: pin.layer,
  };
}

/**
 * Floorplans and places a synthesized gate netlist into alternating CMOS standard-cell rows
 * using either quadratic force-directed relaxation or Neumann Poisson electrostatic global placement
 * followed by zero-overlap legalization.
 */
export function placeGateNetlist(
  netlist: MappedGateNetlist,
  options?: {
    utilization?: number | undefined;
    aspectRatio?: number | undefined;
    placerMode?: "force" | "electrostatic" | "auto" | undefined;
  },
): PlacementResult {
  const utilization = Math.min(0.9, Math.max(0.2, options?.utilization ?? 0.65));
  const aspectRatio = Math.max(0.4, Math.min(2.5, options?.aspectRatio ?? 1.0));

  const macros = netlist.cells.map((c: MappedGateCell) => CLEANROOM_STDCELLS[c.cellType]);
  const totalCellWidthDb = macros.reduce((acc, m) => acc + m.widthDb, 0);
  const maxCellWidthDb = macros.reduce((acc, m) => Math.max(acc, m.widthDb), SITE_WIDTH_DB * 4);

  const targetCoreAreaDb2 =
    Math.max(totalCellWidthDb * ROW_HEIGHT_DB, 16 * SITE_WIDTH_DB * ROW_HEIGHT_DB) / utilization;
  const idealHeightDb = Math.sqrt(targetCoreAreaDb2 / aspectRatio);
  const numRows = Math.max(2, Math.round(idealHeightDb / ROW_HEIGHT_DB));
  const rawRowWidth = Math.max(maxCellWidthDb * 2, Math.ceil(totalCellWidthDb / (numRows * utilization)));
  const coreWidthDb = Math.ceil(rawRowWidth / SITE_WIDTH_DB) * SITE_WIDTH_DB;
  const coreHeightDb = numRows * ROW_HEIGHT_DB;

  const padMarginDb = 10000; // 10 um ring for IO pads + seal ring
  const coreX0Db = padMarginDb;
  const coreY0Db = padMarginDb;
  const dieWidthDb = coreWidthDb + 2 * padMarginDb;
  const dieHeightDb = coreHeightDb + 2 * padMarginDb;

  // Place perimeter IO pins (inputs along left/top, outputs along right/bottom)
  const ioPins: PlacedIoPin[] = [];
  const inCount = Math.max(1, netlist.inputs.length);
  netlist.inputs.forEach((name, idx) => {
    const frac = (idx + 0.5) / inCount;
    const py = Math.round(coreY0Db + frac * coreHeightDb);
    ioPins.push({
      name,
      direction: "input",
      xDb: coreX0Db - 800,
      yDb: py,
      padXDb: 2000,
      padYDb: Math.max(8000, Math.min(dieHeightDb - 14000, py - 3000)),
    });
  });

  const outCount = Math.max(1, netlist.outputs.length);
  netlist.outputs.forEach((name, idx) => {
    const frac = (idx + 0.5) / outCount;
    const py = Math.round(coreY0Db + frac * coreHeightDb);
    ioPins.push({
      name,
      direction: "output",
      xDb: coreX0Db + coreWidthDb + 800,
      yDb: py,
      padXDb: dieWidthDb - 8000,
      padYDb: Math.max(8000, Math.min(dieHeightDb - 14000, py - 3000)),
    });
  });

  const ioPinPos = new Map(ioPins.map((p) => [p.name, { x: p.xDb, y: p.yDb }]));

  // Build net -> connected cell indices for force-directed global placement
  const netToCells = new Map<string, number[]>();
  netlist.cells.forEach((c, idx) => {
    for (const net of [...Object.values(c.inputs), ...Object.values(c.outputs)]) {
      const arr = netToCells.get(net) ?? [];
      arr.push(idx);
      netToCells.set(net, arr);
    }
  });

  const mode = options?.placerMode ?? "auto";
  const useElectrostatic = mode === "electrostatic" || (mode === "auto" && netlist.cells.length > 200);

  let cx: Float64Array;
  let cy: Float64Array;

  if (useElectrostatic) {
    const elec = runElectrostaticGlobalPlacement(netlist, {
      macros,
      ioPinPos,
      coreX0Db,
      coreY0Db,
      coreWidthDb,
      coreHeightDb,
    });
    cx = elec.cx;
    cy = elec.cy;
  } else {
    cx = new Float64Array(netlist.cells.length);
    cy = new Float64Array(netlist.cells.length);
    for (let i = 0; i < netlist.cells.length; i++) {
      const frac = (i + 0.5) / Math.max(1, netlist.cells.length);
      cx[i] = coreX0Db + (((i * 7) % 11) / 11) * (coreWidthDb * 0.6) + coreWidthDb * 0.2;
      cy[i] = coreY0Db + frac * coreHeightDb;
    }

    // 25 quadratic barycenter relaxation iterations
    for (let iter = 0; iter < 25; iter++) {
      for (let i = 0; i < netlist.cells.length; i++) {
        const c = netlist.cells[i]!;
        let sumX = 0;
        let sumY = 0;
        let weight = 0;
        for (const net of [...Object.values(c.inputs), ...Object.values(c.outputs)]) {
          const anchor = ioPinPos.get(net);
          if (anchor) {
            sumX += anchor.x * 2;
            sumY += anchor.y * 2;
            weight += 2;
          }
          const peers = netToCells.get(net);
          if (peers) {
            for (const pIdx of peers) {
              if (pIdx === i) continue;
              sumX += cx[pIdx]!;
              sumY += cy[pIdx]!;
              weight += 1;
            }
          }
        }
        if (weight > 0) {
          const wCell = macros[i]!.widthDb;
          cx[i] = Math.max(coreX0Db + wCell * 0.5, Math.min(coreX0Db + coreWidthDb - wCell * 0.5, sumX / weight));
          cy[i] = Math.max(coreY0Db, Math.min(coreY0Db + coreHeightDb - ROW_HEIGHT_DB, sumY / weight));
        }
      }
    }
  }

  // Abacus-style row legalization with capacity spillover
  const rowBuckets: Array<Array<{ idx: number; targetX: number; widthDb: number }>> = Array.from(
    { length: numRows },
    () => [],
  );
  const rowUsedW = new Int32Array(numRows);

  const cellOrder = netlist.cells.map((_, i) => i).sort((a, b) => cy[a]! - cy[b]! || cx[a]! - cx[b]!);
  for (const idx of cellOrder) {
    const macro = macros[idx]!;
    let bestRow = Math.max(0, Math.min(numRows - 1, Math.round((cy[idx]! - coreY0Db) / ROW_HEIGHT_DB)));
    if (rowUsedW[bestRow]! + macro.widthDb > coreWidthDb) {
      let minUsed = Infinity;
      for (let r = 0; r < numRows; r++) {
        if (rowUsedW[r]! + macro.widthDb <= coreWidthDb && rowUsedW[r]! < minUsed) {
          minUsed = rowUsedW[r]!;
          bestRow = r;
        }
      }
    }
    rowBuckets[bestRow]!.push({ idx, targetX: cx[idx]! - macro.widthDb * 0.5, widthDb: macro.widthDb });
    rowUsedW[bestRow] = rowUsedW[bestRow]! + macro.widthDb;
  }

  const placedCells: PlacedCellInstance[] = [];
  const fillers: Array<{ xDb: number; yDb: number; reflectX: boolean }> = [];
  const fillerW = CLEANROOM_STDCELLS.FILL_X1.widthDb;

  for (let r = 0; r < numRows; r++) {
    const bucket = rowBuckets[r]!.sort((a, b) => a.targetX - b.targetX);
    const reflectX = r % 2 === 1;
    const rowYDb = reflectX ? coreY0Db + (r + 1) * ROW_HEIGHT_DB : coreY0Db + r * ROW_HEIGHT_DB;
    let xCursor = coreX0Db;
    let remainingRowW = bucket.reduce((acc, it) => acc + it.widthDb, 0);

    for (const item of bucket) {
      remainingRowW -= item.widthDb;
      const snappedTarget =
        coreX0Db + Math.max(0, Math.round((item.targetX - coreX0Db) / SITE_WIDTH_DB)) * SITE_WIDTH_DB;
      const maxAllowX = Math.max(xCursor, coreX0Db + coreWidthDb - item.widthDb - remainingRowW);
      const cellX = Math.max(xCursor, Math.min(maxAllowX, snappedTarget));

      // Fill gap before cell
      while (xCursor + fillerW <= cellX) {
        fillers.push({ xDb: xCursor, yDb: rowYDb, reflectX });
        xCursor += fillerW;
      }

      const rawCell = netlist.cells[item.idx]!;
      const macro = macros[item.idx]!;
      placedCells.push({
        id: rawCell.id,
        cellType: rawCell.cellType,
        macro,
        xDb: cellX,
        yDb: rowYDb,
        rowIndex: r,
        reflectX,
        inputs: rawCell.inputs,
        outputs: rawCell.outputs,
      });
      xCursor = cellX + item.widthDb;
    }

    while (xCursor + fillerW <= coreX0Db + coreWidthDb) {
      fillers.push({ xDb: xCursor, yDb: rowYDb, reflectX });
      xCursor += fillerW;
    }
  }

  // Compute post-legalization HPWL
  const netBounds = new Map<string, { minX: number; maxX: number; minY: number; maxY: number }>();
  const addNetPt = (net: string, x: number, y: number) => {
    const b = netBounds.get(net);
    if (!b) netBounds.set(net, { minX: x, maxX: x, minY: y, maxY: y });
    else {
      if (x < b.minX) b.minX = x;
      if (x > b.maxX) b.maxX = x;
      if (y < b.minY) b.minY = y;
      if (y > b.maxY) b.maxY = y;
    }
  };
  for (const io of ioPins) addNetPt(io.name, io.xDb, io.yDb);
  for (const pc of placedCells) {
    for (const [pin, net] of [...Object.entries(pc.inputs), ...Object.entries(pc.outputs)]) {
      const pos = getPlacedPinPosition(pc, pin);
      addNetPt(net, pos.xDb, pos.yDb);
    }
  }
  let hpwlDb = 0;
  for (const b of netBounds.values()) {
    hpwlDb += b.maxX - b.minX + (b.maxY - b.minY);
  }

  const actualUtil = totalCellWidthDb / Math.max(1, coreWidthDb * numRows);
  return {
    netlist,
    coreX0Db,
    coreY0Db,
    coreWidthDb,
    coreHeightDb,
    dieWidthDb,
    dieHeightDb,
    numRows,
    utilization: Number(actualUtil.toFixed(3)),
    cells: placedCells,
    fillers,
    ioPins,
    hpwlUm: Number((hpwlDb * 1e-3).toFixed(2)),
  };
}
