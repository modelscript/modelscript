// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — High-Speed Constraint Manager & SI/Timing Audit Engine.
 *
 * Evaluates net-class impedance/geometry rules, differential-pair skew and
 * coupled Zdiff (via the 2D BEM/MoM cross-section EM solver), length-matching
 * groups, and pin-to-pin XSignal propagation delays on a `KiCadBoard`, and
 * bridges constraints into `@modelscript/cad` autorouter options and CEGIS
 * formal repair specifications.
 */

import type { AutorouteOptions, DiffPairSpec } from "@modelscript/eda/ecad/engine/autorouter";
import { solveCrossSection2dEm } from "./em/cross-section-2d.js";
import type { KiCadFormalSpec } from "./formal/ecad-theory.js";
import { isGroundNet } from "./parasitics.js";
import { parseKiCadBoard } from "./parser/kicad-parser.js";
import type { KiCadArc, KiCadBoard, KiCadPad, KiCadSegment } from "./types.js";

const C0_MM_PER_NS = 299.792458;

export type CegisRepairSpec = KiCadFormalSpec;

export interface NetClassConstraint {
  name: string;
  nets: string[];
  targetZ0Ohm?: number | undefined;
  z0TolOhm?: number | undefined;
  minWidthMm?: number | undefined;
  maxWidthMm?: number | undefined;
  minClearanceMm?: number | undefined;
  maxViasPerNet?: number | undefined;
  maxLengthMm?: number | undefined;
}

export interface DiffPairConstraint {
  name: string;
  netP: string;
  netN: string;
  targetZdiffOhm?: number | undefined;
  zdiffTolOhm?: number | undefined;
  maxSkewMm?: number | undefined;
  gapMm?: number | undefined;
}

export interface XSignalPinPair {
  id: string;
  net: string;
  fromComponent?: string | undefined;
  fromPin?: string | undefined;
  toComponent?: string | undefined;
  toPin?: string | undefined;
  minDelayPs?: number | undefined;
  maxDelayPs?: number | undefined;
  minLengthMm?: number | undefined;
  maxLengthMm?: number | undefined;
}

export interface MatchGroupConstraint {
  name: string;
  nets: string[];
  maxDeltaMm: number;
  minLengthMm?: number | undefined;
  maxLengthMm?: number | undefined;
  targetLengthMm?: number | undefined;
}

export interface HighSpeedConstraintSet {
  netClasses?: NetClassConstraint[] | undefined;
  diffPairs?: DiffPairConstraint[] | undefined;
  xSignals?: XSignalPinPair[] | undefined;
  matchGroups?: MatchGroupConstraint[] | undefined;
}

export interface ConstraintViolation {
  rule: string;
  severity: "error" | "warning";
  category:
    "impedance" | "diff_skew" | "diff_impedance" | "match_group" | "xsignal_delay" | "via_count" | "width" | "length";
  target: string;
  measured: number;
  limit: string;
  message: string;
}

export interface NetAuditMetrics {
  lengthMm: number;
  delayPs: number;
  viaCount: number;
  minWidthMm: number;
  estimatedZ0Ohm?: number | undefined;
}

export interface MatchGroupAuditSummary {
  name: string;
  minMm: number;
  maxMm: number;
  deltaMm: number;
  passed: boolean;
}

export interface DiffPairAuditSummary {
  name: string;
  lengthPMm: number;
  lengthNMm: number;
  skewMm: number;
  zdiffOhm?: number | undefined;
  passed: boolean;
}

export interface ConstraintAuditReport {
  passed: boolean;
  violationCount: number;
  violations: ConstraintViolation[];
  netMetrics: Record<string, NetAuditMetrics>;
  matchGroupSummary: MatchGroupAuditSummary[];
  diffPairSummary: DiffPairAuditSummary[];
}

interface LayerEmStackup {
  copperMm: number;
  dielectricMm: number;
  upperGroundHeightMm?: number;
  er: number;
  solderMaskThicknessMm?: number;
  erSolderMask?: number;
  isExternal: boolean;
}

interface TraceGeometryRecord {
  layer: string;
  widthMm: number;
  lengthMm: number;
  z0Ohm: number;
  effectiveEr: number;
  delayPs: number;
}

function isDielectricStackupLayer(layer: { type: string }): boolean {
  const t = layer.type.toLowerCase();
  return t.includes("core") || t.includes("prepreg") || t.includes("dielectric");
}

function isSolderMaskStackupLayer(layer: { type: string }): boolean {
  const t = layer.type.toLowerCase();
  return t.includes("mask");
}

function isExternalCopperLayer(layer: string): boolean {
  return layer === "F.Cu" || layer === "B.Cu" || layer === "TopCopper" || layer === "BottomCopper";
}

function resolveLayerEmStackup(board: KiCadBoard, layer: string): LayerEmStackup {
  const isExternal = isExternalCopperLayer(layer);
  let copperMm = 0.035;
  let dielectricMm = board.stackup.length > 0 ? 0.2 : 1.53;
  let dielectricMm2: number | undefined;
  let er = 4.3;
  let solderMaskThicknessMm: number | undefined;
  let erSolderMask: number | undefined;

  if (board.stackup.length > 0) {
    const cuIdx = board.stackup.findIndex((s) => s.name === layer);
    const cuLayer = cuIdx >= 0 ? board.stackup[cuIdx] : undefined;
    if (cuLayer?.thicknessMm && cuLayer.thicknessMm > 0) {
      copperMm = cuLayer.thicknessMm;
    }

    let belowDiel = undefined;
    let aboveDiel = undefined;
    if (cuIdx >= 0) {
      for (let i = cuIdx + 1; i < board.stackup.length; i++) {
        const candidate = board.stackup[i];
        if (candidate && isDielectricStackupLayer(candidate)) {
          belowDiel = candidate;
          break;
        }
      }
      for (let i = cuIdx - 1; i >= 0; i--) {
        const candidate = board.stackup[i];
        if (candidate && isDielectricStackupLayer(candidate)) {
          aboveDiel = candidate;
          break;
        }
      }

      // Check adjacent solder mask for external layers
      if (isExternal) {
        const adjMaskIdx = cuIdx === 0 || layer === "F.Cu" || layer === "TopCopper" ? cuIdx - 1 : cuIdx + 1;
        const adjMask = adjMaskIdx >= 0 && adjMaskIdx < board.stackup.length ? board.stackup[adjMaskIdx] : undefined;
        if (adjMask && isSolderMaskStackupLayer(adjMask) && adjMask.thicknessMm && adjMask.thicknessMm > 0) {
          solderMaskThicknessMm = adjMask.thicknessMm;
          if (adjMask.dielectricConstant && adjMask.dielectricConstant >= 1) {
            erSolderMask = adjMask.dielectricConstant;
          }
        }
      }
    }

    let primaryDiel = belowDiel ?? aboveDiel;
    if (aboveDiel && belowDiel) {
      const hAbove = aboveDiel.thicknessMm ?? Infinity;
      const hBelow = belowDiel.thicknessMm ?? Infinity;
      if (hAbove <= hBelow) {
        primaryDiel = aboveDiel;
        if (!isExternal && belowDiel.thicknessMm && belowDiel.thicknessMm > 0) {
          dielectricMm2 = belowDiel.thicknessMm;
        }
      } else {
        primaryDiel = belowDiel;
        if (!isExternal && aboveDiel.thicknessMm && aboveDiel.thicknessMm > 0) {
          dielectricMm2 = aboveDiel.thicknessMm;
        }
      }
    } else if (cuIdx < 0) {
      primaryDiel = board.stackup.find(isDielectricStackupLayer);
    }

    if (primaryDiel) {
      if (primaryDiel.thicknessMm && primaryDiel.thicknessMm > 0) {
        dielectricMm = primaryDiel.thicknessMm;
      }
      if (primaryDiel.dielectricConstant && primaryDiel.dielectricConstant >= 1) {
        er = primaryDiel.dielectricConstant;
      }
    }
  }

  let upperGroundHeightMm: number | undefined;
  if (!isExternal) {
    const hUpper = dielectricMm2 !== undefined && dielectricMm2 > 0 ? dielectricMm2 : dielectricMm;
    upperGroundHeightMm = dielectricMm + copperMm + hUpper;
  }

  return {
    copperMm,
    dielectricMm,
    ...(upperGroundHeightMm !== undefined ? { upperGroundHeightMm } : {}),
    er,
    ...(solderMaskThicknessMm !== undefined ? { solderMaskThicknessMm } : {}),
    ...(erSolderMask !== undefined ? { erSolderMask } : {}),
    isExternal,
  };
}

