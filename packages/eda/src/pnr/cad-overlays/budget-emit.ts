// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiElement, GdsiiPoint, GdsiiStructure } from "@modelscript/gdsii";
import { expandPathToPolygon } from "@modelscript/gdsii/cad";
import type { TapeoutResult } from "../tapeout.js";
import { tryExtractAxisAlignedRect, tryExtractOrthogonalPathBox } from "./geometry.js";

export interface FairBudgetCallbacks {
  getTotalPolys: () => number;
  pushTopBoxDb: (layer: number, minXDb: number, maxXDb: number, minYDb: number, maxYDb: number) => void;
  pushTopGeneralPolyDb: (layer: number, pts: readonly GdsiiPoint[]) => void;
  addSrefStamp: (sname: string, originXDb: number, originYDb: number, reflectX: boolean) => void;
}

/**
 * Emits top-level GDSII geometries and hierarchy instances with fair per-category
 * polygon budgeting when `maxPolygons` is smaller than the full layout, ensuring all
 * CMOS front-end/back-end layers and global routing render uniformly across the die.
 */
export function emitFairlyBudgetedTopElements(
  topStruct: GdsiiStructure,
  structMap: Map<string, GdsiiStructure>,
  tapeout: TapeoutResult,
  maxPolygons: number,
  getSrefPolyCount: (sname: string, reflectX: boolean) => number,
  cb: FairBudgetCallbacks,
): void {
  const emitBoundary = (el: Extract<GdsiiElement, { kind: "boundary" }>): void => {
    const pts = el.xy;
    const n = pts.length;
    if (n < 3) return;
    if (n === 5) {
      const p0 = pts[0]!;
      const p4 = pts[4]!;
      if (Math.abs(p0.x - p4.x) <= 1e-9 && Math.abs(p0.y - p4.y) <= 1e-9) {
        const p1 = pts[1]!;
        const p2 = pts[2]!;
        const p3 = pts[3]!;
        if (
          (Math.abs(p0.x - p1.x) <= 1e-9 || Math.abs(p0.y - p1.y) <= 1e-9) &&
          (Math.abs(p1.x - p2.x) <= 1e-9 || Math.abs(p1.y - p2.y) <= 1e-9) &&
          (Math.abs(p2.x - p3.x) <= 1e-9 || Math.abs(p2.y - p3.y) <= 1e-9) &&
          (Math.abs(p3.x - p0.x) <= 1e-9 || Math.abs(p3.y - p0.y) <= 1e-9)
        ) {
          const minX = Math.min(p0.x, p1.x, p2.x, p3.x);
          const maxX = Math.max(p0.x, p1.x, p2.x, p3.x);
          const minY = Math.min(p0.y, p1.y, p2.y, p3.y);
          const maxY = Math.max(p0.y, p1.y, p2.y, p3.y);
          if (maxX > minX && maxY > minY) {
            cb.pushTopBoxDb(el.layer, minX, maxX, minY, maxY);
            return;
          }
        }
      }
    }
    const box = tryExtractAxisAlignedRect(pts);
    if (box) cb.pushTopBoxDb(el.layer, box.minX, box.maxX, box.minY, box.maxY);
    else cb.pushTopGeneralPolyDb(el.layer, pts);
  };

  const emitPath = (el: Extract<GdsiiElement, { kind: "path" }>): void => {
    const w = Math.abs(el.width ?? 0);
    const pts = el.xy;
    if (pts.length < 2 || w <= 0) return;
    let allOrthogonal = true;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      if (Math.abs(a.x - b.x) > 1e-9 && Math.abs(a.y - b.y) > 1e-9) {
        allOrthogonal = false;
        break;
      }
    }
    if (allOrthogonal) {
      const halfW = w * 0.5;
      const pt = el.pathtype ?? 0;
      const endExt = pt === 1 || pt === 2 ? halfW : 0;
      const isClosed =
        pts.length >= 3 &&
        Math.abs(pts[0]!.x - pts[pts.length - 1]!.x) <= 1e-9 &&
        Math.abs(pts[0]!.y - pts[pts.length - 1]!.y) <= 1e-9;
      for (let i = 0; i < pts.length - 1; i++) {
        const p0 = pts[i]!;
        const p1 = pts[i + 1]!;
        if (Math.abs(p0.x - p1.x) <= 1e-9 && Math.abs(p0.y - p1.y) <= 1e-9) continue;
        const ext0 = i > 0 || isClosed ? halfW : endExt;
        const ext1 = i < pts.length - 2 || isClosed ? halfW : endExt;
        if (Math.abs(p0.y - p1.y) <= 1e-9) {
          const lo = p0.x < p1.x ? p0.x - ext0 : p1.x - ext1;
          const hi = p0.x < p1.x ? p1.x + ext1 : p0.x + ext0;
          cb.pushTopBoxDb(el.layer, lo, hi, p0.y - halfW, p0.y + halfW);
        } else {
          const lo = p0.y < p1.y ? p0.y - ext0 : p1.y - ext1;
          const hi = p0.y < p1.y ? p1.y + ext1 : p0.y + ext0;
          cb.pushTopBoxDb(el.layer, p0.x - halfW, p0.x + halfW, lo, hi);
        }
      }
      return;
    }
    const box = tryExtractOrthogonalPathBox(pts, w, el.pathtype ?? 0);
    if (box) {
      cb.pushTopBoxDb(el.layer, box.minX, box.maxX, box.minY, box.maxY);
    } else {
      const ribbon = expandPathToPolygon(pts, w, el.pathtype ?? 0);
      if (ribbon.length >= 3) cb.pushTopGeneralPolyDb(el.layer, ribbon);
    }
  };

  const emitAref = (el: Extract<GdsiiElement, { kind: "aref" }>): void => {
    const cols = Math.max(0, Math.floor(el.columns));
    const rows = Math.max(0, Math.floor(el.rows));
    if (cols === 0 || rows === 0) return;
    const p0 = el.xy[0];
    const pCol = el.xy[1];
    const pRow = el.xy[2];
    const colStepX = (pCol.x - p0.x) / cols;
    const colStepY = (pCol.y - p0.y) / cols;
    const rowStepX = (pRow.x - p0.x) / rows;
    const rowStepY = (pRow.y - p0.y) / rows;
    const isFillerAref =
      rows === 1 && cols >= 2 && Math.abs(colStepY) < 1e-6 && el.sname === "FILL_X1" && structMap.has(el.sname);
    if (isFillerAref) {
      const fillerStruct = structMap.get(el.sname)!;
      const ry = el.strans?.reflectX ? -1 : 1;
      const spanWDb = cols * colStepX;
      for (const fEl of fillerStruct.elements) {
        if (fEl.kind !== "boundary" || fEl.xy.length < 3) continue;
        const box = tryExtractAxisAlignedRect(fEl.xy);
        if (!box) continue;
        const yA = p0.y + ry * box.minY;
        const yB = p0.y + ry * box.maxY;
        cb.pushTopBoxDb(
          fEl.layer,
          p0.x + box.minX,
          p0.x + spanWDb - (colStepX - box.maxX),
          Math.min(yA, yB),
          Math.max(yA, yB),
        );
      }
      return;
    }
    for (let c = 0; c < cols; c++) {
      for (let r = 0; r < rows; r++) {
        if (cb.getTotalPolys() >= maxPolygons) return;
        cb.addSrefStamp(
          el.sname,
          p0.x + c * colStepX + r * rowStepX,
          p0.y + c * colStepY + r * rowStepY,
          Boolean(el.strans?.reflectX),
        );
      }
    }
  };

  const powerAndSealPaths: Array<Extract<GdsiiElement, { kind: "path" }>> = [];
  const signalPaths: Array<Extract<GdsiiElement, { kind: "path" }>> = [];
  const boundaries: Array<Extract<GdsiiElement, { kind: "boundary" }>> = [];
  const padSrefs: Array<{ sname: string; x: number; y: number; reflectX: boolean }> = [];
  const cellSrefs: Array<{ sname: string; x: number; y: number; reflectX: boolean }> = [];
  const arefs: Array<Extract<GdsiiElement, { kind: "aref" }>> = [];

  let estTotalPolys = 0;
  let estCellPolys = 0;
  let topHadSrefs = false;

  for (let i = 0; i < topStruct.elements.length; i++) {
    const el = topStruct.elements[i]!;
    if (el.kind === "boundary") {
      if (el.xy.length >= 3) {
        boundaries.push(el);
        estTotalPolys += 1;
      }
    } else if (el.kind === "path") {
      const w = Math.abs(el.width ?? 0);
      if (el.xy.length >= 2 && w > 0) {
        if (w >= 260) powerAndSealPaths.push(el);
        else signalPaths.push(el);
        estTotalPolys += 1;
      }
    } else if (el.kind === "sref") {
      topHadSrefs = true;
      const reflectX = Boolean(el.strans?.reflectX);
      const sname = el.sname;
      const pc = getSrefPolyCount(sname, reflectX);
      estTotalPolys += pc;
      if (
        sname === "IO_PAD" ||
        sname.startsWith("SRAM_") ||
        sname.startsWith("REGFILE_") ||
        sname.startsWith("PLA_") ||
        sname.includes("PAD") ||
        sname.includes("pad") ||
        sname.includes("Pad")
      ) {
        padSrefs.push({ sname, x: el.xy.x, y: el.xy.y, reflectX });
      } else {
        cellSrefs.push({ sname, x: el.xy.x, y: el.xy.y, reflectX });
        estCellPolys += pc;
      }
    } else if (el.kind === "aref") {
      topHadSrefs = true;
      arefs.push(el);
      if (el.sname === "FILL_X1" && el.rows === 1 && el.columns >= 2 && structMap.has(el.sname)) {
        estTotalPolys += structMap.get(el.sname)!.elements.length;
      } else {
        estTotalPolys +=
          Math.max(1, el.columns) * Math.max(1, el.rows) * getSrefPolyCount(el.sname, Boolean(el.strans?.reflectX));
      }
    }
  }

  if (!topHadSrefs) {
    for (const io of tapeout.placement.ioPins) {
      padSrefs.push({ sname: "IO_PAD", x: io.padXDb, y: io.padYDb, reflectX: false });
      estTotalPolys += getSrefPolyCount("IO_PAD", false);
    }
    for (const cell of tapeout.placement.cells) {
      const pc = getSrefPolyCount(cell.macro.name, cell.reflectX);
      cellSrefs.push({ sname: cell.macro.name, x: cell.xDb, y: cell.yDb, reflectX: cell.reflectX });
      estCellPolys += pc;
      estTotalPolys += pc;
    }
  }

  // Fast lossless path when full layout fits inside `maxPolygons`
  if (estTotalPolys <= maxPolygons) {
    for (let i = 0; i < topStruct.elements.length; i++) {
      if (cb.getTotalPolys() >= maxPolygons) break;
      const el = topStruct.elements[i]!;
      if (el.kind === "boundary") emitBoundary(el);
      else if (el.kind === "path") emitPath(el);
      else if (el.kind === "sref") cb.addSrefStamp(el.sname, el.xy.x, el.xy.y, Boolean(el.strans?.reflectX));
      else if (el.kind === "aref") emitAref(el);
    }
    if (!topHadSrefs) {
      for (const s of padSrefs) {
        if (cb.getTotalPolys() >= maxPolygons) break;
        cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
      }
      for (const s of cellSrefs) {
        if (cb.getTotalPolys() >= maxPolygons) break;
        cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
      }
      for (const f of tapeout.placement.fillers) {
        if (cb.getTotalPolys() >= maxPolygons) break;
        cb.addSrefStamp("FILL_X1", f.xDb, f.yDb, f.reflectX);
      }
    }
    return;
  }

  // Budget-constrained path: always preserve IO pads, M4 power straps/ring, and continuous CMOS row rails
  for (const s of padSrefs) {
    if (cb.getTotalPolys() >= maxPolygons) break;
    cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
  }
  for (const p of powerAndSealPaths) {
    if (cb.getTotalPolys() >= maxPolygons) break;
    emitPath(p);
  }

  const rowMap = new Map<number, { minX: number; maxX: number; heightDb: number; reflectX: boolean }>();
  for (const cell of tapeout.placement.cells) {
    const ry = Math.round(cell.yDb);
    const x1 = cell.xDb + cell.macro.widthDb;
    const prev = rowMap.get(ry);
    if (!prev) {
      rowMap.set(ry, { minX: cell.xDb, maxX: x1, heightDb: cell.macro.heightDb || 2800, reflectX: cell.reflectX });
    } else {
      if (cell.xDb < prev.minX) prev.minX = cell.xDb;
      if (x1 > prev.maxX) prev.maxX = x1;
    }
  }
  for (const f of tapeout.placement.fillers) {
    const ry = Math.round(f.yDb);
    const prev = rowMap.get(ry);
    if (!prev) {
      rowMap.set(ry, { minX: f.xDb, maxX: f.xDb + 400, heightDb: 2800, reflectX: f.reflectX });
    } else {
      if (f.xDb < prev.minX) prev.minX = f.xDb;
      if (f.xDb + 400 > prev.maxX) prev.maxX = f.xDb + 400;
    }
  }
  for (const [rowY, span] of rowMap) {
    if (cb.getTotalPolys() >= maxPolygons) break;
    const h = span.heightDb;
    const halfH = Math.round(h * 0.5);
    cb.pushTopBoxDb(
      1,
      span.minX,
      span.maxX,
      span.reflectX ? rowY : rowY + halfH,
      span.reflectX ? rowY + halfH : rowY + h,
    );
    cb.pushTopBoxDb(5, span.minX, span.maxX, rowY, rowY + 300);
    cb.pushTopBoxDb(5, span.minX, span.maxX, rowY + h - 300, rowY + h);
  }

  const spatialHash256 = (xDb: number, yDb: number, salt: number): number => {
    let h = Math.imul((xDb | 0) ^ 0x9e3779b9, 0x85ebca6b) >>> 0;
    h = Math.imul((h ^ (yDb | 0)) >>> 0, 0xc2b2ae35) >>> 0;
    h = Math.imul((h ^ salt ^ (h >>> 15)) >>> 0, 0x27d4eb2f) >>> 0;
    return (h ^ (h >>> 16)) & 255;
  };

  // Reserve ~42% of remaining budget for spatially stable sampled standard cells across all rows
  const remAfterBase = Math.max(0, maxPolygons - cb.getTotalPolys());
  const cellBudget = Math.floor(remAfterBase * 0.42);
  if (cellSrefs.length > 0 && cellBudget > 0) {
    const avgCellPolys = Math.max(1, estCellPolys / cellSrefs.length);
    const targetCells = Math.max(1, Math.floor(cellBudget / avgCellPolys));
    const cellStopAt = Math.min(maxPolygons, cb.getTotalPolys() + cellBudget);
    if (targetCells >= cellSrefs.length) {
      for (let i = 0; i < cellSrefs.length && cb.getTotalPolys() < cellStopAt; i++) {
        const s = cellSrefs[i]!;
        cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
      }
    } else if (cellSrefs.length <= 64) {
      const cellStep = Math.max(1, cellSrefs.length / targetCells);
      for (let pos = 0; Math.floor(pos) < cellSrefs.length && cb.getTotalPolys() < cellStopAt; pos += cellStep) {
        const s = cellSrefs[Math.floor(pos)]!;
        cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
      }
    } else {
      const keep256 = Math.max(1, Math.min(255, Math.floor(((targetCells * 0.92) / cellSrefs.length) * 256)));
      for (let i = 0; i < cellSrefs.length && cb.getTotalPolys() < cellStopAt; i++) {
        const s = cellSrefs[i]!;
        if (spatialHash256(s.x, s.y, 0x11) < keep256) {
          cb.addSrefStamp(s.sname, s.x, s.y, s.reflectX);
        }
      }
    }
  }

  // Reserve remaining ~58% budget evenly across routed wires (75%) and vias (25%) per metal layer
  const routeRem = Math.max(0, maxPolygons - cb.getTotalPolys());
  const viaTarget = Math.min(boundaries.length, Math.floor(routeRem * 0.25));
  const wireBudget = Math.max(0, routeRem - viaTarget);
  if (signalPaths.length > 0 && wireBudget > 0) {
    const wiresByLayer = new Map<number, Array<Extract<GdsiiElement, { kind: "path" }>>>();
    for (const p of signalPaths) {
      let arr = wiresByLayer.get(p.layer);
      if (!arr) {
        arr = [];
        wiresByLayer.set(p.layer, arr);
      }
      arr.push(p);
    }
    const totalSignals = Math.max(1, signalPaths.length);
    let wiresRemaining = wireBudget;
    for (const [layer, arr] of wiresByLayer) {
      const share = Math.max(1, Math.min(arr.length, Math.round((wireBudget * arr.length) / totalSignals)));
      if (share >= arr.length) {
        for (let i = 0; i < arr.length && wiresRemaining > 0 && cb.getTotalPolys() < maxPolygons; i++) {
          emitPath(arr[i]!);
          wiresRemaining -= 1;
        }
      } else if (arr.length <= 64) {
        const step = Math.max(1, arr.length / share);
        for (
          let pos = 0;
          Math.floor(pos) < arr.length && wiresRemaining > 0 && cb.getTotalPolys() < maxPolygons;
          pos += step
        ) {
          emitPath(arr[Math.floor(pos)]!);
          wiresRemaining -= 1;
        }
      } else {
        const keep256 = Math.max(1, Math.min(255, Math.floor(((share * 0.92) / arr.length) * 256)));
        const salt = layer * 37;
        for (let i = 0; i < arr.length && wiresRemaining > 0 && cb.getTotalPolys() < maxPolygons; i++) {
          const p = arr[i]!;
          const pFirst = p.xy[0]!;
          const pLast = p.xy[p.xy.length - 1]!;
          if (spatialHash256(pFirst.x + pLast.x, pFirst.y + pLast.y, salt) < keep256) {
            emitPath(p);
            wiresRemaining -= 1;
          }
        }
      }
    }
  }

  const viaRem = Math.max(0, maxPolygons - cb.getTotalPolys());
  if (boundaries.length > 0 && viaRem > 0) {
    const viasByLayer = new Map<number, Array<Extract<GdsiiElement, { kind: "boundary" }>>>();
    for (const b of boundaries) {
      let arr = viasByLayer.get(b.layer);
      if (!arr) {
        arr = [];
        viasByLayer.set(b.layer, arr);
      }
      arr.push(b);
    }
    const layerCount = viasByLayer.size;
    for (const [layer, arr] of viasByLayer) {
      const share = Math.max(1, Math.min(arr.length, Math.ceil(viaRem / layerCount)));
      if (share >= arr.length) {
        for (let i = 0; i < arr.length && cb.getTotalPolys() < maxPolygons; i++) {
          emitBoundary(arr[i]!);
        }
      } else if (arr.length <= 64) {
        const step = Math.max(1, arr.length / share);
        for (let pos = 0; Math.floor(pos) < arr.length && cb.getTotalPolys() < maxPolygons; pos += step) {
          emitBoundary(arr[Math.floor(pos)]!);
        }
      } else {
        const keep256 = Math.max(1, Math.min(255, Math.floor(((share * 0.9) / arr.length) * 256)));
        const salt = layer * 73;
        for (let i = 0; i < arr.length && cb.getTotalPolys() < maxPolygons; i++) {
          const b = arr[i]!;
          const pt = b.xy[0]!;
          if (spatialHash256(pt.x, pt.y, salt) < keep256) {
            emitBoundary(b);
          }
        }
      }
    }
  }
}
