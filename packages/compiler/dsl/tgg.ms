// SPDX-License-Identifier: AGPL-3.0-or-later
// DPO Graph Rewriting Kernel, TGG Bytecode VM & Incremental Reconciler
// Ported from packages/dsl/src/codegen/runtime/polyglot/{dpo_kernel,tgg_bytecode_vm,tgg_reconciler}.ts
import { alloc } from "../stage0/arena";

export const DPO_NODE_STRIDE: i32 = 4;
export const DPO_NODE_TYPE: i32 = 0;          // u16 type | u16 flags
export const DPO_NODE_DEGREE: i32 = 1;        // total incident edges
export const DPO_NODE_FIRST_EDGE: i32 = 2;    // 1-based first edge in incident list
export const DPO_NODE_FREELIST_NEXT: i32 = 3; // 1-based next free node slot

export const DPO_EDGE_STRIDE: i32 = 4;
export const DPO_EDGE_SOURCE: i32 = 0;
export const DPO_EDGE_TARGET: i32 = 1;
export const DPO_EDGE_TYPE: i32 = 2;          // u16 edgeType | u16 flags
export const DPO_EDGE_NEXT: i32 = 3;          // 1-based next edge in incident list

export const DPO_FLAG_ACTIVE: u32 = 1;
export const DPO_FLAG_TOMBSTONE: u32 = 2;
export const DPO_FLAG_PRESERVED: u32 = 4;

export const DPO_STATUS_SUCCESS: i32 = 0;
export const DPO_STATUS_DANGLING_EDGE_VIOLATION: i32 = 1;
export const DPO_STATUS_IDENTIFICATION_VIOLATION: i32 = 2;
export const DPO_STATUS_MATCH_NOT_FOUND: i32 = 3;

export const TGG_OP_GUARD_SRC_U32: u32 = 1;
export const TGG_OP_GUARD_TGT_U32: u32 = 3;
export const TGG_OP_NAC_SRC_CHILD: u32 = 5;
export const TGG_OP_COPY_BIND_U32: u32 = 6;
export const TGG_OP_SET_SRC_CONST_U32: u32 = 8;
export const TGG_OP_SET_TGT_CONST_U32: u32 = 10;
export const TGG_OP_EQ_U32: u32 = 12;
export const TGG_OP_DEFAULT_TGT_U32: u32 = 14;
export const TGG_OP_TYPE_MAP_ENTRY: u32 = 16;
export const TGG_OP_COMPLEMENT_FIELD: u32 = 27;

export const CORR_FLAG_SYNCED: u32 = 1;
export const CORR_FLAG_CONFLICT: u32 = 2;

export const RECONCILE_STRATEGY_SMT: u32 = 0;
export const RECONCILE_STRATEGY_SOURCE_WINS: u32 = 1;
export const RECONCILE_STRATEGY_TARGET_WINS: u32 = 2;
export const RECONCILE_STRATEGY_NARROWER_RANGE: u32 = 3;
export const RECONCILE_STRATEGY_PHYSICS_SIMPLEX: u32 = 4;

export struct DpoGraph {
  nodesPtr: ptr<u32>;
  edgesPtr: ptr<u32>;
  nodeCount: i32;
  nodeCap: i32;
  edgeCount: i32;
  edgeCap: i32;
  freeNodeHead: u32;
  freeEdgeHead: u32;
  topologyVersion: u32;
  propNodePtr: ptr<i32>;
  propKeyPtr: ptr<u32>;
  propValPtr: ptr<u32>;
  propCount: i32;
  propCap: i32;
}

export struct TggRule {
  ruleId: i32;
  srcTypeHash: i32;
  tgtTypeHash: i32;
  priority: i32;
  opStart: i32;
  opCount: i32;
}

export struct TggOp {
  opcode: u32;
  argA: u32;
  argB: u32;
  argC: u32;
  argD: u32;
}

export struct TggCorr {
  srcNodeId: i32;
  tgtNodeId: i32;
  ruleId: i32;
  flags: u32;
  complementVal: u32;
}

export struct TggVm {
  srcGraphPtr: usize;
  tgtGraphPtr: usize;
  rulesPtr: usize;
  ruleCount: i32;
  ruleCap: i32;
  opsPtr: usize;
  opCount: i32;
  opCap: i32;
  corrPtr: usize;
  corrCount: i32;
  corrCap: i32;
}

