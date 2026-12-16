// SPDX-License-Identifier: AGPL-3.0-or-later
// Conservation / connect() Graph Solver for DaeBuilder:
// - Potential equality chains (v_0 = v_1, v_1 = v_2, ...)
// - Flow sum-to-zero (i_0 + i_1 + ... + i_{k-1} = 0)
// - Overdetermined Connections.branch / Connections.root spanning-tree cycle breaking

import { stdAlloc } from "../alloc/arena";
import {
  DB_EQ_SIMPLE,
  DB_FN_MAX,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_GE,
  DB_OP_MUL,
  DAE_VFLAG_FLOW,
  DAE_VFLAG_STREAM,
  dbAddEq,
  dbExprBin,
  dbExprCall,
  dbExprIf,
  dbExprNeg,
  dbExprReal,
  dbExprVar,
  dbVarPtr,
  DaeVarRec,
} from "./dae-builder";

const INIT_PORTS: i32 = 64;
const INIT_PORT_VARS: i32 = 256;
const INIT_FLOW_NODES: i32 = 64;

export newtype PortId = i32;
export newtype SlotIdx = i32;

export enum ConnectVarKind {
  Potential = 0,
  Flow = 1,
}

export enum BranchStatus {
  Cycle = 0,
  TreeEdge = 1,
  InvalidPort = -1,
}

export struct ConnectGraph {
  daePtr: usize;
  portCount: i32;
  portCap: i32;
  parentPtr: ptr<i32>;
  varListHeadPtr: ptr<i32>;
  portDegreePtr: ptr<i32>;
  portVarCount: i32;
  portVarCap: i32;
  pvVarIdPtr: ptr<i32>;
  pvSlotPtr: ptr<i32>;
  pvIsFlowPtr: ptr<i32>;
  pvIsStreamPtr: ptr<i32>;
  pvNextPtr: ptr<i32>;
  rootPortPtr: ptr<i32>;
  rootCount: i32;
  overdetParentPtr: ptr<i32>;
  flowCount: i32;
  flowCap: i32;
  flowParentPtr: ptr<i32>;
  flowPortPtr: ptr<i32>;
  flowScopePtr: ptr<i32>;
  flowSignPtr: ptr<i32>;
  flowNextPtr: ptr<i32>;
  portFlowHeadPtr: ptr<i32>;

  fn create(daePtr: usize): ptr<ConnectGraph> {
    return connectGraphNew(daePtr) as ptr<ConnectGraph>;
  }

  fn newPort(self: ptr<ConnectGraph>): PortId {
    return cgNewPort(self as usize) as PortId;
  }

  fn addPortVar(self: ptr<ConnectGraph>, portId: PortId, slotIdx: SlotIdx, varId: i32): void {
    cgAddPortVar(self as usize, portId as i32, slotIdx as i32, varId);
  }

  fn connectPorts(self: ptr<ConnectGraph>, portA: PortId, portB: PortId): void {
    cgConnect(self as usize, portA as i32, portB as i32);
  }

  fn areConnected(self: ptr<ConnectGraph>, portA: PortId, portB: PortId): bool {
    let a: i32 = portA as i32;
    let b: i32 = portB as i32;
    if ((self as usize) == 0 || a < 0 || b < 0 || a >= self.portCount || b >= self.portCount) return false;
    return ufFind(self.parentPtr, a) == ufFind(self.parentPtr, b);
  }

  fn markRoot(self: ptr<ConnectGraph>, portId: PortId): void {
    cgMarkRoot(self as usize, portId as i32);
  }

  fn branch(self: ptr<ConnectGraph>, portA: PortId, portB: PortId): bool {
    return cgBranch(self as usize, portA as i32, portB as i32);
  }

  fn branchStatus(self: ptr<ConnectGraph>, portA: PortId, portB: PortId): BranchStatus {
    let a: i32 = portA as i32;
    let b: i32 = portB as i32;
    if ((self as usize) == 0 || a < 0 || b < 0 || a >= self.portCount || b >= self.portCount) {
      return BranchStatus.InvalidPort;
    }
    return cgBranch(self as usize, a, b) ? BranchStatus.TreeEdge : BranchStatus.Cycle;
  }

  fn emitEquations(self: ptr<ConnectGraph>): i32 {
    return cgEmitEquations(self as usize);
  }

  fn totalPorts(self: ptr<ConnectGraph>): i32 {
    if ((self as usize) == 0) return 0;
    return self.portCount;
  }
}

