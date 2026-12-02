// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ECAD Engine — Automated BGA Escape Fanout.
 *
 * Generates DRC-clean escape fanouts for Ball Grid Array (BGA) components:
 *   - Automatic BGA grid detection (>= 9 SMD pads on a >= 3x3 regular grid)
 *   - Concentric ring classification from outer perimeter (ring 0) inward
 *   - Quadrant-symmetric (NW / NE / SW / SE) 45-degree dogbone escape fanout
 *   - Fine-pitch (< 0.55mm) via-in-pad escape fanout with inner-layer stubs
 *   - Multi-layer escape stack assignment across copper layers
 */

import type { LayerStackup, PCBLayout, PadDefinition, TraceSegment, ViaDefinition } from "../gerber.js";
import type { Point2D } from "./renderer.js";

// ── Public Types ──────────────────────────────────────────────────────────────

/** 2D coordinate point in board space (mm). */
export type ECADPoint = Point2D;

/** Fanout routing style for BGA interior balls. */
export type BgaFanoutStyle = "auto" | "dogbone" | "via-in-pad";

/** Quadrant relative to BGA package center. */
export type BgaQuadrant = "NW" | "NE" | "SW" | "SE";

/** Per-ball fanout strategy selected. */
export type BgaBallStrategy = "outer-direct" | "dogbone" | "via-in-pad";

/** Configuration options for automated BGA escape fanout. */
export interface BgaFanoutOptions {
  /** Fanout style (`"auto"` switches to `"via-in-pad"` below 0.55mm pitch). */
  style?: BgaFanoutStyle | undefined;
  /** Escape/dogbone trace width in mm (defaults based on pitch). */
  trackWidthMm?: number | undefined;
  /** Via pad diameter in mm (defaults based on pitch and clearance). */
  viaDiameterMm?: number | undefined;
  /** Via drill diameter in mm (defaults based on pitch). */
  viaDrillMm?: number | undefined;
  /** Minimum copper clearance in mm used for sizing and stub placement. */
  clearanceMm?: number | undefined;
  /** Optional filter restricting fanout to specific reference designators. */
  componentRefs?: string[] | undefined;
  /** Optional ordered escape copper layers (outer component layer -> inner -> opposite). */
  targetLayers?: string[] | undefined;
  /** Optional maximum microvia layer depth from the component mounting layer. */
  microviaMaxDepth?: number | undefined;
}

/** Fanout metadata recorded for a single fanned-out BGA ball. */
export interface BgaBallFanoutInfo {
  padName: string;
  netName?: string | undefined;
  ring: number;
  quadrant: BgaQuadrant;
  strategy: BgaBallStrategy;
  escapeLayer: string;
  viaPosition?: ECADPoint | undefined;
}

/** Per-component BGA fanout summary. */
export interface BgaComponentFanoutSummary {
  refdes: string;
  pitchMm: number;
  rows: number;
  cols: number;
  totalBalls: number;
  fannedOutBalls: number;
  skippedUnconnected: number;
  styleUsed: "dogbone" | "via-in-pad";
  balls: BgaBallFanoutInfo[];
}

/** Result returned by `fanoutBgaPackages`. */
export interface BgaFanoutResult {
  layout: PCBLayout;
  summaries: BgaComponentFanoutSummary[];
  tracksAdded: number;
  viasAdded: number;
}

// ── Internal Grid Representation ──────────────────────────────────────────────

interface GridPad {
  pad: PadDefinition;
  row: number;
  col: number;
  padName: string;
  netName: string;
  connected: boolean;
}

interface DetectedBgaGrid {
  refdes: string;
  componentLayer: string;
  rows: number;
  cols: number;
  pitchX: number;
  pitchY: number;
  pitchMm: number;
  centerX: number;
  centerY: number;
  maxPadRadius: number;
  balls: GridPad[];
}

interface PlacedViaRecord {
  x: number;
  y: number;
  radius: number;
  net: string;
}

interface PlacedTraceRecord {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
  layer: string;
  net: string;
}

const JEDEC_ROW_LETTERS = "ABCDEFGHJKLMNPRTUVWY";
const FINE_PITCH_VIA_IN_PAD_THRESHOLD_MM = 0.55;
const COORD_CLUSTER_TOL_MM = 0.05;

// ── Geometry & Naming Helpers ─────────────────────────────────────────────────

function roundCoord(value: number): number {
  return Math.round(value * 1e4) / 1e4;
}