export function dpoGraphNew(initNodes: i32, initEdges: i32): usize {
  let nCap: i32 = initNodes > 16 ? initNodes : 256;
  let eCap: i32 = initEdges > 16 ? initEdges : 512;
  let pCap: i32 = 512;
  let gPtr: usize = alloc(sizeof(DpoGraph));
  let g: DpoGraph = changetype<DpoGraph>(gPtr);
  g.nodesPtr = alloc(nCap * DPO_NODE_STRIDE * 4) as ptr<u32>;
  g.edgesPtr = alloc(eCap * DPO_EDGE_STRIDE * 4) as ptr<u32>;
  g.nodeCount = 0;
  g.nodeCap = nCap;
  g.edgeCount = 0;
  g.edgeCap = eCap;
  g.freeNodeHead = 0;
  g.freeEdgeHead = 0;
  g.topologyVersion = 1;
  g.propNodePtr = alloc(pCap * 4) as ptr<i32>;
  g.propKeyPtr = alloc(pCap * 4) as ptr<u32>;
  g.propValPtr = alloc(pCap * 4) as ptr<u32>;
  g.propCount = 0;
  g.propCap = pCap;
  return gPtr;
}

function dpoGrowNodes(g: DpoGraph): void {
  let newCap: i32 = g.nodeCap * 2;
  let newBuf: ptr<u32> = alloc(newCap * DPO_NODE_STRIDE * 4) as ptr<u32>;
  let words: i32 = g.nodeCount * DPO_NODE_STRIDE;
  for (let i: i32 = 0; i < words; i++) {
    newBuf[i] = g.nodesPtr[i];
  }
  g.nodesPtr = newBuf;
  g.nodeCap = newCap;
}

function dpoGrowEdges(g: DpoGraph): void {
  let newCap: i32 = g.edgeCap * 2;
  let newBuf: ptr<u32> = alloc(newCap * DPO_EDGE_STRIDE * 4) as ptr<u32>;
  let words: i32 = g.edgeCount * DPO_EDGE_STRIDE;
  for (let i: i32 = 0; i < words; i++) {
    newBuf[i] = g.edgesPtr[i];
  }
  g.edgesPtr = newBuf;
  g.edgeCap = newCap;
}

export function dpoIsNodeActive(graphPtr: usize, nodeId: i32): bool {
  if (graphPtr == 0) return false;
  let g: DpoGraph = changetype<DpoGraph>(graphPtr);
  if (nodeId <= 0 || nodeId > g.nodeCount) return false;
  let off: i32 = (nodeId - 1) * DPO_NODE_STRIDE;
  let flags: u32 = g.nodesPtr[off + DPO_NODE_TYPE] & 0xffff;
  return (flags & DPO_FLAG_ACTIVE) != 0 && (flags & DPO_FLAG_TOMBSTONE) == 0;
}

export function dpoGetNodeType(graphPtr: usize, nodeId: i32): i32 {
  if (graphPtr == 0) return 0;
  let g: DpoGraph = changetype<DpoGraph>(graphPtr);
  if (nodeId <= 0 || nodeId > g.nodeCount) return 0;
  let off: i32 = (nodeId - 1) * DPO_NODE_STRIDE;
  return ((g.nodesPtr[off + DPO_NODE_TYPE] >> 16) & 0xffff) as i32;
}

export function dpoGetNodeDegree(graphPtr: usize, nodeId: i32): i32 {
  if (graphPtr == 0) return 0;
  let g: DpoGraph = changetype<DpoGraph>(graphPtr);
  if (nodeId <= 0 || nodeId > g.nodeCount) return 0;
  let off: i32 = (nodeId - 1) * DPO_NODE_STRIDE;
  return g.nodesPtr[off + DPO_NODE_DEGREE] as i32;
}

export function dpoAddNode(graphPtr: usize, typeHash: i32): i32 {
  if (graphPtr == 0) return 0;
  let g: DpoGraph = changetype<DpoGraph>(graphPtr);
  let slot: i32 = 0;
  if (g.freeNodeHead != 0) {
    slot = (g.freeNodeHead as i32) - 1;
    let off: i32 = slot * DPO_NODE_STRIDE;
    g.freeNodeHead = g.nodesPtr[off + DPO_NODE_FREELIST_NEXT];
  } else {
    if (g.nodeCount >= g.nodeCap) dpoGrowNodes(g);
    slot = g.nodeCount;
    g.nodeCount += 1;
  }
  let off: i32 = slot * DPO_NODE_STRIDE;
  let th: u32 = (typeHash as u32) & 0xffff;
  g.nodesPtr[off + DPO_NODE_TYPE] = (th << 16) | DPO_FLAG_ACTIVE;
  g.nodesPtr[off + DPO_NODE_DEGREE] = 0;
  g.nodesPtr[off + DPO_NODE_FIRST_EDGE] = 0;
  g.nodesPtr[off + DPO_NODE_FREELIST_NEXT] = 0;
  g.topologyVersion += 1;
  return slot + 1;
}

