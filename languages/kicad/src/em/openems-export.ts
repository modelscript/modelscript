// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — OpenEMS / Gmsh 3D Full-Wave EM Mesh Deck Exporter.
 *
 * Exports a parsed `.kicad_pcb` board (or raw S-expression source) into:
 * - Python `CSXCAD` / `openEMS` FDTD simulation deck with `.s2p` Touchstone export
 * - GNU Octave / MATLAB `openEMS` FDTD simulation deck
 * - Gmsh OpenCASCADE (`.geo`) 3D CAD & volumetric/surface mesh geometry script
 */

import { isGroundNet, stripKiCadNetDecorators } from "../parasitics.js";
import { parseKiCadBoard } from "../parser/kicad-parser.js";
import type { KiCadBoard, KiCadStackupLayer, KiCadVia } from "../types.js";

const C0_MM_PER_NS = 299.792458; // mm * GHz
const EPS0_F_PER_M = 8.854187817e-12;

export interface OpenEmsExportOptions {
  fMaxGHz?: number | undefined;
  targetNet?: string | undefined;
  meshResolutionMm?: number | undefined;
  airboxMarginMm?: number | undefined;
  portImpedanceOhm?: number | undefined;
  boundaryCondition?: "PML_8" | "MUR" | undefined;
}

export interface OpenEmsDeckResult {
  pythonScript: string;
  octaveScript: string;
  gmshGeo: string;
  targetNet: string;
  conductorBoxCount: number;
  dielectricLayerCount: number;
  viaCount: number;
  portCount: number;
  meshCellEstimate: number;
}

interface CopperLayerSpan {
  name: string;
  zMin: number;
  zMax: number;
  thicknessMm: number;
}

interface DielectricSlab {
  name: string;
  zMin: number;
  zMax: number;
  er: number;
  lossTangent: number;
  kappaSPerM: number;
}

interface StackupGeometry3D {
  boardThicknessMm: number;
  copperLayers: CopperLayerSpan[];
  copperByName: Map<string, CopperLayerSpan>;
  dielectricSlabs: DielectricSlab[];
  maxEr: number;
  meanEr: number;
  meanLossTangent: number;
  defaultAntipadClearanceMm: number;
}

interface BBox2D {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

interface CopperBoxSolid {
  kind: "box";
  cx: number;
  cy: number;
  lengthX: number;
  widthY: number;
  zMin: number;
  zMax: number;
  angleRad: number;
  layer: string;
  netName: string;
  priority: number;
}

interface CopperCylinderSolid {
  kind: "cylinder";
  x: number;
  y: number;
  radius: number;
  zMin: number;
  zMax: number;
  layer: string;
  netName: string;
  priority: number;
}

type CopperSolid = CopperBoxSolid | CopperCylinderSolid;

interface ViaSolid3D {
  x: number;
  y: number;
  drillMm: number;
  sizeMm: number;
  antipadDiameterMm: number;
  zMin: number;
  zMax: number;
  netName: string;
  layers: string[];
}

interface AntipadCutout3D {
  x: number;
  y: number;
  radius: number;
  zMin: number;
  zMax: number;
  layer: string;
  er: number;
  kappaSPerM: number;
}

interface LumpedPort3D {
  index: 1 | 2;
  name: "Port1" | "Port2";
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  zMin: number;
  zMax: number;
  impedanceOhm: number;
  excite: boolean;
}

function fmt(n: number, digits = 6): string {
  const clean = Math.abs(n) < 1e-12 ? 0 : n;
  return Number(clean.toFixed(digits)).toString();
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function normNet(name: string): string {
  return stripKiCadNetDecorators(name).toUpperCase();
}

function netsEquivalent(a: string, b: string, aId?: number, bId?: number): boolean {
  if (a.length > 0 && b.length > 0) {
    if (a === b) return true;
    const na = normNet(a);
    const nb = normNet(b);
    return na.length > 0 && na === nb;
  }
  return aId !== undefined && bId !== undefined && aId > 0 && aId === bId;
}

function sanitizeIdent(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "");
  if (!cleaned) return fallback;
  return /^[0-9]/.test(cleaned) ? `n_${cleaned}` : cleaned;
}

function isDielectricStackupLayer(layer: KiCadStackupLayer): boolean {
  const t = layer.type.toLowerCase();
  return t.includes("core") || t.includes("prepreg") || t.includes("dielectric");
}

function isCopperStackupLayer(layer: KiCadStackupLayer): boolean {
  const t = layer.type.toLowerCase();
  return t.includes("copper") || t === "signal" || t === "power" || t === "mixed" || layer.name.endsWith(".Cu");
}

function computeDielectricKappa(er: number, lossTangent: number, evalFreqHz: number): number {
  if (lossTangent <= 0 || er <= 0 || evalFreqHz <= 0) return 0;
  return 2 * Math.PI * evalFreqHz * EPS0_F_PER_M * er * lossTangent;
}

function extractStackup3D(board: KiCadBoard, evalFreqHz: number): StackupGeometry3D {
  const copperLayers: CopperLayerSpan[] = [];
  const copperByName = new Map<string, CopperLayerSpan>();
  const dielectricSlabs: DielectricSlab[] = [];

  if (board.stackup.length > 0) {
    const cuIndices: number[] = [];
    for (let i = 0; i < board.stackup.length; i++) {
      if (isCopperStackupLayer(board.stackup[i]!)) {
        cuIndices.push(i);
      }
    }

    const firstCu = cuIndices[0] ?? 0;
    const lastCu = cuIndices[cuIndices.length - 1] ?? board.stackup.length - 1;
    const slice = board.stackup.slice(firstCu, lastCu + 1);

    // Compute total thickness first so bottom (lastCu) starts at z = 0 and top (firstCu) ends at z = totalThickness
    let totalThickness = 0;
    for (const s of slice) {
      if (isCopperStackupLayer(s)) {
        totalThickness += s.thicknessMm && s.thicknessMm > 0 ? s.thicknessMm : 0.035;
      } else if (isDielectricStackupLayer(s)) {
        totalThickness += s.thicknessMm && s.thicknessMm > 0 ? s.thicknessMm : 0.2;
      }
    }

    // Walk from bottom (end of slice) upward to top (start of slice) so z=0 is B.Cu bottom
    let zCursor = 0;
    let dielCounter = 0;
    for (let i = slice.length - 1; i >= 0; i--) {
      const s = slice[i]!;
      if (isCopperStackupLayer(s)) {
        const thick = s.thicknessMm && s.thicknessMm > 0 ? s.thicknessMm : 0.035;
        const span: CopperLayerSpan = {
          name: s.name,
          zMin: zCursor,
          zMax: zCursor + thick,
          thicknessMm: thick,
        };
        copperLayers.push(span);
        copperByName.set(s.name, span);
        zCursor += thick;
      } else if (isDielectricStackupLayer(s)) {
        const thick = s.thicknessMm && s.thicknessMm > 0 ? s.thicknessMm : 0.2;
        const er = s.dielectricConstant !== undefined && s.dielectricConstant > 1 ? s.dielectricConstant : 4.4;
        const lt = s.lossTangent !== undefined && s.lossTangent >= 0 ? s.lossTangent : 0.02;
        dielCounter++;
        dielectricSlabs.push({
          name: s.name || `dielectric_${dielCounter}`,
          zMin: zCursor,
          zMax: zCursor + thick,
          er,
          lossTangent: lt,
          kappaSPerM: computeDielectricKappa(er, lt, evalFreqHz),
        });
        zCursor += thick;
      }
    }

    // Order copperLayers top-to-bottom (F.Cu first) for consistent reporting, while keeping zMin/zMax bottom-up
    copperLayers.reverse();
    dielectricSlabs.reverse();

    if (copperLayers.length > 0 && dielectricSlabs.length === 0 && totalThickness > 0) {
      const top = copperLayers[0]!;
      const bot = copperLayers[copperLayers.length - 1]!;
      if (top.zMin > bot.zMax) {
        dielectricSlabs.push({
          name: "dielectric_1",
          zMin: bot.zMax,
          zMax: top.zMin,
          er: 4.4,
          lossTangent: 0.02,
          kappaSPerM: computeDielectricKappa(4.4, 0.02, evalFreqHz),
        });
      }
    }
  }

  if (copperLayers.length === 0) {
    const cuNames: string[] = [];
    for (const l of board.layers) {
      if (l.name.endsWith(".Cu") || l.type === "signal" || l.type === "power" || l.type === "mixed") {
        cuNames.push(l.name);
      }
    }
    if (cuNames.length === 0) {
      cuNames.push("F.Cu", "B.Cu");
    } else if (cuNames.length === 1) {
      cuNames.push(cuNames[0] === "B.Cu" ? "F.Cu" : "B.Cu");
    }

    const boardThicknessMm = 1.6;
    const cuThick = 0.035;
    const numDiel = Math.max(1, cuNames.length - 1);
    const totalCuThick = cuNames.length * cuThick;
    const dielThick = Math.max(0.05, (boardThicknessMm - totalCuThick) / numDiel);

    // Build bottom-up
    let zCursor = 0;
    for (let i = cuNames.length - 1; i >= 0; i--) {
      const name = cuNames[i]!;
      const span: CopperLayerSpan = {
        name,
        zMin: zCursor,
        zMax: zCursor + cuThick,
        thicknessMm: cuThick,
      };
      copperLayers.push(span);
      copperByName.set(name, span);
      zCursor += cuThick;

      if (i > 0) {
        const er = 4.4;
        const lt = 0.02;
        dielectricSlabs.push({
          name: `dielectric_${i}`,
          zMin: zCursor,
          zMax: zCursor + dielThick,
          er,
          lossTangent: lt,
          kappaSPerM: computeDielectricKappa(er, lt, evalFreqHz),
        });
        zCursor += dielThick;
      }
    }

    copperLayers.reverse();
    dielectricSlabs.reverse();
  }

  const boardThicknessMm = Math.max(0.1, ...copperLayers.map((c) => c.zMax), ...dielectricSlabs.map((d) => d.zMax));

  let maxEr = 1.0;
  let erWeightSum = 0;
  let ltWeightSum = 0;
  let weightSum = 0;
  for (const d of dielectricSlabs) {
    const h = Math.max(0.01, d.zMax - d.zMin);
    if (d.er > maxEr) maxEr = d.er;
    erWeightSum += d.er * h;
    ltWeightSum += d.lossTangent * h;
    weightSum += h;
  }

  const meanEr = weightSum > 0 ? erWeightSum / weightSum : 4.4;
  const meanLossTangent = weightSum > 0 ? ltWeightSum / weightSum : 0.02;
  if (maxEr <= 1.0) maxEr = 4.4;

  let clearanceSum = 0;
  let clearanceCount = 0;
  for (const z of board.zones) {
    if (z.clearance !== undefined && z.clearance > 0) {
      clearanceSum += z.clearance;
      clearanceCount++;
    }
  }
  const defaultAntipadClearanceMm = clearanceCount > 0 ? clearanceSum / clearanceCount : 0.25;

  return {
    boardThicknessMm,
    copperLayers,
    copperByName,
    dielectricSlabs,
    maxEr,
    meanEr,
    meanLossTangent,
    defaultAntipadClearanceMm,
  };
}

function extractBoardBBox(board: KiCadBoard): BBox2D {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const expand = (x: number, y: number, pad = 0) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x - pad < minX) minX = x - pad;
    if (y - pad < minY) minY = y - pad;
    if (x + pad > maxX) maxX = x + pad;
    if (y + pad > maxY) maxY = y + pad;
  };

  if (board.outline.length >= 2) {
    for (const [x, y] of board.outline) {
      expand(x, y);
    }
  }

  if (!Number.isFinite(minX)) {
    for (const fp of board.footprints) {
      expand(fp.at[0], fp.at[1], 1.0);
      if (fp.courtyardBbox) {
        expand(fp.courtyardBbox[0], fp.courtyardBbox[1]);
        expand(fp.courtyardBbox[2], fp.courtyardBbox[3]);
      }
      for (const p of fp.pads) {
        const r = 0.5 * Math.max(p.size[0], p.size[1]);
        expand(p.boardPos[0], p.boardPos[1], r);
      }
    }
    for (const seg of board.segments) {
      const r = 0.5 * seg.width;
      expand(seg.start[0], seg.start[1], r);
      expand(seg.end[0], seg.end[1], r);
    }
    for (const arc of board.arcs) {
      const r = 0.5 * arc.width;
      expand(arc.start[0], arc.start[1], r);
      expand(arc.mid[0], arc.mid[1], r);
      expand(arc.end[0], arc.end[1], r);
    }
    for (const via of board.vias) {
      expand(via.at[0], via.at[1], 0.5 * via.size);
    }
    for (const zone of board.zones) {
      for (const [x, y] of zone.vertices) expand(x, y);
      if (zone.filledPolygons) {
        for (const poly of zone.filledPolygons) {
          for (const [x, y] of poly.vertices) expand(x, y);
        }
      }
    }
    if (Number.isFinite(minX)) {
      minX -= 1.0;
      minY -= 1.0;
      maxX += 1.0;
      maxY += 1.0;
    }
  }

  if (!Number.isFinite(minX) || maxX <= minX || maxY <= minY) {
    return { minX: 0, minY: 0, maxX: 20, maxY: 20 };
  }

  return { minX, minY, maxX, maxY };
}

