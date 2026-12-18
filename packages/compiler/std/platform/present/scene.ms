// SPDX-License-Identifier: AGPL-3.0-or-later
// Retained Capability-Gated Presentation Scene Graph & Damage Tracker.
// Zero-allocation: operates strictly on caller-provided scene memory.

import { KERR_INVAL, KERR_NOSPC, KERR_OK, KERR_PERM, memZero } from "../sys/core/types";

export const SCENE_NODE_VISIBLE: i32 = 1;
export const SCENE_NODE_OPAQUE: i32 = 2;
export const SCENE_NODE_DIRTY: i32 = 4;

export struct PresentSurface {
  used: i32;
  width: i32;
  height: i32;
  strideBytes: i32;
  pixFmt: i32;
  latchedSlot: i32;
  gfxTexId: i32;
  _pad0: i32;
  poolPtr: usize;
  releaseNotifPtr: usize;
  ownerToken: i64;
  commitCount: i64;
}

export struct PresentNode {
  used: i32;
  parentId: i32;
  firstChild: i32;
  nextSibling: i32;
  x: i32;
  y: i32;
  width: i32;
  height: i32;
  zOrder: i32;
  opacity: i32;
  clipX: i32;
  clipY: i32;
  clipW: i32;
  clipH: i32;
  flags: i32;
  surfaceId: i32;
  ownerToken: i64;
}

export struct PresentDamage {
  dirty: i32;
  x0: i32;
  y0: i32;
  x1: i32;
  y1: i32;
}

export struct PresentScene {
  maxNodes: i32;
  maxSurfaces: i32;
  nodeCount: i32;
  surfaceCount: i32;
  rootNodeId: i32;
  drawOrderCount: i32;
  damageDirty: i32;
  dmgX0: i32;
  dmgY0: i32;
  dmgX1: i32;
  dmgY1: i32;
  scratchWx: i32;
  scratchWy: i32;
  _pad0: i32;
  nodesPtr: usize;
  surfacesPtr: usize;
  orderPtr: usize;
}

function align8(n: i32): i32 {
  let rem: i32 = n & 7;
  return n if rem == 0 else (n + (8 - rem));
}

export function presentSceneRequiredBytes(maxNodes: i32, maxSurfaces: i32): i32 {
  if (maxNodes <= 0 || maxSurfaces <= 0) return 0;
  let nodesBytes: i32 = align8(maxNodes * (sizeof(PresentNode) as i32));
  let surfsBytes: i32 = align8(maxSurfaces * (sizeof(PresentSurface) as i32));
  let orderBytes: i32 = align8(maxNodes * 4);
  return nodesBytes + surfsBytes + orderBytes;
}

export function presentSceneNodePtr(scenePtr: usize, nodeId: i32): usize {
  if (scenePtr == 0 || nodeId < 0) return 0;
  let s: PresentScene = (scenePtr as PresentScene);
  if (s.nodesPtr == 0 || nodeId >= s.nodeCount) return 0;
  return s.nodesPtr + ((nodeId * (sizeof(PresentNode) as i32)) as usize);
}

export function presentSceneSurfacePtr(scenePtr: usize, surfaceId: i32): usize {
  if (scenePtr == 0 || surfaceId < 0) return 0;
  let s: PresentScene = (scenePtr as PresentScene);
  if (s.surfacesPtr == 0 || surfaceId >= s.surfaceCount) return 0;
  return s.surfacesPtr + ((surfaceId * (sizeof(PresentSurface) as i32)) as usize);
}

export function presentSceneInitAt(
  scenePtr: usize,
  memPtr: usize,
  maxNodes: i32,
  maxSurfaces: i32
): usize {
  if (scenePtr == 0 || memPtr == 0 || maxNodes <= 0 || maxSurfaces <= 0) return 0;
  let req: i32 = presentSceneRequiredBytes(maxNodes, maxSurfaces);
  memZero(memPtr, req);

  let nodesBytes: i32 = align8(maxNodes * (sizeof(PresentNode) as i32));
  let surfsBytes: i32 = align8(maxSurfaces * (sizeof(PresentSurface) as i32));

  let sc: PresentScene = (scenePtr as PresentScene);
  sc.maxNodes = maxNodes;
  sc.maxSurfaces = maxSurfaces;
  sc.nodeCount = 1;
  sc.surfaceCount = 0;
  sc.rootNodeId = 0;
  sc.drawOrderCount = 0;
  sc.damageDirty = 0;
  sc.dmgX0 = 0;
  sc.dmgY0 = 0;
  sc.dmgX1 = 0;
  sc.dmgY1 = 0;
  sc.scratchWx = 0;
  sc.scratchWy = 0;
  sc._pad0 = 0;
  sc.nodesPtr = memPtr;
  sc.surfacesPtr = memPtr + (nodesBytes as usize);
  sc.orderPtr = sc.surfacesPtr + (surfsBytes as usize);

  let root: PresentNode = (sc.nodesPtr as PresentNode);
  root.used = 1;
  root.parentId = -1;
  root.firstChild = -1;
  root.nextSibling = -1;
  root.opacity = 255;
  root.flags = SCENE_NODE_VISIBLE;
  root.surfaceId = -1;
  root.ownerToken = 0i64;
  return scenePtr;
}

