// SPDX-License-Identifier: AGPL-3.0-or-later
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId } from "../diag";
import {
  AstNode,
  DECL_FLAG_CALLABLE,
  DECL_FLAG_EXPORT,
  DECL_FLAG_GETTER,
  DECL_FLAG_SETTER,
  DECL_FLAG_STATIC,
  DECL_FLAG_UNION_OVERLAY,
  NodeKind,
  appendChild,
  makeBlock,
  makeCall,
  makeIdent,
  makeIdentView,
  makeInt,
  makeLetView,
  makeParam,
  makeProp,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PIPE,
  TK_PLUS,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";
import { Elaborator, cloneAstSubstIdent } from "./util";
import { joinGenericImplMethodName } from "../ir/names";

export class EnumVariantInfo {
  namePtr: usize;
  nameLen: i32;
  enumNamePtr: usize;
  enumNameLen: i32;
  tag: i32;
  hasPayload: i32;
  isTaggedEnum: i32;
  payloadCount: i32;
  payloadFields: AstNode?;
  payloadTypeNode: AstNode?;
  next: EnumVariantInfo?;
}

let savedElabEnumVars: EnumVariantInfo? = null;

export function getElabEnumVars(): EnumVariantInfo? {
  return savedElabEnumVars;
}

export function setElabEnumVars(head: EnumVariantInfo?): void {
  savedElabEnumVars = head;
}

function writeDecInto(buf: u8*, pos: i32, val: i32): i32 {
  if (val == 0) {
    unsafe { buf[pos] = ('0' as u8); }
    return pos + 1;
  }
  let v = val;
  let start = pos;
  while (v > 0) {
    unsafe { buf[pos] = (('0' as i32) + (v % 10)) as u8; }
    pos += 1;
    v = v / 10;
  }
  let lo = start;
  let hi = pos - 1;
  while (lo < hi) {
    unsafe { let tmp = buf[lo];
    buf[lo] = buf[hi];
    buf[hi] = tmp; }
    lo += 1;
    hi -= 1;
  }
  return pos;
}

export function makeVariantFieldName(tag: i32, idx: i32): String {
  unsafe { let buf = alloc(32) as u8*;
  buf[0] = ('_' as u8);
  buf[1] = ('v' as u8);
  let pos = writeDecInto(buf, 2, tag);
  buf[pos] = ('_' as u8);
  pos = writeDecInto(buf, pos + 1, idx);
  buf[pos] = 0;
  return String.new(buf as usize, pos as isize); }
}

function makeVariantParamName(idx: i32): String {
  unsafe { let buf = alloc(24) as u8*;
  buf[0] = ('_' as u8);
  buf[1] = ('p' as u8);
  let pos = writeDecInto(buf, 2, idx);
  buf[pos] = 0;
  return String.new(buf as usize, pos as isize); }
}

const ELAB_IDX_INIT_BUCKETS: i32 = 8192;
const ELAB_IDX_INIT_NODES: i32 = 4096;
const ELAB_IDX_INIT_GEN_ENUMS: i32 = 64;

let gElabIdxActive: bool = false;
let gElabIdxProg: AstNode? = null;
let gElabIdxSlots: usize = 0; // i32[gElabIdxBucketCap], -1 = empty
let gElabIdxTails: usize = 0; // i32[gElabIdxBucketCap], -1 = empty
let gElabIdxBucketCap: i32 = 0;
let gElabIdxBucketMask: i32 = 0;
let gElabIdxNodes: usize = 0; // AstNode*[gElabIdxNodeCap]
let gElabIdxNext: usize = 0;  // i32[gElabIdxNodeCap]
let gElabIdxNodeCap: i32 = 0;
let gElabIdxNodeCount: i32 = 0;
let gElabIdxLastTail: AstNode? = null;
let gElabGenEnums: usize = 0; // AstNode*[gElabGenEnumCap]
let gElabGenEnumCap: i32 = 0;
let gElabGenEnumCount: i32 = 0;

function fnv1a32Elab(ptr: usize, len: i32): u32 {
  unsafe { let b = ptr as u8*;
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < len) {
    h = (h ^ (b[i] as u32)) * (16777619 as u32);
    i += 1;
  }
  return h; }
}

function fnv1a32ElabJoined(p1: usize, l1: i32, p2: usize, l2: i32): u32 {
  unsafe { let b1 = p1 as u8*;
  let b2 = p2 as u8*;
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < l1) {
    h = (h ^ (b1[i] as u32)) * (16777619 as u32);
    i += 1;
  }
  h = (h ^ (95 as u32)) * (16777619 as u32);
  let j = 0;
  while (j < l2) {
    h = (h ^ (b2[j] as u32)) * (16777619 as u32);
    j += 1;
  }
  return h; }
}

function fnv1a32ElabJoinedTag(p1: usize, l1: i32, tagPtr: usize, tagLen: i32, p2: usize, l2: i32): u32 {
  unsafe { let b1 = p1 as u8*;
  let bt = tagPtr as u8*;
  let b2 = p2 as u8*;
  let h: u32 = 2166136261 as u32;
  let i = 0;
  while (i < l1) {
    h = (h ^ (b1[i] as u32)) * (16777619 as u32);
    i += 1;
  }
  let t = 0;
  while (t < tagLen) {
    h = (h ^ (bt[t] as u32)) * (16777619 as u32);
    t += 1;
  }
  let j = 0;
  while (j < l2) {
    h = (h ^ (b2[j] as u32)) * (16777619 as u32);
    j += 1;
  }
  return h; }
}

function elabIdxGrowNodes(): void {
  let oldCap = gElabIdxNodeCap;
  let newCap = oldCap * 2;
  let newNodes = alloc((newCap * 8) as usize);
  let newNext = alloc((newCap * 4) as usize);
  copyBytes(newNodes, gElabIdxNodes, (oldCap * 8) as usize);
  copyBytes(newNext, gElabIdxNext, (oldCap * 4) as usize);
  gElabIdxNodes = newNodes;
  gElabIdxNext = newNext;
  gElabIdxNodeCap = newCap;
}

function elabIdxGrowGenEnums(): void {
  let oldCap = gElabGenEnumCap;
  let newCap = oldCap * 2;
  let newArr = alloc((newCap * 8) as usize);
  copyBytes(newArr, gElabGenEnums, (oldCap * 8) as usize);
  gElabGenEnums = newArr;
  gElabGenEnumCap = newCap;
}

function elabIdxRehash(newBucketCap: i32): void {
  let newSlots = alloc((newBucketCap * 4) as usize);
  let newTails = alloc((newBucketCap * 4) as usize);
  let newMask = newBucketCap - 1;
  unsafe { let slots = newSlots as i32*;
  let tails = newTails as i32*;
  let z = 0;
  while (z < newBucketCap) {
    slots[z] = -1;
    tails[z] = -1;
    z += 1;
  }
  let nodes = gElabIdxNodes as usize*;
  let nexts = gElabIdxNext as i32*;
  let i = 0;
  while (i < gElabIdxNodeCount) {
    let d = nodes[i] as AstNode;
    nexts[i] = -1;
    let bucket = (fnv1a32Elab(d.namePtr, d.nameLen) as i32) & newMask;
    let tIdx = tails[bucket];
    if (tIdx < 0) {
      slots[bucket] = i;
      tails[bucket] = i;
    } else {
      nexts[tIdx] = i;
      tails[bucket] = i;
    }
    i += 1;
  } }
  gElabIdxSlots = newSlots;
  gElabIdxTails = newTails;
  gElabIdxBucketCap = newBucketCap;
  gElabIdxBucketMask = newMask;
}

function elabIdxAdd(d: AstNode): void {
  if (d.kind == NodeKind.Enum && d.left != null) {
    if (gElabGenEnumCount >= gElabGenEnumCap) {
      elabIdxGrowGenEnums();
    }
    let gi = gElabGenEnumCount;
    gElabGenEnumCount += 1;
    unsafe { (gElabGenEnums as usize*)[gi] = d as usize; }
  }
  if (d.nameLen <= 0 || d.namePtr == 0) return;
  if (gElabIdxNodeCount * 4 >= gElabIdxBucketCap * 3) {
    elabIdxRehash(gElabIdxBucketCap * 2);
  }
  if (gElabIdxNodeCount >= gElabIdxNodeCap) {
    elabIdxGrowNodes();
  }
  let idx = gElabIdxNodeCount;
  gElabIdxNodeCount += 1;
  unsafe { let nodes = gElabIdxNodes as usize*;
  let nexts = gElabIdxNext as i32*;
  let slots = gElabIdxSlots as i32*;
  let tails = gElabIdxTails as i32*;
  nodes[idx] = d as usize;
  nexts[idx] = -1;
  let bucket = (fnv1a32Elab(d.namePtr, d.nameLen) as i32) & gElabIdxBucketMask;
  let tIdx = tails[bucket];
  if (tIdx < 0) {
    slots[bucket] = idx;
    tails[bucket] = idx;
  } else {
    nexts[tIdx] = idx;
    tails[bucket] = idx;
  } }
}

function syncElabDeclIndex(prog: AstNode): bool {
  if (!gElabIdxActive || gElabIdxProg != prog) return false;
  let last = gElabIdxLastTail;
  let cur = last.next if last != null else prog.firstChild;
  while (cur != null) {
    let d = cur;
    elabIdxAdd(d);
    gElabIdxLastTail = d;
    cur = d.next;
  }
  return true;
}

export function rebuildElabDeclIndex(prog: AstNode): void {
  gElabIdxProg = prog;
  gElabIdxBucketCap = ELAB_IDX_INIT_BUCKETS;
  gElabIdxBucketMask = ELAB_IDX_INIT_BUCKETS - 1;
  gElabIdxNodeCap = ELAB_IDX_INIT_NODES;
  gElabIdxNodeCount = 0;
  gElabIdxLastTail = null;
  gElabGenEnumCap = ELAB_IDX_INIT_GEN_ENUMS;
  gElabGenEnumCount = 0;
  gElabIdxSlots = alloc((ELAB_IDX_INIT_BUCKETS * 4) as usize);
  gElabIdxTails = alloc((ELAB_IDX_INIT_BUCKETS * 4) as usize);
  gElabIdxNodes = alloc((ELAB_IDX_INIT_NODES * 8) as usize);
  gElabIdxNext = alloc((ELAB_IDX_INIT_NODES * 4) as usize);
  gElabGenEnums = alloc((ELAB_IDX_INIT_GEN_ENUMS * 8) as usize);
  unsafe { let slots = gElabIdxSlots as i32*;
  let tails = gElabIdxTails as i32*;
  let z = 0;
  while (z < ELAB_IDX_INIT_BUCKETS) {
    slots[z] = -1;
    tails[z] = -1;
    z += 1;
  } }
  gElabIdxActive = true;
  let cur = prog.firstChild;
  while (cur != null) {
    let d = cur;
    elabIdxAdd(d);
    gElabIdxLastTail = d;
    cur = d.next;
  }
}

export function beginElabDeclIndex(prog: AstNode): void {
  rebuildElabDeclIndex(prog);
}

export function endElabDeclIndex(): void {
  gElabIdxActive = false;
  gElabIdxProg = null;
  gElabIdxLastTail = null;
}