function growIntBuf(oldPtr: ptr<i32>, oldCap: i32, newCap: i32, fillMode: i32): ptr<i32> {
  let np: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  if ((oldPtr as usize) != 0 && oldCap > 0) {
    memory.copy(np as usize, oldPtr as usize, oldCap * 4);
  }
  if (fillMode == -2) {
    for (let i: i32 = oldCap; i < newCap; i += 1) np[i] = i;
  } else if (fillMode != 0) {
    for (let i: i32 = oldCap; i < newCap; i += 1) np[i] = fillMode;
  }
  return np;
}

export fn connectGraphNew(daePtr: usize): usize {
  let gp: usize = stdAlloc(sizeof(ConnectGraph));
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  g.daePtr = daePtr;
  g.portCount = 0;
  g.portCap = INIT_PORTS;
  g.parentPtr = growIntBuf(0 as ptr<i32>, 0, INIT_PORTS, -2);
  g.varListHeadPtr = growIntBuf(0 as ptr<i32>, 0, INIT_PORTS, -1);
  g.portDegreePtr = stdAlloc(INIT_PORTS * 4) as ptr<i32>;
  g.portVarCount = 0;
  g.portVarCap = INIT_PORT_VARS;
  g.pvVarIdPtr = stdAlloc(INIT_PORT_VARS * 4) as ptr<i32>;
  g.pvSlotPtr = stdAlloc(INIT_PORT_VARS * 4) as ptr<i32>;
  g.pvIsFlowPtr = stdAlloc(INIT_PORT_VARS * 4) as ptr<i32>;
  g.pvIsStreamPtr = stdAlloc(INIT_PORT_VARS * 4) as ptr<i32>;
  g.pvNextPtr = stdAlloc(INIT_PORT_VARS * 4) as ptr<i32>;
  g.rootPortPtr = stdAlloc(INIT_PORTS * 4) as ptr<i32>;
  g.rootCount = 0;
  g.overdetParentPtr = growIntBuf(0 as ptr<i32>, 0, INIT_PORTS, -2);
  return gp;
}

export fn cgNewPort(gp: usize): i32 {
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  if (g.portCount >= g.portCap) {
    let oc: i32 = g.portCap;
    let nc: i32 = oc * 2;
    g.parentPtr = growIntBuf(g.parentPtr, oc, nc, -2);
    g.varListHeadPtr = growIntBuf(g.varListHeadPtr, oc, nc, -1);
    g.portDegreePtr = growIntBuf(g.portDegreePtr, oc, nc, 0);
    g.rootPortPtr = growIntBuf(g.rootPortPtr, oc, nc, 0);
    g.overdetParentPtr = growIntBuf(g.overdetParentPtr, oc, nc, -2);
    if ((g.portFlowHeadPtr as usize) != 0) {
      g.portFlowHeadPtr = growIntBuf(g.portFlowHeadPtr, oc, nc, -1);
    }
    g.portCap = nc;
  }
  let id: i32 = g.portCount;
  g.portCount = id + 1;
  return id;
}

export fn cgAddPortVar(gp: usize, portId: i32, slotIdx: i32, varId: i32): void {
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  if (portId < 0 || portId >= g.portCount) return;
  if (g.portVarCount >= g.portVarCap) {
    let oc: i32 = g.portVarCap;
    let nc: i32 = oc * 2;
    g.pvVarIdPtr = growIntBuf(g.pvVarIdPtr, oc, nc, 0);
    g.pvSlotPtr = growIntBuf(g.pvSlotPtr, oc, nc, 0);
    g.pvIsFlowPtr = growIntBuf(g.pvIsFlowPtr, oc, nc, 0);
    g.pvIsStreamPtr = growIntBuf(g.pvIsStreamPtr, oc, nc, 0);
    g.pvNextPtr = growIntBuf(g.pvNextPtr, oc, nc, 0);
    g.portVarCap = nc;
  }
  let vp: usize = dbVarPtr(g.daePtr, varId);
  let fl: i32 = vp != 0 ? changetype<DaeVarRec>(vp).flags : 0;
  let isFlow: i32 = (fl & DAE_VFLAG_FLOW) != 0 ? 1 : 0;
  let isStream: i32 = (fl & DAE_VFLAG_STREAM) != 0 ? 1 : 0;
  let idx: i32 = g.portVarCount;
  g.pvVarIdPtr[idx] = varId;
  g.pvSlotPtr[idx] = slotIdx;
  g.pvIsFlowPtr[idx] = isFlow;
  g.pvIsStreamPtr[idx] = isStream;
  g.pvNextPtr[idx] = g.varListHeadPtr[portId];
  g.varListHeadPtr[portId] = idx;
  g.portVarCount = idx + 1;
}

