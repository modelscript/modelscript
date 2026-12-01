// SPDX-License-Identifier: AGPL-3.0-or-later

import { AIG_FALSE, AIG_TRUE, aigIsInverted, aigNodeId, type AigGraph, type AigLit } from "./aig.js";
import type { MappedGateCell, MappedGateNetlist, StdCellKind } from "./synthesize.js";

export interface ExtraRootBinding {
  targetCellId: string;
  pin: string;
  lit: AigLit;
}

export interface TechMapOptions {
  clockNet?: string | undefined;
  resetNet?: string | undefined;
  customMacros?: MappedGateNetlist["customMacros"] | undefined;
  preEmittedCells?: readonly MappedGateCell[] | undefined;
  extraRootBindings?: readonly ExtraRootBinding[] | undefined;
  enableHfns?: boolean | undefined;
  fanoutLimit?: number | undefined;
}

export interface SupergatePinBinding {
  readonly pin: string;
  readonly leafIdx: number;
}

export interface SupergateMatch {
  readonly cellType: StdCellKind;
  readonly arity: 0 | 1 | 2 | 3;
  readonly pinOrder: readonly SupergatePinBinding[];
  readonly invMask: number;
  readonly baseArea: number;
  readonly baseDelay: number;
  readonly needsInvPenalty: number;
}

/** Standard-cell areas in um^2 matching CLEANROOM_STDCELLS / Liberty defaults. */
const CELL_AREA_UM2: Record<StdCellKind, number> = {
  TIEHI: 0.448,
  TIELO: 0.448,
  INV_X1: 1.12,
  INV_X2: 1.568,
  BUF_X1: 1.568,
  BUF_X2: 2.24,
  BUF_X4: 3.584,
  NAND2_X1: 1.568,
  NOR2_X1: 1.568,
  AND2_X1: 2.016,
  OR2_X1: 2.016,
  NAND3_X1: 2.016,
  NOR3_X1: 2.016,
  AND3_X1: 2.464,
  OR3_X1: 2.464,
  XOR2_X1: 3.136,
  XNOR2_X1: 3.136,
  MUX2_X1: 3.136,
  AOI21_X1: 2.24,
  OAI21_X1: 2.24,
  DFF_X1: 5.376,
  DFFR_X1: 6.272,
  SRAM_1RW: 64.0,
  PLA_ROM: 96.0,
};

/** Nominal gate delays in ns (matching DEFAULT_CLEANROOM_LIBERTY max input->Y base arc). */
const CELL_DELAY_NS: Record<StdCellKind, number> = {
  TIEHI: 0.0,
  TIELO: 0.0,
  INV_X1: 0.045,
  INV_X2: 0.034,
  BUF_X1: 0.075,
  BUF_X2: 0.052,
  BUF_X4: 0.042,
  NAND2_X1: 0.068,
  NOR2_X1: 0.078,
  AND2_X1: 0.102,
  OR2_X1: 0.11,
  NAND3_X1: 0.084,
  NOR3_X1: 0.096,
  AND3_X1: 0.118,
  OR3_X1: 0.128,
  XOR2_X1: 0.15,
  XNOR2_X1: 0.152,
  MUX2_X1: 0.135,
  AOI21_X1: 0.088,
  OAI21_X1: 0.092,
  DFF_X1: 0.0,
  DFFR_X1: 0.0,
  SRAM_1RW: 0.0,
  PLA_ROM: 0.0,
};

const INV_X1_DELAY_PS = 45;
const INV_X1_AREA_MILLI = 1120;
const MAX_CUTS_PER_NODE = 6;
const MAX_NON_TRIVIAL_CUTS = 5;
const MAX_TEMPLATES_PER_TT = 8;
const DEFAULT_FANOUT_LIMIT = 24;
const HFNS_GROUP_SIZE = 12;

function toPs(delayNs: number): number {
  return Math.round(delayNs * 1000);
}

function toMilliUm2(areaUm2: number): number {
  return Math.round(areaUm2 * 1000);
}

function popcount3(mask: number): number {
  return (mask & 1) + ((mask >>> 1) & 1) + ((mask >>> 2) & 1);
}

function hasSupport0(tt: number): boolean {
  return (tt & 0x55) !== ((tt >>> 1) & 0x55);
}

function hasSupport1(tt: number): boolean {
  return (tt & 0x33) !== ((tt >>> 2) & 0x33);
}

function hasSupport2(tt: number): boolean {
  return (tt & 0x0f) !== ((tt >>> 4) & 0x0f);
}

const PERMS_3: readonly (readonly [number, number, number])[] = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
];

function eval2InputGate(cellType: StdCellKind, a: number, b: number): number {
  switch (cellType) {
    case "NAND2_X1":
      return (a & b) ^ 1;
    case "NOR2_X1":
      return (a | b) ^ 1;
    case "AND2_X1":
      return a & b;
    case "OR2_X1":
      return a | b;
    case "XOR2_X1":
      return a ^ b;
    case "XNOR2_X1":
      return a ^ b ^ 1;
    default:
      return 0;
  }
}

function eval3InputGate(cellType: StdCellKind, p0: number, p1: number, p2: number): number {
  switch (cellType) {
    case "NAND3_X1":
      return (p0 & p1 & p2) ^ 1;
    case "NOR3_X1":
      return (p0 | p1 | p2) ^ 1;
    case "AND3_X1":
      return p0 & p1 & p2;
    case "OR3_X1":
      return p0 | p1 | p2;
    case "MUX2_X1":
      // S=p0, A=p1, B=p2: S===0 ? A : B
      return p0 === 0 ? p1 : p2;
    case "AOI21_X1":
      // A1=p0, A2=p1, B=p2: !((A1 & A2) | B)
      return ((p0 & p1) | p2) ^ 1;
    case "OAI21_X1":
      // A1=p0, A2=p1, B=p2: !((A1 | A2) & B)
      return ((p0 | p1) & p2) ^ 1;
    default:
      return 0;
  }
}

