// SPDX-License-Identifier: AGPL-3.0-or-later

import { CdclSatSolver, type LitId, type VarId } from "@modelscript/runtime";
import { AIG_FALSE, aigIsInverted, aigNodeId, type AigGraph, type AigLit } from "../synth/aig.js";
import type { MappedGateCell, MappedGateNetlist } from "../synth/synthesize.js";
import { FNV1A_OFFSET_32, FNV1A_PRIME_32 } from "../utils/hash.js";

export interface LecResult {
  equivalent: boolean;
  checkedOutputs: number;
  satQueries: number;
  counterexample?: Record<string, boolean> | undefined;
  summary: string;
}

export interface LecVerificationOptions {
  /** Optional cache of previously proven UNSAT cone hashes (`coneHash -> true`) to skip redundant SAT solves on ECO edits. */
  verifiedConeCache?: Map<string, boolean> | undefined;
  /** Optional cooperative cancellation callback polled during cone extraction and solving. */
  checkCancelled?: (() => void) | undefined;
}

function encodeCellsToSat(
  solver: CdclSatSolver,
  cells: readonly MappedGateCell[],
  sharedVars: Map<string, VarId>,
  allocVar: () => VarId,
  seedNets?: readonly string[],
): Map<string, VarId> {
  const netVar = new Map<string, VarId>(sharedVars);
  const getNetVar = (name: string): VarId => {
    let v = netVar.get(name);
    if (v === undefined) {
      v = allocVar();
      netVar.set(name, v);
    }
    return v;
  };

  if (seedNets) {
    for (const n of seedNets) getNetVar(n);
  }

  for (const cell of cells) {
    const yName = cell.outputs["Y"] ?? cell.outputs["Q"];
    if (!yName) continue;
    const y = getNetVar(yName);

    switch (cell.cellType) {
      case "TIELO":
        solver.addClause([-y]);
        break;
      case "TIEHI":
        solver.addClause([y]);
        break;
      case "BUF_X1":
      case "BUF_X2":
      case "BUF_X4": {
        const a = getNetVar(cell.inputs["A"]!);
        solver.addClause([-a, y]);
        solver.addClause([a, -y]);
        break;
      }
      case "INV_X1":
      case "INV_X2": {
        const a = getNetVar(cell.inputs["A"]!);
        solver.addClause([-a, -y]);
        solver.addClause([a, y]);
        break;
      }
      case "AND2_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([-y, a]);
        solver.addClause([-y, b]);
        solver.addClause([y, -a, -b]);
        break;
      }
      case "NAND2_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([y, a]);
        solver.addClause([y, b]);
        solver.addClause([-y, -a, -b]);
        break;
      }
      case "OR2_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([-a, y]);
        solver.addClause([-b, y]);
        solver.addClause([-y, a, b]);
        break;
      }
      case "NOR2_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([-a, -y]);
        solver.addClause([-b, -y]);
        solver.addClause([y, a, b]);
        break;
      }
      case "XOR2_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([-a, -b, -y]);
        solver.addClause([a, b, -y]);
        solver.addClause([-a, b, y]);
        solver.addClause([a, -b, y]);
        break;
      }
      case "XNOR2_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([a, -b, -y]);
        solver.addClause([-a, b, -y]);
        solver.addClause([a, b, y]);
        solver.addClause([-a, -b, y]);
        break;
      }
      case "AND3_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        const c = getNetVar(cell.inputs["C"]!);
        solver.addClause([-a, -b, -c, y]);
        solver.addClause([a, -y]);
        solver.addClause([b, -y]);
        solver.addClause([c, -y]);
        break;
      }
      case "NAND3_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        const c = getNetVar(cell.inputs["C"]!);
        solver.addClause([-a, -b, -c, -y]);
        solver.addClause([a, y]);
        solver.addClause([b, y]);
        solver.addClause([c, y]);
        break;
      }
      case "OR3_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        const c = getNetVar(cell.inputs["C"]!);
        solver.addClause([a, b, c, -y]);
        solver.addClause([-a, y]);
        solver.addClause([-b, y]);
        solver.addClause([-c, y]);
        break;
      }
      case "NOR3_X1": {
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        const c = getNetVar(cell.inputs["C"]!);
        solver.addClause([a, b, c, y]);
        solver.addClause([-a, -y]);
        solver.addClause([-b, -y]);
        solver.addClause([-c, -y]);
        break;
      }
      case "MUX2_X1": {
        const s = getNetVar(cell.inputs["S"]!);
        const a = getNetVar(cell.inputs["A"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([-s, -b, y]);
        solver.addClause([-s, b, -y]);
        solver.addClause([s, -a, y]);
        solver.addClause([s, a, -y]);
        break;
      }
      case "AOI21_X1": {
        const a1 = getNetVar(cell.inputs["A1"]!);
        const a2 = getNetVar(cell.inputs["A2"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([-b, -y]);
        solver.addClause([-a1, -a2, -y]);
        solver.addClause([b, a1, y]);
        solver.addClause([b, a2, y]);
        break;
      }
      case "OAI21_X1": {
        const a1 = getNetVar(cell.inputs["A1"]!);
        const a2 = getNetVar(cell.inputs["A2"]!);
        const b = getNetVar(cell.inputs["B"]!);
        solver.addClause([b, y]);
        solver.addClause([a1, a2, y]);
        solver.addClause([-b, -a1, -y]);
        solver.addClause([-b, -a2, -y]);
        break;
      }
      case "DFF_X1":
      case "DFFR_X1":
      case "SRAM_1RW":
      case "PLA_ROM":
        // Sequential boundary outputs (Q / RDATA[*] / OUT[*]) are shared pseudo-inputs
        break;
    }
  }

  return netVar;
}

function parseCutpointNet(net: string, boundaryNets: ReadonlySet<string>): number {
  if (boundaryNets.has(net) || net.length <= 3) return 0;
  if (net.charCodeAt(0) !== 95 || net.charCodeAt(1) !== 95 || net.charCodeAt(2) !== 110) return 0;
  const len = net.length;
  const isNeg = len > 5 && net.charCodeAt(len - 2) === 95 && net.charCodeAt(len - 1) === 98;
  const digitEnd = isNeg ? len - 2 : len;
  if (digitEnd <= 3) return 0;
  for (let i = 3; i < digitEnd; i++) {
    const ch = net.charCodeAt(i);
    if (ch < 48 || ch > 57) return 0;
  }
  const id = Number(net.slice(3, digitEnd));
  if (id <= 0) return 0;
  return isNeg ? -id : id;
}

function extractAigCone(
  aig: AigGraph,
  rootLit: AigLit,
  checkCancelled?: (() => void) | undefined,
  stopCutIds?: ReadonlySet<number> | undefined,
): number[] {
  const rootId = aigNodeId(rootLit);
  const visited = new Set<number>();
  const coneAigIds: number[] = [];
  const stack: Array<{ id: number; stage: 0 | 1 }> = [{ id: rootId, stage: 0 }];
  let steps = 0;

  while (stack.length > 0) {
    if ((++steps & 1023) === 0) checkCancelled?.();
    const top = stack[stack.length - 1]!;
    if (top.stage === 0) {
      if (visited.has(top.id)) {
        stack.pop();
        continue;
      }
      visited.add(top.id);
      top.stage = 1;
      const isCutpoint = stopCutIds !== undefined && stopCutIds.has(top.id);
      if (!isCutpoint) {
        const node = aig.nodes[top.id];
        if (node?.kind === "and") {
          const rightId = aigNodeId(node.right);
          const leftId = aigNodeId(node.left);
          if (!visited.has(rightId)) stack.push({ id: rightId, stage: 0 });
          if (!visited.has(leftId)) stack.push({ id: leftId, stage: 0 });
        }
      }
    } else {
      stack.pop();
      coneAigIds.push(top.id);
    }
  }

  return coneAigIds;
}

function extractMappedCone(
  rootNet: string,
  netToDriverCell: ReadonlyMap<string, MappedGateCell>,
  boundaryNets: ReadonlySet<string>,
  checkCancelled?: (() => void) | undefined,
  provenCutpoints?: Uint8Array | undefined,
  selfCutId = -1,
): { cells: MappedGateCell[]; usedCutIds: Set<number> } {
  const visitedNets = new Set<string>();
  const coneCells: MappedGateCell[] = [];
  const usedCutIds = new Set<number>();
  const stack: Array<{ net: string; stage: 0 | 1; cell?: MappedGateCell | undefined }> = [{ net: rootNet, stage: 0 }];
  let steps = 0;

  while (stack.length > 0) {
    if ((++steps & 1023) === 0) checkCancelled?.();
    const top = stack[stack.length - 1]!;
    if (top.stage === 0) {
      if (visitedNets.has(top.net)) {
        stack.pop();
        continue;
      }
      visitedNets.add(top.net);
      if (boundaryNets.has(top.net)) {
        stack.pop();
        continue;
      }
      if (provenCutpoints !== undefined) {
        const parsed = parseCutpointNet(top.net, boundaryNets);
        if (parsed !== 0) {
          const cutId = parsed > 0 ? parsed : -parsed;
          const reqBit = parsed > 0 ? 1 : 2;
          if (cutId !== selfCutId && cutId < provenCutpoints.length && (provenCutpoints[cutId]! & reqBit) !== 0) {
            usedCutIds.add(cutId);
            stack.pop();
            continue;
          }
        }
      }
      const cell = netToDriverCell.get(top.net);
      if (!cell) {
        stack.pop();
        continue;
      }
      top.stage = 1;
      top.cell = cell;
      const inKeys = Object.keys(cell.inputs).sort();
      for (let i = inKeys.length - 1; i >= 0; i--) {
        const inNet = cell.inputs[inKeys[i]!]!;
        if (!visitedNets.has(inNet)) {
          stack.push({ net: inNet, stage: 0 });
        }
      }
    } else {
      stack.pop();
      if (top.cell) coneCells.push(top.cell);
    }
  }

  return { cells: coneCells, usedCutIds };
}

class ConeHasher {
  private readonly aig: AigGraph;
  private readonly checkCancelled: (() => void) | undefined;
  private readonly netToId = new Map<string, number>();
  private readonly isBoundary: Uint8Array;
  private readonly netH1: Int32Array;
  private readonly netH2: Int32Array;
  private readonly driverCellByNet: Int32Array;
  private readonly cellTypeH1: Int32Array;
  private readonly cellTypeH2: Int32Array;
  private readonly cellInOff: Int32Array;
  private readonly cellInLen: Int32Array;
  private readonly cellOutOff: Int32Array;
  private readonly cellOutLen: Int32Array;
  private readonly inPinH1Slab: Int32Array;
  private readonly inPinH2Slab: Int32Array;
  private readonly inNetsSlab: Int32Array;
  private readonly outPinH1Slab: Int32Array;
  private readonly outPinH2Slab: Int32Array;
  private readonly outNetsSlab: Int32Array;
  private readonly aigPiH1: Int32Array;
  private readonly aigPiH2: Int32Array;
  private readonly aigPiHashed: Uint8Array;

  private readonly aigVisitStamp: Int32Array;
  private readonly localAigIdx: Int32Array;
  private readonly aigStackId: Int32Array;
  private readonly aigStackStage: Uint8Array;
  private readonly coneAigBuf: Int32Array;
  private readonly aigState: Uint8Array;
  private readonly aigMerkleH1: Int32Array;
  private readonly aigMerkleH2: Int32Array;

  private readonly netNames: string[];
  private readonly netNameHashed: Uint8Array;
  private readonly netState: Uint8Array;
  private readonly netMerkleH1: Int32Array;
  private readonly netMerkleH2: Int32Array;
  private readonly netVisitStamp: Int32Array;
  private readonly netAssignStamp: Int32Array;
  private readonly localNetIdx: Int32Array;
  private readonly netStackId: Int32Array;
  private readonly netStackStage: Uint8Array;
  private readonly netStackCell: Int32Array;
  private readonly coneCellBuf: Int32Array;

  private gen = 0;

  constructor(
    aig: AigGraph,
    netlist: MappedGateNetlist,
    boundaryNets: ReadonlySet<string>,
    checks: readonly LecMiterTarget[],
    checkCancelled?: (() => void) | undefined,
  ) {
    this.aig = aig;
    this.checkCancelled = checkCancelled;

    const netNames: string[] = [];
    const internNet = (name: string): number => {
      let id = this.netToId.get(name);
      if (id === undefined) {
        id = this.netToId.size;
        this.netToId.set(name, id);
        netNames.push(name);
      }
      return id;
    };

    for (const b of boundaryNets) internNet(b);
    for (const n of netlist.nets) internNet(n);
    for (const chk of checks) internNet(chk.implNet);

    const combRaw: MappedGateCell[] = [];
    let totalInPins = 0;
    let totalOutPins = 0;
    for (let i = 0; i < netlist.cells.length; i++) {
      const cell = netlist.cells[i]!;
      if (cell.cellType === "DFF_X1" || cell.cellType === "DFFR_X1") continue;
      combRaw.push(cell);
      for (const pk in cell.inputs) {
        internNet(cell.inputs[pk]!);
        totalInPins++;
      }
      for (const pk in cell.outputs) {
        internNet(cell.outputs[pk]!);
        totalOutPins++;
      }
    }

    const numNets = this.netToId.size;
    this.netNames = netNames;
    this.isBoundary = new Uint8Array(numNets);
    this.netH1 = new Int32Array(numNets);
    this.netH2 = new Int32Array(numNets);
    this.netNameHashed = new Uint8Array(numNets);
    this.netState = new Uint8Array(numNets);
    this.netMerkleH1 = new Int32Array(numNets);
    this.netMerkleH2 = new Int32Array(numNets);
    this.driverCellByNet = new Int32Array(numNets).fill(-1);

    for (const b of boundaryNets) {
      const id = this.netToId.get(b);
      if (id !== undefined) {
        this.isBoundary[id] = 1;
        const [h1, h2] = hashStringPair(b);
        this.netH1[id] = h1;
        this.netH2[id] = h2;
        this.netNameHashed[id] = 1;
      }
    }

    const pinCache = new Map<string, [number, number]>();
    const hashPinCached = (s: string): [number, number] => {
      let pair = pinCache.get(s);
      if (!pair) {
        pair = hashStringPair(s);
        pinCache.set(s, pair);
      }
      return pair;
    };

    const numComb = combRaw.length;
    this.cellTypeH1 = new Int32Array(numComb);
    this.cellTypeH2 = new Int32Array(numComb);
    this.cellInOff = new Int32Array(numComb);
    this.cellInLen = new Int32Array(numComb);
    this.cellOutOff = new Int32Array(numComb);
    this.cellOutLen = new Int32Array(numComb);
    this.inPinH1Slab = new Int32Array(totalInPins);
    this.inPinH2Slab = new Int32Array(totalInPins);
    this.inNetsSlab = new Int32Array(totalInPins);
    this.outPinH1Slab = new Int32Array(totalOutPins);
    this.outPinH2Slab = new Int32Array(totalOutPins);
    this.outNetsSlab = new Int32Array(totalOutPins);

    const [yH1, yH2] = hashPinCached("Y");
    const [aH1, aH2] = hashPinCached("A");
    const [bH1, bH2] = hashPinCached("B");
    const [cH1, cH2] = hashPinCached("C");
    const [sH1, sH2] = hashPinCached("S");
    const [a1H1, a1H2] = hashPinCached("A1");
    const [a2H1, a2H2] = hashPinCached("A2");

    let inCursor = 0;
    let outCursor = 0;
    for (let cIdx = 0; cIdx < numComb; cIdx++) {
      const cell = combRaw[cIdx]!;
      const [typeH1, typeH2] = hashPinCached(cell.cellType);
      this.cellTypeH1[cIdx] = typeH1;
      this.cellTypeH2[cIdx] = typeH2;
      this.cellInOff[cIdx] = inCursor;
      this.cellOutOff[cIdx] = outCursor;

      const ins = cell.inputs;
      let inCount = 0;
      for (const _k in ins) inCount++;
      this.cellInLen[cIdx] = inCount;

      const netA = ins["A"];
      const netB = ins["B"];
      const netC = ins["C"];
      const netS = ins["S"];
      const netA1 = ins["A1"];
      const netA2 = ins["A2"];
      if (inCount === 0) {
        // TIELO / TIEHI
      } else if (inCount === 1 && netA !== undefined) {
        this.inPinH1Slab[inCursor] = aH1;
        this.inPinH2Slab[inCursor] = aH2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netA)!;
      } else if (inCount === 2 && netA !== undefined && netB !== undefined) {
        this.inPinH1Slab[inCursor] = aH1;
        this.inPinH2Slab[inCursor] = aH2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netA)!;
        this.inPinH1Slab[inCursor] = bH1;
        this.inPinH2Slab[inCursor] = bH2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netB)!;
      } else if (inCount === 3 && netA !== undefined && netB !== undefined && netC !== undefined) {
        this.inPinH1Slab[inCursor] = aH1;
        this.inPinH2Slab[inCursor] = aH2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netA)!;
        this.inPinH1Slab[inCursor] = bH1;
        this.inPinH2Slab[inCursor] = bH2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netB)!;
        this.inPinH1Slab[inCursor] = cH1;
        this.inPinH2Slab[inCursor] = cH2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netC)!;
      } else if (inCount === 3 && netA !== undefined && netB !== undefined && netS !== undefined) {
        this.inPinH1Slab[inCursor] = aH1;
        this.inPinH2Slab[inCursor] = aH2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netA)!;
        this.inPinH1Slab[inCursor] = bH1;
        this.inPinH2Slab[inCursor] = bH2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netB)!;
        this.inPinH1Slab[inCursor] = sH1;
        this.inPinH2Slab[inCursor] = sH2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netS)!;
      } else if (inCount === 3 && netA1 !== undefined && netA2 !== undefined && netB !== undefined) {
        this.inPinH1Slab[inCursor] = a1H1;
        this.inPinH2Slab[inCursor] = a1H2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netA1)!;
        this.inPinH1Slab[inCursor] = a2H1;
        this.inPinH2Slab[inCursor] = a2H2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netA2)!;
        this.inPinH1Slab[inCursor] = bH1;
        this.inPinH2Slab[inCursor] = bH2;
        this.inNetsSlab[inCursor++] = this.netToId.get(netB)!;
      } else {
        const inKeys = Object.keys(ins).sort();
        for (let i = 0; i < inKeys.length; i++) {
          const k = inKeys[i]!;
          const [ph1, ph2] = hashPinCached(k);
          this.inPinH1Slab[inCursor] = ph1;
          this.inPinH2Slab[inCursor] = ph2;
          this.inNetsSlab[inCursor++] = this.netToId.get(ins[k]!)!;
        }
      }

      const outs = cell.outputs;
      let outCount = 0;
      for (const _k in outs) outCount++;
      this.cellOutLen[cIdx] = outCount;
      const outY = outs["Y"];
      if (outCount === 1 && outY !== undefined) {
        const nid = this.netToId.get(outY)!;
        this.outPinH1Slab[outCursor] = yH1;
        this.outPinH2Slab[outCursor] = yH2;
        this.outNetsSlab[outCursor++] = nid;
        this.driverCellByNet[nid] = cIdx;
      } else {
        const outKeys = Object.keys(outs).sort();
        for (let i = 0; i < outKeys.length; i++) {
          const k = outKeys[i]!;
          const [ph1, ph2] = hashPinCached(k);
          const nid = this.netToId.get(outs[k]!)!;
          this.outPinH1Slab[outCursor] = ph1;
          this.outPinH2Slab[outCursor] = ph2;
          this.outNetsSlab[outCursor++] = nid;
          this.driverCellByNet[nid] = cIdx;
        }
      }
    }

    const aigLen = Math.max(1, aig.nodes.length);
    this.aigPiH1 = new Int32Array(aigLen);
    this.aigPiH2 = new Int32Array(aigLen);
    this.aigPiHashed = new Uint8Array(aigLen);
    this.aigVisitStamp = new Int32Array(aigLen);
    this.localAigIdx = new Int32Array(aigLen);
    this.aigStackId = new Int32Array(aigLen * 2 + 8);
    this.aigStackStage = new Uint8Array(aigLen * 2 + 8);
    this.coneAigBuf = new Int32Array(aigLen);
    this.aigState = new Uint8Array(aigLen);
    this.aigMerkleH1 = new Int32Array(aigLen);
    this.aigMerkleH2 = new Int32Array(aigLen);

    const netStackCap = Math.max(numNets * 2 + 8, totalInPins + numNets + 16);
    this.netVisitStamp = new Int32Array(numNets);
    this.netAssignStamp = new Int32Array(numNets);
    this.localNetIdx = new Int32Array(numNets);
    this.netStackId = new Int32Array(netStackCap);
    this.netStackStage = new Uint8Array(netStackCap);
    this.netStackCell = new Int32Array(netStackCap);
    this.coneCellBuf = new Int32Array(combRaw.length + 1);
  }

  private ensureAigMerkle(rootId: number): void {
    const aigState = this.aigState;
    if (aigState[rootId] === 2) return;
    const nodes = this.aig.nodes;
    const aigStackId = this.aigStackId;
    const aigStackStage = this.aigStackStage;
    const aigMerkleH1 = this.aigMerkleH1;
    const aigMerkleH2 = this.aigMerkleH2;

    let top = 1;
    aigStackId[0] = rootId;
    aigStackStage[0] = 0;
    let steps = 0;

    while (top > 0) {
      if ((++steps & 1023) === 0) this.checkCancelled?.();
      const idx = top - 1;
      const id = aigStackId[idx]!;
      if (aigStackStage[idx] === 0) {
        if (aigState[id] === 2) {
          top--;
          continue;
        }
        const node = nodes[id];
        if (!node || node.kind === "const0") {
          aigMerkleH1[id] = 0x13579bdf | 0;
          aigMerkleH2[id] = 0x2468ace0 | 0;
          aigState[id] = 2;
          top--;
        } else if (node.kind === "pi") {
          if (this.aigPiHashed[id] === 0) {
            const [ph1, ph2] = hashStringPair(node.name);
            this.aigPiH1[id] = ph1;
            this.aigPiH2[id] = ph2;
            this.aigPiHashed[id] = 1;
          }
          let h1 = FNV1A_OFFSET_32 | 0;
          let h2 = 0x6a09e667 | 0;
          h1 = Math.imul(h1 ^ 1, FNV1A_PRIME_32);
          h2 = Math.imul(h2 ^ 0x9e3779ba, 0x85ebca6b);
          h1 = Math.imul(h1 ^ this.aigPiH1[id]!, FNV1A_PRIME_32);
          h2 = Math.imul(h2 ^ ((this.aigPiH1[id]! + 0x9e3779b9) | 0), 0x85ebca6b);
          h1 = Math.imul(h1 ^ this.aigPiH2[id]!, FNV1A_PRIME_32);
          h2 = Math.imul(h2 ^ ((this.aigPiH2[id]! + 0x9e3779b9) | 0), 0x85ebca6b);
          aigMerkleH1[id] = h1;
          aigMerkleH2[id] = h2;
          aigState[id] = 2;
          top--;
        } else {
          aigStackStage[idx] = 1;
          const rId = aigNodeId(node.right);
          const lId = aigNodeId(node.left);
          if (aigState[rId] !== 2) {
            aigStackId[top] = rId;
            aigStackStage[top] = 0;
            top++;
          }
          if (aigState[lId] !== 2) {
            aigStackId[top] = lId;
            aigStackStage[top] = 0;
            top++;
          }
        }
      } else {
        top--;
        if (aigState[id] === 2) continue;
        const node = nodes[id]!;
        if (node.kind === "and") {
          const lId = aigNodeId(node.left);
          const lInv = aigIsInverted(node.left) ? 1 : 0;
          const rId = aigNodeId(node.right);
          const rInv = aigIsInverted(node.right) ? 1 : 0;
          let h1 = FNV1A_OFFSET_32 | 0;
          let h2 = 0x6a09e667 | 0;
          const mix = (v: number): void => {
            h1 = Math.imul(h1 ^ v, FNV1A_PRIME_32);
            h2 = Math.imul(h2 ^ ((v + 0x9e3779b9) | 0), 0x85ebca6b);
          };
          mix(2);
          mix(lInv);
          mix(aigMerkleH1[lId]!);
          mix(aigMerkleH2[lId]!);
          mix(rInv);
          mix(aigMerkleH1[rId]!);
          mix(aigMerkleH2[rId]!);
          aigMerkleH1[id] = h1;
          aigMerkleH2[id] = h2;
          aigState[id] = 2;
        }
      }
    }
  }

  private ensureNetMerkle(rootNid: number): boolean {
    const netState = this.netState;
    if (netState[rootNid] === 2) return true;
    const isBoundary = this.isBoundary;
    const driverCellByNet = this.driverCellByNet;
    const cellTypeH1 = this.cellTypeH1;
    const cellTypeH2 = this.cellTypeH2;
    const cellInOff = this.cellInOff;
    const cellInLen = this.cellInLen;
    const cellOutOff = this.cellOutOff;
    const cellOutLen = this.cellOutLen;
    const inPinH1Slab = this.inPinH1Slab;
    const inPinH2Slab = this.inPinH2Slab;
    const inNetsSlab = this.inNetsSlab;
    const outPinH1Slab = this.outPinH1Slab;
    const outPinH2Slab = this.outPinH2Slab;
    const outNetsSlab = this.outNetsSlab;
    const netMerkleH1 = this.netMerkleH1;
    const netMerkleH2 = this.netMerkleH2;
    const netStackId = this.netStackId;
    const netStackStage = this.netStackStage;

    let top = 1;
    netStackId[0] = rootNid;
    netStackStage[0] = 0;
    let steps = 0;

    while (top > 0) {
      if ((++steps & 1023) === 0) this.checkCancelled?.();
      const idx = top - 1;
      const nid = netStackId[idx]!;
      if (netStackStage[idx] === 0) {
        const st = netState[nid]!;
        if (st === 2) {
          top--;
          continue;
        }
        if (st === 1) {
          // Cycle detected: roll back active visiting marks cleanly
          for (let k = 0; k < top; k++) {
            const sn = netStackId[k]!;
            if (netState[sn] === 1) netState[sn] = 0;
          }
          return false;
        }
        const cIdx = driverCellByNet[nid]!;
        if (isBoundary[nid] === 1 || cIdx < 0) {
          if (this.netNameHashed[nid] === 0) {
            const [nh1, nh2] = hashStringPair(this.netNames[nid]!);
            this.netH1[nid] = nh1;
            this.netH2[nid] = nh2;
            this.netNameHashed[nid] = 1;
          }
          let h1 = FNV1A_OFFSET_32 | 0;
          let h2 = 0x6a09e667 | 0;
          const tag = isBoundary[nid] === 1 ? 10 : 12;
          h1 = Math.imul(h1 ^ tag, FNV1A_PRIME_32);
          h2 = Math.imul(h2 ^ ((tag + 0x9e3779b9) | 0), 0x85ebca6b);
          h1 = Math.imul(h1 ^ this.netH1[nid]!, FNV1A_PRIME_32);
          h2 = Math.imul(h2 ^ ((this.netH1[nid]! + 0x9e3779b9) | 0), 0x85ebca6b);
          h1 = Math.imul(h1 ^ this.netH2[nid]!, FNV1A_PRIME_32);
          h2 = Math.imul(h2 ^ ((this.netH2[nid]! + 0x9e3779b9) | 0), 0x85ebca6b);
          netMerkleH1[nid] = h1;
          netMerkleH2[nid] = h2;
          netState[nid] = 2;
          top--;
          continue;
        }

        netState[nid] = 1;
        netStackStage[idx] = 1;
        const inOff = cellInOff[cIdx]!;
        const inLen = cellInLen[cIdx]!;
        for (let j = inLen - 1; j >= 0; j--) {
          const inId = inNetsSlab[inOff + j]!;
          const inSt = netState[inId]!;
          if (inSt === 1) {
            for (let k = 0; k < top; k++) {
              const sn = netStackId[k]!;
              if (netState[sn] === 1) netState[sn] = 0;
            }
            return false;
          }
          if (inSt === 0) {
            netStackId[top] = inId;
            netStackStage[top] = 0;
            top++;
          }
        }
      } else {
        top--;
        if (netState[nid] === 2) continue;
        const cIdx = driverCellByNet[nid]!;
        let h1 = FNV1A_OFFSET_32 | 0;
        let h2 = 0x6a09e667 | 0;
        const mix = (v: number): void => {
          h1 = Math.imul(h1 ^ v, FNV1A_PRIME_32);
          h2 = Math.imul(h2 ^ ((v + 0x9e3779b9) | 0), 0x85ebca6b);
        };
        mix(11);
        mix(cellTypeH1[cIdx]!);
        mix(cellTypeH2[cIdx]!);
        const outOff = cellOutOff[cIdx]!;
        const outLen = cellOutLen[cIdx]!;
        for (let j = 0; j < outLen; j++) {
          const p = outOff + j;
          if (outNetsSlab[p] === nid) {
            mix(outPinH1Slab[p]!);
            mix(outPinH2Slab[p]!);
            break;
          }
        }
        const inOff = cellInOff[cIdx]!;
        const inLen = cellInLen[cIdx]!;
        mix(inLen);
        for (let j = 0; j < inLen; j++) {
          const p = inOff + j;
          const inId = inNetsSlab[p]!;
          mix(inPinH1Slab[p]!);
          mix(inPinH2Slab[p]!);
          mix(netMerkleH1[inId]!);
          mix(netMerkleH2[inId]!);
        }
        netMerkleH1[nid] = h1;
        netMerkleH2[nid] = h2;
        netState[nid] = 2;
      }
    }
    return true;
  }

  public computeHash(specLit: AigLit, implNet: string): string {
    const specId = aigNodeId(specLit);
    this.ensureAigMerkle(specId);
    const rootNetId = this.netToId.get(implNet);
    if (rootNetId === undefined) return "";
    if (this.ensureNetMerkle(rootNetId)) {
      const invBit = aigIsInverted(specLit) ? 1 : 0;
      let sh1 = Math.imul((this.aigMerkleH1[specId]! ^ invBit) | 0, FNV1A_PRIME_32);
      let sh2 = Math.imul((this.aigMerkleH2[specId]! ^ ((invBit + 0x9e3779b9) | 0)) | 0, 0x85ebca6b);
      sh1 = (sh1 ^ (sh1 >>> 16)) | 0;
      sh2 = (sh2 ^ (sh2 >>> 16)) | 0;
      const nh1 = this.netMerkleH1[rootNetId]!;
      const nh2 = this.netMerkleH2[rootNetId]!;
      return (
        (sh1 >>> 0).toString(16).padStart(8, "0") +
        (sh2 >>> 0).toString(16).padStart(8, "0") +
        (nh1 >>> 0).toString(16).padStart(8, "0") +
        (nh2 >>> 0).toString(16).padStart(8, "0")
      );
    }

    const gen = ++this.gen;
    const nodes = this.aig.nodes;
    const aigVisitStamp = this.aigVisitStamp;
    const localAigIdx = this.localAigIdx;
    const aigStackId = this.aigStackId;
    const aigStackStage = this.aigStackStage;
    const coneAigBuf = this.coneAigBuf;

    let aigTop = 1;
    aigStackId[0] = aigNodeId(specLit);
    aigStackStage[0] = 0;
    let coneAigCount = 0;
    let steps = 0;

    while (aigTop > 0) {
      if ((++steps & 1023) === 0) this.checkCancelled?.();
      const idx = aigTop - 1;
      const id = aigStackId[idx]!;
      if (aigStackStage[idx] === 0) {
        if (aigVisitStamp[id] === gen) {
          aigTop--;
          continue;
        }
        aigVisitStamp[id] = gen;
        aigStackStage[idx] = 1;
        const node = nodes[id];
        if (node?.kind === "and") {
          const rightId = aigNodeId(node.right);
          const leftId = aigNodeId(node.left);
          if (aigVisitStamp[rightId] !== gen) {
            aigStackId[aigTop] = rightId;
            aigStackStage[aigTop] = 0;
            aigTop++;
          }
          if (aigVisitStamp[leftId] !== gen) {
            aigStackId[aigTop] = leftId;
            aigStackStage[aigTop] = 0;
            aigTop++;
          }
        }
      } else {
        aigTop--;
        localAigIdx[id] = coneAigCount;
        coneAigBuf[coneAigCount++] = id;
      }
    }

    let h1 = FNV1A_OFFSET_32 | 0;
    let h2 = 0x6a09e667 | 0;
    const mixInt = (v: number): void => {
      h1 = Math.imul(h1 ^ v, FNV1A_PRIME_32);
      h2 = Math.imul(h2 ^ ((v + 0x9e3779b9) | 0), 0x85ebca6b);
    };

    mixInt(aigIsInverted(specLit) ? 1 : 0);
    mixInt(coneAigCount);
    for (let i = 0; i < coneAigCount; i++) {
      const id = coneAigBuf[i]!;
      const node = nodes[id]!;
      if (node.kind === "const0") {
        mixInt(0);
      } else if (node.kind === "pi") {
        mixInt(1);
        if (this.aigPiHashed[id] === 0) {
          const [ph1, ph2] = hashStringPair(node.name);
          this.aigPiH1[id] = ph1;
          this.aigPiH2[id] = ph2;
          this.aigPiHashed[id] = 1;
        }
        mixInt(this.aigPiH1[id]!);
        mixInt(this.aigPiH2[id]!);
      } else {
        mixInt(2);
        const lIdx = localAigIdx[aigNodeId(node.left)]!;
        const rIdx = localAigIdx[aigNodeId(node.right)]!;
        mixInt((lIdx << 1) | (aigIsInverted(node.left) ? 1 : 0));
        mixInt((rIdx << 1) | (aigIsInverted(node.right) ? 1 : 0));
      }
    }

    const netVisitStamp = this.netVisitStamp;
    const netStackId = this.netStackId;
    const netStackStage = this.netStackStage;
    const netStackCell = this.netStackCell;
    const coneCellBuf = this.coneCellBuf;
    const isBoundary = this.isBoundary;
    const driverCellByNet = this.driverCellByNet;
    const cellInOff = this.cellInOff;
    const cellInLen = this.cellInLen;
    const inNetsSlab = this.inNetsSlab;

    let netTop = 1;
    netStackId[0] = rootNetId;
    netStackStage[0] = 0;
    netStackCell[0] = -1;
    let coneCellCount = 0;

    while (netTop > 0) {
      if ((++steps & 1023) === 0) this.checkCancelled?.();
      const idx = netTop - 1;
      const nid = netStackId[idx]!;
      if (netStackStage[idx] === 0) {
        if (netVisitStamp[nid] === gen) {
          netTop--;
          continue;
        }
        netVisitStamp[nid] = gen;
        if (isBoundary[nid] === 1) {
          netTop--;
          continue;
        }
        const cIdx = driverCellByNet[nid]!;
        if (cIdx < 0) {
          netTop--;
          continue;
        }
        netStackStage[idx] = 1;
        netStackCell[idx] = cIdx;
        const off = cellInOff[cIdx]!;
        const len = cellInLen[cIdx]!;
        for (let i = len - 1; i >= 0; i--) {
          const inId = inNetsSlab[off + i]!;
          if (netVisitStamp[inId] !== gen) {
            netStackId[netTop] = inId;
            netStackStage[netTop] = 0;
            netStackCell[netTop] = -1;
            netTop++;
          }
        }
      } else {
        const cIdx = netStackCell[idx]!;
        netTop--;
        if (cIdx >= 0) coneCellBuf[coneCellCount++] = cIdx;
      }
    }

    const netAssignStamp = this.netAssignStamp;
    const localNetIdx = this.localNetIdx;
    let nextLocalNet = 0;
    const mixNetId = (nid: number): void => {
      if (isBoundary[nid] === 1) {
        mixInt(10);
        mixInt(this.netH1[nid]!);
        mixInt(this.netH2[nid]!);
        return;
      }
      if (netAssignStamp[nid] !== gen) {
        netAssignStamp[nid] = gen;
        localNetIdx[nid] = nextLocalNet++;
      }
      mixInt(11);
      mixInt(localNetIdx[nid]!);
    };

    mixInt(coneCellCount);
    if (coneCellCount === 0) {
      mixNetId(rootNetId);
    } else {
      const cellTypeH1 = this.cellTypeH1;
      const cellTypeH2 = this.cellTypeH2;
      const cellOutOff = this.cellOutOff;
      const cellOutLen = this.cellOutLen;
      const inPinH1Slab = this.inPinH1Slab;
      const inPinH2Slab = this.inPinH2Slab;
      const outPinH1Slab = this.outPinH1Slab;
      const outPinH2Slab = this.outPinH2Slab;
      const outNetsSlab = this.outNetsSlab;
      for (let i = 0; i < coneCellCount; i++) {
        const cIdx = coneCellBuf[i]!;
        mixInt(cellTypeH1[cIdx]!);
        mixInt(cellTypeH2[cIdx]!);
        const inOff = cellInOff[cIdx]!;
        const inLen = cellInLen[cIdx]!;
        mixInt(inLen);
        for (let j = 0; j < inLen; j++) {
          const p = inOff + j;
          mixInt(inPinH1Slab[p]!);
          mixInt(inPinH2Slab[p]!);
          mixNetId(inNetsSlab[p]!);
        }
        const outOff = cellOutOff[cIdx]!;
        const outLen = cellOutLen[cIdx]!;
        mixInt(outLen);
        for (let j = 0; j < outLen; j++) {
          const p = outOff + j;
          mixInt(outPinH1Slab[p]!);
          mixInt(outPinH2Slab[p]!);
          mixNetId(outNetsSlab[p]!);
        }
      }
    }

    return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
  }
}