function ufFind(parent: ptr<i32>, x: i32): i32 {
  let r: i32 = x;
  while (parent[r] != r) r = parent[r];
  let cur: i32 = x;
  while (cur != r) {
    let nxt: i32 = parent[cur];
    parent[cur] = r;
    cur = nxt;
  }
  return r;
}

function ensureFlowBufs(g: ConnectGraph): void {
  if ((g.flowParentPtr as usize) != 0) return;
  g.flowCap = INIT_FLOW_NODES;
  g.flowParentPtr = growIntBuf(0 as ptr<i32>, 0, INIT_FLOW_NODES, -2);
  g.flowPortPtr = stdAlloc(INIT_FLOW_NODES * 4) as ptr<i32>;
  g.flowScopePtr = stdAlloc(INIT_FLOW_NODES * 4) as ptr<i32>;
  g.flowSignPtr = stdAlloc(INIT_FLOW_NODES * 4) as ptr<i32>;
  g.flowNextPtr = growIntBuf(0 as ptr<i32>, 0, INIT_FLOW_NODES, -1);
  g.portFlowHeadPtr = growIntBuf(0 as ptr<i32>, 0, g.portCap, -1);
}

function findOrAddFlowNode(g: ConnectGraph, portId: i32, scopeId: i32, sign: i32): i32 {
  ensureFlowBufs(g);
  let cur: i32 = g.portFlowHeadPtr[portId];
  while (cur >= 0) {
    if (g.flowScopePtr[cur] == scopeId && g.flowSignPtr[cur] == sign) return cur;
    cur = g.flowNextPtr[cur];
  }
  if (g.flowCount >= g.flowCap) {
    let oc: i32 = g.flowCap;
    let nc: i32 = oc * 2;
    g.flowParentPtr = growIntBuf(g.flowParentPtr, oc, nc, -2);
    g.flowPortPtr = growIntBuf(g.flowPortPtr, oc, nc, 0);
    g.flowScopePtr = growIntBuf(g.flowScopePtr, oc, nc, 0);
    g.flowSignPtr = growIntBuf(g.flowSignPtr, oc, nc, 0);
    g.flowNextPtr = growIntBuf(g.flowNextPtr, oc, nc, -1);
    g.flowCap = nc;
  }
  let id: i32 = g.flowCount;
  g.flowCount = id + 1;
  g.flowParentPtr[id] = id;
  g.flowPortPtr[id] = portId;
  g.flowScopePtr[id] = scopeId;
  g.flowSignPtr[id] = sign;
  g.flowNextPtr[id] = g.portFlowHeadPtr[portId];
  g.portFlowHeadPtr[portId] = id;
  return id;
}

export fn cgConnectScoped(gp: usize, scopeId: i32, portA: i32, signA: i32, portB: i32, signB: i32): void {
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  if (portA < 0 || portB < 0 || portA >= g.portCount || portB >= g.portCount) return;
  g.portDegreePtr[portA] += 1;
  g.portDegreePtr[portB] += 1;
  let ra: i32 = ufFind(g.parentPtr, portA);
  let rb: i32 = ufFind(g.parentPtr, portB);
  if (ra != rb) g.parentPtr[rb] = ra;
  let fa: i32 = findOrAddFlowNode(g, portA, scopeId, signA);
  let fb: i32 = findOrAddFlowNode(g, portB, scopeId, signB);
  if (fa >= 0 && fb >= 0) {
    let rfa: i32 = ufFind(g.flowParentPtr, fa);
    let rfb: i32 = ufFind(g.flowParentPtr, fb);
    if (rfa != rfb) g.flowParentPtr[rfb] = rfa;
  }
}

export fn cgConnect(gp: usize, portA: i32, portB: i32): void {
  cgConnectScoped(gp, 0, portA, 1, portB, 1);
}

// Overdetermined connector spanning-tree helpers (Connections.root / Connections.branch)
export fn cgMarkRoot(gp: usize, portId: i32): void {
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  if (portId < 0 || portId >= g.portCount || g.rootCount >= g.portCap) return;
  g.rootPortPtr[g.rootCount] = portId;
  g.rootCount += 1;
}

export fn cgIsRoot(gp: usize, portId: i32): bool {
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  if (portId < 0 || portId >= g.portCount) return false;
  for (let i: i32 = 0; i < g.rootCount; i += 1) {
    if (g.rootPortPtr[i] == portId) return true;
  }
  return false;
}

