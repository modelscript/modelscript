// SPDX-License-Identifier: AGPL-3.0-or-later
// Per-Process Capability Space (CSpace) with O(1) Slot Lookup, Generation-Packed Handles,
// and Intrusive Capability Derivation Tree (CDT) Supporting Cross-CSpace O(descendants) Revocation.
// Zero-allocation Ring-0 safe: operates exclusively on caller-provided buffers.

import {
  CAP_HANDLE_INVALID,
  KERR_BADCAP,
  KERR_INVAL,
  KERR_NOSPC,
  KERR_OK,
  KERR_PERM,
  KERR_REVOKED,
  memCopy,
} from "../core/types";
import {
  CAP_ALL,
  CAP_DERIVE,
  CAP_NONE,
  CAP_REVOKE,
  rightsAttenuate,
  rightsContains,
} from "./rights";
import {
  CAP_OBJ_NONE,
  capObjDecRef,
  capObjGen,
  capObjIncRef,
  capObjKind,
} from "./objects";

export const CAP_MAX_SLOTS: i32 = 65536;

export struct CapSlot {
  used: i32;
  gen: i32;
  objKind: i32;
  objId: i32;
  rights: i32;
  cdtIdx: i32;   // While free (used == 0), holds next free slotIdx or -1
  objGen: i32;
  _pad0: i32;
  badge: i64;
}

export struct CdtNode {
  used: i32;
  slotIdx: i32;
  parentIdx: i32;
  firstChild: i32;
  nextSibling: i32;
  prevSibling: i32;
  csPtr: usize;
}

export struct CdtPool {
  maxNodes: i32;
  freeHead: i32;
  usedCount: i32;
  _pad0: i32;
  nodesPtr: usize;
}

export struct CSpace {
  maxSlots: i32;
  freeHead: i32;
  usedCount: i32;
  lastErr: i32;
  slotsPtr: usize;
  objTablePtr: usize;
  cdtPoolPtr: usize;
}

fn nextSlotGen15(g: i32): i32 {
  let n: i32 = (g + 1) & 0x7FFF;
  return n <= 0 ? 1 : n;
}

fn packCapHandle(gen: i32, slotIdx: i32): i32 {
  return ((gen & 0x7FFF) << 16) | (slotIdx & 0xFFFF);
}

fn slotAt(slotsPtr: usize, idx: i32): usize {
  return slotsPtr + ((idx * sizeof(CapSlot)) as usize);
}

fn cdtNodeAt(nodesPtr: usize, idx: i32): usize {
  return nodesPtr + ((idx * sizeof(CdtNode)) as usize);
}

export fn cdtPoolRequiredBytes(maxNodes: i32): i32 {
  if (maxNodes <= 0) return 0;
  return maxNodes * sizeof(CdtNode);
}

export fn cdtPoolInitAt(poolPtr: usize, memPtr: usize, maxNodes: i32): usize {
  if (poolPtr == 0 || memPtr == 0 || maxNodes <= 0) return 0;
  let pool: CdtPool = changetype<CdtPool>(poolPtr);
  pool.maxNodes = maxNodes;
  pool.freeHead = 0;
  pool.usedCount = 0;
  pool._pad0 = 0;
  pool.nodesPtr = memPtr;

  for (let i: i32 = 0; i < maxNodes; i++) {
    let np: usize = cdtNodeAt(memPtr, i);
    let n: CdtNode = changetype<CdtNode>(np);
    n.used = 0;
    n.slotIdx = -1;
    n.parentIdx = -1;
    n.firstChild = -1;
    n.nextSibling = (i + 1 < maxNodes) ? (i + 1) : -1;
    n.prevSibling = -1;
    n.csPtr = 0;
  }
  return poolPtr;
}

fn cdtAllocNode(poolPtr: usize, csPtr: usize, slotIdx: i32): i32 {
  if (poolPtr == 0) return -1;
  let pool: CdtPool = changetype<CdtPool>(poolPtr);
  if (pool.nodesPtr == 0 || pool.freeHead < 0 || pool.freeHead >= pool.maxNodes) return -1;

  let idx: i32 = pool.freeHead;
  let n: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, idx));
  pool.freeHead = n.nextSibling;
  pool.usedCount = pool.usedCount + 1;

  n.used = 1;
  n.slotIdx = slotIdx;
  n.parentIdx = -1;
  n.firstChild = -1;
  n.nextSibling = -1;
  n.prevSibling = -1;
  n.csPtr = csPtr;
  return idx;
}