function resolveTargetNet(board: KiCadBoard, requested?: string): string {
  if (requested !== undefined && requested.trim().length > 0) {
    return requested.trim();
  }
  for (const seg of board.segments) {
    if (seg.netName.length > 0 && !isGroundNet(seg.netName)) {
      return seg.netName;
    }
  }
  for (const arc of board.arcs) {
    if (arc.netName.length > 0 && !isGroundNet(arc.netName)) {
      return arc.netName;
    }
  }
  for (const via of board.vias) {
    if (via.netName.length > 0 && !isGroundNet(via.netName)) {
      return via.netName;
    }
  }
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (pad.netName.length > 0 && !isGroundNet(pad.netName)) {
        return pad.netName;
      }
    }
  }
  for (const net of board.nets) {
    if (net.name.length > 0 && !isGroundNet(net.name)) {
      return net.name;
    }
  }
  return "SIG";
}

function resolveCopperLayer(stackup: StackupGeometry3D, layerName: string): CopperLayerSpan | undefined {
  const direct = stackup.copperByName.get(layerName);
  if (direct) return direct;
  if (layerName === "*.Cu") {
    return stackup.copperLayers[0];
  }
  return undefined;
}

function resolveViaZSpan(via: KiCadVia, stackup: StackupGeometry3D): { zMin: number; zMax: number; layers: string[] } {
  const matched: CopperLayerSpan[] = [];
  for (const l of via.layers) {
    if (l === "*.Cu") {
      matched.push(...stackup.copperLayers);
    } else {
      const span = stackup.copperByName.get(l);
      if (span) matched.push(span);
    }
  }

  if (matched.length >= 2) {
    const zMin = Math.min(...matched.map((m) => m.zMin));
    const zMax = Math.max(...matched.map((m) => m.zMax));
    const uniqueNames = Array.from(new Set(matched.map((m) => m.name)));
    return { zMin, zMax, layers: uniqueNames };
  }

  const top = stackup.copperLayers[0]!;
  const bot = stackup.copperLayers[stackup.copperLayers.length - 1]!;
  return {
    zMin: Math.min(bot.zMin, top.zMin),
    zMax: Math.max(bot.zMax, top.zMax),
    layers: stackup.copperLayers.map((c) => c.name),
  };
}

function shouldIncludeNet(netName: string, filterTargetNet: string | undefined): boolean {
  if (filterTargetNet === undefined) return true;
  if (netName.length > 0 && isGroundNet(netName)) return true;
  return netsEquivalent(netName, filterTargetNet);
}

