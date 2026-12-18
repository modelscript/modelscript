// SPDX-License-Identifier: AGPL-3.0-or-later
// In-Place Double-Pushout (DPO) Graph Rewriting Kernel, Gluing Verification & TGG Losslessness.
import { stdAlloc } from "../alloc/arena";

export const DPO_STATUS_OK: i32 = 0;
export const DPO_STATUS_DANGLING_EDGE: i32 = 1;
export const DPO_STATUS_IDENTIFICATION: i32 = 2;

export const DPO_FLAG_ACTIVE: i32 = 1;
export const DPO_FLAG_TOMBSTONE: i32 = 2;
export const DPO_FLAG_PRESERVED: i32 = 4;

export const TGG_PROVEN_LOSSLESS: i32 = 0;
export const TGG_LOSSLESS_WITH_COMPLEMENT: i32 = 1;
export const TGG_INFORMATION_LOSS: i32 = 2;

// 16 bytes per node
export struct DpoNode {
  flagsMeta: i32; // (nodeType << 8) | flags
  degree: i32;    // total incident active edges (in + out)
  firstEdge: i32; // 1-based head of outgoing edge list
  nextFree: i32;  // 1-based freelist link
}

// 16 bytes per edge
export struct DpoEdge {
  src: i32;       // 1-based node ID
  dst: i32;       // 1-based node ID
  flagsMeta: i32; // (edgeType << 8) | flags
  nextOut: i32;   // 1-based next outgoing edge or freelist link
}

export struct DpoGraph {
  nodesPtr: ptr<DpoNode>;
  nodeCap: i32;
  nodeCount: i32;
  liveNodes: i32;
  freeNodeHead: i32;
  edgesPtr: ptr<DpoEdge>;
  edgeCap: i32;
  edgeCount: i32;
  liveEdges: i32;
  freeEdgeHead: i32;
  topologyVersion: i32;
}

function dpoNodeAt(g: DpoGraph, nodeId: i32): DpoNode {
  return ((g.nodesPtr as usize) + (((nodeId - 1) * 16) as usize)) as DpoNode;
}

function dpoEdgeAt(g: DpoGraph, edgeId: i32): DpoEdge {
  return ((g.edgesPtr as usize) + (((edgeId - 1) * 16) as usize)) as DpoEdge;
}

export function dpoNewGraph(nodeCap: i32, edgeCap: i32): DpoGraph {
  let nc: i32 = nodeCap if nodeCap > 8 else 64;
  let ec: i32 = edgeCap if edgeCap > 8 else 128;
  let g: DpoGraph = stdAlloc(sizeof(DpoGraph)) as DpoGraph;
  g.nodeCap = nc;
  g.nodeCount = 0;
  g.liveNodes = 0;
  g.freeNodeHead = 0;
  g.nodesPtr = stdAlloc(nc * 16) as ptr<DpoNode>;

  g.edgeCap = ec;
  g.edgeCount = 0;
  g.liveEdges = 0;
  g.freeEdgeHead = 0;
  g.edgesPtr = stdAlloc(ec * 16) as ptr<DpoEdge>;
  g.topologyVersion = 0;
  return g;
}

export function dpoIsNodeActive(g: DpoGraph, nodeId: i32): bool {
  if ((g as usize) == 0 || nodeId <= 0 || nodeId > g.nodeCount) return false;
  let n: DpoNode = dpoNodeAt(g, nodeId);
  let flags: i32 = n.flagsMeta & 0xff;
  return (flags & DPO_FLAG_ACTIVE) != 0 && (flags & DPO_FLAG_TOMBSTONE) == 0;
}

export function dpoNodeType(g: DpoGraph, nodeId: i32): i32 {
  if (!dpoIsNodeActive(g, nodeId)) return -1;
  let n: DpoNode = dpoNodeAt(g, nodeId);
  return (n.flagsMeta >> 8) & 0xffffff;
}

export function dpoNodeDegree(g: DpoGraph, nodeId: i32): i32 {
  if (!dpoIsNodeActive(g, nodeId)) return -1;
  return dpoNodeAt(g, nodeId).degree;
}

export function dpoLiveNodeCount(g: DpoGraph): i32 {
  if ((g as usize) == 0) return 0;
  return g.liveNodes;
}

export function dpoLiveEdgeCount(g: DpoGraph): i32 {
  if ((g as usize) == 0) return 0;
  return g.liveEdges;
}

