// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Closed-Loop CEGIS + Deterministic DFM Auto-Repair.
 *
 * Iteratively runs `runFabDfmAudit` (and optional `repairKiCadBoard` formal CEGIS)
 * on a parsed KiCad PCB, applies deterministic geometry mutations for fixable
 * DFM/DFA/DRC findings (`widen_trace`, `enlarge_drill`, `enlarge_annular_ring`,
 * `move_via_out_of_pad`, `move_component_from_edge`), re-serializes and re-parses
 * the board each iteration, and optionally renders cropped SVG violation snapshots.
 */

import { checkLvsNetlistEquivalence, type LvsNetlistComponent } from "@modelscript/eda";
import {
  getFabProfile,
  runFabDfmAudit,
  type FabCapabilityProfile,
  type FabDfmFinding,
  type FabDfmOptions,
  type FabDfmReport,
  type FabProfileId,
} from "@modelscript/eda/ecad";
import { kicadBoardToPcbLayout } from "../cad-bridge.js";
import { exportToKiCadPcb } from "../export.js";
import { autorouteKiCadBoard } from "../layout/autoroute-board.js";
import { parseKiCadBoard } from "../parser/kicad-parser.js";
import { plotKiCadBoardSvg } from "../plot-svg.js";
import type { KiCadBoard, KiCadFootprint, KiCadPad, KiCadSegment, KiCadVia } from "../types.js";
import { pourBoardCopperZones } from "../zone-fill.js";
import { repairKiCadBoard, type KiCadRepairResult } from "./cegis-repair.js";
import type { KiCadFormalSpec } from "./ecad-theory.js";

export interface ClosedLoopDfmRepairOptions {
  fabProfileId?: FabProfileId | undefined;
  maxIterations?: number | undefined;
  runFormalCegis?: boolean | undefined;
  formalSpec?: KiCadFormalSpec | undefined;
  renderViolationSnapshots?: boolean | undefined;
  boardThicknessMm?: number | undefined;
  preserveConnectivity?: boolean | undefined;
  rerouteAffectedNets?: boolean | undefined;
  repourZones?: boolean | undefined;
}

export interface ClosedLoopDfmIterationSummary {
  iteration: number;
  errorCount: number;
  warningCount: number;
  fabReadinessScore: number;
  actionsApplied: string[];
}

export interface ViolationViewportSnapshot {
  findingId: string;
  rule: string;
  message: string;
  viewBox: {
    minXMm: number;
    minYMm: number;
    maxXMm: number;
    maxYMm: number;
  };
  svg: string;
}

export interface ClosedLoopDfmRepairResult {
  converged: boolean;
  fabProfileId: FabProfileId;
  iterations: ClosedLoopDfmIterationSummary[];
  initialAudit: FabDfmReport;
  finalAudit: FabDfmReport;
  repairedBoard: KiCadBoard;
  repairedSource: string;
  appliedActions: string[];
  remainingViolationViewports: ViolationViewportSnapshot[];
  cegisResult?: KiCadRepairResult | undefined;
  lvsPreserved: boolean;
  netsRerouted: string[];
  rolledBackIterations: number;
}

interface Point2D {
  x: number;
  y: number;
}