function collectCopperSolids(
  board: KiCadBoard,
  stackup: StackupGeometry3D,
  filterTargetNet: string | undefined,
): {
  solids: CopperSolid[];
  vias: ViaSolid3D[];
  antipads: AntipadCutout3D[];
  groundLayers: Set<string>;
} {
  const solids: CopperSolid[] = [];
  const vias: ViaSolid3D[] = [];
  const antipads: AntipadCutout3D[] = [];
  const groundLayers = new Set<string>();

  const defaultCu = stackup.copperLayers[0]!;

  // 1. Zones (copper pours / reference planes)
  interface ZoneBoxRecord {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
    zMin: number;
    zMax: number;
    layer: string;
    netName: string;
    clearance: number;
  }
  const zoneRecords: ZoneBoxRecord[] = [];

  for (const zone of board.zones) {
    if (zone.netName.length > 0 && isGroundNet(zone.netName)) {
      groundLayers.add(zone.layer);
    }
    if (!shouldIncludeNet(zone.netName, filterTargetNet)) continue;

    const polys =
      zone.filledPolygons && zone.filledPolygons.length > 0
        ? zone.filledPolygons
        : zone.vertices.length >= 3
          ? [{ layer: zone.layer, vertices: zone.vertices }]
          : [];

    for (const poly of polys) {
      if (poly.vertices.length < 3) continue;
      if (zone.netName.length > 0 && isGroundNet(zone.netName)) {
        groundLayers.add(poly.layer);
      }
      const cu = resolveCopperLayer(stackup, poly.layer);
      if (!cu) continue;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const [vx, vy] of poly.vertices) {
        if (vx < minX) minX = vx;
        if (vy < minY) minY = vy;
        if (vx > maxX) maxX = vx;
        if (vy > maxY) maxY = vy;
      }
      const lengthX = maxX - minX;
      const widthY = maxY - minY;
      if (lengthX <= 1e-6 || widthY <= 1e-6) continue;

      solids.push({
        kind: "box",
        cx: 0.5 * (minX + maxX),
        cy: 0.5 * (minY + maxY),
        lengthX,
        widthY,
        zMin: cu.zMin,
        zMax: cu.zMax,
        angleRad: 0,
        layer: cu.name,
        netName: zone.netName,
        priority: 5,
      });

      zoneRecords.push({
        minX,
        minY,
        maxX,
        maxY,
        zMin: cu.zMin,
        zMax: cu.zMax,
        layer: cu.name,
        netName: zone.netName,
        clearance: zone.clearance ?? stackup.defaultAntipadClearanceMm,
      });
    }
  }

  // 2. Segments
  for (const seg of board.segments) {
    if (!shouldIncludeNet(seg.netName, filterTargetNet)) continue;
    const cu = resolveCopperLayer(stackup, seg.layer);
    if (!cu) continue;

    const dx = seg.end[0] - seg.start[0];
    const dy = seg.end[1] - seg.start[1];
    const len = Math.hypot(dx, dy);
    const w = seg.width > 0 ? seg.width : 0.15;
    if (len <= 1e-6) {
      solids.push({
        kind: "box",
        cx: seg.start[0],
        cy: seg.start[1],
        lengthX: w,
        widthY: w,
        zMin: cu.zMin,
        zMax: cu.zMax,
        angleRad: 0,
        layer: cu.name,
        netName: seg.netName,
        priority: 15,
      });
      continue;
    }

    if (Math.abs(dy) < 1e-6) {
      solids.push({
        kind: "box",
        cx: 0.5 * (seg.start[0] + seg.end[0]),
        cy: 0.5 * (seg.start[1] + seg.end[1]),
        lengthX: len + w,
        widthY: w,
        zMin: cu.zMin,
        zMax: cu.zMax,
        angleRad: 0,
        layer: cu.name,
        netName: seg.netName,
        priority: 15,
      });
    } else if (Math.abs(dx) < 1e-6) {
      solids.push({
        kind: "box",
        cx: 0.5 * (seg.start[0] + seg.end[0]),
        cy: 0.5 * (seg.start[1] + seg.end[1]),
        lengthX: w,
        widthY: len + w,
        zMin: cu.zMin,
        zMax: cu.zMax,
        angleRad: 0,
        layer: cu.name,
        netName: seg.netName,
        priority: 15,
      });
    } else {
      solids.push({
        kind: "box",
        cx: 0.5 * (seg.start[0] + seg.end[0]),
        cy: 0.5 * (seg.start[1] + seg.end[1]),
        lengthX: len + w,
        widthY: w,
        zMin: cu.zMin,
        zMax: cu.zMax,
        angleRad: Math.atan2(dy, dx),
        layer: cu.name,
        netName: seg.netName,
        priority: 15,
      });
    }
  }

  // 3. Arcs (discretized into chord boxes)
  for (const arc of board.arcs) {
    if (!shouldIncludeNet(arc.netName, filterTargetNet)) continue;
    const cu = resolveCopperLayer(stackup, arc.layer);
    if (!cu) continue;
    const pts: [number, number][] = [arc.start, arc.mid, arc.end];
    const w = arc.width > 0 ? arc.width : 0.15;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      const dx = b[0] - a[0];
      const dy = b[1] - a[1];
      const len = Math.hypot(dx, dy);
      if (len <= 1e-6) continue;
      solids.push({
        kind: "box",
        cx: 0.5 * (a[0] + b[0]),
        cy: 0.5 * (a[1] + b[1]),
        lengthX: len + w,
        widthY: w,
        zMin: cu.zMin,
        zMax: cu.zMax,
        angleRad: Math.atan2(dy, dx),
        layer: cu.name,
        netName: arc.netName,
        priority: 15,
      });
    }
  }

  // 4. Footprint pads
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (pad.padType === "np_thru_hole") continue;
      if (!shouldIncludeNet(pad.netName, filterTargetNet)) continue;

      const padCuLayers: CopperLayerSpan[] = [];
      if (pad.layers.includes("*.Cu")) {
        padCuLayers.push(...stackup.copperLayers);
      } else {
        for (const l of pad.layers) {
          const cu = stackup.copperByName.get(l);
          if (cu) padCuLayers.push(cu);
        }
      }
      if (padCuLayers.length === 0) {
        const fallbackCu = stackup.copperByName.get(fp.layer) ?? defaultCu;
        padCuLayers.push(fallbackCu);
      }

      const sx = pad.size[0] > 0 ? pad.size[0] : 0.5;
      const sy = pad.size[1] > 0 ? pad.size[1] : sx;

      for (const cu of padCuLayers) {
        if (pad.shape === "circle" && Math.abs(sx - sy) < 1e-6) {
          solids.push({
            kind: "cylinder",
            x: pad.boardPos[0],
            y: pad.boardPos[1],
            radius: 0.5 * sx,
            zMin: cu.zMin,
            zMax: cu.zMax,
            layer: cu.name,
            netName: pad.netName,
            priority: 16,
          });
        } else {
          solids.push({
            kind: "box",
            cx: pad.boardPos[0],
            cy: pad.boardPos[1],
            lengthX: sx,
            widthY: sy,
            zMin: cu.zMin,
            zMax: cu.zMax,
            angleRad: (pad.rotation * Math.PI) / 180,
            layer: cu.name,
            netName: pad.netName,
            priority: 16,
          });
        }
      }

      // Through-hole pad plated barrel
      if (pad.padType === "thru_hole" && pad.drill > 0 && padCuLayers.length >= 2) {
        const zMin = Math.min(...padCuLayers.map((c) => c.zMin));
        const zMax = Math.max(...padCuLayers.map((c) => c.zMax));
        const drillMm = pad.drill;
        const sizeMm = Math.max(sx, sy, drillMm + 0.2);
        const antipadDiameterMm = Math.max(sizeMm * 1.5, sizeMm + 2 * stackup.defaultAntipadClearanceMm);
        vias.push({
          x: pad.boardPos[0],
          y: pad.boardPos[1],
          drillMm,
          sizeMm,
          antipadDiameterMm,
          zMin,
          zMax,
          netName: pad.netName,
          layers: padCuLayers.map((c) => c.name),
        });
      }
    }
  }

  // 5. Vias & antipad clearance cylinders
  for (const via of board.vias) {
    if (!shouldIncludeNet(via.netName, filterTargetNet)) continue;
    const drillMm = via.drill > 0 ? via.drill : 0.25;
    const sizeMm = via.size > drillMm ? via.size : drillMm + 0.25;
    const span = resolveViaZSpan(via, stackup);
    const antipadDiameterMm = Math.max(sizeMm * 1.5, sizeMm + 2 * stackup.defaultAntipadClearanceMm);

    vias.push({
      x: via.at[0],
      y: via.at[1],
      drillMm,
      sizeMm,
      antipadDiameterMm,
      zMin: span.zMin,
      zMax: span.zMax,
      netName: via.netName,
      layers: span.layers,
    });
  }

  // Generate antipad clearance cylinders where a via passes through a zone of a different net
  for (const via of vias) {
    for (const zone of zoneRecords) {
      if (via.zMin > zone.zMax + 1e-6 || via.zMax < zone.zMin - 1e-6) continue;
      if (netsEquivalent(via.netName, zone.netName)) continue;
      if (
        via.x < zone.minX - 0.5 * via.antipadDiameterMm ||
        via.x > zone.maxX + 0.5 * via.antipadDiameterMm ||
        via.y < zone.minY - 0.5 * via.antipadDiameterMm ||
        via.y > zone.maxY + 0.5 * via.antipadDiameterMm
      ) {
        continue;
      }

      const antipadRadius = Math.max(0.5 * via.antipadDiameterMm, 0.5 * via.sizeMm + zone.clearance);
      const nearestSlab = stackup.dielectricSlabs.reduce(
        (best, d) => {
          const dist = Math.abs(0.5 * (d.zMin + d.zMax) - 0.5 * (zone.zMin + zone.zMax));
          return dist < best.dist ? { dist, slab: d } : best;
        },
        { dist: Infinity, slab: stackup.dielectricSlabs[0] },
      ).slab;

      antipads.push({
        x: via.x,
        y: via.y,
        radius: antipadRadius,
        zMin: zone.zMin,
        zMax: zone.zMax,
        layer: zone.layer,
        er: nearestSlab?.er ?? stackup.meanEr,
        kappaSPerM: nearestSlab?.kappaSPerM ?? 0,
      });
    }
  }

  return { solids, vias, antipads, groundLayers };
}