function buildSupergateTable(): readonly (readonly SupergateMatch[])[] {
  const raw: SupergateMatch[][] = Array.from({ length: 256 }, () => []);

  // 0-input constants
  raw[0x00]!.push({
    cellType: "TIELO",
    arity: 0,
    pinOrder: [],
    invMask: 0,
    baseArea: CELL_AREA_UM2.TIELO,
    baseDelay: CELL_DELAY_NS.TIELO,
    needsInvPenalty: 0,
  });
  raw[0xff]!.push({
    cellType: "TIEHI",
    arity: 0,
    pinOrder: [],
    invMask: 0,
    baseArea: CELL_AREA_UM2.TIEHI,
    baseDelay: CELL_DELAY_NS.TIEHI,
    needsInvPenalty: 0,
  });

  // 1-input gates over x0 (0xAA)
  raw[0xaa]!.push({
    cellType: "BUF_X1",
    arity: 1,
    pinOrder: [{ pin: "A", leafIdx: 0 }],
    invMask: 0,
    baseArea: CELL_AREA_UM2.BUF_X1,
    baseDelay: CELL_DELAY_NS.BUF_X1,
    needsInvPenalty: 0,
  });
  raw[0x55]!.push({
    cellType: "INV_X1",
    arity: 1,
    pinOrder: [{ pin: "A", leafIdx: 0 }],
    invMask: 0,
    baseArea: CELL_AREA_UM2.INV_X1,
    baseDelay: CELL_DELAY_NS.INV_X1,
    needsInvPenalty: 0,
  });

  // 2-input symmetric gates over (x0, x1)
  const twoInputKinds: readonly StdCellKind[] = ["NAND2_X1", "NOR2_X1", "AND2_X1", "OR2_X1", "XOR2_X1", "XNOR2_X1"];
  for (const cellType of twoInputKinds) {
    for (let invMask = 0; invMask < 4; invMask++) {
      let tt = 0;
      for (let i = 0; i < 8; i++) {
        const a = ((i >>> 0) & 1) ^ ((invMask >>> 0) & 1);
        const b = ((i >>> 1) & 1) ^ ((invMask >>> 1) & 1);
        if (eval2InputGate(cellType, a, b) !== 0) {
          tt |= 1 << i;
        }
      }
      if (!hasSupport0(tt) || !hasSupport1(tt) || hasSupport2(tt)) continue;
      raw[tt]!.push({
        cellType,
        arity: 2,
        pinOrder: [
          { pin: "A", leafIdx: 0 },
          { pin: "B", leafIdx: 1 },
        ],
        invMask,
        baseArea: CELL_AREA_UM2[cellType],
        baseDelay: CELL_DELAY_NS[cellType],
        needsInvPenalty: popcount3(invMask),
      });
    }
  }

  // 3-input gates over (x0, x1, x2)
  const threeInputSpecs: readonly { cellType: StdCellKind; pins: readonly [string, string, string] }[] = [
    { cellType: "NAND3_X1", pins: ["A", "B", "C"] },
    { cellType: "NOR3_X1", pins: ["A", "B", "C"] },
    { cellType: "AND3_X1", pins: ["A", "B", "C"] },
    { cellType: "OR3_X1", pins: ["A", "B", "C"] },
    { cellType: "MUX2_X1", pins: ["S", "A", "B"] },
    { cellType: "AOI21_X1", pins: ["A1", "A2", "B"] },
    { cellType: "OAI21_X1", pins: ["A1", "A2", "B"] },
  ];
  for (const spec of threeInputSpecs) {
    for (const perm of PERMS_3) {
      for (let invMask = 0; invMask < 8; invMask++) {
        let tt = 0;
        for (let i = 0; i < 8; i++) {
          const p0 = ((i >>> perm[0]) & 1) ^ ((invMask >>> perm[0]) & 1);
          const p1 = ((i >>> perm[1]) & 1) ^ ((invMask >>> perm[1]) & 1);
          const p2 = ((i >>> perm[2]) & 1) ^ ((invMask >>> perm[2]) & 1);
          if (eval3InputGate(spec.cellType, p0, p1, p2) !== 0) {
            tt |= 1 << i;
          }
        }
        if (!hasSupport0(tt) || !hasSupport1(tt) || !hasSupport2(tt)) continue;
        raw[tt]!.push({
          cellType: spec.cellType,
          arity: 3,
          pinOrder: [
            { pin: spec.pins[0], leafIdx: perm[0] },
            { pin: spec.pins[1], leafIdx: perm[1] },
            { pin: spec.pins[2], leafIdx: perm[2] },
          ],
          invMask,
          baseArea: CELL_AREA_UM2[spec.cellType],
          baseDelay: CELL_DELAY_NS[spec.cellType],
          needsInvPenalty: popcount3(invMask),
        });
      }
    }
  }

  // Deduplicate per invMask and retain top non-dominated templates per truth table
  const table: SupergateMatch[][] = new Array(256);
  for (let tt = 0; tt < 256; tt++) {
    const candidates = raw[tt]!;
    if (candidates.length === 0) {
      table[tt] = [];
      continue;
    }

    candidates.sort((a, b) => {
      if (a.needsInvPenalty !== b.needsInvPenalty) return a.needsInvPenalty - b.needsInvPenalty;
      const dDiff = toPs(a.baseDelay) - toPs(b.baseDelay);
      if (dDiff !== 0) return dDiff;
      const aDiff = toMilliUm2(a.baseArea) - toMilliUm2(b.baseArea);
      if (aDiff !== 0) return aDiff;
      if (a.invMask !== b.invMask) return a.invMask - b.invMask;
      return a.cellType < b.cellType ? -1 : a.cellType > b.cellType ? 1 : 0;
    });

    // Keep best template per distinct invMask, pruning templates strictly dominated by invMask===0
    const bestZero = candidates.find((c) => c.invMask === 0);
    const seenInvMask = new Set<number>();
    const pruned: SupergateMatch[] = [];
    for (const cand of candidates) {
      if (seenInvMask.has(cand.invMask)) continue;
      if (
        bestZero &&
        cand.invMask !== 0 &&
        toPs(bestZero.baseDelay) <= toPs(cand.baseDelay) &&
        toMilliUm2(bestZero.baseArea) <= toMilliUm2(cand.baseArea)
      ) {
        continue;
      }
      seenInvMask.add(cand.invMask);
      pruned.push(cand);
      if (pruned.length >= MAX_TEMPLATES_PER_TT) break;
    }
    table[tt] = pruned;
  }

  return table;
}

export const SUPERGATE_TABLE: readonly (readonly SupergateMatch[])[] = buildSupergateTable();

interface CutEntry {
  readonly leaves: readonly number[];
  readonly tt: number;
  readonly isTrivial: boolean;
  readonly hasDirectMatch: boolean;
  readonly minDelayPs: number;
  readonly minAreaFlowMilli: number;
}

interface PhaseMatchPlan {
  readonly implementedPhase: "pos" | "neg";
  readonly leaves: readonly number[];
  readonly template: SupergateMatch;
  readonly delayPs: number;
  readonly areaFlowMilli: number;
}

interface NodeSelection {
  readonly needPos: boolean;
  readonly needNeg: boolean;
  /** Which phase is directly implemented by `primaryPlan` (`"pos"` -> drives `__n<id>`, `"neg"` -> drives `__n<id>_b`). */
  readonly primaryPhase: "pos" | "neg";
  readonly primaryPlan: PhaseMatchPlan;
  /** When both phases are required, the secondary phase is produced by inverting the primary output via INV_X1. */
  readonly invertForOther: boolean;
}