function fmtSvg(n: number): string {
  if (!Number.isFinite(n)) return "0";
  const rounded = Math.abs(n) < 1e-9 ? 0 : n;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function roundUp4(value: number): number {
  return Math.ceil((value - 1e-9) * 10000) / 10000;
}

function pointToSegmentDist(p: Point2D, a: Point2D, b: Point2D): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function minDistToOutline(point: Point2D, vertices: readonly [number, number][]): number {
  if (vertices.length < 2) return Infinity;
  let minDist = Infinity;
  for (let i = 0; i < vertices.length; i++) {
    const a = vertices[i]!;
    const b = vertices[(i + 1) % vertices.length]!;
    const d = pointToSegmentDist(point, { x: a[0], y: a[1] }, { x: b[0], y: b[1] });
    if (d < minDist) minDist = d;
  }
  return minDist;
}

function computeOutlinePolygon(board: KiCadBoard): [number, number][] {
  if (board.outline.length >= 3) {
    return board.outline;
  }
  const edgePts: [number, number][] = [];
  for (const gl of board.graphicLines ?? []) {
    if (gl.layer === "Edge.Cuts") {
      edgePts.push(gl.start, gl.end);
    }
  }
  if (edgePts.length >= 3) {
    return edgePts;
  }
  const layoutOutline = kicadBoardToPcbLayout(board).outline;
  if (layoutOutline && layoutOutline.vertices.length >= 3) {
    return layoutOutline.vertices;
  }
  return [];
}

function computeBoardCentroid(board: KiCadBoard): Point2D | undefined {
  const poly = computeOutlinePolygon(board);
  if (poly.length >= 3) {
    let signedArea2 = 0;
    let cxAcc = 0;
    let cyAcc = 0;
    for (let i = 0; i < poly.length; i++) {
      const [x0, y0] = poly[i]!;
      const [x1, y1] = poly[(i + 1) % poly.length]!;
      const cross = x0 * y1 - x1 * y0;
      signedArea2 += cross;
      cxAcc += (x0 + x1) * cross;
      cyAcc += (y0 + y1) * cross;
    }
    if (Math.abs(signedArea2) > 1e-6) {
      return {
        x: cxAcc / (3 * signedArea2),
        y: cyAcc / (3 * signedArea2),
      };
    }
    let sx = 0;
    let sy = 0;
    for (const [x, y] of poly) {
      sx += x;
      sy += y;
    }
    return { x: sx / poly.length, y: sy / poly.length };
  }

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (const fp of board.footprints) include(fp.at[0], fp.at[1]);
  for (const seg of board.segments) {
    include(seg.start[0], seg.start[1]);
    include(seg.end[0], seg.end[1]);
  }
  for (const via of board.vias) include(via.at[0], via.at[1]);

  if (!Number.isFinite(minX)) return undefined;
  return { x: (minX + maxX) * 0.5, y: (minY + maxY) * 0.5 };
}

function applyWidenTrace(board: KiCadBoard, finding: FabDfmFinding, profile: FabCapabilityProfile): string | undefined {
  const rawTarget = finding.fixProposal.params["targetWidthMm"];
  const paramTarget = typeof rawTarget === "number" && Number.isFinite(rawTarget) ? rawTarget : undefined;

  if (finding.rule === "min-silkscreen-width") {
    const targetSilk = Math.max(profile.minSilkscreenWidthMm, paramTarget ?? profile.minSilkscreenWidthMm);
    let widenedSilk = 0;
    for (const gl of board.graphicLines ?? []) {
      if (!gl.layer.toLowerCase().includes("silk")) continue;
      if (gl.width > 0 && gl.width < targetSilk - 1e-6) {
        gl.width = targetSilk;
        widenedSilk++;
      }
    }
    return widenedSilk > 0 ? `Widened ${widenedSilk} silkscreen stroke(s) to ${targetSilk.toFixed(3)}mm.` : undefined;
  }

  const targetWidthMm = Math.max(profile.rules.minTraceWidth, paramTarget ?? profile.rules.minTraceWidth);
  let widenedCount = 0;
  for (const seg of board.segments) {
    if (seg.width < targetWidthMm - 1e-6) {
      seg.width = targetWidthMm;
      widenedCount++;
    }
  }
  for (const arc of board.arcs) {
    if (arc.width < targetWidthMm - 1e-6) {
      arc.width = targetWidthMm;
      widenedCount++;
    }
  }
  return widenedCount > 0 ? `Widened ${widenedCount} trace segment(s) to ${targetWidthMm.toFixed(3)}mm.` : undefined;
}

function ensureViaAnnularRing(via: KiCadVia, minAnnularRingMm: number): boolean {
  const minSize = roundUp4(via.drill + 2 * minAnnularRingMm);
  let nextSize = Math.max(via.size, minSize);
  // Guard against IEEE-754 underflow in (drill * 0.5 + (size - drill) / 2) - drill * 0.5 < minAnnularRingMm
  const effectiveRing = via.drill * 0.5 + Math.max(0.05, (nextSize - via.drill) / 2) - via.drill * 0.5;
  if (effectiveRing < minAnnularRingMm) {
    nextSize = roundUp4(via.drill + 2 * minAnnularRingMm + 0.001);
  }
  if (nextSize > via.size + 1e-6) {
    via.size = nextSize;
    return true;
  }
  return false;
}

function applyViaDrillAndAnnularRepair(
  board: KiCadBoard,
  finding: FabDfmFinding,
  profile: FabCapabilityProfile,
  boardThicknessMm: number,
): string | undefined {
  const aspectMinDrill = roundUp4(boardThicknessMm / profile.maxDrillAspectRatio);
  const rawParamDrill = finding.fixProposal.params["targetDrillMm"];
  const paramDrill = typeof rawParamDrill === "number" && Number.isFinite(rawParamDrill) ? rawParamDrill : undefined;
  const requiredMinDrill = Math.max(profile.rules.minViaDrill, aspectMinDrill, paramDrill ?? 0);

  const rawParamAr = finding.fixProposal.params["targetAnnularRingMm"];
  const paramAr = typeof rawParamAr === "number" && Number.isFinite(rawParamAr) ? rawParamAr : undefined;
  const requiredMinAr = Math.max(profile.rules.minAnnularRing, paramAr ?? 0);

  let drillsUpdated = 0;
  let ringsUpdated = 0;

  for (const via of board.vias) {
    if (finding.fixProposal.type === "enlarge_drill" && via.drill < requiredMinDrill - 1e-6) {
      via.drill = requiredMinDrill;
      drillsUpdated++;
    }
    if (ensureViaAnnularRing(via, requiredMinAr)) {
      ringsUpdated++;
    }
  }

  if (drillsUpdated === 0 && ringsUpdated === 0) return undefined;
  if (drillsUpdated > 0 && ringsUpdated > 0) {
    return `Enlarged ${drillsUpdated} via drill(s) to >= ${requiredMinDrill.toFixed(3)}mm and ${ringsUpdated} via pad(s) for >= ${requiredMinAr.toFixed(3)}mm annular ring.`;
  }
  if (drillsUpdated > 0) {
    return `Enlarged ${drillsUpdated} via drill(s) to >= ${requiredMinDrill.toFixed(3)}mm.`;
  }
  return `Enlarged ${ringsUpdated} via pad(s) to maintain >= ${requiredMinAr.toFixed(3)}mm annular ring.`;
}

function isSmdPad(pad: KiCadPad): boolean {
  return pad.padType !== "thru_hole" && pad.padType !== "np_thru_hole" && pad.drill <= 0;
}

function isPointInsideOutline(pt: Point2D, poly: readonly [number, number][]): boolean {
  if (poly.length < 3) return true;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    const intersect = yi > pt.y !== yj > pt.y && pt.x < ((xj - xi) * (pt.y - yi)) / (yj - yi + 1e-18) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function minUnrelatedPadClearance(
  pt: Point2D,
  via: KiCadVia,
  smdPads: readonly { fp: KiCadFootprint; pad: KiCadPad }[],
): number {
  let minClr = Infinity;
  const viaOuterR = via.size * 0.5;
  for (const { pad } of smdPads) {
    if (pad.netName === via.netName) continue;
    const dx = Math.abs(pt.x - pad.boardPos[0]) - pad.size[0] * 0.5;
    const dy = Math.abs(pt.y - pad.boardPos[1]) - pad.size[1] * 0.5;
    const dist = dx > 0 || dy > 0 ? Math.hypot(Math.max(0, dx), Math.max(0, dy)) : Math.max(dx, dy);
    const clr = dist - viaOuterR;
    if (clr < minClr) minClr = clr;
  }
  return minClr;
}

function applyMoveViaOutOfPad(board: KiCadBoard, profile: FabCapabilityProfile): string[] {
  const actions: string[] = [];
  const smdPads: Array<{ fp: KiCadFootprint; pad: KiCadPad }> = [];
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (isSmdPad(pad)) {
        smdPads.push({ fp, pad });
      }
    }
  }
  if (smdPads.length === 0) return actions;

  const outline = computeOutlinePolygon(board);

  for (const via of board.vias) {
    for (const { fp, pad } of smdPads) {
      const dx = via.at[0] - pad.boardPos[0];
      const dy = via.at[1] - pad.boardPos[1];
      const rotDeg = pad.hasExplicitRotation ? pad.rotation : pad.rotation || fp.rotation;
      const hasRot = Math.abs(rotDeg % 360) > 1e-4;
      let lx = dx;
      let ly = dy;
      if (hasRot) {
        const rad = (-rotDeg * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        lx = dx * cos - dy * sin;
        ly = dx * sin + dy * cos;
      }
      const halfW = pad.size[0] * 0.5;
      const halfH = pad.size[1] * 0.5;
      if (Math.abs(lx) > halfW || Math.abs(ly) > halfH) continue;

      const offsetX = halfW + profile.rules.minClearance + via.size * 0.5 + 0.05;
      const offsetY = halfH + profile.rules.minClearance + via.size * 0.5 + 0.05;
      const signX = lx >= 0 ? 1 : -1;
      const signY = ly >= 0 ? 1 : -1;

      const localCandidates: Array<[number, number]> = [
        [signX * offsetX, ly],
        [-signX * offsetX, ly],
        [lx, signY * offsetY],
        [lx, -signY * offsetY],
      ];

      const toBoard = (candLx: number, candLy: number): [number, number] => {
        if (!hasRot) {
          return [pad.boardPos[0] + candLx, pad.boardPos[1] + candLy];
        }
        const radFwd = (rotDeg * Math.PI) / 180;
        const cosF = Math.cos(radFwd);
        const sinF = Math.sin(radFwd);
        return [pad.boardPos[0] + candLx * cosF - candLy * sinF, pad.boardPos[1] + candLx * sinF + candLy * cosF];
      };

      const requiredPadClr = Math.max(profile.rules.minClearance, profile.minDrillToCopperMm);
      let bestPos = toBoard(localCandidates[0]![0], localCandidates[0]![1]);
      let bestScore = -Infinity;

      for (const [candLx, candLy] of localCandidates) {
        const boardPt = toBoard(candLx, candLy);
        const ptObj: Point2D = { x: boardPt[0], y: boardPt[1] };
        const inside = isPointInsideOutline(ptObj, outline);
        const clr = minUnrelatedPadClearance(ptObj, via, smdPads);
        const clrOk = clr >= requiredPadClr;
        const shiftDist = Math.hypot(candLx - lx, candLy - ly);
        const score = (inside ? 1000 : 0) + (clrOk ? 100 : Math.min(0, clr)) - shiftDist;
        if (score > bestScore) {
          bestScore = score;
          bestPos = boardPt;
        }
      }

      via.at = bestPos;
      actions.push(`Moved via on net '${via.netName || "unassigned"}' outside SMD pad of ${fp.refDes}.`);
      break;
    }
  }
  return actions;
}

function shiftFootprintAndPads(fp: KiCadFootprint, dx: number, dy: number): void {
  fp.at = [fp.at[0] + dx, fp.at[1] + dy];
  for (const pad of fp.pads) {
    pad.boardPos = [pad.boardPos[0] + dx, pad.boardPos[1] + dy];
  }
  if (fp.courtyardBbox) {
    fp.courtyardBbox = [
      fp.courtyardBbox[0] + dx,
      fp.courtyardBbox[1] + dy,
      fp.courtyardBbox[2] + dx,
      fp.courtyardBbox[3] + dy,
    ];
  }
  if (fp.fabPolygon) {
    fp.fabPolygon = fp.fabPolygon.map(([px, py]) => [px + dx, py + dy]);
  }
}

function boardToLvsComponents(board: KiCadBoard): LvsNetlistComponent[] {
  const layout = kicadBoardToPcbLayout(board);
  const compNets = new Map<string, string[]>();
  for (const net of layout.netlist.nets) {
    for (const pin of net.pins) {
      let arr = compNets.get(pin.component);
      if (!arr) {
        arr = [];
        compNets.set(pin.component, arr);
      }
      arr.push(net.id);
    }
  }
  return layout.netlist.components.map((c) => ({
    id: c.name,
    kind: c.placement?.footprint ?? "SMD",
    pins: compNets.get(c.name) ?? [],
  }));
}

function countUnconnectedFindings(report: FabDfmReport): number {
  let count = 0;
  for (const f of report.findings) {
    if (f.rule === "unconnected-net") count++;
  }
  return count;
}

function buildNetPadCounts(board: KiCadBoard): Map<string, number> {
  const counts = new Map<string, number>();
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (!pad.netName) continue;
      counts.set(pad.netName, (counts.get(pad.netName) ?? 0) + 1);
    }
  }
  return counts;
}

