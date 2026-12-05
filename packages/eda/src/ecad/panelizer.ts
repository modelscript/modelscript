// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PCB Panelizer (V-Score & Mouse-Bites).
 *
 * Tiles a single-board `PCBLayout` into an N×M manufacturing panel with:
 *   - Perimeter breakaway rails (`railWidthMm`)
 *   - Configurable inter-board spacing (`gapMm`) and alternate-row 180° rotation
 *   - 4 corner non-plated through-hole (NPTH) tooling holes
 *   - 3 asymmetric global copper fiducials (TopCopper + BottomCopper)
 *   - V-Score lines (`layer: "VScore"`) or Mouse-Bite NPTH drill clusters
 *   - Per-instance refdes, net, BOM, and NetlistGraph suffix scoping (`_R1C1`, ...)
 */

import type {
  BoardOutline,
  BomEntry,
  CopperZone,
  KeepoutRegion,
  PCBLayout,
  PadDefinition,
  PcbGraphicLine,
  PcbGraphicPoly,
  PcbGraphicText,
  TraceArc,
  TraceSegment,
  ViaDefinition,
} from "./gerber.js";
import type { Net, NetlistComponent, NetlistGraph, NetlistPin } from "./netlist.js";

// ── Public types ──

/** Separation method between panelized boards and rails. */
export type PanelSeparationStyle = "v-score" | "mouse-bites";

/** Configuration options for PCB panelization. */
export interface PanelizeOptions {
  /** Number of board rows in the panel (default: 2). */
  rows?: number | undefined;
  /** Number of board columns in the panel (default: 2). */
  cols?: number | undefined;
  /** Perimeter rail width in mm (default: 5.0). */
  railWidthMm?: number | undefined;
  /** Inter-board gap in mm (default: 0 for "v-score", 2.0 for "mouse-bites"). */
  gapMm?: number | undefined;
  /** Board separation method (default: "v-score"). */
  separationStyle?: PanelSeparationStyle | undefined;
  /** Rotate odd rows (1-indexed even rows, i.e., r % 2 === 1) by 180° (default: false). */
  rotateAlternateRows?: boolean | undefined;
  /** Corner NPTH tooling hole drill diameter in mm (default: 3.2). */
  toolingHoleDrillMm?: number | undefined;
  /** Global copper fiducial pad diameter in mm (default: 1.0). */
  fiducialDiameterMm?: number | undefined;
  /** Mouse-bite drill hole diameter in mm (default: 0.5). */
  mouseBiteDrillMm?: number | undefined;
  /** Center-to-center pitch between mouse-bite drills in mm (default: 0.8). */
  mouseBitePitchMm?: number | undefined;
  /** Number of drills per mouse-bite cluster (default: 5). */
  mouseBiteCount?: number | undefined;
}

/** Global copper fiducial placed on the panel rails. */
export interface PanelFiducial {
  id: string;
  center: [number, number];
  diameterMm: number;
  clearanceMm: number;
  layer: string;
}

/** Corner NPTH tooling hole placed on the panel rails. */
export interface PanelToolingHole {
  id: string;
  center: [number, number];
  drillMm: number;
}

/** Full-panel V-score cut line. */
export interface PanelVScoreLine {
  start: [number, number];
  end: [number, number];
  orientation: "horizontal" | "vertical";
}

/** Metadata for a single board instance placed in the panel. */
export interface PanelInstanceInfo {
  row: number;
  col: number;
  suffix: string;
  originMm: [number, number];
  rotationDeg: number;
}

/** Result of panelizing a `PCBLayout`. */
export interface PanelizeResult {
  layout: PCBLayout;
  panelWidthMm: number;
  panelHeightMm: number;
  boardWidthMm: number;
  boardHeightMm: number;
  rows: number;
  cols: number;
  instanceCount: number;
  instances: PanelInstanceInfo[];
  fiducials: PanelFiducial[];
  toolingHoles: PanelToolingHole[];
  vScoreLines: PanelVScoreLine[];
  mouseBiteDrills: Array<[number, number]>;
}