export function dpoAddEdge(graphPtr: usize, srcId: i32, tgtId: i32, edgeType: i32): i32 {
  if (!dpoIsNodeActive(graphPtr, srcId) || !dpoIsNodeActive(graphPtr, tgtId)) return 0;
  let g: DpoGraph = changetype<DpoGraph>(graphPtr);
  let edgeSlot: i32 = 0;
  if (g.freeEdgeHead != 0) {
    edgeSlot = (g.freeEdgeHead as i32) - 1;
    g.freeEdgeHead = g.edgesPtr[edgeSlot * DPO_EDGE_STRIDE + DPO_EDGE_NEXT];
  } else {
    if (g.edgeCount >= g.edgeCap) dpoGrowEdges(g);
    edgeSlot = g.edgeCount;
    g.edgeCount += 1;
  }

  let eOff: i32 = edgeSlot * DPO_EDGE_STRIDE;
  let sOff: i32 = (srcId - 1) * DPO_NODE_STRIDE;
  let oldHead: u32 = g.nodesPtr[sOff + DPO_NODE_FIRST_EDGE];

  let et: u32 = (edgeType as u32) & 0xffff;
  g.edgesPtr[eOff + DPO_EDGE_SOURCE] = srcId as u32;
  g.edgesPtr[eOff + DPO_EDGE_TARGET] = tgtId as u32;
  g.edgesPtr[eOff + DPO_EDGE_TYPE] = (et << 16) | DPO_FLAG_ACTIVE;
  g.edgesPtr[eOff + DPO_EDGE_NEXT] = oldHead;

  g.nodesPtr[sOff + DPO_NODE_FIRST_EDGE] = (edgeSlot + 1) as u32;
  g.nodesPtr[sOff + DPO_NODE_DEGREE] = g.nodesPtr[sOff + DPO_NODE_DEGREE] + 1;

  let tOff: i32 = (tgtId - 1) * DPO_NODE_STRIDE;
  g.nodesPtr[tOff + DPO_NODE_DEGREE] = g.nodesPtr[tOff + DPO_NODE_DEGREE] + 1;
  g.topologyVersion += 1;
  return edgeSlot + 1;
}

export function dpoCheckDanglingEdge(graphPtr: usize, nodeId: i32, matchedIncidentDegree: i32): bool {
  if (!dpoIsNodeActive(graphPtr, nodeId)) return false;
  return dpoGetNodeDegree(graphPtr, nodeId) == matchedIncidentDegree;
}

export function dpoCheckIdentification(nodeId1: i32, isPreserved1: bool, nodeId2: i32, isPreserved2: bool): bool {
  if (nodeId1 == nodeId2) return isPreserved1 && isPreserved2;
  return true;
}

export function dpoDeleteEdge(graphPtr: usize, edgeId: i32): bool {
  if (graphPtr == 0) return false;
  let g: DpoGraph = changetype<DpoGraph>(graphPtr);
  if (edgeId <= 0 || edgeId > g.edgeCount) return false;
  let edgeSlot: i32 = edgeId - 1;
  let eOff: i32 = edgeSlot * DPO_EDGE_STRIDE;
  let edgeMeta: u32 = g.edgesPtr[eOff + DPO_EDGE_TYPE];
  let flags: u32 = edgeMeta & 0xffff;
  if ((flags & DPO_FLAG_ACTIVE) == 0 || (flags & DPO_FLAG_TOMBSTONE) != 0) return false;

  let newFlags: u32 = (flags | DPO_FLAG_TOMBSTONE) & ~DPO_FLAG_ACTIVE;
  g.edgesPtr[eOff + DPO_EDGE_TYPE] = (edgeMeta & 0xffff0000) | newFlags;
  g.topologyVersion += 1;

  let srcId: i32 = g.edgesPtr[eOff + DPO_EDGE_SOURCE] as i32;
  let tgtId: i32 = g.edgesPtr[eOff + DPO_EDGE_TARGET] as i32;
  let nextEdgeId: u32 = g.edgesPtr[eOff + DPO_EDGE_NEXT];

  if (srcId > 0 && srcId <= g.nodeCount) {
    let sOff: i32 = (srcId - 1) * DPO_NODE_STRIDE;
    let head: u32 = g.nodesPtr[sOff + DPO_NODE_FIRST_EDGE];
    if (head == (edgeId as u32)) {
      g.nodesPtr[sOff + DPO_NODE_FIRST_EDGE] = nextEdgeId;
    } else {
      let prevId: u32 = head;
      while (prevId != 0) {
        let pOff: i32 = ((prevId as i32) - 1) * DPO_NODE_STRIDE;
        let currId: u32 = g.edgesPtr[pOff + DPO_EDGE_NEXT];
        if (currId == (edgeId as u32)) {
          g.edgesPtr[pOff + DPO_EDGE_NEXT] = nextEdgeId;
          break;
        }
        prevId = currId;
      }
    }
    let sDeg: u32 = g.nodesPtr[sOff + DPO_NODE_DEGREE];
    if (sDeg > 0) g.nodesPtr[sOff + DPO_NODE_DEGREE] = sDeg - 1;
  }

  if (tgtId > 0 && tgtId <= g.nodeCount) {
    let tOff: i32 = (tgtId - 1) * DPO_NODE_STRIDE;
    let tDeg: u32 = g.nodesPtr[tOff + DPO_NODE_DEGREE];
    if (tDeg > 0) g.nodesPtr[tOff + DPO_NODE_DEGREE] = tDeg - 1;
  }

  g.edgesPtr[eOff + DPO_EDGE_NEXT] = g.freeEdgeHead;
  g.freeEdgeHead = (edgeSlot + 1) as u32;
  return true;
}

