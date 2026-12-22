// SPDX-License-Identifier: AGPL-3.0-or-later
// In-Place Double-Pushout (DPO) Graph Rewriting Kernel, Gluing Verification & TGG Losslessness.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";

export const DPO_STATUS_OK: i32 = 0;
export const DPO_STATUS_DANGLING_EDGE: i32 = 1;
export const DPO_STATUS_IDENTIFICATION: i32 = 2;

export const DPO_FLAG_ACTIVE: i32 = 1;
export const DPO_FLAG_TOMBSTONE: i32 = 2;
export const DPO_FLAG_PRESERVED: i32 = 4;

export const DPO_TGG_PROVEN_LOSSLESS: i32 = 0;
export const DPO_TGG_LOSSLESS_WITH_COMPLEMENT: i32 = 1;
export const DPO_TGG_INFORMATION_LOSS: i32 = 2;

export class DpoGraph {
  // SoA per-node arrays (1-based external node IDs map to index nodeId - 1)
  nodeFlagsMeta: i32*;
  nodeDegrees: i32*;
  nodeFirstEdge: i32*;
  nodeNextFree: i32*;
  nodeCap: i32;
  nodeCount: i32;
  liveNodes: i32;
  freeNodeHead: i32;

  // SoA per-edge arrays (1-based external edge IDs map to index edgeId - 1)
  edgeSrc: i32*;
  edgeDst: i32*;
  edgeFlagsMeta: i32*;
  edgeNextOut: i32*;
  edgeCap: i32;
  edgeCount: i32;
  liveEdges: i32;
  freeEdgeHead: i32;

  topologyVersion: i32;
}

export function dpoNewGraph(nodeCap: i32, edgeCap: i32): DpoGraph {
  let nc: i32 = nodeCap if nodeCap > 8 else 64;
  let ec: i32 = edgeCap if edgeCap > 8 else 128;
  let g = new DpoGraph();
  g.nodeCap = nc;
  g.nodeCount = 0;
  g.liveNodes = 0;
  g.freeNodeHead = 0;
  g.edgeCap = ec;
  g.edgeCount = 0;
  g.liveEdges = 0;
  g.freeEdgeHead = 0;
  g.topologyVersion = 0;
  unsafe {
    g.nodeFlagsMeta = alloc((nc as usize) * 4usize) as i32*;
    g.nodeDegrees = alloc((nc as usize) * 4usize) as i32*;
    g.nodeFirstEdge = alloc((nc as usize) * 4usize) as i32*;
    g.nodeNextFree = alloc((nc as usize) * 4usize) as i32*;
    g.edgeSrc = alloc((ec as usize) * 4usize) as i32*;
    g.edgeDst = alloc((ec as usize) * 4usize) as i32*;
    g.edgeFlagsMeta = alloc((ec as usize) * 4usize) as i32*;
    g.edgeNextOut = alloc((ec as usize) * 4usize) as i32*;
  }
  return g;
}

export function dpoIsNodeActive(g: DpoGraph, nodeId: i32): bool {
  if (nodeId <= 0 || nodeId > g.nodeCount) return false;
  let idx: i32 = nodeId - 1;
  let flags: i32 = 0;
  unsafe {
    flags = g.nodeFlagsMeta[idx] & 0xff;
  }
  return (flags & DPO_FLAG_ACTIVE) != 0 && (flags & DPO_FLAG_TOMBSTONE) == 0;
}

export function dpoNodeType(g: DpoGraph, nodeId: i32): i32 {
  if (!dpoIsNodeActive(g, nodeId)) return -1;
  let idx: i32 = nodeId - 1;
  unsafe {
    return (g.nodeFlagsMeta[idx] >> 8) & 0xffffff;
  }
}

export function dpoNodeDegree(g: DpoGraph, nodeId: i32): i32 {
  if (!dpoIsNodeActive(g, nodeId)) return -1;
  let idx: i32 = nodeId - 1;
  unsafe {
    return g.nodeDegrees[idx];
  }
}

export function dpoLiveNodeCount(g: DpoGraph): i32 {
  return g.liveNodes;
}

export function dpoLiveEdgeCount(g: DpoGraph): i32 {
  return g.liveEdges;
}