fn cdtFreeNode(poolPtr: usize, idx: i32): void {
  if (poolPtr == 0) return;
  let pool: CdtPool = changetype<CdtPool>(poolPtr);
  if (pool.nodesPtr == 0 || idx < 0 || idx >= pool.maxNodes) return;
  let n: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, idx));
  n.used = 0;
  n.slotIdx = -1;
  n.parentIdx = -1;
  n.firstChild = -1;
  n.prevSibling = -1;
  n.csPtr = 0;
  n.nextSibling = pool.freeHead;
  pool.freeHead = idx;
  if (pool.usedCount > 0) pool.usedCount = pool.usedCount - 1;
}

fn cdtAttachChild(poolPtr: usize, parentIdx: i32, childIdx: i32): void {
  if (poolPtr == 0 || parentIdx < 0 || childIdx < 0) return;
  let pool: CdtPool = changetype<CdtPool>(poolPtr);
  if (pool.nodesPtr == 0 || parentIdx >= pool.maxNodes || childIdx >= pool.maxNodes) return;

  let p: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, parentIdx));
  let c: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, childIdx));
  let oldFirst: i32 = p.firstChild;

  c.parentIdx = parentIdx;
  c.prevSibling = -1;
  c.nextSibling = oldFirst;
  if (oldFirst >= 0 && oldFirst < pool.maxNodes) {
    let f: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, oldFirst));
    f.prevSibling = childIdx;
  }
  p.firstChild = childIdx;
}

fn cdtDetachFromParent(poolPtr: usize, idx: i32): void {
  if (poolPtr == 0 || idx < 0) return;
  let pool: CdtPool = changetype<CdtPool>(poolPtr);
  if (pool.nodesPtr == 0 || idx >= pool.maxNodes) return;

  let n: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, idx));
  let pIdx: i32 = n.parentIdx;
  let prevIdx: i32 = n.prevSibling;
  let nextIdx: i32 = n.nextSibling;

  if (prevIdx >= 0 && prevIdx < pool.maxNodes) {
    let prev: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, prevIdx));
    prev.nextSibling = nextIdx;
  } else if (pIdx >= 0 && pIdx < pool.maxNodes) {
    let p: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, pIdx));
    if (p.firstChild == idx) {
      p.firstChild = nextIdx;
    }
  }
  if (nextIdx >= 0 && nextIdx < pool.maxNodes) {
    let nxt: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, nextIdx));
    nxt.prevSibling = prevIdx;
  }

  n.parentIdx = -1;
  n.prevSibling = -1;
  n.nextSibling = -1;
}

export fn cspaceRequiredBytes(maxSlots: i32): i32 {
  if (maxSlots <= 0) return 0;
  let count: i32 = maxSlots > CAP_MAX_SLOTS ? CAP_MAX_SLOTS : maxSlots;
  return count * sizeof(CapSlot);
}

export fn cspaceInitAt(
  csPtr: usize,
  memPtr: usize,
  maxSlots: i32,
  objTablePtr: usize,
  cdtPoolPtr: usize
): usize {
  if (csPtr == 0 || memPtr == 0 || maxSlots <= 0) return 0;
  let count: i32 = maxSlots > CAP_MAX_SLOTS ? CAP_MAX_SLOTS : maxSlots;
  let cs: CSpace = changetype<CSpace>(csPtr);
  cs.maxSlots = count;
  cs.freeHead = 0;
  cs.usedCount = 0;
  cs.lastErr = KERR_OK;
  cs.slotsPtr = memPtr;
  cs.objTablePtr = objTablePtr;
  cs.cdtPoolPtr = cdtPoolPtr;

  for (let i: i32 = 0; i < count; i++) {
    let sp: usize = slotAt(memPtr, i);
    let s: CapSlot = changetype<CapSlot>(sp);
    s.used = 0;
    s.gen = 1;
    s.objKind = CAP_OBJ_NONE;
    s.objId = -1;
    s.rights = CAP_NONE;
    s.cdtIdx = (i + 1 < count) ? (i + 1) : -1;
    s.objGen = 0;
    s._pad0 = 0;
    s.badge = 0 as i64;
  }
  return csPtr;
}

