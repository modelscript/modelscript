// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiElement } from "@modelscript/gdsii";
import { edaHpwlAndForceStepWasm } from "@modelscript/runtime";
import type { MappedGateCell, MappedGateNetlist } from "../synth/synthesize.js";
import { runElectrostaticGlobalPlacement, type CellRegionBox } from "./electrostatic-place.js";
import {
  buildPlaHardMacro,
  buildRegFileHardMacro,
  buildSramHardMacro,
  CLEANROOM_STDCELLS,
  ROW_HEIGHT_DB,
  SITE_WIDTH_DB,
  type StdCellMacro,
} from "./stdcells.js";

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

export interface PlacementRoutingChannel {
  x0Db: number;
  y0Db: number;
  x1Db: number;
  y1Db: number;
  orientation: "horizontal" | "vertical";
}

export interface PlacedTapCell {
  name: string;
  xDb: number;
  yDb: number;
  reflectX: boolean;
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
  siteWidthDb?: number | undefined;
  rowHeightDb?: number | undefined;
  utilization: number;
  cells: PlacedCellInstance[];
  fillers: Array<{ xDb: number; yDb: number; reflectX: boolean }>;
  tapCells?: PlacedTapCell[] | undefined;
  ioPins: PlacedIoPin[];
  hpwlUm: number;
  /** Optional reserved inter-region whitespace routing channels. */
  routingChannels?: PlacementRoutingChannel[] | undefined;
}

export interface PlacementRegion {
  /** Functional group name matching `MappedGateCell.regionGroup` (e.g. `"pla"`, `"control"`, `"datapath"`, `"alu"`). */
  group: string;
  /** Normalized bounding box in core coordinates [0..1]. */
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  /** Soft fence attraction strength in [0.1..2.0] (default: 0.55). */
  strength?: number | undefined;
}

export interface IoPinConstraint {
  edge: "north" | "south" | "east" | "west";
  order?: number | undefined;
}

export interface PlaceGateNetlistOptions {
  utilization?: number | undefined;
  aspectRatio?: number | undefined;
  placerMode?: "force" | "electrostatic" | "auto" | undefined;
  cellMacros?: Partial<Record<string, StdCellMacro>> | undefined;
  siteWidthDb?: number | undefined;
  rowHeightDb?: number | undefined;
  warmStartCoords?: ReadonlyMap<string, { xDb: number; yDb: number; rowIndex?: number | undefined }> | undefined;
  fixedCoreBounds?: { coreWidthDb: number; coreHeightDb: number; numRows: number } | undefined;
  /** Enable automatic hierarchical floorplan regions & bit-slice alignment (default: `true`). */
  structuredFloorplan?: boolean | undefined;
  /** Explicit normalized placement regions overriding auto-derived floorplan zones. */
  regions?: readonly PlacementRegion[] | undefined;
  /** Align vector datapath cells by bit index into vertical columns or horizontal stripes (default: `true` when structured). */
  bitSliceAlignment?: boolean | undefined;
  /** Bit-slice lane orientation: `"horizontal"` (classic 6502/ARM1 8-stripe datapath) or `"vertical"` columns. */
  bitSliceAxis?: "horizontal" | "vertical" | undefined;
  /** Reserve open inter-region whitespace gutters for parallel bus routing (default: `2` rows when structured). */
  routingChannelRows?: number | undefined;
  /** Group multi-bit IO buses contiguously around the pad ring (default: `true`). */
  busGroupedIo?: boolean | undefined;
  /** Optional per-port or per-bus-root IO edge assignment constraints. */
  ioPinConstraints?: Record<string, IoPinConstraint> | undefined;
  /** Optional foundry well-tap cell macro name (e.g. `"sky130_fd_sc_hd__tapvpwrvgnd_1"`). */
  tapCellName?: string | undefined;
  /** Horizontal spacing between staggered well-tap columns in db units (default: `14000` = 14 um). */
  tapCellPitchDb?: number | undefined;
  checkCancelled?: (() => void) | undefined;
}

function buildPlacementResult(
  netlist: MappedGateNetlist,
  placedCells: PlacedCellInstance[],
  fillers: Array<{ xDb: number; yDb: number; reflectX: boolean }>,
  ioPins: PlacedIoPin[],
  coreX0Db: number,
  coreY0Db: number,
  coreWidthDb: number,
  coreHeightDb: number,
  dieWidthDb: number,
  dieHeightDb: number,
  numRows: number,
  totalOccupiedRowWidthDb: number,
  siteWidthDb = SITE_WIDTH_DB,
  rowHeightDb = ROW_HEIGHT_DB,
): PlacementResult {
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
    for (const [pin, net] of Object.entries(pc.inputs)) {
      const pos = getPlacedPinPosition(pc, pin);
      addNetPt(net, pos.xDb, pos.yDb);
    }
    for (const [pin, net] of Object.entries(pc.outputs)) {
      const pos = getPlacedPinPosition(pc, pin);
      addNetPt(net, pos.xDb, pos.yDb);
    }
  }
  let hpwlDb = 0;
  for (const b of netBounds.values()) {
    hpwlDb += b.maxX - b.minX + (b.maxY - b.minY);
  }

  const actualUtil = totalOccupiedRowWidthDb / Math.max(1, coreWidthDb * numRows);
  return {
    netlist,
    coreX0Db,
    coreY0Db,
    coreWidthDb,
    coreHeightDb,
    dieWidthDb,
    dieHeightDb,
    numRows,
    siteWidthDb,
    rowHeightDb,
    utilization: Number(actualUtil.toFixed(3)),
    cells: placedCells,
    fillers,
    ioPins,
    hpwlUm: Number((hpwlDb * 1e-3).toFixed(2)),
  };
}

function finalizePlacementResult(
  netlist: MappedGateNetlist,
  rowBuckets: ReadonlyArray<ReadonlyArray<{ idx: number; cellX: number }>>,
  macros: readonly StdCellMacro[],
  ioPins: PlacedIoPin[],
  fillerW: number,
  coreX0Db: number,
  coreY0Db: number,
  coreWidthDb: number,
  coreHeightDb: number,
  dieWidthDb: number,
  dieHeightDb: number,
  rowHeightDb: number,
  numRows: number,
  totalCellWidthDb: number,
  siteWidthDb = SITE_WIDTH_DB,
): PlacementResult {
  const placedCells: PlacedCellInstance[] = [];
  const fillers: Array<{ xDb: number; yDb: number; reflectX: boolean }> = [];

  for (let r = 0; r < numRows; r++) {
    const bucket = rowBuckets[r]!;
    const reflectX = r % 2 === 1;
    const rowYDb = reflectX ? coreY0Db + (r + 1) * rowHeightDb : coreY0Db + r * rowHeightDb;
    let xCursor = coreX0Db;

    for (const item of bucket) {
      while (xCursor + fillerW <= item.cellX) {
        fillers.push({ xDb: xCursor, yDb: rowYDb, reflectX });
        xCursor += fillerW;
      }
      const rawCell = netlist.cells[item.idx]!;
      const macro = macros[item.idx]!;
      placedCells.push({
        id: rawCell.id,
        cellType: rawCell.cellType,
        macro,
        xDb: item.cellX,
        yDb: rowYDb,
        rowIndex: r,
        reflectX,
        inputs: rawCell.inputs,
        outputs: rawCell.outputs,
      });
      xCursor = item.cellX + macro.widthDb;
    }

    while (xCursor + fillerW <= coreX0Db + coreWidthDb) {
      fillers.push({ xDb: xCursor, yDb: rowYDb, reflectX });
      xCursor += fillerW;
    }
  }

  return buildPlacementResult(
    netlist,
    placedCells,
    fillers,
    ioPins,
    coreX0Db,
    coreY0Db,
    coreWidthDb,
    coreHeightDb,
    dieWidthDb,
    dieHeightDb,
    numRows,
    totalCellWidthDb,
    siteWidthDb,
    rowHeightDb,
  );
}

function reserveStaggeredTapCells(
  tapMacro: StdCellMacro,
  tapPitchDb: number,
  numRows: number,
  sitesPerRow: number,
  siteWidthDb: number,
  rowHeightDb: number,
  coreX0Db: number,
  coreY0Db: number,
  rowSiteOcc: Uint8Array,
  rowFreeSites?: Int32Array,
): PlacedTapCell[] {
  const tapCells: PlacedTapCell[] = [];
  const tapSites = Math.max(1, Math.ceil(tapMacro.widthDb / siteWidthDb));
  const pitchSites = Math.max(tapSites + 2, Math.round(tapPitchDb / siteWidthDb));
  const staggerSites = Math.floor(pitchSites * 0.5);
  for (let r = 0; r < numRows; r++) {
    const reflectX = r % 2 === 1;
    const rowYDb = reflectX ? coreY0Db + (r + 1) * rowHeightDb : coreY0Db + r * rowHeightDb;
    const rowBase = r * sitesPerRow;
    const startSite = r % 2 === 1 ? staggerSites : Math.min(2, Math.max(0, sitesPerRow - tapSites));
    for (let s = startSite; s + tapSites <= sitesPerRow; s += pitchSites) {
      let free = true;
      for (let k = 0; k < tapSites; k++) {
        if (rowSiteOcc[rowBase + s + k] !== 0) {
          free = false;
          break;
        }
      }
      if (!free) continue;
      for (let k = 0; k < tapSites; k++) {
        rowSiteOcc[rowBase + s + k] = 1;
        if (rowFreeSites) rowFreeSites[r] = rowFreeSites[r]! - 1;
      }
      tapCells.push({
        name: tapMacro.name,
        xDb: coreX0Db + s * siteWidthDb,
        yDb: rowYDb,
        reflectX,
      });
    }
  }
  return tapCells;
}

/**
 * Legalizes designs containing multi-row hard macros (e.g. `SRAM_1RW`) using a 2D site-occupancy
 * grid so macro footprints (plus optional 1-site lateral halo) are never overlapped by standard cells
 * or `FILL_X1` fillers.
 */