export function findDeclByKindAndNamePtr(prog: AstNode, kind: i32, nPtr: usize, nLen: i32): AstNode? {
  if (nLen > 0 && nPtr != 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32Elab(nPtr, nLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let d = nodes[idx] as AstNode;
      if (d.kind == kind && d.nameLen == nLen && bytesSliceEqual(d.namePtr, nLen, nPtr, nLen)) {
        return d;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == kind && cur.nameLen == nLen && (nLen == 0 || bytesSliceEqual(cur.namePtr, nLen, nPtr, nLen))) return cur;
    cur = cur.next;
  }
  return null;
}

export function findDeclByKindAndName(prog: AstNode, kind: i32, name: String): AstNode? {
  return findDeclByKindAndNamePtr(prog, kind, name.data as usize, name.len as i32);
}

export function findCallableTraitDeclByName(prog: AstNode, name: String): AstNode? {
  let nLen = name.len as i32;
  let nPtr = name.data as usize;
  if (nLen > 0 && nPtr != 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32Elab(nPtr, nLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let d = nodes[idx] as AstNode;
      if (d.kind == NodeKind.Trait && (d.op & DECL_FLAG_CALLABLE) != 0 && d.nameLen == nLen && bytesSliceEqual(d.namePtr, nLen, nPtr, nLen)) {
        return d;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Trait && (cur.op & DECL_FLAG_CALLABLE) != 0 && cur.hasName(name)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

export function hasImplForTraitAndType(prog: AstNode, traitName: String, typeName: String): bool {
  let tLen = traitName.len as i32;
  let tPtr = traitName.data as usize;
  if (tLen > 0 && tPtr != 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32Elab(tPtr, tLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let im = nodes[idx] as AstNode;
      if (im.kind == NodeKind.Impl && im.nameLen == tLen && bytesSliceEqual(im.namePtr, tLen, tPtr, tLen)) {
        let tyNode = im.typeNode;
        if (tyNode != null && tyNode.kind == NodeKind.TypeNamed && tyNode.hasName(typeName)) {
          return true;
        }
      }
      idx = nexts[idx];
    } }
    return false;
  }
  let im = prog.firstChild;
  while (im != null) {
    if (im.kind == NodeKind.Impl && im.nameLen > 0 && im.hasName(traitName)) {
      let tyNode = im.typeNode;
      if (tyNode != null && tyNode.kind == NodeKind.TypeNamed && tyNode.hasName(typeName)) {
        return true;
      }
    }
    im = im.next;
  }
  return false;
}

export function findTraitAccessorFnInProg(prog: AstNode, typeName: String, isSetter: bool, propName: String): AstNode? {
  let flag = DECL_FLAG_SETTER if isSetter else DECL_FLAG_GETTER;
  let pLen = propName.len as i32;
  let accTag = "_set_" as usize if isSetter else "_get_" as usize;
  let tLen = typeName.len as i32;
  let tPtr = typeName.data as usize;
  if (tLen > 0 && tPtr != 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32Elab(tPtr, tLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let tCur = nodes[idx] as AstNode;
      if (tCur.kind == NodeKind.Trait && tCur.nameLen == tLen && bytesSliceEqual(tCur.namePtr, tLen, tPtr, tLen)) {
        let mCur = tCur.firstChild;
        while (mCur != null) {
          if (mCur.kind == NodeKind.Fn && (mCur.op & flag) != 0) {
            if (
              mCur.hasName(propName) ||
              (mCur.nameLen == 5 + pLen &&
                bytesSliceEqual(mCur.namePtr, 5, accTag, 5) &&
                bytesSliceEqual(mCur.namePtr + 5, pLen, propName.data as usize, pLen))
            ) {
              return mCur;
            }
          }
          mCur = mCur.next;
        }
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let tCur = prog.firstChild;
  while (tCur != null) {
    if (tCur.kind == NodeKind.Trait && tCur.hasName(typeName)) {
      let mCur = tCur.firstChild;
      while (mCur != null) {
        if (mCur.kind == NodeKind.Fn && (mCur.op & flag) != 0) {
          if (
            mCur.hasName(propName) ||
            (mCur.nameLen == 5 + pLen &&
              bytesSliceEqual(mCur.namePtr, 5, accTag, 5) &&
              bytesSliceEqual(mCur.namePtr + 5, pLen, propName.data as usize, pLen))
          ) {
            return mCur;
          }
        }
        mCur = mCur.next;
      }
    }
    tCur = tCur.next;
  }
  return null;
}

export function findTypeDeclByName(prog: AstNode?, name: String): AstNode? {
  if (prog == null) return null;
  let nLen = name.len as i32;
  let nPtr = name.data as usize;
  if (nLen > 0 && nPtr != 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32Elab(nPtr, nLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let cur = nodes[idx] as AstNode;
      if (
        (cur.kind == NodeKind.Metaclass || cur.kind == NodeKind.Entity || cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) &&
        cur.nameLen == nLen &&
        bytesSliceEqual(cur.namePtr, nLen, nPtr, nLen)
      ) {
        return cur;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if (
      (cur.kind == NodeKind.Metaclass || cur.kind == NodeKind.Entity || cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) &&
      cur.hasName(name)
    ) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function findDeclByName(prog: AstNode, name: String): AstNode? {
  let nLen = name.len as i32;
  let nPtr = name.data as usize;
  if (nLen > 0 && nPtr != 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32Elab(nPtr, nLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let cur = nodes[idx] as AstNode;
      if (
        (cur.kind == NodeKind.Metaclass || cur.kind == NodeKind.Entity || cur.kind == NodeKind.Struct) &&
        cur.nameLen == nLen &&
        bytesSliceEqual(cur.namePtr, nLen, nPtr, nLen)
      ) {
        return cur;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if (
      (cur.kind == NodeKind.Metaclass || cur.kind == NodeKind.Entity || cur.kind == NodeKind.Struct) &&
      cur.hasName(name)
    ) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function findProp(listParent: AstNode, name: String): AstNode? {
  let cur = listParent.firstChild;
  while (cur != null) {
    if ((cur.kind == NodeKind.Prop || cur.kind == NodeKind.Field) && cur.hasName(name)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function cloneProp(src: AstNode): AstNode {
  let dst = newNode(NodeKind.Prop, src.line, src.col);
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.typeNode = src.typeNode;
  dst.right = src.right;
  return dst;
}

// Deep-merges properties from `srcParent` into `dstParent` (dst wins on scalar/leaf, merges on nested NodeKind.RecordLit)
export function deepMergeProps(dstParent: AstNode?, srcParent: AstNode?): void {
  if (srcParent == null || dstParent == null) return;
  let cur = srcParent.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Prop || cur.kind == NodeKind.Field) {
      let existing = findProp(dstParent, cur.nameView());
      if (existing == null) {
        appendChild(dstParent, cloneProp(cur));
      } else {
        if (existing.typeNode == null && cur.typeNode != null) {
          existing.typeNode = cur.typeNode;
        }
        let exR = existing.right;
        let curR = cur.right;
        if (
          exR != null &&
          curR != null &&
          exR.kind == NodeKind.RecordLit &&
          curR.kind == NodeKind.RecordLit
        ) {
          // Clone existing record if needed, then merge src defaults underneath
          deepMergeProps(exR, curR);
        } else if (exR == null && curR != null) {
          existing.right = curR;
        }
      }
    } else if (cur.kind == NodeKind.SymBlock) {
      // Inherit symbolic blocks (equations, requires, rules) from base/metaclass
      let blk = newNode(NodeKind.SymBlock, cur.line, cur.col);
      blk.namePtr = cur.namePtr;
      blk.nameLen = cur.nameLen;
      blk.firstChild = cur.firstChild;
      appendChild(dstParent, blk);
    }
    cur = cur.next;
  }
}

function isManagedLit(name: String): bool {
  return name.equals(String.fromCString("managed" as usize));
}

function extractManagedSetting(ent: AstNode): void {
  let prev: AstNode? = null;
  let cur = ent.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    let handled = false;
    let cr = cur.right;
    if (cur.kind == NodeKind.Prop && cr != null && cr.kind == NodeKind.Bool) {
      let bVal = cr.intVal;
      if (isManagedLit(cur.nameView())) {
        ent.intVal = (ent.intVal & ~6) | (2 if bVal != 0 else 4);
        handled = true;
      }
    }
    if (handled) {
      if (prev == null) ent.firstChild = nxt;
      else prev.next = nxt;
    } else {
      prev = cur;
    }
    cur = nxt;
  }
}

export function elaborateEntity(prog: AstNode, ent: AstNode?, depth: i32): void {
  if (ent == null || depth > 32) return;
  if (ent.resolvedIdx == 9999) return; // already elaborated
  ent.resolvedIdx = 9999;

  extractManagedSetting(ent);

  // 1. Inherit from base entity (`: Base`)
  let baseNode: AstNode? = null;
  let baseRef = ent.left;
  if (baseRef != null) {
    baseNode = findDeclByName(prog, baseRef.nameView());
    if (baseNode != null) {
      elaborateEntity(prog, baseNode, depth + 1);
      deepMergeProps(ent, baseNode);
    }
  }

  // 2. Inherit from metaclass (`Model Foo { ... }`)
  let metaNode: AstNode? = null;
  let metaRef = ent.typeNode;
  if (metaRef != null) {
    metaNode = findDeclByName(prog, metaRef.nameView());
    if (metaNode != null) {
      elaborateEntity(prog, metaNode, depth + 1);
      deepMergeProps(ent, metaNode);
    }
  }

  if ((ent.intVal & 6) == 0) {
    if (baseNode != null && (baseNode.intVal & 6) != 0) {
      ent.intVal = ent.intVal | (baseNode.intVal & 6);
    } else if (metaNode != null && (metaNode.intVal & 6) != 0) {
      ent.intVal = ent.intVal | (metaNode.intVal & 6);
    }
  }
}

export function joinMethodName(cls: String, m: String): String {
  let clsLen = cls.len as i32;
  let mLen = m.len as i32;
  let total = clsLen + 1 + mLen;
  let buf = alloc(total + 1);
  copyBytes(buf, cls.data as usize, clsLen as usize);
  unsafe { (buf as u8*)[clsLen] = '_' as u8; }
  copyBytes(buf + ((clsLen + 1) as usize), m.data as usize, mLen as usize);
  unsafe { (buf as u8*)[total] = 0 as u8;
  return String.fromBytes(buf as u8*, total as isize); }
}

export function joinAccessorMethodName(cls: String, isSetter: bool, m: String): String {
  let clsLen = cls.len as i32;
  let mLen = m.len as i32;
  let total = clsLen + 6 + mLen;
  let buf = alloc(total + 1);
  copyBytes(buf, cls.data as usize, clsLen as usize);
  let tag = "__set_" as usize if isSetter else "__get_" as usize;
  copyBytes(buf + (clsLen as usize), tag, 6);
  copyBytes(buf + ((clsLen + 6) as usize), m.data as usize, mLen as usize);
  unsafe { (buf as u8*)[total] = 0 as u8;
  return String.fromBytes(buf as u8*, total as isize); }
}

function prefixAccessorName(isSetter: bool, m: String): String {
  let mLen = m.len as i32;
  let total = 4 + mLen;
  let buf = alloc(total + 1);
  let tag = "set_" as usize if isSetter else "get_" as usize;
  copyBytes(buf, tag, 4);
  copyBytes(buf + 4, m.data as usize, mLen as usize);
  unsafe { (buf as u8*)[total] = 0 as u8;
  return String.fromBytes(buf as u8*, total as isize); }
}

function isThisName(name: String): bool {
  return name.equals(String.fromCString("this" as usize));
}

function isSelfName(name: String): bool {
  return name.equals(String.fromCString("self" as usize));
}

function bodyUsesThis(node: AstNode?): bool {
  if (node == null) return false;
  if (node.kind == NodeKind.Ident && isThisName(node.nameView())) return true;
  if (bodyUsesThis(node.left)) return true;
  if (bodyUsesThis(node.right)) return true;
  if (bodyUsesThis(node.extra)) return true;
  let c = node.firstChild;
  while (c != null) {
    if (bodyUsesThis(c)) return true;
    c = c.next;
  }
  return false;
}

function prependThisParam(fnNode: AstNode, tyNode: AstNode?): void {
  let p0 = fnNode.firstChild;
  if (p0 != null) {
    if (isThisName(p0.nameView()) || isSelfName(p0.nameView())) return;
  }
  let p = newNode(NodeKind.Param, fnNode.line, fnNode.col);
  let nm = alloc(5);
  unsafe { copyBytes(nm, "this" as usize, 4); (nm as u8*)[4] = 0 as u8; }
  p.namePtr = nm;
  p.nameLen = 4;
  p.typeNode = tyNode;
  p.next = fnNode.firstChild;
  fnNode.firstChild = p;
}

function maybePrependThisParam(fnNode: AstNode, tyNode: AstNode?): void {
  if (!bodyUsesThis(fnNode.right) && !bodyUsesThis(fnNode.typeNode)) return;
  prependThisParam(fnNode, tyNode);
}

function isNewName(name: String): bool {
  return name.equals(String.fromCString("new" as usize));
}

function isConstructorName(name: String): bool {
  return name.equals(String.fromCString("constructor" as usize));
}

function hasClosesAnnotation(head: AstNode?): bool {
  let closesSv = String.fromCString("closes" as usize);
  let cur = head;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.hasName(closesSv)) return true;
    cur = cur.next;
  }
  return false;
}

function hasReferenceAnnotation(decl: AstNode): bool {
  return (decl.op & DECL_FLAG_UNION_OVERLAY) != 0;
}

function wrapAutoAllocConstructor(fnNode: AstNode, decl: AstNode, tyNode: AstNode): void {
  let body = fnNode.right;
  if (body == null) return;
  let ln = fnNode.line;
  let cl = fnNode.col;

  let letNode = newNode(NodeKind.Let, ln, cl);
  letNode.namePtr = "this" as usize;
  letNode.nameLen = 4;
  letNode.typeNode = tyNode;

  if (decl.kind == NodeKind.Struct && !hasReferenceAnnotation(decl)) {
    let recIdent = newNode(NodeKind.Ident, ln, cl);
    recIdent.namePtr = decl.namePtr;
    recIdent.nameLen = decl.nameLen;

    let recNode = newNode(NodeKind.RecordLit, ln, cl);
    recNode.left = recIdent;
    letNode.right = recNode;
  } else {
    let szIdent = newNode(NodeKind.Ident, ln, cl);
    szIdent.namePtr = "sizeof" as usize;
    szIdent.nameLen = 6;

    let tyArg = newNode(NodeKind.Ident, ln, cl);
    tyArg.namePtr = decl.namePtr;
    tyArg.nameLen = decl.nameLen;

    let szCall = newNode(NodeKind.Call, ln, cl);
    szCall.left = szIdent;
    appendChild(szCall, tyArg);

    let alIdent = newNode(NodeKind.Ident, ln, cl);
    alIdent.namePtr = "alloc" as usize;
    alIdent.nameLen = 5;

    let alCall = newNode(NodeKind.Call, ln, cl);
    alCall.left = alIdent;
    appendChild(alCall, szCall);

    let castNode = newNode(NodeKind.Cast, ln, cl);
    castNode.left = alCall;
    castNode.typeNode = tyNode;
    letNode.right = castNode;
  }

  letNode.next = body.firstChild;
  body.firstChild = letNode;

  let retIdent = newNode(NodeKind.Ident, ln, cl);
  retIdent.namePtr = "this" as usize;
  retIdent.nameLen = 4;
  let retNode = newNode(NodeKind.Return, ln, cl);
  retNode.left = retIdent;
  appendChild(body, retNode);
}

export function hasFnByName(prog: AstNode, name: String): bool {
  return findFnByName(prog, name) != null;
}

export function findMethodFnByName(prog: AstNode, cls: String, m: String): AstNode? {
  let clsLen = cls.len as i32;
  let mLen = m.len as i32;
  let total = clsLen + 1 + mLen;
  if (clsLen > 0 && mLen > 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32ElabJoined(cls.data as usize, clsLen, m.data as usize, mLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let cur = nodes[idx] as AstNode;
      if (
        cur.kind == NodeKind.Fn &&
        cur.nameLen == total &&
        (cur.namePtr as u8*)[clsLen] == 95u8 &&
        bytesSliceEqual(cur.namePtr, clsLen, cls.data as usize, clsLen) &&
        bytesSliceEqual(cur.namePtr + ((clsLen + 1) as usize), mLen, m.data as usize, mLen)
      ) {
        return cur;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    unsafe { if (
      cur.kind == NodeKind.Fn &&
      cur.nameLen == total &&
      (cur.namePtr as u8*)[clsLen] == 95u8 &&
      bytesSliceEqual(cur.namePtr, clsLen, cls.data as usize, clsLen) &&
      bytesSliceEqual(cur.namePtr + ((clsLen + 1) as usize), mLen, m.data as usize, mLen)
    ) {
      return cur;
    } }
    cur = cur.next;
  }
  return null;
}

export function hasMethodFnByName(prog: AstNode, cls: String, m: String): bool {
  return findMethodFnByName(prog, cls, m) != null;
}

export function findAccessorFnByName(prog: AstNode, cls: String, isSetter: bool, m: String): AstNode? {
  let clsLen = cls.len as i32;
  let mLen = m.len as i32;
  let total = clsLen + 6 + mLen;
  let tag = "__set_" as usize if isSetter else "__get_" as usize;
  if (clsLen > 0 && mLen > 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32ElabJoinedTag(cls.data as usize, clsLen, tag, 6, m.data as usize, mLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let cur = nodes[idx] as AstNode;
      if (
        cur.kind == NodeKind.Fn &&
        cur.nameLen == total &&
        bytesSliceEqual(cur.namePtr, clsLen, cls.data as usize, clsLen) &&
        bytesSliceEqual(cur.namePtr + (clsLen as usize), 6, tag, 6) &&
        bytesSliceEqual(cur.namePtr + ((clsLen + 6) as usize), mLen, m.data as usize, mLen)
      ) {
        return cur;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if (
      cur.kind == NodeKind.Fn &&
      cur.nameLen == total &&
      bytesSliceEqual(cur.namePtr, clsLen, cls.data as usize, clsLen) &&
      bytesSliceEqual(cur.namePtr + (clsLen as usize), 6, tag, 6) &&
      bytesSliceEqual(cur.namePtr + ((clsLen + 6) as usize), mLen, m.data as usize, mLen)
    ) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

export function makeTempName(prefix0: i32, prefix1: i32, idx: i32): String {
  let b = alloc(16);
  unsafe { (b as u8*)[0] = '_' as u8;
  (b as u8*)[1] = prefix0 as u8;
  (b as u8*)[2] = prefix1 as u8; }
  let pos = 3;
  let v = idx;
  if (v == 0) {
    unsafe { (b as u8*)[pos] = '0' as u8; }
    pos += 1;
  } else {
    let rev = alloc(12);
    let n = 0;
    while (v > 0) {
      unsafe { (rev as u8*)[n] = ('0' + (v % 10)) as u8; }
      v = v / 10;
      n += 1;
    }
    while (n > 0) {
      n -= 1;
      unsafe { (b as u8*)[pos] = (rev as u8*)[n]; }
      pos += 1;
    }
  }
  unsafe { (b as u8*)[pos] = 0 as u8;
  return String.fromBytes(b as u8*, pos as isize); }
}

function mmioMakeCastInt(val32: i32, val64: i64, tyName: String, line: i32, col: i32): AstNode {
  let iv = newNode(NodeKind.Int, line, col);
  iv.intVal = val32;
  iv.intVal64 = val64;
  let c = newNode(NodeKind.Cast, line, col);
  c.left = iv;
  c.typeNode = makeTypeView(tyName, line, col);
  return c;
}

function mmioMakeCastNode(expr: AstNode, tyNode: AstNode, line: i32, col: i32): AstNode {
  let c = newNode(NodeKind.Cast, line, col);
  c.left = expr;
  c.typeNode = tyNode;
  return c;
}

function mmioMakeBin(op: i32, lhs: AstNode, rhs: AstNode, line: i32, col: i32): AstNode {
  let b = newNode(NodeKind.Binary, line, col);
  b.op = op;
  b.left = lhs;
  b.right = rhs;
  return b;
}

const DERIVE_EQ: i32 = 1;
const DERIVE_HASH: i32 = 2;
const DERIVE_DISPLAY: i32 = 4;
const DERIVE_CLONE: i32 = 8;
const DERIVE_JSON: i32 = 16;
const DERIVE_CBOR: i32 = 32;
const DERIVE_FROM_JSON: i32 = 64;

class DeriveFieldEntry {
  namePtr: usize;
  nameLen: i32;
  typeNode: AstNode?;
  next: DeriveFieldEntry?;
}

class DeriveFieldList {
  head: DeriveFieldEntry?;
  tail: DeriveFieldEntry?;
}

class DeriveTempCounter {
  nextId: i32;
}

class DeriveEnumVarEntry {
  info: EnumVariantInfo;
  next: DeriveEnumVarEntry?;
}

export function parseDeriveFlags(decl: AstNode): i32 {
  let flags = 0;
  let ann = decl.extra;
  while (ann != null) {
    if (ann.kind == NodeKind.Annotation && ann.hasName(String.fromCString("derive" as usize))) {
      let arg = ann.firstChild;
      while (arg != null) {
        if (arg.kind == NodeKind.Ident) {
          let nm = arg.nameView();
          if (nm.equals(String.fromCString("Eq" as usize))) flags = flags | DERIVE_EQ;
          else if (nm.equals(String.fromCString("Hash" as usize))) flags = flags | DERIVE_HASH;
          else if (nm.equals(String.fromCString("Display" as usize))) flags = flags | DERIVE_DISPLAY;
          else if (nm.equals(String.fromCString("Clone" as usize))) flags = flags | DERIVE_CLONE;
          else if (nm.equals(String.fromCString("Json" as usize))) flags = flags | DERIVE_JSON;
          else if (nm.equals(String.fromCString("Cbor" as usize))) flags = flags | DERIVE_CBOR;
          else if (nm.equals(String.fromCString("FromJson" as usize))) flags = flags | DERIVE_FROM_JSON;
        }
        arg = arg.next;
      }
    }
    ann = ann.next;
  }
  return flags;
}

export function declHasDerive(decl: AstNode?, traitName: String): bool {
  if (decl == null) return false;
  let flags = parseDeriveFlags(decl);
  if (flags == 0) return false;
  if (traitName.equals(String.fromCString("Eq" as usize))) return (flags & DERIVE_EQ) != 0;
  if (traitName.equals(String.fromCString("Hash" as usize))) return (flags & DERIVE_HASH) != 0;
  if (traitName.equals(String.fromCString("Display" as usize))) return (flags & DERIVE_DISPLAY) != 0;
  if (traitName.equals(String.fromCString("Clone" as usize))) return (flags & DERIVE_CLONE) != 0;
  if (traitName.equals(String.fromCString("Json" as usize))) return (flags & DERIVE_JSON) != 0;
  if (traitName.equals(String.fromCString("Cbor" as usize))) return (flags & DERIVE_CBOR) != 0;
  if (traitName.equals(String.fromCString("FromJson" as usize))) return (flags & DERIVE_FROM_JSON) != 0;
  return false;
}

function declHasImplements(decl: AstNode, ifaceName: String): bool {
  let t = decl.typeNode;
  while (t != null) {
    if (t.kind == NodeKind.TypeNamed) {
      let tv = t.nameView();
      if (tv.equals(ifaceName)) return true;
      unsafe { if (
        tv.len > ifaceName.len + 2 &&
        tv.startsWith(ifaceName) &&
        (tv.data[ifaceName.len] as i32) == '_' &&
        (tv.data[ifaceName.len + 1] as i32) == '_'
      ) {
        return true;
      } }
    }
    t = t.next;
  }
  return false;
}

function addImplementsIfMissing(decl: AstNode, ifaceName: String): void {
  if (declHasImplements(decl, ifaceName)) return;
  let tn = makeTypeView(ifaceName, decl.line, decl.col);
  tn.fileId = decl.fileId;
  if (decl.typeNode == null) {
    decl.typeNode = tn;
    return;
  }
  let cur = decl.typeNode;
  while (cur != null) {
    let nxt = cur.next;
    if (nxt == null) {
      cur.next = tn;
      return;
    }
    cur = nxt;
  }
}

function findAnyTypeDecl(prog: AstNode, name: String): AstNode? {
  let nLen = name.len as i32;
  let nPtr = name.data as usize;
  if (nLen > 0 && nPtr != 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32Elab(nPtr, nLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let cur = nodes[idx] as AstNode;
      if (
        (cur.kind == NodeKind.Struct ||
          cur.kind == NodeKind.Class ||
          cur.kind == NodeKind.Enum ||
          cur.kind == NodeKind.Newtype ||
          cur.kind == NodeKind.Metaclass ||
          cur.kind == NodeKind.Entity) &&
        cur.nameLen == nLen &&
        bytesSliceEqual(cur.namePtr, nLen, nPtr, nLen)
      ) {
        return cur;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if (
      (cur.kind == NodeKind.Struct ||
        cur.kind == NodeKind.Class ||
        cur.kind == NodeKind.Enum ||
        cur.kind == NodeKind.Newtype ||
        cur.kind == NodeKind.Metaclass ||
        cur.kind == NodeKind.Entity) &&
      cur.hasName(name)
    ) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function declHasMethodOrDerive(
  prog: AstNode,
  decl: AstNode,
  typeName: String,
  methodName: String,
  deriveName: String
): bool {
  if (hasMethodFnByName(prog, typeName, methodName)) return true;
  let cur: AstNode? = decl;
  let hops = 0;
  while (cur != null && hops < 16) {
    if (declHasDerive(cur, deriveName)) return true;
    if (declHasImplements(cur, deriveName)) return true;
    let ch = cur.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Fn && ch.hasName(methodName)) return true;
      ch = ch.next;
    }
    let baseRef = cur.right;
    if (cur.kind == NodeKind.Class && baseRef != null && (baseRef.kind == NodeKind.Ident || baseRef.kind == NodeKind.TypeNamed)) {
      cur = findAnyTypeDecl(prog, baseRef.nameView());
      hops += 1;
    } else {
      break;
    }
  }
  return hasImplForTraitAndType(prog, deriveName, typeName);
}

function deriveIsStringType(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  let tv = ty.nameView();
  return tv.equals(String.fromCString("String" as usize));
}

function deriveIsOptType(ty: AstNode?): bool {
  return ty != null && ty.kind == NodeKind.TypeNamed && ty.hasName(String.fromCString("opt" as usize)) && ty.firstChild != null;
}

function deriveMakeU8PtrType(ln: i32, cl: i32): AstNode {
  let pt = makeType("ptr" as usize, 3, ln, cl);
  appendChild(pt, makeType("u8" as usize, 2, ln, cl));
  return pt;
}

function deriveMakeMember(recvName: String, fieldName: String, ln: i32, cl: i32): AstNode {
  let m = newNode(NodeKind.Member, ln, cl);
  m.left = makeIdentView(recvName, ln, cl);
  m.setNameView(fieldName);
  return m;
}

function deriveMakeMethodCall(recvExpr: AstNode, methodName: String, arg: AstNode?, ln: i32, cl: i32): AstNode {
  let mem = newNode(NodeKind.Member, ln, cl);
  mem.left = recvExpr;
  mem.setNameView(methodName);
  let call = makeCall(mem, ln, cl);
  if (arg != null) appendChild(call, arg);
  return call;
}

function deriveMakeWriteBytesStmt(bufName: String, text: String, ln: i32, cl: i32): AstNode {
  let sNode = newNode(NodeKind.Str, ln, cl);
  let copyBuf = alloc(text.len + 1);
  if (text.len > 0) copyBytes(copyBuf, text.data as usize, text.len as usize);
  unsafe { (copyBuf as u8*)[text.len] = 0 as u8; }
  sNode.namePtr = copyBuf;
  sNode.nameLen = text.len as i32;

  let castPtr = mmioMakeCastNode(sNode, deriveMakeU8PtrType(ln, cl), ln, cl);
  let castLen = mmioMakeCastNode(makeInt(text.len as i32, ln, cl), makeType("isize" as usize, 5, ln, cl), ln, cl);

  let mem = deriveMakeMember(bufName, String.fromCString("writeBytes" as usize), ln, cl);
  let call = makeCall(mem, ln, cl);
  appendChild(call, castPtr);
  appendChild(call, castLen);

  let st = newNode(NodeKind.ExprStmt, ln, cl);
  st.left = call;
  return st;
}

function deriveMakeWriteBytesLit(bufName: String, ptr: usize, len: i32, ln: i32, cl: i32): AstNode {
  return deriveMakeWriteBytesStmt(bufName, String.new(ptr, len as isize), ln, cl);
}

function deriveMakeNullCmp(expr: AstNode, isEq: bool, ln: i32, cl: i32): AstNode {
  let op = TK_EQEQ if isEq else TK_NEQ;
  return mmioMakeBin(op, expr, newNode(NodeKind.Null, ln, cl), ln, cl);
}

function deriveMakeAssignStmt(varName: String, rhs: AstNode, ln: i32, cl: i32): AstNode {
  let asg = newNode(NodeKind.Assign, ln, cl);
  asg.op = TK_EQ;
  asg.left = makeIdentView(varName, ln, cl);
  asg.right = rhs;
  let st = newNode(NodeKind.ExprStmt, ln, cl);
  st.left = asg;
  return st;
}

function deriveMakeExprStmt(expr: AstNode, ln: i32, cl: i32): AstNode {
  let st = newNode(NodeKind.ExprStmt, ln, cl);
  st.left = expr;
  return st;
}

function deriveMakeU64Lit(val: i64, ln: i32, cl: i32): AstNode {
  return mmioMakeCastInt(val as i32, val, String.fromCString("u64" as usize), ln, cl);
}

function deriveFnvOffsetBasis(): i64 {
  return ((0xcbf2 as i64) << 48) | ((0x9ce4 as i64) << 32) | ((0x8422 as i64) << 16) | (0x2325 as i64);
}

function deriveFnvPrime(): i64 {
  return ((0x100 as i64) << 32) | (0x1b3 as i64);
}

function deriveMakeMixHashStmt(hName: String, pName: String, valExpr: AstNode, ln: i32, cl: i32): AstNode {
  let xored = mmioMakeBin(TK_CARET, makeIdentView(hName, ln, cl), valExpr, ln, cl);
  let mixed = mmioMakeBin(TK_STAR, xored, makeIdentView(pName, ln, cl), ln, cl);
  return deriveMakeAssignStmt(hName, mixed, ln, cl);
}

function deriveMakeZeroFloat(isF32: bool, ln: i32, cl: i32): AstNode {
  let z = newNode(NodeKind.Float, ln, cl);
  z.setFloatVal(0.0);
  if (isF32) return mmioMakeCastNode(z, makeType("f32" as usize, 3, ln, cl), ln, cl);
  return z;
}

function deriveBuildEqExprInner(
  prog: AstNode,
  tyNode: AstNode?,
  lhsRecv: String,
  rhsRecv: String,
  fieldName: String,
  ln: i32,
  cl: i32
): AstNode {
  if (deriveIsOptType(tyNode) && tyNode != null) {
    let bothNull = mmioMakeBin(
      TK_ANDAND,
      deriveMakeNullCmp(deriveMakeMember(lhsRecv, fieldName, ln, cl), true, ln, cl),
      deriveMakeNullCmp(deriveMakeMember(rhsRecv, fieldName, ln, cl), true, ln, cl),
      ln,
      cl
    );
    let innerEq = deriveBuildEqExprInner(prog, tyNode.firstChild, lhsRecv, rhsRecv, fieldName, ln, cl);
    let bothNonNull = mmioMakeBin(
      TK_ANDAND,
      mmioMakeBin(
        TK_ANDAND,
        deriveMakeNullCmp(deriveMakeMember(lhsRecv, fieldName, ln, cl), false, ln, cl),
        deriveMakeNullCmp(deriveMakeMember(rhsRecv, fieldName, ln, cl), false, ln, cl),
        ln,
        cl
      ),
      innerEq,
      ln,
      cl
    );
    return mmioMakeBin(TK_OROR, bothNull, bothNonNull, ln, cl);
  }
  if (deriveIsStringType(tyNode)) {
    return deriveMakeMethodCall(
      deriveMakeMember(lhsRecv, fieldName, ln, cl),
      String.fromCString("equals" as usize),
      deriveMakeMember(rhsRecv, fieldName, ln, cl),
      ln,
      cl
    );
  }
  if (tyNode != null && tyNode.kind == NodeKind.TypeNamed) {
    let tv = tyNode.nameView();
    let td = findAnyTypeDecl(prog, tv);
    if (
      td != null &&
      (td.kind == NodeKind.Struct || td.kind == NodeKind.Class || td.kind == NodeKind.Enum) &&
      declHasMethodOrDerive(prog, td, tv, String.fromCString("equals" as usize), String.fromCString("Eq" as usize))
    ) {
      return deriveMakeMethodCall(
        deriveMakeMember(lhsRecv, fieldName, ln, cl),
        String.fromCString("equals" as usize),
        deriveMakeMember(rhsRecv, fieldName, ln, cl),
        ln,
        cl
      );
    }
  }
  return mmioMakeBin(
    TK_EQEQ,
    deriveMakeMember(lhsRecv, fieldName, ln, cl),
    deriveMakeMember(rhsRecv, fieldName, ln, cl),
    ln,
    cl
  );
}

function deriveAppendHashStmtsInner(
  prog: AstNode,
  tyNode: AstNode?,
  recvName: String,
  fieldName: String,
  hName: String,
  pName: String,
  outBlk: AstNode,
  tempCtr: DeriveTempCounter,
  ln: i32,
  cl: i32
): void {
  if (deriveIsOptType(tyNode) && tyNode != null) {
    let ifNode = newNode(NodeKind.If, ln, cl);
    ifNode.left = deriveMakeNullCmp(deriveMakeMember(recvName, fieldName, ln, cl), true, ln, cl);
    let tBlk = makeBlock(ln, cl);
    appendChild(tBlk, deriveMakeMixHashStmt(hName, pName, deriveMakeU64Lit(0 as i64, ln, cl), ln, cl));
    ifNode.right = tBlk;
    let fBlk = makeBlock(ln, cl);
    deriveAppendHashStmtsInner(prog, tyNode.firstChild, recvName, fieldName, hName, pName, fBlk, tempCtr, ln, cl);
    ifNode.extra = fBlk;
    appendChild(outBlk, ifNode);
    return;
  }
  if (tyNode != null && tyNode.kind == NodeKind.TypeNamed) {
    let tv = tyNode.nameView();
    if (tv.equals(String.fromCString("bool" as usize))) {
      let ifNode = newNode(NodeKind.If, ln, cl);
      ifNode.left = deriveMakeMember(recvName, fieldName, ln, cl);
      let tBlk = makeBlock(ln, cl);
      appendChild(tBlk, deriveMakeMixHashStmt(hName, pName, deriveMakeU64Lit(1 as i64, ln, cl), ln, cl));
      ifNode.right = tBlk;
      let fBlk = makeBlock(ln, cl);
      appendChild(fBlk, deriveMakeMixHashStmt(hName, pName, deriveMakeU64Lit(0 as i64, ln, cl), ln, cl));
      ifNode.extra = fBlk;
      appendChild(outBlk, ifNode);
      return;
    }
    if (tv.equals(String.fromCString("f64" as usize)) || tv.equals(String.fromCString("f32" as usize))) {
      let isF32 = tv.equals(String.fromCString("f32" as usize));
      let tid = tempCtr.nextId;
      tempCtr.nextId = tid + 1;
      let fvName = makeTempName('f', 'v', tid);
      let fbName = makeTempName('f', 'b', tid);
      let fTyName = String.fromCString("f32" as usize) if isF32 else String.fromCString("f64" as usize);
      let uTyName = String.fromCString("u32" as usize) if isF32 else String.fromCString("u64" as usize);
      let byteSz = 4 if isF32 else 8;

      let letFv = makeLetView(fvName, deriveMakeMember(recvName, fieldName, ln, cl), ln, cl);
      letFv.typeNode = makeTypeView(fTyName, ln, cl);
      appendChild(outBlk, letFv);

      // Normalize -0.0 to +0.0
      let zIf = newNode(NodeKind.If, ln, cl);
      zIf.left = mmioMakeBin(TK_EQEQ, makeIdentView(fvName, ln, cl), deriveMakeZeroFloat(isF32, ln, cl), ln, cl);
      let zBlk = makeBlock(ln, cl);
      appendChild(zBlk, deriveMakeAssignStmt(fvName, deriveMakeZeroFloat(isF32, ln, cl), ln, cl));
      zIf.right = zBlk;
      appendChild(outBlk, zIf);

      // Canonicalize NaN to 0; otherwise hash exact IEEE-754 bit pattern via stack slot
      let nanIf = newNode(NodeKind.If, ln, cl);
      nanIf.left = mmioMakeBin(TK_NEQ, makeIdentView(fvName, ln, cl), makeIdentView(fvName, ln, cl), ln, cl);
      let nanBlk = makeBlock(ln, cl);
      appendChild(nanBlk, deriveMakeMixHashStmt(hName, pName, deriveMakeU64Lit(0 as i64, ln, cl), ln, cl));
      nanIf.right = nanBlk;

      let bitBlk = makeBlock(ln, cl);
      let saCall = makeCall(makeIdent("__stackAlloc" as usize, 12, ln, cl), ln, cl);
      appendChild(saCall, makeInt(byteSz, ln, cl));
      let letFb = makeLetView(fbName, saCall, ln, cl);
      letFb.typeNode = makeType("usize" as usize, 5, ln, cl);
      appendChild(bitBlk, letFb);

      let stCall = makeCall(makeIdent("store" as usize, 5, ln, cl), ln, cl);
      stCall.extra = makeTypeView(fTyName, ln, cl);
      appendChild(stCall, makeIdentView(fbName, ln, cl));
      appendChild(stCall, makeIdentView(fvName, ln, cl));
      appendChild(bitBlk, deriveMakeExprStmt(stCall, ln, cl));

      let ldCall = makeCall(makeIdent("load" as usize, 4, ln, cl), ln, cl);
      ldCall.extra = makeTypeView(uTyName, ln, cl);
      appendChild(ldCall, makeIdentView(fbName, ln, cl));
      let bitsExpr: AstNode = mmioMakeCastNode(ldCall, makeType("u64" as usize, 3, ln, cl), ln, cl) if isF32 else ldCall;
      appendChild(bitBlk, deriveMakeMixHashStmt(hName, pName, bitsExpr, ln, cl));
      nanIf.extra = bitBlk;
      appendChild(outBlk, nanIf);
      return;
    }
    if (deriveIsStringType(tyNode)) {
      let hc = deriveMakeMethodCall(deriveMakeMember(recvName, fieldName, ln, cl), String.fromCString("hash" as usize), null, ln, cl);
      appendChild(outBlk, deriveMakeMixHashStmt(hName, pName, hc, ln, cl));
      return;
    }
    let td = findAnyTypeDecl(prog, tv);
    if (
      td != null &&
      (td.kind == NodeKind.Struct || td.kind == NodeKind.Class || td.kind == NodeKind.Enum) &&
      declHasMethodOrDerive(prog, td, tv, String.fromCString("hash" as usize), String.fromCString("Hash" as usize))
    ) {
      let hc = deriveMakeMethodCall(deriveMakeMember(recvName, fieldName, ln, cl), String.fromCString("hash" as usize), null, ln, cl);
      appendChild(outBlk, deriveMakeMixHashStmt(hName, pName, hc, ln, cl));
      return;
    }
    if (tv.equals(String.fromCString("ptr" as usize)) || (td != null && td.kind == NodeKind.Class)) {
      let asUsize = mmioMakeCastNode(deriveMakeMember(recvName, fieldName, ln, cl), makeType("usize" as usize, 5, ln, cl), ln, cl);
      let asU64 = mmioMakeCastNode(asUsize, makeType("u64" as usize, 3, ln, cl), ln, cl);
      appendChild(outBlk, deriveMakeMixHashStmt(hName, pName, asU64, ln, cl));
      return;
    }
  }
  let asU64 = mmioMakeCastNode(deriveMakeMember(recvName, fieldName, ln, cl), makeType("u64" as usize, 3, ln, cl), ln, cl);
  appendChild(outBlk, deriveMakeMixHashStmt(hName, pName, asU64, ln, cl));
}

function deriveAppendDisplayStmtsInner(
  prog: AstNode,
  tyNode: AstNode?,
  recvName: String,
  fieldName: String,
  bufName: String,
  outBlk: AstNode,
  ln: i32,
  cl: i32
): void {
  if (deriveIsOptType(tyNode) && tyNode != null) {
    let ifNode = newNode(NodeKind.If, ln, cl);
    ifNode.left = deriveMakeNullCmp(deriveMakeMember(recvName, fieldName, ln, cl), true, ln, cl);
    let tBlk = makeBlock(ln, cl);
    appendChild(tBlk, deriveMakeWriteBytesLit(bufName, "null" as usize, 4, ln, cl));
    ifNode.right = tBlk;
    let fBlk = makeBlock(ln, cl);
    deriveAppendDisplayStmtsInner(prog, tyNode.firstChild, recvName, fieldName, bufName, fBlk, ln, cl);
    ifNode.extra = fBlk;
    appendChild(outBlk, ifNode);
    return;
  }
  if (deriveIsStringType(tyNode)) {
    let call = deriveMakeMethodCall(
      makeIdentView(bufName, ln, cl),
      String.fromCString("writeView" as usize),
      deriveMakeMember(recvName, fieldName, ln, cl),
      ln,
      cl
    );
    appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
    return;
  }
  if (tyNode != null && tyNode.kind == NodeKind.TypeNamed) {
    let tv = tyNode.nameView();
    if (tv.equals(String.fromCString("bool" as usize))) {
      let ifNode = newNode(NodeKind.If, ln, cl);
      ifNode.left = deriveMakeMember(recvName, fieldName, ln, cl);
      let tBlk = makeBlock(ln, cl);
      appendChild(tBlk, deriveMakeWriteBytesLit(bufName, "true" as usize, 4, ln, cl));
      ifNode.right = tBlk;
      let fBlk = makeBlock(ln, cl);
      appendChild(fBlk, deriveMakeWriteBytesLit(bufName, "false" as usize, 5, ln, cl));
      ifNode.extra = fBlk;
      appendChild(outBlk, ifNode);
      return;
    }
    if (tv.equals(String.fromCString("i64" as usize)) || tv.equals(String.fromCString("isize" as usize))) {
      let arg = mmioMakeCastNode(deriveMakeMember(recvName, fieldName, ln, cl), makeType("i64" as usize, 3, ln, cl), ln, cl);
      let call = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("writeDecimalI64" as usize), arg, ln, cl);
      appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
      return;
    }
    if (
      tv.equals(String.fromCString("u64" as usize)) ||
      tv.equals(String.fromCString("usize" as usize)) ||
      tv.equals(String.fromCString("u32" as usize)) ||
      tv.equals(String.fromCString("u16" as usize)) ||
      tv.equals(String.fromCString("u8" as usize))
    ) {
      let arg = mmioMakeCastNode(deriveMakeMember(recvName, fieldName, ln, cl), makeType("u64" as usize, 3, ln, cl), ln, cl);
      let call = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("writeDecimalU64" as usize), arg, ln, cl);
      appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
      return;
    }
    if (tv.equals(String.fromCString("f64" as usize)) || tv.equals(String.fromCString("f32" as usize))) {
      let arg = mmioMakeCastNode(deriveMakeMember(recvName, fieldName, ln, cl), makeType("f64" as usize, 3, ln, cl), ln, cl);
      let call = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("writeDecimalF64" as usize), arg, ln, cl);
      appendChild(call, makeInt(6, ln, cl));
      appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
      return;
    }
    if (tv.equals(String.fromCString("ptr" as usize))) {
      let pfc = tyNode.firstChild;
      if (pfc != null && pfc.hasName(String.fromCString("u8" as usize))) {
        let arg = mmioMakeCastNode(deriveMakeMember(recvName, fieldName, ln, cl), deriveMakeU8PtrType(ln, cl), ln, cl);
        let call = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("writeString" as usize), arg, ln, cl);
        appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
        return;
      }
      let asUsize = mmioMakeCastNode(deriveMakeMember(recvName, fieldName, ln, cl), makeType("usize" as usize, 5, ln, cl), ln, cl);
      let arg = mmioMakeCastNode(asUsize, makeType("u64" as usize, 3, ln, cl), ln, cl);
      let call = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("writeDecimalU64" as usize), arg, ln, cl);
      appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
      return;
    }
    let td = findAnyTypeDecl(prog, tv);
    if (
      td != null &&
      (td.kind == NodeKind.Struct || td.kind == NodeKind.Class || td.kind == NodeKind.Enum) &&
      declHasMethodOrDerive(prog, td, tv, String.fromCString("toString" as usize), String.fromCString("Display" as usize))
    ) {
      let tsCall = deriveMakeMethodCall(deriveMakeMember(recvName, fieldName, ln, cl), String.fromCString("toString" as usize), null, ln, cl);
      let call = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("writeView" as usize), tsCall, ln, cl);
      appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
      return;
    }
  }
  let arg = mmioMakeCastNode(deriveMakeMember(recvName, fieldName, ln, cl), makeType("i32" as usize, 3, ln, cl), ln, cl);
  let call = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("writeDecimalI32" as usize), arg, ln, cl);
  appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
}

function deriveMakeWriteByteStmt(bufName: String, byteVal: i32, ln: i32, cl: i32): AstNode {
  let call = deriveMakeMethodCall(
    makeIdentView(bufName, ln, cl),
    String.fromCString("writeByte" as usize),
    makeInt(byteVal, ln, cl),
    ln,
    cl
  );
  return deriveMakeExprStmt(call, ln, cl);
}

function deriveMakeJsonEscapeIf(
  bufName: String,
  cName: String,
  chCode: i32,
  escPtr: usize,
  escLen: i32,
  nextBranch: AstNode,
  ln: i32,
  cl: i32
): AstNode {
  let ifN = newNode(NodeKind.If, ln, cl);
  ifN.left = mmioMakeBin(TK_EQEQ, makeIdentView(cName, ln, cl), makeInt(chCode, ln, cl), ln, cl);
  let tBlk = makeBlock(ln, cl);
  appendChild(tBlk, deriveMakeWriteBytesLit(bufName, escPtr, escLen, ln, cl));
  ifN.right = tBlk;
  ifN.extra = nextBranch;
  return ifN;
}

function deriveMakeTargetExpr(recvName: String, fieldName: String, ln: i32, cl: i32): AstNode {
  if (fieldName.len == 0) return makeIdentView(recvName, ln, cl);
  return deriveMakeMember(recvName, fieldName, ln, cl);
}

function deriveAppendJsonStmtsInner(
  prog: AstNode,
  tyNode: AstNode?,
  recvName: String,
  fieldName: String,
  bufName: String,
  outBlk: AstNode,
  tempCtr: DeriveTempCounter,
  ln: i32,
  cl: i32
): void {
  if (deriveIsOptType(tyNode) && tyNode != null) {
    let tid = tempCtr.nextId;
    tempCtr.nextId = tid + 1;
    let oName = makeTempName('j', 'o', tid);
    let vName = makeTempName('j', 'v', tid);

    let letO = makeLetView(oName, deriveMakeTargetExpr(recvName, fieldName, ln, cl), ln, cl);
    appendChild(outBlk, letO);

    let ifNode = newNode(NodeKind.If, ln, cl);
    ifNode.left = deriveMakeNullCmp(makeIdentView(oName, ln, cl), true, ln, cl);
    let tBlk = makeBlock(ln, cl);
    appendChild(tBlk, deriveMakeWriteBytesLit(bufName, "null" as usize, 4, ln, cl));
    ifNode.right = tBlk;

    let fBlk = makeBlock(ln, cl);
    let letV = makeLetView(vName, makeIdentView(oName, ln, cl), ln, cl);
    letV.typeNode = mmioCloneType(tyNode.firstChild, ln, cl);
    appendChild(fBlk, letV);
    deriveAppendJsonStmtsInner(prog, tyNode.firstChild, vName, String.new(0, 0), bufName, fBlk, tempCtr, ln, cl);
    ifNode.extra = fBlk;
    appendChild(outBlk, ifNode);
    return;
  }
  if (deriveIsStringType(tyNode)) {
    let tid = tempCtr.nextId;
    tempCtr.nextId = tid + 1;
    let sName = makeTempName('j', 's', tid);
    let iName = makeTempName('j', 'i', tid);
    let cName = makeTempName('j', 'c', tid);

    let letS = makeLetView(sName, deriveMakeTargetExpr(recvName, fieldName, ln, cl), ln, cl);
    letS.typeNode = makeType("String" as usize, 6, ln, cl);
    appendChild(outBlk, letS);
    appendChild(outBlk, deriveMakeWriteByteStmt(bufName, 34, ln, cl));

    let zeroIsize = mmioMakeCastNode(makeInt(0, ln, cl), makeType("isize" as usize, 5, ln, cl), ln, cl);
    let letI = makeLetView(iName, zeroIsize, ln, cl);
    letI.typeNode = makeType("isize" as usize, 5, ln, cl);
    appendChild(outBlk, letI);

    let loopBlk = makeBlock(ln, cl);
    let dataMem = deriveMakeMember(sName, String.fromCString("data" as usize), ln, cl);
    let idxN = newNode(NodeKind.Index, ln, cl);
    idxN.left = dataMem;
    idxN.right = makeIdentView(iName, ln, cl);
    let letC = makeLetView(cName, mmioMakeCastNode(idxN, makeType("i32" as usize, 3, ln, cl), ln, cl), ln, cl);
    letC.typeNode = makeType("i32" as usize, 3, ln, cl);
    appendChild(loopBlk, letC);

    let elseRaw = makeBlock(ln, cl);
    let rawCall = deriveMakeMethodCall(
      makeIdentView(bufName, ln, cl),
      String.fromCString("writeByte" as usize),
      makeIdentView(cName, ln, cl),
      ln,
      cl
    );
    appendChild(elseRaw, deriveMakeExprStmt(rawCall, ln, cl));

    let ifCtrl = newNode(NodeKind.If, ln, cl);
    ifCtrl.left = mmioMakeBin(TK_LT, makeIdentView(cName, ln, cl), makeInt(32, ln, cl), ln, cl);
    let ctrlBlk = makeBlock(ln, cl);
    appendChild(ctrlBlk, deriveMakeWriteBytesLit(bufName, "\\u00" as usize, 4, ln, cl));
    let hexCall = deriveMakeMethodCall(
      makeIdentView(bufName, ln, cl),
      String.fromCString("writeHexU32" as usize),
      makeIdentView(cName, ln, cl),
      ln,
      cl
    );
    appendChild(hexCall, makeInt(2, ln, cl));
    appendChild(ctrlBlk, deriveMakeExprStmt(hexCall, ln, cl));
    ifCtrl.right = ctrlBlk;
    ifCtrl.extra = elseRaw;

    let escChain: AstNode = ifCtrl;
    escChain = deriveMakeJsonEscapeIf(bufName, cName, 9, "\\t" as usize, 2, escChain, ln, cl);
    escChain = deriveMakeJsonEscapeIf(bufName, cName, 13, "\\r" as usize, 2, escChain, ln, cl);
    escChain = deriveMakeJsonEscapeIf(bufName, cName, 10, "\\n" as usize, 2, escChain, ln, cl);
    escChain = deriveMakeJsonEscapeIf(bufName, cName, 12, "\\f" as usize, 2, escChain, ln, cl);
    escChain = deriveMakeJsonEscapeIf(bufName, cName, 8, "\\b" as usize, 2, escChain, ln, cl);
    escChain = deriveMakeJsonEscapeIf(bufName, cName, 92, "\\\\" as usize, 2, escChain, ln, cl);
    escChain = deriveMakeJsonEscapeIf(bufName, cName, 34, "\\\"" as usize, 2, escChain, ln, cl);
    appendChild(loopBlk, escChain);

    let oneIsize = mmioMakeCastNode(makeInt(1, ln, cl), makeType("isize" as usize, 5, ln, cl), ln, cl);
    appendChild(loopBlk, deriveMakeAssignStmt(iName, mmioMakeBin(TK_PLUS, makeIdentView(iName, ln, cl), oneIsize, ln, cl), ln, cl));

    let whileN = newNode(NodeKind.While, ln, cl);
    whileN.left = mmioMakeBin(
      TK_LT,
      makeIdentView(iName, ln, cl),
      deriveMakeMember(sName, String.fromCString("len" as usize), ln, cl),
      ln,
      cl
    );
    whileN.right = loopBlk;
    appendChild(outBlk, whileN);
    appendChild(outBlk, deriveMakeWriteByteStmt(bufName, 34, ln, cl));
    return;
  }
  if (tyNode != null && tyNode.kind == NodeKind.TypeNamed) {
    let tv = tyNode.nameView();
    if (tv.equals(String.fromCString("bool" as usize))) {
      let ifNode = newNode(NodeKind.If, ln, cl);
      ifNode.left = deriveMakeTargetExpr(recvName, fieldName, ln, cl);
      let tBlk = makeBlock(ln, cl);
      appendChild(tBlk, deriveMakeWriteBytesLit(bufName, "true" as usize, 4, ln, cl));
      ifNode.right = tBlk;
      let fBlk = makeBlock(ln, cl);
      appendChild(fBlk, deriveMakeWriteBytesLit(bufName, "false" as usize, 5, ln, cl));
      ifNode.extra = fBlk;
      appendChild(outBlk, ifNode);
      return;
    }
    if (
      tv.equals(String.fromCString("i8" as usize)) ||
      tv.equals(String.fromCString("i16" as usize)) ||
      tv.equals(String.fromCString("i32" as usize)) ||
      tv.equals(String.fromCString("i64" as usize)) ||
      tv.equals(String.fromCString("isize" as usize))
    ) {
      let arg = mmioMakeCastNode(deriveMakeTargetExpr(recvName, fieldName, ln, cl), makeType("i64" as usize, 3, ln, cl), ln, cl);
      let call = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("writeDecimalI64" as usize), arg, ln, cl);
      appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
      return;
    }
    if (
      tv.equals(String.fromCString("u8" as usize)) ||
      tv.equals(String.fromCString("u16" as usize)) ||
      tv.equals(String.fromCString("u32" as usize)) ||
      tv.equals(String.fromCString("u64" as usize)) ||
      tv.equals(String.fromCString("usize" as usize))
    ) {
      let arg = mmioMakeCastNode(deriveMakeTargetExpr(recvName, fieldName, ln, cl), makeType("u64" as usize, 3, ln, cl), ln, cl);
      let call = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("writeDecimalU64" as usize), arg, ln, cl);
      appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
      return;
    }
    if (tv.equals(String.fromCString("f64" as usize)) || tv.equals(String.fromCString("f32" as usize))) {
      let tid = tempCtr.nextId;
      tempCtr.nextId = tid + 1;
      let fvName = makeTempName('j', 'f', tid);
      let castF64 = mmioMakeCastNode(deriveMakeTargetExpr(recvName, fieldName, ln, cl), makeType("f64" as usize, 3, ln, cl), ln, cl);
      let letFv = makeLetView(fvName, castF64, ln, cl);
      letFv.typeNode = makeType("f64" as usize, 3, ln, cl);
      appendChild(outBlk, letFv);

      let fOne1 = newNode(NodeKind.Float, ln, cl);
      fOne1.setFloatVal(1.0);
      let fZero1 = newNode(NodeKind.Float, ln, cl);
      fZero1.setFloatVal(0.0);
      let posInf1 = mmioMakeBin(TK_SLASH, fOne1, fZero1, ln, cl);

      let fOne2 = newNode(NodeKind.Float, ln, cl);
      fOne2.setFloatVal(1.0);
      let fZero2 = newNode(NodeKind.Float, ln, cl);
      fZero2.setFloatVal(0.0);
      let posInf2 = mmioMakeBin(TK_SLASH, fOne2, fZero2, ln, cl);
      let negInf = newNode(NodeKind.Unary, ln, cl);
      negInf.op = TK_MINUS;
      negInf.left = posInf2;

      let isNan = mmioMakeBin(TK_NEQ, makeIdentView(fvName, ln, cl), makeIdentView(fvName, ln, cl), ln, cl);
      let isPosInf = mmioMakeBin(TK_EQEQ, makeIdentView(fvName, ln, cl), posInf1, ln, cl);
      let isNegInf = mmioMakeBin(TK_EQEQ, makeIdentView(fvName, ln, cl), negInf, ln, cl);
      let isNonFinite = mmioMakeBin(TK_OROR, isNan, mmioMakeBin(TK_OROR, isPosInf, isNegInf, ln, cl), ln, cl);

      let ifNode = newNode(NodeKind.If, ln, cl);
      ifNode.left = isNonFinite;
      let tBlk = makeBlock(ln, cl);
      appendChild(tBlk, deriveMakeWriteBytesLit(bufName, "null" as usize, 4, ln, cl));
      ifNode.right = tBlk;
      let fBlk = makeBlock(ln, cl);
      let call = deriveMakeMethodCall(
        makeIdentView(bufName, ln, cl),
        String.fromCString("writeDecimalF64" as usize),
        makeIdentView(fvName, ln, cl),
        ln,
        cl
      );
      appendChild(call, makeInt(6, ln, cl));
      appendChild(fBlk, deriveMakeExprStmt(call, ln, cl));
      ifNode.extra = fBlk;
      appendChild(outBlk, ifNode);
      return;
    }
    let td = findAnyTypeDecl(prog, tv);
    if (
      td != null &&
      (td.kind == NodeKind.Struct || td.kind == NodeKind.Class || td.kind == NodeKind.Enum) &&
      declHasMethodOrDerive(prog, td, tv, String.fromCString("toJson" as usize), String.fromCString("Json" as usize))
    ) {
      let tjCall = deriveMakeMethodCall(deriveMakeTargetExpr(recvName, fieldName, ln, cl), String.fromCString("toJson" as usize), null, ln, cl);
      let call = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("writeView" as usize), tjCall, ln, cl);
      appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
      return;
    }
  }
  let arg = mmioMakeCastNode(deriveMakeTargetExpr(recvName, fieldName, ln, cl), makeType("i64" as usize, 3, ln, cl), ln, cl);
  let call = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("writeDecimalI64" as usize), arg, ln, cl);
  appendChild(outBlk, deriveMakeExprStmt(call, ln, cl));
}

function deriveMakeCborShiftedByteStmt(
  bufName: String,
  uName: String,
  shiftBits: i32,
  ln: i32,
  cl: i32
): AstNode {
  let uExpr: AstNode = makeIdentView(uName, ln, cl);
  if (shiftBits > 0) {
    uExpr = mmioMakeBin(TK_SHR, uExpr, deriveMakeU64Lit(shiftBits as i64, ln, cl), ln, cl);
  }
  let asI32 = mmioMakeCastNode(uExpr, makeType("i32" as usize, 3, ln, cl), ln, cl);
  let masked = mmioMakeBin(TK_AMP, asI32, makeInt(255, ln, cl), ln, cl);
  let call = deriveMakeMethodCall(
    makeIdentView(bufName, ln, cl),
    String.fromCString("writeByte" as usize),
    masked,
    ln,
    cl
  );
  return deriveMakeExprStmt(call, ln, cl);
}

function deriveAppendCborUintHead(
  bufName: String,
  majorBits: i32,
  uName: String,
  outBlk: AstNode,
  ln: i32,
  cl: i32
): void {
  // Else branch: 8-byte u64 (ai = 27)
  let b8 = makeBlock(ln, cl);
  appendChild(b8, deriveMakeWriteByteStmt(bufName, majorBits | 27, ln, cl));
  appendChild(b8, deriveMakeCborShiftedByteStmt(bufName, uName, 56, ln, cl));
  appendChild(b8, deriveMakeCborShiftedByteStmt(bufName, uName, 48, ln, cl));
  appendChild(b8, deriveMakeCborShiftedByteStmt(bufName, uName, 40, ln, cl));
  appendChild(b8, deriveMakeCborShiftedByteStmt(bufName, uName, 32, ln, cl));
  appendChild(b8, deriveMakeCborShiftedByteStmt(bufName, uName, 24, ln, cl));
  appendChild(b8, deriveMakeCborShiftedByteStmt(bufName, uName, 16, ln, cl));
  appendChild(b8, deriveMakeCborShiftedByteStmt(bufName, uName, 8, ln, cl));
  appendChild(b8, deriveMakeCborShiftedByteStmt(bufName, uName, 0, ln, cl));

  // <= 0xffffffff: 4-byte u32 (ai = 26)
  let maxU32: i64 = ((0xffff as i64) << 16) | (0xffff as i64);
  let if4 = newNode(NodeKind.If, ln, cl);
  if4.left = mmioMakeBin(TK_LTE, makeIdentView(uName, ln, cl), deriveMakeU64Lit(maxU32, ln, cl), ln, cl);
  let b4 = makeBlock(ln, cl);
  appendChild(b4, deriveMakeWriteByteStmt(bufName, majorBits | 26, ln, cl));
  appendChild(b4, deriveMakeCborShiftedByteStmt(bufName, uName, 24, ln, cl));
  appendChild(b4, deriveMakeCborShiftedByteStmt(bufName, uName, 16, ln, cl));
  appendChild(b4, deriveMakeCborShiftedByteStmt(bufName, uName, 8, ln, cl));
  appendChild(b4, deriveMakeCborShiftedByteStmt(bufName, uName, 0, ln, cl));
  if4.right = b4;
  if4.extra = b8;

  // <= 0xffff: 2-byte u16 (ai = 25)
  let if2 = newNode(NodeKind.If, ln, cl);
  if2.left = mmioMakeBin(TK_LTE, makeIdentView(uName, ln, cl), deriveMakeU64Lit(65535 as i64, ln, cl), ln, cl);
  let b2 = makeBlock(ln, cl);
  appendChild(b2, deriveMakeWriteByteStmt(bufName, majorBits | 25, ln, cl));
  appendChild(b2, deriveMakeCborShiftedByteStmt(bufName, uName, 8, ln, cl));
  appendChild(b2, deriveMakeCborShiftedByteStmt(bufName, uName, 0, ln, cl));
  if2.right = b2;
  if2.extra = if4;

  // <= 0xff: 1-byte u8 (ai = 24)
  let if1 = newNode(NodeKind.If, ln, cl);
  if1.left = mmioMakeBin(TK_LTE, makeIdentView(uName, ln, cl), deriveMakeU64Lit(255 as i64, ln, cl), ln, cl);
  let b1 = makeBlock(ln, cl);
  appendChild(b1, deriveMakeWriteByteStmt(bufName, majorBits | 24, ln, cl));
  appendChild(b1, deriveMakeCborShiftedByteStmt(bufName, uName, 0, ln, cl));
  if1.right = b1;
  if1.extra = if2;

  // < 24: inline additional info
  let if0 = newNode(NodeKind.If, ln, cl);
  if0.left = mmioMakeBin(TK_LT, makeIdentView(uName, ln, cl), deriveMakeU64Lit(24 as i64, ln, cl), ln, cl);
  let b0 = makeBlock(ln, cl);
  let inlineByte = mmioMakeBin(
    TK_PIPE,
    makeInt(majorBits, ln, cl),
    mmioMakeCastNode(makeIdentView(uName, ln, cl), makeType("i32" as usize, 3, ln, cl), ln, cl),
    ln,
    cl
  );
  let inlineCall = deriveMakeMethodCall(
    makeIdentView(bufName, ln, cl),
    String.fromCString("writeByte" as usize),
    inlineByte,
    ln,
    cl
  );
  appendChild(b0, deriveMakeExprStmt(inlineCall, ln, cl));
  if0.right = b0;
  if0.extra = if1;

  appendChild(outBlk, if0);
}

function deriveAppendCborConstHead(bufName: String, majorBits: i32, count: i32, outBlk: AstNode, ln: i32, cl: i32): void {
  if (count < 24) {
    appendChild(outBlk, deriveMakeWriteByteStmt(bufName, majorBits | count, ln, cl));
  } else if (count <= 255) {
    appendChild(outBlk, deriveMakeWriteByteStmt(bufName, majorBits | 24, ln, cl));
    appendChild(outBlk, deriveMakeWriteByteStmt(bufName, count & 255, ln, cl));
  } else {
    appendChild(outBlk, deriveMakeWriteByteStmt(bufName, majorBits | 25, ln, cl));
    appendChild(outBlk, deriveMakeWriteByteStmt(bufName, (count >> 8) & 255, ln, cl));
    appendChild(outBlk, deriveMakeWriteByteStmt(bufName, count & 255, ln, cl));
  }
}

function deriveAppendCborSignedInt(
  bufName: String,
  valExpr: AstNode,
  outBlk: AstNode,
  tempCtr: DeriveTempCounter,
  ln: i32,
  cl: i32
): void {
  let tid = tempCtr.nextId;
  tempCtr.nextId = tid + 1;
  let ciName = makeTempName('c', 'i', tid);
  let cuName = makeTempName('c', 'u', tid);
  let cnName = makeTempName('c', 'n', tid);

  let castI64 = mmioMakeCastNode(valExpr, makeType("i64" as usize, 3, ln, cl), ln, cl);
  let letCi = makeLetView(ciName, castI64, ln, cl);
  letCi.typeNode = makeType("i64" as usize, 3, ln, cl);
  appendChild(outBlk, letCi);

  let zeroI64 = mmioMakeCastInt(0, 0 as i64, String.fromCString("i64" as usize), ln, cl);
  let ifNonNeg = newNode(NodeKind.If, ln, cl);
  ifNonNeg.left = mmioMakeBin(TK_GTE, makeIdentView(ciName, ln, cl), zeroI64, ln, cl);

  let posBlk = makeBlock(ln, cl);
  let letCu = makeLetView(cuName, mmioMakeCastNode(makeIdentView(ciName, ln, cl), makeType("u64" as usize, 3, ln, cl), ln, cl), ln, cl);
  letCu.typeNode = makeType("u64" as usize, 3, ln, cl);
  appendChild(posBlk, letCu);
  deriveAppendCborUintHead(bufName, 0, cuName, posBlk, ln, cl);
  ifNonNeg.right = posBlk;

  let negBlk = makeBlock(ln, cl);
  // Two's complement `(-1 - val) as u64` == `(~0u64) ^ (val as u64)` (handles INT64_MIN without overflow)
  let negArg = mmioMakeBin(
    TK_CARET,
    deriveMakeU64Lit(-1 as i64, ln, cl),
    mmioMakeCastNode(makeIdentView(ciName, ln, cl), makeType("u64" as usize, 3, ln, cl), ln, cl),
    ln,
    cl
  );
  let letCn = makeLetView(cnName, negArg, ln, cl);
  letCn.typeNode = makeType("u64" as usize, 3, ln, cl);
  appendChild(negBlk, letCn);
  deriveAppendCborUintHead(bufName, 32, cnName, negBlk, ln, cl);
  ifNonNeg.extra = negBlk;

  appendChild(outBlk, ifNonNeg);
}

function deriveAppendCborStmtsInner(
  prog: AstNode,
  tyNode: AstNode?,
  recvName: String,
  fieldName: String,
  bufName: String,
  outBlk: AstNode,
  tempCtr: DeriveTempCounter,
  ln: i32,
  cl: i32
): void {
  if (deriveIsOptType(tyNode) && tyNode != null) {
    let tid = tempCtr.nextId;
    tempCtr.nextId = tid + 1;
    let oName = makeTempName('c', 'o', tid);
    let vName = makeTempName('c', 'v', tid);

    let letO = makeLetView(oName, deriveMakeTargetExpr(recvName, fieldName, ln, cl), ln, cl);
    appendChild(outBlk, letO);

    let ifNode = newNode(NodeKind.If, ln, cl);
    ifNode.left = deriveMakeNullCmp(makeIdentView(oName, ln, cl), true, ln, cl);
    let tBlk = makeBlock(ln, cl);
    appendChild(tBlk, deriveMakeWriteByteStmt(bufName, 246, ln, cl));
    ifNode.right = tBlk;

    let fBlk = makeBlock(ln, cl);
    let letV = makeLetView(vName, makeIdentView(oName, ln, cl), ln, cl);
    letV.typeNode = mmioCloneType(tyNode.firstChild, ln, cl);
    appendChild(fBlk, letV);
    deriveAppendCborStmtsInner(prog, tyNode.firstChild, vName, String.new(0, 0), bufName, fBlk, tempCtr, ln, cl);
    ifNode.extra = fBlk;
    appendChild(outBlk, ifNode);
    return;
  }
  if (deriveIsStringType(tyNode)) {
    let tid = tempCtr.nextId;
    tempCtr.nextId = tid + 1;
    let sName = makeTempName('c', 's', tid);
    let uName = makeTempName('c', 'l', tid);

    let letS = makeLetView(sName, deriveMakeTargetExpr(recvName, fieldName, ln, cl), ln, cl);
    letS.typeNode = makeType("String" as usize, 6, ln, cl);
    appendChild(outBlk, letS);

    let lenU64 = mmioMakeCastNode(
      deriveMakeMember(sName, String.fromCString("len" as usize), ln, cl),
      makeType("u64" as usize, 3, ln, cl),
      ln,
      cl
    );
    let letU = makeLetView(uName, lenU64, ln, cl);
    letU.typeNode = makeType("u64" as usize, 3, ln, cl);
    appendChild(outBlk, letU);

    deriveAppendCborUintHead(bufName, 96, uName, outBlk, ln, cl);

    let wbCall = deriveMakeMethodCall(
      makeIdentView(bufName, ln, cl),
      String.fromCString("writeBytes" as usize),
      deriveMakeMember(sName, String.fromCString("data" as usize), ln, cl),
      ln,
      cl
    );
    appendChild(wbCall, deriveMakeMember(sName, String.fromCString("len" as usize), ln, cl));
    appendChild(outBlk, deriveMakeExprStmt(wbCall, ln, cl));
    return;
  }
  if (tyNode != null && tyNode.kind == NodeKind.TypeNamed) {
    let tv = tyNode.nameView();
    if (tv.equals(String.fromCString("bool" as usize))) {
      let ifNode = newNode(NodeKind.If, ln, cl);
      ifNode.left = deriveMakeTargetExpr(recvName, fieldName, ln, cl);
      let tBlk = makeBlock(ln, cl);
      appendChild(tBlk, deriveMakeWriteByteStmt(bufName, 245, ln, cl));
      ifNode.right = tBlk;
      let fBlk = makeBlock(ln, cl);
      appendChild(fBlk, deriveMakeWriteByteStmt(bufName, 244, ln, cl));
      ifNode.extra = fBlk;
      appendChild(outBlk, ifNode);
      return;
    }
    if (
      tv.equals(String.fromCString("u8" as usize)) ||
      tv.equals(String.fromCString("u16" as usize)) ||
      tv.equals(String.fromCString("u32" as usize)) ||
      tv.equals(String.fromCString("u64" as usize)) ||
      tv.equals(String.fromCString("usize" as usize))
    ) {
      let tid = tempCtr.nextId;
      tempCtr.nextId = tid + 1;
      let uName = makeTempName('c', 'u', tid);
      let castU64 = mmioMakeCastNode(deriveMakeTargetExpr(recvName, fieldName, ln, cl), makeType("u64" as usize, 3, ln, cl), ln, cl);
      let letU = makeLetView(uName, castU64, ln, cl);
      letU.typeNode = makeType("u64" as usize, 3, ln, cl);
      appendChild(outBlk, letU);
      deriveAppendCborUintHead(bufName, 0, uName, outBlk, ln, cl);
      return;
    }
    if (
      tv.equals(String.fromCString("i8" as usize)) ||
      tv.equals(String.fromCString("i16" as usize)) ||
      tv.equals(String.fromCString("i32" as usize)) ||
      tv.equals(String.fromCString("i64" as usize)) ||
      tv.equals(String.fromCString("isize" as usize))
    ) {
      deriveAppendCborSignedInt(bufName, deriveMakeTargetExpr(recvName, fieldName, ln, cl), outBlk, tempCtr, ln, cl);
      return;
    }
    if (tv.equals(String.fromCString("f64" as usize)) || tv.equals(String.fromCString("f32" as usize))) {
      let tid = tempCtr.nextId;
      tempCtr.nextId = tid + 1;
      let fvName = makeTempName('c', 'f', tid);
      let fbName = makeTempName('c', 'a', tid);
      let bitsName = makeTempName('c', 'b', tid);

      let castF64 = mmioMakeCastNode(deriveMakeTargetExpr(recvName, fieldName, ln, cl), makeType("f64" as usize, 3, ln, cl), ln, cl);
      let letFv = makeLetView(fvName, castF64, ln, cl);
      letFv.typeNode = makeType("f64" as usize, 3, ln, cl);
      appendChild(outBlk, letFv);

      let saCall = makeCall(makeIdent("__stackAlloc" as usize, 12, ln, cl), ln, cl);
      appendChild(saCall, makeInt(8, ln, cl));
      let letFb = makeLetView(fbName, saCall, ln, cl);
      letFb.typeNode = makeType("usize" as usize, 5, ln, cl);
      appendChild(outBlk, letFb);

      let stCall = makeCall(makeIdent("store" as usize, 5, ln, cl), ln, cl);
      stCall.extra = makeType("f64" as usize, 3, ln, cl);
      appendChild(stCall, makeIdentView(fbName, ln, cl));
      appendChild(stCall, makeIdentView(fvName, ln, cl));
      appendChild(outBlk, deriveMakeExprStmt(stCall, ln, cl));

      let ldCall = makeCall(makeIdent("load" as usize, 4, ln, cl), ln, cl);
      ldCall.extra = makeType("u64" as usize, 3, ln, cl);
      appendChild(ldCall, makeIdentView(fbName, ln, cl));
      let letBits = makeLetView(bitsName, ldCall, ln, cl);
      letBits.typeNode = makeType("u64" as usize, 3, ln, cl);
      appendChild(outBlk, letBits);

      appendChild(outBlk, deriveMakeWriteByteStmt(bufName, 251, ln, cl));
      appendChild(outBlk, deriveMakeCborShiftedByteStmt(bufName, bitsName, 56, ln, cl));
      appendChild(outBlk, deriveMakeCborShiftedByteStmt(bufName, bitsName, 48, ln, cl));
      appendChild(outBlk, deriveMakeCborShiftedByteStmt(bufName, bitsName, 40, ln, cl));
      appendChild(outBlk, deriveMakeCborShiftedByteStmt(bufName, bitsName, 32, ln, cl));
      appendChild(outBlk, deriveMakeCborShiftedByteStmt(bufName, bitsName, 24, ln, cl));
      appendChild(outBlk, deriveMakeCborShiftedByteStmt(bufName, bitsName, 16, ln, cl));
      appendChild(outBlk, deriveMakeCborShiftedByteStmt(bufName, bitsName, 8, ln, cl));
      appendChild(outBlk, deriveMakeCborShiftedByteStmt(bufName, bitsName, 0, ln, cl));
      return;
    }
    let td = findAnyTypeDecl(prog, tv);
    if (
      td != null &&
      (td.kind == NodeKind.Struct || td.kind == NodeKind.Class || td.kind == NodeKind.Enum) &&
      declHasMethodOrDerive(prog, td, tv, String.fromCString("toCbor" as usize), String.fromCString("Cbor" as usize))
    ) {
      let tid = tempCtr.nextId;
      tempCtr.nextId = tid + 1;
      let subName = makeTempName('c', 'm', tid);
      let tcCall = deriveMakeMethodCall(deriveMakeTargetExpr(recvName, fieldName, ln, cl), String.fromCString("toCbor" as usize), null, ln, cl);
      let letSub = makeLetView(subName, tcCall, ln, cl);
      letSub.typeNode = makeType("ByteBuffer" as usize, 10, ln, cl);
      appendChild(outBlk, letSub);

      let wbCall = deriveMakeMethodCall(
        makeIdentView(bufName, ln, cl),
        String.fromCString("writeBytes" as usize),
        deriveMakeMember(subName, String.fromCString("data" as usize), ln, cl),
        ln,
        cl
      );
      appendChild(wbCall, deriveMakeMember(subName, String.fromCString("len" as usize), ln, cl));
      appendChild(outBlk, deriveMakeExprStmt(wbCall, ln, cl));
      return;
    }
  }
  deriveAppendCborSignedInt(bufName, deriveMakeTargetExpr(recvName, fieldName, ln, cl), outBlk, tempCtr, ln, cl);
}

function deriveMakeThrowInvalidInput(ln: i32, cl: i32): AstNode {
  // ErrorKind.InvalidInput == 4
  let call = deriveMakeMethodCall(
    makeIdent("Error" as usize, 5, ln, cl),
    String.fromCString("new" as usize),
    makeInt(4, ln, cl),
    ln,
    cl
  );
  appendChild(call, makeInt(0, ln, cl));
  let th = newNode(NodeKind.Throw, ln, cl);
  th.left = call;
  return th;
}

function deriveMakeStrViewLit(text: String, ln: i32, cl: i32): AstNode {
  let sNode = newNode(NodeKind.Str, ln, cl);
  let copyBuf = alloc(text.len + 1);
  if (text.len > 0) copyBytes(copyBuf, text.data as usize, text.len as usize);
  unsafe { (copyBuf as u8*)[text.len] = 0 as u8; }
  sNode.namePtr = copyBuf;
  sNode.nameLen = text.len as i32;

  let castPtr = mmioMakeCastNode(sNode, makeType("usize" as usize, 5, ln, cl), ln, cl);
  let castLen = mmioMakeCastNode(makeInt(text.len as i32, ln, cl), makeType("isize" as usize, 5, ln, cl), ln, cl);
  let call = deriveMakeMethodCall(
    makeIdent("String" as usize, 6, ln, cl),
    String.fromCString("new" as usize),
    castPtr,
    ln,
    cl
  );
  appendChild(call, castLen);
  return call;
}

function deriveMakeTagCheckThrow(jvName: String, expectedTag: i32, ln: i32, cl: i32): AstNode {
  let ifN = newNode(NodeKind.If, ln, cl);
  ifN.left = mmioMakeBin(TK_NEQ, deriveMakeMember(jvName, String.fromCString("tag" as usize), ln, cl), makeInt(expectedTag, ln, cl), ln, cl);
  let tBlk = makeBlock(ln, cl);
  appendChild(tBlk, deriveMakeThrowInvalidInput(ln, cl));
  ifN.right = tBlk;
  return ifN;
}

function deriveAppendFromJsonValue(
  prog: AstNode,
  tyNode: AstNode?,
  jvName: String,
  outVarName: String,
  outBlk: AstNode,
  ln: i32,
  cl: i32
): void {
  if (deriveIsStringType(tyNode)) {
    // JsonValue.Str(String) => tag 3, field _v3_0
    appendChild(outBlk, deriveMakeTagCheckThrow(jvName, 3, ln, cl));
    let letV = makeLetView(outVarName, deriveMakeMember(jvName, String.fromCString("_v3_0" as usize), ln, cl), ln, cl);
    letV.typeNode = mmioCloneType(tyNode, ln, cl);
    appendChild(outBlk, letV);
    return;
  }
  if (tyNode != null && tyNode.kind == NodeKind.TypeNamed) {
    let tv = tyNode.nameView();
    if (tv.equals(String.fromCString("bool" as usize))) {
      // JsonValue.Bool(bool) => tag 1, field _v1_0
      appendChild(outBlk, deriveMakeTagCheckThrow(jvName, 1, ln, cl));
      let letV = makeLetView(outVarName, deriveMakeMember(jvName, String.fromCString("_v1_0" as usize), ln, cl), ln, cl);
      letV.typeNode = makeType("bool" as usize, 4, ln, cl);
      appendChild(outBlk, letV);
      return;
    }
    if (tv.equals(String.fromCString("f64" as usize)) || tv.equals(String.fromCString("f32" as usize))) {
      // JsonValue.Null (tag 0) => NaN (0.0 / 0.0), JsonValue.Number (tag 2) => _v2_0 as T
      let isF32 = tv.equals(String.fromCString("f32" as usize));
      let letV = makeLetView(outVarName, deriveMakeZeroFloat(isF32, ln, cl), ln, cl);
      letV.typeNode = mmioCloneType(tyNode, ln, cl);
      appendChild(outBlk, letV);

      let z1 = newNode(NodeKind.Float, ln, cl);
      z1.setFloatVal(0.0);
      let z2 = newNode(NodeKind.Float, ln, cl);
      z2.setFloatVal(0.0);
      let nanExpr: AstNode = mmioMakeBin(TK_SLASH, z1, z2, ln, cl);
      if (isF32) nanExpr = mmioMakeCastNode(nanExpr, makeType("f32" as usize, 3, ln, cl), ln, cl);

      let numExpr: AstNode = deriveMakeMember(jvName, String.fromCString("_v2_0" as usize), ln, cl);
      if (isF32) numExpr = mmioMakeCastNode(numExpr, makeType("f32" as usize, 3, ln, cl), ln, cl);

      let elseThrow = makeBlock(ln, cl);
      appendChild(elseThrow, deriveMakeThrowInvalidInput(ln, cl));

      let ifNum = newNode(NodeKind.If, ln, cl);
      ifNum.left = mmioMakeBin(TK_EQEQ, deriveMakeMember(jvName, String.fromCString("tag" as usize), ln, cl), makeInt(2, ln, cl), ln, cl);
      let numBlk = makeBlock(ln, cl);
      appendChild(numBlk, deriveMakeAssignStmt(outVarName, numExpr, ln, cl));
      ifNum.right = numBlk;
      ifNum.extra = elseThrow;

      let ifNull = newNode(NodeKind.If, ln, cl);
      ifNull.left = mmioMakeBin(TK_EQEQ, deriveMakeMember(jvName, String.fromCString("tag" as usize), ln, cl), makeInt(0, ln, cl), ln, cl);
      let nullBlk = makeBlock(ln, cl);
      appendChild(nullBlk, deriveMakeAssignStmt(outVarName, nanExpr, ln, cl));
      ifNull.right = nullBlk;
      ifNull.extra = ifNum;

      appendChild(outBlk, ifNull);
      return;
    }
    if (
      tv.equals(String.fromCString("i8" as usize)) ||
      tv.equals(String.fromCString("i16" as usize)) ||
      tv.equals(String.fromCString("i32" as usize)) ||
      tv.equals(String.fromCString("i64" as usize)) ||
      tv.equals(String.fromCString("isize" as usize)) ||
      tv.equals(String.fromCString("u8" as usize)) ||
      tv.equals(String.fromCString("u16" as usize)) ||
      tv.equals(String.fromCString("u32" as usize)) ||
      tv.equals(String.fromCString("u64" as usize)) ||
      tv.equals(String.fromCString("usize" as usize))
    ) {
      // JsonValue.Number(f64) => tag 2, field _v2_0
      appendChild(outBlk, deriveMakeTagCheckThrow(jvName, 2, ln, cl));
      let castVal = mmioMakeCastNode(deriveMakeMember(jvName, String.fromCString("_v2_0" as usize), ln, cl), mmioCloneType(tyNode, ln, cl), ln, cl);
      let letV = makeLetView(outVarName, castVal, ln, cl);
      letV.typeNode = mmioCloneType(tyNode, ln, cl);
      appendChild(outBlk, letV);
      return;
    }
    let td = findAnyTypeDecl(prog, tv);
    if (
      td != null &&
      (td.kind == NodeKind.Struct || td.kind == NodeKind.Class || td.kind == NodeKind.Enum) &&
      declHasMethodOrDerive(prog, td, tv, String.fromCString("fromJson" as usize), String.fromCString("FromJson" as usize))
    ) {
      let fjCall = deriveMakeMethodCall(
        makeIdentView(tv, ln, cl),
        String.fromCString("fromJson" as usize),
        makeIdentView(jvName, ln, cl),
        ln,
        cl
      );
      let letV = makeLetView(outVarName, fjCall, ln, cl);
      letV.typeNode = mmioCloneType(tyNode, ln, cl);
      appendChild(outBlk, letV);
      return;
    }
  }
  appendChild(outBlk, deriveMakeTagCheckThrow(jvName, 2, ln, cl));
  let castI64 = mmioMakeCastNode(deriveMakeMember(jvName, String.fromCString("_v2_0" as usize), ln, cl), makeType("i64" as usize, 3, ln, cl), ln, cl);
  let castDst = mmioMakeCastNode(castI64, mmioCloneType(tyNode, ln, cl), ln, cl);
  let letV = makeLetView(outVarName, castDst, ln, cl);
  letV.typeNode = mmioCloneType(tyNode, ln, cl);
  appendChild(outBlk, letV);
}

function deriveBuildCloneExpr(
  prog: AstNode,
  tyNode: AstNode?,
  recvName: String,
  fieldName: String,
  ln: i32,
  cl: i32
): AstNode {
  if (tyNode != null && tyNode.kind == NodeKind.TypeNamed && !deriveIsOptType(tyNode) && !deriveIsStringType(tyNode)) {
    let tv = tyNode.nameView();
    let td = findAnyTypeDecl(prog, tv);
    if (
      td != null &&
      (td.kind == NodeKind.Struct || td.kind == NodeKind.Class || td.kind == NodeKind.Enum) &&
      declHasMethodOrDerive(prog, td, tv, String.fromCString("clone" as usize), String.fromCString("Clone" as usize))
    ) {
      return deriveMakeMethodCall(deriveMakeMember(recvName, fieldName, ln, cl), String.fromCString("clone" as usize), null, ln, cl);
    }
  }
  return deriveMakeMember(recvName, fieldName, ln, cl);
}

function collectDeriveFieldsRec(prog: AstNode, decl: AstNode, depth: i32, outList: DeriveFieldList): void {
  if (depth > 16) return;
  if (decl.kind == NodeKind.Class && decl.right != null) {
    let baseRef = decl.right;
    if (baseRef != null && (baseRef.kind == NodeKind.Ident || baseRef.kind == NodeKind.TypeNamed)) {
      let baseDecl = findAnyTypeDecl(prog, baseRef.nameView());
      if (baseDecl != null && (baseDecl.kind == NodeKind.Class || baseDecl.kind == NodeKind.Struct)) {
        collectDeriveFieldsRec(prog, baseDecl, depth + 1, outList);
      }
    }
  }
  let ch = decl.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Field && (ch.op & DECL_FLAG_STATIC) == 0) {
      let entry = DeriveFieldEntry {
        namePtr: ch.namePtr,
        nameLen: ch.nameLen,
        typeNode: ch.typeNode,
        next: null,
      };
      if (outList.tail == null) {
        outList.head = entry;
        outList.tail = entry;
      } else {
        outList.tail.next = entry;
        outList.tail = entry;
      }
    }
    ch = ch.next;
  }
}

function deriveNewByteBufferInit(bufName: String, fileId: i32, ln: i32, cl: i32): AstNode {
  let newBb = newNode(NodeKind.NewExpr, ln, cl);
  newBb.fileId = fileId;
  newBb.typeNode = makeType("ByteBuffer" as usize, 10, ln, cl);
  appendChild(newBb, mmioMakeCastNode(makeInt(64, ln, cl), makeType("isize" as usize, 5, ln, cl), ln, cl));
  let letBb = makeLetView(bufName, newBb, ln, cl);
  letBb.typeNode = makeType("ByteBuffer" as usize, 10, ln, cl);
  return letBb;
}

function deriveFinishMethod(prog: AstNode, decl: AstNode, methodName: String, fnNode: AstNode): void {
  let ty = makeTypeView(decl.nameView(), decl.line, decl.col);
  fnNode.fileId = decl.fileId;
  fnNode.op = decl.op & DECL_FLAG_EXPORT;
  fnNode.extPtr = decl.namePtr;
  fnNode.extLen = decl.nameLen;
  prependThisParam(fnNode, ty);
  fnNode.setNameView(joinMethodName(decl.nameView(), methodName));
  appendChild(prog, fnNode);
}

function deriveFinishStaticMethod(prog: AstNode, decl: AstNode, methodName: String, fnNode: AstNode): void {
  fnNode.fileId = decl.fileId;
  fnNode.op = (decl.op & DECL_FLAG_EXPORT) | DECL_FLAG_STATIC;
  fnNode.extPtr = decl.namePtr;
  fnNode.extLen = decl.nameLen;
  fnNode.setNameView(joinMethodName(decl.nameView(), methodName));
  appendChild(prog, fnNode);
}

function synthesizeDerivesForStructOrClass(prog: AstNode, decl: AstNode): void {
  let flags = parseDeriveFlags(decl);
  if (flags == 0) return;

  let declName = decl.nameView();
  let ln = decl.line;
  let cl = decl.col;
  let svThis = String.fromCString("this" as usize);
  let svOther = String.fromCString("other" as usize);
  let svEq = String.fromCString("Eq" as usize);
  let svHash = String.fromCString("Hash" as usize);
  let svDisplay = String.fromCString("Display" as usize);
  let svEquals = String.fromCString("equals" as usize);
  let svHashFn = String.fromCString("hash" as usize);
  let svToString = String.fromCString("toString" as usize);
  let svCloneFn = String.fromCString("clone" as usize);

  let fieldList = DeriveFieldList { head: null, tail: null };
  collectDeriveFieldsRec(prog, decl, 0, fieldList);

  if ((flags & DERIVE_EQ) != 0) {
    addImplementsIfMissing(decl, svEq);
    if (!hasFnByName(prog, joinMethodName(declName, svEquals))) {
      let fnNode = newNode(NodeKind.Fn, ln, cl);
      fnNode.extra = makeType("bool" as usize, 4, ln, cl);
      appendChild(fnNode, makeParam("other" as usize, 5, makeTypeView(declName, ln, cl), ln, cl));
      let blk = makeBlock(ln, cl);
      let cond: AstNode? = null;
      let fc = fieldList.head;
      while (fc != null) {
        let fName = String.new(fc.namePtr, fc.nameLen as isize);
        let cmp = deriveBuildEqExprInner(prog, fc.typeNode, svThis, svOther, fName, ln, cl);
        if (cond == null) cond = cmp;
        else cond = mmioMakeBin(TK_ANDAND, cond, cmp, ln, cl);
        fc = fc.next;
      }
      if (cond == null) {
        let bTrue = newNode(NodeKind.Bool, ln, cl);
        bTrue.intVal = 1;
        cond = bTrue;
      }
      let ret = newNode(NodeKind.Return, ln, cl);
      ret.left = cond;
      appendChild(blk, ret);
      fnNode.right = blk;
      deriveFinishMethod(prog, decl, svEquals, fnNode);
    }
  }

  if ((flags & DERIVE_HASH) != 0) {
    addImplementsIfMissing(decl, svHash);
    if (!hasFnByName(prog, joinMethodName(declName, svHashFn))) {
      let fnNode = newNode(NodeKind.Fn, ln, cl);
      fnNode.extra = makeType("u64" as usize, 3, ln, cl);
      let blk = makeBlock(ln, cl);
      let hName = String.fromCString("_h" as usize);
      let pName = String.fromCString("_p" as usize);
      let letH = makeLetView(hName, deriveMakeU64Lit(deriveFnvOffsetBasis(), ln, cl), ln, cl);
      letH.typeNode = makeType("u64" as usize, 3, ln, cl);
      appendChild(blk, letH);
      let letP = makeLetView(pName, deriveMakeU64Lit(deriveFnvPrime(), ln, cl), ln, cl);
      letP.typeNode = makeType("u64" as usize, 3, ln, cl);
      appendChild(blk, letP);
      let tempCtr = DeriveTempCounter { nextId: 0 };
      let fc = fieldList.head;
      while (fc != null) {
        let fName = String.new(fc.namePtr, fc.nameLen as isize);
        deriveAppendHashStmtsInner(prog, fc.typeNode, svThis, fName, hName, pName, blk, tempCtr, ln, cl);
        fc = fc.next;
      }
      let ret = newNode(NodeKind.Return, ln, cl);
      ret.left = makeIdentView(hName, ln, cl);
      appendChild(blk, ret);
      fnNode.right = blk;
      deriveFinishMethod(prog, decl, svHashFn, fnNode);
    }
  }

  if ((flags & DERIVE_DISPLAY) != 0) {
    addImplementsIfMissing(decl, svDisplay);
    if (!hasFnByName(prog, joinMethodName(declName, svToString))) {
      let fnNode = newNode(NodeKind.Fn, ln, cl);
      fnNode.extra = makeType("String" as usize, 6, ln, cl);
      let blk = makeBlock(ln, cl);
      let bufName = String.fromCString("_b" as usize);
      appendChild(blk, deriveNewByteBufferInit(bufName, decl.fileId, ln, cl));
      appendChild(blk, deriveMakeWriteBytesStmt(bufName, declName, ln, cl));
      if (fieldList.head == null) {
        appendChild(blk, deriveMakeWriteBytesLit(bufName, " {}" as usize, 3, ln, cl));
      } else {
        appendChild(blk, deriveMakeWriteBytesLit(bufName, " { " as usize, 3, ln, cl));
        let fc = fieldList.head;
        let isFirst = true;
        while (fc != null) {
          if (!isFirst) {
            appendChild(blk, deriveMakeWriteBytesLit(bufName, ", " as usize, 2, ln, cl));
          }
          let fName = String.new(fc.namePtr, fc.nameLen as isize);
          appendChild(blk, deriveMakeWriteBytesStmt(bufName, fName, ln, cl));
          appendChild(blk, deriveMakeWriteBytesLit(bufName, ": " as usize, 2, ln, cl));
          deriveAppendDisplayStmtsInner(prog, fc.typeNode, svThis, fName, bufName, blk, ln, cl);
          isFirst = false;
          fc = fc.next;
        }
        appendChild(blk, deriveMakeWriteBytesLit(bufName, " }" as usize, 2, ln, cl));
      }
      let ret = newNode(NodeKind.Return, ln, cl);
      ret.left = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("toView" as usize), null, ln, cl);
      appendChild(blk, ret);
      fnNode.right = blk;
      deriveFinishMethod(prog, decl, svToString, fnNode);
    }
  }

  if ((flags & DERIVE_CLONE) != 0) {
    if (!hasFnByName(prog, joinMethodName(declName, svCloneFn))) {
      let fnNode = newNode(NodeKind.Fn, ln, cl);
      fnNode.extra = makeTypeView(declName, ln, cl);
      let blk = makeBlock(ln, cl);
      let rec = newNode(NodeKind.RecordLit, ln, cl);
      rec.left = makeIdent(decl.namePtr, decl.nameLen, ln, cl);
      let fc = fieldList.head;
      while (fc != null) {
        let fName = String.new(fc.namePtr, fc.nameLen as isize);
        let clonedVal = deriveBuildCloneExpr(prog, fc.typeNode, svThis, fName, ln, cl);
        appendChild(rec, makeProp(fc.namePtr, fc.nameLen, clonedVal, ln, cl));
        fc = fc.next;
      }
      let ret = newNode(NodeKind.Return, ln, cl);
      ret.left = rec;
      appendChild(blk, ret);
      fnNode.right = blk;
      deriveFinishMethod(prog, decl, svCloneFn, fnNode);
    }
  }

  if ((flags & DERIVE_JSON) != 0) {
    let svToJson = String.fromCString("toJson" as usize);
    if (!hasFnByName(prog, joinMethodName(declName, svToJson))) {
      let fnNode = newNode(NodeKind.Fn, ln, cl);
      fnNode.extra = makeType("String" as usize, 6, ln, cl);
      let blk = makeBlock(ln, cl);
      let bufName = String.fromCString("_b" as usize);
      let tempCtr = DeriveTempCounter { nextId: 0 };
      appendChild(blk, deriveNewByteBufferInit(bufName, decl.fileId, ln, cl));
      appendChild(blk, deriveMakeWriteByteStmt(bufName, 123, ln, cl));
      let fc = fieldList.head;
      let isFirst = true;
      while (fc != null) {
        if (!isFirst) {
          appendChild(blk, deriveMakeWriteByteStmt(bufName, 44, ln, cl));
        }
        let fName = String.new(fc.namePtr, fc.nameLen as isize);
        appendChild(blk, deriveMakeWriteByteStmt(bufName, 34, ln, cl));
        appendChild(blk, deriveMakeWriteBytesStmt(bufName, fName, ln, cl));
        appendChild(blk, deriveMakeWriteBytesLit(bufName, "\":" as usize, 2, ln, cl));
        deriveAppendJsonStmtsInner(prog, fc.typeNode, svThis, fName, bufName, blk, tempCtr, ln, cl);
        isFirst = false;
        fc = fc.next;
      }
      appendChild(blk, deriveMakeWriteByteStmt(bufName, 125, ln, cl));
      let ret = newNode(NodeKind.Return, ln, cl);
      ret.left = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("toView" as usize), null, ln, cl);
      appendChild(blk, ret);
      fnNode.right = blk;
      deriveFinishMethod(prog, decl, svToJson, fnNode);
    }
  }

  if ((flags & DERIVE_CBOR) != 0) {
    let svToCbor = String.fromCString("toCbor" as usize);
    if (!hasFnByName(prog, joinMethodName(declName, svToCbor))) {
      let fnNode = newNode(NodeKind.Fn, ln, cl);
      fnNode.extra = makeType("ByteBuffer" as usize, 10, ln, cl);
      let blk = makeBlock(ln, cl);
      let bufName = String.fromCString("_b" as usize);
      let tempCtr = DeriveTempCounter { nextId: 0 };
      appendChild(blk, deriveNewByteBufferInit(bufName, decl.fileId, ln, cl));

      let fieldCount = 0;
      let fCountCur = fieldList.head;
      while (fCountCur != null) {
        fieldCount += 1;
        fCountCur = fCountCur.next;
      }
      // RFC 8949 major type 5 (map): 0xa0
      deriveAppendCborConstHead(bufName, 160, fieldCount, blk, ln, cl);

      let fc = fieldList.head;
      while (fc != null) {
        let fName = String.new(fc.namePtr, fc.nameLen as isize);
        // RFC 8949 major type 3 (text string): 0x60
        deriveAppendCborConstHead(bufName, 96, fc.nameLen, blk, ln, cl);
        if (fc.nameLen > 0) {
          appendChild(blk, deriveMakeWriteBytesStmt(bufName, fName, ln, cl));
        }
        deriveAppendCborStmtsInner(prog, fc.typeNode, svThis, fName, bufName, blk, tempCtr, ln, cl);
        fc = fc.next;
      }

      let ret = newNode(NodeKind.Return, ln, cl);
      ret.left = makeIdentView(bufName, ln, cl);
      appendChild(blk, ret);
      fnNode.right = blk;
      deriveFinishMethod(prog, decl, svToCbor, fnNode);
    }
  }

  if ((flags & DERIVE_FROM_JSON) != 0) {
    let svFromJson = String.fromCString("fromJson" as usize);
    if (!hasFnByName(prog, joinMethodName(declName, svFromJson))) {
      let fnNode = newNode(NodeKind.Fn, ln, cl);
      fnNode.extra = makeTypeView(declName, ln, cl);
      fnNode.throwsType = makeType("Error" as usize, 5, ln, cl);
      appendChild(fnNode, makeParam("v" as usize, 1, makeType("JsonValue" as usize, 9, ln, cl), ln, cl));

      let blk = makeBlock(ln, cl);
      let vName = String.fromCString("v" as usize);
      let objName = String.fromCString("_obj" as usize);

      // JsonValue.Object(HashMap<String, JsonValue>) => tag 5, field _v5_0
      appendChild(blk, deriveMakeTagCheckThrow(vName, 5, ln, cl));
      let letObj = makeLetView(objName, deriveMakeMember(vName, String.fromCString("_v5_0" as usize), ln, cl), ln, cl);
      appendChild(blk, letObj);

      let rec = newNode(NodeKind.RecordLit, ln, cl);
      rec.left = makeIdent(decl.namePtr, decl.nameLen, ln, cl);

      let fIdx = 0;
      let fc = fieldList.head;
      while (fc != null) {
        let fName = String.new(fc.namePtr, fc.nameLen as isize);
        let jfName = makeTempName('j', 'f', fIdx);
        let jvName = makeTempName('j', 'v', fIdx);
        let fvName = makeTempName('f', 'v', fIdx);

        let getCall = deriveMakeMethodCall(
          makeIdentView(objName, ln, cl),
          String.fromCString("get" as usize),
          deriveMakeStrViewLit(fName, ln, cl),
          ln,
          cl
        );
        let letJf = makeLetView(jfName, getCall, ln, cl);
        appendChild(blk, letJf);

        let fTy = fc.typeNode;
        if (deriveIsOptType(fTy) && fTy != null) {
          let letFv = makeLetView(fvName, newNode(NodeKind.Null, ln, cl), ln, cl);
          letFv.typeNode = mmioCloneType(fTy, ln, cl);
          appendChild(blk, letFv);

          let ifPresent = newNode(NodeKind.If, ln, cl);
          ifPresent.left = deriveMakeNullCmp(makeIdentView(jfName, ln, cl), false, ln, cl);
          let pBlk = makeBlock(ln, cl);
          let letJv = makeLetView(jvName, makeIdentView(jfName, ln, cl), ln, cl);
          letJv.typeNode = makeType("JsonValue" as usize, 9, ln, cl);
          appendChild(pBlk, letJv);

          let ifNotJsonNull = newNode(NodeKind.If, ln, cl);
          ifNotJsonNull.left = mmioMakeBin(
            TK_NEQ,
            deriveMakeMember(jvName, String.fromCString("tag" as usize), ln, cl),
            makeInt(0, ln, cl),
            ln,
            cl
          );
          let innerBlk = makeBlock(ln, cl);
          let inName = makeTempName('f', 'i', fIdx);
          deriveAppendFromJsonValue(prog, fTy.firstChild, jvName, inName, innerBlk, ln, cl);
          appendChild(innerBlk, deriveMakeAssignStmt(fvName, makeIdentView(inName, ln, cl), ln, cl));
          ifNotJsonNull.right = innerBlk;

          appendChild(pBlk, ifNotJsonNull);
          ifPresent.right = pBlk;
          appendChild(blk, ifPresent);
        } else {
          let ifMiss = newNode(NodeKind.If, ln, cl);
          ifMiss.left = deriveMakeNullCmp(makeIdentView(jfName, ln, cl), true, ln, cl);
          let mBlk = makeBlock(ln, cl);
          appendChild(mBlk, deriveMakeThrowInvalidInput(ln, cl));
          ifMiss.right = mBlk;
          appendChild(blk, ifMiss);

          let letJv = makeLetView(jvName, makeIdentView(jfName, ln, cl), ln, cl);
          letJv.typeNode = makeType("JsonValue" as usize, 9, ln, cl);
          appendChild(blk, letJv);

          deriveAppendFromJsonValue(prog, fTy, jvName, fvName, blk, ln, cl);
        }

        appendChild(rec, makeProp(fc.namePtr, fc.nameLen, makeIdentView(fvName, ln, cl), ln, cl));
        fIdx += 1;
        fc = fc.next;
      }

      let ret = newNode(NodeKind.Return, ln, cl);
      ret.left = rec;
      appendChild(blk, ret);
      fnNode.right = blk;
      deriveFinishStaticMethod(prog, decl, svFromJson, fnNode);
    }
  }
}

function synthesizeTaggedEnumDerives(prog: AstNode, en: AstNode, allEnumVars: EnumVariantInfo?): void {
  let flags = parseDeriveFlags(en);
  if (flags == 0) return;

  let enumName = en.nameView();
  let ln = en.line;
  let cl = en.col;
  let svThis = String.fromCString("this" as usize);
  let svOther = String.fromCString("other" as usize);
  let svTag = String.fromCString("tag" as usize);
  let svEq = String.fromCString("Eq" as usize);
  let svHash = String.fromCString("Hash" as usize);
  let svDisplay = String.fromCString("Display" as usize);
  let svEquals = String.fromCString("equals" as usize);
  let svHashFn = String.fromCString("hash" as usize);
  let svToString = String.fromCString("toString" as usize);
  let svCloneFn = String.fromCString("clone" as usize);

  // Reverse `allEnumVars` matches into ascending tag order
  let varsHead: DeriveEnumVarEntry? = null;
  let evCur = allEnumVars;
  while (evCur != null) {
    if (
      evCur.isTaggedEnum != 0 &&
      enumName.equals(String.new(evCur.enumNamePtr, evCur.enumNameLen as isize))
    ) {
      varsHead = DeriveEnumVarEntry { info: evCur, next: varsHead };
    }
    evCur = evCur.next;
  }

  if ((flags & DERIVE_EQ) != 0) {
    addImplementsIfMissing(en, svEq);
    if (!hasFnByName(prog, joinMethodName(enumName, svEquals))) {
      let fnNode = newNode(NodeKind.Fn, ln, cl);
      fnNode.extra = makeType("bool" as usize, 4, ln, cl);
      appendChild(fnNode, makeParam("other" as usize, 5, makeTypeView(enumName, ln, cl), ln, cl));
      let blk = makeBlock(ln, cl);

      let tagNeq = newNode(NodeKind.If, ln, cl);
      tagNeq.left = mmioMakeBin(TK_NEQ, deriveMakeMember(svThis, svTag, ln, cl), deriveMakeMember(svOther, svTag, ln, cl), ln, cl);
      let falseBlk = makeBlock(ln, cl);
      let falseRet = newNode(NodeKind.Return, ln, cl);
      let bFalse = newNode(NodeKind.Bool, ln, cl);
      bFalse.intVal = 0;
      falseRet.left = bFalse;
      appendChild(falseBlk, falseRet);
      tagNeq.right = falseBlk;
      appendChild(blk, tagNeq);

      let vc = varsHead;
      while (vc != null) {
        let vInfo = vc.info;
        let ifV = newNode(NodeKind.If, ln, cl);
        ifV.left = mmioMakeBin(TK_EQEQ, deriveMakeMember(svThis, svTag, ln, cl), makeInt(vInfo.tag, ln, cl), ln, cl);
        let vBlk = makeBlock(ln, cl);
        let cond: AstNode? = null;
        let fCur = vInfo.payloadFields;
        let fIdx = 0;
        while (fCur != null) {
          let vfName = makeVariantFieldName(vInfo.tag, fIdx);
          let cmp = deriveBuildEqExprInner(prog, fCur.typeNode, svThis, svOther, vfName, ln, cl);
          if (cond == null) cond = cmp;
          else cond = mmioMakeBin(TK_ANDAND, cond, cmp, ln, cl);
          fIdx += 1;
          fCur = fCur.next;
        }
        if (cond == null) {
          let bTrue = newNode(NodeKind.Bool, ln, cl);
          bTrue.intVal = 1;
          cond = bTrue;
        }
        let vRet = newNode(NodeKind.Return, ln, cl);
        vRet.left = cond;
        appendChild(vBlk, vRet);
        ifV.right = vBlk;
        appendChild(blk, ifV);
        vc = vc.next;
      }

      let defRet = newNode(NodeKind.Return, ln, cl);
      let bDefFalse = newNode(NodeKind.Bool, ln, cl);
      bDefFalse.intVal = 0;
      defRet.left = bDefFalse;
      appendChild(blk, defRet);

      fnNode.right = blk;
      deriveFinishMethod(prog, en, svEquals, fnNode);
    }
  }

  if ((flags & DERIVE_HASH) != 0) {
    addImplementsIfMissing(en, svHash);
    if (!hasFnByName(prog, joinMethodName(enumName, svHashFn))) {
      let fnNode = newNode(NodeKind.Fn, ln, cl);
      fnNode.extra = makeType("u64" as usize, 3, ln, cl);
      let blk = makeBlock(ln, cl);
      let hName = String.fromCString("_h" as usize);
      let pName = String.fromCString("_p" as usize);
      let letH = makeLetView(hName, deriveMakeU64Lit(deriveFnvOffsetBasis(), ln, cl), ln, cl);
      letH.typeNode = makeType("u64" as usize, 3, ln, cl);
      appendChild(blk, letH);
      let letP = makeLetView(pName, deriveMakeU64Lit(deriveFnvPrime(), ln, cl), ln, cl);
      letP.typeNode = makeType("u64" as usize, 3, ln, cl);
      appendChild(blk, letP);

      let tagU64 = mmioMakeCastNode(deriveMakeMember(svThis, svTag, ln, cl), makeType("u64" as usize, 3, ln, cl), ln, cl);
      appendChild(blk, deriveMakeMixHashStmt(hName, pName, tagU64, ln, cl));

      let tempCtr = DeriveTempCounter { nextId: 0 };
      let rootIf: AstNode? = null;
      let lastIf: AstNode? = null;
      let vc = varsHead;
      while (vc != null) {
        let vInfo = vc.info;
        if (vInfo.payloadFields != null) {
          let ifV = newNode(NodeKind.If, ln, cl);
          ifV.left = mmioMakeBin(TK_EQEQ, deriveMakeMember(svThis, svTag, ln, cl), makeInt(vInfo.tag, ln, cl), ln, cl);
          let vBlk = makeBlock(ln, cl);
          let fCur = vInfo.payloadFields;
          let fIdx = 0;
          while (fCur != null) {
            let vfName = makeVariantFieldName(vInfo.tag, fIdx);
            deriveAppendHashStmtsInner(prog, fCur.typeNode, svThis, vfName, hName, pName, vBlk, tempCtr, ln, cl);
            fIdx += 1;
            fCur = fCur.next;
          }
          ifV.right = vBlk;
          if (lastIf == null) rootIf = ifV;
          else lastIf.extra = ifV;
          lastIf = ifV;
        }
        vc = vc.next;
      }
      if (rootIf != null) appendChild(blk, rootIf);

      let ret = newNode(NodeKind.Return, ln, cl);
      ret.left = makeIdentView(hName, ln, cl);
      appendChild(blk, ret);
      fnNode.right = blk;
      deriveFinishMethod(prog, en, svHashFn, fnNode);
    }
  }

  if ((flags & DERIVE_DISPLAY) != 0) {
    addImplementsIfMissing(en, svDisplay);
    if (!hasFnByName(prog, joinMethodName(enumName, svToString))) {
      let fnNode = newNode(NodeKind.Fn, ln, cl);
      fnNode.extra = makeType("String" as usize, 6, ln, cl);
      let blk = makeBlock(ln, cl);
      let bufName = String.fromCString("_b" as usize);
      appendChild(blk, deriveNewByteBufferInit(bufName, en.fileId, ln, cl));

      let rootIf: AstNode? = null;
      let lastIf: AstNode? = null;
      let vc = varsHead;
      while (vc != null) {
        let vInfo = vc.info;
        let vName = String.new(vInfo.namePtr, vInfo.nameLen as isize);
        let ifV = newNode(NodeKind.If, ln, cl);
        ifV.left = mmioMakeBin(TK_EQEQ, deriveMakeMember(svThis, svTag, ln, cl), makeInt(vInfo.tag, ln, cl), ln, cl);
        let vBlk = makeBlock(ln, cl);
        appendChild(vBlk, deriveMakeWriteBytesStmt(bufName, enumName, ln, cl));
        appendChild(vBlk, deriveMakeWriteBytesLit(bufName, "." as usize, 1, ln, cl));
        appendChild(vBlk, deriveMakeWriteBytesStmt(bufName, vName, ln, cl));
        if (vInfo.payloadFields != null) {
          appendChild(vBlk, deriveMakeWriteBytesLit(bufName, "(" as usize, 1, ln, cl));
          let fCur = vInfo.payloadFields;
          let fIdx = 0;
          while (fCur != null) {
            if (fIdx > 0) {
              appendChild(vBlk, deriveMakeWriteBytesLit(bufName, ", " as usize, 2, ln, cl));
            }
            let vfName = makeVariantFieldName(vInfo.tag, fIdx);
            deriveAppendDisplayStmtsInner(prog, fCur.typeNode, svThis, vfName, bufName, vBlk, ln, cl);
            fIdx += 1;
            fCur = fCur.next;
          }
          appendChild(vBlk, deriveMakeWriteBytesLit(bufName, ")" as usize, 1, ln, cl));
        }
        ifV.right = vBlk;
        if (lastIf == null) rootIf = ifV;
        else lastIf.extra = ifV;
        lastIf = ifV;
        vc = vc.next;
      }
      if (rootIf != null) appendChild(blk, rootIf);

      let ret = newNode(NodeKind.Return, ln, cl);
      ret.left = deriveMakeMethodCall(makeIdentView(bufName, ln, cl), String.fromCString("toView" as usize), null, ln, cl);
      appendChild(blk, ret);
      fnNode.right = blk;
      deriveFinishMethod(prog, en, svToString, fnNode);
    }
  }

  if ((flags & DERIVE_CLONE) != 0) {
    if (!hasFnByName(prog, joinMethodName(enumName, svCloneFn))) {
      let fnNode = newNode(NodeKind.Fn, ln, cl);
      fnNode.extra = makeTypeView(enumName, ln, cl);
      let blk = makeBlock(ln, cl);
      let vc = varsHead;
      while (vc != null) {
        let vInfo = vc.info;
        let vName = String.new(vInfo.namePtr, vInfo.nameLen as isize);
        let ctorName = joinMethodName(enumName, vName);
        let ifV = newNode(NodeKind.If, ln, cl);
        ifV.left = mmioMakeBin(TK_EQEQ, deriveMakeMember(svThis, svTag, ln, cl), makeInt(vInfo.tag, ln, cl), ln, cl);
        let vBlk = makeBlock(ln, cl);
        let ctorCall = makeCall(makeIdentView(ctorName, ln, cl), ln, cl);
        let fCur = vInfo.payloadFields;
        let fIdx = 0;
        while (fCur != null) {
          let vfName = makeVariantFieldName(vInfo.tag, fIdx);
          appendChild(ctorCall, deriveBuildCloneExpr(prog, fCur.typeNode, svThis, vfName, ln, cl));
          fIdx += 1;
          fCur = fCur.next;
        }
        let vRet = newNode(NodeKind.Return, ln, cl);
        vRet.left = ctorCall;
        appendChild(vBlk, vRet);
        ifV.right = vBlk;
        appendChild(blk, ifV);
        vc = vc.next;
      }
      let defRet = newNode(NodeKind.Return, ln, cl);
      defRet.left = makeIdentView(svThis, ln, cl);
      appendChild(blk, defRet);
      fnNode.right = blk;
      deriveFinishMethod(prog, en, svCloneFn, fnNode);
    }
  }
}

export function hoistMethods(prog: AstNode, decl: AstNode): void {
  let prev: AstNode? = null;
  let cur = decl.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    if (cur.kind == NodeKind.Fn) {
      if (prev == null) decl.firstChild = nxt;
      else prev.next = nxt;
      cur.next = null;
      let ty = newNode(NodeKind.TypeNamed, decl.line, decl.col);
      ty.namePtr = decl.namePtr;
      ty.nameLen = decl.nameLen;
      cur.extPtr = decl.namePtr;
      cur.extLen = decl.nameLen;
      let isGetter = (cur.op & DECL_FLAG_GETTER) != 0;
      let isSetter = (cur.op & DECL_FLAG_SETTER) != 0;
      if ((cur.op & DECL_FLAG_STATIC) != 0) {
        // Explicit `static` method: never prepend `this`.
      } else if (isConstructorName(cur.nameView())) {
        prependThisParam(cur, ty);
        cur.extra = null;
      } else if (isNewName(cur.nameView()) && bodyUsesThis(cur.right)) {
        wrapAutoAllocConstructor(cur, decl, ty);
      } else if (isNewName(cur.nameView())) {
        // Factory `new(...)` without `this`: keep static (no `this` parameter).
      } else if (
        decl.kind == NodeKind.Class ||
        decl.typeNode != null ||
        isGetter ||
        isSetter ||
        hasClosesAnnotation(cur.typeNode) ||
        cur.hasName(String.fromCString("next" as usize)) ||
        cur.hasName(String.fromCString("iter" as usize))
      ) {
        prependThisParam(cur, ty);
      } else {
        maybePrependThisParam(cur, ty);
      }
      let mName = joinAccessorMethodName(decl.nameView(), isSetter, cur.nameView()) if (isGetter || isSetter) else joinMethodName(decl.nameView(), cur.nameView());
      cur.setNameView(mName);
      appendChild(prog, cur);
    } else {
      prev = cur;
    }
    cur = nxt;
  }
  if ((decl.kind == NodeKind.Struct || decl.kind == NodeKind.Class) && decl.left == null) {
    synthesizeDerivesForStructOrClass(prog, decl);
  }
}

function joinImplMethodName(tr: String, ty: String, m: String): String {
  let trLen = tr.len as i32;
  let tyLen = ty.len as i32;
  let mLen = m.len as i32;
  let total = trLen + 2 + tyLen + 2 + mLen;
  let buf = alloc(total + 1);
  let pos = 0;
  copyBytes(buf, tr.data as usize, trLen as usize);
  pos += trLen;
  unsafe { (buf as u8*)[pos] = '_' as u8; pos += 1;
  (buf as u8*)[pos] = '_' as u8; pos += 1; }
  copyBytes(buf + (pos as usize), ty.data as usize, tyLen as usize);
  pos += tyLen;
  unsafe { (buf as u8*)[pos] = '_' as u8; pos += 1;
  (buf as u8*)[pos] = '_' as u8; pos += 1; }
  copyBytes(buf + (pos as usize), m.data as usize, mLen as usize);
  pos += mLen;
  unsafe { (buf as u8*)[pos] = 0 as u8;
  return String.fromBytes(buf as u8*, total as isize); }
}

export function findFnByName(prog: AstNode, name: String): AstNode? {
  let nLen = name.len as i32;
  let nPtr = name.data as usize;
  if (nLen > 0 && nPtr != 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32Elab(nPtr, nLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let cur = nodes[idx] as AstNode;
      if (cur.kind == NodeKind.Fn && cur.nameLen == nLen && bytesSliceEqual(cur.namePtr, nLen, nPtr, nLen)) {
        return cur;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.hasName(name)) return cur;
    cur = cur.next;
  }
  return null;
}

export function countFnsByName(prog: AstNode, name: String): i32 {
  let count = 0;
  let nLen = name.len as i32;
  let nPtr = name.data as usize;
  if (nLen > 0 && nPtr != 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32Elab(nPtr, nLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let cur = nodes[idx] as AstNode;
      if (cur.kind == NodeKind.Fn && cur.nameLen == nLen && bytesSliceEqual(cur.namePtr, nLen, nPtr, nLen)) {
        count += 1;
      }
      idx = nexts[idx];
    } }
    return count;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.hasName(name)) count += 1;
    cur = cur.next;
  }
  return count;
}

export class FnNodeList {
  fn: AstNode;
  next: FnNodeList?;
}

export function findAllFnsByName(prog: AstNode, name: String): FnNodeList? {
  let head: FnNodeList? = null;
  let tail: FnNodeList? = null;
  let nLen = name.len as i32;
  let nPtr = name.data as usize;
  if (nLen > 0 && nPtr != 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32Elab(nPtr, nLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let cur = nodes[idx] as AstNode;
      if (cur.kind == NodeKind.Fn && cur.nameLen == nLen && bytesSliceEqual(cur.namePtr, nLen, nPtr, nLen)) {
        let item = FnNodeList { fn: cur, next: null };
        if (tail == null) {
          head = item;
          tail = item;
        } else {
          tail.next = item;
          tail = item;
        }
      }
      idx = nexts[idx];
    } }
    return head;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.hasName(name)) {
      let item = FnNodeList { fn: cur, next: null };
      if (tail == null) {
        head = item;
        tail = item;
      } else {
        tail.next = item;
        tail = item;
      }
    }
    cur = cur.next;
  }
  return head;
}

function makeForwardWrapper(orig: AstNode, alias: String, target: String): AstNode {
  let w = newNode(NodeKind.Fn, orig.line, orig.col);
  w.fileId = orig.fileId;
  w.namePtr = alias.data as usize;
  w.nameLen = alias.len as i32;
  w.op = orig.op;
  w.extra = orig.extra;

  let callNode = newNode(NodeKind.Call, orig.line, orig.col);
  let callee = newNode(NodeKind.Ident, orig.line, orig.col);
  callee.namePtr = target.data as usize;
  callee.nameLen = target.len as i32;
  callNode.left = callee;

  let pCur = orig.firstChild;
  while (pCur != null) {
    let np = newNode(NodeKind.Param, pCur.line, pCur.col);
    np.namePtr = pCur.namePtr;
    np.nameLen = pCur.nameLen;
    np.typeNode = pCur.typeNode;
    appendChild(w, np);

    let arg = newNode(NodeKind.Ident, pCur.line, pCur.col);
    arg.namePtr = pCur.namePtr;
    arg.nameLen = pCur.nameLen;
    appendChild(callNode, arg);
    pCur = pCur.next;
  }

  let blk = newNode(NodeKind.Block, orig.line, orig.col);
  let retNode = newNode(NodeKind.Return, orig.line, orig.col);
  retNode.left = callNode;
  appendChild(blk, retNode);
  w.right = blk;
  return w;
}

export function isDeferredImplDecl(im: AstNode): bool {
  if (im.kind != NodeKind.Impl) return false;
  if (im.left != null) return true;
  let tyNode = im.typeNode;
  if (tyNode != null && tyNode.firstChild != null) return true;
  return false;
}

export function lowerImplDecl(prog: AstNode, im: AstNode): void {
  let tyNode = im.typeNode;
  if (tyNode == null) return;
  let cur = im.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    if (cur.kind == NodeKind.Fn) {
      cur.next = null;
      let isGetter = (cur.op & DECL_FLAG_GETTER) != 0;
      let isSetter = (cur.op & DECL_FLAG_SETTER) != 0;
      if ((cur.op & DECL_FLAG_STATIC) == 0) {
        if (isGetter || isSetter) prependThisParam(cur, tyNode);
        else maybePrependThisParam(cur, tyNode);
      }
      let origName = cur.nameView();
      let shortName = joinAccessorMethodName(tyNode.nameView(), isSetter, origName) if (isGetter || isSetter) else joinMethodName(tyNode.nameView(), origName);
      if (im.nameLen == 0) {
        cur.setNameView(shortName);
        appendChild(prog, cur);
      } else {
        let implMemberName = prefixAccessorName(isSetter, origName) if (isGetter || isSetter) else origName;
        let mangled = joinImplMethodName(im.nameView(), tyNode.nameView(), implMemberName);
        let traitRef = im.extra;
        if (traitRef != null && traitRef.firstChild != null && hasFnByName(prog, mangled)) {
          mangled = joinGenericImplMethodName(im.nameView(), traitRef.firstChild, tyNode.nameView(), implMemberName);
        }
        cur.setNameView(mangled);
        appendChild(prog, cur);

        if (!hasFnByName(prog, shortName)) {
          let fwd = makeForwardWrapper(cur, shortName, mangled);
          fwd.extPtr = tyNode.namePtr;
          fwd.extLen = tyNode.nameLen;
          appendChild(prog, fwd);
        } else if (traitRef != null && traitRef.firstChild != null) {
          // Multi-parameter trait impl (e.g., `Mul<f64, Mat>` alongside `Mul<Vec, Vec>`):
          // append a second concrete method under `<Owner>_<method>` so `passes/overloads.ms`
          // groups and mangles both signatures cleanly by RHS parameter type!
          let ovCopy = cloneAstSubstIdent(cur, 0, 0, 0, 0);
          if (ovCopy != null) {
            ovCopy.next = null;
            ovCopy.extPtr = tyNode.namePtr;
            ovCopy.extLen = tyNode.nameLen;
            ovCopy.setNameView(shortName);
            appendChild(prog, ovCopy);
          }
        }
      }
    }
    cur = nxt;
  }
  im.firstChild = null;
}

function findTraitDecl(prog: AstNode, name: String): AstNode? {
  let nLen = name.len as i32;
  let nPtr = name.data as usize;
  if (nLen > 0 && nPtr != 0 && syncElabDeclIndex(prog)) {
    let bucket = (fnv1a32Elab(nPtr, nLen) as i32) & gElabIdxBucketMask;
    unsafe { let slots = gElabIdxSlots as i32*;
    let nodes = gElabIdxNodes as usize*;
    let nexts = gElabIdxNext as i32*;
    let idx = slots[bucket];
    while (idx >= 0) {
      let cur = nodes[idx] as AstNode;
      if (cur.kind == NodeKind.Trait && cur.left == null && cur.nameLen == nLen && bytesSliceEqual(cur.namePtr, nLen, nPtr, nLen)) {
        return cur;
      }
      idx = nexts[idx];
    } }
    return null;
  }
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Trait && cur.left == null && cur.hasName(name)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function synthesizeTraitDefaultsForType(prog: AstNode, traitDecl: AstNode, typeDecl: AstNode): void {
  let m = traitDecl.firstChild;
  while (m != null) {
    if (m.kind == NodeKind.Fn && m.right != null && m.left == null) {
      let shortName = joinMethodName(typeDecl.nameView(), m.nameView());
      if (!hasFnByName(prog, shortName)) {
        let cloned = cloneAstSubstIdent(m, 0, 0, 0, 0);
        if (cloned != null) {
          cloned.next = null;
          cloned.extPtr = typeDecl.namePtr;
          cloned.extLen = typeDecl.nameLen;
          let ty = makeType(typeDecl.namePtr, typeDecl.nameLen, m.line, m.col);
          if ((cloned.op & DECL_FLAG_STATIC) == 0) {
            prependThisParam(cloned, ty);
          }
          cloned.setNameView(shortName);
          appendChild(prog, cloned);
        }
      }
    }
    m = m.next;
  }
}

export function synthesizeDefaultInterfaceMethods(prog: AstNode): void {
  let cur = prog.firstChild;
  while (cur != null) {
    let d = cur;
    if ((d.kind == NodeKind.Struct || d.kind == NodeKind.Class) && d.left == null) {
      let t = d.typeNode;
      while (t != null) {
        if (t.kind == NodeKind.TypeNamed) {
          let tr = findTraitDecl(prog, t.nameView());
          if (tr != null) synthesizeTraitDefaultsForType(prog, tr, d);
        }
        t = t.next;
      }
    } else if (d.kind == NodeKind.Impl && d.nameLen > 0 && !isDeferredImplDecl(d)) {
      let tyNode = d.typeNode;
      if (tyNode != null && tyNode.kind == NodeKind.TypeNamed) {
        let tr = findTraitDecl(prog, d.nameView());
        let target = findTypeDeclByName(prog, tyNode.nameView());
        if (tr != null && target != null) synthesizeTraitDefaultsForType(prog, tr, target);
      }
    }
    cur = d.next;
  }
}

export function isEqOrConnectName(name: String): bool {
  return name.equals(String.fromCString("equation" as usize)) || name.equals(String.fromCString("connect" as usize));
}

export function evalComptimeExpr(expr: AstNode?): i32 {
  if (expr == null) return 0;
  if (expr.kind == NodeKind.Int || expr.kind == NodeKind.Bool) return expr.intVal;
  if (expr.kind == NodeKind.Str) return 1 if expr.nameLen > 0 else 0;
  if (expr.kind == NodeKind.Ident) {
    // WASM=1, COMPTIME=1, PTR_SIZE=4
    let nv = expr.nameView();
    if (nv.equals(String.fromCString("WASM" as usize))) return 1;
    if (nv.equals(String.fromCString("COMPTIME" as usize))) return 1;
    if (nv.equals(String.fromCString("PTR_SIZE" as usize))) return 4;
    return 0;
  }
  if (expr.kind == NodeKind.Unary) {
    let v = evalComptimeExpr(expr.left);
    if (expr.op == TK_BANG) return 1 if v == 0 else 0;
    if (expr.op == TK_MINUS) return -v;
    return v;
  }
  if (expr.kind == NodeKind.Binary) {
    let ln = expr.left;
    let rn = expr.right;
    if (ln != null && rn != null) {
      if (ln.kind == NodeKind.Str && rn.kind == NodeKind.Str) {
        let eq = 1 if bytesSliceEqual(ln.namePtr, ln.nameLen, rn.namePtr, rn.nameLen) else 0;
        if (expr.op == TK_EQEQ) return eq;
        if (expr.op == TK_NEQ) return 1 if eq == 0 else 0;
      }
    }
    let lv = evalComptimeExpr(ln);
    let rv = evalComptimeExpr(rn);
    if (expr.op == TK_PLUS) return lv + rv;
    if (expr.op == TK_MINUS) return lv - rv;
    if (expr.op == TK_STAR) return lv * rv;
    if (expr.op == TK_SLASH) return (lv / rv) if rv != 0 else 0;
    if (expr.op == TK_EQEQ) return 1 if lv == rv else 0;
    if (expr.op == TK_NEQ) return 1 if lv != rv else 0;
    if (expr.op == TK_LT) return 1 if lv < rv else 0;
    if (expr.op == TK_LTE) return 1 if lv <= rv else 0;
    if (expr.op == TK_GT) return 1 if lv > rv else 0;
    if (expr.op == TK_GTE) return 1 if lv >= rv else 0;
    if (expr.op == TK_ANDAND) return 1 if (lv != 0 && rv != 0) else 0;
    if (expr.op == TK_OROR) return 1 if (lv != 0 || rv != 0) else 0;
  }
  return 0;
}

const ENUM_VAR_HASH_BUCKETS: i32 = 1024;
const ENUM_VAR_HASH_MASK: i32 = 1023;
let gEnumVarIdxHead: EnumVariantInfo? = null;
let gEnumVarSlots: usize = 0;
let gEnumVarTails: usize = 0;
let gEnumVarNodes: usize = 0;
let gEnumVarNext: usize = 0;
let gEnumVarCap: i32 = 0;
let gEnumVarCount: i32 = 0;

function syncEnumVarIndex(head: EnumVariantInfo?): void {
  if (head == gEnumVarIdxHead && gEnumVarSlots != 0) return;
  if (gEnumVarSlots == 0) {
    gEnumVarSlots = alloc((ENUM_VAR_HASH_BUCKETS * 4) as usize);
    gEnumVarTails = alloc((ENUM_VAR_HASH_BUCKETS * 4) as usize);
    gEnumVarCap = 512;
    gEnumVarNodes = alloc((gEnumVarCap * 8) as usize);
    gEnumVarNext = alloc((gEnumVarCap * 4) as usize);
  }
  unsafe {
    let slots = gEnumVarSlots as i32*;
    let tails = gEnumVarTails as i32*;
    let z = 0;
    while (z < ENUM_VAR_HASH_BUCKETS) {
      slots[z] = -1;
      tails[z] = -1;
      z += 1;
    }
  }
  gEnumVarCount = 0;
  let cur = head;
  while (cur != null) {
    if (gEnumVarCount >= gEnumVarCap) {
      let newCap = gEnumVarCap * 2;
      let newNodes = alloc((newCap * 8) as usize);
      let newNext = alloc((newCap * 4) as usize);
      copyBytes(newNodes, gEnumVarNodes, (gEnumVarCount * 8) as usize);
      copyBytes(newNext, gEnumVarNext, (gEnumVarCount * 4) as usize);
      gEnumVarNodes = newNodes;
      gEnumVarNext = newNext;
      gEnumVarCap = newCap;
    }
    let idx = gEnumVarCount;
    gEnumVarCount = idx + 1;
    unsafe {
      let slots = gEnumVarSlots as i32*;
      let tails = gEnumVarTails as i32*;
      let nodes = gEnumVarNodes as usize*;
      let nexts = gEnumVarNext as i32*;
      nodes[idx] = cur as usize;
      nexts[idx] = -1;
      let b = (fnv1a32Elab(cur.namePtr, cur.nameLen) as i32) & ENUM_VAR_HASH_MASK;
      let t = tails[b];
      if (t < 0) {
        slots[b] = idx;
        tails[b] = idx;
      } else {
        nexts[t] = idx;
        tails[b] = idx;
      }
    }
    cur = cur.next;
  }
  gEnumVarIdxHead = head;
}

export extend Elaborator {
  findEnumVar(name: String): EnumVariantInfo? {
    let head = this.firstEnumVar;
    if (head == null) return null;
    let nLen = name.len as i32;
    let nPtr = name.data as usize;
    syncEnumVarIndex(head);
    let b = (fnv1a32Elab(nPtr, nLen) as i32) & ENUM_VAR_HASH_MASK;
    unsafe {
      let slots = gEnumVarSlots as i32*;
      let nodes = gEnumVarNodes as usize*;
      let nexts = gEnumVarNext as i32*;
      let idx = slots[b];
      while (idx >= 0) {
        let cur = nodes[idx] as EnumVariantInfo;
        if (cur.nameLen == nLen && (nLen == 0 || bytesSliceEqual(cur.namePtr, nLen, nPtr, nLen))) {
          return cur;
        }
        idx = nexts[idx];
      }
    }
    return null;
  }

  findEnumVarForEnum(enumName: String, varName: String): EnumVariantInfo? {
    let eLen = enumName.len as i32;
    if (eLen == 0) return this.findEnumVar(varName);
    let head = this.firstEnumVar;
    if (head == null) return null;
    let ePtr = enumName.data as usize;
    let vLen = varName.len as i32;
    let vPtr = varName.data as usize;
    syncEnumVarIndex(head);
    let b = (fnv1a32Elab(vPtr, vLen) as i32) & ENUM_VAR_HASH_MASK;
    unsafe {
      let slots = gEnumVarSlots as i32*;
      let nodes = gEnumVarNodes as usize*;
      let nexts = gEnumVarNext as i32*;
      let idx = slots[b];
      while (idx >= 0) {
        let cur = nodes[idx] as EnumVariantInfo;
        if (
          cur.nameLen == vLen &&
          cur.enumNameLen == eLen &&
          (vLen == 0 || bytesSliceEqual(cur.namePtr, vLen, vPtr, vLen)) &&
          bytesSliceEqual(cur.enumNamePtr, eLen, ePtr, eLen)
        ) {
          return cur;
        }
        idx = nexts[idx];
      }
    }
    return null;
  }

  isGenericEnumName(name: String): bool {
    let nLen = name.len as i32;
    let nPtr = name.data as usize;
    if (nLen == 0) return false;
    if (nPtr != 0 && syncElabDeclIndex(this.prog)) {
      let bucket = (fnv1a32Elab(nPtr, nLen) as i32) & gElabIdxBucketMask;
      unsafe { let slots = gElabIdxSlots as i32*;
      let nodes = gElabIdxNodes as usize*;
      let nexts = gElabIdxNext as i32*;
      let idx = slots[bucket];
      while (idx >= 0) {
        let cur = nodes[idx] as AstNode;
        if (cur.kind == NodeKind.Enum && cur.left != null && cur.nameLen == nLen && bytesSliceEqual(cur.namePtr, nLen, nPtr, nLen)) {
          return true;
        }
        idx = nexts[idx];
      } }
      return false;
    }
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Enum && cur.left != null && cur.hasName(name)) return true;
      cur = cur.next;
    }
    return false;
  }

  isGenericEnumVariantName(varName: String, qualEnumName: String): bool {
    if (varName.len == 0) return false;
    if (syncElabDeclIndex(this.prog)) {
      let qLen = qualEnumName.len as i32;
      let qPtr = qualEnumName.data as usize;
      if (qLen > 0 && qPtr != 0) {
        let bucket = (fnv1a32Elab(qPtr, qLen) as i32) & gElabIdxBucketMask;
        unsafe { let slots = gElabIdxSlots as i32*;
        let nodes = gElabIdxNodes as usize*;
        let nexts = gElabIdxNext as i32*;
        let idx = slots[bucket];
        while (idx >= 0) {
          let cur = nodes[idx] as AstNode;
          if (cur.kind == NodeKind.Enum && cur.left != null && cur.nameLen == qLen && bytesSliceEqual(cur.namePtr, qLen, qPtr, qLen)) {
            let v = cur.firstChild;
            while (v != null) {
              if (v.hasName(varName)) return true;
              v = v.next;
            }
          }
          idx = nexts[idx];
        } }
        return false;
      }
      unsafe { let enums = gElabGenEnums as usize*;
      let i = 0;
      while (i < gElabGenEnumCount) {
        let cur = enums[i] as AstNode;
        let v = cur.firstChild;
        while (v != null) {
          if (v.hasName(varName)) return true;
          v = v.next;
        }
        i += 1;
      } }
      return false;
    }
    let cur = this.prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Enum && cur.left != null) {
        if (qualEnumName.len == 0 || cur.hasName(qualEnumName)) {
          let v = cur.firstChild;
          while (v != null) {
            if (v.hasName(varName)) return true;
            v = v.next;
          }
        }
      }
      cur = cur.next;
    }
    return false;
  }

  lowerEnumDecl(en: AstNode): void {
    // Defer generic enum templates (`enum Either<L, R> { ... }`) to monomorphization
    if (en.left != null) return;

    let hasAnyPayload = false;
    let ch = en.firstChild;
    while (ch != null) {
      if (ch.firstChild != null || ch.typeNode != null) {
        hasAnyPayload = true;
        break;
      }
      ch = ch.next;
    }

    let nextTag = 0;
    if (!hasAnyPayload) {
      // Lower unit enum to NEWTYPE = i32 + global constants Enum_Var
      en.kind = NodeKind.Newtype;
      let tyNode = newNode(NodeKind.TypeNamed, en.line, en.col);
      tyNode.namePtr = "i32" as usize; // "i32"
      tyNode.nameLen = 3;
      en.typeNode = tyNode;

      ch = en.firstChild;
      while (ch != null) {
        let vnRight = ch.right;
        let tagVal = evalComptimeExpr(vnRight) if vnRight != null else nextTag;
        nextTag = tagVal + 1;

        let ev = EnumVariantInfo {
          namePtr: ch.namePtr,
          nameLen: ch.nameLen,
          enumNamePtr: en.namePtr,
          enumNameLen: en.nameLen,
          tag: tagVal,
          hasPayload: 0,
          isTaggedEnum: 0,
          payloadCount: 0,
          payloadFields: null,
          payloadTypeNode: null,
          next: this.firstEnumVar,
        };
        this.firstEnumVar = ev;

        let qName = joinMethodName(en.nameView(), ch.nameView());
        let g = newNode(NodeKind.GlobalLet, ch.line, ch.col);
        g.namePtr = qName.data as usize;
        g.nameLen = qName.len as i32;
        let gTy = newNode(NodeKind.TypeNamed, ch.line, ch.col);
        gTy.namePtr = en.namePtr;
        gTy.nameLen = en.nameLen;
        g.typeNode = gTy;
        let valNode = newNode(NodeKind.Int, ch.line, ch.col);
        valNode.intVal = tagVal;
        g.right = valNode;
        appendChild(this.prog, g);

        ch = ch.next;
      }
      en.firstChild = null;
      setElabEnumVars(this.firstEnumVar);
      return;
    }

    // Tagged enum: lower to struct { tag: i32; _v<tag>_<idx>: T; ... } + constructor functions Enum_Variant(...)
    en.kind = NodeKind.Struct;
    let tf = newNode(NodeKind.Field, en.line, en.col);
    tf.namePtr = "tag" as usize; // "tag"
    tf.nameLen = 3;
    let tfTy = newNode(NodeKind.TypeNamed, en.line, en.col);
    tfTy.namePtr = "i32" as usize; // "i32"
    tfTy.nameLen = 3;
    tf.typeNode = tfTy;

    ch = en.firstChild;
    en.firstChild = null;
    appendChild(en, tf);

    while (ch != null) {
      let nextV = ch.next;
      let tagVal = nextTag;
      nextTag = tagVal + 1;

      // Normalize legacy single `ch.typeNode` into a Field list if `ch.firstChild == null`
      let fieldsHead = ch.firstChild;
      if (fieldsHead == null && ch.typeNode != null) {
        let legacyF = newNode(NodeKind.Field, ch.line, ch.col);
        legacyF.typeNode = ch.typeNode;
        fieldsHead = legacyF;
      }

      // Emit constructor Enum_Variant(_p0: T0, _p1: T1, ...): EnumName
      let cName = joinMethodName(en.nameView(), ch.nameView());
      let fnNode = newNode(NodeKind.Fn, ch.line, ch.col);
      fnNode.namePtr = cName.data as usize;
      fnNode.nameLen = cName.len as i32;
      fnNode.op = 0;
      let retTy = newNode(NodeKind.TypeNamed, ch.line, ch.col);
      retTy.namePtr = en.namePtr;
      retTy.nameLen = en.nameLen;
      fnNode.extra = retTy;

      let recNode = newNode(NodeKind.RecordLit, ch.line, ch.col);
      let recTyIdent = newNode(NodeKind.Ident, ch.line, ch.col);
      recTyIdent.namePtr = en.namePtr;
      recTyIdent.nameLen = en.nameLen;
      recNode.left = recTyIdent;

      let pTag = newNode(NodeKind.Prop, ch.line, ch.col);
      pTag.namePtr = "tag" as usize; // "tag"
      pTag.nameLen = 3;
      let pTagVal = newNode(NodeKind.Int, ch.line, ch.col);
      pTagVal.intVal = tagVal;
      pTag.right = pTagVal;
      appendChild(recNode, pTag);

      let fIdx = 0;
      let firstFieldTy: AstNode? = null;
      let fCur = fieldsHead;
      while (fCur != null) {
        let fTy = fCur.typeNode;
        if (firstFieldTy == null) firstFieldTy = fTy;
        let fieldName = makeVariantFieldName(tagVal, fIdx);
        let paramName = makeVariantParamName(fIdx);

        // Add typed field `_v<tag>_<idx>: T` to the value struct
        let sf = newNode(NodeKind.Field, fCur.line, fCur.col);
        sf.namePtr = fieldName.data as usize;
        sf.nameLen = fieldName.len as i32;
        sf.typeNode = fTy;
        appendChild(en, sf);

        // Add parameter `_p<idx>: T` to constructor function
        let prmNode = newNode(NodeKind.Param, fCur.line, fCur.col);
        prmNode.namePtr = paramName.data as usize;
        prmNode.nameLen = paramName.len as i32;
        prmNode.typeNode = fTy;
        appendChild(fnNode, prmNode);

        // Initialize `_v<tag>_<idx>: _p<idx>` in RecordLit
        let pVal = newNode(NodeKind.Prop, fCur.line, fCur.col);
        pVal.namePtr = fieldName.data as usize;
        pVal.nameLen = fieldName.len as i32;
        let argId = newNode(NodeKind.Ident, fCur.line, fCur.col);
        argId.namePtr = paramName.data as usize;
        argId.nameLen = paramName.len as i32;
        pVal.right = argId;
        appendChild(recNode, pVal);

        fIdx += 1;
        fCur = fCur.next;
      }

      let ev = EnumVariantInfo {
        namePtr: ch.namePtr,
        nameLen: ch.nameLen,
        enumNamePtr: en.namePtr,
        enumNameLen: en.nameLen,
        tag: tagVal,
        hasPayload: 1 if fIdx > 0 else 0,
        isTaggedEnum: 1,
        payloadCount: fIdx,
        payloadFields: fieldsHead,
        payloadTypeNode: firstFieldTy,
        next: this.firstEnumVar,
      };
      this.firstEnumVar = ev;

      let blkNode = newNode(NodeKind.Block, ch.line, ch.col);
      let retStmt = newNode(NodeKind.Return, ch.line, ch.col);
      retStmt.left = recNode;
      appendChild(blkNode, retStmt);
      fnNode.right = blkNode;
      appendChild(this.prog, fnNode);

      ch = nextV;
    }
    setElabEnumVars(this.firstEnumVar);
    synthesizeTaggedEnumDerives(this.prog, en, this.firstEnumVar);
  }
}