function segmentLengthMm(seg: Pick<KiCadSegment, "start" | "end">): number {
  return Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1]);
}

function arcLengthMm(arc: Pick<KiCadArc, "start" | "mid" | "end">): number {
  const [ax, ay] = arc.start;
  const [bx, by] = arc.mid;
  const [cx, cy] = arc.end;
  const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
  if (Math.abs(d) < 1e-8) {
    return Math.hypot(bx - ax, by - ay) + Math.hypot(cx - bx, cy - by);
  }
  const a2 = ax * ax + ay * ay;
  const b2 = bx * bx + by * by;
  const c2 = cx * cx + cy * cy;
  const ux = (a2 * (by - cy) + b2 * (cy - ay) + c2 * (ay - by)) / d;
  const uy = (a2 * (cx - bx) + b2 * (ax - cx) + c2 * (bx - ax)) / d;
  const r = Math.hypot(ax - ux, ay - uy);
  const ang0 = Math.atan2(ay - uy, ax - ux);
  const angM = Math.atan2(by - uy, bx - ux);
  const ang1 = Math.atan2(cy - uy, cx - ux);
  const normPos = (ang: number): number => ((ang % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
  const sweepCcw = normPos(ang1 - ang0);
  const midCcw = normPos(angM - ang0);
  const totalSweep = midCcw <= sweepCcw ? sweepCcw : sweepCcw - Math.PI * 2;
  return r * Math.abs(totalSweep);
}

function manhattanMstLengthMm(points: ReadonlyArray<readonly [number, number]>): number {
  if (points.length < 2) return 0;
  const n = points.length;
  const inTree = new Uint8Array(n);
  const minDist = new Float64Array(n).fill(Infinity);
  minDist[0] = 0;
  let total = 0;

  for (let step = 0; step < n; step++) {
    let bestIdx = -1;
    let bestCost = Infinity;
    for (let i = 0; i < n; i++) {
      if (!inTree[i] && minDist[i]! < bestCost) {
        bestCost = minDist[i]!;
        bestIdx = i;
      }
    }
    if (bestIdx < 0) break;
    inTree[bestIdx] = 1;
    total += bestCost;
    const p = points[bestIdx]!;
    for (let j = 0; j < n; j++) {
      if (inTree[j]) continue;
      const q = points[j]!;
      const d = Math.abs(p[0] - q[0]) + Math.abs(p[1] - q[1]);
      if (d < minDist[j]!) {
        minDist[j] = d;
      }
    }
  }
  return total;
}

function hasWildcard(pattern: string): boolean {
  return pattern.includes("*") || pattern.includes("?");
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const regexStr = `^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`;
  return new RegExp(regexStr);
}

function resolveMatchingNets(patterns: readonly string[], candidateNets: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const addNet = (name: string): void => {
    if (!name || name === "__UNASSIGNED__" || seen.has(name)) return;
    seen.add(name);
    result.push(name);
  };

  for (const pat of patterns) {
    if (!pat) continue;
    if (!hasWildcard(pat)) {
      addNet(pat);
      continue;
    }
    const re = globToRegExp(pat);
    const excludeGround = pat === "*";
    for (const net of candidateNets) {
      if (!net || net === "__UNASSIGNED__") continue;
      if (excludeGround && isGroundNet(net)) continue;
      if (re.test(net)) {
        addNet(net);
      }
    }
  }
  return result;
}

class EmSolverCache {
  private readonly board: KiCadBoard;
  private readonly stackupCache = new Map<string, LayerEmStackup>();
  private readonly singleCache = new Map<string, { z0Ohm: number; effectiveEr: number }>();
  private readonly diffCache = new Map<string, number>();

  constructor(board: KiCadBoard) {
    this.board = board;
  }

  public getStackup(layer: string): LayerEmStackup {
    let cached = this.stackupCache.get(layer);
    if (!cached) {
      cached = resolveLayerEmStackup(this.board, layer);
      this.stackupCache.set(layer, cached);
    }
    return cached;
  }

  public solveSingle(layer: string, widthMm: number): { z0Ohm: number; effectiveEr: number } {
    const w = Math.max(widthMm, 1e-3);
    const key = `${layer}::${w.toFixed(4)}`;
    let cached = this.singleCache.get(key);
    if (!cached) {
      const st = this.getStackup(layer);
      const res = solveCrossSection2dEm({
        conductors: [
          {
            name: "SIG",
            xCenterMm: 0,
            yBottomMm: st.dielectricMm,
            widthBottomMm: w,
            thicknessMm: st.copperMm,
          },
        ],
        dielectricHeightMm: st.dielectricMm,
        erSubstrate: st.er,
        ...(st.upperGroundHeightMm !== undefined ? { upperGroundHeightMm: st.upperGroundHeightMm } : {}),
        ...(st.solderMaskThicknessMm !== undefined ? { solderMaskThicknessMm: st.solderMaskThicknessMm } : {}),
        ...(st.erSolderMask !== undefined ? { erSolderMask: st.erSolderMask } : {}),
        panelCountPerFace: 5,
      });
      cached = {
        z0Ohm: res.z0MatrixOhm[0]![0]!,
        effectiveEr: res.effectiveEr[0]!,
      };
      this.singleCache.set(key, cached);
    }
    return cached;
  }

  public solveDiff(layer: string, widthPMm: number, widthNMm: number, gapMm: number): number {
    const wP = Math.max(widthPMm, 1e-3);
    const wN = Math.max(widthNMm, 1e-3);
    const gap = Math.max(gapMm, 1e-3);
    const key = `${layer}::${wP.toFixed(4)}::${wN.toFixed(4)}::${gap.toFixed(4)}`;
    let cached = this.diffCache.get(key);
    if (cached === undefined) {
      const st = this.getStackup(layer);
      const xP = -(0.5 * wP + 0.5 * gap);
      const xN = 0.5 * wN + 0.5 * gap;
      const res = solveCrossSection2dEm({
        conductors: [
          {
            name: "P",
            xCenterMm: xP,
            yBottomMm: st.dielectricMm,
            widthBottomMm: wP,
            thicknessMm: st.copperMm,
          },
          {
            name: "N",
            xCenterMm: xN,
            yBottomMm: st.dielectricMm,
            widthBottomMm: wN,
            thicknessMm: st.copperMm,
          },
        ],
        dielectricHeightMm: st.dielectricMm,
        erSubstrate: st.er,
        ...(st.upperGroundHeightMm !== undefined ? { upperGroundHeightMm: st.upperGroundHeightMm } : {}),
        ...(st.solderMaskThicknessMm !== undefined ? { solderMaskThicknessMm: st.solderMaskThicknessMm } : {}),
        ...(st.erSolderMask !== undefined ? { erSolderMask: st.erSolderMask } : {}),
        panelCountPerFace: 4,
      });
      cached = res.zDiffOhm ?? 2 * res.z0MatrixOhm[0]![0]!;
      this.diffCache.set(key, cached);
    }
    return cached;
  }
}

interface DiffPairGeometryEstimate {
  layer: string;
  widthPMm: number;
  widthNMm: number;
  gapMm: number;
}

function estimateDiffPairGeometry(
  board: KiCadBoard,
  netP: string,
  netN: string,
  constraintGapMm: number | undefined,
  resolveNet: (netName: string, netId: number) => string,
): DiffPairGeometryEstimate | undefined {
  const segsP = board.segments.filter((s) => resolveNet(s.netName, s.netId) === netP);
  const segsN = board.segments.filter((s) => resolveNet(s.netName, s.netId) === netN);
  const arcsP = board.arcs.filter((a) => resolveNet(a.netName, a.netId) === netP);
  const arcsN = board.arcs.filter((a) => resolveNet(a.netName, a.netId) === netN);

  if (segsP.length + arcsP.length === 0 || segsN.length + arcsN.length === 0) {
    return undefined;
  }

  // Look for parallel coupled segments on the same layer
  let coupledLenSum = 0;
  let coupledGapSum = 0;
  let coupledWpSum = 0;
  let coupledWnSum = 0;
  const layerCoupledLen = new Map<string, number>();

  for (const sp of segsP) {
    const dxP = sp.end[0] - sp.start[0];
    const dyP = sp.end[1] - sp.start[1];
    const lenP = Math.hypot(dxP, dyP);
    if (lenP <= 1e-6) continue;
    const uxP = dxP / lenP;
    const uyP = dyP / lenP;

    for (const sn of segsN) {
      if (sn.layer !== sp.layer) continue;
      const dxN = sn.end[0] - sn.start[0];
      const dyN = sn.end[1] - sn.start[1];
      const lenN = Math.hypot(dxN, dyN);
      if (lenN <= 1e-6) continue;
      const uxN = dxN / lenN;
      const uyN = dyN / lenN;

      const cosTheta = uxP * uxN + uyP * uyN;
      if (Math.abs(cosTheta) < 0.98) continue;

      const rx0 = sn.start[0] - sp.start[0];
      const ry0 = sn.start[1] - sp.start[1];
      const rx1 = sn.end[0] - sp.start[0];
      const ry1 = sn.end[1] - sp.start[1];

      const t0 = rx0 * uxP + ry0 * uyP;
      const t1 = rx1 * uxP + ry1 * uyP;
      const ovStart = Math.max(0, Math.min(t0, t1));
      const ovEnd = Math.min(lenP, Math.max(t0, t1));
      const parallelLen = Math.max(0, ovEnd - ovStart);
      if (parallelLen < 0.05) continue;

      const nx = -uyP;
      const ny = uxP;
      const d0 = rx0 * nx + ry0 * ny;
      const d1 = rx1 * nx + ry1 * ny;
      const tMid = 0.5 * (ovStart + ovEnd);
      const frac = Math.abs(t1 - t0) > 1e-9 ? (tMid - t0) / (t1 - t0) : 0.5;
      const centerDist = Math.abs(d0 + frac * (d1 - d0));
      const edgeGap = centerDist - 0.5 * (sp.width + sn.width);
      if (edgeGap <= 0 || edgeGap > 5.0) continue;

      coupledLenSum += parallelLen;
      coupledGapSum += edgeGap * parallelLen;
      coupledWpSum += sp.width * parallelLen;
      coupledWnSum += sn.width * parallelLen;
      layerCoupledLen.set(sp.layer, (layerCoupledLen.get(sp.layer) ?? 0) + parallelLen);
    }
  }

  if (coupledLenSum > 0) {
    let bestLayer = segsP[0]?.layer ?? "F.Cu";
    let bestLen = -1;
    for (const [layer, len] of layerCoupledLen) {
      if (len > bestLen) {
        bestLen = len;
        bestLayer = layer;
      }
    }
    return {
      layer: bestLayer,
      widthPMm: coupledWpSum / coupledLenSum,
      widthNMm: coupledWnSum / coupledLenSum,
      gapMm: coupledGapSum / coupledLenSum,
    };
  }

  // Fallback to dominant trace widths & layer, with constraintGapMm if provided
  const avgWidthAndLayer = (segs: KiCadSegment[], arcs: KiCadArc[]): { width: number; layer: string } => {
    let wSum = 0;
    let lSum = 0;
    const byLayer = new Map<string, number>();
    for (const s of segs) {
      const len = segmentLengthMm(s);
      wSum += s.width * len;
      lSum += len;
      byLayer.set(s.layer, (byLayer.get(s.layer) ?? 0) + len);
    }
    for (const a of arcs) {
      const len = arcLengthMm(a);
      wSum += a.width * len;
      lSum += len;
      byLayer.set(a.layer, (byLayer.get(a.layer) ?? 0) + len);
    }
    let dominantLayer = segs[0]?.layer ?? arcs[0]?.layer ?? "F.Cu";
    let maxLen = -1;
    for (const [layer, len] of byLayer) {
      if (len > maxLen) {
        maxLen = len;
        dominantLayer = layer;
      }
    }
    const fallbackWidth = segs[0]?.width ?? arcs[0]?.width ?? 0.2;
    return { width: lSum > 0 ? wSum / lSum : fallbackWidth, layer: dominantLayer };
  };

  const pInfo = avgWidthAndLayer(segsP, arcsP);
  const nInfo = avgWidthAndLayer(segsN, arcsN);
  const gap = constraintGapMm ?? Math.max(0.15, 0.5 * (pInfo.width + nInfo.width));

  return {
    layer: pInfo.layer,
    widthPMm: pInfo.width,
    widthNMm: nInfo.width,
    gapMm: gap,
  };
}

function findPadForXSignal(
  board: KiCadBoard,
  net: string,
  component: string | undefined,
  pin: string | undefined,
  resolveNet: (netName: string, netId: number) => string,
): KiCadPad | undefined {
  if (!component) return undefined;
  const fp = board.footprints.find((f) => f.refDes === component);
  if (!fp) return undefined;
  if (pin !== undefined) {
    const exact = fp.pads.find((p) => p.number === pin && (!net || resolveNet(p.netName, p.netId) === net));
    if (exact) return exact;
    return fp.pads.find((p) => p.number === pin);
  }
  return fp.pads.find((p) => resolveNet(p.netName, p.netId) === net);
}

function padMatchesLayer(pad: KiCadPad, layer: string): boolean {
  if (pad.layers.includes("*.Cu")) return true;
  return pad.layers.includes(layer);
}

function computeXSignalPath(
  board: KiCadBoard,
  xs: XSignalPinPair,
  emCache: EmSolverCache,
  netMetrics: Record<string, NetAuditMetrics>,
  resolveNet: (netName: string, netId: number) => string,
): { lengthMm: number; delayPs: number } {
  const fromPad = findPadForXSignal(board, xs.net, xs.fromComponent, xs.fromPin, resolveNet);
  const toPad = findPadForXSignal(board, xs.net, xs.toComponent, xs.toPin, resolveNet);

  const fallback = netMetrics[xs.net] ?? { lengthMm: 0, delayPs: 0 };
  if (!fromPad || !toPad) {
    return { lengthMm: fallback.lengthMm, delayPs: fallback.delayPs };
  }

  const samePad =
    fromPad === toPad ||
    (Math.hypot(fromPad.boardPos[0] - toPad.boardPos[0], fromPad.boardPos[1] - toPad.boardPos[1]) < 1e-6 &&
      xs.fromComponent === xs.toComponent &&
      xs.fromPin === xs.toPin);
  if (samePad) {
    return { lengthMm: 0, delayPs: 0 };
  }

  const netSegs = board.segments.filter((s) => resolveNet(s.netName, s.netId) === xs.net);
  const netArcs = board.arcs.filter((a) => resolveNet(a.netName, a.netId) === xs.net);
  const netVias = board.vias.filter((v) => resolveNet(v.netName, v.netId) === xs.net);

  if (netSegs.length === 0 && netArcs.length === 0) {
    // Unrouted pin-to-pin Manhattan fallback
    const distMm =
      Math.abs(fromPad.boardPos[0] - toPad.boardPos[0]) + Math.abs(fromPad.boardPos[1] - toPad.boardPos[1]);
    const defaultLayer = fromPad.layers.find((l) => l.endsWith(".Cu") && l !== "*.Cu") ?? "F.Cu";
    const { effectiveEr } = emCache.solveSingle(defaultLayer, 0.2);
    const delayPs = (distMm / (C0_MM_PER_NS / Math.sqrt(effectiveEr))) * 1000;
    return { lengthMm: distMm, delayPs };
  }

  // Build spatial trace graph for xs.net
  interface GraphNode {
    x: number;
    y: number;
    layer: string;
  }
  interface GraphEdge {
    to: number;
    lengthMm: number;
    delayPs: number;
  }

  const nodes: GraphNode[] = [];
  const adj: GraphEdge[][] = [];
  const MERGE_TOL_MM = 0.05;

  const getOrCreateNode = (x: number, y: number, layer: string): number => {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!;
      if (n.layer === layer && Math.hypot(n.x - x, n.y - y) <= MERGE_TOL_MM) {
        return i;
      }
    }
    const id = nodes.length;
    nodes.push({ x, y, layer });
    adj.push([]);
    return id;
  };

  const addUndirectedEdge = (u: number, v: number, lengthMm: number, delayPs: number): void => {
    if (u === v) return;
    adj[u]!.push({ to: v, lengthMm, delayPs });
    adj[v]!.push({ to: u, lengthMm, delayPs });
  };

  // Collect all intermediate junction candidates (vias + pads on this net) so segments passing through them split
  const junctionPoints: Array<{ x: number; y: number; layers: string[]; tol: number }> = [];
  const copperLayersSet = new Set<string>();
  for (const s of netSegs) copperLayersSet.add(s.layer);
  for (const a of netArcs) copperLayersSet.add(a.layer);
  const allCopperLayers = Array.from(copperLayersSet);

  for (const via of netVias) {
    const layers = via.layers.includes("*.Cu") || via.layers.length === 0 ? allCopperLayers : via.layers;
    junctionPoints.push({ x: via.at[0], y: via.at[1], layers, tol: Math.max(MERGE_TOL_MM, via.size * 0.5) });
  }
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (resolveNet(pad.netName, pad.netId) !== xs.net) continue;
      const layers = pad.layers.includes("*.Cu") ? allCopperLayers : pad.layers;
      const padReach = Math.max(MERGE_TOL_MM, Math.max(pad.size[0], pad.size[1]) * 0.6);
      junctionPoints.push({ x: pad.boardPos[0], y: pad.boardPos[1], layers, tol: padReach });
    }
  }

  for (const seg of netSegs) {
    const { effectiveEr } = emCache.solveSingle(seg.layer, seg.width);
    const vPropMmPerNs = C0_MM_PER_NS / Math.sqrt(effectiveEr);
    const dx = seg.end[0] - seg.start[0];
    const dy = seg.end[1] - seg.start[1];
    const segLen = Math.hypot(dx, dy);

    if (segLen <= 1e-9) {
      getOrCreateNode(seg.start[0], seg.start[1], seg.layer);
      continue;
    }

    // Find split points along segment
    const splits: Array<{ t: number; x: number; y: number }> = [
      { t: 0, x: seg.start[0], y: seg.start[1] },
      { t: 1, x: seg.end[0], y: seg.end[1] },
    ];
    for (const jp of junctionPoints) {
      if (!jp.layers.includes(seg.layer)) continue;
      const t = ((jp.x - seg.start[0]) * dx + (jp.y - seg.start[1]) * dy) / (segLen * segLen);
      if (t <= 1e-6 || t >= 1 - 1e-6) continue;
      const projX = seg.start[0] + t * dx;
      const projY = seg.start[1] + t * dy;
      if (Math.hypot(jp.x - projX, jp.y - projY) <= jp.tol) {
        splits.push({ t, x: projX, y: projY });
      }
    }
    splits.sort((a, b) => a.t - b.t);

    let prevNode = getOrCreateNode(splits[0]!.x, splits[0]!.y, seg.layer);
    for (let i = 1; i < splits.length; i++) {
      const cur = splits[i]!;
      const curNode = getOrCreateNode(cur.x, cur.y, seg.layer);
      const subLen = (cur.t - splits[i - 1]!.t) * segLen;
      const subDelay = (subLen / vPropMmPerNs) * 1000;
      addUndirectedEdge(prevNode, curNode, subLen, subDelay);
      prevNode = curNode;
    }
  }

  for (const arc of netArcs) {
    const len = arcLengthMm(arc);
    const { effectiveEr } = emCache.solveSingle(arc.layer, arc.width);
    const delayPs = (len / (C0_MM_PER_NS / Math.sqrt(effectiveEr))) * 1000;
    const u = getOrCreateNode(arc.start[0], arc.start[1], arc.layer);
    const v = getOrCreateNode(arc.end[0], arc.end[1], arc.layer);
    addUndirectedEdge(u, v, len, delayPs);
  }

  // Add zero-length layer transitions at vias
  for (const via of netVias) {
    const layers = via.layers.includes("*.Cu") || via.layers.length === 0 ? allCopperLayers : via.layers;
    const tol = Math.max(MERGE_TOL_MM, via.size * 0.5);
    const matchingNodes: number[] = [];
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!;
      if (layers.includes(n.layer) && Math.hypot(n.x - via.at[0], n.y - via.at[1]) <= tol) {
        matchingNodes.push(i);
      }
    }
    for (let i = 1; i < matchingNodes.length; i++) {
      addUndirectedEdge(matchingNodes[0]!, matchingNodes[i]!, 0, 0);
    }
  }

  // Add zero-length layer transitions & terminal anchor nodes for pads on xs.net
  const anchorPad = (pad: KiCadPad): number => {
    const anchorId = nodes.length;
    nodes.push({ x: pad.boardPos[0], y: pad.boardPos[1], layer: "__PAD__" });
    adj.push([]);
    const reach = Math.max(MERGE_TOL_MM, Math.max(pad.size[0], pad.size[1]) * 0.6);
    for (let i = 0; i < anchorId; i++) {
      const n = nodes[i]!;
      if (n.layer === "__PAD__") continue;
      if (padMatchesLayer(pad, n.layer) && Math.hypot(n.x - pad.boardPos[0], n.y - pad.boardPos[1]) <= reach) {
        addUndirectedEdge(anchorId, i, 0, 0);
      }
    }
    return anchorId;
  };

  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      if (resolveNet(pad.netName, pad.netId) !== xs.net) continue;
      if (pad === fromPad || pad === toPad) continue;
      // Multi-layer pads also bridge layers locally
      if (pad.layers.length > 1 || pad.layers.includes("*.Cu")) {
        const reach = Math.max(MERGE_TOL_MM, Math.max(pad.size[0], pad.size[1]) * 0.6);
        const matching: number[] = [];
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i]!;
          if (padMatchesLayer(pad, n.layer) && Math.hypot(n.x - pad.boardPos[0], n.y - pad.boardPos[1]) <= reach) {
            matching.push(i);
          }
        }
        for (let i = 1; i < matching.length; i++) {
          addUndirectedEdge(matching[0]!, matching[i]!, 0, 0);
        }
      }
    }
  }

  const startId = anchorPad(fromPad);
  const goalId = anchorPad(toPad);

  // Dijkstra shortest trace path from fromPad to toPad
  const dist = new Float64Array(nodes.length).fill(Infinity);
  const delayAt = new Float64Array(nodes.length).fill(0);
  const visited = new Uint8Array(nodes.length);
  dist[startId] = 0;

  for (let step = 0; step < nodes.length; step++) {
    let u = -1;
    let bestD = Infinity;
    for (let i = 0; i < nodes.length; i++) {
      if (!visited[i] && dist[i]! < bestD) {
        bestD = dist[i]!;
        u = i;
      }
    }
    if (u < 0 || u === goalId) break;
    visited[u] = 1;

    for (const edge of adj[u]!) {
      const nextLen = bestD + edge.lengthMm;
      if (nextLen < dist[edge.to]!) {
        dist[edge.to] = nextLen;
        delayAt[edge.to] = delayAt[u]! + edge.delayPs;
      }
    }
  }

  if (Number.isFinite(dist[goalId]!)) {
    return { lengthMm: dist[goalId]!, delayPs: delayAt[goalId]! };
  }

  return { lengthMm: fallback.lengthMm, delayPs: fallback.delayPs };
}