export function dpoDeleteNode(graphPtr: usize, nodeId: i32): bool {
  if (!dpoIsNodeActive(graphPtr, nodeId)) return false;
  let g: DpoGraph = changetype<DpoGraph>(graphPtr);
  for (let eSlot: i32 = 0; eSlot < g.edgeCount; eSlot++) {
    let eOff: i32 = eSlot * DPO_EDGE_STRIDE;
    let eFlags: u32 = g.edgesPtr[eOff + DPO_EDGE_TYPE] & 0xffff;
    if ((eFlags & DPO_FLAG_ACTIVE) != 0 && (eFlags & DPO_FLAG_TOMBSTONE) == 0) {
      let sId: i32 = g.edgesPtr[eOff + DPO_EDGE_SOURCE] as i32;
      let tId: i32 = g.edgesPtr[eOff + DPO_EDGE_TARGET] as i32;
      if (sId == nodeId || tId == nodeId) {
        dpoDeleteEdge(graphPtr, eSlot + 1);
      }
    }
  }
  let slot: i32 = nodeId - 1;
  let off: i32 = slot * DPO_NODE_STRIDE;
  let nodeMeta: u32 = g.nodesPtr[off + DPO_NODE_TYPE];
  let flags: u32 = ((nodeMeta & 0xffff) | DPO_FLAG_TOMBSTONE) & ~DPO_FLAG_ACTIVE;
  g.nodesPtr[off + DPO_NODE_TYPE] = (nodeMeta & 0xffff0000) | flags;
  g.nodesPtr[off + DPO_NODE_DEGREE] = 0;
  g.nodesPtr[off + DPO_NODE_FIRST_EDGE] = 0;
  g.nodesPtr[off + DPO_NODE_FREELIST_NEXT] = g.freeNodeHead;
  g.freeNodeHead = (slot + 1) as u32;
  g.topologyVersion += 1;
  return true;
}

export function dpoRewireEdgeTarget(graphPtr: usize, edgeId: i32, newTargetId: i32): bool {
  if (graphPtr == 0 || !dpoIsNodeActive(graphPtr, newTargetId)) return false;
  let g: DpoGraph = changetype<DpoGraph>(graphPtr);
  if (edgeId <= 0 || edgeId > g.edgeCount) return false;
  let eOff: i32 = (edgeId - 1) * DPO_EDGE_STRIDE;
  let flags: u32 = g.edgesPtr[eOff + DPO_EDGE_TYPE] & 0xffff;
  if ((flags & DPO_FLAG_ACTIVE) == 0 || (flags & DPO_FLAG_TOMBSTONE) != 0) return false;

  let oldTgtId: i32 = g.edgesPtr[eOff + DPO_EDGE_TARGET] as i32;
  if (oldTgtId == newTargetId) return true;
  if (oldTgtId > 0 && oldTgtId <= g.nodeCount) {
    let oldOff: i32 = (oldTgtId - 1) * DPO_NODE_STRIDE + DPO_NODE_DEGREE;
    if (g.nodesPtr[oldOff] > 0) g.nodesPtr[oldOff] = g.nodesPtr[oldOff] - 1;
  }
  g.edgesPtr[eOff + DPO_EDGE_TARGET] = newTargetId as u32;
  let newOff: i32 = (newTargetId - 1) * DPO_NODE_STRIDE + DPO_NODE_DEGREE;
  g.nodesPtr[newOff] = g.nodesPtr[newOff] + 1;
  g.topologyVersion += 1;
  return true;
}