export function dpoCreateNode(g: DpoGraph, nodeType: i32): i32 {
  if ((g as usize) == 0) return 0;
  let id: i32 = 0;
  if (g.freeNodeHead > 0) {
    id = g.freeNodeHead;
    let recycled: DpoNode = dpoNodeAt(g, id);
    g.freeNodeHead = recycled.nextFree;
  } else {
    if (g.nodeCount >= g.nodeCap) return 0;
    g.nodeCount += 1;
    id = g.nodeCount;
  }
  let n: DpoNode = dpoNodeAt(g, id);
  n.flagsMeta = ((nodeType & 0xffffff) << 8) | DPO_FLAG_ACTIVE;
  n.degree = 0;
  n.firstEdge = 0;
  n.nextFree = 0;
  g.liveNodes += 1;
  g.topologyVersion += 1;
  return id;
}

export function dpoAddEdge(g: DpoGraph, srcId: i32, dstId: i32, edgeType: i32): i32 {
  if (!dpoIsNodeActive(g, srcId) || !dpoIsNodeActive(g, dstId)) return 0;
  let eId: i32 = 0;
  if (g.freeEdgeHead > 0) {
    eId = g.freeEdgeHead;
    let recycled: DpoEdge = dpoEdgeAt(g, eId);
    g.freeEdgeHead = recycled.nextOut;
  } else {
    if (g.edgeCount >= g.edgeCap) return 0;
    g.edgeCount += 1;
    eId = g.edgeCount;
  }

  let srcNode: DpoNode = dpoNodeAt(g, srcId);
  let dstNode: DpoNode = dpoNodeAt(g, dstId);
  let e: DpoEdge = dpoEdgeAt(g, eId);
  e.src = srcId;
  e.dst = dstId;
  e.flagsMeta = ((edgeType & 0xffffff) << 8) | DPO_FLAG_ACTIVE;
  e.nextOut = srcNode.firstEdge;
  srcNode.firstEdge = eId;

  srcNode.degree += 1;
  dstNode.degree += 1;
  g.liveEdges += 1;
  g.topologyVersion += 1;
  return eId;
}

export function dpoDeleteEdge(g: DpoGraph, edgeId: i32): bool {
  if ((g as usize) == 0 || edgeId <= 0 || edgeId > g.edgeCount) return false;
  let e: DpoEdge = dpoEdgeAt(g, edgeId);
  let flags: i32 = e.flagsMeta & 0xff;
  if ((flags & DPO_FLAG_ACTIVE) == 0 || (flags & DPO_FLAG_TOMBSTONE) != 0) return false;

  let nextOut: i32 = e.nextOut;
  let srcId: i32 = e.src;
  let dstId: i32 = e.dst;

  e.flagsMeta = (e.flagsMeta & (~0xff)) | DPO_FLAG_TOMBSTONE;

  if (srcId > 0 && srcId <= g.nodeCount) {
    let sn: DpoNode = dpoNodeAt(g, srcId);
    if (sn.firstEdge == edgeId) {
      sn.firstEdge = nextOut;
    } else {
      let prevId: i32 = sn.firstEdge;
      while (prevId > 0) {
        let pe: DpoEdge = dpoEdgeAt(g, prevId);
        if (pe.nextOut == edgeId) {
          pe.nextOut = nextOut;
          break;
        }
        prevId = pe.nextOut;
      }
    }
    if (sn.degree > 0) sn.degree -= 1;
  }

  if (dstId > 0 && dstId <= g.nodeCount) {
    let dn: DpoNode = dpoNodeAt(g, dstId);
    if (dn.degree > 0) dn.degree -= 1;
  }

  e.nextOut = g.freeEdgeHead;
  g.freeEdgeHead = edgeId;
  if (g.liveEdges > 0) g.liveEdges -= 1;
  g.topologyVersion += 1;
  return true;
}

export function dpoDeleteNode(g: DpoGraph, nodeId: i32): bool {
  if (!dpoIsNodeActive(g, nodeId)) return false;

  for (let eId: i32 = 1; eId <= g.edgeCount; eId++) {
    let e: DpoEdge = dpoEdgeAt(g, eId);
    let eFlags: i32 = e.flagsMeta & 0xff;
    if ((eFlags & DPO_FLAG_ACTIVE) != 0 && (eFlags & DPO_FLAG_TOMBSTONE) == 0) {
      if (e.src == nodeId || e.dst == nodeId) {
        dpoDeleteEdge(g, eId);
      }
    }
  }

  let n: DpoNode = dpoNodeAt(g, nodeId);
  n.flagsMeta = (n.flagsMeta & (~0xff)) | DPO_FLAG_TOMBSTONE;
  n.degree = 0;
  n.firstEdge = 0;
  n.nextFree = g.freeNodeHead;
  g.freeNodeHead = nodeId;
  if (g.liveNodes > 0) g.liveNodes -= 1;
  g.topologyVersion += 1;
  return true;
}