function mmioMakeSetName(fieldName: String): String {
  let fLen = fieldName.len as i32;
  let total = 3 + fLen;
  let buf = alloc(total + 1);
  unsafe { (buf as u8*)[0] = 's' as u8;
  (buf as u8*)[1] = 'e' as u8;
  (buf as u8*)[2] = 't' as u8; }
  copyBytes(buf + 3, fieldName.data as usize, fLen as usize);
  unsafe { (buf as u8*)[total] = 0 as u8;
  return String.fromBytes(buf as u8*, total as isize); }
}

function mmioMakeThisMember(fieldName: String, line: i32, col: i32): AstNode {
  let m = newNode(NodeKind.Member, line, col);
  m.left = makeIdent("this" as usize, 4, line, col);
  m.setNameView(fieldName);
  return m;
}

function mmioMakeThisCall(methodName: String, arg: AstNode?, line: i32, col: i32): AstNode {
  let call = newNode(NodeKind.Call, line, col);
  call.left = mmioMakeThisMember(methodName, line, col);
  if (arg != null) appendChild(call, arg);
  return call;
}

function mmioCloneType(ty: AstNode?, line: i32, col: i32): AstNode {
  if (ty == null) return makeType("u32" as usize, 3, line, col);
  let cloned = cloneAstSubstIdent(ty, 0, 0, 0, 0);
  if (cloned != null) return cloned;
  return makeType(ty.namePtr, ty.nameLen, line, col);
}