function collectRoutedNetNames(board: KiCadBoard): Set<string> {
  const routed = new Set<string>();
  for (const seg of board.segments) {
    if (seg.netName) routed.add(seg.netName);
  }
  for (const arc of board.arcs) {
    if (arc.netName) routed.add(arc.netName);
  }
  return routed;
}

function applyMoveFromEdge(
  board: KiCadBoard,
  finding: FabDfmFinding,
  profile: FabCapabilityProfile,
  movedFootprints: Set<string>,
  netsToReroute: Set<string>,
  netPadCounts: ReadonlyMap<string, number>,
  routedNets: ReadonlySet<string>,
): string | undefined {
  const centroid = computeBoardCentroid(board);
  if (!centroid) return undefined;
  const outline = computeOutlinePolygon(board);

  const rawKeepout =
    finding.fixProposal.params["requiredKeepoutMm"] ?? finding.fixProposal.params["requiredClearanceMm"];
  const requiredKeepoutMm =
    typeof rawKeepout === "number" && Number.isFinite(rawKeepout) ? rawKeepout : profile.vScoreMlccKeepoutMm;

  const rawRefDes = finding.fixProposal.params["refDes"];
  const refDes = typeof rawRefDes === "string" && rawRefDes.length > 0 ? rawRefDes : (finding.affectedObjects[0] ?? "");
  const fp = refDes
    ? board.footprints.find((f) => f.refDes === refDes || (!f.refDes && f.libId === refDes))
    : undefined;

  if (fp) {
    const fpKey = fp.refDes || fp.libId;
    const rawCurrentDist = finding.fixProposal.params["currentEdgeDistMm"];
    let currentEdgeDistMm: number;
    if (!movedFootprints.has(fpKey) && typeof rawCurrentDist === "number" && Number.isFinite(rawCurrentDist)) {
      currentEdgeDistMm = rawCurrentDist;
    } else if (outline.length >= 3) {
      if (finding.rule === "board-edge-clearance" && fp.pads.length > 0) {
        currentEdgeDistMm = Math.min(
          ...fp.pads.map((p) => minDistToOutline({ x: p.boardPos[0], y: p.boardPos[1] }, outline)),
        );
      } else {
        currentEdgeDistMm = minDistToOutline({ x: fp.at[0], y: fp.at[1] }, outline);
      }
    } else {
      return undefined;
    }

    const shiftMm = requiredKeepoutMm - currentEdgeDistMm + 0.2;
    if (shiftMm <= 1e-6) return undefined;

    const dx = centroid.x - fp.at[0];
    const dy = centroid.y - fp.at[1];
    const dist = Math.hypot(dx, dy);
    if (dist <= 1e-9) return undefined;

    for (const pad of fp.pads) {
      if (pad.netName && routedNets.has(pad.netName) && (netPadCounts.get(pad.netName) ?? 0) >= 2) {
        netsToReroute.add(pad.netName);
      }
    }

    shiftFootprintAndPads(fp, (dx / dist) * shiftMm, (dy / dist) * shiftMm);
    movedFootprints.add(fpKey);
    return `Moved component '${fp.refDes || fp.libId}' inward by ${shiftMm.toFixed(3)}mm (keepout >= ${requiredKeepoutMm.toFixed(2)}mm).`;
  }

  // Fallback for via board-edge-clearance findings
  if (finding.position && outline.length >= 3) {
    const pos = finding.position;
    const via = board.vias.find((v) => Math.hypot(v.at[0] - pos.x, v.at[1] - pos.y) <= 1e-3);
    if (via) {
      const currentEdgeDistMm = minDistToOutline({ x: via.at[0], y: via.at[1] }, outline);
      const shiftMm = requiredKeepoutMm - currentEdgeDistMm + 0.2;
      if (shiftMm <= 1e-6) return undefined;
      const dx = centroid.x - via.at[0];
      const dy = centroid.y - via.at[1];
      const dist = Math.hypot(dx, dy);
      if (dist <= 1e-9) return undefined;
      via.at = [via.at[0] + (dx / dist) * shiftMm, via.at[1] + (dy / dist) * shiftMm];
      return `Moved via on net '${via.netName || "unassigned"}' inward by ${shiftMm.toFixed(3)}mm from board edge.`;
    }
  }

  return undefined;
}