function mergeSortedLeaves(a: readonly number[], b: readonly number[]): number[] | null {
  const out: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const va = a[i]!;
    const vb = b[j]!;
    if (va === vb) {
      out.push(va);
      i++;
      j++;
    } else if (va < vb) {
      out.push(va);
      i++;
    } else {
      out.push(vb);
      j++;
    }
    if (out.length > 3) return null;
  }
  while (i < a.length) {
    out.push(a[i]!);
    i++;
    if (out.length > 3) return null;
  }
  while (j < b.length) {
    out.push(b[j]!);
    j++;
    if (out.length > 3) return null;
  }
  return out;
}

function indexInLeaves(leaves: readonly number[], id: number): number {
  for (let i = 0; i < leaves.length; i++) {
    if (leaves[i] === id) return i;
  }
  return -1;
}

function applyAndTt(
  ttL: number,
  leavesL: readonly number[],
  invL: boolean,
  ttR: number,
  leavesR: readonly number[],
  invR: boolean,
  mergedLeaves: readonly number[],
): number {
  const lenL = leavesL.length;
  const lenR = leavesR.length;
  const mapL0 = lenL > 0 ? indexInLeaves(mergedLeaves, leavesL[0]!) : 0;
  const mapL1 = lenL > 1 ? indexInLeaves(mergedLeaves, leavesL[1]!) : 0;
  const mapL2 = lenL > 2 ? indexInLeaves(mergedLeaves, leavesL[2]!) : 0;
  const mapR0 = lenR > 0 ? indexInLeaves(mergedLeaves, leavesR[0]!) : 0;
  const mapR1 = lenR > 1 ? indexInLeaves(mergedLeaves, leavesR[1]!) : 0;
  const mapR2 = lenR > 2 ? indexInLeaves(mergedLeaves, leavesR[2]!) : 0;
  const flipL = invL ? 1 : 0;
  const flipR = invR ? 1 : 0;

  let tt = 0;
  for (let i = 0; i < 8; i++) {
    let idxL = 0;
    if (lenL > 0) idxL |= (i >>> mapL0) & 1;
    if (lenL > 1) idxL |= ((i >>> mapL1) & 1) << 1;
    if (lenL > 2) idxL |= ((i >>> mapL2) & 1) << 2;

    let idxR = 0;
    if (lenR > 0) idxR |= (i >>> mapR0) & 1;
    if (lenR > 1) idxR |= ((i >>> mapR1) & 1) << 1;
    if (lenR > 2) idxR |= ((i >>> mapR2) & 1) << 2;

    const valL = ((ttL >>> idxL) & 1) ^ flipL;
    const valR = ((ttR >>> idxR) & 1) ^ flipR;
    if ((valL & valR) !== 0) {
      tt |= 1 << i;
    }
  }
  return tt;
}

function minimizeCutSupport(leaves: number[], tt: number): { leaves: number[]; tt: number } {
  const n = leaves.length;
  if (n === 0) {
    return { leaves, tt: (tt & 1) !== 0 ? 0xff : 0x00 };
  }
  const s0 = hasSupport0(tt);
  const s1 = n > 1 && hasSupport1(tt);
  const s2 = n > 2 && hasSupport2(tt);
  const keepCount = (s0 ? 1 : 0) + (s1 ? 1 : 0) + (s2 ? 1 : 0);
  if (keepCount === n) {
    return { leaves, tt };
  }
  if (keepCount === 0) {
    return { leaves: [], tt: (tt & 1) !== 0 ? 0xff : 0x00 };
  }
  const keptOldIdx: number[] = [];
  const nextLeaves: number[] = [];
  if (s0) {
    keptOldIdx.push(0);
    nextLeaves.push(leaves[0]!);
  }
  if (s1) {
    keptOldIdx.push(1);
    nextLeaves.push(leaves[1]!);
  }
  if (s2) {
    keptOldIdx.push(2);
    nextLeaves.push(leaves[2]!);
  }

  let nextTt = 0;
  for (let i = 0; i < 8; i++) {
    let oldIdx = 0;
    for (let k = 0; k < keptOldIdx.length; k++) {
      if (((i >>> k) & 1) !== 0) {
        oldIdx |= 1 << keptOldIdx[k]!;
      }
    }
    if (((tt >>> oldIdx) & 1) !== 0) {
      nextTt |= 1 << i;
    }
  }
  return { leaves: nextLeaves, tt: nextTt };
}

function compareLeavesLex(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) return a.length - b.length;
  for (let i = 0; i < a.length; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

function comparePlans(a: PhaseMatchPlan | undefined, b: PhaseMatchPlan): boolean {
  if (!a) return true;
  if (b.delayPs !== a.delayPs) return b.delayPs < a.delayPs;
  if (b.areaFlowMilli !== a.areaFlowMilli) return b.areaFlowMilli < a.areaFlowMilli;
  if (b.leaves.length !== a.leaves.length) return b.leaves.length < a.leaves.length;
  return compareLeavesLex(b.leaves, a.leaves) < 0;
}

function isBetterPlanCandidate(
  a: PhaseMatchPlan | undefined,
  bDelayPs: number,
  bAreaFlowMilli: number,
  bLeaves: readonly number[],
): boolean {
  if (!a) return true;
  if (bDelayPs !== a.delayPs) return bDelayPs < a.delayPs;
  if (bAreaFlowMilli !== a.areaFlowMilli) return bAreaFlowMilli < a.areaFlowMilli;
  if (bLeaves.length !== a.leaves.length) return bLeaves.length < a.leaves.length;
  return compareLeavesLex(bLeaves, a.leaves) < 0;
}

function sanitizeCellIdPart(name: string): string {
  return name.replace(/\[(\d+)\]/g, "_$1").replace(/[^A-Za-z0-9_]/g, "_");
}

function sortStringsLex(arr: string[]): string[] {
  return arr.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function computeNetlistDepth(inputs: readonly string[], cells: readonly MappedGateCell[]): number {
  const netDepth = new Map<string, number>();
  for (const inp of inputs) netDepth.set(inp, 0);
  for (const c of cells) {
    if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1" || c.cellType === "SRAM_1RW" || c.cellType === "PLA_ROM") {
      for (const qNet of Object.values(c.outputs)) {
        if (qNet) netDepth.set(qNet, 0);
      }
    }
  }
  let logicDepth = 0;
  for (const c of cells) {
    if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1" || c.cellType === "SRAM_1RW" || c.cellType === "PLA_ROM") {
      continue;
    }
    let maxIn = 0;
    for (const iNet of Object.values(c.inputs)) {
      const dIn = netDepth.get(iNet) ?? 0;
      if (dIn > maxIn) maxIn = dIn;
    }
    const d = maxIn + 1;
    if (d > logicDepth) logicDepth = d;
    for (const oNet of Object.values(c.outputs)) {
      if (oNet) netDepth.set(oNet, d);
    }
  }
  return logicDepth;
}

