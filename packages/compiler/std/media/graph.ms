// SPDX-License-Identifier: AGPL-3.0-or-later
// Capability-Attenuated Zero-Copy Multimedia Processing DAG.
// Zero-allocation: operates strictly on caller-provided graph memory and MediaBufferPools.

import { KERR_INVAL, KERR_NOSPC, KERR_OK, KERR_PERM, memCopy, memZero } from "../sys/core/types";
import { CAP_WRITE, rightsContains } from "../sys/cap/rights";
import {
  MediaBufferSlot,
  mediaPoolAcquireConsume,
  mediaPoolAcquireProduce,
  mediaPoolCommitProduce,
  mediaPoolReleaseConsume,
  mediaPoolSlotPtr,
} from "./pool";

export const MEDIA_NODE_PRODUCER: i32 = 1;
export const MEDIA_NODE_TRANSFORM: i32 = 2;
export const MEDIA_NODE_SINK: i32 = 3;
export const MEDIA_NODE_MIXER: i32 = 4;

export const MEDIA_OP_NONE: i32 = 0;
export const MEDIA_OP_VIDEO_FILL: i32 = 1;
export const MEDIA_OP_AUDIO_CONST: i32 = 2;
export const MEDIA_OP_AUDIO_GAIN: i32 = 3;
export const MEDIA_OP_AUDIO_MIX: i32 = 4;
export const MEDIA_OP_VIDEO_COPY: i32 = 5;
export const MEDIA_OP_CALLBACK: i32 = 6;
export const MEDIA_OP_NV12_TO_RGBA8: i32 = 7;
export const MEDIA_OP_RGBA8_TO_NV12: i32 = 8;

export struct MediaNodeCallArgs {
  nodePtr: usize;
  in0Ptr: usize;
  in0Bytes: i32;
  in1Bytes: i32;
  in1Ptr: usize;
  outPtr: usize;
  outBytes: i32;
  _pad0: i32;
  nowNs: i64;
}

export struct MediaNode {
  used: i32;
  kind: i32;
  op: i32;
  inEdge0: i32;
  inEdge1: i32;
  outEdge0: i32;
  paramI32: i32;
  lastSlot: i32;
  execCount: i32;
  _pad0: i32;
  paramF64: f64;
  userDataPtr: usize;
  callbackFn: usize;
}

export struct MediaEdge {
  used: i32;
  srcNode: i32;
  dstNode: i32;
  srcRights: i32;
  dstRights: i32;
  poolPtr: usize;
  lastSlot: i32;
  lastPtsNs: i64;
}

export struct MediaGraph {
  maxNodes: i32;
  maxEdges: i32;
  nodeCount: i32;
  edgeCount: i32;
  compiled: i32;
  execCount: i32;
  nodesPtr: usize;
  edgesPtr: usize;
  orderPtr: usize;
  indegPtr: usize;
  queuePtr: usize;
  callArgsPtr: usize;
}

function align8(n: i32): i32 {
  let rem: i32 = n & 7;
  return rem == 0 ? n : (n + (8 - rem));
}

export fn mediaGraphRequiredBytes(maxNodes: i32, maxEdges: i32): i32 {
  if (maxNodes <= 0 || maxEdges <= 0) return 0;
  let nodesBytes: i32 = align8(maxNodes * (sizeof(MediaNode) as i32));
  let edgesBytes: i32 = align8(maxEdges * (sizeof(MediaEdge) as i32));
  let auxBytes: i32 = align8(maxNodes * 4) * 3;
  let callArgsBytes: i32 = align8(sizeof(MediaNodeCallArgs) as i32);
  return nodesBytes + edgesBytes + auxBytes + callArgsBytes;
}

function graphNodePtr(g: MediaGraph, idx: i32): usize {
  if (idx < 0 || idx >= g.nodeCount) return 0;
  return g.nodesPtr + ((idx * (sizeof(MediaNode) as i32)) as usize);
}

function graphEdgePtr(g: MediaGraph, idx: i32): usize {
  if (idx < 0 || idx >= g.edgeCount) return 0;
  return g.edgesPtr + ((idx * (sizeof(MediaEdge) as i32)) as usize);
}

export fn mediaGraphNodePtr(gPtr: usize, nodeId: i32): usize {
  if (gPtr == 0) return 0;
  let g: MediaGraph = changetype<MediaGraph>(gPtr);
  return graphNodePtr(g, nodeId);
}