export function dpoSetProp(graphPtr: usize, nodeId: i32, propHash: u32, val: u32): void {
  if (graphPtr == 0 || nodeId <= 0) return;
  let g: DpoGraph = changetype<DpoGraph>(graphPtr);
  for (let i: i32 = 0; i < g.propCount; i++) {
    if (g.propNodePtr[i] == nodeId && g.propKeyPtr[i] == propHash) {
      g.propValPtr[i] = val;
      return;
    }
  }
  if (g.propCount >= g.propCap) {
    let newCap: i32 = g.propCap * 2;
    let nn: ptr<i32> = alloc(newCap * 4) as ptr<i32>;
    let nk: ptr<u32> = alloc(newCap * 4) as ptr<u32>;
    let nv: ptr<u32> = alloc(newCap * 4) as ptr<u32>;
    for (let i: i32 = 0; i < g.propCount; i++) {
      nn[i] = g.propNodePtr[i];
      nk[i] = g.propKeyPtr[i];
      nv[i] = g.propValPtr[i];
    }
    g.propNodePtr = nn;
    g.propKeyPtr = nk;
    g.propValPtr = nv;
    g.propCap = newCap;
  }
  let idx: i32 = g.propCount;
  g.propNodePtr[idx] = nodeId;
  g.propKeyPtr[idx] = propHash;
  g.propValPtr[idx] = val;
  g.propCount += 1;
}

export function dpoGetProp(graphPtr: usize, nodeId: i32, propHash: u32): u32 {
  if (graphPtr == 0 || nodeId <= 0) return 0;
  let g: DpoGraph = changetype<DpoGraph>(graphPtr);
  for (let i: i32 = 0; i < g.propCount; i++) {
    if (g.propNodePtr[i] == nodeId && g.propKeyPtr[i] == propHash) {
      return g.propValPtr[i];
    }
  }
  return 0;
}

export function dpoApplyRule(
  graphPtr: usize,
  delNodesPtr: ptr<i32>,
  delNodeMatchedDegsPtr: ptr<i32>,
  delNodeCount: i32,
  delEdgesPtr: ptr<i32>,
  delEdgeCount: i32,
  addNodeTypesPtr: ptr<i32>,
  addNodeCount: i32,
  outNewNodesPtr: ptr<i32>
): i32 {
  if (graphPtr == 0) return DPO_STATUS_MATCH_NOT_FOUND;
  for (let i: i32 = 0; i < delNodeCount; i++) {
    let nid: i32 = delNodesPtr[i];
    if (!dpoIsNodeActive(graphPtr, nid)) return DPO_STATUS_MATCH_NOT_FOUND;
    if (!dpoCheckDanglingEdge(graphPtr, nid, delNodeMatchedDegsPtr[i])) {
      return DPO_STATUS_DANGLING_EDGE_VIOLATION;
    }
  }
  for (let i: i32 = 0; i < delEdgeCount; i++) {
    dpoDeleteEdge(graphPtr, delEdgesPtr[i]);
  }
  for (let i: i32 = 0; i < delNodeCount; i++) {
    dpoDeleteNode(graphPtr, delNodesPtr[i]);
  }
  for (let i: i32 = 0; i < addNodeCount; i++) {
    let created: i32 = dpoAddNode(graphPtr, addNodeTypesPtr[i]);
    if (outNewNodesPtr != (0 as ptr<i32>)) {
      outNewNodesPtr[i] = created;
    }
  }
  return DPO_STATUS_SUCCESS;
}

// --- TGG Bytecode VM & Reconciler ---

export function tggVmNew(srcGraphPtr: usize, tgtGraphPtr: usize): usize {
  let rCap: i32 = 64;
  let oCap: i32 = 256;
  let cCap: i32 = 256;
  let vmPtr: usize = alloc(sizeof(TggVm));
  let vm: TggVm = changetype<TggVm>(vmPtr);
  vm.srcGraphPtr = srcGraphPtr;
  vm.tgtGraphPtr = tgtGraphPtr;
  vm.rulesPtr = alloc(rCap * sizeof(TggRule));
  vm.ruleCount = 0;
  vm.ruleCap = rCap;
  vm.opsPtr = alloc(oCap * sizeof(TggOp));
  vm.opCount = 0;
  vm.opCap = oCap;
  vm.corrPtr = alloc(cCap * sizeof(TggCorr));
  vm.corrCount = 0;
  vm.corrCap = cCap;
  return vmPtr;
}