function formatJedecRow(rowIndex: number): string {
  const base = JEDEC_ROW_LETTERS.length;
  if (rowIndex < base) {
    return JEDEC_ROW_LETTERS[rowIndex]!;
  }
  const hi = Math.floor(rowIndex / base) - 1;
  const lo = rowIndex % base;
  return `${JEDEC_ROW_LETTERS[hi] ?? "A"}${JEDEC_ROW_LETTERS[lo] ?? "A"}`;
}

function clusterSortedCoords(values: number[], tol: number): number[] {
  if (values.length === 0) return [];
  const sorted = [...values].sort((a, b) => a - b);
  const clusters: number[][] = [[sorted[0]!]];
  for (let i = 1; i < sorted.length; i++) {
    const v = sorted[i]!;
    const current = clusters[clusters.length - 1]!;
    const mean = current.reduce((acc, n) => acc + n, 0) / current.length;
    if (v - mean <= tol) {
      current.push(v);
    } else {
      clusters.push([v]);
    }
  }
  return clusters.map((c) => c.reduce((acc, n) => acc + n, 0) / c.length);
}

function estimateGridPitch(coords: number[]): number | null {
  if (coords.length < 2) return null;
  const deltas: number[] = [];
  for (let i = 1; i < coords.length; i++) {
    const d = coords[i]! - coords[i - 1]!;
    if (d > 0.1) deltas.push(d);
  }
  if (deltas.length === 0) return null;
  const minDelta = Math.min(...deltas);
  const nearMin = deltas.filter((d) => d <= minDelta * 1.2);
  if (nearMin.length === 0) return null;
  return nearMin.reduce((acc, d) => acc + d, 0) / nearMin.length;
}

function pointToSegmentDistance(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function segmentToSegmentDistance(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  bx1: number,
  by1: number,
  bx2: number,
  by2: number,
): number {
  if (segmentsIntersect(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2)) return 0;
  return Math.min(
    pointToSegmentDistance(ax1, ay1, bx1, by1, bx2, by2),
    pointToSegmentDistance(ax2, ay2, bx1, by1, bx2, by2),
    pointToSegmentDistance(bx1, by1, ax1, ay1, ax2, ay2),
    pointToSegmentDistance(bx2, by2, ax1, ay1, ax2, ay2),
  );
}

function segmentsIntersect(
  ax1: number,
  ay1: number,
  ax2: number,
  ay2: number,
  bx1: number,
  by1: number,
  bx2: number,
  by2: number,
): boolean {
  const cross = (ux: number, uy: number, vx: number, vy: number): number => ux * vy - uy * vx;
  const d1 = cross(bx2 - bx1, by2 - by1, ax1 - bx1, ay1 - by1);
  const d2 = cross(bx2 - bx1, by2 - by1, ax2 - bx1, ay2 - by1);
  const d3 = cross(ax2 - ax1, ay2 - ay1, bx1 - ax1, by1 - ay1);
  const d4 = cross(ax2 - ax1, ay2 - ay1, bx2 - ax1, by2 - ay1);

  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) {
    return true;
  }
  const eps = 1e-9;
  const onSeg = (px: number, py: number, x1: number, y1: number, x2: number, y2: number): boolean =>
    px >= Math.min(x1, x2) - eps &&
    px <= Math.max(x1, x2) + eps &&
    py >= Math.min(y1, y2) - eps &&
    py <= Math.max(y1, y2) + eps;

  if (Math.abs(d1) <= eps && onSeg(ax1, ay1, bx1, by1, bx2, by2)) return true;
  if (Math.abs(d2) <= eps && onSeg(ax2, ay2, bx1, by1, bx2, by2)) return true;
  if (Math.abs(d3) <= eps && onSeg(bx1, by1, ax1, ay1, ax2, ay2)) return true;
  if (Math.abs(d4) <= eps && onSeg(bx2, by2, ax1, ay1, ax2, ay2)) return true;
  return false;
}