function findNearestReferencePlane(
  traceLayer: CopperLayerSpan,
  stackup: StackupGeometry3D,
  groundLayers: Set<string>,
): CopperLayerSpan {
  const candidates = stackup.copperLayers.filter(
    (c) => c.name !== traceLayer.name && (groundLayers.size === 0 || groundLayers.has(c.name)),
  );
  const pool = candidates.length > 0 ? candidates : stackup.copperLayers.filter((c) => c.name !== traceLayer.name);
  if (pool.length === 0) return traceLayer;

  const traceMid = 0.5 * (traceLayer.zMin + traceLayer.zMax);
  // Prefer ground planes in groundLayers closest to traceLayer; fallback to bottom copper
  let best = pool[0]!;
  let bestDist = Infinity;
  for (const c of pool) {
    const mid = 0.5 * (c.zMin + c.zMax);
    const dist = Math.abs(mid - traceMid);
    if (dist < bestDist) {
      bestDist = dist;
      best = c;
    }
  }
  return best;
}

function makePortAtEndpoint(
  index: 1 | 2,
  x: number,
  y: number,
  traceWidth: number,
  traceLayer: CopperLayerSpan,
  stackup: StackupGeometry3D,
  groundLayers: Set<string>,
  impedanceOhm: number,
): LumpedPort3D {
  const refLayer = findNearestReferencePlane(traceLayer, stackup, groundLayers);
  let zMin: number;
  let zMax: number;

  if (traceLayer.zMin > refLayer.zMax + 1e-6) {
    zMin = refLayer.zMax;
    zMax = traceLayer.zMin;
  } else if (refLayer.zMin > traceLayer.zMax + 1e-6) {
    zMin = traceLayer.zMax;
    zMax = refLayer.zMin;
  } else {
    // Coplanar fallback: span across the adjacent dielectric or board thickness
    const bot = stackup.copperLayers[stackup.copperLayers.length - 1]!;
    const top = stackup.copperLayers[0]!;
    if (traceLayer.zMin > bot.zMax + 1e-6) {
      zMin = bot.zMax;
      zMax = traceLayer.zMin;
    } else if (top.zMin > traceLayer.zMax + 1e-6) {
      zMin = traceLayer.zMax;
      zMax = top.zMin;
    } else {
      zMin = 0;
      zMax = Math.max(0.1, stackup.boardThicknessMm);
    }
  }

  const halfW = Math.max(0.05, 0.5 * traceWidth);
  return {
    index,
    name: index === 1 ? "Port1" : "Port2",
    xMin: x - halfW,
    xMax: x + halfW,
    yMin: y - halfW,
    yMax: y + halfW,
    zMin,
    zMax,
    impedanceOhm,
    excite: index === 1,
  };
}

function resolveTargetNetPorts(
  board: KiCadBoard,
  stackup: StackupGeometry3D,
  targetNet: string,
  groundLayers: Set<string>,
  boardBBox: BBox2D,
  impedanceOhm: number,
): LumpedPort3D[] {
  const netSegs = board.segments.filter((s) => netsEquivalent(s.netName, targetNet));
  const defaultCu = stackup.copperLayers[0]!;

  if (netSegs.length > 0) {
    // Build vertex connectivity graph across segments & vias to locate the two true trace endpoints
    interface EndpointNode {
      key: string;
      x: number;
      y: number;
      layer: string;
      width: number;
      degree: number;
    }

    const nodes = new Map<string, EndpointNode>();
    const quantKey = (x: number, y: number, layer: string) =>
      `${Math.round(x * 1000)}:${Math.round(y * 1000)}:${layer}`;

    const addNode = (x: number, y: number, layer: string, width: number) => {
      const k = quantKey(x, y, layer);
      const existing = nodes.get(k);
      if (existing) {
        existing.degree++;
        existing.width = Math.max(existing.width, width);
      } else {
        nodes.set(k, { key: k, x, y, layer, width, degree: 1 });
      }
    };

    for (const seg of netSegs) {
      const w = seg.width > 0 ? seg.width : 0.2;
      addNode(seg.start[0], seg.start[1], seg.layer, w);
      addNode(seg.end[0], seg.end[1], seg.layer, w);
    }

    // Vias on targetNet join segment endpoints across layers at the same XY
    const netVias = board.vias.filter((v) => netsEquivalent(v.netName, targetNet));
    for (const via of netVias) {
      const matching = Array.from(nodes.values()).filter(
        (n) => Math.hypot(n.x - via.at[0], n.y - via.at[1]) <= Math.max(0.2, 0.5 * via.size),
      );
      if (matching.length >= 2) {
        for (const m of matching) m.degree += matching.length - 1;
      }
    }

    const degreeOne = Array.from(nodes.values()).filter((n) => n.degree === 1);
    let ep1: EndpointNode;
    let ep2: EndpointNode;

    if (degreeOne.length >= 2) {
      // Pick the farthest pair of degree-1 endpoints
      ep1 = degreeOne[0]!;
      ep2 = degreeOne[1]!;
      let bestDist = -1;
      for (let i = 0; i < degreeOne.length; i++) {
        for (let j = i + 1; j < degreeOne.length; j++) {
          const d = Math.hypot(degreeOne[i]!.x - degreeOne[j]!.x, degreeOne[i]!.y - degreeOne[j]!.y);
          if (d > bestDist) {
            bestDist = d;
            ep1 = degreeOne[i]!;
            ep2 = degreeOne[j]!;
          }
        }
      }
    } else {
      const firstSeg = netSegs[0]!;
      const lastSeg = netSegs[netSegs.length - 1]!;
      ep1 = {
        key: "s",
        x: firstSeg.start[0],
        y: firstSeg.start[1],
        layer: firstSeg.layer,
        width: firstSeg.width > 0 ? firstSeg.width : 0.2,
        degree: 1,
      };
      ep2 = {
        key: "e",
        x: lastSeg.end[0],
        y: lastSeg.end[1],
        layer: lastSeg.layer,
        width: lastSeg.width > 0 ? lastSeg.width : 0.2,
        degree: 1,
      };
    }

    const layer1 = resolveCopperLayer(stackup, ep1.layer) ?? defaultCu;
    const layer2 = resolveCopperLayer(stackup, ep2.layer) ?? defaultCu;

    return [
      makePortAtEndpoint(1, ep1.x, ep1.y, ep1.width, layer1, stackup, groundLayers, impedanceOhm),
      makePortAtEndpoint(2, ep2.x, ep2.y, ep2.width, layer2, stackup, groundLayers, impedanceOhm),
    ];
  }

  // Fallback to pads belonging to targetNet
  const netPads: { x: number; y: number; w: number; layer: CopperLayerSpan }[] = [];
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (pad.padType === "np_thru_hole") continue;
      if (!netsEquivalent(pad.netName, targetNet)) continue;
      const layerName = pad.layers.find((l) => stackup.copperByName.has(l)) ?? fp.layer;
      const cu = resolveCopperLayer(stackup, layerName) ?? defaultCu;
      netPads.push({
        x: pad.boardPos[0],
        y: pad.boardPos[1],
        w: Math.max(0.2, Math.min(pad.size[0], pad.size[1])),
        layer: cu,
      });
    }
  }

  if (netPads.length >= 2) {
    const p1 = netPads[0]!;
    const p2 = netPads[netPads.length - 1]!;
    return [
      makePortAtEndpoint(1, p1.x, p1.y, p1.w, p1.layer, stackup, groundLayers, impedanceOhm),
      makePortAtEndpoint(2, p2.x, p2.y, p2.w, p2.layer, stackup, groundLayers, impedanceOhm),
    ];
  }

  if (netPads.length === 1) {
    const p1 = netPads[0]!;
    return [makePortAtEndpoint(1, p1.x, p1.y, p1.w, p1.layer, stackup, groundLayers, impedanceOhm)];
  }

  // Final synthetic fallback across board centerline so generated script remains runnable
  const midY = 0.5 * (boardBBox.minY + boardBBox.maxY);
  const spanX = boardBBox.maxX - boardBBox.minX;
  const x1 = boardBBox.minX + 0.15 * spanX;
  const x2 = boardBBox.maxX - 0.15 * spanX;
  return [
    makePortAtEndpoint(1, x1, midY, 0.25, defaultCu, stackup, groundLayers, impedanceOhm),
    makePortAtEndpoint(2, x2, midY, 0.25, defaultCu, stackup, groundLayers, impedanceOhm),
  ];
}