function legalizeWithMultiRowMacros(
  netlist: MappedGateNetlist,
  macros: readonly StdCellMacro[],
  cx: Float64Array,
  cy: Float64Array,
  ioPins: PlacedIoPin[],
  fillerW: number,
  siteWidthDb: number,
  rowHeightDb: number,
  coreX0Db: number,
  coreY0Db: number,
  coreWidthDb: number,
  coreHeightDb: number,
  dieWidthDb: number,
  dieHeightDb: number,
  numRows: number,
  totalOccupiedRowWidthDb: number,
  checkCancelled?: () => void,
  legalizeOpts?: {
    routingChannelRows?: number | undefined;
    bitSliceTargetX?: Float64Array | undefined;
    bitSliceTargetY?: Float64Array | undefined;
    cellRegions?: ReadonlyArray<CellRegionBox | null> | undefined;
    tapMacro?: StdCellMacro | undefined;
    tapCellPitchDb?: number | undefined;
  },
): PlacementResult {
  const sitesPerRow = Math.max(1, Math.floor(coreWidthDb / siteWidthDb));
  // 0 = free, 1 = cell/macro body, 2 = 1-site lateral halo around multi-row macro
  const rowSiteOcc = new Uint8Array(numRows * sitesPerRow);
  const rowFreeSites = new Int32Array(numRows);
  rowFreeSites.fill(sitesPerRow);

  const multiRowIndices: number[] = [];
  const stdCellIndices: number[] = [];
  for (let i = 0; i < netlist.cells.length; i++) {
    if (macros[i]!.heightDb > rowHeightDb) {
      multiRowIndices.push(i);
    } else {
      stdCellIndices.push(i);
    }
  }

  multiRowIndices.sort((a, b) => {
    const ma = macros[a]!;
    const mb = macros[b]!;
    const areaA = Math.ceil(ma.heightDb / rowHeightDb) * Math.ceil(ma.widthDb / siteWidthDb);
    const areaB = Math.ceil(mb.heightDb / rowHeightDb) * Math.ceil(mb.widthDb / siteWidthDb);
    return areaB - areaA || cy[a]! - cy[b]! || cx[a]! - cx[b]!;
  });

  const placedCells: PlacedCellInstance[] = [];

  const findMacroSlot = (
    macroRows: number,
    macroSites: number,
    tRow: number,
    tSite: number,
    requireHalo: boolean,
  ): { bestR: number; bestS: number } => {
    const maxStartRow = numRows - macroRows;
    const maxStartSite = sitesPerRow - macroSites;
    if (maxStartRow < 0 || maxStartSite < 0) return { bestR: -1, bestS: -1 };

    let bestR = -1;
    let bestS = -1;
    let bestCostDb = Infinity;
    const maxRowRadius = Math.max(tRow, maxStartRow - tRow);

    for (let dr = 0; dr <= maxRowRadius; dr++) {
      if (dr * rowHeightDb >= bestCostDb) break;
      const rowCands = dr === 0 ? [tRow] : [tRow - dr, tRow + dr];
      for (const r of rowCands) {
        if (r < 0 || r > maxStartRow) continue;
        const rowCost = dr * rowHeightDb;
        const maxSiteDist = Math.max(tSite, maxStartSite - tSite);
        for (let ds = 0; ds <= maxSiteDist; ds++) {
          const candCost = rowCost + ds * siteWidthDb;
          if (candCost >= bestCostDb) break;
          const siteCands = ds === 0 ? [tSite] : [tSite - ds, tSite + ds];
          let foundInRow = false;
          for (const s of siteCands) {
            if (s < 0 || s > maxStartSite) continue;
            const sLo = requireHalo && s > 0 ? s - 1 : s;
            const sHi = requireHalo && s + macroSites < sitesPerRow ? s + macroSites + 1 : s + macroSites;
            let free = true;
            for (let mr = r; mr < r + macroRows && free; mr++) {
              const rowBase = mr * sitesPerRow;
              for (let ms = sLo; ms < sHi; ms++) {
                if (rowSiteOcc[rowBase + ms] !== 0) {
                  free = false;
                  break;
                }
              }
            }
            if (free) {
              bestR = r;
              bestS = s;
              bestCostDb = candCost;
              foundInRow = true;
              break;
            }
          }
          if (foundInRow) break;
        }
      }
    }
    return { bestR, bestS };
  };

  for (let mi = 0; mi < multiRowIndices.length; mi++) {
    if ((mi & 15) === 0) checkCancelled?.();
    const idx = multiRowIndices[mi]!;
    const rawCell = netlist.cells[idx]!;
    const macro = macros[idx]!;
    const macroRows = Math.max(1, Math.ceil(macro.heightDb / rowHeightDb));
    const macroSites = Math.max(1, Math.ceil(macro.widthDb / siteWidthDb));
    const maxStartRow = Math.max(0, numRows - macroRows);
    const maxStartSite = Math.max(0, sitesPerRow - macroSites);

    const tRow = Math.max(0, Math.min(maxStartRow, Math.round((cy[idx]! - coreY0Db) / rowHeightDb)));
    const tSite = Math.max(
      0,
      Math.min(maxStartSite, Math.round((cx[idx]! - macro.widthDb * 0.5 - coreX0Db) / siteWidthDb)),
    );

    let slot = findMacroSlot(macroRows, macroSites, tRow, tSite, true);
    if (slot.bestR < 0) {
      slot = findMacroSlot(macroRows, macroSites, tRow, tSite, false);
    }
    if (slot.bestR < 0) {
      // Last-resort clamp if fixedCoreBounds was undersized
      slot = { bestR: Math.min(tRow, maxStartRow), bestS: Math.min(tSite, maxStartSite) };
    }

    const { bestR, bestS } = slot;
    for (let mr = bestR; mr < Math.min(numRows, bestR + macroRows); mr++) {
      const rowBase = mr * sitesPerRow;
      for (let ms = bestS; ms < Math.min(sitesPerRow, bestS + macroSites); ms++) {
        if (rowSiteOcc[rowBase + ms] === 0) rowFreeSites[mr] = rowFreeSites[mr]! - 1;
        rowSiteOcc[rowBase + ms] = 1;
      }
      if (bestS - 1 >= 0 && rowSiteOcc[rowBase + bestS - 1] === 0) {
        rowSiteOcc[rowBase + bestS - 1] = 2;
        rowFreeSites[mr] = rowFreeSites[mr]! - 1;
      }
      if (bestS + macroSites < sitesPerRow && rowSiteOcc[rowBase + bestS + macroSites] === 0) {
        rowSiteOcc[rowBase + bestS + macroSites] = 2;
        rowFreeSites[mr] = rowFreeSites[mr]! - 1;
      }
    }

    placedCells.push({
      id: rawCell.id,
      cellType: rawCell.cellType,
      macro,
      xDb: coreX0Db + bestS * siteWidthDb,
      yDb: coreY0Db + bestR * rowHeightDb,
      rowIndex: bestR,
      reflectX: false,
      inputs: rawCell.inputs,
      outputs: rawCell.outputs,
    });
  }

  // Reserve staggered foundry well-tap cells before placing macros/stdcells so taps never collide
  const tapCells = legalizeOpts?.tapMacro
    ? reserveStaggeredTapCells(
        legalizeOpts.tapMacro,
        legalizeOpts.tapCellPitchDb ?? 14000,
        numRows,
        sitesPerRow,
        siteWidthDb,
        rowHeightDb,
        coreX0Db,
        coreY0Db,
        rowSiteOcc,
        rowFreeSites,
      )
    : [];

  // Reserve explicit inter-region routing gutters (no standard cells or fillers) so buses
  // form clean highways between PLA, Control, Datapath, and ALU blocks.
  const routingChannels: PlacementRoutingChannel[] = [];
  const chRows = legalizeOpts?.routingChannelRows ?? 0;
  if (chRows > 0 && numRows >= 24 && sitesPerRow >= 32) {
    const reserveHorizontalGutter = (startRow: number, count: number) => {
      const r0 = Math.max(2, Math.min(numRows - count - 2, startRow));
      for (let r = r0; r < r0 + count && r < numRows; r++) {
        const rowBase = r * sitesPerRow;
        for (let s = 0; s < sitesPerRow; s++) {
          if (rowSiteOcc[rowBase + s] === 0) {
            rowSiteOcc[rowBase + s] = 2;
            rowFreeSites[r] = rowFreeSites[r]! - 1;
          }
        }
      }
      routingChannels.push({
        x0Db: coreX0Db,
        y0Db: coreY0Db + r0 * rowHeightDb,
        x1Db: coreX0Db + coreWidthDb,
        y1Db: coreY0Db + (r0 + count) * rowHeightDb,
        orientation: "horizontal",
      });
    };

    // Gutter 1: directly beneath top PLA_ROM macro (if present)
    let plaBottomRow = -1;
    for (const pc of placedCells) {
      if (pc.cellType === "PLA_ROM") {
        plaBottomRow = plaBottomRow < 0 ? pc.rowIndex : Math.min(plaBottomRow, pc.rowIndex);
      }
    }
    if (plaBottomRow >= chRows + 4) {
      reserveHorizontalGutter(plaBottomRow - chRows, chRows);
    }

    // Gutter 2: horizontal bus highway separating Control band from Datapath/ALU band
    const midRow = Math.round(numRows * 0.48);
    reserveHorizontalGutter(midRow, chRows);

    // Gutter 3: vertical bus highway separating SW Datapath from SE ALU in lower half
    const vGutterSites = 4;
    const vStart = Math.max(4, Math.min(sitesPerRow - vGutterSites - 4, Math.round(sitesPerRow * 0.65)));
    for (let r = 0; r < midRow; r++) {
      const rowBase = r * sitesPerRow;
      for (let s = vStart; s < vStart + vGutterSites; s++) {
        if (rowSiteOcc[rowBase + s] === 0) {
          rowSiteOcc[rowBase + s] = 2;
          rowFreeSites[r] = rowFreeSites[r]! - 1;
        }
      }
    }
    routingChannels.push({
      x0Db: coreX0Db + vStart * siteWidthDb,
      y0Db: coreY0Db,
      x1Db: coreX0Db + (vStart + vGutterSites) * siteWidthDb,
      y1Db: coreY0Db + midRow * rowHeightDb,
      orientation: "vertical",
    });
  }

  stdCellIndices.sort((a, b) => cy[a]! - cy[b]! || cx[a]! - cx[b]!);

  const findStdCellSlot = (
    wSites: number,
    tRow: number,
    tSite: number,
    allowHalo: boolean,
    minSiteBound = 0,
    maxSiteBound = sitesPerRow - wSites,
  ): { bestR: number; bestS: number } => {
    const loSite = Math.max(0, minSiteBound);
    const hiSite = Math.min(sitesPerRow - wSites, maxSiteBound);
    if (hiSite < loSite) return { bestR: -1, bestS: -1 };
    const clampedTSite = Math.max(loSite, Math.min(hiSite, tSite));
    let bestR = -1;
    let bestS = -1;
    let bestCostDb = Infinity;
    const maxRowRadius = Math.max(tRow, numRows - 1 - tRow);

    for (let dr = 0; dr <= maxRowRadius; dr++) {
      if (dr * rowHeightDb >= bestCostDb) break;
      const rowCands = dr === 0 ? [tRow] : [tRow - dr, tRow + dr];
      for (const r of rowCands) {
        if (r < 0 || r >= numRows) continue;
        if (!allowHalo && rowFreeSites[r]! < wSites) continue;
        const rowCost = dr * rowHeightDb;
        const rowBase = r * sitesPerRow;
        const maxSiteDist = Math.max(clampedTSite - loSite, hiSite - clampedTSite);
        for (let ds = 0; ds <= maxSiteDist; ds++) {
          const candCost = rowCost + ds * siteWidthDb;
          if (candCost >= bestCostDb) break;
          const siteCands = ds === 0 ? [clampedTSite] : [clampedTSite - ds, clampedTSite + ds];
          let foundInRow = false;
          for (const s of siteCands) {
            if (s < loSite || s > hiSite) continue;
            let free = true;
            for (let k = 0; k < wSites; k++) {
              const occ = rowSiteOcc[rowBase + s + k]!;
              if (allowHalo ? occ === 1 : occ !== 0) {
                free = false;
                break;
              }
            }
            if (free) {
              bestR = r;
              bestS = s;
              bestCostDb = candCost;
              foundInRow = true;
              break;
            }
          }
          if (foundInRow) break;
        }
      }
    }
    return { bestR, bestS };
  };

  const commitStdCell = (idx: number, bestR: number, bestS: number): void => {
    const rawCell = netlist.cells[idx]!;
    const macro = macros[idx]!;
    const wSites = Math.max(1, Math.ceil(macro.widthDb / siteWidthDb));
    const bestBase = bestR * sitesPerRow;
    for (let k = 0; k < wSites && bestS + k < sitesPerRow; k++) {
      if (rowSiteOcc[bestBase + bestS + k] === 0) {
        rowFreeSites[bestR] = rowFreeSites[bestR]! - 1;
      }
      rowSiteOcc[bestBase + bestS + k] = 1;
    }
    const reflectX = bestR % 2 === 1;
    const rowYDb = reflectX ? coreY0Db + (bestR + 1) * rowHeightDb : coreY0Db + bestR * rowHeightDb;
    placedCells.push({
      id: rawCell.id,
      cellType: rawCell.cellType,
      macro,
      xDb: coreX0Db + bestS * siteWidthDb,
      yDb: rowYDb,
      rowIndex: bestR,
      reflectX,
      inputs: rawCell.inputs,
      outputs: rawCell.outputs,
    });
  };

  // Structured Register-Bank Pass:
  // - When `bitSliceTargetY` is active (horizontal 8-stripe datapath like MOS 6502): align bits of each
  //   vector register into a crisp VERTICAL column (same X site, each bit on its horizontal bit-slice row).
  // - Otherwise (vertical bit-slice columns): align bits of each vector register onto the same horizontal row.
  const placedMask = new Uint8Array(netlist.cells.length);
  const bitSliceTargetX = legalizeOpts?.bitSliceTargetX;
  const bitSliceTargetY = legalizeOpts?.bitSliceTargetY;
  if (bitSliceTargetX || bitSliceTargetY) {
    const regBanks = new Map<string, Array<{ idx: number; bit: number }>>();
    for (const idx of stdCellIndices) {
      const c = netlist.cells[idx]!;
      if (c.cellType !== "DFF_X1" && c.cellType !== "DFFR_X1") continue;
      if (c.bitSlice === undefined) continue;
      const qNet = c.outputs["Q"];
      if (!qNet) continue;
      const m = /^(.+)\[(\d+)\]$/.exec(qNet);
      if (!m) continue;
      const bankKey = `${m[1]!}::${Math.floor(Number(m[2]) / 8)}`;
      let list = regBanks.get(bankKey);
      if (!list) {
        list = [];
        regBanks.set(bankKey, list);
      }
      list.push({ idx, bit: Number(m[2]) });
    }
    const laneHalfSites = Math.max(8, Math.round(sitesPerRow / 14));
    for (const bank of regBanks.values()) {
      if (bank.length < 4) continue;
      bank.sort((a, b) => a.bit - b.bit);
      if (bitSliceTargetY) {
        // Horizontal bit-slices: lock all bits of this register to one vertical column X, each on its bit-slice row
        let sumX = 0;
        for (const item of bank) {
          const sx = bitSliceTargetX ? bitSliceTargetX[item.idx]! : Number.NaN;
          sumX += Number.isFinite(sx) ? sx : cx[item.idx]!;
        }
        const colTargetX = sumX / bank.length;
        for (const { idx } of bank) {
          const macro = macros[idx]!;
          const wSites = Math.max(1, Math.ceil(macro.widthDb / siteWidthDb));
          const maxStartSite = Math.max(0, sitesPerRow - wSites);
          const sy = bitSliceTargetY[idx]!;
          const targetY = Number.isFinite(sy) ? sy : cy[idx]!;
          const tRow = Math.max(0, Math.min(numRows - 1, Math.round((targetY - coreY0Db) / rowHeightDb)));
          const tSite = Math.max(
            0,
            Math.min(maxStartSite, Math.round((colTargetX - macro.widthDb * 0.5 - coreX0Db) / siteWidthDb)),
          );
          let slot = findStdCellSlot(wSites, tRow, tSite, false, tSite - 6, tSite + 6);
          if (slot.bestR < 0) slot = findStdCellSlot(wSites, tRow, tSite, false);
          if (slot.bestR < 0) slot = findStdCellSlot(wSites, tRow, tSite, true);
          if (slot.bestR < 0) slot = { bestR: tRow, bestS: tSite };
          commitStdCell(idx, slot.bestR, slot.bestS);
          placedMask[idx] = 1;
        }
      } else {
        let sumY = 0;
        for (const item of bank) sumY += cy[item.idx]!;
        const bankTargetRow = Math.max(
          0,
          Math.min(numRows - 1, Math.round((sumY / bank.length - coreY0Db) / rowHeightDb)),
        );
        let chosenRow = bankTargetRow;
        const totalBankSites = bank.reduce(
          (acc, it) => acc + Math.max(1, Math.ceil(macros[it.idx]!.widthDb / siteWidthDb)),
          0,
        );
        for (let dr = 0; dr < numRows; dr++) {
          const cands = dr === 0 ? [bankTargetRow] : [bankTargetRow - dr, bankTargetRow + dr];
          let found = false;
          for (const r of cands) {
            if (r >= 0 && r < numRows && rowFreeSites[r]! >= totalBankSites) {
              chosenRow = r;
              found = true;
              break;
            }
          }
          if (found) break;
        }
        for (const { idx } of bank) {
          const macro = macros[idx]!;
          const wSites = Math.max(1, Math.ceil(macro.widthDb / siteWidthDb));
          const maxStartSite = Math.max(0, sitesPerRow - wSites);
          const sx = bitSliceTargetX ? bitSliceTargetX[idx]! : Number.NaN;
          const targetX = Number.isFinite(sx) ? sx : cx[idx]!;
          const tSite = Math.max(
            0,
            Math.min(maxStartSite, Math.round((targetX - macro.widthDb * 0.5 - coreX0Db) / siteWidthDb)),
          );
          let slot = findStdCellSlot(wSites, chosenRow, tSite, false, tSite - laneHalfSites, tSite + laneHalfSites);
          if (slot.bestR < 0) slot = findStdCellSlot(wSites, chosenRow, tSite, false);
          if (slot.bestR < 0) slot = findStdCellSlot(wSites, chosenRow, tSite, true);
          if (slot.bestR < 0) slot = { bestR: chosenRow, bestS: tSite };
          commitStdCell(idx, slot.bestR, slot.bestS);
          placedMask[idx] = 1;
        }
      }
    }
  }

  const laneHalfSites = Math.max(8, Math.round(sitesPerRow / 14));
  for (let si = 0; si < stdCellIndices.length; si++) {
    if ((si & 255) === 0) checkCancelled?.();
    const idx = stdCellIndices[si]!;
    if (placedMask[idx]) continue;
    const macro = macros[idx]!;
    const wSites = Math.max(1, Math.ceil(macro.widthDb / siteWidthDb));
    const maxStartSite = Math.max(0, sitesPerRow - wSites);
    const tRow = Math.max(0, Math.min(numRows - 1, Math.round((cy[idx]! - coreY0Db) / rowHeightDb)));
    const sx = bitSliceTargetX ? bitSliceTargetX[idx]! : Number.NaN;
    const targetX = Number.isFinite(sx) ? sx : cx[idx]!;
    const tSite = Math.max(
      0,
      Math.min(maxStartSite, Math.round((targetX - macro.widthDb * 0.5 - coreX0Db) / siteWidthDb)),
    );

    let slot = Number.isFinite(sx)
      ? findStdCellSlot(wSites, tRow, tSite, false, tSite - laneHalfSites, tSite + laneHalfSites)
      : { bestR: -1, bestS: -1 };
    if (slot.bestR < 0) {
      slot = findStdCellSlot(wSites, tRow, tSite, false);
    }
    if (slot.bestR < 0) {
      slot = findStdCellSlot(wSites, tRow, tSite, true);
    }
    if (slot.bestR < 0) {
      slot = { bestR: tRow, bestS: tSite };
    }
    commitStdCell(idx, slot.bestR, slot.bestS);
  }

  // On dense large designs (> 1200 cells), distribute single-row cells across local free sites
  // between fixed obstacles (tap cells, multi-row macros, routing channels) to relieve M1/M2 pin congestion.
  if (netlist.cells.length > 1200 && legalizeOpts?.tapMacro) {
    const fixedSite = new Uint8Array(sitesPerRow);
    const tapSites = legalizeOpts?.tapMacro ? Math.max(1, Math.ceil(legalizeOpts.tapMacro.widthDb / siteWidthDb)) : 0;
    const rowSingleCells = Array.from({ length: numRows }, () => [] as PlacedCellInstance[]);
    const rowFixedSpans = Array.from({ length: numRows }, () => [] as Array<{ s0: number; s1: number }>);
    for (const tap of tapCells) {
      const s0 = Math.max(0, Math.round((tap.xDb - coreX0Db) / siteWidthDb));
      const s1 = Math.min(sitesPerRow, s0 + tapSites);
      const tapRow = Math.round((tap.yDb - (tap.reflectX ? rowHeightDb : 0) - coreY0Db) / rowHeightDb);
      if (tapRow >= 0 && tapRow < numRows) rowFixedSpans[tapRow]!.push({ s0, s1 });
    }
    for (const pc of placedCells) {
      if (pc.macro.heightDb > rowHeightDb) {
        const rowsSpan = Math.max(1, Math.ceil(pc.macro.heightDb / rowHeightDb));
        const s0 = Math.max(0, Math.round((pc.xDb - coreX0Db) / siteWidthDb));
        const s1 = Math.min(sitesPerRow, s0 + Math.max(1, Math.ceil(pc.macro.widthDb / siteWidthDb)));
        for (let rr = pc.rowIndex; rr < Math.min(numRows, pc.rowIndex + rowsSpan); rr++) {
          rowFixedSpans[rr]!.push({ s0, s1 });
        }
      } else if (pc.rowIndex >= 0 && pc.rowIndex < numRows) {
        rowSingleCells[pc.rowIndex]!.push(pc);
      }
    }
    for (let r = 0; r < numRows; r++) {
      const cellsInRow = rowSingleCells[r]!;
      if (cellsInRow.length < 2) continue;
      cellsInRow.sort((a, b) => a.xDb - b.xDb);
      const rowBase = r * sitesPerRow;
      fixedSite.fill(0);
      for (let s = 0; s < sitesPerRow; s++) {
        if (rowSiteOcc[rowBase + s] === 2) fixedSite[s] = 1;
      }
      for (const sp of rowFixedSpans[r]!) {
        for (let s = sp.s0; s < sp.s1; s++) fixedSite[s] = 1;
      }
      let segStart = 0;
      let ci = 0;
      while (segStart < sitesPerRow) {
        while (segStart < sitesPerRow && fixedSite[segStart] === 1) segStart++;
        if (segStart >= sitesPerRow) break;
        let segEnd = segStart;
        while (segEnd < sitesPerRow && fixedSite[segEnd] === 0) segEnd++;
        const segCells: PlacedCellInstance[] = [];
        while (ci < cellsInRow.length) {
          const c = cellsInRow[ci]!;
          const cSite = Math.round((c.xDb - coreX0Db) / siteWidthDb);
          if (cSite < segStart) {
            ci++;
            continue;
          }
          if (cSite >= segEnd) break;
          const cw = Math.max(1, Math.ceil(c.macro.widthDb / siteWidthDb));
          if (cSite + cw <= segEnd) segCells.push(c);
          ci++;
        }
        if (segCells.length >= 2) {
          let totalW = 0;
          for (const c of segCells) totalW += Math.max(1, Math.ceil(c.macro.widthDb / siteWidthDb));
          const avail = segEnd - segStart - totalW;
          if (avail >= 1) {
            const firstOldS = Math.round((segCells[0]!.xDb - coreX0Db) / siteWidthDb);
            const lastCell = segCells[segCells.length - 1]!;
            const lastOldEnd =
              Math.round((lastCell.xDb - coreX0Db) / siteWidthDb) +
              Math.max(1, Math.ceil(lastCell.macro.widthDb / siteWidthDb));
            const oldCenter = (firstOldS + lastOldEnd) * 0.5;
            const numGaps = segCells.length - 1;
            const totalGapSites = Math.min(avail, numGaps * 2);
            const newSpan = totalW + totalGapSites;
            let cursor = Math.max(segStart, Math.min(segEnd - newSpan, Math.round(oldCenter - newSpan * 0.5)));
            for (const c of segCells) {
              const oldS = Math.round((c.xDb - coreX0Db) / siteWidthDb);
              const cw = Math.max(1, Math.ceil(c.macro.widthDb / siteWidthDb));
              for (let k = 0; k < cw && oldS + k < sitesPerRow; k++) {
                if (!fixedSite[oldS + k]) rowSiteOcc[rowBase + oldS + k] = 0;
              }
            }
            for (let k = 0; k < segCells.length; k++) {
              const c = segCells[k]!;
              const cw = Math.max(1, Math.ceil(c.macro.widthDb / siteWidthDb));
              c.xDb = coreX0Db + cursor * siteWidthDb;
              for (let j = 0; j < cw && cursor + j < segEnd; j++) rowSiteOcc[rowBase + cursor + j] = 1;
              const gapHere =
                k < numGaps
                  ? Math.floor(((k + 1) * totalGapSites) / numGaps) - Math.floor((k * totalGapSites) / numGaps)
                  : 0;
              cursor += cw + gapHere;
            }
          }
        }
        segStart = segEnd;
      }
    }
  }

  // Emit FILL_X1 fillers across all non-cell gaps in each row (including routing gutters so N-well stays continuous)
  const fillers: Array<{ xDb: number; yDb: number; reflectX: boolean }> = [];
  const fillerSites = Math.max(1, Math.round(fillerW / siteWidthDb));
  for (let r = 0; r < numRows; r++) {
    const reflectX = r % 2 === 1;
    const rowYDb = reflectX ? coreY0Db + (r + 1) * rowHeightDb : coreY0Db + r * rowHeightDb;
    const rowBase = r * sitesPerRow;
    let s = 0;
    while (s < sitesPerRow) {
      if (rowSiteOcc[rowBase + s] === 1) {
        s += 1;
        continue;
      }
      let gapEnd = s + 1;
      while (gapEnd < sitesPerRow && rowSiteOcc[rowBase + gapEnd] !== 1) {
        gapEnd += 1;
      }
      for (let fs = s; fs + fillerSites <= gapEnd; fs += fillerSites) {
        fillers.push({
          xDb: coreX0Db + fs * siteWidthDb,
          yDb: rowYDb,
          reflectX,
        });
      }
      s = gapEnd;
    }
  }

  const res = buildPlacementResult(
    netlist,
    placedCells,
    fillers,
    ioPins,
    coreX0Db,
    coreY0Db,
    coreWidthDb,
    coreHeightDb,
    dieWidthDb,
    dieHeightDb,
    numRows,
    totalOccupiedRowWidthDb,
    siteWidthDb,
    rowHeightDb,
  );
  if (routingChannels.length > 0) {
    res.routingChannels = routingChannels;
  }
  if (tapCells.length > 0) {
    res.tapCells = tapCells;
  }
  return res;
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
export function placeGateNetlist(netlist: MappedGateNetlist, options?: PlaceGateNetlistOptions): PlacementResult {
  const hasPlaInNetlist = netlist.cells.some((c) => c.cellType === "PLA_ROM");
  const defaultAspect = hasPlaInNetlist && options?.structuredFloorplan !== false ? 0.86 : 1.0;
  const utilization = Math.min(0.9, Math.max(0.2, options?.utilization ?? 0.65));
  const aspectRatio = Math.max(0.4, Math.min(2.5, options?.aspectRatio ?? defaultAspect));
  const siteWidthDb = Math.max(10, Math.round(options?.siteWidthDb ?? SITE_WIDTH_DB));
  const rowHeightDb = Math.max(100, Math.round(options?.rowHeightDb ?? ROW_HEIGHT_DB));
  const customMacroCache = new Map<string, StdCellMacro>();
  const resolveMacro = (cell: MappedGateCell): StdCellMacro => {
    const key = cell.macroName ?? cell.cellType;
    const fromOptExact = options?.cellMacros?.[key];
    if (fromOptExact) return fromOptExact;

    const cached = customMacroCache.get(key);
    if (cached) return cached;

    const custom = netlist.customMacros?.[key];
    if (custom) {
      const maybeStruct = (custom as Partial<StdCellMacro>).structure;
      let resolved: StdCellMacro;
      if (maybeStruct) {
        resolved = { name: key, ...custom, structure: maybeStruct };
      } else if (custom.plaInputs !== undefined || cell.cellType === "PLA_ROM") {
        const built = buildPlaHardMacro(
          key,
          custom.plaInputs ?? 8,
          custom.plaOutputs ?? 16,
          custom.plaTerms ?? 32,
          custom.plaTable,
        );
        resolved =
          custom.widthDb > 0 && custom.heightDb > 0 && Object.keys(custom.pins).length > 0
            ? {
                name: key,
                widthDb: custom.widthDb,
                heightDb: custom.heightDb,
                areaUm2: custom.areaUm2,
                pins: custom.pins,
                structure: built.structure,
              }
            : built;
      } else if (custom.addrBits !== undefined || custom.dataWidth !== undefined || cell.cellType === "SRAM_1RW") {
        const built = key.startsWith("REGFILE_")
          ? buildRegFileHardMacro(key, custom.addrBits ?? 2, custom.dataWidth ?? 8)
          : buildSramHardMacro(key, custom.addrBits ?? 4, custom.dataWidth ?? 8);
        resolved =
          custom.widthDb > 0 && custom.heightDb > 0 && Object.keys(custom.pins).length > 0
            ? {
                name: key,
                widthDb: custom.widthDb,
                heightDb: custom.heightDb,
                areaUm2: custom.areaUm2,
                pins: custom.pins,
                structure: built.structure,
              }
            : built;
      } else {
        const elements: GdsiiElement[] = [
          {
            kind: "boundary",
            layer: 5,
            datatype: 0,
            xy: [
              { x: 0, y: 0 },
              { x: custom.widthDb, y: 0 },
              { x: custom.widthDb, y: 300 },
              { x: 0, y: 300 },
              { x: 0, y: 0 },
            ],
          },
        ];
        for (const pin of Object.values(custom.pins)) {
          elements.push({
            kind: "boundary",
            layer: pin.layer,
            datatype: 0,
            xy: [
              { x: pin.xDb - 120, y: pin.yDb - 120 },
              { x: pin.xDb + 120, y: pin.yDb - 120 },
              { x: pin.xDb + 120, y: pin.yDb + 120 },
              { x: pin.xDb - 120, y: pin.yDb + 120 },
              { x: pin.xDb - 120, y: pin.yDb - 120 },
            ],
          });
        }
        resolved = {
          name: key,
          widthDb: custom.widthDb,
          heightDb: custom.heightDb,
          areaUm2: custom.areaUm2,
          pins: custom.pins,
          structure: { name: key, elements },
        };
      }
      customMacroCache.set(key, resolved);
      return resolved;
    }

    const fromOptFallback = cell.macroName ? options?.cellMacros?.[cell.cellType] : undefined;
    if (fromOptFallback) return fromOptFallback;

    return CLEANROOM_STDCELLS[cell.cellType as keyof typeof CLEANROOM_STDCELLS] ?? CLEANROOM_STDCELLS.BUF_X1;
  };

  const macros: StdCellMacro[] = new Array(netlist.cells.length);
  let totalCellWidthDb = 0;
  let totalOccupiedRowWidthDb = 0;
  let maxCellWidthDb = siteWidthDb * 4;
  let maxMacroRows = 1;
  let hasMultiRowMacros = false;
  let multiRowHaloAreaWidthDb = 0;

  for (let i = 0; i < netlist.cells.length; i++) {
    const m = resolveMacro(netlist.cells[i]!);
    macros[i] = m;
    const macroRows = Math.max(1, Math.ceil(m.heightDb / rowHeightDb));
    if (macroRows > 1) {
      hasMultiRowMacros = true;
      if (macroRows > maxMacroRows) maxMacroRows = macroRows;
      multiRowHaloAreaWidthDb += 2 * siteWidthDb * macroRows;
    }
    totalCellWidthDb += m.widthDb;
    totalOccupiedRowWidthDb += m.widthDb * macroRows;
    if (m.widthDb > maxCellWidthDb) maxCellWidthDb = m.widthDb;
  }

  const tapMacro = options?.tapCellName ? options?.cellMacros?.[options.tapCellName] : undefined;
  const tapPitchDb = Math.max(siteWidthDb * 8, options?.tapCellPitchDb ?? 14000);
  const estTapDensity = tapMacro ? tapMacro.widthDb / tapPitchDb : 0;

  const demandWidthDb =
    (hasMultiRowMacros ? totalOccupiedRowWidthDb + multiRowHaloAreaWidthDb : totalCellWidthDb) *
    (1 + estTapDensity * 1.25);
  const targetCoreAreaDb2 = Math.max(demandWidthDb * rowHeightDb, 16 * siteWidthDb * rowHeightDb) / utilization;
  const idealHeightDb = Math.sqrt(targetCoreAreaDb2 / aspectRatio);
  const minIoRows = Math.ceil((Math.max(netlist.inputs.length, netlist.outputs.length) * siteWidthDb) / rowHeightDb);
  const computedNumRows = Math.max(2, minIoRows, maxMacroRows, Math.round(idealHeightDb / rowHeightDb));
  const rawRowWidth = Math.max(
    hasMultiRowMacros ? maxCellWidthDb + 6 * siteWidthDb : maxCellWidthDb * 2,
    Math.ceil(demandWidthDb / (computedNumRows * utilization)),
  );
  const computedCoreWidthDb = Math.ceil(rawRowWidth / siteWidthDb) * siteWidthDb;
  const computedCoreHeightDb = computedNumRows * rowHeightDb;

  const fixed = options?.fixedCoreBounds;
  const fixedFits =
    fixed !== undefined &&
    fixed.numRows >= maxMacroRows &&
    fixed.coreWidthDb >= maxCellWidthDb &&
    fixed.coreHeightDb >= fixed.numRows * rowHeightDb &&
    totalOccupiedRowWidthDb <= fixed.coreWidthDb * fixed.numRows;

  const numRows = fixedFits ? fixed.numRows : computedNumRows;
  const coreWidthDb = fixedFits ? fixed.coreWidthDb : computedCoreWidthDb;
  const coreHeightDb = fixedFits ? fixed.coreHeightDb : computedCoreHeightDb;

  const padMarginDb = Math.ceil(10000 / siteWidthDb) * siteWidthDb; // ~10 um ring snapped to routing track pitch
  const coreX0Db = padMarginDb;
  const coreY0Db = padMarginDb;
  const dieWidthDb = coreWidthDb + 2 * padMarginDb;
  const dieHeightDb = coreHeightDb + 2 * padMarginDb;

  // Place perimeter IO pins snapped to PDK routing track pitch (`siteWidthDb`):
  // Use a 4-sided SOTA ASIC pad ring (West/South inputs, East/North outputs) when >=8 IOs fit cleanly;
  // keep West/East for tiny <8-pin blocks.
  const ioTrackPitch = siteWidthDb;
  const ioTapOffset = 2 * siteWidthDb;
  const ioPins: PlacedIoPin[] = [];
  const totalIoCount = netlist.inputs.length + netlist.outputs.length;
  const useFourSidedRing = totalIoCount >= 8 && coreWidthDb >= 12000 && coreHeightDb >= 12000;
  const edgeClearDb = Math.ceil(2000 / siteWidthDb) * siteWidthDb;
  const spanXDb = Math.max(ioTrackPitch, coreWidthDb - 2 * edgeClearDb);
  const spanYDb = Math.max(ioTrackPitch, coreHeightDb - 2 * edgeClearDb);

  const placeEdge = (
    edge: "west" | "east" | "south" | "north",
    pins: ReadonlyArray<{ name: string; dir: "input" | "output" }>,
  ) => {
    const n = Math.max(1, pins.length);
    pins.forEach(({ name, dir }, idx) => {
      const frac = (idx + 0.5) / n;
      if (edge === "west") {
        const py = Math.round((coreY0Db + edgeClearDb + frac * spanYDb) / ioTrackPitch) * ioTrackPitch;
        ioPins.push({
          name,
          direction: dir,
          xDb: coreX0Db - ioTapOffset,
          yDb: py,
          padXDb: 2000,
          padYDb: Math.max(2000, Math.min(dieHeightDb - 8000, py - 3000)),
        });
      } else if (edge === "east") {
        const py = Math.round((coreY0Db + edgeClearDb + frac * spanYDb) / ioTrackPitch) * ioTrackPitch;
        ioPins.push({
          name,
          direction: dir,
          xDb: coreX0Db + coreWidthDb + ioTapOffset,
          yDb: py,
          padXDb: dieWidthDb - 8000,
          padYDb: Math.max(2000, Math.min(dieHeightDb - 8000, py - 3000)),
        });
      } else if (edge === "south") {
        const px = Math.round((coreX0Db + edgeClearDb + frac * spanXDb) / ioTrackPitch) * ioTrackPitch;
        ioPins.push({
          name,
          direction: dir,
          xDb: px,
          yDb: coreY0Db - ioTapOffset,
          padXDb: Math.max(2000, Math.min(dieWidthDb - 8000, px - 3000)),
          padYDb: 2000,
        });
      } else {
        const px = Math.round((coreX0Db + edgeClearDb + frac * spanXDb) / ioTrackPitch) * ioTrackPitch;
        ioPins.push({
          name,
          direction: dir,
          xDb: px,
          yDb: coreY0Db + coreHeightDb + ioTapOffset,
          padXDb: Math.max(2000, Math.min(dieWidthDb - 8000, px - 3000)),
          padYDb: dieHeightDb - 8000,
        });
      }
    });
  };

  const wantBusGroupedIo =
    useFourSidedRing &&
    (options?.ioPinConstraints !== undefined ||
      options?.busGroupedIo === true ||
      (options?.busGroupedIo !== false && totalIoCount >= 16));

  if (wantBusGroupedIo) {
    type IoEntry = { name: string; dir: "input" | "output"; root: string; bit: number; order: number };
    const allIo: IoEntry[] = [];
    const pushPin = (name: string, dir: "input" | "output", order: number) => {
      const m = /^(.+)\[(\d+)\]$/.exec(name);
      allIo.push({ name, dir, root: m ? m[1]! : name, bit: m ? Number(m[2]) : -1, order });
    };
    netlist.inputs.forEach((n, idx) => pushPin(n, "input", idx));
    netlist.outputs.forEach((n, idx) => pushPin(n, "output", netlist.inputs.length + idx));

    const edgeBuckets: Record<"west" | "south" | "east" | "north", IoEntry[]> = {
      west: [],
      south: [],
      east: [],
      north: [],
    };
    const constraints = options?.ioPinConstraints;
    const unconstrainedGroups = new Map<string, IoEntry[]>();

    for (const entry of allIo) {
      const c = constraints?.[entry.name] ?? constraints?.[entry.root];
      if (c) {
        edgeBuckets[c.edge].push({ ...entry, order: c.order ?? entry.order });
      } else {
        let g = unconstrainedGroups.get(entry.root);
        if (!g) {
          g = [];
          unconstrainedGroups.set(entry.root, g);
        }
        g.push(entry);
      }
    }

    // Keep multi-bit buses intact & ordered monotonically along edges:
    // wide address/output buses along South (adjacent to datapath), data buses along East,
    // scalar control inputs along West/North (adjacent to PLA & control).
    const sortedGroups = Array.from(unconstrainedGroups.entries()).sort((a, b) => {
      if (b[1].length !== a[1].length) return b[1].length - a[1].length;
      return a[1][0]!.order - b[1][0]!.order;
    });
    for (const [, grp] of sortedGroups) {
      grp.sort((a, b) => a.bit - b.bit || a.order - b.order);
      const isBus = grp.length >= 4;
      const isOut = grp[0]!.dir === "output";
      let targetEdge: "west" | "south" | "east" | "north";
      if (isBus) {
        // Pick the least-loaded of South/East/West so wide buses stay contiguous and balanced
        const cands: Array<"south" | "east" | "west"> = isOut ? ["south", "east", "west"] : ["east", "west", "south"];
        targetEdge = cands.reduce(
          (best, e) => (edgeBuckets[e].length < edgeBuckets[best].length ? e : best),
          cands[0]!,
        );
      } else {
        // Scalar control signals go to West/North near PLA & control
        const cands: Array<"west" | "north" | "east" | "south"> = ["west", "north", "east", "south"];
        targetEdge = cands.reduce(
          (best, e) => (edgeBuckets[e].length < edgeBuckets[best].length ? e : best),
          cands[0]!,
        );
      }
      edgeBuckets[targetEdge].push(...grp);
    }

    // Orient East-edge buses top-to-bottom (bit 0 at top -> bit 7 at bottom) to align directly
    // with horizontal datapath bit-slice stripes (like DB0..DB7 on the MOS 6502).
    edgeBuckets.east.reverse();
    placeEdge("west", edgeBuckets.west);
    placeEdge("south", edgeBuckets.south);
    placeEdge("east", edgeBuckets.east);
    placeEdge("north", edgeBuckets.north);
  } else if (useFourSidedRing) {
    const inSplit = Math.ceil(netlist.inputs.length / 2);
    const outSplit = Math.ceil(netlist.outputs.length / 2);
    placeEdge(
      "west",
      netlist.inputs.slice(0, inSplit).map((name) => ({ name, dir: "input" })),
    );
    placeEdge(
      "south",
      netlist.inputs.slice(inSplit).map((name) => ({ name, dir: "input" })),
    );
    placeEdge(
      "east",
      netlist.outputs.slice(0, outSplit).map((name) => ({ name, dir: "output" })),
    );
    placeEdge(
      "north",
      netlist.outputs.slice(outSplit).map((name) => ({ name, dir: "output" })),
    );
  } else {
    placeEdge(
      "west",
      netlist.inputs.map((name) => ({ name, dir: "input" })),
    );
    placeEdge(
      "east",
      netlist.outputs.map((name) => ({ name, dir: "output" })),
    );
  }

  const ioPinPos = new Map(ioPins.map((p) => [p.name, { x: p.xDb, y: p.yDb }]));
  const fillerW = (options?.cellMacros?.["FILL_X1"] ?? CLEANROOM_STDCELLS.FILL_X1).widthDb;

  // Incremental ECO Whitespace Legalizer fast-path: preserve matched cell & macro coordinates & place only new ECO cells in gaps
  if (
    !tapMacro &&
    fixedFits &&
    options?.warmStartCoords &&
    options.warmStartCoords.size > 0 &&
    netlist.cells.length > 0
  ) {
    const warmCoords = options.warmStartCoords;
    let ecoMatchedCount = 0;
    for (let i = 0; i < netlist.cells.length; i++) {
      if (warmCoords.has(netlist.cells[i]!.id)) ecoMatchedCount += 1;
    }

    if (ecoMatchedCount / netlist.cells.length >= 0.75) {
      const sitesPerRow = Math.max(1, Math.floor(coreWidthDb / siteWidthDb));
      const rowSiteOcc = new Uint8Array(numRows * sitesPerRow);
      const cellRow = new Int32Array(netlist.cells.length);
      const cellSite = new Int32Array(netlist.cells.length);
      const isPinned = new Uint8Array(netlist.cells.length);
      const unplaced: number[] = [];
      let allMultiRowPinned = true;

      // Pass 1: Pin matched cells & multi-row macros at their exact prior coordinates
      for (let i = 0; i < netlist.cells.length; i++) {
        if ((i & 511) === 0) options?.checkCancelled?.();
        const macroRows = Math.max(1, Math.ceil(macros[i]!.heightDb / rowHeightDb));
        const prior = warmCoords.get(netlist.cells[i]!.id);
        if (!prior) {
          if (macroRows > 1) {
            allMultiRowPinned = false;
            break;
          }
          unplaced.push(i);
          continue;
        }
        const r =
          prior.rowIndex !== undefined
            ? prior.rowIndex
            : Math.max(0, Math.min(numRows - macroRows, Math.floor((prior.yDb - coreY0Db) / rowHeightDb)));
        const wSites = Math.max(1, Math.ceil(macros[i]!.widthDb / siteWidthDb));
        const s0 = Math.round((prior.xDb - coreX0Db) / siteWidthDb);

        let fits = r >= 0 && r + macroRows <= numRows && s0 >= 0 && s0 + wSites <= sitesPerRow;
        if (fits) {
          for (let mr = r; mr < r + macroRows && fits; mr++) {
            const rowBase = mr * sitesPerRow;
            for (let k = 0; k < wSites; k++) {
              if (rowSiteOcc[rowBase + s0 + k] !== 0) {
                fits = false;
                break;
              }
            }
          }
        }
        if (fits) {
          for (let mr = r; mr < r + macroRows; mr++) {
            const rowBase = mr * sitesPerRow;
            for (let k = 0; k < wSites; k++) rowSiteOcc[rowBase + s0 + k] = 1;
          }
          cellRow[i] = r;
          cellSite[i] = s0;
          isPinned[i] = 1;
        } else {
          if (macroRows > 1) {
            allMultiRowPinned = false;
            break;
          }
          unplaced.push(i);
        }
      }

      // Pass 2: Place new/unplaced ECO cells into nearest whitespace gap toward connected net centroid
      let allEcoPlaced = allMultiRowPinned;
      if (allEcoPlaced && unplaced.length > 0) {
        const netSumX = new Map<string, number>();
        const netSumY = new Map<string, number>();
        const netWeight = new Map<string, number>();
        for (const [netName, pos] of ioPinPos) {
          netSumX.set(netName, pos.x * 2);
          netSumY.set(netName, pos.y * 2);
          netWeight.set(netName, 2);
        }
        for (let i = 0; i < netlist.cells.length; i++) {
          if (!isPinned[i]) continue;
          const c = netlist.cells[i]!;
          const px = coreX0Db + cellSite[i]! * siteWidthDb + macros[i]!.widthDb * 0.5;
          const py = coreY0Db + (cellRow[i]! + 0.5) * rowHeightDb;
          for (const net of Object.values(c.inputs)) {
            netSumX.set(net, (netSumX.get(net) ?? 0) + px);
            netSumY.set(net, (netSumY.get(net) ?? 0) + py);
            netWeight.set(net, (netWeight.get(net) ?? 0) + 1);
          }
          for (const net of Object.values(c.outputs)) {
            netSumX.set(net, (netSumX.get(net) ?? 0) + px);
            netSumY.set(net, (netSumY.get(net) ?? 0) + py);
            netWeight.set(net, (netWeight.get(net) ?? 0) + 1);
          }
        }

        const cxMid = coreX0Db + coreWidthDb * 0.5;
        const cyMid = coreY0Db + coreHeightDb * 0.5;

        for (let u = 0; u < unplaced.length; u++) {
          if ((u & 63) === 0) options?.checkCancelled?.();
          const idx = unplaced[u]!;
          const c = netlist.cells[idx]!;
          const wCell = macros[idx]!.widthDb;
          const wSites = Math.max(1, Math.ceil(wCell / siteWidthDb));
          if (wSites > sitesPerRow) {
            allEcoPlaced = false;
            break;
          }

          let sx = 0;
          let sy = 0;
          let wt = 0;
          for (const net of Object.values(c.inputs)) {
            const nw = netWeight.get(net);
            if (nw) {
              sx += netSumX.get(net)! / nw;
              sy += netSumY.get(net)! / nw;
              wt += 1;
            }
          }
          for (const net of Object.values(c.outputs)) {
            const nw = netWeight.get(net);
            if (nw) {
              sx += netSumX.get(net)! / nw;
              sy += netSumY.get(net)! / nw;
              wt += 1;
            }
          }
          const targetX = wt > 0 ? sx / wt : cxMid;
          const targetY = wt > 0 ? sy / wt : cyMid;
          const tRow = Math.max(0, Math.min(numRows - 1, Math.round((targetY - coreY0Db) / rowHeightDb)));
          const maxStartSite = sitesPerRow - wSites;
          const tSite = Math.max(
            0,
            Math.min(maxStartSite, Math.round((targetX - wCell * 0.5 - coreX0Db) / siteWidthDb)),
          );

          let bestR = -1;
          let bestS = -1;
          let bestCostDb = Infinity;
          const maxRowRadius = Math.max(tRow, numRows - 1 - tRow);

          for (let dr = 0; dr <= maxRowRadius; dr++) {
            if (dr * rowHeightDb >= bestCostDb) break;
            const rowCands = dr === 0 ? [tRow] : [tRow - dr, tRow + dr];
            for (const r of rowCands) {
              if (r < 0 || r >= numRows) continue;
              const rowCost = dr * rowHeightDb;
              const rowBase = r * sitesPerRow;
              const maxSiteDist = Math.max(tSite, maxStartSite - tSite);
              for (let ds = 0; ds <= maxSiteDist; ds++) {
                const candCost = rowCost + ds * siteWidthDb;
                if (candCost >= bestCostDb) break;
                const siteCands = ds === 0 ? [tSite] : [tSite - ds, tSite + ds];
                let foundInRow = false;
                for (const s of siteCands) {
                  if (s < 0 || s > maxStartSite) continue;
                  let free = true;
                  for (let k = 0; k < wSites; k++) {
                    if (rowSiteOcc[rowBase + s + k] !== 0) {
                      free = false;
                      break;
                    }
                  }
                  if (free) {
                    bestR = r;
                    bestS = s;
                    bestCostDb = candCost;
                    foundInRow = true;
                    break;
                  }
                }
                if (foundInRow) break;
              }
            }
          }

          if (bestR < 0) {
            allEcoPlaced = false;
            break;
          }
          const bestBase = bestR * sitesPerRow;
          for (let k = 0; k < wSites; k++) rowSiteOcc[bestBase + bestS + k] = 1;
          cellRow[idx] = bestR;
          cellSite[idx] = bestS;
        }
      }

      if (allEcoPlaced) {
        if (hasMultiRowMacros) {
          const placedCells: PlacedCellInstance[] = [];
          const fillers: Array<{ xDb: number; yDb: number; reflectX: boolean }> = [];
          for (let i = 0; i < netlist.cells.length; i++) {
            const rawCell = netlist.cells[i]!;
            const macro = macros[i]!;
            const r = cellRow[i]!;
            const isMulti = macro.heightDb > rowHeightDb;
            const reflectX = isMulti ? false : r % 2 === 1;
            const yDb = reflectX ? coreY0Db + (r + 1) * rowHeightDb : coreY0Db + r * rowHeightDb;
            placedCells.push({
              id: rawCell.id,
              cellType: rawCell.cellType,
              macro,
              xDb: coreX0Db + cellSite[i]! * siteWidthDb,
              yDb,
              rowIndex: r,
              reflectX,
              inputs: rawCell.inputs,
              outputs: rawCell.outputs,
            });
          }
          const fillerSites = Math.max(1, Math.round(fillerW / siteWidthDb));
          for (let r = 0; r < numRows; r++) {
            const reflectX = r % 2 === 1;
            const rowYDb = reflectX ? coreY0Db + (r + 1) * rowHeightDb : coreY0Db + r * rowHeightDb;
            const rowBase = r * sitesPerRow;
            let s = 0;
            while (s + fillerSites <= sitesPerRow) {
              let free = true;
              for (let k = 0; k < fillerSites; k++) {
                if (rowSiteOcc[rowBase + s + k] !== 0) {
                  free = false;
                  break;
                }
              }
              if (free) {
                fillers.push({ xDb: coreX0Db + s * siteWidthDb, yDb: rowYDb, reflectX });
                s += fillerSites;
              } else {
                s += 1;
              }
            }
          }
          return buildPlacementResult(
            netlist,
            placedCells,
            fillers,
            ioPins,
            coreX0Db,
            coreY0Db,
            coreWidthDb,
            coreHeightDb,
            dieWidthDb,
            dieHeightDb,
            numRows,
            totalOccupiedRowWidthDb,
            siteWidthDb,
            rowHeightDb,
          );
        }

        const ecoRowBuckets: Array<Array<{ idx: number; cellX: number }>> = Array.from({ length: numRows }, () => []);
        for (let i = 0; i < netlist.cells.length; i++) {
          ecoRowBuckets[cellRow[i]!]!.push({
            idx: i,
            cellX: coreX0Db + cellSite[i]! * siteWidthDb,
          });
        }
        for (let r = 0; r < numRows; r++) {
          ecoRowBuckets[r]!.sort((a, b) => a.cellX - b.cellX);
        }
        return finalizePlacementResult(
          netlist,
          ecoRowBuckets,
          macros,
          ioPins,
          fillerW,
          coreX0Db,
          coreY0Db,
          coreWidthDb,
          coreHeightDb,
          dieWidthDb,
          dieHeightDb,
          rowHeightDb,
          numRows,
          totalCellWidthDb,
          siteWidthDb,
        );
      }
    }
  }

  const mode = options?.placerMode ?? "auto";
  const useElectrostatic = mode === "electrostatic" || (mode === "auto" && netlist.cells.length > 200);

  // Build hierarchical floorplan region boxes & bit-slice targets when structured floorplanning is enabled
  let cellRegions: Array<CellRegionBox | null> | undefined;
  let bitSliceTargetX: Float64Array | undefined;
  let bitSliceTargetY: Float64Array | undefined;
  const wantStructured = options?.structuredFloorplan !== false && netlist.cells.length >= 48;
  if (wantStructured || (options?.regions && options.regions.length > 0)) {
    const groupCounts = new Map<string, number>();
    let hasPlaMacro = false;
    let maxBitSlice = -1;
    for (const c of netlist.cells) {
      if (c.cellType === "PLA_ROM") hasPlaMacro = true;
      if (c.regionGroup) groupCounts.set(c.regionGroup, (groupCounts.get(c.regionGroup) ?? 0) + 1);
      if (c.bitSlice !== undefined && c.bitSlice > maxBitSlice) maxBitSlice = c.bitSlice;
    }

    const subGroups = [...groupCounts.keys()]
      .filter((g) => g.startsWith("sub:"))
      .sort((a, b) => (groupCounts.get(b) ?? 0) - (groupCounts.get(a) ?? 0));

    let activeRegions: PlacementRegion[];
    if (options?.regions && options.regions.length > 0) {
      activeRegions = [...options.regions];
    } else if (subGroups.length >= 4) {
      // 2D Tiled Multi-Core / GPU Shader-Array Floorplan:
      // Arrange >= 4 instantiated submodules (`sub:*`) into an M x N 2D tile grid with
      // inter-tile routing channel margins and an optional North dispatch/control band.
      const orderedSubs = [...subGroups].sort();
      const hasTopGlue =
        hasPlaMacro || (groupCounts.get("control") ?? 0) >= 8 || (groupCounts.get("datapath") ?? 0) >= 8;
      const tileTopY = hasTopGlue ? 0.8 : 1.0;
      const cols = Math.ceil(Math.sqrt(orderedSubs.length));
      const rows = Math.ceil(orderedSubs.length / cols);
      const gapX = 0.02;
      const gapY = 0.02;
      const tileW = (1.0 - gapX * (cols - 1)) / cols;
      const tileH = (tileTopY - gapY * (rows - 1)) / rows;

      activeRegions = [];
      if (hasTopGlue) {
        activeRegions.push(
          { group: "pla", xMin: 0.04, xMax: 0.96, yMin: 0.86, yMax: 1.0, strength: 1.4 },
          { group: "control", xMin: 0.02, xMax: 0.5, yMin: 0.82, yMax: 1.0, strength: 0.85 },
          { group: "datapath", xMin: 0.5, xMax: 0.98, yMin: 0.82, yMax: 1.0, strength: 0.85 },
        );
      }
      for (let ti = 0; ti < orderedSubs.length; ti++) {
        const col = ti % cols;
        const row = Math.floor(ti / cols);
        const x0 = col * (tileW + gapX);
        const y0 = row * (tileH + gapY);
        activeRegions.push({
          group: orderedSubs[ti]!,
          xMin: x0,
          xMax: Math.min(1.0, x0 + tileW),
          yMin: y0,
          yMax: Math.min(tileTopY, y0 + tileH),
          strength: 1.0,
        });
      }
    } else if (hasPlaMacro || groupCounts.size >= 2) {
      // Generic single-core microprocessor floorplan:
      // - Decode PLA at North (if present)
      // - Control logic in Upper-Middle band
      // - Bit-sliced datapath in Lower-West (or full lower width when no submodules exist)
      // - Any instantiated submodules (`sub:*`) tiled cleanly into Lower-East
      const dpMaxX = subGroups.length > 0 ? 0.66 : 1.0;
      activeRegions = [
        { group: "pla", xMin: 0.04, xMax: 0.96, yMin: 0.78, yMax: 1.0, strength: 1.4 },
        { group: "control", xMin: 0.02, xMax: 0.98, yMin: 0.5, yMax: 0.76, strength: 0.85 },
        { group: "datapath", xMin: 0.0, xMax: dpMaxX, yMin: 0.0, yMax: 0.48, strength: 0.9 },
      ];
      for (let si = 0; si < subGroups.length; si++) {
        const ySpan = 0.48 / subGroups.length;
        activeRegions.push({
          group: subGroups[si]!,
          xMin: 0.68,
          xMax: 1.0,
          yMin: si * ySpan,
          yMax: (si + 1) * ySpan,
          strength: 0.95,
        });
      }
    } else {
      activeRegions = [];
    }

    if (activeRegions.length > 0) {
      const regionByGroup = new Map<string, CellRegionBox>();
      for (const r of activeRegions) {
        regionByGroup.set(r.group, {
          x0: coreX0Db + Math.max(0, Math.min(1, r.xMin)) * coreWidthDb,
          x1: coreX0Db + Math.max(0, Math.min(1, r.xMax)) * coreWidthDb,
          y0: coreY0Db + Math.max(0, Math.min(1, r.yMin)) * coreHeightDb,
          y1: coreY0Db + Math.max(0, Math.min(1, r.yMax)) * coreHeightDb,
          strength: r.strength ?? 0.55,
        });
      }
      cellRegions = netlist.cells.map((c) => (c.regionGroup ? (regionByGroup.get(c.regionGroup) ?? null) : null));

      if (options?.bitSliceAlignment !== false && maxBitSlice >= 3) {
        const axis = options?.bitSliceAxis ?? (hasPlaMacro ? "horizontal" : "vertical");
        if (axis === "horizontal") {
          // 8 horizontal bit-slice stripes stacked top-to-bottom (bit 0 near top of datapath -> bit 7 at bottom),
          // crossed by vertical register columns (Y, X, S, A, PC, AB, ALU).
          bitSliceTargetY = new Float64Array(netlist.cells.length);
          bitSliceTargetY.fill(Number.NaN);
          bitSliceTargetX = new Float64Array(netlist.cells.length);
          bitSliceTargetX.fill(Number.NaN);

          const numStripes = maxBitSlice >= 7 ? 8 : maxBitSlice + 1;
          const regRootOrder = new Map<string, number>();
          for (const c of netlist.cells) {
            if (c.cellType !== "DFF_X1" && c.cellType !== "DFFR_X1") continue;
            if (c.bitSlice === undefined) continue;
            const qNet = c.outputs["Q"];
            const m = qNet ? /^(.+)\[(\d+)\]$/.exec(qNet) : null;
            if (m && !regRootOrder.has(m[1]!)) {
              regRootOrder.set(m[1]!, regRootOrder.size);
            }
          }
          const numRegCols = Math.max(1, regRootOrder.size);

          for (let i = 0; i < netlist.cells.length; i++) {
            const c = netlist.cells[i]!;
            if (c.bitSlice === undefined) continue;
            const reg = cellRegions[i];
            const y0 = reg ? reg.y0 : coreY0Db;
            const y1 = reg ? reg.y1 : coreY0Db + coreHeightDb * 0.48;
            const lane = c.bitSlice % numStripes;
            // bit 0 at top of datapath, bit 7 at bottom (matching DB0..DB7 on East edge)
            const laneFrac = 1 - (lane + 0.5) / numStripes;
            bitSliceTargetY[i] = y0 + laneFrac * (y1 - y0);

            // Vertical column target for vector register DFFs
            if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") {
              const qNet = c.outputs["Q"];
              const m = qNet ? /^(.+)\[(\d+)\]$/.exec(qNet) : null;
              if (m) {
                const colIdx = regRootOrder.get(m[1]!);
                if (colIdx !== undefined) {
                  const x0 = reg ? reg.x0 : coreX0Db;
                  const x1 = reg ? reg.x1 : coreX0Db + coreWidthDb;
                  bitSliceTargetX[i] = x0 + ((colIdx + 0.5) / numRegCols) * (x1 - x0);
                }
              }
            }
          }
        } else {
          bitSliceTargetX = new Float64Array(netlist.cells.length);
          bitSliceTargetX.fill(Number.NaN);
          const numLanes = maxBitSlice + 1;
          for (let i = 0; i < netlist.cells.length; i++) {
            const c = netlist.cells[i]!;
            if (c.bitSlice === undefined) continue;
            const reg = cellRegions[i];
            const x0 = reg ? reg.x0 : coreX0Db;
            const x1 = reg ? reg.x1 : coreX0Db + coreWidthDb;
            const laneFrac = (c.bitSlice + 0.5) / numLanes;
            bitSliceTargetX[i] = x0 + laneFrac * (x1 - x0);
          }
        }
      }
    }
  }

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
      warmStartCoords: options?.warmStartCoords,
      cellRegions,
      bitSliceTargetX,
      bitSliceTargetY,
      checkCancelled: options?.checkCancelled,
    });
    cx = elec.cx;
    cy = elec.cy;
  } else {
    const numCells = netlist.cells.length;
    cx = new Float64Array(numCells);
    cy = new Float64Array(numCells);

    if (numCells > 0) {
      // Build O(pins) CSR cell-to-net adjacency with deduplicated nets per cell
      const netNameToId = new Map<string, number>();
      const cellNetStart = new Int32Array(numCells + 1);
      const flatCellNets: number[] = [];
      const cellSeen = new Set<number>();

      for (let i = 0; i < numCells; i++) {
        cellNetStart[i] = flatCellNets.length;
        cellSeen.clear();
        const c = netlist.cells[i]!;
        for (const net of Object.values(c.inputs)) {
          let nid = netNameToId.get(net);
          if (nid === undefined) {
            nid = netNameToId.size;
            netNameToId.set(net, nid);
          }
          if (!cellSeen.has(nid)) {
            cellSeen.add(nid);
            flatCellNets.push(nid);
          }
        }
        for (const net of Object.values(c.outputs)) {
          let nid = netNameToId.get(net);
          if (nid === undefined) {
            nid = netNameToId.size;
            netNameToId.set(net, nid);
          }
          if (!cellSeen.has(nid)) {
            cellSeen.add(nid);
            flatCellNets.push(nid);
          }
        }
      }
      cellNetStart[numCells] = flatCellNets.length;

      const numNets = netNameToId.size;
      const cellNetIds = Int32Array.from(flatCellNets);
      const netIoSumX = new Float64Array(numNets);
      const netIoSumY = new Float64Array(numNets);
      const netIoWeight = new Float64Array(numNets);
      for (const [netName, nid] of netNameToId) {
        const anchor = ioPinPos.get(netName);
        if (anchor) {
          netIoSumX[nid] = anchor.x * 2;
          netIoSumY[nid] = anchor.y * 2;
          netIoWeight[nid] = 2;
        }
      }
      const netSumX = new Float64Array(numNets);
      const netSumY = new Float64Array(numNets);
      const netWeight = new Float64Array(numNets);

      const warmMap = options?.warmStartCoords;
      let matchedCount = 0;
      if (warmMap && warmMap.size > 0) {
        for (let i = 0; i < numCells; i++) {
          if (warmMap.has(netlist.cells[i]!.id)) {
            matchedCount += 1;
          }
        }
      }
      const hasWarmStart = warmMap !== undefined && matchedCount / numCells >= 0.75;

      if (hasWarmStart && warmMap) {
        const isMatched = new Uint8Array(numCells);
        netSumX.set(netIoSumX);
        netSumY.set(netIoSumY);
        netWeight.set(netIoWeight);
        for (let i = 0; i < numCells; i++) {
          const prior = warmMap.get(netlist.cells[i]!.id);
          if (prior) {
            isMatched[i] = 1;
            const wCell = macros[i]!.widthDb;
            cx[i] = Math.max(coreX0Db + wCell * 0.5, Math.min(coreX0Db + coreWidthDb - wCell * 0.5, prior.xDb));
            cy[i] = Math.max(coreY0Db, Math.min(coreY0Db + coreHeightDb - rowHeightDb, prior.yDb));
            const pStart = cellNetStart[i]!;
            const pEnd = cellNetStart[i + 1]!;
            for (let p = pStart; p < pEnd; p++) {
              const nid = cellNetIds[p]!;
              netSumX[nid] = netSumX[nid]! + cx[i]!;
              netSumY[nid] = netSumY[nid]! + cy[i]!;
              netWeight[nid] = netWeight[nid]! + 1;
            }
          }
        }
        const cxMid = coreX0Db + coreWidthDb * 0.5;
        const cyMid = coreY0Db + coreHeightDb * 0.5;
        for (let i = 0; i < numCells; i++) {
          if (isMatched[i]) continue;
          const pStart = cellNetStart[i]!;
          const pEnd = cellNetStart[i + 1]!;
          let sumX = 0;
          let sumY = 0;
          let count = 0;
          for (let p = pStart; p < pEnd; p++) {
            const nid = cellNetIds[p]!;
            const w = netWeight[nid]!;
            if (w > 0) {
              sumX += netSumX[nid]! / w;
              sumY += netSumY[nid]! / w;
              count += 1;
            }
          }
          const angle = i * 2.399963229728653;
          const jitterX = Math.cos(angle) * siteWidthDb * 0.5;
          const jitterY = Math.sin(angle) * siteWidthDb * 0.5;
          const wCell = macros[i]!.widthDb;
          const baseX = count > 0 ? sumX / count : cxMid;
          const baseY = count > 0 ? sumY / count : cyMid;
          cx[i] = Math.max(coreX0Db + wCell * 0.5, Math.min(coreX0Db + coreWidthDb - wCell * 0.5, baseX + jitterX));
          cy[i] = Math.max(coreY0Db, Math.min(coreY0Db + coreHeightDb - rowHeightDb, baseY + jitterY));
        }
      } else {
        for (let i = 0; i < numCells; i++) {
          const frac = (i + 0.5) / Math.max(1, numCells);
          cx[i] = coreX0Db + (((i * 7) % 11) / 11) * (coreWidthDb * 0.6) + coreWidthDb * 0.2;
          cy[i] = coreY0Db + frac * coreHeightDb;
        }
      }

      // Quadratic barycenter relaxation iterations (6 polish passes when warm-started, 25 cold)
      const forceIters = hasWarmStart ? 6 : 25;
      const WASM_FORCE_CELL_THRESHOLD = 32;
      if (numCells >= WASM_FORCE_CELL_THRESHOLD) {
        options?.checkCancelled?.();
        const cellW = new Float64Array(numCells);
        for (let i = 0; i < numCells; i++) {
          cellW[i] = macros[i]!.widthDb;
        }
        edaHpwlAndForceStepWasm({
          numCells,
          numNets,
          cx,
          cy,
          cellW,
          cellNetStart,
          cellNetIds,
          netIoSumX,
          netIoSumY,
          netIoWeight,
          coreX0: coreX0Db,
          coreY0: coreY0Db,
          coreW: coreWidthDb,
          coreH: coreHeightDb,
          rowH: rowHeightDb,
          iters: forceIters,
        });
        options?.checkCancelled?.();
      } else {
        for (let iter = 0; iter < forceIters; iter++) {
          options?.checkCancelled?.();
          netSumX.set(netIoSumX);
          netSumY.set(netIoSumY);
          netWeight.set(netIoWeight);
          for (let i = 0; i < numCells; i++) {
            const pStart = cellNetStart[i]!;
            const pEnd = cellNetStart[i + 1]!;
            const x = cx[i]!;
            const y = cy[i]!;
            for (let p = pStart; p < pEnd; p++) {
              const nid = cellNetIds[p]!;
              netSumX[nid] = netSumX[nid]! + x;
              netSumY[nid] = netSumY[nid]! + y;
              netWeight[nid] = netWeight[nid]! + 1;
            }
          }

          for (let i = 0; i < numCells; i++) {
            const pStart = cellNetStart[i]!;
            const pEnd = cellNetStart[i + 1]!;
            const curX = cx[i]!;
            const curY = cy[i]!;
            let sumX = 0;
            let sumY = 0;
            let netCount = 0;
            for (let p = pStart; p < pEnd; p++) {
              const nid = cellNetIds[p]!;
              const pw = netWeight[nid]! - 1;
              if (pw > 0) {
                sumX += (netSumX[nid]! - curX) / pw;
                sumY += (netSumY[nid]! - curY) / pw;
                netCount += 1;
              }
            }
            if (netCount > 0) {
              const wCell = macros[i]!.widthDb;
              cx[i] = Math.max(coreX0Db + wCell * 0.5, Math.min(coreX0Db + coreWidthDb - wCell * 0.5, sumX / netCount));
              cy[i] = Math.max(coreY0Db, Math.min(coreY0Db + coreHeightDb - rowHeightDb, sumY / netCount));
            }
          }
        }
      }
    }
  }

  if (hasMultiRowMacros || tapMacro) {
    // Anchor inferred PLA_ROM decode macros at top-center, REGFILE_* in SW datapath,
    // and multi-bank SRAM_1RW cache macros distributed cleanly along perimeter edges.
    if (hasMultiRowMacros && options?.structuredFloorplan !== false) {
      const sramIndices: number[] = [];
      for (let i = 0; i < netlist.cells.length; i++) {
        const c = netlist.cells[i]!;
        const m = macros[i]!;
        if (c.cellType === "PLA_ROM") {
          cx[i] = coreX0Db + coreWidthDb * 0.5;
          cy[i] = coreY0Db + coreHeightDb - m.heightDb;
        } else if (c.macroName?.startsWith("REGFILE_")) {
          cx[i] = coreX0Db + coreWidthDb * 0.3;
          cy[i] = coreY0Db + coreHeightDb * 0.24;
        } else if (c.cellType === "SRAM_1RW") {
          sramIndices.push(i);
        }
      }
      if (sramIndices.length >= 2) {
        for (let si = 0; si < sramIndices.length; si++) {
          const idx = sramIndices[si]!;
          const m = macros[idx]!;
          const frac = (si + 0.5) / sramIndices.length;
          cx[idx] = coreX0Db + frac * coreWidthDb;
          cy[idx] = si % 2 === 0 ? coreY0Db : coreY0Db + coreHeightDb - m.heightDb;
        }
      }
    }
    const wantChannels =
      options?.routingChannelRows !== undefined
        ? options.routingChannelRows
        : options?.structuredFloorplan !== false && cellRegions !== undefined
          ? 2
          : 0;
    return legalizeWithMultiRowMacros(
      netlist,
      macros,
      cx,
      cy,
      ioPins,
      fillerW,
      siteWidthDb,
      rowHeightDb,
      coreX0Db,
      coreY0Db,
      coreWidthDb,
      coreHeightDb,
      dieWidthDb,
      dieHeightDb,
      numRows,
      totalOccupiedRowWidthDb,
      options?.checkCancelled,
      {
        routingChannelRows: wantChannels,
        bitSliceTargetX,
        bitSliceTargetY,
        cellRegions,
        tapMacro,
        tapCellPitchDb: tapPitchDb,
      },
    );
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
    let bestRow = Math.max(0, Math.min(numRows - 1, Math.round((cy[idx]! - coreY0Db) / rowHeightDb)));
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

  const finalRowBuckets: Array<Array<{ idx: number; cellX: number }>> = Array.from({ length: numRows }, () => []);
  for (let r = 0; r < numRows; r++) {
    const bucket = rowBuckets[r]!.sort((a, b) => a.targetX - b.targetX);
    let xCursor = coreX0Db;
    let remainingRowW = bucket.reduce((acc, it) => acc + it.widthDb, 0);

    for (const item of bucket) {
      remainingRowW -= item.widthDb;
      const snappedTarget = coreX0Db + Math.max(0, Math.round((item.targetX - coreX0Db) / siteWidthDb)) * siteWidthDb;
      const maxAllowX = Math.max(xCursor, coreX0Db + coreWidthDb - item.widthDb - remainingRowW);
      const cellX = Math.max(xCursor, Math.min(maxAllowX, snappedTarget));
      finalRowBuckets[r]!.push({ idx: item.idx, cellX });
      xCursor = cellX + item.widthDb;
    }
  }

  return finalizePlacementResult(
    netlist,
    finalRowBuckets,
    macros,
    ioPins,
    fillerW,
    coreX0Db,
    coreY0Db,
    coreWidthDb,
    coreHeightDb,
    dieWidthDb,
    dieHeightDb,
    rowHeightDb,
    numRows,
    totalCellWidthDb,
    siteWidthDb,
  );
}