function isPadConnected(net: string): boolean {
  const trimmed = net.trim();
  if (trimmed.length === 0) return false;
  if (/^unconnected-\(/i.test(trimmed)) return false;
  return true;
}

// ── Layer Resolution ──────────────────────────────────────────────────────────

function isBottomCopperLayer(layer: string): boolean {
  const lower = layer.toLowerCase();
  return layer === "BottomCopper" || layer === "B.Cu" || lower === "bottom";
}

function isKiCadCopperNaming(layer: string): boolean {
  return /^(F\.Cu|B\.Cu|In\d+\.Cu)$/i.test(layer);
}

function oppositeOuterLayer(componentLayer: string): string {
  if (componentLayer === "F.Cu") return "B.Cu";
  if (componentLayer === "B.Cu") return "F.Cu";
  if (componentLayer === "BottomCopper") return "TopCopper";
  return "BottomCopper";
}

function resolveCopperStack(
  componentLayer: string,
  stackup: LayerStackup[] | undefined,
  targetLayers: string[] | undefined,
): string[] {
  if (targetLayers && targetLayers.length > 0) {
    return [...targetLayers];
  }

  if (stackup && stackup.length > 0) {
    const conductors = stackup
      .filter((s) => s.type === "CONDUCTOR")
      .sort((a, b) => a.sequence - b.sequence)
      .map((s) => s.name);
    if (conductors.length >= 2) {
      return isBottomCopperLayer(componentLayer) ? [...conductors].reverse() : conductors;
    }
  }

  const base = isKiCadCopperNaming(componentLayer)
    ? ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]
    : ["TopCopper", "InnerCopper1", "InnerCopper2", "BottomCopper"];
  return isBottomCopperLayer(componentLayer) ? [...base].reverse() : base;
}

function assignEscapeLayerForRing(
  ring: number,
  componentLayer: string,
  copperStack: string[],
  microviaMaxDepth: number | undefined,
): string {
  if (ring <= 0) return componentLayer;

  const innerAndOpposite = copperStack.filter((l) => l !== componentLayer);
  const pool = innerAndOpposite.length > 0 ? innerAndOpposite : [oppositeOuterLayer(componentLayer)];

  if (microviaMaxDepth !== undefined && microviaMaxDepth >= 1) {
    const maxPoolIdx = Math.min(pool.length - 1, microviaMaxDepth - 1);
    const clampedIdx = Math.min(ring - 1, maxPoolIdx);
    return pool[clampedIdx]!;
  }

  return pool[(ring - 1) % pool.length]!;
}

// ── BGA Detection ─────────────────────────────────────────────────────────────

function buildNetPinLookup(layout: PCBLayout): Map<string, Map<string, string[]>> {
  // compRef -> netId -> localPinNames[]
  const lookup = new Map<string, Map<string, string[]>>();
  for (const net of layout.netlist.nets) {
    for (const pin of net.pins) {
      let byNet = lookup.get(pin.component);
      if (!byNet) {
        byNet = new Map<string, string[]>();
        lookup.set(pin.component, byNet);
      }
      let pins = byNet.get(net.id);
      if (!pins) {
        pins = [];
        byNet.set(net.id, pins);
      }
      pins.push(pin.localName);
    }
  }
  return lookup;
}