function buildPythonScript(params: {
  targetNet: string;
  fMaxGHz: number;
  meshResolutionMm: number;
  airboxMarginMm: number;
  portImpedanceOhm: number;
  boundaryCondition: "PML_8" | "MUR";
  boardBBox: BBox2D;
  stackup: StackupGeometry3D;
  solids: CopperSolid[];
  vias: ViaSolid3D[];
  antipads: AntipadCutout3D[];
  ports: LumpedPort3D[];
}): string {
  const {
    targetNet,
    fMaxGHz,
    meshResolutionMm,
    airboxMarginMm,
    portImpedanceOhm,
    boundaryCondition,
    boardBBox,
    stackup,
    solids,
    vias,
    antipads,
    ports,
  } = params;

  const lines: string[] = [];
  const netIdent = sanitizeIdent(targetNet, "SIG");

  lines.push("#!/usr/bin/env python3");
  lines.push("# Generated by @modelscript/kicad OpenEMS 3D Full-Wave EM Exporter");
  lines.push(`# Target Net: ${targetNet}`);
  lines.push("");
  lines.push("import os");
  lines.push("import numpy as np");
  lines.push("from CSXCAD import ContinuousStructure");
  lines.push("from openEMS import openEMS");
  lines.push("");
  lines.push(`f_max = ${fmt(fMaxGHz * 1e9, 6)}`);
  lines.push("f0 = 0.5 * f_max");
  lines.push("fc = 0.5 * f_max");
  lines.push("unit = 1e-3  # mm");
  lines.push(`mesh_res_mm = ${fmt(meshResolutionMm, 6)}`);
  lines.push(`port_impedance = ${fmt(portImpedanceOhm, 4)}`);
  lines.push("");
  lines.push("FDTD = openEMS(NrTS=50000, EndCriteria=1e-4)");
  lines.push("FDTD.SetGaussExcite(f0, fc)");
  lines.push(
    `FDTD.SetBoundaryCond(['${boundaryCondition}', '${boundaryCondition}', '${boundaryCondition}', '${boundaryCondition}', '${boundaryCondition}', '${boundaryCondition}'])`,
  );
  lines.push("");
  lines.push("CSX = ContinuousStructure()");
  lines.push("FDTD.SetCSX(CSX)");
  lines.push("mesh = CSX.GetGrid()");
  lines.push("mesh.SetDeltaUnit(unit)");
  lines.push("");

  lines.push("# Dielectric stackup slabs");
  stackup.dielectricSlabs.forEach((d, idx) => {
    const varName = `diel_${idx + 1}`;
    const matName = sanitizeIdent(d.name, `dielectric_${idx + 1}`);
    lines.push(
      `# ${matName}: Epsilon=${fmt(d.er, 4)}, LossTangent=${fmt(d.lossTangent, 5)}, Kappa=${fmt(d.kappaSPerM, 6)} S/m`,
    );
    lines.push(`${varName} = CSX.AddMaterial('${matName}')`);
    lines.push(`${varName}.SetMaterialProperty(epsilon=${fmt(d.er, 4)}, kappa=${fmt(d.kappaSPerM, 6)})`);
    lines.push(
      `${varName}.AddBox(priority=1, start=[${fmt(boardBBox.minX)}, ${fmt(boardBBox.minY)}, ${fmt(d.zMin)}], stop=[${fmt(boardBBox.maxX)}, ${fmt(boardBBox.maxY)}, ${fmt(d.zMax)}])`,
    );
  });
  lines.push("");

  lines.push("# Copper traces, pads, and planes");
  lines.push("copper = CSX.AddMetal('copper')");
  solids.forEach((s, idx) => {
    if (s.kind === "cylinder") {
      lines.push(
        `copper.AddCylinder(priority=${s.priority}, start=[${fmt(s.x)}, ${fmt(s.y)}, ${fmt(s.zMin)}], stop=[${fmt(s.x)}, ${fmt(s.y)}, ${fmt(s.zMax)}], radius=${fmt(s.radius)})`,
      );
    } else if (Math.abs(s.angleRad) < 1e-6) {
      const x1 = s.cx - 0.5 * s.lengthX;
      const x2 = s.cx + 0.5 * s.lengthX;
      const y1 = s.cy - 0.5 * s.widthY;
      const y2 = s.cy + 0.5 * s.widthY;
      lines.push(
        `copper.AddBox(priority=${s.priority}, start=[${fmt(x1)}, ${fmt(y1)}, ${fmt(s.zMin)}], stop=[${fmt(x2)}, ${fmt(y2)}, ${fmt(s.zMax)}])`,
      );
    } else {
      const primVar = `cu_box_${idx + 1}`;
      lines.push(
        `${primVar} = copper.AddBox(priority=${s.priority}, start=[${fmt(-0.5 * s.lengthX)}, ${fmt(-0.5 * s.widthY)}, ${fmt(s.zMin)}], stop=[${fmt(0.5 * s.lengthX)}, ${fmt(0.5 * s.widthY)}, ${fmt(s.zMax)}])`,
      );
      lines.push(`${primVar}.AddTransform('Rotate_Z', ${fmt(s.angleRad, 6)})`);
      lines.push(`${primVar}.AddTransform('Translate', [${fmt(s.cx)}, ${fmt(s.cy)}, 0.0])`);
    }
  });
  lines.push("");

  if (antipads.length > 0) {
    lines.push("# Via antipad clearances in reference planes");
    antipads.forEach((a, idx) => {
      const apVar = `antipad_${idx + 1}`;
      lines.push(`${apVar} = CSX.AddMaterial('antipad_${idx + 1}')`);
      lines.push(`${apVar}.SetMaterialProperty(epsilon=${fmt(a.er, 4)}, kappa=${fmt(a.kappaSPerM, 6)})`);
      lines.push(
        `${apVar}.AddCylinder(priority=12, start=[${fmt(a.x)}, ${fmt(a.y)}, ${fmt(a.zMin)}], stop=[${fmt(a.x)}, ${fmt(a.y)}, ${fmt(a.zMax)}], radius=${fmt(a.radius)})`,
      );
    });
    lines.push("");
  }

  if (vias.length > 0) {
    lines.push("# Cylindrical copper vias and drill barrels");
    vias.forEach((v) => {
      lines.push(
        `copper.AddCylinder(priority=20, start=[${fmt(v.x)}, ${fmt(v.y)}, ${fmt(v.zMin)}], stop=[${fmt(v.x)}, ${fmt(v.y)}, ${fmt(v.zMax)}], radius=${fmt(0.5 * v.sizeMm)})`,
      );
    });
    lines.push("");
  }

  lines.push("# Lumped excitation ports");
  for (const p of ports) {
    lines.push(
      `port${p.index} = FDTD.AddLumpedPort(${p.index}, port_impedance, start=[${fmt(p.xMin)}, ${fmt(p.yMin)}, ${fmt(p.zMin)}], stop=[${fmt(p.xMax)}, ${fmt(p.yMax)}, ${fmt(p.zMax)}], p_dir='z', excite=${p.excite ? "1.0" : "0.0"}, priority=5)`,
    );
  }
  lines.push("");

  const domMinX = boardBBox.minX - airboxMarginMm;
  const domMaxX = boardBBox.maxX + airboxMarginMm;
  const domMinY = boardBBox.minY - airboxMarginMm;
  const domMaxY = boardBBox.maxY + airboxMarginMm;
  const domMinZ = -airboxMarginMm;
  const domMaxZ = stackup.boardThicknessMm + airboxMarginMm;

  lines.push("# Rectilinear graded FDTD mesh");
  lines.push(`mesh.AddLine('x', [${fmt(domMinX)}, ${fmt(boardBBox.minX)}, ${fmt(boardBBox.maxX)}, ${fmt(domMaxX)}])`);
  lines.push(`mesh.AddLine('y', [${fmt(domMinY)}, ${fmt(boardBBox.minY)}, ${fmt(boardBBox.maxY)}, ${fmt(domMaxY)}])`);
  lines.push(`mesh.AddLine('z', [${fmt(domMinZ)}, 0.0, ${fmt(stackup.boardThicknessMm)}, ${fmt(domMaxZ)}])`);
  lines.push("mesh.DetectEdges(CSX)");
  lines.push("mesh.SmoothMeshLines('all', mesh_res_mm, 1.3)");
  lines.push("");
  lines.push("sim_path = os.path.abspath('openems_sim')");
  lines.push("os.makedirs(sim_path, exist_ok=True)");
  lines.push("FDTD.Run(sim_path, cleanup=True)");
  lines.push("");
  lines.push("freq = np.linspace(1e8, f_max, 201)");
  for (const p of ports) {
    lines.push(`port${p.index}.CalcPort(sim_path, freq)`);
  }
  if (ports.length >= 2) {
    lines.push("s11 = port1.uf_ref / port1.uf_inc");
    lines.push("s21 = port2.uf_ref / port1.uf_inc");
    lines.push(`s2p_path = os.path.join(sim_path, '${netIdent}.s2p')`);
    lines.push("with open(s2p_path, 'w', encoding='utf-8') as f:");
    lines.push(`    f.write('! OpenEMS 2-Port S-Parameter Export for ${targetNet}\\n')`);
    lines.push("    f.write(f'# GHz S RI R {port_impedance:.6g}\\n')");
    lines.push("    for idx, f_hz in enumerate(freq):");
    lines.push("        f.write(");
    lines.push("            f'{f_hz / 1e9:.6f} '");
    lines.push("            f'{s11[idx].real:.8e} {s11[idx].imag:.8e} '");
    lines.push("            f'{s21[idx].real:.8e} {s21[idx].imag:.8e} '");
    lines.push("            f'{s21[idx].real:.8e} {s21[idx].imag:.8e} '");
    lines.push("            f'{s11[idx].real:.8e} {s11[idx].imag:.8e}\\n'");
    lines.push("        )");
  } else if (ports.length === 1) {
    lines.push("s11 = port1.uf_ref / port1.uf_inc");
    lines.push(`s1p_path = os.path.join(sim_path, '${netIdent}.s2p')`);
    lines.push("with open(s1p_path, 'w', encoding='utf-8') as f:");
    lines.push(`    f.write('! OpenEMS 1-Port S-Parameter Export for ${targetNet}\\n')`);
    lines.push("    f.write(f'# GHz S RI R {port_impedance:.6g}\\n')");
    lines.push("    for idx, f_hz in enumerate(freq):");
    lines.push("        f.write(f'{f_hz / 1e9:.6f} {s11[idx].real:.8e} {s11[idx].imag:.8e} 0 0 0 0 0 0\\n')");
  }

  return lines.join("\n") + "\n";
}