export fn mediaGraphEdgePtr(gPtr: usize, edgeId: i32): usize {
  if (gPtr == 0) return 0;
  let g: MediaGraph = changetype<MediaGraph>(gPtr);
  return graphEdgePtr(g, edgeId);
}

export fn mediaGraphInitAt(
  gPtr: usize,
  memPtr: usize,
  maxNodes: i32,
  maxEdges: i32
): usize {
  if (gPtr == 0 || memPtr == 0 || maxNodes <= 0 || maxEdges <= 0) return 0;
  let req: i32 = mediaGraphRequiredBytes(maxNodes, maxEdges);
  memZero(memPtr, req);

  let nodesBytes: i32 = align8(maxNodes * (sizeof(MediaNode) as i32));
  let edgesBytes: i32 = align8(maxEdges * (sizeof(MediaEdge) as i32));
  let arrBytes: i32 = align8(maxNodes * 4);

  let g: MediaGraph = changetype<MediaGraph>(gPtr);
  g.maxNodes = maxNodes;
  g.maxEdges = maxEdges;
  g.nodeCount = 0;
  g.edgeCount = 0;
  g.compiled = 0;
  g.execCount = 0;
  g.nodesPtr = memPtr;
  g.edgesPtr = memPtr + (nodesBytes as usize);
  g.orderPtr = g.edgesPtr + (edgesBytes as usize);
  g.indegPtr = g.orderPtr + (arrBytes as usize);
  g.queuePtr = g.indegPtr + (arrBytes as usize);
  g.callArgsPtr = g.queuePtr + (arrBytes as usize);
  return gPtr;
}

export fn mediaGraphAddNode(
  gPtr: usize,
  kind: i32,
  op: i32,
  paramI32: i32,
  paramF64: f64,
  userDataPtr: usize
): i32 {
  if (gPtr == 0) return KERR_INVAL;
  let g: MediaGraph = changetype<MediaGraph>(gPtr);
  if (g.nodesPtr == 0 || g.nodeCount >= g.maxNodes) return KERR_NOSPC;
  if (kind < MEDIA_NODE_PRODUCER || kind > MEDIA_NODE_MIXER) return KERR_INVAL;

  let id: i32 = g.nodeCount;
  g.nodeCount = id + 1;
  g.compiled = 0;

  let np: usize = g.nodesPtr + ((id * (sizeof(MediaNode) as i32)) as usize);
  let n: MediaNode = changetype<MediaNode>(np);
  n.used = 1;
  n.kind = kind;
  n.op = op;
  n.inEdge0 = -1;
  n.inEdge1 = -1;
  n.outEdge0 = -1;
  n.paramI32 = paramI32;
  n.paramF64 = paramF64;
  n.lastSlot = -1;
  n.execCount = 0;
  n._pad0 = 0;
  n.userDataPtr = userDataPtr;
  n.callbackFn = 0 as usize;
  return id;
}

export fn mediaGraphAddCallbackNode(
  gPtr: usize,
  kind: i32,
  callbackFn: usize,
  paramI32: i32,
  paramF64: f64,
  userDataPtr: usize
): i32 {
  if (callbackFn == 0) return KERR_INVAL;
  let id: i32 = mediaGraphAddNode(gPtr, kind, MEDIA_OP_CALLBACK, paramI32, paramF64, userDataPtr);
  if (id >= 0) {
    let n: MediaNode = changetype<MediaNode>(mediaGraphNodePtr(gPtr, id));
    n.callbackFn = callbackFn;
  }
  return id;
}