/**
 * Technology-maps an AIG into a CMOS standard-cell netlist using k <= 3 priority cuts,
 * precomputed 3-input supergate truth-table matching (with zero-cost bubble pushing),
 * multi-drive cell sizing, and optional high-fanout net buffering (HFNS).
 */
export function technologyMapAigWithCuts(
  moduleName: string,
  aig: AigGraph,
  options?: TechMapOptions,
): MappedGateNetlist {
  const extraBindings = options?.extraRootBindings;
  const extraRootLits = extraBindings && extraBindings.length > 0 ? extraBindings.map((b) => b.lit) : undefined;
  const sweep = aig.sweepAndLevelize(extraRootLits);
  const nodeCount = aig.nodes.length;

  const inputs: string[] = [];
  const outputs: string[] = [];
  const allNets = new Set<string>();

  for (const [piName, lit] of aig.primaryInputs) {
    const id = aigNodeId(lit);
    const node = aig.nodes[id];
    allNets.add(piName);
    if (node?.kind === "pi" && !node.isLatchQ) {
      inputs.push(piName);
    }
  }
  for (const out of aig.outputs) {
    outputs.push(out.name);
    allNets.add(out.name);
  }
  const primaryOutputSet = new Set<string>(outputs);

  // Count AIG structural fanout for area-flow estimation
  const aigFanout = new Int32Array(nodeCount);
  for (let i = 0; i < sweep.topoOrder.length; i++) {
    const id = sweep.topoOrder[i]!;
    const node = aig.nodes[id];
    if (node?.kind === "and") {
      const lId = node.left >>> 1;
      const rId = node.right >>> 1;
      aigFanout[lId] = (aigFanout[lId] ?? 0) + 1;
      aigFanout[rId] = (aigFanout[rId] ?? 0) + 1;
    }
  }
  for (const out of aig.outputs) {
    const oId = out.lit >>> 1;
    aigFanout[oId] = (aigFanout[oId] ?? 0) + 1;
  }
  for (const latch of aig.latches) {
    const dId = latch.dLit >>> 1;
    aigFanout[dId] = (aigFanout[dId] ?? 0) + 1;
  }
  if (extraBindings) {
    for (const b of extraBindings) {
      const bId = b.lit >>> 1;
      aigFanout[bId] = (aigFanout[bId] ?? 0) + 1;
    }
  }

  // Forward k <= 3 priority cut enumeration & supergate matching
  const cutsByNode: CutEntry[][] = Array.from({ length: nodeCount }, () => []);
  const bestPosDelayPs = new Int32Array(nodeCount);
  const bestNegDelayPs = new Int32Array(nodeCount);
  const bestPosAreaFlowMilli = new Int32Array(nodeCount);
  const bestNegAreaFlowMilli = new Int32Array(nodeCount);
  const bestPosPlan: Array<PhaseMatchPlan | undefined> = new Array(nodeCount);
  const bestNegPlan: Array<PhaseMatchPlan | undefined> = new Array(nodeCount);
  const bestDirectPosPlan: Array<PhaseMatchPlan | undefined> = new Array(nodeCount);
  const bestDirectNegPlan: Array<PhaseMatchPlan | undefined> = new Array(nodeCount);

  // Constant 0 (id = 0)
  cutsByNode[0] = [
    {
      leaves: [],
      tt: 0x00,
      isTrivial: true,
      hasDirectMatch: true,
      minDelayPs: 0,
      minAreaFlowMilli: 0,
    },
  ];

  let evalDelayPs = 0;
  let evalAreaFlowMilli = 0;
  const evalTemplateScalars = (leaves: readonly number[], tpl: SupergateMatch): void => {
    let maxInDelay = 0;
    let sumInArea = 0;
    const pinOrder = tpl.pinOrder;
    const invMask = tpl.invMask;
    for (let p = 0; p < pinOrder.length; p++) {
      const leafIdx = pinOrder[p]!.leafIdx;
      const leafId = leaves[leafIdx]!;
      const needInv = ((invMask >>> leafIdx) & 1) !== 0;
      const d = needInv ? bestNegDelayPs[leafId]! : bestPosDelayPs[leafId]!;
      const af = needInv ? bestNegAreaFlowMilli[leafId]! : bestPosAreaFlowMilli[leafId]!;
      if (d > maxInDelay) maxInDelay = d;
      const fo = aigFanout[leafId]!;
      sumInArea += Math.round(af / (fo > 1 ? fo : 1));
    }
    evalDelayPs = maxInDelay + toPs(tpl.baseDelay);
    evalAreaFlowMilli = toMilliUm2(tpl.baseArea) + sumInArea;
  };

  const seenL0 = new Int32Array(256);
  const seenL1 = new Int32Array(256);
  const seenL2 = new Int32Array(256);
  const seenL3 = new Int32Array(256);

  for (let ti = 0; ti < sweep.topoOrder.length; ti++) {
    const id = sweep.topoOrder[ti]!;
    const node = aig.nodes[id];
    if (!node) continue;

    if (node.kind === "pi") {
      bestPosDelayPs[id] = 0;
      bestNegDelayPs[id] = INV_X1_DELAY_PS;
      bestPosAreaFlowMilli[id] = 0;
      bestNegAreaFlowMilli[id] = INV_X1_AREA_MILLI;
      cutsByNode[id] = [
        {
          leaves: [id],
          tt: 0xaa,
          isTrivial: true,
          hasDirectMatch: true,
          minDelayPs: 0,
          minAreaFlowMilli: 0,
        },
      ];
      continue;
    }

    if (node.kind !== "and") continue;

    const leftId = node.left >>> 1;
    const leftInv = (node.left & 1) !== 0;
    const rightId = node.right >>> 1;
    const rightInv = (node.right & 1) !== 0;
    const leftCuts = cutsByNode[leftId]!;
    const rightCuts = cutsByNode[rightId]!;

    let seenCount = 0;
    const nonTrivialCuts: CutEntry[] = [];
    let nodePosBest: PhaseMatchPlan | undefined;
    let nodeNegBest: PhaseMatchPlan | undefined;
    let nodeDirectPosBest: PhaseMatchPlan | undefined;
    let nodeDirectNegBest: PhaseMatchPlan | undefined;

    for (let li = 0; li < leftCuts.length; li++) {
      const cL = leftCuts[li]!;
      for (let ri = 0; ri < rightCuts.length; ri++) {
        const cR = rightCuts[ri]!;
        const merged = mergeSortedLeaves(cL.leaves, cR.leaves);
        if (!merged) continue;

        const rawTt = applyAndTt(cL.tt, cL.leaves, leftInv, cR.tt, cR.leaves, rightInv, merged);
        const minCut = minimizeCutSupport(merged, rawTt);
        const lv = minCut.leaves;
        const l0 = lv[0] ?? -1;
        const l1 = lv[1] ?? -1;
        const l2 = lv[2] ?? -1;
        const l3 = lv[3] ?? -1;
        let isDup = false;
        for (let s = 0; s < seenCount; s++) {
          if (seenL0[s] === l0 && seenL1[s] === l1 && seenL2[s] === l2 && seenL3[s] === l3) {
            isDup = true;
            break;
          }
        }
        if (isDup) continue;
        if (seenCount < 256) {
          seenL0[seenCount] = l0;
          seenL1[seenCount] = l1;
          seenL2[seenCount] = l2;
          seenL3[seenCount] = l3;
          seenCount++;
        }

        const ttPos = minCut.tt;
        const ttNeg = ttPos ^ 0xff;
        const posTemplates = SUPERGATE_TABLE[ttPos]!;
        const negTemplates = SUPERGATE_TABLE[ttNeg]!;

        let posDirTpl: SupergateMatch | undefined;
        let posDirD = 0;
        let posDirA = 0;
        for (let k = 0; k < posTemplates.length; k++) {
          const tpl = posTemplates[k]!;
          evalTemplateScalars(lv, tpl);
          if (!posDirTpl || evalDelayPs < posDirD || (evalDelayPs === posDirD && evalAreaFlowMilli < posDirA)) {
            posDirTpl = tpl;
            posDirD = evalDelayPs;
            posDirA = evalAreaFlowMilli;
          }
        }

        let negDirTpl: SupergateMatch | undefined;
        let negDirD = 0;
        let negDirA = 0;
        for (let k = 0; k < negTemplates.length; k++) {
          const tpl = negTemplates[k]!;
          evalTemplateScalars(lv, tpl);
          if (!negDirTpl || evalDelayPs < negDirD || (evalDelayPs === negDirD && evalAreaFlowMilli < negDirA)) {
            negDirTpl = tpl;
            negDirD = evalDelayPs;
            negDirA = evalAreaFlowMilli;
          }
        }

        if (posDirTpl && isBetterPlanCandidate(nodeDirectPosBest, posDirD, posDirA, lv)) {
          nodeDirectPosBest = {
            implementedPhase: "pos",
            leaves: lv,
            template: posDirTpl,
            delayPs: posDirD,
            areaFlowMilli: posDirA,
          };
        }
        if (negDirTpl && isBetterPlanCandidate(nodeDirectNegBest, negDirD, negDirA, lv)) {
          nodeDirectNegBest = {
            implementedPhase: "neg",
            leaves: lv,
            template: negDirTpl,
            delayPs: negDirD,
            areaFlowMilli: negDirA,
          };
        }

        let cutPosPhase: "pos" | "neg" = "pos";
        let cutPosTpl: SupergateMatch | undefined = posDirTpl;
        let cutPosD = posDirD;
        let cutPosA = posDirA;
        if (negDirTpl) {
          const viaNegD = negDirD + INV_X1_DELAY_PS;
          const viaNegA = negDirA + INV_X1_AREA_MILLI;
          if (!cutPosTpl || viaNegD < cutPosD || (viaNegD === cutPosD && viaNegA < cutPosA)) {
            cutPosPhase = "neg";
            cutPosTpl = negDirTpl;
            cutPosD = viaNegD;
            cutPosA = viaNegA;
          }
        }

        let cutNegPhase: "pos" | "neg" = "neg";
        let cutNegTpl: SupergateMatch | undefined = negDirTpl;
        let cutNegD = negDirD;
        let cutNegA = negDirA;
        if (posDirTpl) {
          const viaPosD = posDirD + INV_X1_DELAY_PS;
          const viaPosA = posDirA + INV_X1_AREA_MILLI;
          if (!cutNegTpl || viaPosD < cutNegD || (viaPosD === cutNegD && viaPosA < cutNegA)) {
            cutNegPhase = "pos";
            cutNegTpl = posDirTpl;
            cutNegD = viaPosD;
            cutNegA = viaPosA;
          }
        }

        if (cutPosTpl && isBetterPlanCandidate(nodePosBest, cutPosD, cutPosA, lv)) {
          nodePosBest = {
            implementedPhase: cutPosPhase,
            leaves: lv,
            template: cutPosTpl,
            delayPs: cutPosD,
            areaFlowMilli: cutPosA,
          };
        }
        if (cutNegTpl && isBetterPlanCandidate(nodeNegBest, cutNegD, cutNegA, lv)) {
          nodeNegBest = {
            implementedPhase: cutNegPhase,
            leaves: lv,
            template: cutNegTpl,
            delayPs: cutNegD,
            areaFlowMilli: cutNegA,
          };
        }

        const hasDirectMatch = posTemplates.length > 0 || negTemplates.length > 0;
        let minDelayPs = 0x3fffffff;
        let minAreaFlowMilli = 0x3fffffff;
        if (cutPosTpl) {
          minDelayPs = cutPosD;
          minAreaFlowMilli = cutPosA;
        }
        if (cutNegTpl) {
          if (cutNegD < minDelayPs) {
            minDelayPs = cutNegD;
            minAreaFlowMilli = cutNegA;
          } else if (cutNegD === minDelayPs && cutNegA < minAreaFlowMilli) {
            minAreaFlowMilli = cutNegA;
          }
        }
        if (!hasDirectMatch) {
          // Estimate upper-bound delay for unmatchable reconvergent intermediate cuts
          let maxLeafD = 0;
          let sumLeafA = 0;
          for (let k = 0; k < minCut.leaves.length; k++) {
            const lid = minCut.leaves[k]!;
            const ld = bestPosDelayPs[lid]!;
            if (ld > maxLeafD) maxLeafD = ld;
            sumLeafA += bestPosAreaFlowMilli[lid]!;
          }
          minDelayPs = maxLeafD + 200;
          minAreaFlowMilli = sumLeafA + 3000;
        }

        nonTrivialCuts.push({
          leaves: minCut.leaves,
          tt: ttPos,
          isTrivial: false,
          hasDirectMatch,
          minDelayPs,
          minAreaFlowMilli,
        });
      }
    }

    nonTrivialCuts.sort((a, b) => {
      if (a.hasDirectMatch !== b.hasDirectMatch) return a.hasDirectMatch ? -1 : 1;
      if (a.minDelayPs !== b.minDelayPs) return a.minDelayPs - b.minDelayPs;
      if (a.minAreaFlowMilli !== b.minAreaFlowMilli) return a.minAreaFlowMilli - b.minAreaFlowMilli;
      return compareLeavesLex(a.leaves, b.leaves);
    });

    if (!nodePosBest || !nodeNegBest) {
      throw new Error(`k-cut techmap failed to find matchable cut for AIG node ${id}`);
    }

    bestPosPlan[id] = nodePosBest;
    bestNegPlan[id] = nodeNegBest;
    bestDirectPosPlan[id] = nodeDirectPosBest;
    bestDirectNegPlan[id] = nodeDirectNegBest;
    bestPosDelayPs[id] = nodePosBest.delayPs;
    bestNegDelayPs[id] = nodeNegBest.delayPs;
    bestPosAreaFlowMilli[id] = nodePosBest.areaFlowMilli;
    bestNegAreaFlowMilli[id] = nodeNegBest.areaFlowMilli;

    const trivialCut: CutEntry = {
      leaves: [id],
      tt: 0xaa,
      isTrivial: true,
      hasDirectMatch: true,
      minDelayPs: Math.min(nodePosBest.delayPs, nodeNegBest.delayPs),
      minAreaFlowMilli: Math.min(nodePosBest.areaFlowMilli, nodeNegBest.areaFlowMilli),
    };
    const kept: CutEntry[] = [trivialCut];
    for (let k = 0; k < nonTrivialCuts.length && kept.length < MAX_CUTS_PER_NODE; k++) {
      if (k >= MAX_NON_TRIVIAL_CUTS) break;
      kept.push(nonTrivialCuts[k]!);
    }
    cutsByNode[id] = kept;
  }

  // Backward demand propagation in reverse topological order
  const needPos = new Uint8Array(nodeCount);
  const needNeg = new Uint8Array(nodeCount);

  for (const latch of aig.latches) {
    const id = latch.dLit >>> 1;
    if (id > 0) {
      if ((latch.dLit & 1) !== 0) needNeg[id] = 1;
      else needPos[id] = 1;
    }
  }
  for (const out of aig.outputs) {
    const id = out.lit >>> 1;
    if (id > 0) {
      if ((out.lit & 1) !== 0) needNeg[id] = 1;
      else needPos[id] = 1;
    }
  }
  if (extraBindings) {
    for (const b of extraBindings) {
      const id = b.lit >>> 1;
      if (id > 0) {
        if ((b.lit & 1) !== 0) needNeg[id] = 1;
        else needPos[id] = 1;
      }
    }
  }

  const selections: Array<NodeSelection | undefined> = new Array(nodeCount);

  const markPlanLeafDemand = (plan: PhaseMatchPlan): void => {
    const { leaves, template } = plan;
    for (let p = 0; p < template.pinOrder.length; p++) {
      const leafIdx = template.pinOrder[p]!.leafIdx;
      const leafId = leaves[leafIdx]!;
      if (leafId === 0) continue;
      const needInv = ((template.invMask >>> leafIdx) & 1) !== 0;
      if (needInv) needNeg[leafId] = 1;
      else needPos[leafId] = 1;
    }
  };

  for (let ti = sweep.topoOrder.length - 1; ti >= 0; ti--) {
    const id = sweep.topoOrder[ti]!;
    const reqPos = needPos[id] === 1;
    const reqNeg = needNeg[id] === 1;
    if (!reqPos && !reqNeg) continue;

    const node = aig.nodes[id];
    if (node?.kind !== "and") continue;

    const posP = bestPosPlan[id]!;
    const negP = bestNegPlan[id]!;

    let primaryPhase: "pos" | "neg";
    let primaryPlan: PhaseMatchPlan;
    let invertForOther = false;

    if (reqPos && !reqNeg) {
      primaryPlan = posP;
      primaryPhase = posP.implementedPhase;
      invertForOther = primaryPhase !== "pos";
    } else if (!reqPos && reqNeg) {
      primaryPlan = negP;
      primaryPhase = negP.implementedPhase;
      invertForOther = primaryPhase !== "neg";
    } else {
      // Both phases needed: compare directPos + INV vs directNeg + INV
      const directPos = bestDirectPosPlan[id];
      const directNeg = bestDirectNegPlan[id];
      if (directPos && (!directNeg || comparePlans(directNeg, directPos))) {
        primaryPhase = "pos";
        primaryPlan = directPos;
      } else if (directNeg) {
        primaryPhase = "neg";
        primaryPlan = directNeg;
      } else {
        primaryPlan = posP;
        primaryPhase = posP.implementedPhase;
      }
      invertForOther = true;
    }

    selections[id] = {
      needPos: reqPos,
      needNeg: reqNeg,
      primaryPhase,
      primaryPlan,
      invertForOther,
    };
    markPlanLeafDemand(primaryPlan);
  }

  // Cone-anchored deterministic netlist emission
  const cells: MappedGateCell[] = [];
  const usedCellIds = new Set<string>();
  const sinkLocalCounters = new Map<string, number>();
  let activeSinkSanitized = "top";

  const allocCellId = (baseId: string): string => {
    if (!usedCellIds.has(baseId)) {
      usedCellIds.add(baseId);
      return baseId;
    }
    let suffix = 2;
    while (usedCellIds.has(`${baseId}__${suffix}`)) suffix++;
    const unique = `${baseId}__${suffix}`;
    usedCellIds.add(unique);
    return unique;
  };

  const nextConeCellId = (): string => {
    const idx = sinkLocalCounters.get(activeSinkSanitized) ?? 0;
    sinkLocalCounters.set(activeSinkSanitized, idx + 1);
    return allocCellId(`c__${activeSinkSanitized}__${idx}`);
  };

  // Emit pre-emitted cells first (e.g., inferred SRAM_1RW hard macros)
  const preEmittedById = new Map<string, MappedGateCell>();
  if (options?.preEmittedCells) {
    for (const rawCell of options.preEmittedCells) {
      const clonedInputs: Record<string, string> = { ...rawCell.inputs };
      const clonedOutputs: Record<string, string> = { ...rawCell.outputs };
      for (const net of Object.values(clonedInputs)) allNets.add(net);
      for (const net of Object.values(clonedOutputs)) allNets.add(net);
      const emittedCell: MappedGateCell = {
        id: allocCellId(rawCell.id),
        cellType: rawCell.cellType,
        ...(rawCell.macroName ? { macroName: rawCell.macroName } : {}),
        inputs: clonedInputs,
        outputs: clonedOutputs,
      };
      preEmittedById.set(rawCell.id, emittedCell);
      cells.push(emittedCell);
    }
  }

  let tieLoNet: string | undefined;
  let tieHiNet: string | undefined;

  const getTieLo = (): string => {
    if (!tieLoNet) {
      tieLoNet = "__const_0";
      allNets.add(tieLoNet);
      cells.push({ id: allocCellId("tie__const_0"), cellType: "TIELO", inputs: {}, outputs: { Y: tieLoNet } });
    }
    return tieLoNet;
  };

  const getTieHi = (): string => {
    if (!tieHiNet) {
      tieHiNet = "__const_1";
      allNets.add(tieHiNet);
      cells.push({ id: allocCellId("tie__const_1"), cellType: "TIEHI", inputs: {}, outputs: { Y: tieHiNet } });
    }
    return tieHiNet;
  };

  const posNetByNode = new Map<number, string>();
  const invNetByNode = new Map<number, string>();
  const emittedNodes = new Uint8Array(nodeCount);

  const resolveLitNet = (lit: AigLit): string => {
    if (lit === AIG_FALSE) return getTieLo();
    if (lit === AIG_TRUE) return getTieHi();
    const id = aigNodeId(lit);
    const inv = aigIsInverted(lit);
    const node = aig.nodes[id]!;

    if (node.kind === "pi") {
      if (!inv) return node.name;
      let invNet = invNetByNode.get(id);
      if (!invNet) {
        invNet = `${node.name}__n`;
        invNetByNode.set(id, invNet);
        allNets.add(invNet);
        cells.push({ id: nextConeCellId(), cellType: "INV_X1", inputs: { A: node.name }, outputs: { Y: invNet } });
      }
      return invNet;
    }

    if (node.kind === "and" && emittedNodes[id] === 0) {
      emittedNodes[id] = 1;
      const sel = selections[id];
      if (!sel) {
        throw new Error(`Missing cut selection for demanded AIG node ${id}`);
      }
      const { primaryPlan, primaryPhase, invertForOther } = sel;
      const { template, leaves } = primaryPlan;

      if (template.arity === 0) {
        const zeroIsTieHi = template.cellType === "TIEHI";
        const posN = zeroIsTieHi ? getTieHi() : getTieLo();
        const negN = zeroIsTieHi ? getTieLo() : getTieHi();
        posNetByNode.set(id, posN);
        invNetByNode.set(id, negN);
      } else {
        const cellInputs: Record<string, string> = {};
        for (let p = 0; p < template.pinOrder.length; p++) {
          const { pin, leafIdx } = template.pinOrder[p]!;
          const leafId = leaves[leafIdx]!;
          const needInv = ((template.invMask >>> leafIdx) & 1) !== 0;
          const leafLit = (leafId << 1) | (needInv ? 1 : 0);
          cellInputs[pin] = resolveLitNet(leafLit);
        }

        const primaryOutNet = primaryPhase === "pos" ? `__n${id}` : `__n${id}_b`;
        allNets.add(primaryOutNet);
        if (primaryPhase === "pos") posNetByNode.set(id, primaryOutNet);
        else invNetByNode.set(id, primaryOutNet);

        cells.push({
          id: nextConeCellId(),
          cellType: template.cellType,
          inputs: cellInputs,
          outputs: { Y: primaryOutNet },
        });

        if (invertForOther) {
          const otherIsPos = primaryPhase === "neg";
          const otherOutNet = otherIsPos ? `__n${id}` : `__n${id}_b`;
          allNets.add(otherOutNet);
          if (otherIsPos) posNetByNode.set(id, otherOutNet);
          else invNetByNode.set(id, otherOutNet);

          cells.push({
            id: nextConeCellId(),
            cellType: "INV_X1",
            inputs: { A: primaryOutNet },
            outputs: { Y: otherOutNet },
          });
        }
      }
    }

    const net = inv ? invNetByNode.get(id) : posNetByNode.get(id);
    if (!net) {
      throw new Error(`Missing ${inv ? "inverted" : "positive"} net for AIG node ${id}`);
    }
    return net;
  };

  // Map flip-flops
  for (const latch of aig.latches) {
    activeSinkSanitized = sanitizeCellIdPart(latch.name);
    const dNet = resolveLitNet(latch.dLit);
    let dWire = dNet;
    if (dNet === latch.name) {
      dWire = `${latch.name}__d`;
      allNets.add(dWire);
      cells.push({
        id: nextConeCellId(),
        cellType: "BUF_X1",
        inputs: { A: dNet },
        outputs: { Y: dWire },
      });
    }
    allNets.add(latch.name);
    allNets.add(latch.clockNet);
    const dffId = allocCellId(`dff__${activeSinkSanitized}`);
    if (latch.resetNet && latch.resetVal === 1) {
      allNets.add(latch.resetNet);
      const dBarNet = `${latch.name}__d_n`;
      const qBarNet = `${latch.name}__q_n`;
      allNets.add(dBarNet);
      allNets.add(qBarNet);
      cells.push({
        id: allocCellId(`inv_d__${activeSinkSanitized}`),
        cellType: "INV_X1",
        inputs: { A: dWire },
        outputs: { Y: dBarNet },
      });
      cells.push({
        id: dffId,
        cellType: "DFFR_X1",
        inputs: { D: dBarNet, CLK: latch.clockNet, RST: latch.resetNet },
        outputs: { Q: qBarNet },
      });
      cells.push({
        id: allocCellId(`inv_q__${activeSinkSanitized}`),
        cellType: "INV_X1",
        inputs: { A: qBarNet },
        outputs: { Y: latch.name },
      });
    } else if (latch.resetNet) {
      allNets.add(latch.resetNet);
      cells.push({
        id: dffId,
        cellType: "DFFR_X1",
        inputs: { D: dWire, CLK: latch.clockNet, RST: latch.resetNet },
        outputs: { Q: latch.name },
      });
    } else {
      cells.push({
        id: dffId,
        cellType: "DFF_X1",
        inputs: { D: dWire, CLK: latch.clockNet },
        outputs: { Q: latch.name },
      });
    }
  }

  // Map extra pin bindings for pre-emitted macros (e.g., inferred SRAM_1RW control/address/data inputs)
  if (extraBindings) {
    for (const b of extraBindings) {
      activeSinkSanitized = sanitizeCellIdPart(`${b.targetCellId}_${b.pin}`);
      const srcNet = resolveLitNet(b.lit);
      allNets.add(srcNet);
      const targetCell = preEmittedById.get(b.targetCellId);
      if (targetCell) {
        targetCell.inputs[b.pin] = srcNet;
      }
    }
  }

  // Map primary outputs with immutable BUF_X1 wrappers when srcNet !== out.name
  for (const out of aig.outputs) {
    activeSinkSanitized = sanitizeCellIdPart(out.name);
    const srcNet = resolveLitNet(out.lit);
    if (srcNet !== out.name) {
      cells.push({
        id: nextConeCellId(),
        cellType: "BUF_X1",
        inputs: { A: srcNet },
        outputs: { Y: out.name },
      });
    }
  }

  // Identify clock and reset nets excluded from resizing and HFNS
  const clockNets = new Set<string>();
  const resetNets = new Set<string>();
  if (options?.clockNet) clockNets.add(options.clockNet);
  if (options?.resetNet) resetNets.add(options.resetNet);
  for (const c of cells) {
    if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1" || c.cellType === "SRAM_1RW" || c.cellType === "PLA_ROM") {
      if (c.inputs["CLK"]) clockNets.add(c.inputs["CLK"]);
    }
    if (c.cellType === "DFFR_X1") {
      const rstPin = c.inputs["RST"] ?? c.inputs["R"];
      if (rstPin) resetNets.add(rstPin);
    }
  }

  // Count fanout across all cell input pins in deterministic order
  const countNetFanout = (): Map<string, number> => {
    const counts = new Map<string, number>();
    for (const c of cells) {
      const inKeys = sortStringsLex(Object.keys(c.inputs));
      for (const pin of inKeys) {
        const net = c.inputs[pin]!;
        counts.set(net, (counts.get(net) ?? 0) + 1);
      }
    }
    return counts;
  };

  // Multi-drive cell sizing pass (internal INV_X1 / BUF_X1 only, never primary outputs)
  const initialFanout = countNetFanout();
  for (const c of cells) {
    const outKeys = Object.keys(c.outputs);
    if (outKeys.length !== 1 || outKeys[0] !== "Y") continue;
    const outNet = c.outputs["Y"]!;
    if (primaryOutputSet.has(outNet) || clockNets.has(outNet) || resetNets.has(outNet)) continue;
    const fo = initialFanout.get(outNet) ?? 0;
    if (c.cellType === "INV_X1" && fo >= 6) {
      c.cellType = "INV_X2";
    } else if (c.cellType === "BUF_X1") {
      if (fo >= 14) c.cellType = "BUF_X4";
      else if (fo >= 6) c.cellType = "BUF_X2";
    }
  }

  // High-Fanout Net Synthesis (HFNS) buffering post-pass
  let finalCells = cells;
  if (options?.enableHfns !== false) {
    const fanoutLimit = Math.max(1, options?.fanoutLimit ?? DEFAULT_FANOUT_LIMIT);

    // Map every driven net to its combinational driver index (-1 for PIs and sequential boundaries)
    const netCombDriverIdx = new Map<string, number>();
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i]!;
      if (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1" || c.cellType === "SRAM_1RW" || c.cellType === "PLA_ROM")
        continue;
      for (const outNet of Object.values(c.outputs)) {
        if (outNet) netCombDriverIdx.set(outNet, i);
      }
    }

    const loadsByNet = new Map<string, Array<{ cellIdx: number; pin: string }>>();
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i]!;
      const inKeys = sortStringsLex(Object.keys(c.inputs));
      for (const pin of inKeys) {
        const net = c.inputs[pin]!;
        let list = loadsByNet.get(net);
        if (!list) {
          list = [];
          loadsByNet.set(net, list);
        }
        list.push({ cellIdx: i, pin });
      }
    }

    const hfnsCandidateNets = sortStringsLex(Array.from(loadsByNet.keys()));
    const insertAfter = new Map<number, MappedGateCell[]>();

    for (const net of hfnsCandidateNets) {
      if (clockNets.has(net) || resetNets.has(net)) continue;
      const allLoads = loadsByNet.get(net)!;
      if (allLoads.length <= fanoutLimit) continue;

      const driverIdx = netCombDriverIdx.get(net) ?? -1;
      const eligibleLoads = allLoads.filter((load) => {
        if (driverIdx < 0) return true;
        const sink = cells[load.cellIdx]!;
        const isSeq =
          sink.cellType === "DFF_X1" ||
          sink.cellType === "DFFR_X1" ||
          sink.cellType === "SRAM_1RW" ||
          sink.cellType === "PLA_ROM";
        return isSeq || load.cellIdx > driverIdx;
      });
      if (eligibleLoads.length <= fanoutLimit) continue;

      let bucket = insertAfter.get(driverIdx);
      if (!bucket) {
        bucket = [];
        insertAfter.set(driverIdx, bucket);
      }

      const sanitizedNet = sanitizeCellIdPart(net);
      const numGroups = Math.ceil(eligibleLoads.length / HFNS_GROUP_SIZE);
      for (let k = 0; k < numGroups; k++) {
        let bufNet = `__hfns_${k}__${net}`;
        if (allNets.has(bufNet)) {
          let extra = 2;
          while (allNets.has(`__hfns_${k}_${extra}__${net}`)) extra++;
          bufNet = `__hfns_${k}_${extra}__${net}`;
        }
        allNets.add(bufNet);

        const start = k * HFNS_GROUP_SIZE;
        const end = Math.min(eligibleLoads.length, start + HFNS_GROUP_SIZE);
        for (let idx = start; idx < end; idx++) {
          const load = eligibleLoads[idx]!;
          cells[load.cellIdx]!.inputs[load.pin] = bufNet;
        }

        bucket.push({
          id: allocCellId(`hfns__${sanitizedNet}__${k}`),
          cellType: "BUF_X4",
          inputs: { A: net },
          outputs: { Y: bufNet },
        });
      }
    }

    if (insertAfter.size > 0) {
      const rebuilt: MappedGateCell[] = [];
      const headBuffers = insertAfter.get(-1);
      if (headBuffers) rebuilt.push(...headBuffers);
      for (let i = 0; i < cells.length; i++) {
        rebuilt.push(cells[i]!);
        const after = insertAfter.get(i);
        if (after) rebuilt.push(...after);
      }
      finalCells = rebuilt;
    }
  }

  let cellAreaUm2 = 0;
  for (const c of finalCells) {
    if (c.macroName && options?.customMacros?.[c.macroName]) {
      cellAreaUm2 += options.customMacros[c.macroName]!.areaUm2;
    } else {
      cellAreaUm2 += CELL_AREA_UM2[c.cellType];
    }
  }

  const logicDepth = computeNetlistDepth(inputs, finalCells);
  const nets = sortStringsLex(Array.from(allNets));

  return {
    moduleName,
    inputs,
    outputs,
    clockNet: options?.clockNet,
    resetNet: options?.resetNet,
    cells: finalCells,
    nets,
    gateCount: finalCells.length,
    cellAreaUm2: Number(cellAreaUm2.toFixed(3)),
    logicDepth,
    ...(options?.customMacros ? { customMacros: options.customMacros } : {}),
  };
}