function detectBgaGrid(
  refdes: string,
  pads: PadDefinition[],
  netPinLookup: Map<string, Map<string, string[]>>,
  explicitlyRequested: boolean,
): DetectedBgaGrid | null {
  const smdPads = pads.filter((p) => p.drill <= 0);
  if (smdPads.length < 9) return null;

  // BGAs have square or circular pads (unlike elongated gull-wing QFP/SOIC pads)
  if (!explicitlyRequested) {
    for (const pad of smdPads) {
      const minDim = Math.min(pad.width, pad.height);
      const maxDim = Math.max(pad.width, pad.height);
      if (minDim <= 0 || maxDim / minDim > 1.35) return null;
    }
  }

  const xCoords = clusterSortedCoords(
    smdPads.map((p) => p.center[0]),
    COORD_CLUSTER_TOL_MM,
  );
  const yCoords = clusterSortedCoords(
    smdPads.map((p) => p.center[1]),
    COORD_CLUSTER_TOL_MM,
  );

  if (xCoords.length < 3 || yCoords.length < 3) return null;

  const pitchX = estimateGridPitch(xCoords);
  const pitchY = estimateGridPitch(yCoords);
  if (pitchX === null || pitchY === null) return null;
  if (pitchX < 0.15 || pitchX > 3.0 || pitchY < 0.15 || pitchY > 3.0) return null;

  const x0 = xCoords[0]!;
  const y0 = yCoords[0]!;
  const cols = Math.round((xCoords[xCoords.length - 1]! - x0) / pitchX) + 1;
  const rows = Math.round((yCoords[yCoords.length - 1]! - y0) / pitchY) + 1;
  if (rows < 3 || cols < 3) return null;

  const occupied = new Set<string>();
  const compNetLookup = netPinLookup.get(refdes);
  const balls: GridPad[] = [];
  let interiorCount = 0;
  let maxPadRadius = 0;

  for (const pad of smdPads) {
    const col = Math.round((pad.center[0] - x0) / pitchX);
    const row = Math.round((pad.center[1] - y0) / pitchY);
    if (col < 0 || col >= cols || row < 0 || row >= rows) return null;

    const errX = Math.abs(pad.center[0] - (x0 + col * pitchX));
    const errY = Math.abs(pad.center[1] - (y0 + row * pitchY));
    if (errX > pitchX * 0.15 || errY > pitchY * 0.15) return null;

    const key = `${row}:${col}`;
    if (occupied.has(key)) return null;
    occupied.add(key);

    if (row > 0 && row < rows - 1 && col > 0 && col < cols - 1) {
      interiorCount++;
    }

    const rPad = Math.max(pad.width, pad.height) * 0.5;
    if (rPad > maxPadRadius) maxPadRadius = rPad;

    const netName = pad.net.trim();
    const connected = isPadConnected(netName);
    const matchingPins = connected ? compNetLookup?.get(netName) : undefined;
    const padName = matchingPins && matchingPins.length === 1 ? matchingPins[0]! : `${formatJedecRow(row)}${col + 1}`;

    balls.push({
      pad,
      row,
      col,
      padName,
      netName,
      connected,
    });
  }

  // Distinguish depopulated BGA grids from hollow QFN/QFP frames
  const fillRatio = smdPads.length / (rows * cols);
  if (!explicitlyRequested && interiorCount === 0 && fillRatio < 0.65) {
    return null;
  }

  const componentLayer = smdPads[0]!.layer;
  const centerX = x0 + (cols - 1) * pitchX * 0.5;
  const centerY = y0 + (rows - 1) * pitchY * 0.5;
  const pitchMm = roundCoord((pitchX + pitchY) * 0.5);

  return {
    refdes,
    componentLayer,
    rows,
    cols,
    pitchX,
    pitchY,
    pitchMm,
    centerX,
    centerY,
    maxPadRadius,
    balls,
  };
}

// ── Clearance & Fanout Sizing ─────────────────────────────────────────────────

function computeFanoutParameters(
  grid: DetectedBgaGrid,
  options: BgaFanoutOptions | undefined,
): {
  styleUsed: "dogbone" | "via-in-pad";
  trackWidthMm: number;
  viaDrillMm: number;
  viaDiameterMm: number;
  annularRingMm: number;
  clearanceMm: number;
} {
  const requestedStyle = options?.style ?? "auto";
  const styleUsed: "dogbone" | "via-in-pad" =
    requestedStyle === "dogbone"
      ? "dogbone"
      : requestedStyle === "via-in-pad"
        ? "via-in-pad"
        : grid.pitchMm < FINE_PITCH_VIA_IN_PAD_THRESHOLD_MM
          ? "via-in-pad"
          : "dogbone";

  const clearanceMm = options?.clearanceMm ?? (grid.pitchMm >= 0.75 ? 0.127 : 0.075);
  const trackWidthMm = options?.trackWidthMm ?? (grid.pitchMm >= 0.75 ? 0.13 : grid.pitchMm >= 0.55 ? 0.1 : 0.08);
  const viaDrillMm = options?.viaDrillMm ?? (grid.pitchMm >= 0.75 ? 0.2 : 0.15);

  let viaDiameterMm: number;
  if (options?.viaDiameterMm !== undefined) {
    viaDiameterMm = options.viaDiameterMm;
  } else if (styleUsed === "via-in-pad") {
    const maxViaRadius = Math.max(viaDrillMm * 0.5 + 0.05, grid.pitchMm - grid.maxPadRadius - clearanceMm - 0.002);
    viaDiameterMm = Math.min(0.3, Math.max(viaDrillMm + 0.15, 2 * maxViaRadius));
  } else {
    const minPitch = Math.min(grid.pitchX, grid.pitchY);
    const diagDist = minPitch * Math.SQRT1_2;
    const maxViaRadius = Math.max(viaDrillMm * 0.5 + 0.05, diagDist - grid.maxPadRadius - clearanceMm - 0.002);
    const preferred = grid.pitchMm >= 0.9 ? 0.45 : grid.pitchMm >= 0.75 ? 0.4 : 0.3;
    viaDiameterMm = Math.min(preferred, 2 * maxViaRadius);
  }

  const annularRingMm = Math.max(0.025, (viaDiameterMm - viaDrillMm) * 0.5);

  return {
    styleUsed,
    trackWidthMm,
    viaDrillMm,
    viaDiameterMm,
    annularRingMm,
    clearanceMm,
  };
}