function sameSegmentNetAndLayer(a: KiCadSegment, b: KiCadSegment): boolean {
  if (a.layer !== b.layer) return false;
  if (a.netName !== "" || b.netName !== "") {
    return a.netName === b.netName;
  }
  return a.netId === b.netId;
}

function matchSharedEndpoint(
  s1: KiCadSegment,
  s2: KiCadSegment,
  tol = 1e-3,
):
  | {
      s1End: "start" | "end";
      s2End: "start" | "end";
      vertex: [number, number];
      other1: [number, number];
      other2: [number, number];
    }
  | undefined {
  const candidates: Array<{
    s1End: "start" | "end";
    s2End: "start" | "end";
    v1: [number, number];
    o1: [number, number];
    v2: [number, number];
    o2: [number, number];
  }> = [
    { s1End: "end", s2End: "start", v1: s1.end, o1: s1.start, v2: s2.start, o2: s2.end },
    { s1End: "end", s2End: "end", v1: s1.end, o1: s1.start, v2: s2.end, o2: s2.start },
    { s1End: "start", s2End: "start", v1: s1.start, o1: s1.end, v2: s2.start, o2: s2.end },
    { s1End: "start", s2End: "end", v1: s1.start, o1: s1.end, v2: s2.end, o2: s2.start },
  ];

  let best:
    | {
        dist: number;
        s1End: "start" | "end";
        s2End: "start" | "end";
        vertex: [number, number];
        other1: [number, number];
        other2: [number, number];
      }
    | undefined;

  for (const cand of candidates) {
    const d = Math.hypot(cand.v1[0] - cand.v2[0], cand.v1[1] - cand.v2[1]);
    if (d <= tol && (!best || d < best.dist)) {
      best = {
        dist: d,
        s1End: cand.s1End,
        s2End: cand.s2End,
        vertex: [(cand.v1[0] + cand.v2[0]) * 0.5, (cand.v1[1] + cand.v2[1]) * 0.5],
        other1: cand.o1,
        other2: cand.o2,
      };
    }
  }
  return best;
}