function hashStringPair(s: string): [number, number] {
  let h1 = FNV1A_OFFSET_32 | 0;
  let h2 = 0x6a09e667 | 0;
  h1 = Math.imul(h1 ^ s.length, FNV1A_PRIME_32);
  h2 = Math.imul(h2 ^ ((s.length + 0x9e3779b9) | 0), 0x85ebca6b);
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, FNV1A_PRIME_32);
    h2 = Math.imul(h2 ^ ((ch + 0x9e3779b9) | 0), 0x85ebca6b);
  }
  return [h1, h2];
}

interface LecMiterTarget {
  label: string;
  specLit: AigLit;
  implNet: string;
  coneHash?: string | undefined;
}

interface BatchMiterResult {
  status: "SAT" | "UNSAT" | "UNKNOWN";
  sharedInputVars: Map<string, VarId>;
  model?: Map<VarId, boolean> | undefined;
}

function solveBoundedMiterBatch(
  aig: AigGraph,
  targets: readonly LecMiterTarget[],
  netToDriverCell: ReadonlyMap<string, MappedGateCell>,
  boundaryNets: ReadonlySet<string>,
  provenCutpoints?: Uint8Array | undefined,
  selfCutId = -1,
  checkCancelled?: (() => void) | undefined,
): BatchMiterResult {
  const solver = new CdclSatSolver();
  try {
    let nextVar = 1;
    const allocVar = (): VarId => nextVar++;
    const sharedInputVars = new Map<string, VarId>();
    const aigConeVars = new Map<number, VarId>();

    const getAigVar = (id: number): VarId => {
      let v = aigConeVars.get(id);
      if (v !== undefined) return v;

      const node = aig.nodes[id]!;
      if (node.kind === "pi") {
        const existingPi = sharedInputVars.get(node.name);
        if (existingPi !== undefined) {
          aigConeVars.set(id, existingPi);
          return existingPi;
        }
        v = allocVar();
        sharedInputVars.set(node.name, v);
        aigConeVars.set(id, v);
        return v;
      }

      v = allocVar();
      aigConeVars.set(id, v);
      if (node.kind === "const0") {
        solver.addClause([-v]);
      }
      return v;
    };

    const aigLitToSat = (lit: AigLit): LitId => {
      const v = getAigVar(aigNodeId(lit));
      return aigIsInverted(lit) ? -v : v;
    };

    const boundCutIds = new Set<number>();
    const bindCutpointVars = (cutId: number): void => {
      const mask = provenCutpoints ? (provenCutpoints[cutId] ?? 0) : 0;
      if (mask === 0 || boundCutIds.has(cutId)) return;
      boundCutIds.add(cutId);
      const vPos = getAigVar(cutId);
      if ((mask & 1) !== 0) {
        const posName = `__n${cutId}`;
        const existing = sharedInputVars.get(posName);
        if (existing !== undefined && existing !== vPos) {
          solver.addClause([-vPos, existing]);
          solver.addClause([vPos, -existing]);
        } else {
          sharedInputVars.set(posName, vPos);
        }
      }
      if ((mask & 2) !== 0) {
        const negName = `__n${cutId}_b`;
        let vNeg = sharedInputVars.get(negName);
        if (vNeg === undefined) {
          vNeg = allocVar();
          sharedInputVars.set(negName, vNeg);
        }
        solver.addClause([vPos, vNeg]);
        solver.addClause([-vPos, -vNeg]);
      }
    };

    const encodedAndIds = new Set<number>();
    const encodedCellIds = new Set<string>();
    const batchCells: MappedGateCell[] = [];

    for (const target of targets) {
      const { cells: coneCells, usedCutIds } = extractMappedCone(
        target.implNet,
        netToDriverCell,
        boundaryNets,
        checkCancelled,
        provenCutpoints,
        selfCutId,
      );
      for (const cid of usedCutIds) {
        bindCutpointVars(cid);
      }
      for (const cell of coneCells) {
        if (!encodedCellIds.has(cell.id)) {
          encodedCellIds.add(cell.id);
          batchCells.push(cell);
        }
      }

      const coneAigIds = extractAigCone(aig, target.specLit, checkCancelled, usedCutIds);
      for (const id of coneAigIds) {
        const y = getAigVar(id);
        if (usedCutIds.has(id) || encodedAndIds.has(id)) continue;
        encodedAndIds.add(id);
        const node = aig.nodes[id]!;
        if (node.kind === "and") {
          const a = aigLitToSat(node.left);
          const b = aigLitToSat(node.right);
          solver.addClause([-y, a]);
          solver.addClause([-y, b]);
          solver.addClause([y, -a, -b]);
        }
      }
    }

    const implVars = encodeCellsToSat(solver, batchCells, sharedInputVars, allocVar);
    const miterVars: VarId[] = [];
    for (const target of targets) {
      let implVar = implVars.get(target.implNet);
      if (implVar === undefined) {
        implVar = allocVar();
        implVars.set(target.implNet, implVar);
        if (boundaryNets.has(target.implNet)) {
          sharedInputVars.set(target.implNet, implVar);
        }
      }
      const specSatLit = aigLitToSat(target.specLit);
      const miterVar = allocVar();
      solver.addClause([-specSatLit, implVar, miterVar]);
      solver.addClause([specSatLit, -implVar, miterVar]);
      solver.addClause([-specSatLit, -implVar, -miterVar]);
      solver.addClause([specSatLit, implVar, -miterVar]);
      miterVars.push(miterVar);
    }

    if (miterVars.length === 0) {
      return { status: "UNSAT", sharedInputVars };
    }
    solver.addClause(miterVars);
    checkCancelled?.();
    const res = solver.solve([]);
    checkCancelled?.();
    return { status: res.status, sharedInputVars, model: res.model };
  } finally {
    solver.destroy();
  }
}