function isSegmentClear(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  width: number,
  layer: string,
  net: string,
  clearanceMm: number,
  vias: readonly PlacedViaRecord[],
  traces: readonly PlacedTraceRecord[],
): boolean {
  const halfW = width * 0.5;
  for (const v of vias) {
    if (v.net === net) continue;
    const d = pointToSegmentDistance(v.x, v.y, x1, y1, x2, y2) - halfW - v.radius;
    if (d < clearanceMm) return false;
  }
  for (const t of traces) {
    if (t.layer !== layer || t.net === net) continue;
    const d = segmentToSegmentDistance(x1, y1, x2, y2, t.x1, t.y1, t.x2, t.y2) - halfW - t.width * 0.5;
    if (d < clearanceMm) return false;
  }
  return true;
}

function buildEscapeStubEnd(
  vx: number,
  vy: number,
  ball: GridPad,
  rows: number,
  cols: number,
  sx: number,
  sy: number,
  minPitch: number,
  trackWidthMm: number,
  escapeLayer: string,
  clearanceMm: number,
  vias: readonly PlacedViaRecord[],
  traces: readonly PlacedTraceRecord[],
): [number, number] | null {
  const distX = Math.min(ball.col, cols - 1 - ball.col);
  const distY = Math.min(ball.row, rows - 1 - ball.row);
  const stubLen = roundCoord(Math.max(0.18, minPitch * 0.45));

  const diag: [number, number] = [sx * Math.SQRT1_2, sy * Math.SQRT1_2];
  const horiz: [number, number] = [sx, 0];
  const vert: [number, number] = [0, sy];

  const candidates: Array<[number, number]> =
    distX < distY ? [horiz, diag, vert] : distY < distX ? [vert, diag, horiz] : [diag, horiz, vert];

  for (const [ux, uy] of candidates) {
    const ex = roundCoord(vx + ux * stubLen);
    const ey = roundCoord(vy + uy * stubLen);
    if (isSegmentClear(vx, vy, ex, ey, trackWidthMm, escapeLayer, ball.netName, clearanceMm, vias, traces)) {
      return [ex, ey];
    }
  }
  return null;
}

// ── Public Entry Point ────────────────────────────────────────────────────────

/**
 * Automatically detects BGA packages in a `PCBLayout` (or filters by `componentRefs`)
 * and generates DRC-clean dogbone or via-in-pad escape fanout traces and vias.
 *
 * Returns a new `PCBLayout` without mutating the input layout.
 */