function applyAcidTrapMiterRepair(board: KiCadBoard, profile: FabCapabilityProfile): string | undefined {
  const minAngleDeg = profile.rules.minAcidTrapAngleDeg ?? 90;
  const minAngleRad = (minAngleDeg * Math.PI) / 180;
  let miterCount = 0;
  const maxPasses = Math.max(1, board.segments.length);

  for (let pass = 0; pass < maxPasses; pass++) {
    let repairedInPass = false;
    const n = board.segments.length;

    for (let i = 0; i < n && !repairedInPass; i++) {
      const s1 = board.segments[i]!;
      for (let j = i + 1; j < n; j++) {
        const s2 = board.segments[j]!;
        if (!sameSegmentNetAndLayer(s1, s2)) continue;

        const match = matchSharedEndpoint(s1, s2, 1e-3);
        if (!match) continue;

        const dx1 = match.other1[0] - match.vertex[0];
        const dy1 = match.other1[1] - match.vertex[1];
        const len1 = Math.hypot(dx1, dy1);
        const dx2 = match.other2[0] - match.vertex[0];
        const dy2 = match.other2[1] - match.vertex[1];
        const len2 = Math.hypot(dx2, dy2);
        if (len1 <= 1e-4 || len2 <= 1e-4) continue;

        const dot = (dx1 * dx2 + dy1 * dy2) / (len1 * len2);
        const angle = Math.acos(Math.max(-1, Math.min(1, dot)));
        if (angle >= minAngleRad || angle < 1e-4) continue;

        const d = Math.min(0.4, 0.25 * Math.min(len1, len2));
        if (d <= 1e-4) continue;

        const p1: [number, number] = [match.vertex[0] + (dx1 / len1) * d, match.vertex[1] + (dy1 / len1) * d];
        const p2: [number, number] = [match.vertex[0] + (dx2 / len2) * d, match.vertex[1] + (dy2 / len2) * d];
        if (Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) <= 1e-4) continue;

        // Check if any 3rd segment also terminates at this vertex (T/Y junction)
        let extraAttached = false;
        for (let k = 0; k < n; k++) {
          if (k === i || k === j) continue;
          const s3 = board.segments[k]!;
          if (!sameSegmentNetAndLayer(s1, s3)) continue;
          if (
            Math.hypot(s3.start[0] - match.vertex[0], s3.start[1] - match.vertex[1]) <= 1e-3 ||
            Math.hypot(s3.end[0] - match.vertex[0], s3.end[1] - match.vertex[1]) <= 1e-3
          ) {
            extraAttached = true;
            break;
          }
        }

        if (match.s1End === "start") s1.start = p1;
        else s1.end = p1;

        if (match.s2End === "start") s2.start = p2;
        else s2.end = p2;

        const miterWidth = Math.max(s1.width, s2.width, profile.rules.minTraceWidth);
        board.segments.push({
          start: [p1[0], p1[1]],
          end: [p2[0], p2[1]],
          width: miterWidth,
          layer: s1.layer,
          netId: s1.netId,
          netName: s1.netName,
        });

        if (extraAttached) {
          // Keep any 3rd branch connected at a 90° perpendicular bisector to the miter midpoint
          board.segments.push({
            start: [match.vertex[0], match.vertex[1]],
            end: [(p1[0] + p2[0]) * 0.5, (p1[1] + p2[1]) * 0.5],
            width: miterWidth,
            layer: s1.layer,
            netId: s1.netId,
            netName: s1.netName,
          });
        }

        miterCount++;
        repairedInPass = true;
        break;
      }
    }

    if (!repairedInPass) break;
  }

  return miterCount > 0
    ? `Mitered ${miterCount} acute acid-trap trace bend(s) to >= ${minAngleDeg.toFixed(0)}°.`
    : undefined;
}

function resolvePadPrimaryLayer(pad: KiCadPad, fpLayer: string): string {
  if (pad.layers.includes("F.Cu") || pad.layers.includes("*.Cu")) return "F.Cu";
  if (pad.layers.includes("B.Cu")) return "B.Cu";
  if (fpLayer === "F.Cu" || fpLayer === "B.Cu" || /^In\d+\.Cu$/.test(fpLayer)) return fpLayer;
  return "F.Cu";
}

function minClearanceForCandidatePath(
  points: readonly [number, number][],
  layer: string,
  netName: string,
  width: number,
  board: KiCadBoard,
): number {
  let minClr = Infinity;
  const halfW = width * 0.5;

  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!;
    const b = points[i + 1]!;

    for (const seg of board.segments) {
      if (seg.netName === netName || seg.layer !== layer) continue;
      const d1 = pointToSegmentDist({ x: seg.start[0], y: seg.start[1] }, { x: a[0], y: a[1] }, { x: b[0], y: b[1] });
      const d2 = pointToSegmentDist({ x: seg.end[0], y: seg.end[1] }, { x: a[0], y: a[1] }, { x: b[0], y: b[1] });
      const d3 = pointToSegmentDist(
        { x: a[0], y: a[1] },
        { x: seg.start[0], y: seg.start[1] },
        { x: seg.end[0], y: seg.end[1] },
      );
      const d4 = pointToSegmentDist(
        { x: b[0], y: b[1] },
        { x: seg.start[0], y: seg.start[1] },
        { x: seg.end[0], y: seg.end[1] },
      );
      const clr = Math.min(d1, d2, d3, d4) - halfW - seg.width * 0.5;
      if (clr < minClr) minClr = clr;
    }

    for (const fp of board.footprints) {
      for (const pad of fp.pads) {
        if (pad.netName === netName) continue;
        const padLayer = resolvePadPrimaryLayer(pad, fp.layer);
        if (pad.padType !== "thru_hole" && !pad.layers.includes("*.Cu") && padLayer !== layer) continue;
        const d = pointToSegmentDist(
          { x: pad.boardPos[0], y: pad.boardPos[1] },
          { x: a[0], y: a[1] },
          { x: b[0], y: b[1] },
        );
        const clr = d - halfW - Math.max(pad.size[0], pad.size[1]) * 0.5;
        if (clr < minClr) minClr = clr;
      }
    }

    for (const via of board.vias) {
      if (via.netName === netName) continue;
      const d = pointToSegmentDist({ x: via.at[0], y: via.at[1] }, { x: a[0], y: a[1] }, { x: b[0], y: b[1] });
      const clr = d - halfW - via.size * 0.5;
      if (clr < minClr) minClr = clr;
    }
  }

  return minClr;
}