/**
 * Formally proves bit-exact combinational & next-state equivalence between a
 * pre-mapping `AigGraph` and a technology-mapped `MappedGateNetlist` via
 * levelized cutpoint-bounded WASM CDCL SAT induction with per-cone counterexample refinement.
 */
export function verifySynthesisEquivalence(
  aig: AigGraph,
  netlist: MappedGateNetlist,
  options?: LecVerificationOptions,
): LecResult {
  const netToDriverCell = new Map<string, MappedGateCell>();
  const dffByQ = new Map<string, string>();
  const boundaryNets = new Set<string>(netlist.inputs);
  const allNetSet = new Set<string>(netlist.nets);

  for (const cell of netlist.cells) {
    if (cell.cellType === "DFF_X1" || cell.cellType === "DFFR_X1") {
      const qNet = cell.outputs["Q"];
      const dNet = cell.inputs["D"];
      if (qNet) {
        boundaryNets.add(qNet);
        if (dNet) dffByQ.set(qNet, dNet);
      }
      continue;
    }
    if (cell.cellType === "SRAM_1RW" || cell.cellType === "PLA_ROM") {
      for (const outNet of Object.values(cell.outputs)) {
        if (outNet) boundaryNets.add(outNet);
      }
      continue;
    }
    for (const outNet of Object.values(cell.outputs)) {
      netToDriverCell.set(outNet, cell);
    }
  }

  const checks: LecMiterTarget[] = [];
  for (const out of aig.outputs) {
    if (allNetSet.has(out.name) || netToDriverCell.has(out.name) || boundaryNets.has(out.name)) {
      checks.push({ label: out.name, specLit: out.lit, implNet: out.name });
    }
  }
  for (const latch of aig.latches) {
    if (!dffByQ.has(latch.name) && latch.resetNet && latch.resetVal === 1) {
      const qInv = netToDriverCell.get(latch.name);
      if (qInv && (qInv.cellType === "INV_X1" || qInv.cellType === "INV_X2")) {
        const qBar = qInv.inputs["A"];
        const dBar = qBar ? dffByQ.get(qBar) : undefined;
        const dInv = dBar ? netToDriverCell.get(dBar) : undefined;
        if (dInv && (dInv.cellType === "INV_X1" || dInv.cellType === "INV_X2") && dInv.inputs["A"]) {
          boundaryNets.add(latch.name);
          dffByQ.set(latch.name, dInv.inputs["A"]);
        }
      }
    }
    const dNet = dffByQ.get(latch.name);
    if (dNet !== undefined && latch.dLit !== AIG_FALSE) {
      checks.push({ label: `${latch.name}.D`, specLit: latch.dLit, implNet: dNet });
    }
  }

  if (checks.length === 0) {
    return {
      equivalent: true,
      checkedOutputs: 0,
      satQueries: 0,
      summary: "LEC PROVEN EQUIVALENT across 0 outputs/registers (0 UNSAT miter checks).",
    };
  }

  let coneHasher: ConeHasher | undefined;
  const getConeHasher = (): ConeHasher => {
    if (!coneHasher) {
      coneHasher = new ConeHasher(aig, netlist, boundaryNets, checks, options?.checkCancelled);
    }
    return coneHasher;
  };

  let uncachedChecks: LecMiterTarget[] = checks;
  if (options?.verifiedConeCache && options.verifiedConeCache.size > 0) {
    const hasher = getConeHasher();
    uncachedChecks = [];
    for (const chk of checks) {
      options.checkCancelled?.();
      const coneHash = hasher.computeHash(chk.specLit, chk.implNet);
      chk.coneHash = coneHash;
      if (options.verifiedConeCache.get(coneHash) !== true) {
        uncachedChecks.push(chk);
      }
    }
    if (uncachedChecks.length === 0) {
      return {
        equivalent: true,
        checkedOutputs: checks.length,
        satQueries: 0,
        summary: `LEC PROVEN EQUIVALENT across ${checks.length} outputs/registers (0 UNSAT miter checks).`,
      };
    }
  }

  const getOrComputeConeHash = (chk: LecMiterTarget): string => {
    if (chk.coneHash) return chk.coneHash;
    chk.coneHash = getConeHasher().computeHash(chk.specLit, chk.implNet);
    return chk.coneHash;
  };

  let satQueries = 0;

  // Step 4: Levelized structural cutpoint induction over `__n<id>` nets when present.
  const provenCutpoints = new Uint8Array(aig.nodes.length);
  const sweep = aig.sweepAndLevelize();
  let reachableMask: Uint8Array | undefined;
  if (uncachedChecks.length < checks.length) {
    reachableMask = new Uint8Array(aig.nodes.length);
    for (const chk of uncachedChecks) {
      const ids = extractAigCone(aig, chk.specLit, options?.checkCancelled);
      for (const id of ids) {
        if (id > 0 && id < reachableMask.length) reachableMask[id] = 1;
      }
    }
  }

  let maxCutDepth = 0;
  const cutBuckets = new Map<
    number,
    Array<{ id: number; bit: 1 | 2; net: string; specLit: AigLit; coneHash?: string | undefined }>
  >();
  const hasCutCache = Boolean(options?.verifiedConeCache && options.verifiedConeCache.size > 0);
  for (let i = 0; i < sweep.topoOrder.length; i++) {
    const id = sweep.topoOrder[i]!;
    if (reachableMask && reachableMask[id] !== 1) continue;
    const node = aig.nodes[id];
    if (node?.kind !== "and") continue;
    const lvl = sweep.depth[id]!;
    if (lvl <= 0) continue;

    const posNet = `__n${id}`;
    let hasPos = !boundaryNets.has(posNet) && netToDriverCell.has(posNet);
    let posHash: string | undefined;
    if (hasPos && hasCutCache) {
      posHash = getConeHasher().computeHash(id << 1, posNet);
      if (posHash && options!.verifiedConeCache!.get(posHash) === true) {
        provenCutpoints[id] = (provenCutpoints[id] ?? 0) | 1;
        hasPos = false;
      }
    }

    const negNet = `__n${id}_b`;
    let hasNeg = !boundaryNets.has(negNet) && netToDriverCell.has(negNet);
    let negHash: string | undefined;
    if (hasNeg && hasCutCache) {
      negHash = getConeHasher().computeHash((id << 1) | 1, negNet);
      if (negHash && options!.verifiedConeCache!.get(negHash) === true) {
        provenCutpoints[id] = (provenCutpoints[id] ?? 0) | 2;
        hasNeg = false;
      }
    }
    if (!hasPos && !hasNeg) continue;

    if (lvl > maxCutDepth) maxCutDepth = lvl;
    let bucket = cutBuckets.get(lvl);
    if (!bucket) {
      bucket = [];
      cutBuckets.set(lvl, bucket);
    }
    if (hasPos) bucket.push({ id, bit: 1, net: posNet, specLit: id << 1, coneHash: posHash });
    if (hasNeg) bucket.push({ id, bit: 2, net: negNet, specLit: (id << 1) | 1, coneHash: negHash });
  }

  if (maxCutDepth > 0) {
    const cutLevels = Array.from(cutBuckets.keys()).sort((a, b) => a - b);
    const bandStride = uncachedChecks.length < checks.length ? 8 : 4;
    let bandStartLvl = cutLevels[0]!;
    let bandItems: Array<{ id: number; bit: 1 | 2; net: string; specLit: AigLit; coneHash?: string | undefined }> = [];

    for (let li = 0; li < cutLevels.length; li++) {
      const lvl = cutLevels[li]!;
      const atLvl = cutBuckets.get(lvl);
      if (atLvl) {
        for (let k = 0; k < atLvl.length; k++) {
          bandItems.push(atLvl[k]!);
        }
      }
      const nextLvl = li + 1 < cutLevels.length ? cutLevels[li + 1]! : Infinity;
      if (nextLvl - bandStartLvl < bandStride) continue;
      bandStartLvl = nextLvl;
      if (bandItems.length === 0) continue;
      if (maxCutDepth <= 3 && li === cutLevels.length - 1) {
        bandItems = [];
        continue;
      }
      options?.checkCancelled?.();

      const bucketTargets: LecMiterTarget[] = new Array(bandItems.length);
      for (let i = 0; i < bandItems.length; i++) {
        const item = bandItems[i]!;
        bucketTargets[i] = { label: item.net, specLit: item.specLit, implNet: item.net };
      }

      satQueries += 1;
      const batchRes = solveBoundedMiterBatch(
        aig,
        bucketTargets,
        netToDriverCell,
        boundaryNets,
        provenCutpoints,
        -1,
        options?.checkCancelled,
      );

      if (batchRes.status === "UNSAT") {
        for (let i = 0; i < bandItems.length; i++) {
          const item = bandItems[i]!;
          provenCutpoints[item.id] = (provenCutpoints[item.id] ?? 0) | item.bit;
          if (options?.verifiedConeCache) {
            const ch = item.coneHash ?? getConeHasher().computeHash(item.specLit, item.net);
            if (ch) options.verifiedConeCache.set(ch, true);
          }
        }
      } else {
        // Rare false-negative or mutated gate inside band: test individual cutpoints cleanly
        for (let i = 0; i < bandItems.length; i++) {
          const item = bandItems[i]!;
          satQueries += 1;
          const singleRes = solveBoundedMiterBatch(
            aig,
            [{ label: item.net, specLit: item.specLit, implNet: item.net }],
            netToDriverCell,
            boundaryNets,
            provenCutpoints,
            item.id,
            options?.checkCancelled,
          );
          if (singleRes.status === "UNSAT") {
            provenCutpoints[item.id] = (provenCutpoints[item.id] ?? 0) | item.bit;
            if (options?.verifiedConeCache) {
              const ch = item.coneHash ?? getConeHasher().computeHash(item.specLit, item.net);
              if (ch) options.verifiedConeCache.set(ch, true);
            }
          }
        }
      }
      bandItems = [];
    }
  }

  // Step 5: Root output/register equivalence check bounded by proven cutpoints.
  satQueries += 1;
  const rootBatchRes = solveBoundedMiterBatch(
    aig,
    uncachedChecks,
    netToDriverCell,
    boundaryNets,
    provenCutpoints,
    -1,
    options?.checkCancelled,
  );

  if (rootBatchRes.status === "UNSAT") {
    if (options?.verifiedConeCache) {
      for (const chk of uncachedChecks) {
        options.verifiedConeCache.set(getOrComputeConeHash(chk), true);
      }
    }
    return {
      equivalent: true,
      checkedOutputs: checks.length,
      satQueries,
      summary: `LEC PROVEN EQUIVALENT across ${checks.length} outputs/registers (${satQueries} UNSAT miter checks).`,
    };
  }

  // Fallback on SAT/UNKNOWN: unbounded per-cone checks with true Primary-Input counterexamples.
  for (const chk of uncachedChecks) {
    options?.checkCancelled?.();
    satQueries += 1;
    const res = solveBoundedMiterBatch(
      aig,
      [chk],
      netToDriverCell,
      boundaryNets,
      undefined,
      -1,
      options?.checkCancelled,
    );

    if (res.status === "SAT") {
      const cex: Record<string, boolean> = {};
      for (const [piName, piVar] of res.sharedInputVars) {
        cex[piName] = res.model?.get(piVar) ?? false;
      }
      return {
        equivalent: false,
        checkedOutputs: checks.length,
        satQueries,
        counterexample: cex,
        summary: `LEC FAILED on '${chk.label}': concrete counterexample found in ${satQueries} SAT queries.`,
      };
    }
    if (res.status !== "UNSAT") {
      return {
        equivalent: false,
        checkedOutputs: checks.length,
        satQueries,
        summary: `LEC INCONCLUSIVE on '${chk.label}' (SAT status: ${res.status}).`,
      };
    }

    if (options?.verifiedConeCache) {
      options.verifiedConeCache.set(getOrComputeConeHash(chk), true);
    }
  }

  return {
    equivalent: true,
    checkedOutputs: checks.length,
    satQueries,
    summary: `LEC PROVEN EQUIVALENT across ${checks.length} outputs/registers (${satQueries} UNSAT miter checks).`,
  };
}