export function fanoutBgaPackages(layout: PCBLayout, options?: BgaFanoutOptions): BgaFanoutResult {
  const padsByComp = new Map<string, PadDefinition[]>();
  for (const pad of layout.pads) {
    if (!pad.component) continue;
    let list = padsByComp.get(pad.component);
    if (!list) {
      list = [];
      padsByComp.set(pad.component, list);
    }
    list.push(pad);
  }

  const refFilter = options?.componentRefs ? new Set(options.componentRefs) : null;
  const netPinLookup = buildNetPinLookup(layout);

  const grids: DetectedBgaGrid[] = [];
  for (const [refdes, compPads] of padsByComp) {
    if (refFilter && !refFilter.has(refdes)) continue;
    const grid = detectBgaGrid(refdes, compPads, netPinLookup, refFilter !== null);
    if (grid) grids.push(grid);
  }

  const placedVias: PlacedViaRecord[] = layout.vias.map((v) => ({
    x: v.center[0],
    y: v.center[1],
    radius: v.drill * 0.5 + v.annularRing,
    net: v.net,
  }));

  const placedTraces: PlacedTraceRecord[] = layout.traces.map((t) => ({
    x1: t.start[0],
    y1: t.start[1],
    x2: t.end[0],
    y2: t.end[1],
    width: t.width,
    layer: t.layer,
    net: t.net,
  }));

  const addedTraces: TraceSegment[] = [];
  const addedVias: ViaDefinition[] = [];
  const summaries: BgaComponentFanoutSummary[] = [];

  const hasViaAt = (x: number, y: number): boolean => placedVias.some((v) => Math.hypot(v.x - x, v.y - y) < 1e-3);

  const hasTraceSegment = (x1: number, y1: number, x2: number, y2: number, layer: string, net: string): boolean =>
    placedTraces.some(
      (t) =>
        t.layer === layer &&
        t.net === net &&
        ((Math.hypot(t.x1 - x1, t.y1 - y1) < 1e-3 && Math.hypot(t.x2 - x2, t.y2 - y2) < 1e-3) ||
          (Math.hypot(t.x1 - x2, t.y1 - y2) < 1e-3 && Math.hypot(t.x2 - x1, t.y2 - y1) < 1e-3)),
    );

  const pushTrace = (
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    width: number,
    layer: string,
    net: string,
  ): void => {
    if (hasTraceSegment(x1, y1, x2, y2, layer, net)) return;
    addedTraces.push({
      start: [x1, y1],
      end: [x2, y2],
      width,
      layer,
      net,
    });
    placedTraces.push({ x1, y1, x2, y2, width, layer, net });
  };

  for (const grid of grids) {
    const params = computeFanoutParameters(grid, options);
    const copperStack = resolveCopperStack(grid.componentLayer, layout.stackup, options?.targetLayers);
    const minPitch = Math.min(grid.pitchX, grid.pitchY);
    const viaRadius = params.viaDiameterMm * 0.5;
    const outerEscapeLen = roundCoord(Math.max(0.4, Math.min(1.0, minPitch)));

    // Sort balls deterministically by row then col
    const sortedBalls = [...grid.balls].sort((a, b) => (a.row !== b.row ? a.row - b.row : a.col - b.col));

    // Reserve all inner-ring via coordinates upfront so escape stubs respect every neighbor via
    const plannedBalls: Array<{
      ball: GridPad;
      ring: number;
      quadrant: BgaQuadrant;
      sx: number;
      sy: number;
      strategy: BgaBallStrategy;
      escapeLayer: string;
      vx: number;
      vy: number;
    }> = [];

    let skippedUnconnected = 0;

    for (const ball of sortedBalls) {
      if (!ball.connected) {
        skippedUnconnected++;
        continue;
      }

      const ring = Math.min(ball.row, grid.rows - 1 - ball.row, ball.col, grid.cols - 1 - ball.col);
      const east = ball.pad.center[0] >= grid.centerX - 1e-6;
      const north = ball.pad.center[1] >= grid.centerY - 1e-6;
      const quadrant: BgaQuadrant = north ? (east ? "NE" : "NW") : east ? "SE" : "SW";
      const sx = east ? 1 : -1;
      const sy = north ? 1 : -1;

      if (ring === 0) {
        plannedBalls.push({
          ball,
          ring,
          quadrant,
          sx,
          sy,
          strategy: "outer-direct",
          escapeLayer: grid.componentLayer,
          vx: ball.pad.center[0],
          vy: ball.pad.center[1],
        });
        continue;
      }

      const escapeLayer = assignEscapeLayerForRing(ring, grid.componentLayer, copperStack, options?.microviaMaxDepth);
      const px = roundCoord(ball.pad.center[0]);
      const py = roundCoord(ball.pad.center[1]);

      if (params.styleUsed === "via-in-pad") {
        if (!hasViaAt(px, py)) {
          addedVias.push({
            center: [px, py],
            drill: params.viaDrillMm,
            annularRing: params.annularRingMm,
            layers: [grid.componentLayer, escapeLayer],
            net: ball.netName,
          });
          placedVias.push({ x: px, y: py, radius: viaRadius, net: ball.netName });
        }
        plannedBalls.push({
          ball,
          ring,
          quadrant,
          sx,
          sy,
          strategy: "via-in-pad",
          escapeLayer,
          vx: px,
          vy: py,
        });
      } else {
        // Clamp dogbone offset cleanly within adjacent ball gap at exact 45 degrees
        const dogboneOffset = Math.min(grid.pitchX, grid.pitchY) * 0.5;
        const vx = roundCoord(px + sx * dogboneOffset);
        const vy = roundCoord(py + sy * dogboneOffset);

        if (!hasViaAt(vx, vy)) {
          addedVias.push({
            center: [vx, vy],
            drill: params.viaDrillMm,
            annularRing: params.annularRingMm,
            layers: [grid.componentLayer, escapeLayer],
            net: ball.netName,
          });
          placedVias.push({ x: vx, y: vy, radius: viaRadius, net: ball.netName });
        }

        plannedBalls.push({
          ball,
          ring,
          quadrant,
          sx,
          sy,
          strategy: "dogbone",
          escapeLayer,
          vx,
          vy,
        });
      }
    }

    const ballInfos: BgaBallFanoutInfo[] = [];

    for (const item of plannedBalls) {
      const px = roundCoord(item.ball.pad.center[0]);
      const py = roundCoord(item.ball.pad.center[1]);

      if (item.strategy === "outer-direct") {
        const onTopOrBottom = item.ball.row === 0 || item.ball.row === grid.rows - 1;
        const onLeftOrRight = item.ball.col === 0 || item.ball.col === grid.cols - 1;
        let dx: number;
        let dy: number;
        if (onTopOrBottom && onLeftOrRight) {
          dx = roundCoord(item.sx * outerEscapeLen * Math.SQRT1_2);
          dy = roundCoord(item.sy * outerEscapeLen * Math.SQRT1_2);
        } else if (onTopOrBottom) {
          dx = 0;
          dy = roundCoord(item.sy * outerEscapeLen);
        } else {
          dx = roundCoord(item.sx * outerEscapeLen);
          dy = 0;
        }
        pushTrace(
          px,
          py,
          roundCoord(px + dx),
          roundCoord(py + dy),
          params.trackWidthMm,
          item.escapeLayer,
          item.ball.netName,
        );

        ballInfos.push({
          padName: item.ball.padName,
          netName: item.ball.netName,
          ring: item.ring,
          quadrant: item.quadrant,
          strategy: item.strategy,
          escapeLayer: item.escapeLayer,
        });
      } else if (item.strategy === "dogbone") {
        pushTrace(px, py, item.vx, item.vy, params.trackWidthMm, grid.componentLayer, item.ball.netName);
        const stubEnd = buildEscapeStubEnd(
          item.vx,
          item.vy,
          item.ball,
          grid.rows,
          grid.cols,
          item.sx,
          item.sy,
          minPitch,
          params.trackWidthMm,
          item.escapeLayer,
          params.clearanceMm,
          placedVias,
          placedTraces,
        );
        if (stubEnd) {
          pushTrace(item.vx, item.vy, stubEnd[0], stubEnd[1], params.trackWidthMm, item.escapeLayer, item.ball.netName);
        }

        ballInfos.push({
          padName: item.ball.padName,
          netName: item.ball.netName,
          ring: item.ring,
          quadrant: item.quadrant,
          strategy: item.strategy,
          escapeLayer: item.escapeLayer,
          viaPosition: { x: item.vx, y: item.vy },
        });
      } else {
        // via-in-pad: zero dogbone stub on component layer; short escape stub on escape layer
        const stubEnd = buildEscapeStubEnd(
          item.vx,
          item.vy,
          item.ball,
          grid.rows,
          grid.cols,
          item.sx,
          item.sy,
          minPitch,
          params.trackWidthMm,
          item.escapeLayer,
          params.clearanceMm,
          placedVias,
          placedTraces,
        );
        if (stubEnd) {
          pushTrace(item.vx, item.vy, stubEnd[0], stubEnd[1], params.trackWidthMm, item.escapeLayer, item.ball.netName);
        }

        ballInfos.push({
          padName: item.ball.padName,
          netName: item.ball.netName,
          ring: item.ring,
          quadrant: item.quadrant,
          strategy: item.strategy,
          escapeLayer: item.escapeLayer,
          viaPosition: { x: item.vx, y: item.vy },
        });
      }
    }

    summaries.push({
      refdes: grid.refdes,
      pitchMm: grid.pitchMm,
      rows: grid.rows,
      cols: grid.cols,
      totalBalls: grid.balls.length,
      fannedOutBalls: ballInfos.length,
      skippedUnconnected,
      styleUsed: params.styleUsed,
      balls: ballInfos,
    });
  }

  return {
    layout: {
      ...layout,
      traces: [...layout.traces, ...addedTraces],
      vias: [...layout.vias, ...addedVias],
    },
    summaries,
    tracksAdded: addedTraces.length,
    viasAdded: addedVias.length,
  };
}