function bridgeUnconnectedPadsOnNets(
  board: KiCadBoard,
  affectedNets: ReadonlySet<string>,
  profile: FabCapabilityProfile,
  trackWidthMm: number,
  viaDiameterMm: number,
  viaDrillMm: number,
  auditOptions: FabDfmOptions,
): number {
  const postAudit = runFabDfmAudit(kicadBoardToPcbLayout(board), auditOptions);
  const unconnectedFindings = postAudit.findings.filter((f) => f.rule === "unconnected-net");
  if (unconnectedFindings.length === 0) return 0;

  let bridgedCount = 0;

  for (const finding of unconnectedFindings) {
    for (const obj of finding.affectedObjects) {
      const dotIdx = obj.lastIndexOf(".");
      if (dotIdx <= 0) continue;
      const compName = obj.slice(0, dotIdx);
      const pinName = obj.slice(dotIdx + 1);

      const fp = board.footprints.find((f) => (f.refDes || f.libId) === compName);
      if (!fp) continue;
      const pad = fp.pads.find((p) => p.number === pinName);
      if (!pad || !pad.netName || !affectedNets.has(pad.netName)) continue;

      const netName = pad.netName;
      const padLayer = resolvePadPrimaryLayer(pad, fp.layer);
      const px = pad.boardPos[0];
      const py = pad.boardPos[1];

      // Find nearest existing trace endpoint or other pad on the same net
      let bestAnchor: { x: number; y: number; layer: string; dist: number } | undefined;

      for (const seg of board.segments) {
        if (seg.netName !== netName) continue;
        for (const pt of [seg.start, seg.end]) {
          const d = Math.hypot(pt[0] - px, pt[1] - py);
          const layerPenalty = seg.layer === padLayer ? 0 : 5;
          if (!bestAnchor || d + layerPenalty < bestAnchor.dist) {
            bestAnchor = { x: pt[0], y: pt[1], layer: seg.layer, dist: d + layerPenalty };
          }
        }
      }

      for (const otherFp of board.footprints) {
        for (const otherPad of otherFp.pads) {
          if (otherPad === pad || otherPad.netName !== netName) continue;
          const d = Math.hypot(otherPad.boardPos[0] - px, otherPad.boardPos[1] - py);
          if (d <= 1e-4) continue;
          const otherLayer = resolvePadPrimaryLayer(otherPad, otherFp.layer);
          const layerPenalty = otherLayer === padLayer ? 0 : 5;
          if (!bestAnchor || d + layerPenalty < bestAnchor.dist) {
            bestAnchor = {
              x: otherPad.boardPos[0],
              y: otherPad.boardPos[1],
              layer: otherLayer,
              dist: d + layerPenalty,
            };
          }
        }
      }

      if (!bestAnchor) continue;
      if (Math.hypot(bestAnchor.x - px, bestAnchor.y - py) <= 1e-4) continue;

      let routeLayer = padLayer;
      if (bestAnchor.layer !== padLayer && pad.padType !== "thru_hole" && !pad.layers.includes("*.Cu")) {
        board.vias.push({
          at: [bestAnchor.x, bestAnchor.y],
          size: viaDiameterMm,
          drill: viaDrillMm,
          layers: ["F.Cu", "B.Cu"],
          netId: pad.netId,
          netName,
        });
        routeLayer = padLayer;
      } else {
        routeLayer = bestAnchor.layer;
      }

      const startPt: [number, number] = [bestAnchor.x, bestAnchor.y];
      const endPt: [number, number] = [px, py];
      const isCollinear = Math.abs(startPt[0] - endPt[0]) <= 1e-4 || Math.abs(startPt[1] - endPt[1]) <= 1e-4;

      if (isCollinear) {
        board.segments.push({
          start: startPt,
          end: endPt,
          width: Math.max(trackWidthMm, profile.rules.minTraceWidth),
          layer: routeLayer,
          netId: pad.netId,
          netName,
        });
      } else {
        const pathA: [number, number][] = [startPt, [endPt[0], startPt[1]], endPt];
        const pathB: [number, number][] = [startPt, [startPt[0], endPt[1]], endPt];
        const segW = Math.max(trackWidthMm, profile.rules.minTraceWidth);
        const clrA = minClearanceForCandidatePath(pathA, routeLayer, netName, segW, board);
        const clrB = minClearanceForCandidatePath(pathB, routeLayer, netName, segW, board);
        const chosen = clrA >= clrB ? pathA : pathB;
        board.segments.push(
          {
            start: chosen[0]!,
            end: chosen[1]!,
            width: segW,
            layer: routeLayer,
            netId: pad.netId,
            netName,
          },
          {
            start: chosen[1]!,
            end: chosen[2]!,
            width: segW,
            layer: routeLayer,
            netId: pad.netId,
            netName,
          },
        );
      }
      bridgedCount++;
    }
  }

  return bridgedCount;
}

function rerouteNetsWithFallback(
  board: KiCadBoard,
  candidateNets: ReadonlySet<string>,
  profile: FabCapabilityProfile,
  boardThicknessMm: number,
  auditOptions: FabDfmOptions,
): { reroutedNets: string[]; action?: string } {
  const netPadCounts = buildNetPadCounts(board);
  const targetNets = new Set<string>();
  for (const net of candidateNets) {
    if (net && (netPadCounts.get(net) ?? 0) >= 2) {
      targetNets.add(net);
    }
  }
  if (targetNets.size === 0) {
    return { reroutedNets: [] };
  }

  board.segments = board.segments.filter((s) => !targetNets.has(s.netName));
  board.arcs = board.arcs.filter((a) => !targetNets.has(a.netName));

  const trackWidthMm = Math.max(profile.rules.minTraceWidth, 0.2);
  const viaDrillMm = Math.max(profile.rules.minViaDrill, roundUp4(boardThicknessMm / profile.maxDrillAspectRatio));
  const viaDiameterMm = Math.max(viaDrillMm + 2 * profile.rules.minAnnularRing, 0.6);

  const routed = autorouteKiCadBoard(board, {
    netFilter: [...targetNets],
    preserveExistingTracks: true,
    clearanceMm: profile.rules.minClearance,
    trackWidthMm,
    viaDiameterMm,
    viaDrillMm,
  });

  board.nets = routed.pcb.nets;
  board.segments = routed.pcb.segments;
  board.vias = routed.pcb.vias;

  const bridged = bridgeUnconnectedPadsOnNets(
    board,
    targetNets,
    profile,
    trackWidthMm,
    viaDiameterMm,
    viaDrillMm,
    auditOptions,
  );

  const reroutedList = [...targetNets];
  const bridgeNote = bridged > 0 ? ` (bridged ${bridged} off-grid pad connection(s))` : "";
  return {
    reroutedNets: reroutedList,
    action: `Ripped up and rerouted net(s) [${reroutedList.join(", ")}] with clearance >= ${profile.rules.minClearance.toFixed(3)}mm${bridgeNote}.`,
  };
}