export fn cgPortDegree(gp: usize, portId: i32): i32 {
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  if (portId < 0 || portId >= g.portCount) return 0;
  return g.portDegreePtr[portId];
}

function findPortSlotVar(g: ConnectGraph, portId: i32, slotIdx: i32, wantStream: i32, wantFlow: i32): i32 {
  let cur: i32 = g.varListHeadPtr[portId];
  while (cur >= 0) {
    let matchSlot: bool = slotIdx < 0 || g.pvSlotPtr[cur] == slotIdx;
    if (matchSlot && g.pvIsStreamPtr[cur] == wantStream && g.pvIsFlowPtr[cur] == wantFlow) {
      return g.pvVarIdPtr[cur];
    }
    cur = g.pvNextPtr[cur];
  }
  return -1;
}

export fn cgFindVarSlot(gp: usize, portId: i32, varId: i32): i32 {
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  if (portId < 0 || portId >= g.portCount || varId < 0) return -1;
  let cur: i32 = g.varListHeadPtr[portId];
  while (cur >= 0) {
    if (g.pvVarIdPtr[cur] == varId) return g.pvSlotPtr[cur];
    cur = g.pvNextPtr[cur];
  }
  return -1;
}

export fn cgBuildInStreamExpr(gp: usize, portId: i32, slotIdx: i32): i32 {
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  if (portId < 0 || portId >= g.portCount) return -1;
  let root: i32 = ufFind(g.parentPtr, portId);
  let peerCount: i32 = 0;
  let singlePeerVar: i32 = -1;
  let numExpr: i32 = -1;
  let denExpr: i32 = -1;
  for (let q: i32 = 0; q < g.portCount; q += 1) {
    if (q == portId || ufFind(g.parentPtr, q) != root) continue;
    let sVar: i32 = findPortSlotVar(g, q, slotIdx, 1, 0);
    if (sVar < 0) sVar = findPortSlotVar(g, q, -1, 1, 0);
    if (sVar < 0) continue;
    peerCount += 1;
    singlePeerVar = sVar;
    let fVar: i32 = findPortSlotVar(g, q, -1, 0, 1);
    if (fVar >= 0) {
      let w: i32 = dbExprCall(g.daePtr, DB_FN_MAX, dbExprNeg(g.daePtr, dbExprVar(g.daePtr, fVar)), dbExprReal(g.daePtr, 0.0));
      let term: i32 = dbExprBin(g.daePtr, DB_OP_MUL, w, dbExprVar(g.daePtr, sVar));
      numExpr = numExpr < 0 ? term : dbExprBin(g.daePtr, DB_OP_ADD, numExpr, term);
      denExpr = denExpr < 0 ? w : dbExprBin(g.daePtr, DB_OP_ADD, denExpr, w);
    }
  }
  if (peerCount == 0) return -1;
  if (peerCount == 1) return dbExprVar(g.daePtr, singlePeerVar);
  if (numExpr >= 0 && denExpr >= 0) {
    let safeDen: i32 = dbExprCall(g.daePtr, DB_FN_MAX, denExpr, dbExprReal(g.daePtr, 1e-12));
    return dbExprBin(g.daePtr, DB_OP_DIV, numExpr, safeDen);
  }
  return dbExprVar(g.daePtr, singlePeerVar);
}

export fn cgBuildActualStreamExpr(gp: usize, portId: i32, slotIdx: i32): i32 {
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  if (portId < 0 || portId >= g.portCount) return -1;
  let selfStream: i32 = findPortSlotVar(g, portId, slotIdx, 1, 0);
  if (selfStream < 0) selfStream = findPortSlotVar(g, portId, -1, 1, 0);
  let selfFlow: i32 = findPortSlotVar(g, portId, -1, 0, 1);
  let inSt: i32 = cgBuildInStreamExpr(gp, portId, slotIdx);
  if (selfStream < 0) return inSt;
  if (inSt < 0 || selfFlow < 0) return dbExprVar(g.daePtr, selfStream);
  let cond: i32 = dbExprBin(g.daePtr, DB_OP_GE, dbExprVar(g.daePtr, selfFlow), dbExprReal(g.daePtr, 0.0));
  return dbExprIf(g.daePtr, cond, dbExprVar(g.daePtr, selfStream), inSt);
}