export function tggVmAddRule(vmPtr: usize, srcTypeHash: i32, tgtTypeHash: i32, priority: i32): i32 {
  if (vmPtr == 0) return -1;
  let vm: TggVm = changetype<TggVm>(vmPtr);
  if (vm.ruleCount >= vm.ruleCap) {
    let newCap: i32 = vm.ruleCap * 2;
    let newBuf: usize = alloc(newCap * sizeof(TggRule));
    let bytes: i32 = vm.ruleCount * sizeof(TggRule);
    for (let i: i32 = 0; i < bytes; i++) {
      store<u8>(newBuf + (i as usize), load<u8>(vm.rulesPtr + (i as usize)));
    }
    vm.rulesPtr = newBuf;
    vm.ruleCap = newCap;
  }
  let rid: i32 = vm.ruleCount;
  vm.ruleCount += 1;
  let r: TggRule = changetype<TggRule>(vm.rulesPtr + ((rid * sizeof(TggRule)) as usize));
  r.ruleId = rid;
  r.srcTypeHash = srcTypeHash;
  r.tgtTypeHash = tgtTypeHash;
  r.priority = priority;
  r.opStart = vm.opCount;
  r.opCount = 0;
  return rid;
}

export function tggVmAddOp(vmPtr: usize, ruleId: i32, opcode: u32, a: u32, b: u32, c: u32, d: u32): i32 {
  if (vmPtr == 0) return -1;
  let vm: TggVm = changetype<TggVm>(vmPtr);
  if (ruleId < 0 || ruleId >= vm.ruleCount) return -1;
  if (vm.opCount >= vm.opCap) {
    let newCap: i32 = vm.opCap * 2;
    let newBuf: usize = alloc(newCap * sizeof(TggOp));
    let bytes: i32 = vm.opCount * sizeof(TggOp);
    for (let i: i32 = 0; i < bytes; i++) {
      store<u8>(newBuf + (i as usize), load<u8>(vm.opsPtr + (i as usize)));
    }
    vm.opsPtr = newBuf;
    vm.opCap = newCap;
  }
  let r: TggRule = changetype<TggRule>(vm.rulesPtr + ((ruleId * sizeof(TggRule)) as usize));
  if (r.opCount == 0) r.opStart = vm.opCount;
  let opIdx: i32 = vm.opCount;
  vm.opCount += 1;
  r.opCount += 1;
  let op: TggOp = changetype<TggOp>(vm.opsPtr + ((opIdx * sizeof(TggOp)) as usize));
  op.opcode = opcode;
  op.argA = a;
  op.argB = b;
  op.argC = c;
  op.argD = d;
  return opIdx;
}

function tggFindCorrBySource(vm: TggVm, srcNodeId: i32): i32 {
  for (let i: i32 = 0; i < vm.corrCount; i++) {
    let c: TggCorr = changetype<TggCorr>(vm.corrPtr + ((i * sizeof(TggCorr)) as usize));
    if (c.srcNodeId == srcNodeId) return c.tgtNodeId;
  }
  return 0;
}

function tggFindCorrByTarget(vm: TggVm, tgtNodeId: i32): i32 {
  for (let i: i32 = 0; i < vm.corrCount; i++) {
    let c: TggCorr = changetype<TggCorr>(vm.corrPtr + ((i * sizeof(TggCorr)) as usize));
    if (c.tgtNodeId == tgtNodeId) return c.srcNodeId;
  }
  return 0;
}