function isClearanceRerouteFinding(finding: FabDfmFinding): boolean {
  return (
    finding.rule === "clearance" ||
    finding.rule === "copper-clearance" ||
    finding.fixProposal.type === "nudge_clearance"
  );
}

function isAcidTrapFinding(finding: FabDfmFinding): boolean {
  return finding.rule === "acid-trap" || finding.code === "DFM-ACID-TRAP";
}

function hasActionableFinding(
  findings: readonly FabDfmFinding[],
  board: KiCadBoard,
  rerouteAffectedNets: boolean,
): boolean {
  const routedNets = collectRoutedNetNames(board);
  const netPadCounts = buildNetPadCounts(board);

  for (const finding of findings) {
    if (finding.severity === "info") continue;
    if (isAcidTrapFinding(finding)) return true;
    switch (finding.fixProposal.type) {
      case "widen_trace":
      case "enlarge_drill":
      case "enlarge_annular_ring":
      case "move_via_out_of_pad":
      case "move_component_from_edge":
        return true;
      default:
        break;
    }
    if (rerouteAffectedNets && isClearanceRerouteFinding(finding)) {
      for (const obj of finding.affectedObjects) {
        if (obj && routedNets.has(obj) && (netPadCounts.get(obj) ?? 0) >= 2) {
          return true;
        }
      }
    }
  }
  return false;
}

function applyDeterministicDfmMutations(
  board: KiCadBoard,
  findings: readonly FabDfmFinding[],
  profile: FabCapabilityProfile,
  boardThicknessMm: number,
  rerouteAffectedNets: boolean,
  auditOptions: FabDfmOptions,
): { actions: string[]; netsRerouted: string[] } {
  const actions: string[] = [];
  const movedFootprints = new Set<string>();
  const netsToReroute = new Set<string>();
  const netPadCounts = buildNetPadCounts(board);
  const routedNets = collectRoutedNetNames(board);
  let vippoHandled = false;
  let acidTrapHandled = false;

  for (const finding of findings) {
    if (finding.severity === "info") continue;

    if (isAcidTrapFinding(finding)) {
      if (!acidTrapHandled) {
        acidTrapHandled = true;
        const action = applyAcidTrapMiterRepair(board, profile);
        if (action) actions.push(action);
      }
      continue;
    }

    switch (finding.fixProposal.type) {
      case "widen_trace": {
        const action = applyWidenTrace(board, finding, profile);
        if (action) actions.push(action);
        break;
      }
      case "enlarge_drill":
      case "enlarge_annular_ring": {
        const action = applyViaDrillAndAnnularRepair(board, finding, profile, boardThicknessMm);
        if (action) actions.push(action);
        break;
      }
      case "move_via_out_of_pad": {
        if (!vippoHandled) {
          vippoHandled = true;
          actions.push(...applyMoveViaOutOfPad(board, profile));
        }
        break;
      }
      case "move_component_from_edge": {
        const action = applyMoveFromEdge(
          board,
          finding,
          profile,
          movedFootprints,
          netsToReroute,
          netPadCounts,
          routedNets,
        );
        if (action) actions.push(action);
        break;
      }
      default:
        break;
    }

    if (rerouteAffectedNets && isClearanceRerouteFinding(finding)) {
      for (const obj of finding.affectedObjects) {
        if (obj && routedNets.has(obj) && (netPadCounts.get(obj) ?? 0) >= 2) {
          netsToReroute.add(obj);
        }
      }
    }
  }

  let netsRerouted: string[] = [];
  if (rerouteAffectedNets && netsToReroute.size > 0) {
    const rerouteRes = rerouteNetsWithFallback(board, netsToReroute, profile, boardThicknessMm, auditOptions);
    if (rerouteRes.action) {
      actions.push(rerouteRes.action);
    }
    netsRerouted = rerouteRes.reroutedNets;
  }

  return { actions, netsRerouted };
}

function buildViolationSnapshots(board: KiCadBoard, findings: readonly FabDfmFinding[]): ViolationViewportSnapshot[] {
  const candidates = findings
    .filter(
      (f): f is FabDfmFinding & { position: Point2D } =>
        (f.severity === "error" || f.severity === "warning") && f.position !== undefined,
    )
    .slice(0, 5);
  if (candidates.length === 0) return [];

  const baseSvg = plotKiCadBoardSvg(board);
  const snapshots: ViolationViewportSnapshot[] = [];
  for (const finding of candidates) {
    const minXMm = finding.position.x - 5;
    const minYMm = finding.position.y - 5;
    const maxXMm = finding.position.x + 5;
    const maxYMm = finding.position.y + 5;
    const wMm = maxXMm - minXMm;
    const hMm = maxYMm - minYMm;
    const croppedViewBox = `viewBox="${fmtSvg(minXMm)} ${fmtSvg(minYMm)} ${fmtSvg(wMm)} ${fmtSvg(hMm)}"`;
    const svg = baseSvg.replace(/viewBox="[^"]*"/, croppedViewBox);
    snapshots.push({
      findingId: finding.id,
      rule: finding.rule,
      message: finding.message,
      viewBox: {
        minXMm,
        minYMm,
        maxXMm,
        maxYMm,
      },
      svg,
    });
  }
  return snapshots;
}

function evaluateCandidateIteration(
  candidateInputBoard: KiCadBoard,
  initialLvsComponents: readonly LvsNetlistComponent[],
  preUnconnected: number,
  preserveConnectivity: boolean,
  repourZones: boolean,
  auditOptions: FabDfmOptions,
): {
  rolledBack: boolean;
  board: KiCadBoard;
  source?: string;
  audit: FabDfmReport;
} {
  let workingBoard = candidateInputBoard;
  if (repourZones && workingBoard.zones.length > 0) {
    workingBoard = pourBoardCopperZones(workingBoard);
  }
  const candidateSource = exportToKiCadPcb(kicadBoardToPcbLayout(workingBoard));
  const candidateBoard = parseKiCadBoard(candidateSource);
  const candidateAudit = runFabDfmAudit(kicadBoardToPcbLayout(candidateBoard), auditOptions);
  const postLvs = checkLvsNetlistEquivalence(initialLvsComponents, boardToLvsComponents(candidateBoard));
  const postUnconnected = countUnconnectedFindings(candidateAudit);

  if (preserveConnectivity && (!postLvs.equivalent || postUnconnected > preUnconnected)) {
    return {
      rolledBack: true,
      board: candidateBoard,
      audit: candidateAudit,
    };
  }

  return {
    rolledBack: false,
    board: candidateBoard,
    source: candidateSource,
    audit: candidateAudit,
  };
}