export function dpoCreateNode(g: DpoGraph, nodeType: i32): i32 {
  let id: i32 = 0;
  unsafe {
    if (g.freeNodeHead > 0) {
      id = g.freeNodeHead;
      g.freeNodeHead = g.nodeNextFree[id - 1];
    } else {
      if (g.nodeCount >= g.nodeCap) return 0;
      g.nodeCount += 1;
      id = g.nodeCount;
    }
    let idx: i32 = id - 1;
    g.nodeFlagsMeta[idx] = ((nodeType & 0xffffff) << 8) | DPO_FLAG_ACTIVE;
    g.nodeDegrees[idx] = 0;
    g.nodeFirstEdge[idx] = 0;
    g.nodeNextFree[idx] = 0;
  }
  g.liveNodes += 1;
  g.topologyVersion += 1;
  return id;
}

export function dpoAddEdge(g: DpoGraph, srcId: i32, dstId: i32, edgeType: i32): i32 {
  if (!dpoIsNodeActive(g, srcId) || !dpoIsNodeActive(g, dstId)) return 0;
  let eId: i32 = 0;
  unsafe {
    if (g.freeEdgeHead > 0) {
      eId = g.freeEdgeHead;
      g.freeEdgeHead = g.edgeNextOut[eId - 1];
    } else {
      if (g.edgeCount >= g.edgeCap) return 0;
      g.edgeCount += 1;
      eId = g.edgeCount;
    }
    let eIdx: i32 = eId - 1;
    let sIdx: i32 = srcId - 1;
    let dIdx: i32 = dstId - 1;
    g.edgeSrc[eIdx] = srcId;
    g.edgeDst[eIdx] = dstId;
    g.edgeFlagsMeta[eIdx] = ((edgeType & 0xffffff) << 8) | DPO_FLAG_ACTIVE;
    g.edgeNextOut[eIdx] = g.nodeFirstEdge[sIdx];
    g.nodeFirstEdge[sIdx] = eId;

    g.nodeDegrees[sIdx] += 1;
    g.nodeDegrees[dIdx] += 1;
  }
  g.liveEdges += 1;
  g.topologyVersion += 1;
  return eId;
}

export function dpoDeleteEdge(g: DpoGraph, edgeId: i32): bool {
  if (edgeId <= 0 || edgeId > g.edgeCount) return false;
  let eIdx: i32 = edgeId - 1;
  unsafe {
    let flags: i32 = g.edgeFlagsMeta[eIdx] & 0xff;
    if ((flags & DPO_FLAG_ACTIVE) == 0 || (flags & DPO_FLAG_TOMBSTONE) != 0) return false;

    let nextOut: i32 = g.edgeNextOut[eIdx];
    let srcId: i32 = g.edgeSrc[eIdx];
    let dstId: i32 = g.edgeDst[eIdx];

    g.edgeFlagsMeta[eIdx] = (g.edgeFlagsMeta[eIdx] & (~0xff)) | DPO_FLAG_TOMBSTONE;

    if (srcId > 0 && srcId <= g.nodeCount) {
      let sIdx: i32 = srcId - 1;
      if (g.nodeFirstEdge[sIdx] == edgeId) {
        g.nodeFirstEdge[sIdx] = nextOut;
      } else {
        let prevId: i32 = g.nodeFirstEdge[sIdx];
        while (prevId > 0) {
          let pIdx: i32 = prevId - 1;
          if (g.edgeNextOut[pIdx] == edgeId) {
            g.edgeNextOut[pIdx] = nextOut;
            break;
          }
          prevId = g.edgeNextOut[pIdx];
        }
      }
      if (g.nodeDegrees[sIdx] > 0) g.nodeDegrees[sIdx] -= 1;
    }

    if (dstId > 0 && dstId <= g.nodeCount) {
      let dIdx: i32 = dstId - 1;
      if (g.nodeDegrees[dIdx] > 0) g.nodeDegrees[dIdx] -= 1;
    }

    g.edgeNextOut[eIdx] = g.freeEdgeHead;
    g.freeEdgeHead = edgeId;
  }
  if (g.liveEdges > 0) g.liveEdges -= 1;
  g.topologyVersion += 1;
  return true;
}