function tggRecordCorr(vm: TggVm, srcNodeId: i32, tgtNodeId: i32, ruleId: i32, compVal: u32): void {
  for (let i: i32 = 0; i < vm.corrCount; i++) {
    let c: TggCorr = changetype<TggCorr>(vm.corrPtr + ((i * sizeof(TggCorr)) as usize));
    if (c.srcNodeId == srcNodeId && c.tgtNodeId == tgtNodeId) {
      c.ruleId = ruleId;
      c.flags = CORR_FLAG_SYNCED;
      c.complementVal = compVal;
      return;
    }
  }
  if (vm.corrCount >= vm.corrCap) {
    let newCap: i32 = vm.corrCap * 2;
    let newBuf: usize = alloc(newCap * sizeof(TggCorr));
    let bytes: i32 = vm.corrCount * sizeof(TggCorr);
    for (let i: i32 = 0; i < bytes; i++) {
      store<u8>(newBuf + (i as usize), load<u8>(vm.corrPtr + (i as usize)));
    }
    vm.corrPtr = newBuf;
    vm.corrCap = newCap;
  }
  let idx: i32 = vm.corrCount;
  vm.corrCount += 1;
  let c: TggCorr = changetype<TggCorr>(vm.corrPtr + ((idx * sizeof(TggCorr)) as usize));
  c.srcNodeId = srcNodeId;
  c.tgtNodeId = tgtNodeId;
  c.ruleId = ruleId;
  c.flags = CORR_FLAG_SYNCED;
  c.complementVal = compVal;
}

export function tggVmExec(vmPtr: usize, ruleId: i32, nodeId: i32, forward: bool): i32 {
  if (vmPtr == 0 || nodeId <= 0) return 0;
  let vm: TggVm = changetype<TggVm>(vmPtr);
  if (ruleId < 0 || ruleId >= vm.ruleCount) return 0;
  let r: TggRule = changetype<TggRule>(vm.rulesPtr + ((ruleId * sizeof(TggRule)) as usize));

  if (forward) {
    let existing: i32 = tggFindCorrBySource(vm, nodeId);
    if (existing != 0) return existing;

    for (let i: i32 = 0; i < r.opCount; i++) {
      let op: TggOp = changetype<TggOp>(vm.opsPtr + (((r.opStart + i) * sizeof(TggOp)) as usize));
      if (op.opcode == TGG_OP_GUARD_SRC_U32) {
        if (dpoGetProp(vm.srcGraphPtr, nodeId, op.argA) != op.argB) return 0;
      }
    }

    let tgtNodeId: i32 = dpoAddNode(vm.tgtGraphPtr, r.tgtTypeHash);
    if (tgtNodeId <= 0) return 0;
    let compVal: u32 = 0;

    for (let i: i32 = 0; i < r.opCount; i++) {
      let op: TggOp = changetype<TggOp>(vm.opsPtr + (((r.opStart + i) * sizeof(TggOp)) as usize));
      if (op.opcode == TGG_OP_COPY_BIND_U32 || op.opcode == TGG_OP_EQ_U32) {
        let v: u32 = dpoGetProp(vm.srcGraphPtr, nodeId, op.argA);
        if (op.opcode == TGG_OP_COPY_BIND_U32 || v != 0) {
          dpoSetProp(vm.tgtGraphPtr, tgtNodeId, op.argB, v);
        }
      } else if (op.opcode == TGG_OP_SET_TGT_CONST_U32) {
        dpoSetProp(vm.tgtGraphPtr, tgtNodeId, op.argA, op.argB);
      } else if (op.opcode == TGG_OP_DEFAULT_TGT_U32) {
        if (dpoGetProp(vm.tgtGraphPtr, tgtNodeId, op.argA) == 0) {
          dpoSetProp(vm.tgtGraphPtr, tgtNodeId, op.argA, op.argB);
        }
      } else if (op.opcode == TGG_OP_TYPE_MAP_ENTRY) {
        let st: u32 = dpoGetProp(vm.srcGraphPtr, nodeId, op.argA);
        dpoSetProp(vm.tgtGraphPtr, tgtNodeId, op.argB, st == op.argC ? op.argD : st);
      } else if (op.opcode == TGG_OP_COMPLEMENT_FIELD) {
        compVal = dpoGetProp(vm.srcGraphPtr, nodeId, op.argA);
      }
    }
    tggRecordCorr(vm, nodeId, tgtNodeId, ruleId, compVal);
    return tgtNodeId;
  } else {
    let existing: i32 = tggFindCorrByTarget(vm, nodeId);
    if (existing != 0) return existing;

    for (let i: i32 = 0; i < r.opCount; i++) {
      let op: TggOp = changetype<TggOp>(vm.opsPtr + (((r.opStart + i) * sizeof(TggOp)) as usize));
      if (op.opcode == TGG_OP_GUARD_TGT_U32) {
        if (dpoGetProp(vm.tgtGraphPtr, nodeId, op.argA) != op.argB) return 0;
      }
    }

    let srcNodeId: i32 = dpoAddNode(vm.srcGraphPtr, r.srcTypeHash);
    if (srcNodeId <= 0) return 0;

    for (let i: i32 = 0; i < r.opCount; i++) {
      let op: TggOp = changetype<TggOp>(vm.opsPtr + (((r.opStart + i) * sizeof(TggOp)) as usize));
      if (op.opcode == TGG_OP_COPY_BIND_U32 || op.opcode == TGG_OP_EQ_U32) {
        let v: u32 = dpoGetProp(vm.tgtGraphPtr, nodeId, op.argB);
        if (op.opcode == TGG_OP_COPY_BIND_U32 || v != 0) {
          dpoSetProp(vm.srcGraphPtr, srcNodeId, op.argA, v);
        }
      } else if (op.opcode == TGG_OP_SET_SRC_CONST_U32) {
        dpoSetProp(vm.srcGraphPtr, srcNodeId, op.argA, op.argB);
      } else if (op.opcode == TGG_OP_TYPE_MAP_ENTRY) {
        let tt: u32 = dpoGetProp(vm.tgtGraphPtr, nodeId, op.argB);
        dpoSetProp(vm.srcGraphPtr, srcNodeId, op.argA, tt == op.argD ? op.argC : tt);
      }
    }
    tggRecordCorr(vm, srcNodeId, nodeId, ruleId, 0);
    return srcNodeId;
  }
}