export function presentSceneMarkDirty(scenePtr: usize, x: i32, y: i32, w: i32, h: i32): void {
  if (scenePtr == 0 || w <= 0 || h <= 0) return;
  let sc: PresentScene = (scenePtr as PresentScene);
  let x1: i32 = x + w;
  let y1: i32 = y + h;
  if (sc.damageDirty == 0) {
    sc.damageDirty = 1;
    sc.dmgX0 = x;
    sc.dmgY0 = y;
    sc.dmgX1 = x1;
    sc.dmgY1 = y1;
    return;
  }
  if (x < sc.dmgX0) sc.dmgX0 = x;
  if (y < sc.dmgY0) sc.dmgY0 = y;
  if (x1 > sc.dmgX1) sc.dmgX1 = x1;
  if (y1 > sc.dmgY1) sc.dmgY1 = y1;
}

export function presentSceneClearDamage(scenePtr: usize): void {
  if (scenePtr == 0) return;
  let sc: PresentScene = (scenePtr as PresentScene);
  sc.damageDirty = 0;
  sc.dmgX0 = 0;
  sc.dmgY0 = 0;
  sc.dmgX1 = 0;
  sc.dmgY1 = 0;
}

export function presentSceneCreateSurface(
  scenePtr: usize,
  w: i32,
  h: i32,
  stride: i32,
  pixFmt: i32,
  ownerToken: i64
): i32 {
  if (scenePtr == 0 || w <= 0 || h <= 0 || stride <= 0) return KERR_INVAL;
  let sc: PresentScene = (scenePtr as PresentScene);
  if (sc.surfacesPtr == 0 || sc.surfaceCount >= sc.maxSurfaces) return KERR_NOSPC;

  let sid: i32 = sc.surfaceCount;
  sc.surfaceCount = sid + 1;
  let sp: usize = presentSceneSurfacePtr(scenePtr, sid);
  let surf: PresentSurface = (sp as PresentSurface);
  surf.used = 1;
  surf.width = w;
  surf.height = h;
  surf.strideBytes = stride;
  surf.pixFmt = pixFmt;
  surf.latchedSlot = -1;
  surf.gfxTexId = 0;
  surf._pad0 = 0;
  surf.poolPtr = 0;
  surf.releaseNotifPtr = 0;
  surf.ownerToken = ownerToken;
  surf.commitCount = 0i64;
  return sid;
}

export function presentSceneCreateNode(
  scenePtr: usize,
  parentId: i32,
  ownerToken: i64
): i32 {
  if (scenePtr == 0) return KERR_INVAL;
  let sc: PresentScene = (scenePtr as PresentScene);
  if (sc.nodesPtr == 0 || sc.nodeCount >= sc.maxNodes) return KERR_NOSPC;
  let pid: i32 = sc.rootNodeId if parentId < 0 else parentId;
  let pPtr: usize = presentSceneNodePtr(scenePtr, pid);
  if (pPtr == 0) return KERR_INVAL;

  let nid: i32 = sc.nodeCount;
  sc.nodeCount = nid + 1;
  let np: usize = presentSceneNodePtr(scenePtr, nid);
  let n: PresentNode = (np as PresentNode);
  n.used = 1;
  n.parentId = pid;
  n.firstChild = -1;
  n.nextSibling = -1;
  n.x = 0;
  n.y = 0;
  n.width = 0;
  n.height = 0;
  n.zOrder = 0;
  n.opacity = 255;
  n.clipX = 0;
  n.clipY = 0;
  n.clipW = 0;
  n.clipH = 0;
  n.flags = SCENE_NODE_VISIBLE;
  n.surfaceId = -1;
  n.ownerToken = ownerToken;

  // Link as child of parent
  let p: PresentNode = (pPtr as PresentNode);
  n.nextSibling = p.firstChild;
  p.firstChild = nid;
  return nid;
}