// Returns true if adding (portA, portB) forms a spanning-tree edge (not a cycle).
export fn cgBranch(gp: usize, portA: i32, portB: i32): bool {
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  if (portA < 0 || portB < 0 || portA >= g.portCount || portB >= g.portCount) return false;
  let ra: i32 = ufFind(g.overdetParentPtr, portA);
  let rb: i32 = ufFind(g.overdetParentPtr, portB);
  if (ra == rb) return false;
  g.overdetParentPtr[rb] = ra;
  return true;
}

export fn cgEmitEquations(gp: usize): i32 {
  let g: ConnectGraph = changetype<ConnectGraph>(gp);
  let emitted: i32 = 0;

  // Find max slot index across all port vars
  let maxSlot: i32 = -1;
  for (let i: i32 = 0; i < g.portVarCount; i += 1) {
    if (g.pvSlotPtr[i] > maxSlot) maxSlot = g.pvSlotPtr[i];
  }
  if (maxSlot < 0) return 0;

  let cap: i32 = g.portCount > 0 ? g.portCount : 1;
  let groupVars: ptr<i32> = stdAlloc(cap * 4) as ptr<i32>;
  let groupSigns: ptr<i32> = stdAlloc(cap * 4) as ptr<i32>;
  // 1. Potential (across) variables: global equality chains per port equivalence class
  for (let root: i32 = 0; root < g.portCount; root += 1) {
    if (ufFind(g.parentPtr, root) != root) continue;
    for (let slot: i32 = 0; slot <= maxSlot; slot += 1) {
      let cnt: i32 = 0;
      let isFlow: i32 = 0;
      let isStream: i32 = 0;
      for (let p: i32 = 0; p < g.portCount; p += 1) {
        if (ufFind(g.parentPtr, p) != root) continue;
        let cur: i32 = g.varListHeadPtr[p];
        while (cur >= 0) {
          if (g.pvSlotPtr[cur] == slot) {
            groupVars[cnt] = g.pvVarIdPtr[cur];
            isFlow = g.pvIsFlowPtr[cur];
            isStream = g.pvIsStreamPtr[cur];
            cnt += 1;
            break;
          }
          cur = g.pvNextPtr[cur];
        }
      }
      if (isFlow == 0 && isStream == 0 && cnt >= 2) {
        for (let k: i32 = 0; k + 1 < cnt; k += 1) {
          let l: i32 = dbExprVar(g.daePtr, groupVars[k]);
          let r: i32 = dbExprVar(g.daePtr, groupVars[k + 1]);
          dbAddEq(g.daePtr, DB_EQ_SIMPLE, l, r, 0);
          emitted += 1;
        }
      }
    }
  }
  // 2. Flow (through) variables: Kirchhoff sum-to-zero per scoped flow set with inside/outside sign
  if (g.flowCount > 0) {
    for (let froot: i32 = 0; froot < g.flowCount; froot += 1) {
      if (ufFind(g.flowParentPtr, froot) != froot) continue;
      for (let slot: i32 = 0; slot <= maxSlot; slot += 1) {
        let cnt: i32 = 0;
        for (let fi: i32 = 0; fi < g.flowCount; fi += 1) {
          if (ufFind(g.flowParentPtr, fi) != froot) continue;
          let p: i32 = g.flowPortPtr[fi];
          let sgn: i32 = g.flowSignPtr[fi];
          let cur: i32 = g.varListHeadPtr[p];
          while (cur >= 0) {
            if (g.pvSlotPtr[cur] == slot && g.pvIsFlowPtr[cur] != 0) {
              groupVars[cnt] = g.pvVarIdPtr[cur];
              groupSigns[cnt] = sgn;
              cnt += 1;
              break;
            }
            cur = g.pvNextPtr[cur];
          }
        }
        if (cnt > 0) {
          let v0: i32 = dbExprVar(g.daePtr, groupVars[0]);
          let sumExpr: i32 = groupSigns[0] < 0 ? dbExprNeg(g.daePtr, v0) : v0;
          for (let k: i32 = 1; k < cnt; k += 1) {
            let vk: i32 = dbExprVar(g.daePtr, groupVars[k]);
            let term: i32 = groupSigns[k] < 0 ? dbExprNeg(g.daePtr, vk) : vk;
            sumExpr = dbExprBin(g.daePtr, DB_OP_ADD, sumExpr, term);
          }
          let zeroExpr: i32 = dbExprReal(g.daePtr, 0.0);
          dbAddEq(g.daePtr, DB_EQ_SIMPLE, sumExpr, zeroExpr, 0);
          emitted += 1;
        }
      }
    }
  }
  return emitted;
}
