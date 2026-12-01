// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiElement } from "@modelscript/gdsii";
import type { MappedGateCell, MappedGateNetlist } from "../synth/synthesize.js";
import { runElectrostaticGlobalPlacement, type CellRegionBox } from "./electrostatic-place.js";
import {
  buildPlaHardMacro,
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
  /** Align vector datapath cells by bit index into vertical columns (default: `true` when structured). */
  bitSliceAlignment?: boolean | undefined;
  /** Group multi-bit IO buses contiguously around the pad ring (default: `true`). */
  busGroupedIo?: boolean | undefined;
  /** Optional per-port or per-bus-root IO edge assignment constraints. */
  ioPinConstraints?: Record<string, IoPinConstraint> | undefined;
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
  );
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

  stdCellIndices.sort((a, b) => cy[a]! - cy[b]! || cx[a]! - cx[b]!);

  const findStdCellSlot = (
    wSites: number,
    tRow: number,
    tSite: number,
    allowHalo: boolean,
  ): { bestR: number; bestS: number } => {
    const maxStartSite = sitesPerRow - wSites;
    if (maxStartSite < 0) return { bestR: -1, bestS: -1 };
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

  for (let si = 0; si < stdCellIndices.length; si++) {
    if ((si & 255) === 0) checkCancelled?.();
    const idx = stdCellIndices[si]!;
    const rawCell = netlist.cells[idx]!;
    const macro = macros[idx]!;
    const wSites = Math.max(1, Math.ceil(macro.widthDb / siteWidthDb));
    const maxStartSite = Math.max(0, sitesPerRow - wSites);
    const tRow = Math.max(0, Math.min(numRows - 1, Math.round((cy[idx]! - coreY0Db) / rowHeightDb)));
    const tSite = Math.max(
      0,
      Math.min(maxStartSite, Math.round((cx[idx]! - macro.widthDb * 0.5 - coreX0Db) / siteWidthDb)),
    );

    let slot = findStdCellSlot(wSites, tRow, tSite, false);
    if (slot.bestR < 0) {
      slot = findStdCellSlot(wSites, tRow, tSite, true);
    }
    if (slot.bestR < 0) {
      slot = { bestR: tRow, bestS: tSite };
    }

    const { bestR, bestS } = slot;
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
  }

  // Emit FILL_X1 fillers strictly across maximal free contiguous gaps in each row
  const fillers: Array<{ xDb: number; yDb: number; reflectX: boolean }> = [];
  const fillerSites = Math.max(1, Math.round(fillerW / siteWidthDb));
  for (let r = 0; r < numRows; r++) {
    const reflectX = r % 2 === 1;
    const rowYDb = reflectX ? coreY0Db + (r + 1) * rowHeightDb : coreY0Db + r * rowHeightDb;
    const rowBase = r * sitesPerRow;
    let s = 0;
    while (s < sitesPerRow) {
      if (rowSiteOcc[rowBase + s] !== 0) {
        s += 1;
        continue;
      }
      let gapEnd = s + 1;
      while (gapEnd < sitesPerRow && rowSiteOcc[rowBase + gapEnd] === 0) {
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
  );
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
  const utilization = Math.min(0.9, Math.max(0.2, options?.utilization ?? 0.65));
  const aspectRatio = Math.max(0.4, Math.min(2.5, options?.aspectRatio ?? 1.0));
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
        const built = buildSramHardMacro(key, custom.addrBits ?? 4, custom.dataWidth ?? 8);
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

  const demandWidthDb = hasMultiRowMacros ? totalOccupiedRowWidthDb + multiRowHaloAreaWidthDb : totalCellWidthDb;
  const targetCoreAreaDb2 = Math.max(demandWidthDb * rowHeightDb, 16 * siteWidthDb * rowHeightDb) / utilization;
  const idealHeightDb = Math.sqrt(targetCoreAreaDb2 / aspectRatio);
  const minIoRows = Math.ceil((Math.max(netlist.inputs.length, netlist.outputs.length) * 400) / rowHeightDb);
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

  const padMarginDb = 10000; // 10 um ring for IO pads + seal ring
  const coreX0Db = padMarginDb;
  const coreY0Db = padMarginDb;
  const dieWidthDb = coreWidthDb + 2 * padMarginDb;
  const dieHeightDb = coreHeightDb + 2 * padMarginDb;

  // Place perimeter IO pins snapped to 400nm routing tracks:
  // Use a 4-sided SOTA ASIC pad ring (West/South inputs, East/North outputs) when >=8 IOs fit cleanly;
  // keep West/East for tiny <8-pin blocks.
  const ioTrackPitch = 400;
  const ioPins: PlacedIoPin[] = [];
  const totalIoCount = netlist.inputs.length + netlist.outputs.length;
  const useFourSidedRing = totalIoCount >= 8 && coreWidthDb >= 12000 && coreHeightDb >= 12000;
  const edgeClearDb = 2000;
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
          xDb: coreX0Db - 800,
          yDb: py,
          padXDb: 2000,
          padYDb: Math.max(2000, Math.min(dieHeightDb - 8000, py - 3000)),
        });
      } else if (edge === "east") {
        const py = Math.round((coreY0Db + edgeClearDb + frac * spanYDb) / ioTrackPitch) * ioTrackPitch;
        ioPins.push({
          name,
          direction: dir,
          xDb: coreX0Db + coreWidthDb + 800,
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
          yDb: coreY0Db - 800,
          padXDb: Math.max(2000, Math.min(dieWidthDb - 8000, px - 3000)),
          padYDb: 2000,
        });
      } else {
        const px = Math.round((coreX0Db + edgeClearDb + frac * spanXDb) / ioTrackPitch) * ioTrackPitch;
        ioPins.push({
          name,
          direction: dir,
          xDb: px,
          yDb: coreY0Db + coreHeightDb + 800,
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
  if (fixedFits && options?.warmStartCoords && options.warmStartCoords.size > 0 && netlist.cells.length > 0) {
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
        );
      }
    }
  }

  const mode = options?.placerMode ?? "auto";
  const useElectrostatic = mode === "electrostatic" || (mode === "auto" && netlist.cells.length > 200);

  // Build hierarchical floorplan region boxes & bit-slice column targets when structured floorplanning is enabled
  let cellRegions: Array<CellRegionBox | null> | undefined;
  let bitSliceTargetX: Float64Array | undefined;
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

    const activeRegions: readonly PlacementRegion[] =
      options?.regions && options.regions.length > 0
        ? options.regions
        : hasPlaMacro || groupCounts.size >= 2
          ? [
              // Classic microprocessor floorplan (e.g. MOS 6502):
              // Decode PLA at North, random control in Middle, bit-sliced registers SW, ALU SE
              { group: "pla", xMin: 0.05, xMax: 0.95, yMin: 0.78, yMax: 1.0, strength: 1.4 },
              { group: "control", xMin: 0.02, xMax: 0.98, yMin: 0.5, yMax: 0.78, strength: 0.85 },
              { group: "datapath", xMin: 0.0, xMax: 0.68, yMin: 0.0, yMax: 0.5, strength: 0.9 },
              { group: "alu", xMin: 0.68, xMax: 1.0, yMin: 0.0, yMax: 0.5, strength: 0.95 },
            ]
          : [];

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

  if (hasMultiRowMacros) {
    // Anchor inferred PLA_ROM decode macros cleanly at the top-center of the core (classic 1975 6502 floorplan)
    if (options?.structuredFloorplan !== false) {
      for (let i = 0; i < netlist.cells.length; i++) {
        if (netlist.cells[i]!.cellType === "PLA_ROM") {
          const m = macros[i]!;
          cx[i] = coreX0Db + coreWidthDb * 0.5;
          cy[i] = coreY0Db + coreHeightDb - m.heightDb;
        }
      }
    }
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
  );
}