function buildOctaveScript(params: {
  targetNet: string;
  fMaxGHz: number;
  meshResolutionMm: number;
  airboxMarginMm: number;
  portImpedanceOhm: number;
  boundaryCondition: "PML_8" | "MUR";
  boardBBox: BBox2D;
  stackup: StackupGeometry3D;
  solids: CopperSolid[];
  vias: ViaSolid3D[];
  antipads: AntipadCutout3D[];
  ports: LumpedPort3D[];
}): string {
  const {
    targetNet,
    fMaxGHz,
    meshResolutionMm,
    airboxMarginMm,
    portImpedanceOhm,
    boundaryCondition,
    boardBBox,
    stackup,
    solids,
    vias,
    antipads,
    ports,
  } = params;

  const lines: string[] = [];
  const netIdent = sanitizeIdent(targetNet, "SIG");

  lines.push("% Generated by @modelscript/kicad OpenEMS 3D Full-Wave EM Exporter");
  lines.push(`% Target Net: ${targetNet}`);
  lines.push("physical_constants;");
  lines.push("");
  lines.push(`f_max = ${fmt(fMaxGHz * 1e9, 6)};`);
  lines.push("f0 = 0.5 * f_max;");
  lines.push("fc = 0.5 * f_max;");
  lines.push("unit = 1e-3;");
  lines.push(`mesh_res_mm = ${fmt(meshResolutionMm, 6)};`);
  lines.push(`port_impedance = ${fmt(portImpedanceOhm, 4)};`);
  lines.push("");
  lines.push("FDTD = InitFDTD('NrTS', 50000, 'EndCriteria', 1e-4);");
  lines.push("FDTD = SetGaussExcite(FDTD, f0, fc);");
  lines.push(
    `FDTD = SetBoundaryCond(FDTD, {'${boundaryCondition}', '${boundaryCondition}', '${boundaryCondition}', '${boundaryCondition}', '${boundaryCondition}', '${boundaryCondition}'});`,
  );
  lines.push("");
  lines.push("CSX = InitCSX();");
  lines.push("");

  lines.push("% Dielectric stackup slabs");
  stackup.dielectricSlabs.forEach((d, idx) => {
    const matName = sanitizeIdent(d.name, `dielectric_${idx + 1}`);
    lines.push(`CSX = AddMaterial(CSX, '${matName}');`);
    lines.push(
      `CSX = SetMaterialProperty(CSX, '${matName}', 'Epsilon', ${fmt(d.er, 4)}, 'Kappa', ${fmt(d.kappaSPerM, 6)});`,
    );
    lines.push(
      `CSX = AddBox(CSX, '${matName}', 1, [${fmt(boardBBox.minX)}, ${fmt(boardBBox.minY)}, ${fmt(d.zMin)}], [${fmt(boardBBox.maxX)}, ${fmt(boardBBox.maxY)}, ${fmt(d.zMax)}]);`,
    );
  });
  lines.push("");

  lines.push("% Copper traces, pads, and planes");
  lines.push("CSX = AddMetal(CSX, 'copper');");
  for (const s of solids) {
    if (s.kind === "cylinder") {
      lines.push(
        `CSX = AddCylinder(CSX, 'copper', ${s.priority}, [${fmt(s.x)}, ${fmt(s.y)}, ${fmt(s.zMin)}], [${fmt(s.x)}, ${fmt(s.y)}, ${fmt(s.zMax)}], ${fmt(s.radius)});`,
      );
    } else if (Math.abs(s.angleRad) < 1e-6) {
      const x1 = s.cx - 0.5 * s.lengthX;
      const x2 = s.cx + 0.5 * s.lengthX;
      const y1 = s.cy - 0.5 * s.widthY;
      const y2 = s.cy + 0.5 * s.widthY;
      lines.push(
        `CSX = AddBox(CSX, 'copper', ${s.priority}, [${fmt(x1)}, ${fmt(y1)}, ${fmt(s.zMin)}], [${fmt(x2)}, ${fmt(y2)}, ${fmt(s.zMax)}]);`,
      );
    } else {
      lines.push(
        `CSX = AddBox(CSX, 'copper', ${s.priority}, [${fmt(-0.5 * s.lengthX)}, ${fmt(-0.5 * s.widthY)}, ${fmt(s.zMin)}], [${fmt(0.5 * s.lengthX)}, ${fmt(0.5 * s.widthY)}, ${fmt(s.zMax)}], 'Transform', {'Rotate_Z', ${fmt(s.angleRad, 6)}, 'Translate', [${fmt(s.cx)}, ${fmt(s.cy)}, 0]});`,
      );
    }
  }
  lines.push("");

  if (antipads.length > 0) {
    lines.push("% Via antipad clearances");
    antipads.forEach((a, idx) => {
      const mat = `antipad_${idx + 1}`;
      lines.push(`CSX = AddMaterial(CSX, '${mat}');`);
      lines.push(
        `CSX = SetMaterialProperty(CSX, '${mat}', 'Epsilon', ${fmt(a.er, 4)}, 'Kappa', ${fmt(a.kappaSPerM, 6)});`,
      );
      lines.push(
        `CSX = AddCylinder(CSX, '${mat}', 12, [${fmt(a.x)}, ${fmt(a.y)}, ${fmt(a.zMin)}], [${fmt(a.x)}, ${fmt(a.y)}, ${fmt(a.zMax)}], ${fmt(a.radius)});`,
      );
    });
    lines.push("");
  }

  if (vias.length > 0) {
    lines.push("% Cylindrical copper vias");
    for (const v of vias) {
      lines.push(
        `CSX = AddCylinder(CSX, 'copper', 20, [${fmt(v.x)}, ${fmt(v.y)}, ${fmt(v.zMin)}], [${fmt(v.x)}, ${fmt(v.y)}, ${fmt(v.zMax)}], ${fmt(0.5 * v.sizeMm)});`,
      );
    }
    lines.push("");
  }

  lines.push("% Lumped excitation ports");
  for (const p of ports) {
    lines.push(
      `[CSX, port{${p.index}}] = AddLumpedPort(CSX, 5, ${p.index}, port_impedance, [${fmt(p.xMin)}, ${fmt(p.yMin)}, ${fmt(p.zMin)}], [${fmt(p.xMax)}, ${fmt(p.yMax)}, ${fmt(p.zMax)}], [0 0 1], ${p.excite ? "true" : "false"});`,
    );
  }
  lines.push("");

  const domMinX = boardBBox.minX - airboxMarginMm;
  const domMaxX = boardBBox.maxX + airboxMarginMm;
  const domMinY = boardBBox.minY - airboxMarginMm;
  const domMaxY = boardBBox.maxY + airboxMarginMm;
  const domMinZ = -airboxMarginMm;
  const domMaxZ = stackup.boardThicknessMm + airboxMarginMm;

  lines.push("% Rectilinear mesh");
  lines.push(`mesh.x = [${fmt(domMinX)}, ${fmt(boardBBox.minX)}, ${fmt(boardBBox.maxX)}, ${fmt(domMaxX)}];`);
  lines.push(`mesh.y = [${fmt(domMinY)}, ${fmt(boardBBox.minY)}, ${fmt(boardBBox.maxY)}, ${fmt(domMaxY)}];`);
  lines.push(`mesh.z = [${fmt(domMinZ)}, 0, ${fmt(stackup.boardThicknessMm)}, ${fmt(domMaxZ)}];`);
  lines.push("mesh = DetectEdges(CSX, mesh);");
  lines.push("mesh = SmoothMesh(mesh, mesh_res_mm, 1.3);");
  lines.push("CSX = DefineRectGrid(CSX, unit, mesh);");
  lines.push("");
  lines.push("sim_path = 'openems_sim';");
  lines.push(`sim_xml = '${netIdent}.xml';`);
  lines.push("mkdir(sim_path);");
  lines.push("WriteOpenEMS([sim_path '/' sim_xml], FDTD, CSX);");
  lines.push("RunOpenEMS(sim_path, sim_xml);");
  lines.push("");
  lines.push("freq = linspace(1e8, f_max, 201);");
  for (const p of ports) {
    lines.push(`port{${p.index}} = calcPort(port{${p.index}}, sim_path, freq);`);
  }
  if (ports.length >= 2) {
    lines.push("s11 = port{1}.uf.ref ./ port{1}.uf.inc;");
    lines.push("s21 = port{2}.uf.ref ./ port{1}.uf.inc;");
    lines.push(`write_touchstone('s', freq, [s11; s21; s21; s11], [sim_path '/${netIdent}.s2p'], port_impedance);`);
  }

  return lines.join("\n") + "\n";
}