export fn cspaceLastErr(csPtr: usize): i32 {
  if (csPtr == 0) return KERR_INVAL;
  let cs: CSpace = changetype<CSpace>(csPtr);
  return cs.lastErr;
}

fn clearSlotAndPushFree(csPtr: usize, slotIdx: i32, decRefObj: bool): void {
  let cs: CSpace = changetype<CSpace>(csPtr);
  let sp: usize = slotAt(cs.slotsPtr, slotIdx);
  let s: CapSlot = changetype<CapSlot>(sp);

  let oldKind: i32 = s.objKind;
  let oldId: i32 = s.objId;
  let oldObjGen: i32 = s.objGen;

  s.used = 0;
  s.gen = nextSlotGen15(s.gen);
  s.objKind = CAP_OBJ_NONE;
  s.objId = -1;
  s.rights = CAP_NONE;
  s.cdtIdx = cs.freeHead;
  s.objGen = 0;
  s._pad0 = 0;
  s.badge = 0 as i64;

  cs.freeHead = slotIdx;
  if (cs.usedCount > 0) cs.usedCount = cs.usedCount - 1;

  if (decRefObj && cs.objTablePtr != 0 && oldId >= 0) {
    if (capObjKind(cs.objTablePtr, oldId) == oldKind && capObjGen(cs.objTablePtr, oldId) == oldObjGen) {
      capObjDecRef(cs.objTablePtr, oldId);
    }
  }
}

fn resolveSlotInternal(csPtr: usize, handle: i32, requiredRights: i32): usize {
  if (csPtr == 0) return 0;
  let cs: CSpace = changetype<CSpace>(csPtr);
  if (cs.slotsPtr == 0 || cs.maxSlots <= 0 || handle < 0) {
    cs.lastErr = KERR_BADCAP;
    return 0;
  }

  let slotIdx: i32 = handle & 0xFFFF;
  let hGen: i32 = (handle >> 16) & 0x7FFF;
  if (slotIdx < 0 || slotIdx >= cs.maxSlots || hGen <= 0) {
    cs.lastErr = KERR_BADCAP;
    return 0;
  }

  let sp: usize = slotAt(cs.slotsPtr, slotIdx);
  let s: CapSlot = changetype<CapSlot>(sp);
  let slotGen15: i32 = s.gen & 0x7FFF;

  if (s.used == 0) {
    if (s.gen > 1 && hGen != slotGen15 && hGen < s.gen) {
      cs.lastErr = KERR_REVOKED;
    } else {
      cs.lastErr = KERR_BADCAP;
    }
    return 0;
  }

  if (hGen != slotGen15) {
    cs.lastErr = hGen < s.gen ? KERR_REVOKED : KERR_BADCAP;
    return 0;
  }

  if (cs.objTablePtr != 0) {
    let curKind: i32 = capObjKind(cs.objTablePtr, s.objId);
    let curGen: i32 = capObjGen(cs.objTablePtr, s.objId);
    if (curKind != s.objKind || curKind == CAP_OBJ_NONE || curGen != s.objGen) {
      cs.lastErr = KERR_REVOKED;
      return 0;
    }
  }

  if (!rightsContains(s.rights, requiredRights)) {
    cs.lastErr = KERR_PERM;
    return 0;
  }

  cs.lastErr = KERR_OK;
  return sp;
}

export fn cspaceSlotPtr(csPtr: usize, handle: i32, requiredRights: i32): usize {
  return resolveSlotInternal(csPtr, handle, requiredRights);
}

export fn cspaceLookup(csPtr: usize, handle: i32, requiredRights: i32, outSlotPtr: usize): i32 {
  if (csPtr == 0) return KERR_INVAL;
  let sp: usize = resolveSlotInternal(csPtr, handle, requiredRights);
  if (sp == 0) {
    let cs: CSpace = changetype<CSpace>(csPtr);
    return cs.lastErr;
  }
  if (outSlotPtr != 0) {
    memCopy(outSlotPtr, sp, sizeof(CapSlot));
  }
  return KERR_OK;
}