// ── Geometry helpers ──

interface BoundingBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

function computeBoardBounds(layout: PCBLayout): BoundingBox {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const includePoint = (pt: readonly [number, number]): void => {
    const x = pt[0];
    const y = pt[1];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  if (layout.outline && layout.outline.vertices.length > 0) {
    for (const v of layout.outline.vertices) {
      includePoint(v);
    }
  } else {
    for (const pad of layout.pads) {
      includePoint(pad.center);
    }
    for (const trace of layout.traces) {
      includePoint(trace.start);
      includePoint(trace.end);
    }
    for (const via of layout.vias) {
      includePoint(via.center);
    }
    if (layout.arcs) {
      for (const arc of layout.arcs) {
        includePoint(arc.start);
        includePoint(arc.mid);
        includePoint(arc.end);
      }
    }
    if (layout.graphicLines) {
      for (const line of layout.graphicLines) {
        includePoint(line.start);
        includePoint(line.end);
      }
    }
    if (layout.graphicPolys) {
      for (const poly of layout.graphicPolys) {
        for (const v of poly.vertices) {
          includePoint(v);
        }
      }
    }
    if (layout.zones) {
      for (const zone of layout.zones) {
        for (const v of zone.vertices) {
          includePoint(v);
        }
      }
    }
    if (layout.keepouts) {
      for (const keepout of layout.keepouts) {
        for (const v of keepout.vertices) {
          includePoint(v);
        }
      }
    }
    if (layout.graphicTexts) {
      for (const txt of layout.graphicTexts) {
        includePoint(txt.at);
      }
    }
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return { minX: 0, minY: 0, maxX: 0, maxY: 0 };
  }

  return { minX, minY, maxX, maxY };
}

function roundCoord(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function makeTransformPoint(
  bounds: BoundingBox,
  boardWidthMm: number,
  boardHeightMm: number,
  originX: number,
  originY: number,
  rotate180: boolean,
): (pt: readonly [number, number]) => [number, number] {
  return (pt: readonly [number, number]): [number, number] => {
    const lx = pt[0] - bounds.minX;
    const ly = pt[1] - bounds.minY;
    const rx = rotate180 ? boardWidthMm - lx : lx;
    const ry = rotate180 ? boardHeightMm - ly : ly;
    return [roundCoord(originX + rx), roundCoord(originY + ry)];
  };
}

// ── Scoping & cloning helpers ──

function scopeNetName(net: string, suffix: string): string {
  return net ? `${net}${suffix}` : "";
}

function scopePin(pin: NetlistPin, suffix: string): NetlistPin {
  const scopedComp = `${pin.component}${suffix}`;
  const scopedName = `${scopedComp}.${pin.localName}`;
  return {
    name: scopedName,
    component: scopedComp,
    localName: pin.localName,
  };
}

function scopeComponentPinRef(pinRef: string, compName: string, suffix: string): string {
  const prefix = `${compName}.`;
  if (pinRef.startsWith(prefix)) {
    return `${compName}${suffix}.${pinRef.slice(prefix.length)}`;
  }
  return pinRef;
}

function clonePad(
  pad: PadDefinition,
  tx: (pt: readonly [number, number]) => [number, number],
  suffix: string,
  rotDeg: number,
): PadDefinition {
  const cloned: PadDefinition = {
    center: tx(pad.center),
    shape: pad.shape,
    width: pad.width,
    height: pad.height,
    rotation: (pad.rotation ?? 0) + rotDeg,
    drill: pad.drill,
    layer: pad.layer,
    net: scopeNetName(pad.net, suffix),
    component: `${pad.component}${suffix}`,
  };
  if (pad.drillWidth !== undefined) cloned.drillWidth = pad.drillWidth;
  if (pad.drillHeight !== undefined) cloned.drillHeight = pad.drillHeight;
  if (pad.slotLength !== undefined) cloned.slotLength = pad.slotLength;
  if (pad.slotAngle !== undefined) cloned.slotAngle = pad.slotAngle + rotDeg;
  if (pad.chamferRatio !== undefined) cloned.chamferRatio = pad.chamferRatio;
  if (pad.plated !== undefined) cloned.plated = pad.plated;
  if (pad.layers !== undefined) cloned.layers = [...pad.layers];
  return cloned;
}

function cloneBomEntry(
  entry: BomEntry,
  tx: (pt: readonly [number, number]) => [number, number],
  suffix: string,
): BomEntry {
  const cloned: BomEntry = {
    refDes: `${entry.refDes}${suffix}`,
  };
  if (entry.value !== undefined) cloned.value = entry.value;
  if (entry.mpn !== undefined) cloned.mpn = entry.mpn;
  if (entry.footprint !== undefined) cloned.footprint = entry.footprint;
  if (entry.bodySizeMm !== undefined) cloned.bodySizeMm = [entry.bodySizeMm[0], entry.bodySizeMm[1]];
  if (entry.fabPolygon !== undefined) cloned.fabPolygon = entry.fabPolygon.map(tx);
  if (entry.models3d !== undefined) {
    cloned.models3d = entry.models3d.map((m) => ({
      path: m.path,
      offsetMm: [...m.offsetMm],
      scale: [...m.scale],
      rotateDeg: [...m.rotateDeg],
    }));
  }
  if (entry.dnp !== undefined) cloned.dnp = entry.dnp;
  return cloned;
}

// ── Hardware feature builders ──

function buildToolingHoles(
  panelWidthMm: number,
  panelHeightMm: number,
  railWidthMm: number,
  drillMm: number,
): { holes: PanelToolingHole[]; pads: PadDefinition[] } {
  if (railWidthMm <= 0 || drillMm <= 0) {
    return { holes: [], pads: [] };
  }

  const offset = railWidthMm * 0.5;
  const specs: Array<{ id: string; center: [number, number] }> = [
    { id: "TH_BL", center: [roundCoord(offset), roundCoord(offset)] },
    { id: "TH_BR", center: [roundCoord(panelWidthMm - offset), roundCoord(offset)] },
    { id: "TH_TL", center: [roundCoord(offset), roundCoord(panelHeightMm - offset)] },
    { id: "TH_TR", center: [roundCoord(panelWidthMm - offset), roundCoord(panelHeightMm - offset)] },
  ];

  const holes: PanelToolingHole[] = [];
  const pads: PadDefinition[] = [];
  for (const spec of specs) {
    holes.push({
      id: spec.id,
      center: spec.center,
      drillMm,
    });
    pads.push({
      center: spec.center,
      shape: "circle",
      width: drillMm,
      height: drillMm,
      drill: drillMm,
      plated: false,
      layer: "Multi",
      net: "",
      component: "PANEL_TOOLING",
    });
  }

  return { holes, pads };
}

function buildFiducials(
  panelWidthMm: number,
  panelHeightMm: number,
  railWidthMm: number,
  toolingHoleDrillMm: number,
  diameterMm: number,
): { fiducials: PanelFiducial[]; pads: PadDefinition[] } {
  if (railWidthMm <= 0 || diameterMm <= 0) {
    return { fiducials: [], pads: [] };
  }

  const minClearX = railWidthMm * 0.5 + toolingHoleDrillMm * 0.5 + diameterMm + 1.0;
  const leftX = roundCoord(Math.min(Math.max(railWidthMm + 3.0, minClearX), panelWidthMm * 0.35));
  const asymmetricShift = Math.min(5.0, Math.max(1.0, (panelWidthMm - 2 * leftX) * 0.25));
  const rightX = roundCoord(Math.max(leftX + 1.0, panelWidthMm - leftX - asymmetricShift));
  const bottomY = roundCoord(railWidthMm * 0.5);
  const topY = roundCoord(panelHeightMm - railWidthMm * 0.5);
  const clearanceMm = diameterMm;

  const specs: Array<{ id: string; center: [number, number] }> = [
    { id: "FID_BL", center: [leftX, bottomY] },
    { id: "FID_TL", center: [leftX, topY] },
    { id: "FID_BR", center: [rightX, bottomY] },
  ];

  const fiducials: PanelFiducial[] = [];
  const pads: PadDefinition[] = [];

  for (const spec of specs) {
    fiducials.push({
      id: spec.id,
      center: spec.center,
      diameterMm,
      clearanceMm,
      layer: "TopCopper,BottomCopper",
    });

    for (const copperLayer of ["TopCopper", "BottomCopper"] as const) {
      pads.push({
        center: spec.center,
        shape: "circle",
        width: diameterMm,
        height: diameterMm,
        drill: 0,
        layer: copperLayer,
        net: "",
        component: "PANEL_FID",
      });
    }
  }

  return { fiducials, pads };
}

function buildVScoreFeatures(
  panelWidthMm: number,
  panelHeightMm: number,
  boardWidthMm: number,
  boardHeightMm: number,
  railWidthMm: number,
  gapMm: number,
  rows: number,
  cols: number,
): { lines: PanelVScoreLine[]; graphicLines: PcbGraphicLine[] } {
  const lines: PanelVScoreLine[] = [];
  const graphicLines: PcbGraphicLine[] = [];
  const seen = new Set<string>();

  const addLine = (orientation: "horizontal" | "vertical", coord: number): void => {
    const c = roundCoord(coord);
    const key = `${orientation}:${c.toFixed(4)}`;
    if (seen.has(key)) return;
    seen.add(key);

    const start: [number, number] = orientation === "horizontal" ? [0, c] : [c, 0];
    const end: [number, number] =
      orientation === "horizontal" ? [roundCoord(panelWidthMm), c] : [c, roundCoord(panelHeightMm)];

    lines.push({ start, end, orientation });
    graphicLines.push({
      start,
      end,
      width: 0.2,
      layer: "VScore",
    });
  };

  // Top & bottom rail boundaries
  if (railWidthMm > 0) {
    addLine("horizontal", railWidthMm);
    addLine("horizontal", panelHeightMm - railWidthMm);
    addLine("vertical", railWidthMm);
    addLine("vertical", panelWidthMm - railWidthMm);
  }

  // Inter-row boundaries
  for (let r = 1; r < rows; r++) {
    const rowStart = railWidthMm + r * (boardHeightMm + gapMm);
    if (gapMm > 0) {
      addLine("horizontal", rowStart - gapMm);
    }
    addLine("horizontal", rowStart);
  }

  // Inter-column boundaries
  for (let c = 1; c < cols; c++) {
    const colStart = railWidthMm + c * (boardWidthMm + gapMm);
    if (gapMm > 0) {
      addLine("vertical", colStart - gapMm);
    }
    addLine("vertical", colStart);
  }

  return { lines, graphicLines };
}

function buildMouseBiteFeatures(
  panelWidthMm: number,
  panelHeightMm: number,
  boardWidthMm: number,
  boardHeightMm: number,
  railWidthMm: number,
  gapMm: number,
  rows: number,
  cols: number,
  drillMm: number,
  pitchMm: number,
  count: number,
): { drills: Array<[number, number]>; pads: PadDefinition[]; slotHoles: [number, number][][] } {
  const drills: Array<[number, number]> = [];
  const pads: PadDefinition[] = [];
  const slotHoles: [number, number][][] = [];

  if (count <= 0 || drillMm <= 0) {
    return { drills, pads, slotHoles };
  }

  const emitCluster = (cx: number, cy: number, orientation: "horizontal" | "vertical"): void => {
    const span = (count - 1) * pitchMm;
    const startOffset = -span * 0.5;
    for (let i = 0; i < count; i++) {
      const d = startOffset + i * pitchMm;
      const pt: [number, number] =
        orientation === "horizontal" ? [roundCoord(cx + d), roundCoord(cy)] : [roundCoord(cx), roundCoord(cy + d)];
      drills.push(pt);
      pads.push({
        center: pt,
        shape: "circle",
        width: drillMm,
        height: drillMm,
        drill: drillMm,
        plated: false,
        layer: "Multi",
        net: "",
        component: "PANEL_MOUSEBITE",
      });
    }
  };

  const tabHalf = (count - 1) * pitchMm * 0.5 + drillMm;

  const addRoutedSlotsForHorizontalSpan = (x0: number, x1: number, y0: number, y1: number, tabCx: number): void => {
    if (y1 - y0 <= 0) return;
    const leftSlotEnd = tabCx - tabHalf;
    if (leftSlotEnd - x0 >= 1.0) {
      slotHoles.push([
        [roundCoord(x0), roundCoord(y0)],
        [roundCoord(leftSlotEnd), roundCoord(y0)],
        [roundCoord(leftSlotEnd), roundCoord(y1)],
        [roundCoord(x0), roundCoord(y1)],
      ]);
    }
    const rightSlotStart = tabCx + tabHalf;
    if (x1 - rightSlotStart >= 1.0) {
      slotHoles.push([
        [roundCoord(rightSlotStart), roundCoord(y0)],
        [roundCoord(x1), roundCoord(y0)],
        [roundCoord(x1), roundCoord(y1)],
        [roundCoord(rightSlotStart), roundCoord(y1)],
      ]);
    }
  };

  const addRoutedSlotsForVerticalSpan = (x0: number, x1: number, y0: number, y1: number, tabCy: number): void => {
    if (x1 - x0 <= 0) return;
    const bottomSlotEnd = tabCy - tabHalf;
    if (bottomSlotEnd - y0 >= 1.0) {
      slotHoles.push([
        [roundCoord(x0), roundCoord(y0)],
        [roundCoord(x1), roundCoord(y0)],
        [roundCoord(x1), roundCoord(bottomSlotEnd)],
        [roundCoord(x0), roundCoord(bottomSlotEnd)],
      ]);
    }
    const topSlotStart = tabCy + tabHalf;
    if (y1 - topSlotStart >= 1.0) {
      slotHoles.push([
        [roundCoord(x0), roundCoord(topSlotStart)],
        [roundCoord(x1), roundCoord(topSlotStart)],
        [roundCoord(x1), roundCoord(y1)],
        [roundCoord(x0), roundCoord(y1)],
      ]);
    }
  };

  // Horizontal inter-board gaps
  for (let r = 1; r < rows; r++) {
    const y1 = railWidthMm + r * (boardHeightMm + gapMm);
    const y0 = y1 - gapMm;
    const yMid = (y0 + y1) * 0.5;
    for (let c = 0; c < cols; c++) {
      const bx0 = railWidthMm + c * (boardWidthMm + gapMm);
      const cx = bx0 + boardWidthMm * 0.5;
      emitCluster(cx, yMid, "horizontal");
      addRoutedSlotsForHorizontalSpan(bx0, bx0 + boardWidthMm, y0, y1, cx);
    }
  }

  // Vertical inter-board gaps
  for (let c = 1; c < cols; c++) {
    const x1 = railWidthMm + c * (boardWidthMm + gapMm);
    const x0 = x1 - gapMm;
    const xMid = (x0 + x1) * 0.5;
    for (let r = 0; r < rows; r++) {
      const by0 = railWidthMm + r * (boardHeightMm + gapMm);
      const cy = by0 + boardHeightMm * 0.5;
      emitCluster(xMid, cy, "vertical");
      addRoutedSlotsForVerticalSpan(x0, x1, by0, by0 + boardHeightMm, cy);
    }
  }

  // Rail junctions when gapMm > 0 and railWidthMm > 0
  if (gapMm > 0 && railWidthMm > 0) {
    for (let c = 0; c < cols; c++) {
      const bx0 = railWidthMm + c * (boardWidthMm + gapMm);
      const cx = bx0 + boardWidthMm * 0.5;
      emitCluster(cx, railWidthMm, "horizontal");
      emitCluster(cx, panelHeightMm - railWidthMm, "horizontal");
    }
    for (let r = 0; r < rows; r++) {
      const by0 = railWidthMm + r * (boardHeightMm + gapMm);
      const cy = by0 + boardHeightMm * 0.5;
      emitCluster(railWidthMm, cy, "vertical");
      emitCluster(panelWidthMm - railWidthMm, cy, "vertical");
    }
  }

  return { drills, pads, slotHoles };
}

// ── Public API ──

/**
 * Panelize a single-board `PCBLayout` into a `rows × cols` manufacturing panel.
 */
export function panelizePcbLayout(layout: PCBLayout, options?: PanelizeOptions): PanelizeResult {
  const rows = options?.rows ?? 2;
  const cols = options?.cols ?? 2;
  if (!Number.isInteger(rows) || rows < 1) {
    throw new RangeError(`Panel rows must be an integer >= 1, got ${rows}`);
  }
  if (!Number.isInteger(cols) || cols < 1) {
    throw new RangeError(`Panel cols must be an integer >= 1, got ${cols}`);
  }

  const separationStyle: PanelSeparationStyle = options?.separationStyle ?? "v-score";
  const railWidthMm = options?.railWidthMm ?? 5.0;
  const gapMm = options?.gapMm ?? (separationStyle === "v-score" ? 0 : 2.0);
  const rotateAlternateRows = options?.rotateAlternateRows ?? false;
  const toolingHoleDrillMm = options?.toolingHoleDrillMm ?? 3.2;
  const fiducialDiameterMm = options?.fiducialDiameterMm ?? 1.0;
  const mouseBiteDrillMm = options?.mouseBiteDrillMm ?? 0.5;
  const mouseBitePitchMm = options?.mouseBitePitchMm ?? 0.8;
  const mouseBiteCount = options?.mouseBiteCount ?? 5;

  if (railWidthMm < 0 || !Number.isFinite(railWidthMm)) {
    throw new RangeError(`railWidthMm must be a finite number >= 0, got ${railWidthMm}`);
  }
  if (gapMm < 0 || !Number.isFinite(gapMm)) {
    throw new RangeError(`gapMm must be a finite number >= 0, got ${gapMm}`);
  }

  const bounds = computeBoardBounds(layout);
  const boardWidthMm = roundCoord(bounds.maxX - bounds.minX);
  const boardHeightMm = roundCoord(bounds.maxY - bounds.minY);

  const panelWidthMm = roundCoord(2 * railWidthMm + cols * boardWidthMm + (cols - 1) * gapMm);
  const panelHeightMm = roundCoord(2 * railWidthMm + rows * boardHeightMm + (rows - 1) * gapMm);

  const instances: PanelInstanceInfo[] = [];
  const traces: TraceSegment[] = [];
  const pads: PadDefinition[] = [];
  const vias: ViaDefinition[] = [];
  const arcs: TraceArc[] = [];
  const zones: CopperZone[] = [];
  const keepouts: KeepoutRegion[] = [];
  const graphicLines: PcbGraphicLine[] = [];
  const graphicPolys: PcbGraphicPoly[] = [];
  const graphicTexts: PcbGraphicText[] = [];
  const outlineHoles: [number, number][][] = [];
  const panelBom: Record<string, BomEntry> = {};
  const panelNetlistNets: Net[] = [];
  const panelNetlistComponents: NetlistComponent[] = [];

  for (let r = 0; r < rows; r++) {
    const rotate180 = rotateAlternateRows && r % 2 === 1;
    const rotDeg = rotate180 ? 180 : 0;

    for (let c = 0; c < cols; c++) {
      const suffix = `_R${r + 1}C${c + 1}`;
      const bx0 = roundCoord(railWidthMm + c * (boardWidthMm + gapMm));
      const by0 = roundCoord(railWidthMm + r * (boardHeightMm + gapMm));
      const tx = makeTransformPoint(bounds, boardWidthMm, boardHeightMm, bx0, by0, rotate180);

      instances.push({
        row: r,
        col: c,
        suffix,
        originMm: [bx0, by0],
        rotationDeg: rotDeg,
      });

      for (const pad of layout.pads) {
        pads.push(clonePad(pad, tx, suffix, rotDeg));
      }

      for (const seg of layout.traces) {
        traces.push({
          start: tx(seg.start),
          end: tx(seg.end),
          width: seg.width,
          layer: seg.layer,
          net: scopeNetName(seg.net, suffix),
        });
      }

      if (layout.arcs) {
        for (const arc of layout.arcs) {
          arcs.push({
            start: tx(arc.start),
            mid: tx(arc.mid),
            end: tx(arc.end),
            width: arc.width,
            layer: arc.layer,
            net: scopeNetName(arc.net, suffix),
          });
        }
      }

      for (const via of layout.vias) {
        const clonedVia: ViaDefinition = {
          center: tx(via.center),
          drill: via.drill,
          annularRing: via.annularRing,
          net: scopeNetName(via.net, suffix),
        };
        if (via.layers !== undefined) {
          clonedVia.layers = [via.layers[0], via.layers[1]];
        }
        vias.push(clonedVia);
      }

      if (layout.zones) {
        for (const zone of layout.zones) {
          const clonedZone: CopperZone = {
            net: scopeNetName(zone.net, suffix),
            layer: zone.layer,
            vertices: zone.vertices.map(tx),
          };
          if (zone.filledPolygons !== undefined) {
            clonedZone.filledPolygons = zone.filledPolygons.map((poly) => poly.map(tx));
          }
          if (zone.clearance !== undefined) {
            clonedZone.clearance = zone.clearance;
          }
          zones.push(clonedZone);
        }
      }

      if (layout.keepouts) {
        for (const k of layout.keepouts) {
          const clonedKeepout: KeepoutRegion = {
            layer: k.layer,
            vertices: k.vertices.map(tx),
          };
          if (k.noTracks !== undefined) clonedKeepout.noTracks = k.noTracks;
          if (k.noVias !== undefined) clonedKeepout.noVias = k.noVias;
          if (k.noCopperPour !== undefined) clonedKeepout.noCopperPour = k.noCopperPour;
          if (k.noComponents !== undefined) clonedKeepout.noComponents = k.noComponents;
          keepouts.push(clonedKeepout);
        }
      }

      if (layout.graphicLines) {
        for (const line of layout.graphicLines) {
          graphicLines.push({
            start: tx(line.start),
            end: tx(line.end),
            width: line.width,
            layer: line.layer,
          });
        }
      }

      if (layout.graphicPolys) {
        for (const poly of layout.graphicPolys) {
          graphicPolys.push({
            vertices: poly.vertices.map(tx),
            layer: poly.layer,
            filled: poly.filled,
          });
        }
      }

      if (layout.graphicTexts) {
        for (const txt of layout.graphicTexts) {
          const clonedText: PcbGraphicText = {
            text: txt.text,
            at: tx(txt.at),
            rotation: (txt.rotation ?? 0) + rotDeg,
            charHeightMm: txt.charHeightMm,
            strokeWidthMm: txt.strokeWidthMm,
            layer: txt.layer,
          };
          if (txt.mirrored !== undefined) clonedText.mirrored = txt.mirrored;
          if (txt.justify !== undefined) clonedText.justify = txt.justify;
          graphicTexts.push(clonedText);
        }
      }

      if (layout.outline?.holes) {
        for (const hole of layout.outline.holes) {
          outlineHoles.push(hole.map(tx));
        }
      }

      if (layout.bom) {
        for (const [key, entry] of Object.entries(layout.bom)) {
          panelBom[`${key}${suffix}`] = cloneBomEntry(entry, tx, suffix);
        }
      }

      for (const comp of layout.netlist.components) {
        let transformedPlacement: NetlistComponent["placement"] = null;
        if (comp.placement !== null) {
          const [px, py] = tx([comp.placement.x, comp.placement.y]);
          transformedPlacement = {
            footprint: comp.placement.footprint,
            layer: comp.placement.layer,
            x: px,
            y: py,
            angle: (comp.placement.angle + rotDeg) % 360,
          };
        }
        panelNetlistComponents.push({
          name: `${comp.name}${suffix}`,
          pins: comp.pins.map((p) => scopeComponentPinRef(p, comp.name, suffix)),
          placement: transformedPlacement,
        });
      }

      for (const net of layout.netlist.nets) {
        panelNetlistNets.push({
          id: `${net.id}${suffix}`,
          pins: net.pins.map((pin) => scopePin(pin, suffix)),
        });
      }
    }
  }

  // 4 corner NPTH tooling holes
  const tooling = buildToolingHoles(panelWidthMm, panelHeightMm, railWidthMm, toolingHoleDrillMm);
  pads.push(...tooling.pads);

  // 3 asymmetric global copper fiducials
  const fid = buildFiducials(panelWidthMm, panelHeightMm, railWidthMm, toolingHoleDrillMm, fiducialDiameterMm);
  pads.push(...fid.pads);

  // Separation features
  let vScoreLines: PanelVScoreLine[] = [];
  let mouseBiteDrills: Array<[number, number]> = [];

  if (separationStyle === "v-score") {
    const vscore = buildVScoreFeatures(
      panelWidthMm,
      panelHeightMm,
      boardWidthMm,
      boardHeightMm,
      railWidthMm,
      gapMm,
      rows,
      cols,
    );
    vScoreLines = vscore.lines;
    graphicLines.push(...vscore.graphicLines);
  } else {
    const mb = buildMouseBiteFeatures(
      panelWidthMm,
      panelHeightMm,
      boardWidthMm,
      boardHeightMm,
      railWidthMm,
      gapMm,
      rows,
      cols,
      mouseBiteDrillMm,
      mouseBitePitchMm,
      mouseBiteCount,
    );
    mouseBiteDrills = mb.drills;
    pads.push(...mb.pads);
    outlineHoles.push(...mb.slotHoles);
  }

  const panelOutline: BoardOutline = {
    vertices: [
      [0, 0],
      [panelWidthMm, 0],
      [panelWidthMm, panelHeightMm],
      [0, panelHeightMm],
    ],
  };
  if (outlineHoles.length > 0) {
    panelOutline.holes = outlineHoles;
  }

  const instanceCount = rows * cols;
  const panelNetlist: NetlistGraph = {
    nets: panelNetlistNets,
    components: panelNetlistComponents,
    totalPins: layout.netlist.totalPins * instanceCount,
    totalConnections: layout.netlist.totalConnections * instanceCount,
  };

  const panelLayout: PCBLayout = {
    traces,
    pads,
    vias,
    outline: panelOutline,
    netlist: panelNetlist,
  };

  if (layout.stackup !== undefined) {
    panelLayout.stackup = layout.stackup.map((s) => ({ ...s }));
  }
  if (layout.arcs !== undefined) {
    panelLayout.arcs = arcs;
  }
  if (layout.zones !== undefined) {
    panelLayout.zones = zones;
  }
  if (layout.keepouts !== undefined) {
    panelLayout.keepouts = keepouts;
  }
  if (layout.bom !== undefined) {
    panelLayout.bom = panelBom;
  }
  if (graphicLines.length > 0 || layout.graphicLines !== undefined) {
    panelLayout.graphicLines = graphicLines;
  }
  if (layout.graphicPolys !== undefined) {
    panelLayout.graphicPolys = graphicPolys;
  }
  if (layout.graphicTexts !== undefined) {
    panelLayout.graphicTexts = graphicTexts;
  }
  if (layout.negativePlaneLayers !== undefined) {
    panelLayout.negativePlaneLayers = [...layout.negativePlaneLayers];
  }
  if (layout.gerberX2 !== undefined) {
    panelLayout.gerberX2 = layout.gerberX2;
  }

  return {
    layout: panelLayout,
    panelWidthMm,
    panelHeightMm,
    boardWidthMm,
    boardHeightMm,
    rows,
    cols,
    instanceCount,
    instances,
    fiducials: fid.fiducials,
    toolingHoles: tooling.holes,
    vScoreLines,
    mouseBiteDrills,
  };
}