function buildGmshGeo(params: {
  targetNet: string;
  meshResolutionMm: number;
  airboxMarginMm: number;
  boardBBox: BBox2D;
  stackup: StackupGeometry3D;
  solids: CopperSolid[];
  vias: ViaSolid3D[];
  antipads: AntipadCutout3D[];
  ports: LumpedPort3D[];
}): string {
  const { targetNet, meshResolutionMm, airboxMarginMm, boardBBox, stackup, solids, vias, antipads, ports } = params;

  const lines: string[] = [];
  let nextVolId = 1;
  const allocVol = () => nextVolId++;

  const dielectricVolExprs: string[] = [];
  const copperVolExprs: string[] = [];
  const viaVolExprs: string[] = [];
  const port1VolIds: number[] = [];
  const port2VolIds: number[] = [];

  lines.push("// Generated by @modelscript/kicad OpenEMS / Gmsh 3D Full-Wave EM Exporter");
  lines.push(`// Target Net: ${targetNet}`);
  lines.push('SetFactory("OpenCASCADE");');
  lines.push("");
  lines.push(`Mesh.CharacteristicLengthMin = ${fmt(Math.max(0.01, meshResolutionMm * 0.25), 6)};`);
  lines.push(`Mesh.CharacteristicLengthMax = ${fmt(meshResolutionMm, 6)};`);
  lines.push("");

  // 1. Dielectric slabs
  lines.push("// Dielectric stackup layers");
  const boardDx = Math.max(0.05, boardBBox.maxX - boardBBox.minX);
  const boardDy = Math.max(0.05, boardBBox.maxY - boardBBox.minY);
  for (const d of stackup.dielectricSlabs) {
    const dz = Math.max(0.005, d.zMax - d.zMin);
    const id = allocVol();
    lines.push(`// ${d.name}: Er=${fmt(d.er, 4)}, tanD=${fmt(d.lossTangent, 5)}`);
    lines.push(
      `Box(${id}) = {${fmt(boardBBox.minX)}, ${fmt(boardBBox.minY)}, ${fmt(d.zMin)}, ${fmt(boardDx)}, ${fmt(boardDy)}, ${fmt(dz)}};`,
    );
    dielectricVolExprs.push(`${id}`);
  }
  lines.push("");

  // 2. Copper traces, pads, and planes (with BooleanDifference antipad cuts where applicable)
  lines.push("// Copper traces, pads, and reference planes");
  solids.forEach((s, idx) => {
    const dz = Math.max(0.002, s.zMax - s.zMin);
    const id = allocVol();
    if (s.kind === "cylinder") {
      lines.push(
        `Cylinder(${id}) = {${fmt(s.x)}, ${fmt(s.y)}, ${fmt(s.zMin)}, 0, 0, ${fmt(dz)}, ${fmt(Math.max(0.01, s.radius))}};`,
      );
    } else if (Math.abs(s.angleRad) < 1e-6) {
      const x = s.cx - 0.5 * s.lengthX;
      const y = s.cy - 0.5 * s.widthY;
      lines.push(
        `Box(${id}) = {${fmt(x)}, ${fmt(y)}, ${fmt(s.zMin)}, ${fmt(Math.max(0.005, s.lengthX))}, ${fmt(Math.max(0.005, s.widthY))}, ${fmt(dz)}};`,
      );
    } else {
      lines.push(
        `Box(${id}) = {${fmt(-0.5 * s.lengthX)}, ${fmt(-0.5 * s.widthY)}, ${fmt(s.zMin)}, ${fmt(Math.max(0.005, s.lengthX))}, ${fmt(Math.max(0.005, s.widthY))}, ${fmt(dz)}};`,
      );
      lines.push(`Rotate {{0, 0, 1}, {0, 0, 0}, ${fmt(s.angleRad, 6)}} { Volume{${id}}; }`);
      lines.push(`Translate {${fmt(s.cx)}, ${fmt(s.cy)}, 0} { Volume{${id}}; }`);
    }

    // Check if any antipads sit in this zone layer and intersect this solid's XY bounds
    if (s.kind === "box" && s.priority <= 5) {
      const matchingAntipads = antipads.filter(
        (a) =>
          a.layer === s.layer &&
          a.x >= s.cx - 0.5 * s.lengthX - a.radius &&
          a.x <= s.cx + 0.5 * s.lengthX + a.radius &&
          a.y >= s.cy - 0.5 * s.widthY - a.radius &&
          a.y <= s.cy + 0.5 * s.widthY + a.radius,
      );
      if (matchingAntipads.length > 0) {
        const cutIds: number[] = [];
        for (const a of matchingAntipads) {
          const apId = allocVol();
          lines.push(
            `Cylinder(${apId}) = {${fmt(a.x)}, ${fmt(a.y)}, ${fmt(s.zMin - 0.001)}, 0, 0, ${fmt(dz + 0.002)}, ${fmt(a.radius)}};`,
          );
          cutIds.push(apId);
        }
        const outArr = `cu_plane_${idx + 1}[]`;
        lines.push(`${outArr} = BooleanDifference{ Volume{${id}}; Delete; }{ Volume{${cutIds.join(", ")}}; Delete; };`);
        copperVolExprs.push(outArr);
        return;
      }
    }

    copperVolExprs.push(`${id}`);
  });
  lines.push("");

  // 3. Cylindrical vias (hollow barrel via BooleanDifference with inner drill cylinder)
  if (vias.length > 0) {
    lines.push("// Cylindrical copper vias (barrel = outer pad/annular minus inner drill)");
    vias.forEach((v, idx) => {
      const dz = Math.max(0.01, v.zMax - v.zMin);
      const outerR = Math.max(0.05, 0.5 * v.sizeMm);
      const innerR = Math.max(0.01, Math.min(outerR * 0.85, 0.5 * v.drillMm));
      const outerId = allocVol();
      const drillId = allocVol();
      lines.push(
        `Cylinder(${outerId}) = {${fmt(v.x)}, ${fmt(v.y)}, ${fmt(v.zMin)}, 0, 0, ${fmt(dz)}, ${fmt(outerR)}};`,
      );
      lines.push(
        `Cylinder(${drillId}) = {${fmt(v.x)}, ${fmt(v.y)}, ${fmt(v.zMin - 0.001)}, 0, 0, ${fmt(dz + 0.002)}, ${fmt(innerR)}};`,
      );
      const barrelVar = `via_barrel_${idx + 1}[]`;
      lines.push(`${barrelVar} = BooleanDifference{ Volume{${outerId}}; Delete; }{ Volume{${drillId}}; Delete; };`);
      viaVolExprs.push(barrelVar);
    });
    lines.push("");
  }

  // 4. Lumped excitation ports
  lines.push("// Lumped excitation port volumes");
  for (const p of ports) {
    const id = allocVol();
    const dx = Math.max(0.01, p.xMax - p.xMin);
    const dy = Math.max(0.01, p.yMax - p.yMin);
    const dz = Math.max(0.01, p.zMax - p.zMin);
    lines.push(`Box(${id}) = {${fmt(p.xMin)}, ${fmt(p.yMin)}, ${fmt(p.zMin)}, ${fmt(dx)}, ${fmt(dy)}, ${fmt(dz)}};`);
    if (p.index === 1) port1VolIds.push(id);
    else port2VolIds.push(id);
  }
  lines.push("");

  // 5. Enclosing Airbox (BooleanDifference subtracting board dielectric core so domains stay conformal)
  const domMinX = boardBBox.minX - airboxMarginMm;
  const domMinY = boardBBox.minY - airboxMarginMm;
  const domMinZ = -airboxMarginMm;
  const domDx = boardDx + 2 * airboxMarginMm;
  const domDy = boardDy + 2 * airboxMarginMm;
  const domDz = stackup.boardThicknessMm + 2 * airboxMarginMm;

  const airOuterId = allocVol();
  lines.push("// Enclosing airbox radiation domain");
  lines.push(
    `Box(${airOuterId}) = {${fmt(domMinX)}, ${fmt(domMinY)}, ${fmt(domMinZ)}, ${fmt(domDx)}, ${fmt(domDy)}, ${fmt(domDz)}};`,
  );
  if (dielectricVolExprs.length > 0) {
    lines.push(
      `airbox_vols[] = BooleanDifference{ Volume{${airOuterId}}; Delete; }{ Volume{${dielectricVolExprs.join(", ")}}; };`,
    );
  } else {
    lines.push(`airbox_vols[] = {${airOuterId}};`);
  }
  lines.push("");

  // 6. Physical Volume & Physical Surface assignments
  lines.push("// Physical groups for solver boundary and material tagging");
  lines.push(`Physical Volume("Copper") = {${copperVolExprs.join(", ")}};`);
  lines.push(`Physical Volume("Dielectric") = {${dielectricVolExprs.join(", ")}};`);
  lines.push(`Physical Volume("Vias") = {${viaVolExprs.join(", ")}};`);
  lines.push(`Physical Volume("Port1") = {${port1VolIds.join(", ")}};`);
  lines.push(`Physical Volume("Port2") = {${port2VolIds.join(", ")}};`);
  lines.push('Physical Volume("Airbox") = {airbox_vols[]};');

  if (port1VolIds.length > 0) {
    lines.push(`Physical Surface("Port1") = Boundary{ Volume{${port1VolIds.join(", ")}}; };`);
  } else {
    lines.push('Physical Surface("Port1") = {};');
  }
  if (port2VolIds.length > 0) {
    lines.push(`Physical Surface("Port2") = Boundary{ Volume{${port2VolIds.join(", ")}}; };`);
  } else {
    lines.push('Physical Surface("Port2") = {};');
  }
  lines.push('Physical Surface("Airbox") = Boundary{ Volume{airbox_vols[]}; };');

  return lines.join("\n") + "\n";
}