export function dpoDeleteNode(g: DpoGraph, nodeId: i32): bool {
  if (!dpoIsNodeActive(g, nodeId)) return false;

  for (let eId: i32 = 1; eId <= g.edgeCount; eId += 1) {
    let eIdx: i32 = eId - 1;
    let shouldDel: bool = false;
    unsafe {
      let eFlags: i32 = g.edgeFlagsMeta[eIdx] & 0xff;
      if ((eFlags & DPO_FLAG_ACTIVE) != 0 && (eFlags & DPO_FLAG_TOMBSTONE) == 0) {
        if (g.edgeSrc[eIdx] == nodeId || g.edgeDst[eIdx] == nodeId) {
          shouldDel = true;
        }
      }
    }
    if (shouldDel) {
      dpoDeleteEdge(g, eId);
    }
  }

  let idx: i32 = nodeId - 1;
  unsafe {
    g.nodeFlagsMeta[idx] = (g.nodeFlagsMeta[idx] & (~0xff)) | DPO_FLAG_TOMBSTONE;
    g.nodeDegrees[idx] = 0;
    g.nodeFirstEdge[idx] = 0;
    g.nodeNextFree[idx] = g.freeNodeHead;
    g.freeNodeHead = nodeId;
  }
  if (g.liveNodes > 0) g.liveNodes -= 1;
  g.topologyVersion += 1;
  return true;
}

// Verifies DPO Gluing Condition:
// 1. Identification: no duplicate deleted nodes, and no node both deleted (L\K) and preserved (K).
// 2. Dangling Edge: every node in delNodes has hostDegree == delMatchedDeg[i].
export function dpoCheckGluingCondition(
  g: DpoGraph,
  delNodes: i32*,
  delMatchedDeg: i32*,
  delCount: i32,
  presNodes: i32*,
  presCount: i32
): i32 {
  unsafe {
    for (let i: i32 = 0; i < delCount; i += 1) {
      let di: i32 = delNodes[i];
      for (let j: i32 = i + 1; j < delCount; j += 1) {
        if (di == delNodes[j]) return DPO_STATUS_IDENTIFICATION;
      }
      for (let k: i32 = 0; k < presCount; k += 1) {
        if (di == presNodes[k]) return DPO_STATUS_IDENTIFICATION;
      }
    }

    for (let i: i32 = 0; i < delCount; i += 1) {
      let nodeId: i32 = delNodes[i];
      if (!dpoIsNodeActive(g, nodeId)) return DPO_STATUS_DANGLING_EDGE;
      if (dpoNodeDegree(g, nodeId) != delMatchedDeg[i]) {
        return DPO_STATUS_DANGLING_EDGE;
      }
    }
  }
  return DPO_STATUS_OK;
}

export function dpoApplyRule(
  g: DpoGraph,
  delNodes: i32*,
  delMatchedDeg: i32*,
  delCount: i32,
  presNodes: i32*,
  presCount: i32,
  addNodeTypes: i32*,
  addCount: i32,
  outNewNodes: i32*
): i32 {
  let status: i32 = dpoCheckGluingCondition(
    g,
    delNodes,
    delMatchedDeg,
    delCount,
    presNodes,
    presCount
  );
  if (status != DPO_STATUS_OK) return status;

  unsafe {
    for (let i: i32 = 0; i < delCount; i += 1) {
      dpoDeleteNode(g, delNodes[i]);
    }
    for (let i: i32 = 0; i < addCount; i += 1) {
      let created: i32 = dpoCreateNode(g, addNodeTypes[i]);
      if ((outNewNodes as usize) != 0) {
        outNewNodes[i] = created;
      }
    }
  }

  return DPO_STATUS_OK;
}

// Evaluates formal round-trip information losslessness for a TGG rule using attribute IDs.
export function dpoCheckTggLossless(
  srcAttrs: i32*,
  srcAttrCount: i32,
  mappedAttrs: i32*,
  mappedCount: i32,
  compAttrs: i32*,
  compCount: i32
): i32 {
  let hasComplementUse: bool = false;
  unsafe {
    for (let i: i32 = 0; i < srcAttrCount; i += 1) {
      let attrId: i32 = srcAttrs[i];
      let isMapped: bool = false;
      for (let j: i32 = 0; j < mappedCount; j += 1) {
        if (mappedAttrs[j] == attrId) {
          isMapped = true;
          break;
        }
      }
      if (isMapped) continue;

      let inComp: bool = false;
      for (let k: i32 = 0; k < compCount; k += 1) {
        if (compAttrs[k] == attrId) {
          inComp = true;
          break;
        }
      }
      if (!inComp) return DPO_TGG_INFORMATION_LOSS;
      hasComplementUse = true;
    }
  }
  return DPO_TGG_LOSSLESS_WITH_COMPLEMENT if hasComplementUse else DPO_TGG_PROVEN_LOSSLESS;
}