export function lowerMmioDecl(prog: AstNode, mn: AstNode): void {
  let ln = mn.line;
  let cl = mn.col;
  let exportFlag = mn.op & DECL_FLAG_EXPORT;
  let hasBase = mn.intVal != 0;
  let baseAddr = mn.intVal64;
  let regHead = mn.firstChild;
  let devName = mn.nameView();

  let svUsize = String.fromCString("usize" as usize);
  let svU8 = String.fromCString("u8" as usize);
  let svI8 = String.fromCString("i8" as usize);
  let svU16 = String.fromCString("u16" as usize);
  let svI16 = String.fromCString("i16" as usize);
  let svU32 = String.fromCString("u32" as usize);
  let svU64 = String.fromCString("u64" as usize);
  let svI64 = String.fromCString("i64" as usize);
  let svVoid = String.fromCString("void" as usize);
  let svBase = String.fromCString("base" as usize);
  let svAddr = String.fromCString("addr" as usize);
  let svRead = String.fromCString("read" as usize);
  let svWrite = String.fromCString("write" as usize);

  // Convert NodeKind.Mmio in-place into `struct <Dev> { base: usize; ... }`
  mn.kind = NodeKind.Struct;
  mn.op = exportFlag;
  mn.intVal = 0;
  mn.intVal64 = 0;
  mn.firstChild = null;

  let baseField = newNode(NodeKind.Field, ln, cl);
  baseField.setNameView(svBase);
  baseField.typeNode = makeTypeView(svUsize, ln, cl);
  appendChild(mn, baseField);

  // static at(base: usize): <Dev> { return <Dev> { base: base }; }
  let atFn = newNode(NodeKind.Fn, ln, cl);
  atFn.namePtr = "at" as usize;
  atFn.nameLen = 2;
  atFn.op = exportFlag | DECL_FLAG_STATIC;
  atFn.extra = makeTypeView(devName, ln, cl);
  let atParam = newNode(NodeKind.Param, ln, cl);
  atParam.setNameView(svBase);
  atParam.typeNode = makeTypeView(svUsize, ln, cl);
  appendChild(atFn, atParam);
  let atRec = newNode(NodeKind.RecordLit, ln, cl);
  atRec.left = makeIdent(devName.data as usize, devName.len as i32, ln, cl);
  let atProp = newNode(NodeKind.Prop, ln, cl);
  atProp.setNameView(svBase);
  atProp.right = makeIdent("base" as usize, 4, ln, cl);
  appendChild(atRec, atProp);
  let atRet = newNode(NodeKind.Return, ln, cl);
  atRet.left = atRec;
  let atBlk = newNode(NodeKind.Block, ln, cl);
  appendChild(atBlk, atRet);
  atFn.right = atBlk;
  appendChild(mn, atFn);

  if (hasBase) {
    // static defaultBase(): usize { return <baseAddr> as usize; }
    let dbFn = newNode(NodeKind.Fn, ln, cl);
    dbFn.namePtr = "defaultBase" as usize;
    dbFn.nameLen = 11;
    dbFn.op = exportFlag | DECL_FLAG_STATIC;
    dbFn.extra = makeTypeView(svUsize, ln, cl);
    let dbRet = newNode(NodeKind.Return, ln, cl);
    dbRet.left = mmioMakeCastInt(baseAddr as i32, baseAddr, svUsize, ln, cl);
    let dbBlk = newNode(NodeKind.Block, ln, cl);
    appendChild(dbBlk, dbRet);
    dbFn.right = dbBlk;
    appendChild(mn, dbFn);

    // static default(): <Dev> { return <Dev> { base: <baseAddr> as usize }; }
    let defFn = newNode(NodeKind.Fn, ln, cl);
    defFn.namePtr = "default" as usize;
    defFn.nameLen = 7;
    defFn.op = exportFlag | DECL_FLAG_STATIC;
    defFn.extra = makeTypeView(devName, ln, cl);
    let defRec = newNode(NodeKind.RecordLit, ln, cl);
    defRec.left = makeIdent(devName.data as usize, devName.len as i32, ln, cl);
    let defProp = newNode(NodeKind.Prop, ln, cl);
    defProp.setNameView(svBase);
    defProp.right = mmioMakeCastInt(baseAddr as i32, baseAddr, svUsize, ln, cl);
    appendChild(defRec, defProp);
    let defRet = newNode(NodeKind.Return, ln, cl);
    defRet.left = defRec;
    let defBlk = newNode(NodeKind.Block, ln, cl);
    appendChild(defBlk, defRet);
    defFn.right = defBlk;
    appendChild(mn, defFn);

    // static instance(): <Dev> { return <Dev> { base: <baseAddr> as usize }; }
    let instFn = newNode(NodeKind.Fn, ln, cl);
    instFn.namePtr = "instance" as usize;
    instFn.nameLen = 8;
    instFn.op = exportFlag | DECL_FLAG_STATIC;
    instFn.extra = makeTypeView(devName, ln, cl);
    let instRec = newNode(NodeKind.RecordLit, ln, cl);
    instRec.left = makeIdent(devName.data as usize, devName.len as i32, ln, cl);
    let instProp = newNode(NodeKind.Prop, ln, cl);
    instProp.setNameView(svBase);
    instProp.right = mmioMakeCastInt(baseAddr as i32, baseAddr, svUsize, ln, cl);
    appendChild(instRec, instProp);
    let instRet = newNode(NodeKind.Return, ln, cl);
    instRet.left = instRec;
    let instBlk = newNode(NodeKind.Block, ln, cl);
    appendChild(instBlk, instRet);
    instFn.right = instBlk;
    appendChild(mn, instFn);
  }

  let reg = regHead;
  while (reg != null) {
    let nextReg = reg.next;
    let rLn = reg.line;
    let rCl = reg.col;
    let regName = reg.nameView();
    let regStructName = joinMethodName(devName, regName);
    let regTy = reg.typeNode;
    let regOff = reg.intVal;
    let regAcc = reg.op; // 0 = rw, 1 = ro, 2 = wo
    let isReg64 = regTy != null && (regTy.hasName(svU64) || regTy.hasName(svI64));
    let regBits = 32;
    if (regTy != null) {
      if (regTy.hasName(svU8) || regTy.hasName(svI8)) regBits = 8;
      else if (regTy.hasName(svU16) || regTy.hasName(svI16)) regBits = 16;
      else if (isReg64) regBits = 64;
    }
    let workTyName = svU64 if isReg64 else svU32;

    // On <Dev>: <REG>(): <Dev>_<REG> { return <Dev>_<REG> { addr: this.base + (<off> as usize) }; }
    let accFn = newNode(NodeKind.Fn, rLn, rCl);
    accFn.setNameView(regName);
    accFn.op = exportFlag;
    accFn.extra = makeTypeView(regStructName, rLn, rCl);
    let accRec = newNode(NodeKind.RecordLit, rLn, rCl);
    accRec.left = makeIdent(regStructName.data as usize, regStructName.len as i32, rLn, rCl);
    let accProp = newNode(NodeKind.Prop, rLn, rCl);
    accProp.setNameView(svAddr);
    let baseExpr = mmioMakeThisMember(svBase, rLn, rCl);
    if (regOff != 0) {
      accProp.right = mmioMakeBin(TK_PLUS, baseExpr, mmioMakeCastInt(regOff, regOff as i64, svUsize, rLn, rCl), rLn, rCl);
    } else {
      accProp.right = baseExpr;
    }
    appendChild(accRec, accProp);
    let accRet = newNode(NodeKind.Return, rLn, rCl);
    accRet.left = accRec;
    let accBlk = newNode(NodeKind.Block, rLn, rCl);
    appendChild(accBlk, accRet);
    accFn.right = accBlk;
    appendChild(mn, accFn);

    // Lightweight value struct `<Dev>_<REG> { addr: usize }`
    let regStruct = newNode(NodeKind.Struct, rLn, rCl);
    regStruct.setNameView(regStructName);
    regStruct.op = exportFlag;
    let addrField = newNode(NodeKind.Field, rLn, rCl);
    addrField.setNameView(svAddr);
    addrField.typeNode = makeTypeView(svUsize, rLn, rCl);
    appendChild(regStruct, addrField);

    // read(): T  (only on rw / ro)
    if (regAcc == 0 || regAcc == 1) {
      let rdFn = newNode(NodeKind.Fn, rLn, rCl);
      rdFn.setNameView(svRead);
      rdFn.op = exportFlag;
      rdFn.extra = mmioCloneType(regTy, rLn, rCl);
      let vlCall = newNode(NodeKind.Call, rLn, rCl);
      vlCall.left = makeIdent("volatileLoad" as usize, 12, rLn, rCl);
      vlCall.extra = mmioCloneType(regTy, rLn, rCl);
      appendChild(vlCall, mmioMakeThisMember(svAddr, rLn, rCl));
      let rdRet = newNode(NodeKind.Return, rLn, rCl);
      rdRet.left = vlCall;
      let rdBlk = newNode(NodeKind.Block, rLn, rCl);
      appendChild(rdBlk, rdRet);
      rdFn.right = rdBlk;
      appendChild(regStruct, rdFn);
    }

    // write(v: T): void  (only on rw / wo)
    if (regAcc == 0 || regAcc == 2) {
      let wrFn = newNode(NodeKind.Fn, rLn, rCl);
      wrFn.setNameView(svWrite);
      wrFn.op = exportFlag;
      wrFn.extra = makeTypeView(svVoid, rLn, rCl);
      let vParam = newNode(NodeKind.Param, rLn, rCl);
      vParam.namePtr = "v" as usize;
      vParam.nameLen = 1;
      vParam.typeNode = mmioCloneType(regTy, rLn, rCl);
      appendChild(wrFn, vParam);
      let vsCall = newNode(NodeKind.Call, rLn, rCl);
      vsCall.left = makeIdent("volatileStore" as usize, 13, rLn, rCl);
      vsCall.extra = mmioCloneType(regTy, rLn, rCl);
      appendChild(vsCall, mmioMakeThisMember(svAddr, rLn, rCl));
      appendChild(vsCall, makeIdent("v" as usize, 1, rLn, rCl));
      let wrStmt = newNode(NodeKind.ExprStmt, rLn, rCl);
      wrStmt.left = vsCall;
      let wrBlk = newNode(NodeKind.Block, rLn, rCl);
      appendChild(wrBlk, wrStmt);
      wrFn.right = wrBlk;
      appendChild(regStruct, wrFn);
    }

    // Bitfield accessors
    let fld = reg.firstChild;
    while (fld != null) {
      let nextFld = fld.next;
      let fLn = fld.line;
      let fCl = fld.col;
      let fName = fld.nameView();
      let lo = fld.intVal;
      let width = fld.op;
      if (lo < 0 || width <= 0 || lo >= regBits || width > regBits - lo) {
        let mb = new ByteBuffer(128);
        mb.writeString("mmio bitfield '" as u8*);
        mb.writeView(fName);
        mb.writeString("' bit range [" as u8*);
        mb.writeDecimalI32(lo);
        if (width != 1) {
          mb.writeString(".." as u8*);
          mb.writeDecimalI32(lo + width);
        }
        mb.writeString("] exceeds register width (" as u8*);
        mb.writeDecimalI32(regBits);
        mb.writeString(" bits)" as u8*);
        diagErrorAtFileId(fld.fileId, fLn, fCl, mb.toView());
        fld = nextFld;
        continue;
      }
      let mask32 = 0;
      let invMask32 = 0;
      let mask64: i64 = 0i64;
      let invMask64: i64 = 0i64;
      if (!isReg64) {
        mask32 = -1 if width >= 32 else ((1 << width) - 1);
        invMask32 = ~(mask32 << lo);
        mask64 = (mask32 as i64) & 0xFFFFFFFFi64;
        invMask64 = (invMask32 as i64) & 0xFFFFFFFFi64;
      } else {
        mask64 = -1i64 if width >= 64 else ((1i64 << (width as i64)) - 1i64);
        invMask64 = ~(mask64 << (lo as i64));
        mask32 = mask64 as i32;
        invMask32 = invMask64 as i32;
      }

      // Getter <F>(): u32 (or u64) on rw / ro
      if (regAcc == 0 || regAcc == 1) {
        let getFn = newNode(NodeKind.Fn, fLn, fCl);
        getFn.setNameView(fName);
        getFn.op = exportFlag;
        getFn.extra = makeTypeView(workTyName, fLn, fCl);
        let rawRead = mmioMakeCastNode(mmioMakeThisCall(svRead, null, fLn, fCl), makeTypeView(workTyName, fLn, fCl), fLn, fCl);
        let shifted = rawRead;
        if (lo > 0) {
          shifted = mmioMakeBin(TK_SHR, rawRead, mmioMakeCastInt(lo, lo as i64, workTyName, fLn, fCl), fLn, fCl);
        }
        let masked = mmioMakeBin(TK_AMP, shifted, mmioMakeCastInt(mask32, mask64, workTyName, fLn, fCl), fLn, fCl);
        let getRet = newNode(NodeKind.Return, fLn, fCl);
        getRet.left = masked;
        let getBlk = newNode(NodeKind.Block, fLn, fCl);
        appendChild(getBlk, getRet);
        getFn.right = getBlk;
        appendChild(regStruct, getFn);
      }

      // Setter set<F>(v: u32): void (or u64) on rw only
      if (regAcc == 0) {
        let setFn = newNode(NodeKind.Fn, fLn, fCl);
        setFn.setNameView(mmioMakeSetName(fName));
        setFn.op = exportFlag;
        setFn.extra = makeTypeView(svVoid, fLn, fCl);
        let svParam = newNode(NodeKind.Param, fLn, fCl);
        svParam.namePtr = "v" as usize;
        svParam.nameLen = 1;
        svParam.typeNode = makeTypeView(workTyName, fLn, fCl);
        appendChild(setFn, svParam);

        let curVal = mmioMakeCastNode(mmioMakeThisCall(svRead, null, fLn, fCl), makeTypeView(workTyName, fLn, fCl), fLn, fCl);
        let cleared = mmioMakeBin(TK_AMP, curVal, mmioMakeCastInt(invMask32, invMask64, workTyName, fLn, fCl), fLn, fCl);
        let maskedV = mmioMakeBin(TK_AMP, makeIdent("v" as usize, 1, fLn, fCl), mmioMakeCastInt(mask32, mask64, workTyName, fLn, fCl), fLn, fCl);
        let placedV = maskedV;
        if (lo > 0) {
          placedV = mmioMakeBin(TK_SHL, maskedV, mmioMakeCastInt(lo, lo as i64, workTyName, fLn, fCl), fLn, fCl);
        }
        let combined = mmioMakeBin(TK_PIPE, cleared, placedV, fLn, fCl);
        let finalVal = mmioMakeCastNode(combined, mmioCloneType(regTy, fLn, fCl), fLn, fCl);
        let wrCall = mmioMakeThisCall(svWrite, finalVal, fLn, fCl);
        let setStmt = newNode(NodeKind.ExprStmt, fLn, fCl);
        setStmt.left = wrCall;
        let setBlk = newNode(NodeKind.Block, fLn, fCl);
        appendChild(setBlk, setStmt);
        setFn.right = setBlk;
        appendChild(regStruct, setFn);
      }

      fld = nextFld;
    }

    appendChild(prog, regStruct);
    hoistMethods(prog, regStruct);
    reg = nextReg;
  }

  hoistMethods(prog, mn);
}