/**
 * Evaluates a `KiCadBoard` (or `.kicad_pcb` S-expression source) against a
 * `HighSpeedConstraintSet` covering single-ended Z0, differential pair skew
 * and coupled Zdiff, match groups, XSignal pin-to-pin delay/length, via limits,
 * and trace widths.
 */
export function evaluateHighSpeedConstraints(
  boardOrSource: KiCadBoard | string,
  constraints: HighSpeedConstraintSet,
): ConstraintAuditReport {
  const board = typeof boardOrSource === "string" ? parseKiCadBoard(boardOrSource) : boardOrSource;
  const emCache = new EmSolverCache(board);

  const netIdToName = new Map<number, string>();
  for (const n of board.nets) {
    if (n.name) netIdToName.set(n.id, n.name);
  }
  const resolveNet = (netName: string, netId: number): string => {
    if (netName) return netName;
    return netIdToName.get(netId) ?? "";
  };

  // Collect all candidate net names on board
  const boardNetSet = new Set<string>();
  const registerNet = (name: string): void => {
    if (name && name !== "__UNASSIGNED__") boardNetSet.add(name);
  };
  for (const n of board.nets) registerNet(n.name);
  for (const s of board.segments) registerNet(resolveNet(s.netName, s.netId));
  for (const a of board.arcs) registerNet(resolveNet(a.netName, a.netId));
  for (const v of board.vias) registerNet(resolveNet(v.netName, v.netId));
  for (const fp of board.footprints) {
    for (const p of fp.pads) registerNet(resolveNet(p.netName, p.netId));
  }

  const candidateNets = Array.from(boardNetSet);

  // Also ensure explicitly named constraint nets exist in metrics
  const allKnownNets = new Set<string>(candidateNets);
  for (const nc of constraints.netClasses ?? []) {
    for (const pat of nc.nets) {
      if (pat && !hasWildcard(pat)) allKnownNets.add(pat);
    }
  }
  for (const dp of constraints.diffPairs ?? []) {
    if (dp.netP) allKnownNets.add(dp.netP);
    if (dp.netN) allKnownNets.add(dp.netN);
  }
  for (const xs of constraints.xSignals ?? []) {
    if (xs.net) allKnownNets.add(xs.net);
  }
  for (const mg of constraints.matchGroups ?? []) {
    for (const pat of mg.nets) {
      if (pat && !hasWildcard(pat)) allKnownNets.add(pat);
    }
  }

  interface NetAccumulator {
    routedLengthMm: number;
    routedDelayPs: number;
    z0WeightedSum: number;
    minWidthMm: number;
    maxWidthMm: number;
    viaCount: number;
    traceCount: number;
    traces: TraceGeometryRecord[];
    padPositions: Array<[number, number]>;
  }

  const accMap = new Map<string, NetAccumulator>();
  const getAcc = (net: string): NetAccumulator => {
    let acc = accMap.get(net);
    if (!acc) {
      acc = {
        routedLengthMm: 0,
        routedDelayPs: 0,
        z0WeightedSum: 0,
        minWidthMm: Infinity,
        maxWidthMm: 0,
        viaCount: 0,
        traceCount: 0,
        traces: [],
        padPositions: [],
      };
      accMap.set(net, acc);
    }
    return acc;
  };

  for (const net of allKnownNets) {
    getAcc(net);
  }

  const recordTrace = (net: string, layer: string, widthMm: number, lengthMm: number): void => {
    if (!net || net === "__UNASSIGNED__") return;
    const acc = getAcc(net);
    const { z0Ohm, effectiveEr } = emCache.solveSingle(layer, widthMm);
    const delayPs = (lengthMm / (C0_MM_PER_NS / Math.sqrt(effectiveEr))) * 1000;
    acc.routedLengthMm += lengthMm;
    acc.routedDelayPs += delayPs;
    acc.z0WeightedSum += z0Ohm * lengthMm;
    acc.minWidthMm = Math.min(acc.minWidthMm, widthMm);
    acc.maxWidthMm = Math.max(acc.maxWidthMm, widthMm);
    acc.traceCount += 1;
    acc.traces.push({ layer, widthMm, lengthMm, z0Ohm, effectiveEr, delayPs });
  };

  for (const seg of board.segments) {
    const net = resolveNet(seg.netName, seg.netId);
    recordTrace(net, seg.layer, seg.width, segmentLengthMm(seg));
  }
  for (const arc of board.arcs) {
    const net = resolveNet(arc.netName, arc.netId);
    recordTrace(net, arc.layer, arc.width, arcLengthMm(arc));
  }
  for (const via of board.vias) {
    const net = resolveNet(via.netName, via.netId);
    if (!net || net === "__UNASSIGNED__") continue;
    getAcc(net).viaCount += 1;
  }
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      const net = resolveNet(pad.netName, pad.netId);
      if (!net || net === "__UNASSIGNED__") continue;
      getAcc(net).padPositions.push([pad.boardPos[0], pad.boardPos[1]]);
    }
  }

  const defaultEmForFallback = emCache.solveSingle("F.Cu", 0.2);
  const defaultVPropMmPerNs = C0_MM_PER_NS / Math.sqrt(defaultEmForFallback.effectiveEr);

  const netMetrics: Record<string, NetAuditMetrics> = {};
  for (const [net, acc] of accMap) {
    let lengthMm = acc.routedLengthMm;
    let delayPs = acc.routedDelayPs;
    let estimatedZ0Ohm: number | undefined;

    if (acc.traceCount > 0) {
      if (acc.routedLengthMm > 0) {
        estimatedZ0Ohm = acc.z0WeightedSum / acc.routedLengthMm;
      } else if (acc.traces[0]) {
        estimatedZ0Ohm = acc.traces[0].z0Ohm;
      }
    } else if (acc.padPositions.length >= 2) {
      lengthMm = manhattanMstLengthMm(acc.padPositions);
      delayPs = (lengthMm / defaultVPropMmPerNs) * 1000;
    }

    netMetrics[net] = {
      lengthMm,
      delayPs,
      viaCount: acc.viaCount,
      minWidthMm: Number.isFinite(acc.minWidthMm) ? acc.minWidthMm : 0,
      ...(estimatedZ0Ohm !== undefined ? { estimatedZ0Ohm } : {}),
    };
  }

  const violations: ConstraintViolation[] = [];

  // 1. NetClass constraints
  for (const nc of constraints.netClasses ?? []) {
    const matchedNets = resolveMatchingNets(nc.nets, candidateNets);
    for (const net of matchedNets) {
      const acc = accMap.get(net);
      const metrics = netMetrics[net];
      if (!acc || !metrics) continue;

      if (nc.targetZ0Ohm !== undefined && acc.traceCount > 0) {
        const tol = nc.z0TolOhm ?? Math.max(1, nc.targetZ0Ohm * 0.1);
        // Check worst-case trace Z0 deviation among routed traces on this net
        let worstZ0 = metrics.estimatedZ0Ohm ?? acc.traces[0]!.z0Ohm;
        let worstDev = Math.abs(worstZ0 - nc.targetZ0Ohm);
        for (const tr of acc.traces) {
          const dev = Math.abs(tr.z0Ohm - nc.targetZ0Ohm);
          if (dev > worstDev) {
            worstDev = dev;
            worstZ0 = tr.z0Ohm;
          }
        }
        if (worstDev > tol + 1e-9) {
          const lo = (nc.targetZ0Ohm - tol).toFixed(2);
          const hi = (nc.targetZ0Ohm + tol).toFixed(2);
          violations.push({
            rule: nc.name,
            severity: "error",
            category: "impedance",
            target: net,
            measured: worstZ0,
            limit: `${lo}..${hi} Ohm`,
            message: `Net '${net}' impedance ${worstZ0.toFixed(2)} Ohm is outside ${nc.targetZ0Ohm} ± ${tol.toFixed(2)} Ohm.`,
          });
        }
      }

      if (nc.minWidthMm !== undefined && acc.traceCount > 0 && metrics.minWidthMm < nc.minWidthMm - 1e-9) {
        violations.push({
          rule: nc.name,
          severity: "error",
          category: "width",
          target: net,
          measured: metrics.minWidthMm,
          limit: `>= ${nc.minWidthMm} mm`,
          message: `Net '${net}' minimum track width ${metrics.minWidthMm.toFixed(4)} mm is below limit ${nc.minWidthMm} mm.`,
        });
      }

      if (nc.maxWidthMm !== undefined && acc.traceCount > 0 && acc.maxWidthMm > nc.maxWidthMm + 1e-9) {
        violations.push({
          rule: nc.name,
          severity: "error",
          category: "width",
          target: net,
          measured: acc.maxWidthMm,
          limit: `<= ${nc.maxWidthMm} mm`,
          message: `Net '${net}' maximum track width ${acc.maxWidthMm.toFixed(4)} mm exceeds limit ${nc.maxWidthMm} mm.`,
        });
      }

      if (nc.maxViasPerNet !== undefined && metrics.viaCount > nc.maxViasPerNet) {
        violations.push({
          rule: nc.name,
          severity: "error",
          category: "via_count",
          target: net,
          measured: metrics.viaCount,
          limit: `<= ${nc.maxViasPerNet}`,
          message: `Net '${net}' has ${metrics.viaCount} via(s), exceeding maximum ${nc.maxViasPerNet}.`,
        });
      }

      if (nc.maxLengthMm !== undefined && metrics.lengthMm > nc.maxLengthMm + 1e-9) {
        violations.push({
          rule: nc.name,
          severity: "error",
          category: "length",
          target: net,
          measured: metrics.lengthMm,
          limit: `<= ${nc.maxLengthMm} mm`,
          message: `Net '${net}' length ${metrics.lengthMm.toFixed(3)} mm exceeds maximum ${nc.maxLengthMm} mm.`,
        });
      }
    }
  }

  // 2. Differential pair constraints
  const diffPairSummary: DiffPairAuditSummary[] = [];
  for (const dp of constraints.diffPairs ?? []) {
    const lengthPMm = netMetrics[dp.netP]?.lengthMm ?? 0;
    const lengthNMm = netMetrics[dp.netN]?.lengthMm ?? 0;
    const skewMm = Math.abs(lengthPMm - lengthNMm);
    let pairPassed = true;

    if (dp.maxSkewMm !== undefined && skewMm > dp.maxSkewMm + 1e-9) {
      pairPassed = false;
      violations.push({
        rule: dp.name,
        severity: "error",
        category: "diff_skew",
        target: `${dp.netP}/${dp.netN}`,
        measured: skewMm,
        limit: `<= ${dp.maxSkewMm} mm`,
        message: `Diff pair '${dp.name}' (${dp.netP}/${dp.netN}) skew ${skewMm.toFixed(4)} mm exceeds ${dp.maxSkewMm} mm.`,
      });
    }

    let zdiffOhm: number | undefined;
    const geom = estimateDiffPairGeometry(board, dp.netP, dp.netN, dp.gapMm, resolveNet);
    if (geom) {
      zdiffOhm = emCache.solveDiff(geom.layer, geom.widthPMm, geom.widthNMm, geom.gapMm);
      if (dp.targetZdiffOhm !== undefined) {
        const tol = dp.zdiffTolOhm ?? Math.max(2, dp.targetZdiffOhm * 0.1);
        if (Math.abs(zdiffOhm - dp.targetZdiffOhm) > tol + 1e-9) {
          pairPassed = false;
          const lo = (dp.targetZdiffOhm - tol).toFixed(2);
          const hi = (dp.targetZdiffOhm + tol).toFixed(2);
          violations.push({
            rule: dp.name,
            severity: "error",
            category: "diff_impedance",
            target: `${dp.netP}/${dp.netN}`,
            measured: zdiffOhm,
            limit: `${lo}..${hi} Ohm`,
            message: `Diff pair '${dp.name}' Zdiff ${zdiffOhm.toFixed(2)} Ohm is outside ${dp.targetZdiffOhm} ± ${tol.toFixed(2)} Ohm.`,
          });
        }
      }
    }

    diffPairSummary.push({
      name: dp.name,
      lengthPMm,
      lengthNMm,
      skewMm,
      ...(zdiffOhm !== undefined ? { zdiffOhm } : {}),
      passed: pairPassed,
    });
  }

  // 3. Match group constraints
  const matchGroupSummary: MatchGroupAuditSummary[] = [];
  for (const mg of constraints.matchGroups ?? []) {
    const matchedNets = resolveMatchingNets(mg.nets, candidateNets);
    let minMm = Infinity;
    let maxMm = -Infinity;
    for (const net of matchedNets) {
      const len = netMetrics[net]?.lengthMm ?? 0;
      if (len < minMm) minMm = len;
      if (len > maxMm) maxMm = len;
    }
    if (matchedNets.length === 0) {
      minMm = 0;
      maxMm = 0;
    }
    const deltaMm = maxMm - minMm;
    let groupPassed = true;

    if (deltaMm > mg.maxDeltaMm + 1e-9) {
      groupPassed = false;
      violations.push({
        rule: mg.name,
        severity: "error",
        category: "match_group",
        target: mg.name,
        measured: deltaMm,
        limit: `<= ${mg.maxDeltaMm} mm`,
        message: `Match group '${mg.name}' length delta ${deltaMm.toFixed(4)} mm (min ${minMm.toFixed(3)}, max ${maxMm.toFixed(3)}) exceeds ${mg.maxDeltaMm} mm.`,
      });
    }

    for (const net of matchedNets) {
      const len = netMetrics[net]?.lengthMm ?? 0;
      if (mg.minLengthMm !== undefined && len < mg.minLengthMm - 1e-9) {
        groupPassed = false;
        violations.push({
          rule: mg.name,
          severity: "error",
          category: "length",
          target: net,
          measured: len,
          limit: `>= ${mg.minLengthMm} mm`,
          message: `Match group '${mg.name}' net '${net}' length ${len.toFixed(3)} mm is below minimum ${mg.minLengthMm} mm.`,
        });
      }
      if (mg.maxLengthMm !== undefined && len > mg.maxLengthMm + 1e-9) {
        groupPassed = false;
        violations.push({
          rule: mg.name,
          severity: "error",
          category: "length",
          target: net,
          measured: len,
          limit: `<= ${mg.maxLengthMm} mm`,
          message: `Match group '${mg.name}' net '${net}' length ${len.toFixed(3)} mm exceeds maximum ${mg.maxLengthMm} mm.`,
        });
      }
    }

    matchGroupSummary.push({
      name: mg.name,
      minMm,
      maxMm,
      deltaMm,
      passed: groupPassed,
    });
  }

  // 4. XSignal pin-pair constraints
  for (const xs of constraints.xSignals ?? []) {
    const { lengthMm, delayPs } = computeXSignalPath(board, xs, emCache, netMetrics, resolveNet);

    if (xs.minDelayPs !== undefined && delayPs < xs.minDelayPs - 1e-9) {
      violations.push({
        rule: xs.id,
        severity: "error",
        category: "xsignal_delay",
        target: xs.net,
        measured: delayPs,
        limit: `>= ${xs.minDelayPs} ps`,
        message: `XSignal '${xs.id}' (${xs.net}) delay ${delayPs.toFixed(2)} ps is below minimum ${xs.minDelayPs} ps.`,
      });
    }
    if (xs.maxDelayPs !== undefined && delayPs > xs.maxDelayPs + 1e-9) {
      violations.push({
        rule: xs.id,
        severity: "error",
        category: "xsignal_delay",
        target: xs.net,
        measured: delayPs,
        limit: `<= ${xs.maxDelayPs} ps`,
        message: `XSignal '${xs.id}' (${xs.net}) delay ${delayPs.toFixed(2)} ps exceeds maximum ${xs.maxDelayPs} ps.`,
      });
    }
    if (xs.minLengthMm !== undefined && lengthMm < xs.minLengthMm - 1e-9) {
      violations.push({
        rule: xs.id,
        severity: "error",
        category: "length",
        target: xs.net,
        measured: lengthMm,
        limit: `>= ${xs.minLengthMm} mm`,
        message: `XSignal '${xs.id}' (${xs.net}) path length ${lengthMm.toFixed(3)} mm is below minimum ${xs.minLengthMm} mm.`,
      });
    }
    if (xs.maxLengthMm !== undefined && lengthMm > xs.maxLengthMm + 1e-9) {
      violations.push({
        rule: xs.id,
        severity: "error",
        category: "length",
        target: xs.net,
        measured: lengthMm,
        limit: `<= ${xs.maxLengthMm} mm`,
        message: `XSignal '${xs.id}' (${xs.net}) path length ${lengthMm.toFixed(3)} mm exceeds maximum ${xs.maxLengthMm} mm.`,
      });
    }
  }

  return {
    passed: violations.length === 0,
    violationCount: violations.length,
    violations,
    netMetrics,
    matchGroupSummary,
    diffPairSummary,
  };
}