function estimateMeshCells(
  boardBBox: BBox2D,
  boardThicknessMm: number,
  airboxMarginMm: number,
  meshResolutionMm: number,
): number {
  const spanX = boardBBox.maxX - boardBBox.minX + 2 * airboxMarginMm;
  const spanY = boardBBox.maxY - boardBBox.minY + 2 * airboxMarginMm;
  const nx = Math.max(8, Math.ceil(spanX / meshResolutionMm));
  const ny = Math.max(8, Math.ceil(spanY / meshResolutionMm));
  const nzBoard = Math.max(4, Math.ceil(boardThicknessMm / Math.min(meshResolutionMm, 0.15)));
  const nzAir = 2 * Math.max(4, Math.ceil(airboxMarginMm / Math.max(meshResolutionMm, 0.5)));
  return nx * ny * (nzBoard + nzAir);
}

/**
 * Exports a KiCad PCB board (or raw `.kicad_pcb` S-expression source) to
 * OpenEMS Python, GNU Octave, and Gmsh OpenCASCADE 3D full-wave EM decks.
 */
export function exportBoardToOpenEmsDeck(
  boardOrSource: KiCadBoard | string,
  options?: OpenEmsExportOptions,
): OpenEmsDeckResult {
  const board = typeof boardOrSource === "string" ? parseKiCadBoard(boardOrSource) : boardOrSource;

  const fMaxGHz = Math.max(0.1, options?.fMaxGHz ?? 20);
  const evalFreqHz = 0.5 * fMaxGHz * 1e9;
  const airboxMarginMm = Math.max(0.5, options?.airboxMarginMm ?? 5.0);
  const portImpedanceOhm = clamp(options?.portImpedanceOhm ?? 50, 1, 10000);
  const boundaryCondition: "PML_8" | "MUR" = options?.boundaryCondition ?? "PML_8";

  const stackup = extractStackup3D(board, evalFreqHz);
  const defaultMeshResMm = Math.min(0.25, C0_MM_PER_NS / (20 * fMaxGHz * Math.sqrt(stackup.maxEr)));
  const meshResolutionMm = Math.max(0.01, options?.meshResolutionMm ?? defaultMeshResMm);

  const boardBBox = extractBoardBBox(board);
  const filterTargetNet =
    options?.targetNet !== undefined && options.targetNet.trim().length > 0 ? options.targetNet.trim() : undefined;
  const targetNet = resolveTargetNet(board, filterTargetNet);

  const { solids, vias, antipads, groundLayers } = collectCopperSolids(board, stackup, filterTargetNet);
  const ports = resolveTargetNetPorts(board, stackup, targetNet, groundLayers, boardBBox, portImpedanceOhm);

  const pythonScript = buildPythonScript({
    targetNet,
    fMaxGHz,
    meshResolutionMm,
    airboxMarginMm,
    portImpedanceOhm,
    boundaryCondition,
    boardBBox,
    stackup,
    solids,
    vias,
    antipads,
    ports,
  });

  const octaveScript = buildOctaveScript({
    targetNet,
    fMaxGHz,
    meshResolutionMm,
    airboxMarginMm,
    portImpedanceOhm,
    boundaryCondition,
    boardBBox,
    stackup,
    solids,
    vias,
    antipads,
    ports,
  });

  const gmshGeo = buildGmshGeo({
    targetNet,
    meshResolutionMm,
    airboxMarginMm,
    boardBBox,
    stackup,
    solids,
    vias,
    antipads,
    ports,
  });

  const conductorBoxCount = solids.filter((s) => s.kind === "box").length;
  const dielectricLayerCount = stackup.dielectricSlabs.length;
  const viaCount = vias.length;
  const portCount = ports.length;
  const meshCellEstimate = estimateMeshCells(boardBBox, stackup.boardThicknessMm, airboxMarginMm, meshResolutionMm);

  return {
    pythonScript,
    octaveScript,
    gmshGeo,
    targetNet,
    conductorBoxCount,
    dielectricLayerCount,
    viaCount,
    portCount,
    meshCellEstimate,
  };
}

/**
 * Exports a KiCad PCB board (or raw `.kicad_pcb` S-expression source) directly
 * to a Gmsh OpenCASCADE (`.geo`) 3D mesh geometry script.
 */
export function exportBoardToGmshGeo(boardOrSource: KiCadBoard | string, options?: OpenEmsExportOptions): string {
  return exportBoardToOpenEmsDeck(boardOrSource, options).gmshGeo;
}