export fn mediaGraphConnect(
  gPtr: usize,
  srcNode: i32,
  dstNode: i32,
  poolPtr: usize,
  srcRights: i32,
  dstRights: i32
): i32 {
  if (gPtr == 0 || poolPtr == 0) return KERR_INVAL;
  let g: MediaGraph = changetype<MediaGraph>(gPtr);
  if (srcNode < 0 || srcNode >= g.nodeCount || dstNode < 0 || dstNode >= g.nodeCount) {
    return KERR_INVAL;
  }
  if (srcNode == dstNode) return KERR_INVAL;
  if (g.edgeCount >= g.maxEdges) return KERR_NOSPC;

  // Enforce monotonic capability attenuation: consumer cannot amplify rights or retain CAP_WRITE.
  if (!rightsContains(srcRights, dstRights)) return KERR_PERM;
  if ((dstRights & CAP_WRITE) != 0) return KERR_PERM;

  let srcPtr: usize = graphNodePtr(g, srcNode);
  let dstPtr: usize = graphNodePtr(g, dstNode);
  let sn: MediaNode = changetype<MediaNode>(srcPtr);
  let dn: MediaNode = changetype<MediaNode>(dstPtr);

  let eid: i32 = g.edgeCount;
  g.edgeCount = eid + 1;
  g.compiled = 0;

  let ep: usize = g.edgesPtr + ((eid * (sizeof(MediaEdge) as i32)) as usize);
  let e: MediaEdge = changetype<MediaEdge>(ep);
  e.used = 1;
  e.srcNode = srcNode;
  e.dstNode = dstNode;
  e.srcRights = srcRights;
  e.dstRights = dstRights;
  e.poolPtr = poolPtr;
  e.lastSlot = -1;
  e.lastPtsNs = 0 as i64;

  if (sn.outEdge0 < 0) sn.outEdge0 = eid;
  if (dn.inEdge0 < 0) {
    dn.inEdge0 = eid;
  } else if (dn.inEdge1 < 0) {
    dn.inEdge1 = eid;
  }
  return eid;
}

export fn mediaGraphCompile(gPtr: usize): i32 {
  if (gPtr == 0) return KERR_INVAL;
  let g: MediaGraph = changetype<MediaGraph>(gPtr);
  let nCount: i32 = g.nodeCount;
  if (nCount <= 0) return KERR_INVAL;

  for (let i: i32 = 0; i < nCount; i++) {
    store<i32>(g.indegPtr + ((i * 4) as usize), 0);
  }
  for (let ei: i32 = 0; ei < g.edgeCount; ei++) {
    let e: MediaEdge = changetype<MediaEdge>(graphEdgePtr(g, ei));
    let dstOff: usize = (e.dstNode * 4) as usize;
    store<i32>(g.indegPtr + dstOff, load<i32>(g.indegPtr + dstOff) + 1);
  }

  let qHead: i32 = 0;
  let qTail: i32 = 0;
  for (let i: i32 = 0; i < nCount; i++) {
    if (load<i32>(g.indegPtr + ((i * 4) as usize)) == 0) {
      store<i32>(g.queuePtr + ((qTail * 4) as usize), i);
      qTail += 1;
    }
  }

  let orderCount: i32 = 0;
  while (qHead < qTail) {
    let u: i32 = load<i32>(g.queuePtr + ((qHead * 4) as usize));
    qHead += 1;
    store<i32>(g.orderPtr + ((orderCount * 4) as usize), u);
    orderCount += 1;

    for (let ei: i32 = 0; ei < g.edgeCount; ei++) {
      let e: MediaEdge = changetype<MediaEdge>(graphEdgePtr(g, ei));
      if (e.srcNode == u) {
        let vOff: usize = (e.dstNode * 4) as usize;
        let nextDeg: i32 = load<i32>(g.indegPtr + vOff) - 1;
        store<i32>(g.indegPtr + vOff, nextDeg);
        if (nextDeg == 0) {
          store<i32>(g.queuePtr + ((qTail * 4) as usize), e.dstNode);
          qTail += 1;
        }
      }
    }
  }

  if (orderCount != nCount) {
    g.compiled = 0;
    return KERR_INVAL;
  }
  g.compiled = 1;
  return KERR_OK;
}

function countOutEdgesOnPool(g: MediaGraph, nodeId: i32, poolPtr: usize): i32 {
  let c: i32 = 0;
  for (let ei: i32 = 0; ei < g.edgeCount; ei++) {
    let e: MediaEdge = changetype<MediaEdge>(graphEdgePtr(g, ei));
    if (e.srcNode == nodeId && e.poolPtr == poolPtr) {
      c += 1;
    }
  }
  return c;
}

function fillVideoSlot(dstPtr: usize, byteSize: i32, rgba8: i32): void {
  let pixels: i32 = byteSize >> 2;
  for (let i: i32 = 0; i < pixels; i++) {
    store<i32>(dstPtr + ((i * 4) as usize), rgba8);
  }
}