/**
 * Converts a `HighSpeedConstraintSet` into `Partial<AutorouteOptions>` for
 * `@modelscript/cad`'s PathFinder autorouter (`autoroutePcbLayout` / `autorouteKiCadBoard`).
 */
export function constraintsToAutorouteOptions(constraints: HighSpeedConstraintSet): Partial<AutorouteOptions> {
  const opts: Partial<AutorouteOptions> = {};

  if (constraints.diffPairs && constraints.diffPairs.length > 0) {
    const diffPairs: DiffPairSpec[] = constraints.diffPairs.map((dp) => ({
      posNet: dp.netP,
      negNet: dp.netN,
      ...(dp.gapMm !== undefined ? { gapMm: dp.gapMm } : {}),
    }));
    opts.diffPairs = diffPairs;
  }

  let minTrackWidth: number | undefined;
  let minClearance: number | undefined;
  for (const nc of constraints.netClasses ?? []) {
    if (nc.minWidthMm !== undefined) {
      minTrackWidth = minTrackWidth === undefined ? nc.minWidthMm : Math.min(minTrackWidth, nc.minWidthMm);
    }
    if (nc.minClearanceMm !== undefined) {
      minClearance = minClearance === undefined ? nc.minClearanceMm : Math.min(minClearance, nc.minClearanceMm);
    }
  }
  if (minTrackWidth !== undefined) {
    opts.trackWidthMm = minTrackWidth;
  }
  if (minClearance !== undefined) {
    opts.clearanceMm = minClearance;
  }

  let tightestMatchDelta: number | undefined;
  for (const mg of constraints.matchGroups ?? []) {
    tightestMatchDelta = tightestMatchDelta === undefined ? mg.maxDeltaMm : Math.min(tightestMatchDelta, mg.maxDeltaMm);
  }
  for (const dp of constraints.diffPairs ?? []) {
    if (dp.maxSkewMm !== undefined) {
      tightestMatchDelta = tightestMatchDelta === undefined ? dp.maxSkewMm : Math.min(tightestMatchDelta, dp.maxSkewMm);
    }
  }
  if (tightestMatchDelta !== undefined) {
    opts.maxLengthMatchDeltaMm = tightestMatchDelta;
  }

  return opts;
}