export fn cspaceMint(csPtr: usize, objKind: i32, objId: i32, rights: i32, badge: i64): i32 {
  if (csPtr == 0 || objKind <= CAP_OBJ_NONE || objId < 0) return KERR_INVAL;
  let cs: CSpace = changetype<CSpace>(csPtr);
  if (cs.slotsPtr == 0 || cs.maxSlots <= 0) return KERR_INVAL;

  let objGen: i32 = 0;
  if (cs.objTablePtr != 0) {
    let curKind: i32 = capObjKind(cs.objTablePtr, objId);
    if (curKind != objKind) return KERR_BADCAP;
    objGen = capObjGen(cs.objTablePtr, objId);
    if (objGen <= 0) return KERR_BADCAP;
  }

  let slotIdx: i32 = cs.freeHead;
  if (slotIdx < 0 || slotIdx >= cs.maxSlots) return KERR_NOSPC;

  let cdtIdx: i32 = -1;
  if (cs.cdtPoolPtr != 0) {
    cdtIdx = cdtAllocNode(cs.cdtPoolPtr, csPtr, slotIdx);
    if (cdtIdx < 0) return KERR_NOSPC;
  }

  let sp: usize = slotAt(cs.slotsPtr, slotIdx);
  let s: CapSlot = changetype<CapSlot>(sp);
  cs.freeHead = s.cdtIdx;
  cs.usedCount = cs.usedCount + 1;

  if (s.gen <= 0) s.gen = 1;
  s.used = 1;
  s.objKind = objKind;
  s.objId = objId;
  s.rights = rights & CAP_ALL;
  s.cdtIdx = cdtIdx;
  s.objGen = objGen;
  s._pad0 = 0;
  s.badge = badge;

  if (cs.objTablePtr != 0) {
    capObjIncRef(cs.objTablePtr, objId);
  }
  return packCapHandle(s.gen, slotIdx);
}

export fn cspaceDerive(
  srcCsPtr: usize,
  srcHandle: i32,
  dstCsPtr: usize,
  maskRights: i32,
  newBadge: i64
): i32 {
  if (srcCsPtr == 0 || dstCsPtr == 0) return KERR_INVAL;
  let reqRights: i32 = srcCsPtr != dstCsPtr ? CAP_DERIVE : CAP_NONE;
  let srcSp: usize = resolveSlotInternal(srcCsPtr, srcHandle, reqRights);
  if (srcSp == 0) {
    let srcCsErr: CSpace = changetype<CSpace>(srcCsPtr);
    return srcCsErr.lastErr;
  }

  let srcCs: CSpace = changetype<CSpace>(srcCsPtr);
  let dstCs: CSpace = changetype<CSpace>(dstCsPtr);
  if (dstCs.slotsPtr == 0 || dstCs.maxSlots <= 0) return KERR_INVAL;

  let poolPtr: usize = srcCs.cdtPoolPtr != 0 ? srcCs.cdtPoolPtr : dstCs.cdtPoolPtr;
  if (srcCs.cdtPoolPtr != 0 && dstCs.cdtPoolPtr != 0 && srcCs.cdtPoolPtr != dstCs.cdtPoolPtr) {
    return KERR_INVAL;
  }

  let dstIdx: i32 = dstCs.freeHead;
  if (dstIdx < 0 || dstIdx >= dstCs.maxSlots) return KERR_NOSPC;

  let srcS: CapSlot = changetype<CapSlot>(srcSp);
  let newCdtIdx: i32 = -1;
  if (poolPtr != 0) {
    newCdtIdx = cdtAllocNode(poolPtr, dstCsPtr, dstIdx);
    if (newCdtIdx < 0) return KERR_NOSPC;
    if (srcS.cdtIdx >= 0) {
      cdtAttachChild(poolPtr, srcS.cdtIdx, newCdtIdx);
    }
  }

  let dstSp: usize = slotAt(dstCs.slotsPtr, dstIdx);
  let dstS: CapSlot = changetype<CapSlot>(dstSp);
  dstCs.freeHead = dstS.cdtIdx;
  dstCs.usedCount = dstCs.usedCount + 1;

  if (dstS.gen <= 0) dstS.gen = 1;
  dstS.used = 1;
  dstS.objKind = srcS.objKind;
  dstS.objId = srcS.objId;
  dstS.rights = rightsAttenuate(srcS.rights, maskRights);
  dstS.cdtIdx = newCdtIdx;
  dstS.objGen = srcS.objGen;
  dstS._pad0 = 0;
  // Preserve existing non-zero badge to prevent badge stripping across derivations.
  dstS.badge = srcS.badge != (0 as i64) ? srcS.badge : newBadge;

  if (dstCs.objTablePtr != 0 && dstS.objId >= 0) {
    capObjIncRef(dstCs.objTablePtr, dstS.objId);
  }
  return packCapHandle(dstS.gen, dstIdx);
}