export function presentSceneWorldPos(
  scenePtr: usize,
  nodeId: i32,
  outXPtr: ptr<i32>,
  outYPtr: ptr<i32>
): i32 {
  if (scenePtr == 0 || (outXPtr as usize) == 0 || (outYPtr as usize) == 0) return KERR_INVAL;
  let sc: PresentScene = (scenePtr as PresentScene);
  let cur: i32 = nodeId;
  let wx: i32 = 0;
  let wy: i32 = 0;
  let steps: i32 = 0;
  while (cur >= 0 && steps < sc.maxNodes) {
    let np: usize = presentSceneNodePtr(scenePtr, cur);
    if (np == 0) return KERR_INVAL;
    let n: PresentNode = (np as PresentNode);
    if (n.used == 0) return KERR_INVAL;
    wx += n.x;
    wy += n.y;
    cur = n.parentId;
    steps += 1;
  }
  outXPtr[0] = wx;
  outYPtr[0] = wy;
  return KERR_OK;
}

function markNodeWorldDirty(scenePtr: usize, nodeId: i32): void {
  let np: usize = presentSceneNodePtr(scenePtr, nodeId);
  if (np == 0) return;
  let n: PresentNode = (np as PresentNode);
  if (n.used == 0 || n.width <= 0 || n.height <= 0) return;
  let sc: PresentScene = (scenePtr as PresentScene);
  let cur: i32 = nodeId;
  let wx: i32 = 0;
  let wy: i32 = 0;
  let steps: i32 = 0;
  while (cur >= 0 && steps < sc.maxNodes) {
    let cp: usize = presentSceneNodePtr(scenePtr, cur);
    if (cp == 0) break;
    let cn: PresentNode = (cp as PresentNode);
    wx += cn.x;
    wy += cn.y;
    cur = cn.parentId;
    steps += 1;
  }
  presentSceneMarkDirty(scenePtr, wx, wy, n.width, n.height);
}

export function presentSceneAttachView(
  scenePtr: usize,
  parentNodeId: i32,
  parentToken: i64,
  childNodeId: i32,
  childToken: i64
): i32 {
  if (scenePtr == 0 || parentNodeId == childNodeId) return KERR_INVAL;
  let pPtr: usize = presentSceneNodePtr(scenePtr, parentNodeId);
  let cPtr: usize = presentSceneNodePtr(scenePtr, childNodeId);
  if (pPtr == 0 || cPtr == 0) return KERR_INVAL;
  let p: PresentNode = (pPtr as PresentNode);
  let c: PresentNode = (cPtr as PresentNode);
  if (p.used == 0 || c.used == 0) return KERR_INVAL;
  if (p.ownerToken != parentToken || c.ownerToken != childToken) return KERR_PERM;

  // Reject cycles by walking ancestors of parentNodeId
  let sc: PresentScene = (scenePtr as PresentScene);
  let anc: i32 = parentNodeId;
  let steps: i32 = 0;
  while (anc >= 0 && steps < sc.maxNodes) {
    if (anc == childNodeId) return KERR_INVAL;
    let ap: usize = presentSceneNodePtr(scenePtr, anc);
    if (ap == 0) break;
    anc = (ap as PresentNode).parentId;
    steps += 1;
  }

  markNodeWorldDirty(scenePtr, childNodeId);

  // Detach from current parent sibling chain
  if (c.parentId >= 0) {
    let oldPPtr: usize = presentSceneNodePtr(scenePtr, c.parentId);
    if (oldPPtr != 0) {
      let oldP: PresentNode = (oldPPtr as PresentNode);
      if (oldP.firstChild == childNodeId) {
        oldP.firstChild = c.nextSibling;
      } else {
        let sib: i32 = oldP.firstChild;
        while (sib >= 0) {
          let sibPtr: usize = presentSceneNodePtr(scenePtr, sib);
          if (sibPtr == 0) break;
          let sn: PresentNode = (sibPtr as PresentNode);
          if (sn.nextSibling == childNodeId) {
            sn.nextSibling = c.nextSibling;
            break;
          }
          sib = sn.nextSibling;
        }
      }
    }
  }

  c.parentId = parentNodeId;
  c.nextSibling = p.firstChild;
  p.firstChild = childNodeId;
  markNodeWorldDirty(scenePtr, childNodeId);
  return KERR_OK;
}

export function presentSceneSetLayout(
  scenePtr: usize,
  nodeId: i32,
  ownerToken: i64,
  x: i32,
  y: i32,
  w: i32,
  h: i32,
  zOrder: i32,
  opacity: i32
): i32 {
  let np: usize = presentSceneNodePtr(scenePtr, nodeId);
  if (np == 0 || w < 0 || h < 0) return KERR_INVAL;
  let n: PresentNode = (np as PresentNode);
  if (n.used == 0) return KERR_INVAL;
  if (n.ownerToken != ownerToken) return KERR_PERM;

  markNodeWorldDirty(scenePtr, nodeId);
  n.x = x;
  n.y = y;
  n.width = w;
  n.height = h;
  n.zOrder = zOrder;
  n.opacity = 0 if opacity < 0 else (255 if opacity > 255 else opacity);
  n.flags = n.flags | SCENE_NODE_DIRTY;
  markNodeWorldDirty(scenePtr, nodeId);
  return KERR_OK;
}