/**
 * Formally checks combinational equivalence between two `MappedGateNetlist` instances.
 */
export function verifyGateNetlistEquivalence(spec: MappedGateNetlist, impl: MappedGateNetlist): LecResult {
  const solver = new CdclSatSolver();
  try {
    let nextVar = 1;
    const allocVar = (): VarId => nextVar++;

    const sharedInputVars = new Map<string, VarId>();
    for (const inp of new Set([...spec.inputs, ...impl.inputs])) {
      sharedInputVars.set(inp, allocVar());
    }
    for (const c of spec.cells) {
      if (
        (c.cellType === "DFF_X1" || c.cellType === "DFFR_X1") &&
        c.outputs["Q"] &&
        !sharedInputVars.has(c.outputs["Q"])
      ) {
        sharedInputVars.set(c.outputs["Q"], allocVar());
      }
    }

    const specVars = encodeCellsToSat(solver, spec.cells, sharedInputVars, allocVar, spec.nets);
    const implVars = encodeCellsToSat(solver, impl.cells, sharedInputVars, allocVar, impl.nets);

    let checkedOutputs = 0;
    let satQueries = 0;
    for (const outName of spec.outputs) {
      const sv = specVars.get(outName);
      const iv = implVars.get(outName);
      if (sv === undefined || iv === undefined) continue;
      checkedOutputs += 1;
      for (const assumptions of [
        [sv, -iv],
        [-sv, iv],
      ]) {
        satQueries += 1;
        const res = solver.solve(assumptions);
        if (res.status === "SAT") {
          const cex: Record<string, boolean> = {};
          for (const [piName, piVar] of sharedInputVars) {
            cex[piName] = res.model?.get(piVar) ?? false;
          }
          return {
            equivalent: false,
            checkedOutputs,
            satQueries,
            counterexample: cex,
            summary: `Gate-level LEC FAILED on '${outName}'.`,
          };
        }
      }
    }

    return {
      equivalent: true,
      checkedOutputs,
      satQueries,
      summary: `Gate-level LEC PROVEN EQUIVALENT across ${checkedOutputs} outputs (${satQueries} SAT queries).`,
    };
  } finally {
    solver.destroy();
  }
}