export fn cspaceMove(srcCsPtr: usize, srcHandle: i32, dstCsPtr: usize): i32 {
  if (srcCsPtr == 0 || dstCsPtr == 0) return KERR_INVAL;
  let srcSp: usize = resolveSlotInternal(srcCsPtr, srcHandle, CAP_NONE);
  if (srcSp == 0) {
    let srcCsErr: CSpace = changetype<CSpace>(srcCsPtr);
    return srcCsErr.lastErr;
  }

  let srcCs: CSpace = changetype<CSpace>(srcCsPtr);
  let dstCs: CSpace = changetype<CSpace>(dstCsPtr);
  if (dstCs.slotsPtr == 0 || dstCs.maxSlots <= 0) return KERR_INVAL;
  if (srcCs.cdtPoolPtr != 0 && dstCs.cdtPoolPtr != 0 && srcCs.cdtPoolPtr != dstCs.cdtPoolPtr) {
    return KERR_INVAL;
  }

  let dstIdx: i32 = dstCs.freeHead;
  if (dstIdx < 0 || dstIdx >= dstCs.maxSlots) return KERR_NOSPC;

  let srcIdx: i32 = srcHandle & 0xFFFF;
  let srcS: CapSlot = changetype<CapSlot>(srcSp);
  let dstSp: usize = slotAt(dstCs.slotsPtr, dstIdx);
  let dstS: CapSlot = changetype<CapSlot>(dstSp);

  dstCs.freeHead = dstS.cdtIdx;
  dstCs.usedCount = dstCs.usedCount + 1;

  if (dstS.gen <= 0) dstS.gen = 1;
  dstS.used = 1;
  dstS.objKind = srcS.objKind;
  dstS.objId = srcS.objId;
  dstS.rights = srcS.rights;
  dstS.cdtIdx = srcS.cdtIdx;
  dstS.objGen = srcS.objGen;
  dstS._pad0 = 0;
  dstS.badge = srcS.badge;

  let poolPtr: usize = srcCs.cdtPoolPtr != 0 ? srcCs.cdtPoolPtr : dstCs.cdtPoolPtr;
  if (poolPtr != 0 && dstS.cdtIdx >= 0) {
    let pool: CdtPool = changetype<CdtPool>(poolPtr);
    if (pool.nodesPtr != 0 && dstS.cdtIdx < pool.maxNodes) {
      let n: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, dstS.cdtIdx));
      n.csPtr = dstCsPtr;
      n.slotIdx = dstIdx;
    }
  }

  let dstHandle: i32 = packCapHandle(dstS.gen, dstIdx);
  // Invalidate source slot without decrementing objTable refCount (ownership transferred).
  clearSlotAndPushFree(srcCsPtr, srcIdx, false);
  return dstHandle;
}