/**
 * Runs a closed-loop DFM/DFA/DRC auto-repair pipeline on a `.kicad_pcb` S-expression,
 * optionally interleaved with formal Nelson-Oppen CEGIS repair (`repairKiCadBoard`).
 */
export function runClosedLoopDfmRepair(
  kicadSexpr: string,
  options?: ClosedLoopDfmRepairOptions,
): ClosedLoopDfmRepairResult {
  const fabProfileId: FabProfileId = options?.fabProfileId ?? "jlcpcb-standard-2l";
  const profile = getFabProfile(fabProfileId);
  const maxIterations = Math.max(1, Math.floor(options?.maxIterations ?? 5));
  const boardThicknessMm = options?.boardThicknessMm ?? profile.defaultBoardThicknessMm;
  const preserveConnectivity = options?.preserveConnectivity !== false;
  const rerouteAffectedNets = options?.rerouteAffectedNets !== false;
  const repourZones = options?.repourZones !== false;
  const auditOptions: FabDfmOptions = {
    profileId: fabProfileId,
    ...(options?.boardThicknessMm !== undefined ? { boardThicknessMm: options.boardThicknessMm } : {}),
  };

  let currentSource = kicadSexpr;
  let currentBoard = parseKiCadBoard(currentSource);
  const initialAudit = runFabDfmAudit(kicadBoardToPcbLayout(currentBoard), auditOptions);
  let finalAudit = initialAudit;

  const initialLvsComponents = boardToLvsComponents(currentBoard);
  const initialUnconnectedCount = countUnconnectedFindings(initialAudit);

  const iterations: ClosedLoopDfmIterationSummary[] = [];
  const appliedActions: string[] = [];
  const netsReroutedSet = new Set<string>();
  let rolledBackIterations = 0;
  let cegisResult: KiCadRepairResult | undefined;

  for (let iteration = 0; iteration < maxIterations; iteration++) {
    const prevBoardSnapshot = structuredClone(currentBoard);
    const prevSource = currentSource;
    const prevAudit = iteration === 0 ? initialAudit : finalAudit;
    const preUnconnected = countUnconnectedFindings(prevAudit);

    const iterActions: string[] = [];
    let iterNetsRerouted: string[] = [];

    if (options?.runFormalCegis !== false && options?.formalSpec !== undefined) {
      cegisResult = repairKiCadBoard(currentBoard, options.formalSpec);
      currentBoard = cegisResult.repairedBoard;
      for (const act of cegisResult.appliedRepairs) {
        iterActions.push(act);
      }
    }

    const audit =
      iteration === 0 && iterActions.length === 0
        ? initialAudit
        : runFabDfmAudit(kicadBoardToPcbLayout(currentBoard), auditOptions);
    finalAudit = audit;

    const needsDfmMutation =
      audit.errorCount > 0 || hasActionableFinding(audit.findings, currentBoard, rerouteAffectedNets);

    if (needsDfmMutation) {
      const dfmOutcome = applyDeterministicDfmMutations(
        currentBoard,
        audit.findings,
        profile,
        boardThicknessMm,
        rerouteAffectedNets,
        auditOptions,
      );
      for (const act of dfmOutcome.actions) {
        iterActions.push(act);
      }
      iterNetsRerouted = dfmOutcome.netsRerouted;
    }

    if (iterActions.length > 0) {
      const committed = evaluateCandidateIteration(
        currentBoard,
        initialLvsComponents,
        preUnconnected,
        preserveConnectivity,
        repourZones,
        auditOptions,
      );

      if (committed.rolledBack || committed.source === undefined) {
        currentBoard = prevBoardSnapshot;
        currentSource = prevSource;
        finalAudit = prevAudit;
        rolledBackIterations++;
        iterations.push({
          iteration,
          errorCount: prevAudit.errorCount,
          warningCount: prevAudit.warningCount,
          fabReadinessScore: prevAudit.fabReadinessScore,
          actionsApplied: [],
        });
        break;
      }

      currentSource = committed.source;
      currentBoard = committed.board;
      finalAudit = committed.audit;
      for (const act of iterActions) {
        appliedActions.push(act);
      }
      for (const net of iterNetsRerouted) {
        netsReroutedSet.add(net);
      }
    }

    iterations.push({
      iteration,
      errorCount: finalAudit.errorCount,
      warningCount: finalAudit.warningCount,
      fabReadinessScore: finalAudit.fabReadinessScore,
      actionsApplied: iterActions,
    });

    if (
      !needsDfmMutation ||
      iterActions.length === 0 ||
      (finalAudit.errorCount === 0 && !hasActionableFinding(finalAudit.findings, currentBoard, rerouteAffectedNets))
    ) {
      break;
    }
  }

  const finalLvs = checkLvsNetlistEquivalence(initialLvsComponents, boardToLvsComponents(currentBoard));
  const finalUnconnected = countUnconnectedFindings(finalAudit);
  const lvsPreserved = finalLvs.equivalent && finalUnconnected <= initialUnconnectedCount;

  const remainingViolationViewports =
    options?.renderViolationSnapshots && finalAudit.findings.length > 0
      ? buildViolationSnapshots(currentBoard, finalAudit.findings)
      : [];

  return {
    converged: finalAudit.errorCount === 0,
    fabProfileId,
    iterations,
    initialAudit,
    finalAudit,
    repairedBoard: currentBoard,
    repairedSource: currentSource,
    appliedActions,
    remainingViolationViewports,
    ...(cegisResult !== undefined ? { cegisResult } : {}),
    lvsPreserved,
    netsRerouted: [...netsReroutedSet],
    rolledBackIterations,
  };
}