// Verifies DPO Gluing Condition:
// 1. Identification: no duplicate deleted nodes, and no node both deleted (L\K) and preserved (K).
// 2. Dangling Edge: every node in delNodes has hostDegree == delMatchedDeg[i].
export function dpoCheckGluingCondition(
  g: DpoGraph,
  delNodesPtr: usize,
  delMatchedDegPtr: usize,
  delCount: i32,
  presNodesPtr: usize,
  presCount: i32
): i32 {
  for (let i: i32 = 0; i < delCount; i++) {
    let di: i32 = load<i32>(delNodesPtr + ((i * 4) as usize));
    for (let j: i32 = i + 1; j < delCount; j++) {
      let dj: i32 = load<i32>(delNodesPtr + ((j * 4) as usize));
      if (di == dj) return DPO_STATUS_IDENTIFICATION;
    }
    for (let k: i32 = 0; k < presCount; k++) {
      let pk: i32 = load<i32>(presNodesPtr + ((k * 4) as usize));
      if (di == pk) return DPO_STATUS_IDENTIFICATION;
    }
  }

  for (let i: i32 = 0; i < delCount; i++) {
    let nodeId: i32 = load<i32>(delNodesPtr + ((i * 4) as usize));
    if (!dpoIsNodeActive(g, nodeId)) return DPO_STATUS_DANGLING_EDGE;
    let expectedDeg: i32 = load<i32>(delMatchedDegPtr + ((i * 4) as usize));
    if (dpoNodeDegree(g, nodeId) != expectedDeg) {
      return DPO_STATUS_DANGLING_EDGE;
    }
  }

  return DPO_STATUS_OK;
}

export function dpoApplyRule(
  g: DpoGraph,
  delNodesPtr: usize,
  delMatchedDegPtr: usize,
  delCount: i32,
  presNodesPtr: usize,
  presCount: i32,
  addNodeTypesPtr: usize,
  addCount: i32,
  outNewNodesPtr: usize
): i32 {
  let status: i32 = dpoCheckGluingCondition(
    g, delNodesPtr, delMatchedDegPtr, delCount, presNodesPtr, presCount
  );
  if (status != DPO_STATUS_OK) return status;

  for (let i: i32 = 0; i < delCount; i++) {
    let nodeId: i32 = load<i32>(delNodesPtr + ((i * 4) as usize));
    dpoDeleteNode(g, nodeId);
  }

  for (let i: i32 = 0; i < addCount; i++) {
    let nt: i32 = load<i32>(addNodeTypesPtr + ((i * 4) as usize));
    let created: i32 = dpoCreateNode(g, nt);
    if (outNewNodesPtr != 0) {
      store<i32>(outNewNodesPtr + ((i * 4) as usize), created);
    }
  }

  return DPO_STATUS_OK;
}

// Evaluates formal round-trip information losslessness for a TGG rule using attribute IDs.
export function dpoCheckTggLossless(
  srcAttrsPtr: usize,
  srcAttrCount: i32,
  mappedAttrsPtr: usize,
  mappedCount: i32,
  compAttrsPtr: usize,
  compCount: i32
): i32 {
  let hasComplementUse: bool = false;
  for (let i: i32 = 0; i < srcAttrCount; i++) {
    let attrId: i32 = load<i32>(srcAttrsPtr + ((i * 4) as usize));
    let isMapped: bool = false;
    for (let j: i32 = 0; j < mappedCount; j++) {
      if (load<i32>(mappedAttrsPtr + ((j * 4) as usize)) == attrId) {
        isMapped = true;
        break;
      }
    }
    if (isMapped) continue;

    let inComp: bool = false;
    for (let k: i32 = 0; k < compCount; k++) {
      if (load<i32>(compAttrsPtr + ((k * 4) as usize)) == attrId) {
        inComp = true;
        break;
      }
    }
    if (!inComp) return TGG_INFORMATION_LOSS;
    hasComplementUse = true;
  }
  return TGG_LOSSLESS_WITH_COMPLEMENT if hasComplementUse else TGG_PROVEN_LOSSLESS;
}