export fn cspaceDelete(csPtr: usize, handle: i32): i32 {
  if (csPtr == 0) return KERR_INVAL;
  let cs: CSpace = changetype<CSpace>(csPtr);
  if (cs.slotsPtr == 0 || cs.maxSlots <= 0 || handle < 0) return KERR_BADCAP;

  let slotIdx: i32 = handle & 0xFFFF;
  let hGen: i32 = (handle >> 16) & 0x7FFF;
  if (slotIdx < 0 || slotIdx >= cs.maxSlots || hGen <= 0) return KERR_BADCAP;

  let sp: usize = slotAt(cs.slotsPtr, slotIdx);
  let s: CapSlot = changetype<CapSlot>(sp);
  let slotGen15: i32 = s.gen & 0x7FFF;
  if (s.used == 0) {
    return (s.gen > 1 && hGen != slotGen15 && hGen < s.gen) ? KERR_REVOKED : KERR_BADCAP;
  }
  if (hGen != slotGen15) {
    return hGen < s.gen ? KERR_REVOKED : KERR_BADCAP;
  }

  let cdtIdx: i32 = s.cdtIdx;
  let poolPtr: usize = cs.cdtPoolPtr;
  if (poolPtr != 0 && cdtIdx >= 0) {
    let pool: CdtPool = changetype<CdtPool>(poolPtr);
    if (pool.nodesPtr != 0 && cdtIdx < pool.maxNodes) {
      let node: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, cdtIdx));
      let parentIdx: i32 = node.parentIdx;
      let childIdx: i32 = node.firstChild;
      let guard: i32 = 0;
      while (childIdx >= 0 && childIdx < pool.maxNodes && guard < pool.maxNodes) {
        let cNode: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, childIdx));
        let nextSib: i32 = cNode.nextSibling;
        cNode.parentIdx = -1;
        cNode.prevSibling = -1;
        cNode.nextSibling = -1;
        if (parentIdx >= 0) {
          cdtAttachChild(poolPtr, parentIdx, childIdx);
        }
        childIdx = nextSib;
        guard = guard + 1;
      }
      node.firstChild = -1;
      cdtDetachFromParent(poolPtr, cdtIdx);
      cdtFreeNode(poolPtr, cdtIdx);
    }
  }

  clearSlotAndPushFree(csPtr, slotIdx, true);
  return KERR_OK;
}

export fn cspaceRevoke(csPtr: usize, handle: i32): i32 {
  if (csPtr == 0) return KERR_INVAL;
  let sp: usize = resolveSlotInternal(csPtr, handle, CAP_REVOKE);
  if (sp == 0) {
    let csErr: CSpace = changetype<CSpace>(csPtr);
    return csErr.lastErr;
  }

  let cs: CSpace = changetype<CSpace>(csPtr);
  let s: CapSlot = changetype<CapSlot>(sp);
  let rootCdtIdx: i32 = s.cdtIdx;
  let poolPtr: usize = cs.cdtPoolPtr;
  if (poolPtr == 0 || rootCdtIdx < 0) return 0;

  let pool: CdtPool = changetype<CdtPool>(poolPtr);
  if (pool.nodesPtr == 0 || rootCdtIdx >= pool.maxNodes) return 0;

  let rootNode: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, rootCdtIdx));
  let cur: i32 = rootNode.firstChild;
  let revokedCount: i32 = 0;
  let steps: i32 = 0;
  let maxSteps: i32 = pool.maxNodes * 2 + 1;

  while (cur >= 0 && cur < pool.maxNodes && steps < maxSteps) {
    steps = steps + 1;
    let cn: CdtNode = changetype<CdtNode>(cdtNodeAt(pool.nodesPtr, cur));
    if (cn.firstChild >= 0 && cn.firstChild < pool.maxNodes) {
      cur = cn.firstChild;
    } else {
      let pIdx: i32 = cn.parentIdx;
      let nextSib: i32 = cn.nextSibling;
      let targetCsPtr: usize = cn.csPtr;
      let targetSlotIdx: i32 = cn.slotIdx;

      cdtDetachFromParent(poolPtr, cur);
      if (targetCsPtr != 0) {
        let tCs: CSpace = changetype<CSpace>(targetCsPtr);
        if (tCs.slotsPtr != 0 && targetSlotIdx >= 0 && targetSlotIdx < tCs.maxSlots) {
          let tsp: usize = slotAt(tCs.slotsPtr, targetSlotIdx);
          let ts: CapSlot = changetype<CapSlot>(tsp);
          if (ts.used != 0) {
            clearSlotAndPushFree(targetCsPtr, targetSlotIdx, true);
            revokedCount = revokedCount + 1;
          }
        }
      }
      cdtFreeNode(poolPtr, cur);

      if (nextSib >= 0) {
        cur = nextSib;
      } else if (pIdx >= 0 && pIdx != rootCdtIdx) {
        cur = pIdx;
      } else {
        cur = -1;
      }
    }
  }

  return revokedCount;
}