export function presentSceneSetFlags(
  scenePtr: usize,
  nodeId: i32,
  ownerToken: i64,
  flags: i32
): i32 {
  let np: usize = presentSceneNodePtr(scenePtr, nodeId);
  if (np == 0) return KERR_INVAL;
  let n: PresentNode = (np as PresentNode);
  if (n.used == 0) return KERR_INVAL;
  if (n.ownerToken != ownerToken) return KERR_PERM;
  n.flags = flags;
  markNodeWorldDirty(scenePtr, nodeId);
  return KERR_OK;
}

export function presentSceneSetClip(
  scenePtr: usize,
  nodeId: i32,
  ownerToken: i64,
  cx: i32,
  cy: i32,
  cw: i32,
  ch: i32
): i32 {
  let np: usize = presentSceneNodePtr(scenePtr, nodeId);
  if (np == 0 || cw < 0 || ch < 0) return KERR_INVAL;
  let n: PresentNode = (np as PresentNode);
  if (n.used == 0) return KERR_INVAL;
  if (n.ownerToken != ownerToken) return KERR_PERM;
  n.clipX = cx;
  n.clipY = cy;
  n.clipW = cw;
  n.clipH = ch;
  markNodeWorldDirty(scenePtr, nodeId);
  return KERR_OK;
}

export function presentSceneBindSurface(
  scenePtr: usize,
  nodeId: i32,
  surfaceId: i32,
  ownerToken: i64
): i32 {
  let np: usize = presentSceneNodePtr(scenePtr, nodeId);
  let sp: usize = presentSceneSurfacePtr(scenePtr, surfaceId);
  if (np == 0 || sp == 0) return KERR_INVAL;
  let n: PresentNode = (np as PresentNode);
  let s: PresentSurface = (sp as PresentSurface);
  if (n.used == 0 || s.used == 0) return KERR_INVAL;
  if (n.ownerToken != ownerToken || s.ownerToken != ownerToken) return KERR_PERM;

  n.surfaceId = surfaceId;
  markNodeWorldDirty(scenePtr, nodeId);
  return KERR_OK;
}

export function presentSceneMarkSurfaceDirty(scenePtr: usize, surfaceId: i32): void {
  if (scenePtr == 0 || surfaceId < 0) return;
  let sc: PresentScene = (scenePtr as PresentScene);
  for (let i: i32 = 0; i < sc.nodeCount; i++) {
    let n: PresentNode = ((presentSceneNodePtr(scenePtr, i)) as PresentNode);
    if (n.used != 0 && n.surfaceId == surfaceId) {
      markNodeWorldDirty(scenePtr, i);
    }
  }
}

export function presentSceneBuildDrawOrder(scenePtr: usize): i32 {
  if (scenePtr == 0) return 0;
  let sc: PresentScene = (scenePtr as PresentScene);
  if (sc.orderPtr == 0) return 0;

  let count: i32 = 0;
  for (let i: i32 = 0; i < sc.nodeCount; i++) {
    let n: PresentNode = ((presentSceneNodePtr(scenePtr, i)) as PresentNode);
    if (
      n.used != 0 &&
      (n.flags & SCENE_NODE_VISIBLE) != 0 &&
      n.surfaceId >= 0 &&
      n.width > 0 &&
      n.height > 0 &&
      n.opacity > 0
    ) {
      store<i32>(sc.orderPtr + ((count * 4) as usize), i);
      count += 1;
    }
  }

  // Stable insertion sort back-to-front by zOrder
  for (let i: i32 = 1; i < count; i++) {
    let keyId: i32 = load<i32>(sc.orderPtr + ((i * 4) as usize));
    let keyZ: i32 = ((presentSceneNodePtr(scenePtr, keyId)) as PresentNode).zOrder;
    let j: i32 = i - 1;
    while (j >= 0) {
      let curId: i32 = load<i32>(sc.orderPtr + ((j * 4) as usize));
      let curZ: i32 = ((presentSceneNodePtr(scenePtr, curId)) as PresentNode).zOrder;
      if (curZ <= keyZ) break;
      store<i32>(sc.orderPtr + (((j + 1) * 4) as usize), curId);
      j -= 1;
    }
    store<i32>(sc.orderPtr + (((j + 1) * 4) as usize), keyId);
  }

  sc.drawOrderCount = count;
  return count;
}