function fillAudioConstSlot(dstPtr: usize, byteSize: i32, sampleVal: f32): void {
  let samples: i32 = byteSize >> 2;
  for (let i: i32 = 0; i < samples; i++) {
    store<f32>(dstPtr + ((i * 4) as usize), sampleVal);
  }
}

function applyAudioGain(srcPtr: usize, dstPtr: usize, byteSize: i32, gain: f32): void {
  let samples: i32 = byteSize >> 2;
  for (let i: i32 = 0; i < samples; i++) {
    let off: usize = (i * 4) as usize;
    store<f32>(dstPtr + off, load<f32>(srcPtr + off) * gain);
  }
}

function applyAudioMix(
  src0Ptr: usize,
  src1Ptr: usize,
  dstPtr: usize,
  byteSize: i32,
  gain: f32
): void {
  let samples: i32 = byteSize >> 2;
  for (let i: i32 = 0; i < samples; i++) {
    let off: usize = (i * 4) as usize;
    let sum: f32 = load<f32>(src0Ptr + off) + load<f32>(src1Ptr + off);
    store<f32>(dstPtr + off, sum * gain);
  }
}

function clampU8I32(v: i32): i32 {
  return v < 0 ? 0 : (v > 255 ? 255 : v);
}

function convertRgba8ToNv12(
  srcPtr: usize,
  srcBytes: i32,
  dstPtr: usize,
  dstBytes: i32,
  whPacked: i32
): i32 {
  let w: i32 = (whPacked >> 16) & 0xFFFF;
  let h: i32 = whPacked & 0xFFFF;
  if (w <= 0 || h <= 0 || (w & 1) != 0 || (h & 1) != 0) return KERR_INVAL;
  if (srcBytes < w * h * 4 || dstBytes < (w * h * 3) / 2) return KERR_INVAL;

  let yPlane: usize = dstPtr;
  let uvPlane: usize = dstPtr + ((w * h) as usize);
  for (let y: i32 = 0; y < h; y++) {
    for (let x: i32 = 0; x < w; x++) {
      let px: i32 = load<i32>(srcPtr + (((y * w + x) * 4) as usize));
      let r: i32 = px & 255;
      let g: i32 = (px >> 8) & 255;
      let b: i32 = (px >> 16) & 255;
      let yVal: i32 = clampU8I32(((66 * r + 129 * g + 25 * b + 128) >> 8) + 16);
      store<u8>(yPlane + ((y * w + x) as usize), yVal as u8);
      if ((x & 1) == 0 && (y & 1) == 0) {
        let uVal: i32 = clampU8I32(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
        let vVal: i32 = clampU8I32(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
        let uvOff: usize = ((y >> 1) * w + x) as usize;
        store<u8>(uvPlane + uvOff, uVal as u8);
        store<u8>(uvPlane + uvOff + (1 as usize), vVal as u8);
      }
    }
  }
  return KERR_OK;
}

function convertNv12ToRgba8(
  srcPtr: usize,
  srcBytes: i32,
  dstPtr: usize,
  dstBytes: i32,
  whPacked: i32
): i32 {
  let w: i32 = (whPacked >> 16) & 0xFFFF;
  let h: i32 = whPacked & 0xFFFF;
  if (w <= 0 || h <= 0 || (w & 1) != 0 || (h & 1) != 0) return KERR_INVAL;
  if (srcBytes < (w * h * 3) / 2 || dstBytes < w * h * 4) return KERR_INVAL;

  let yPlane: usize = srcPtr;
  let uvPlane: usize = srcPtr + ((w * h) as usize);
  for (let y: i32 = 0; y < h; y++) {
    for (let x: i32 = 0; x < w; x++) {
      let yVal: i32 = load<u8>(yPlane + ((y * w + x) as usize)) as i32;
      let uvOff: usize = ((y >> 1) * w + (x & ~1)) as usize;
      let uVal: i32 = (load<u8>(uvPlane + uvOff) as i32) - 128;
      let vVal: i32 = (load<u8>(uvPlane + uvOff + (1 as usize)) as i32) - 128;
      let cVal: i32 = yVal - 16;
      let r: i32 = clampU8I32((298 * cVal + 409 * vVal + 128) >> 8);
      let g: i32 = clampU8I32((298 * cVal - 100 * uVal - 208 * vVal + 128) >> 8);
      let b: i32 = clampU8I32((298 * cVal + 516 * uVal + 128) >> 8);
      store<i32>(dstPtr + (((y * w + x) * 4) as usize), r | (g << 8) | (b << 16) | (255 << 24));
    }
  }
  return KERR_OK;
}

function invokeNodeCallback(
  g: MediaGraph,
  nodePtr: usize,
  in0Ptr: usize,
  in0Bytes: i32,
  in1Ptr: usize,
  in1Bytes: i32,
  outPtr: usize,
  outBytes: i32,
  nowNs: i64,
  fnPtr: usize
): i32 {
  if (fnPtr == 0 || g.callArgsPtr == 0) return KERR_INVAL;
  let a: MediaNodeCallArgs = changetype<MediaNodeCallArgs>(g.callArgsPtr);
  a.nodePtr = nodePtr;
  a.in0Ptr = in0Ptr;
  a.in0Bytes = in0Bytes;
  a.in1Bytes = in1Bytes;
  a.in1Ptr = in1Ptr;
  a.outPtr = outPtr;
  a.outBytes = outBytes;
  a._pad0 = 0;
  a.nowNs = nowNs;
  return callIndirect1(fnPtr, g.callArgsPtr);
}

export fn mediaGraphTick(gPtr: usize, nowNs: i64): i32 {
  if (gPtr == 0) return KERR_INVAL;
  let g: MediaGraph = changetype<MediaGraph>(gPtr);
  if (g.compiled == 0) {
    let crc: i32 = mediaGraphCompile(gPtr);
    if (crc != KERR_OK) return crc;
  }

  for (let oi: i32 = 0; oi < g.nodeCount; oi++) {
    let nid: i32 = load<i32>(g.orderPtr + ((oi * 4) as usize));
    let n: MediaNode = changetype<MediaNode>(graphNodePtr(g, nid));

    // Acquire input slots (if any)
    let in0Pool: usize = 0;
    let in0Slot: i32 = -1;
    let in0Data: usize = 0;
    let in0Bytes: i32 = 0;

    let in1Pool: usize = 0;
    let in1Slot: i32 = -1;
    let in1Data: usize = 0;
    let in1Bytes: i32 = 0;

    if (n.inEdge0 >= 0) {
      let e0: MediaEdge = changetype<MediaEdge>(graphEdgePtr(g, n.inEdge0));
      if (e0.lastSlot >= 0) {
        in0Pool = e0.poolPtr;
        in0Slot = e0.lastSlot;
        in0Data = mediaPoolAcquireConsume(in0Pool, in0Slot);
        if (in0Data == 0) return KERR_INVAL;
        let sp0: usize = mediaPoolSlotPtr(in0Pool, in0Slot);
        in0Bytes = changetype<MediaBufferSlot>(sp0).byteSize;
      }
    }
    if (n.inEdge1 >= 0) {
      let e1: MediaEdge = changetype<MediaEdge>(graphEdgePtr(g, n.inEdge1));
      if (e1.lastSlot >= 0) {
        in1Pool = e1.poolPtr;
        in1Slot = e1.lastSlot;
        in1Data = mediaPoolAcquireConsume(in1Pool, in1Slot);
        if (in1Data == 0) return KERR_INVAL;
        let sp1: usize = mediaPoolSlotPtr(in1Pool, in1Slot);
        in1Bytes = changetype<MediaBufferSlot>(sp1).byteSize;
      }
    }

    // Produce on primary output pool (supporting zero-copy 1-to-N fan-out on same pool)
    if (n.kind != MEDIA_NODE_SINK && n.outEdge0 >= 0) {
      let outE0: MediaEdge = changetype<MediaEdge>(graphEdgePtr(g, n.outEdge0));
      let outPool: usize = outE0.poolPtr;
      let outSlot: i32 = mediaPoolAcquireProduce(outPool);
      if (outSlot < 0) {
        if (in0Data != 0) mediaPoolReleaseConsume(in0Pool, in0Slot);
        if (in1Data != 0) mediaPoolReleaseConsume(in1Pool, in1Slot);
        return outSlot;
      }
      let outSp: usize = mediaPoolSlotPtr(outPool, outSlot);
      let outS: MediaBufferSlot = changetype<MediaBufferSlot>(outSp);
      let outData: usize = outS.dataPtr;
      let outBytes: i32 = outS.byteSize;

      let opRc: i32 = KERR_OK;
      if (n.op == MEDIA_OP_VIDEO_FILL) {
        fillVideoSlot(outData, outBytes, n.paramI32);
      } else if (n.op == MEDIA_OP_AUDIO_CONST) {
        fillAudioConstSlot(outData, outBytes, n.paramF64 as f32);
      } else if (n.op == MEDIA_OP_AUDIO_GAIN && in0Data != 0) {
        let bytes: i32 = in0Bytes < outBytes ? in0Bytes : outBytes;
        applyAudioGain(in0Data, outData, bytes, n.paramF64 as f32);
      } else if (n.op == MEDIA_OP_AUDIO_MIX && in0Data != 0 && in1Data != 0) {
        let b01: i32 = in0Bytes < in1Bytes ? in0Bytes : in1Bytes;
        let bytes: i32 = b01 < outBytes ? b01 : outBytes;
        applyAudioMix(in0Data, in1Data, outData, bytes, n.paramF64 as f32);
      } else if (n.op == MEDIA_OP_VIDEO_COPY && in0Data != 0) {
        let bytes: i32 = in0Bytes < outBytes ? in0Bytes : outBytes;
        memCopy(outData, in0Data, bytes);
      } else if (n.op == MEDIA_OP_RGBA8_TO_NV12 && in0Data != 0) {
        opRc = convertRgba8ToNv12(in0Data, in0Bytes, outData, outBytes, n.paramI32);
      } else if (n.op == MEDIA_OP_NV12_TO_RGBA8 && in0Data != 0) {
        opRc = convertNv12ToRgba8(in0Data, in0Bytes, outData, outBytes, n.paramI32);
      } else if (n.op == MEDIA_OP_CALLBACK) {
        opRc = invokeNodeCallback(
          g, graphNodePtr(g, nid), in0Data, in0Bytes, in1Data, in1Bytes, outData, outBytes, nowNs, n.callbackFn
        );
      }
      if (opRc < 0) {
        if (in0Data != 0) mediaPoolReleaseConsume(in0Pool, in0Slot);
        if (in1Data != 0) mediaPoolReleaseConsume(in1Pool, in1Slot);
        return opRc;
      }

      let fanout: i32 = countOutEdgesOnPool(g, nid, outPool);
      if (fanout <= 0) fanout = 1;
      let comRc: i32 = mediaPoolCommitProduce(outPool, outSlot, nowNs, fanout, 1);
      if (comRc != KERR_OK) return comRc;

      n.lastSlot = outSlot;

      // Publish zero-copy slot handle to all outgoing edges sharing outPool
      for (let ei: i32 = 0; ei < g.edgeCount; ei++) {
        let oe: MediaEdge = changetype<MediaEdge>(graphEdgePtr(g, ei));
        if (oe.srcNode == nid && oe.poolPtr == outPool) {
          oe.lastSlot = outSlot;
          oe.lastPtsNs = nowNs;
        }
      }
    } else if (n.kind == MEDIA_NODE_SINK) {
      n.lastSlot = in0Slot;
      if (n.op == MEDIA_OP_CALLBACK && n.callbackFn != 0) {
        let sRc: i32 = invokeNodeCallback(
          g, graphNodePtr(g, nid), in0Data, in0Bytes, in1Data, in1Bytes, n.userDataPtr, n.paramI32, nowNs, n.callbackFn
        );
        if (sRc < 0) {
          if (in0Data != 0) mediaPoolReleaseConsume(in0Pool, in0Slot);
          if (in1Data != 0) mediaPoolReleaseConsume(in1Pool, in1Slot);
          return sRc;
        }
      } else if (n.userDataPtr != 0 && in0Data != 0) {
        let copyLen: i32 = n.paramI32 > 0 && n.paramI32 < in0Bytes ? n.paramI32 : in0Bytes;
        memCopy(n.userDataPtr, in0Data, copyLen);
      }
    }

    if (in0Data != 0) {
      mediaPoolReleaseConsume(in0Pool, in0Slot);
    }
    if (in1Data != 0) {
      mediaPoolReleaseConsume(in1Pool, in1Slot);
    }

    n.execCount = n.execCount + 1;
  }

  g.execCount = g.execCount + 1;
  return KERR_OK;
}