export function elaborateStructBitfields(sn: AstNode): void {
  let exportFlag = sn.op & DECL_FLAG_EXPORT;
  let svU8 = String.fromCString("u8" as usize);
  let svI8 = String.fromCString("i8" as usize);
  let svU16 = String.fromCString("u16" as usize);
  let svI16 = String.fromCString("i16" as usize);
  let svU32 = String.fromCString("u32" as usize);
  let svI32 = String.fromCString("i32" as usize);
  let svU64 = String.fromCString("u64" as usize);
  let svI64 = String.fromCString("i64" as usize);
  let svVoid = String.fromCString("void" as usize);

  let child = sn.firstChild;
  while (child != null) {
    if (child.kind == NodeKind.Field && child.firstChild != null) {
      let hasBf = false;
      let chk: AstNode? = child.firstChild;
      while (chk != null) {
        if (chk.kind == NodeKind.MmioField) { hasBf = true; break; }
        chk = chk.next;
      }
      if (hasBf) {
        let backingTy = child.typeNode;
        let backingBits = 0;
        let is64 = false;
        if (backingTy != null) {
          if (backingTy.hasName(svU8) || backingTy.hasName(svI8)) backingBits = 8;
          else if (backingTy.hasName(svU16) || backingTy.hasName(svI16)) backingBits = 16;
          else if (backingTy.hasName(svU32) || backingTy.hasName(svI32)) backingBits = 32;
          else if (backingTy.hasName(svU64) || backingTy.hasName(svI64)) { backingBits = 64; is64 = true; }
        }
        if (backingBits == 0) {
          diagErrorAtFileId(child.fileId, child.line, child.col, "struct bitfield backing type must be an integer type (u8/i8/u16/i16/u32/i32/u64/i64)");
          child.firstChild = null;
          child = child.next;
          continue;
        }
        let workTyName = svU64 if is64 else svU32;
        let backingName = child.nameView();
        let usedMask: u64 = 0u64;
        let bf = child.firstChild;
        while (bf != null) {
          let nextBf = bf.next;
          if (bf.kind == NodeKind.MmioField) {
            let fLn = bf.line;
            let fCl = bf.col;
            let bfName = bf.nameView();
            let lo = bf.intVal;
            let width = bf.op if bf.op > 0 else 1;
            let hi = lo + width;
            if (lo < 0 || width <= 0 || hi > backingBits) {
              diagErrorAtFileId(bf.fileId, fLn, fCl, "bitfield range out of bounds");
              bf = nextBf;
              continue;
            }
            let mask64: u64 = (0xffffffffffffffff as u64) if width >= 64 else (((1 as u64) << (width as u64)) - (1 as u64));
            let mask32 = (mask64 as i32) if width < 32 else (-1);
            let shifted64: u64 = mask64 << (lo as u64);
            if ((usedMask & shifted64) != (0 as u64)) {
              diagErrorAtFileId(bf.fileId, fLn, fCl, "overlapping bitfield range");
              bf = nextBf;
              continue;
            }
            usedMask = usedMask | shifted64;
            let invMask64: i64 = (~shifted64) as i64;
            let invMask32: i32 = (invMask64 as i32);

            // Getter: <bfName>(): <BackingTy>
            let getFn = newNode(NodeKind.Fn, fLn, fCl);
            getFn.setNameView(bfName);
            getFn.op = exportFlag;
            getFn.extra = mmioCloneType(backingTy, fLn, fCl);
            let rawRead = mmioMakeCastNode(mmioMakeThisMember(backingName, fLn, fCl), makeTypeView(workTyName, fLn, fCl), fLn, fCl);
            let shiftedExpr = rawRead;
            if (lo > 0) {
              shiftedExpr = mmioMakeBin(TK_SHR, rawRead, mmioMakeCastInt(lo, lo as i64, workTyName, fLn, fCl), fLn, fCl);
            }
            let maskedExpr = mmioMakeBin(TK_AMP, shiftedExpr, mmioMakeCastInt(mask32, mask64 as i64, workTyName, fLn, fCl), fLn, fCl);
            let getRet = newNode(NodeKind.Return, fLn, fCl);
            getRet.left = mmioMakeCastNode(maskedExpr, mmioCloneType(backingTy, fLn, fCl), fLn, fCl);
            let getBlk = newNode(NodeKind.Block, fLn, fCl);
            appendChild(getBlk, getRet);
            getFn.right = getBlk;
            appendChild(sn, getFn);

            // Setter: set<bfName>(v: <BackingTy>): void
            let setFn = newNode(NodeKind.Fn, fLn, fCl);
            setFn.setNameView(mmioMakeSetName(bfName));
            setFn.op = exportFlag;
            setFn.extra = makeTypeView(svVoid, fLn, fCl);
            let svParam = newNode(NodeKind.Param, fLn, fCl);
            svParam.namePtr = "v" as usize;
            svParam.nameLen = 1;
            svParam.typeNode = mmioCloneType(backingTy, fLn, fCl);
            appendChild(setFn, svParam);

            let curVal = mmioMakeCastNode(mmioMakeThisMember(backingName, fLn, fCl), makeTypeView(workTyName, fLn, fCl), fLn, fCl);
            let cleared = mmioMakeBin(TK_AMP, curVal, mmioMakeCastInt(invMask32, invMask64, workTyName, fLn, fCl), fLn, fCl);
            let vWork = mmioMakeCastNode(makeIdent("v" as usize, 1, fLn, fCl), makeTypeView(workTyName, fLn, fCl), fLn, fCl);
            let maskedV = mmioMakeBin(TK_AMP, vWork, mmioMakeCastInt(mask32, mask64 as i64, workTyName, fLn, fCl), fLn, fCl);
            let placedV = maskedV;
            if (lo > 0) {
              placedV = mmioMakeBin(TK_SHL, maskedV, mmioMakeCastInt(lo, lo as i64, workTyName, fLn, fCl), fLn, fCl);
            }
            let combined = mmioMakeBin(TK_PIPE, cleared, placedV, fLn, fCl);
            let assignNode = newNode(NodeKind.Assign, fLn, fCl);
            assignNode.op = TK_EQ;
            assignNode.left = mmioMakeThisMember(backingName, fLn, fCl);
            assignNode.right = mmioMakeCastNode(combined, mmioCloneType(backingTy, fLn, fCl), fLn, fCl);
            let setStmt = newNode(NodeKind.ExprStmt, fLn, fCl);
            setStmt.left = assignNode;
            let setBlk = newNode(NodeKind.Block, fLn, fCl);
            appendChild(setBlk, setStmt);
            setFn.right = setBlk;
            appendChild(sn, setFn);
          }
          bf = nextBf;
        }
        child.firstChild = null;
      }
    }
    child = child.next;
  }
}