export function tggReconcileForward(vmPtr: usize, sourceNodeId: i32): i32 {
  if (vmPtr == 0 || sourceNodeId <= 0) return 0;
  let vm: TggVm = changetype<TggVm>(vmPtr);
  let existing: i32 = tggFindCorrBySource(vm, sourceNodeId);
  if (existing != 0) return existing;

  let srcType: i32 = dpoGetNodeType(vm.srcGraphPtr, sourceNodeId);
  let bestRule: i32 = -1;
  let bestPrio: i32 = -2147483648;
  for (let i: i32 = 0; i < vm.ruleCount; i++) {
    let r: TggRule = changetype<TggRule>(vm.rulesPtr + ((i * sizeof(TggRule)) as usize));
    if (r.srcTypeHash == srcType && r.priority >= bestPrio) {
      bestPrio = r.priority;
      bestRule = i;
    }
  }
  if (bestRule < 0) return 0;
  return tggVmExec(vmPtr, bestRule, sourceNodeId, true);
}

export function tggReconcileBackward(vmPtr: usize, targetNodeId: i32): i32 {
  if (vmPtr == 0 || targetNodeId <= 0) return 0;
  let vm: TggVm = changetype<TggVm>(vmPtr);
  let existing: i32 = tggFindCorrByTarget(vm, targetNodeId);
  if (existing != 0) return existing;

  let tgtType: i32 = dpoGetNodeType(vm.tgtGraphPtr, targetNodeId);
  let bestRule: i32 = -1;
  let bestPrio: i32 = -2147483648;
  for (let i: i32 = 0; i < vm.ruleCount; i++) {
    let r: TggRule = changetype<TggRule>(vm.rulesPtr + ((i * sizeof(TggRule)) as usize));
    if (r.tgtTypeHash == tgtType && r.priority >= bestPrio) {
      bestPrio = r.priority;
      bestRule = i;
    }
  }
  if (bestRule < 0) return 0;
  return tggVmExec(vmPtr, bestRule, targetNodeId, false);
}

export function tggReconcileScalar(srcVal: f64, tgtVal: f64, strategy: u32): f64 {
  if (srcVal == tgtVal) return srcVal;
  if (strategy == RECONCILE_STRATEGY_SOURCE_WINS) return srcVal;
  if (strategy == RECONCILE_STRATEGY_TARGET_WINS) return tgtVal;
  if (strategy == RECONCILE_STRATEGY_NARROWER_RANGE) {
    let absSrc: f64 = srcVal < 0.0 ? -srcVal : srcVal;
    let absTgt: f64 = tgtVal < 0.0 ? -tgtVal : tgtVal;
    return absSrc <= absTgt ? srcVal : tgtVal;
  }
  if (strategy == RECONCILE_STRATEGY_PHYSICS_SIMPLEX) {
    return srcVal + (tgtVal - srcVal) * 0.5;
  }
  return srcVal;
}

export function tggReconcileInterval(srcMin: f64, srcMax: f64, tgtMin: f64, tgtMax: f64): f64 {
  if (srcMin > srcMax || tgtMin > tgtMax) return 0.0;
  let oMin: f64 = srcMin > tgtMin ? srcMin : tgtMin;
  let oMax: f64 = srcMax < tgtMax ? srcMax : tgtMax;
  if (oMin <= oMax) return oMin + (oMax - oMin) * 0.5;
  return 0.0;
}