/**
 * Converts a `HighSpeedConstraintSet` into a `CegisRepairSpec` (`KiCadFormalSpec`)
 * for `verifyKiCadBoardFormal` and `repairKiCadBoard`.
 */
export function constraintsToCegisSpec(constraints: HighSpeedConstraintSet): CegisRepairSpec {
  const spec: CegisRepairSpec = {};

  const primaryNetClass =
    constraints.netClasses?.find((nc) => nc.targetZ0Ohm !== undefined) ?? constraints.netClasses?.[0];
  if (primaryNetClass?.targetZ0Ohm !== undefined) {
    spec.targetZ0Ohm = primaryNetClass.targetZ0Ohm;
  }
  if (primaryNetClass?.z0TolOhm !== undefined) {
    spec.z0TolOhm = primaryNetClass.z0TolOhm;
  }

  const primaryDiffPair = constraints.diffPairs?.find((dp) => dp.targetZdiffOhm !== undefined);
  if (primaryDiffPair?.targetZdiffOhm !== undefined) {
    spec.diffZ0TargetOhm = primaryDiffPair.targetZdiffOhm;
  }

  let tightestSkew: number | undefined;
  for (const dp of constraints.diffPairs ?? []) {
    if (dp.maxSkewMm !== undefined) {
      tightestSkew = tightestSkew === undefined ? dp.maxSkewMm : Math.min(tightestSkew, dp.maxSkewMm);
    }
  }
  if (tightestSkew !== undefined) {
    spec.maxSkewMm = tightestSkew;
  }

  let hasAnyWildcard = false;
  const explicitNets = new Set<string>();
  for (const nc of constraints.netClasses ?? []) {
    for (const pat of nc.nets) {
      if (!pat) continue;
      if (hasWildcard(pat)) hasAnyWildcard = true;
      else explicitNets.add(pat);
    }
  }
  for (const dp of constraints.diffPairs ?? []) {
    if (dp.netP) explicitNets.add(dp.netP);
    if (dp.netN) explicitNets.add(dp.netN);
  }
  for (const xs of constraints.xSignals ?? []) {
    if (xs.net) explicitNets.add(xs.net);
  }
  for (const mg of constraints.matchGroups ?? []) {
    for (const pat of mg.nets) {
      if (!pat) continue;
      if (hasWildcard(pat)) hasAnyWildcard = true;
      else explicitNets.add(pat);
    }
  }

  if (!hasAnyWildcard && explicitNets.size > 0) {
    spec.targetNets = Array.from(explicitNets);
  }

  return spec;
}
