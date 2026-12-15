// SPDX-License-Identifier: AGPL-3.0-or-later
// Precedence- and associativity-aware GLR ambiguity & deferred-node disambiguation
// Ported from packages/dsl/src/codegen/runtime/parser/loop/{loop-deferred,loop-glr,loop-tree}.ts
import { alloc, scratchAlloc } from "../stage0/arena";
import {
  CST_ERROR,
  CstNode,
  cstAddChild,
  cstChildCount,
  cstNewNode,
  cstNodePtr,
} from "./linear-cst";

export const ASSOC_NONE: i32 = 0;
export const ASSOC_LEFT: i32 = 1;
export const ASSOC_RIGHT: i32 = 2;
export const ASSOC_NONASSOC: i32 = 3;

export const DEFERRED_TAG: i32 = -2147483648; // 0x80000000
export const DEFERRED_INDEX_MASK: i32 = 0x7fffffff;
export const DEF_FLAG_FRAGILE: i32 = 0x100;

export struct GlrPrecRule {
  ruleId: i32;
  prec: i32;
  assoc: i32;
  isFragile: i32;
}

export struct GlrPrecTable {
  entriesPtr: usize;
  count: i32;
  cap: i32;
}

export struct GlrDeferredDesc {
  prod: i32;
  bottomState: i32;
  flags: i32;
  lookahead: i32;
  childOff: i32;
  childCount: i32;
  matPtr: i32;
  refCount: i32;
}

export struct GlrDeferredPool {
  descsPtr: usize;
  descCount: i32;
  descCap: i32;
  childrenPtr: usize;
  childTop: i32;
  childCap: i32;
}

// Structural view matching GlrStack in glr-recovery.ms to avoid cyclic imports.
export struct GlrStackHeader {
  statesPtr: usize;
  nodesPtr: usize;
  depth: i32;
  cap: i32;
  next: usize;
  reduceCount: i32;
}

let activePrecTblPtr: usize = 0;

export function glrSetActivePrecTable(precTblPtr: usize): void {
  activePrecTblPtr = precTblPtr;
}

export function glrActivePrecTable(): usize {
  return activePrecTblPtr;
}

export function glrPrecTableNew(cap: i32): usize {
  let c: i32 = cap > 8 ? cap : 32;
  let tPtr: usize = alloc(sizeof(GlrPrecTable));
  let t: GlrPrecTable = changetype<GlrPrecTable>(tPtr);
  t.entriesPtr = alloc(c * sizeof(GlrPrecRule));
  t.count = 0;
  t.cap = c;
  return tPtr;
}

@unsafe
export function glrPrecSet(
  precTblPtr: usize,
  ruleId: i32,
  prec: i32,
  assoc: i32,
  isFragile: i32
): void {
  if (precTblPtr == 0) return;
  let t: GlrPrecTable = changetype<GlrPrecTable>(precTblPtr);
  for (let i: i32 = 0; i < t.count; i++) {
    let r: GlrPrecRule = changetype<GlrPrecRule>(
      t.entriesPtr + ((i * sizeof(GlrPrecRule)) as usize)
    );
    if (r.ruleId == ruleId) {
      r.prec = prec;
      r.assoc = assoc;
      r.isFragile = isFragile != 0 ? 1 : 0;
      return;
    }
  }
  if (t.count >= t.cap) {
    let nc: i32 = t.cap * 2;
    let np: usize = alloc(nc * sizeof(GlrPrecRule));
    let totalBytes: i32 = t.count * sizeof(GlrPrecRule);
    for (let i: i32 = 0; i < totalBytes; i++) {
      store<u8>(np + (i as usize), load<u8>(t.entriesPtr + (i as usize)));
    }
    t.entriesPtr = np;
    t.cap = nc;
  }
  let rNew: GlrPrecRule = changetype<GlrPrecRule>(
    t.entriesPtr + ((t.count * sizeof(GlrPrecRule)) as usize)
  );
  rNew.ruleId = ruleId;
  rNew.prec = prec;
  rNew.assoc = assoc;
  rNew.isFragile = isFragile != 0 ? 1 : 0;
  t.count += 1;
}

@unsafe
function findPrecRule(precTblPtr: usize, ruleId: i32): usize {
  if (precTblPtr == 0) return 0;
  let t: GlrPrecTable = changetype<GlrPrecTable>(precTblPtr);
  for (let i: i32 = 0; i < t.count; i++) {
    let rp: usize = t.entriesPtr + ((i * sizeof(GlrPrecRule)) as usize);
    if (changetype<GlrPrecRule>(rp).ruleId == ruleId) return rp;
  }
  return 0;
}

@unsafe
export function glrPrecLookup(precTblPtr: usize, ruleId: i32): i32 {
  let rp: usize = findPrecRule(precTblPtr, ruleId);
  if (rp == 0) return 0;
  return changetype<GlrPrecRule>(rp).prec;
}

@unsafe
export function glrAssocLookup(precTblPtr: usize, ruleId: i32): i32 {
  let rp: usize = findPrecRule(precTblPtr, ruleId);
  if (rp == 0) return ASSOC_NONE;
  return changetype<GlrPrecRule>(rp).assoc;
}

// Returns < 0 if ruleA is preferred, > 0 if ruleB is preferred, 0 if tied.
@unsafe
export function glrPickByPrec(precTblPtr: usize, ruleA: i32, ruleB: i32): i32 {
  if (ruleA == ruleB) return 0;
  let rpA: usize = findPrecRule(precTblPtr, ruleA);
  let rpB: usize = findPrecRule(precTblPtr, ruleB);
  if (rpA == 0 || rpB == 0) return 0;
  let precA: i32 = changetype<GlrPrecRule>(rpA).prec;
  let precB: i32 = changetype<GlrPrecRule>(rpB).prec;
  if (precA != precB) return precA > precB ? -1 : 1;

  let fragA: i32 = rpA != 0 ? changetype<GlrPrecRule>(rpA).isFragile : 0;
  let fragB: i32 = rpB != 0 ? changetype<GlrPrecRule>(rpB).isFragile : 0;
  if (fragA != fragB) return fragA < fragB ? -1 : 1;

  let assocA: i32 = rpA != 0 ? changetype<GlrPrecRule>(rpA).assoc : ASSOC_NONE;
  let assocB: i32 = rpB != 0 ? changetype<GlrPrecRule>(rpB).assoc : ASSOC_NONE;
  if (assocA == ASSOC_LEFT && assocB != ASSOC_LEFT) return -1;
  if (assocB == ASSOC_LEFT && assocA != ASSOC_LEFT) return 1;
  if (assocA == ASSOC_RIGHT && assocB != ASSOC_RIGHT) return 1;
  if (assocB == ASSOC_RIGHT && assocA != ASSOC_RIGHT) return -1;
  return 0;
}

@unsafe
function countSubtreeErrors(arenaPtr: usize, rootId: i32, maxVisit: i32): i32 {
  if (arenaPtr == 0 || rootId < 0) return 0;
  let stack: ptr<i32> = scratchAlloc(maxVisit * 4) as ptr<i32>;
  let sp: i32 = 0;
  stack[sp] = rootId;
  sp += 1;
  let errs: i32 = 0;
  let visited: i32 = 0;
  while (sp > 0 && visited < maxVisit) {
    sp -= 1;
    visited += 1;
    let nid: i32 = stack[sp];
    let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nid));
    if (n.kind == CST_ERROR) errs += 1;
    let c: i32 = n.firstChild;
    while (c >= 0 && sp < maxVisit) {
      stack[sp] = c;
      sp += 1;
      c = changetype<CstNode>(cstNodePtr(arenaPtr, c)).nextSibling;
    }
  }
  return errs;
}

@unsafe
export function glrIsPreferredSubtree(
  arenaPtr: usize,
  nodeA: i32,
  nodeB: i32,
  reduceCountA: i32,
  reduceCountB: i32,
  precTblPtr: usize
): bool {
  if (nodeA >= 0 && nodeB < 0) return true;
  if (nodeA < 0 && nodeB >= 0) return false;

  if (arenaPtr != 0 && nodeA >= 0 && nodeB >= 0) {
    let nA: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeA));
    let nB: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeB));

    let isErrA: bool = nA.kind == CST_ERROR;
    let isErrB: bool = nB.kind == CST_ERROR;
    if (isErrA != isErrB) return !isErrA;

    let errsA: i32 = countSubtreeErrors(arenaPtr, nodeA, 256);
    let errsB: i32 = countSubtreeErrors(arenaPtr, nodeB, 256);
    if (errsA != errsB) return errsA < errsB;

    if (precTblPtr != 0) {
      let cmp: i32 = glrPickByPrec(precTblPtr, nA.kind, nB.kind);
      if (cmp != 0) return cmp < 0;
    }

    if (reduceCountA != reduceCountB) return reduceCountA < reduceCountB;

    let chA: i32 = cstChildCount(arenaPtr, nodeA);
    let chB: i32 = cstChildCount(arenaPtr, nodeB);
    if (chA != chB) return chA < chB;

    let spanA: i32 = nA.end - nA.start;
    let spanB: i32 = nB.end - nB.start;
    if (spanA != spanB) return spanA > spanB;
  }

  return reduceCountA < reduceCountB;
}

@unsafe
export function glrResolveAmbiguity(
  arenaPtr: usize,
  candA: i32,
  candB: i32,
  precTblPtr: usize
): i32 {
  if (candA < 0) return candB;
  if (candB < 0) return candA;
  if (glrIsPreferredSubtree(arenaPtr, candA, candB, 0, 0, precTblPtr)) {
    return candA;
  }
  return candB;
}

@unsafe
function stackTopNode(sPtr: usize): i32 {
  let s: GlrStackHeader = changetype<GlrStackHeader>(sPtr);
  if (s.depth <= 0) return -1;
  return load<i32>(s.nodesPtr + (((s.depth - 1) * 4) as usize));
}

@unsafe
export function glrPruneStacksByPrec(
  arenaPtr: usize,
  headPtr: usize,
  maxStacks: i32,
  precTblPtr: usize
): usize {
  if (headPtr == 0 || maxStacks <= 0) return headPtr;
  let total: i32 = 0;
  let cur: usize = headPtr;
  while (cur != 0) {
    total += 1;
    cur = changetype<GlrStackHeader>(cur).next;
  }
  if (total <= maxStacks) return headPtr;

  let arr: ptr<usize> = scratchAlloc(total * 4) as ptr<usize>;
  cur = headPtr;
  let idx: i32 = 0;
  while (cur != 0) {
    let nxt: usize = changetype<GlrStackHeader>(cur).next;
    changetype<GlrStackHeader>(cur).next = 0;
    arr[idx] = cur;
    idx += 1;
    cur = nxt;
  }

  // Selection-rank top `maxStacks` preferred stacks in place.
  for (let i: i32 = 0; i < maxStacks; i++) {
    let bestIdx: i32 = i;
    for (let j: i32 = i + 1; j < total; j++) {
      let sBest: GlrStackHeader = changetype<GlrStackHeader>(arr[bestIdx]);
      let sCand: GlrStackHeader = changetype<GlrStackHeader>(arr[j]);
      let nBest: i32 = stackTopNode(arr[bestIdx]);
      let nCand: i32 = stackTopNode(arr[j]);
      if (glrIsPreferredSubtree(arenaPtr, nCand, nBest, sCand.reduceCount, sBest.reduceCount, precTblPtr)) {
        bestIdx = j;
      }
    }
    if (bestIdx != i) {
      let tmp: usize = arr[i];
      arr[i] = arr[bestIdx];
      arr[bestIdx] = tmp;
    }
  }

  let outHead: usize = 0;
  let i: i32 = maxStacks - 1;
  while (i >= 0) {
    let sp: usize = arr[i];
    changetype<GlrStackHeader>(sp).next = outHead;
    outHead = sp;
    i -= 1;
  }
  return outHead;
}

export function glrDeferredPoolNew(descCap: i32, childCap: i32): usize {
  let dc: i32 = descCap > 16 ? descCap : 256;
  let cc: i32 = childCap > 32 ? childCap : 1024;
  let pPtr: usize = scratchAlloc(sizeof(GlrDeferredPool));
  let p: GlrDeferredPool = changetype<GlrDeferredPool>(pPtr);
  p.descsPtr = scratchAlloc(dc * sizeof(GlrDeferredDesc));
  p.descCount = 0;
  p.descCap = dc;
  p.childrenPtr = scratchAlloc(cc * 4);
  p.childTop = 0;
  p.childCap = cc;
  return pPtr;
}

@inline
export function glrDeferredIsDeferred(ref: i32): bool {
  return (ref & DEFERRED_TAG) != 0;
}

@unsafe
export function glrDeferredAlloc(
  poolPtr: usize,
  prod: i32,
  bottomState: i32,
  isFragile: i32,
  lookahead: i32,
  childIdsPtr: usize,
  childCount: i32
): i32 {
  if (poolPtr == 0) return 0;
  let p: GlrDeferredPool = changetype<GlrDeferredPool>(poolPtr);
  let cnt: i32 = childCount > 0 ? childCount : 0;
  if (p.descCount >= p.descCap || p.childTop + cnt > p.childCap) return 0;

  let idx: i32 = p.descCount;
  p.descCount += 1;
  let off: i32 = p.childTop;
  p.childTop += cnt;

  let d: GlrDeferredDesc = changetype<GlrDeferredDesc>(
    p.descsPtr + ((idx * sizeof(GlrDeferredDesc)) as usize)
  );
  d.prod = prod;
  d.bottomState = bottomState;
  d.flags = isFragile != 0 ? DEF_FLAG_FRAGILE : 0;
  d.lookahead = lookahead;
  d.childOff = off;
  d.childCount = cnt;
  d.matPtr = -1;
  d.refCount = 0;

  for (let k: i32 = 0; k < cnt; k++) {
    let ch: i32 = load<i32>(childIdsPtr + ((k * 4) as usize));
    store<i32>(p.childrenPtr + (((off + k) * 4) as usize), ch);
    if (glrDeferredIsDeferred(ch)) {
      let cIdx: i32 = ch & DEFERRED_INDEX_MASK;
      if (cIdx < p.descCount) {
        let cd: GlrDeferredDesc = changetype<GlrDeferredDesc>(
          p.descsPtr + ((cIdx * sizeof(GlrDeferredDesc)) as usize)
        );
        cd.refCount += 1;
      }
    }
  }
  return DEFERRED_TAG | idx;
}

@unsafe
export function glrDeferredMarkFragile(poolPtr: usize, ref: i32): void {
  if (poolPtr == 0 || !glrDeferredIsDeferred(ref)) return;
  let p: GlrDeferredPool = changetype<GlrDeferredPool>(poolPtr);
  let idx: i32 = ref & DEFERRED_INDEX_MASK;
  if (idx < 0 || idx >= p.descCount) return;
  let d: GlrDeferredDesc = changetype<GlrDeferredDesc>(
    p.descsPtr + ((idx * sizeof(GlrDeferredDesc)) as usize)
  );
  d.flags = d.flags | DEF_FLAG_FRAGILE;
}

@unsafe
export function glrDeferredMaterialize(
  poolPtr: usize,
  arenaPtr: usize,
  ref: i32,
  ruleKindPtr: usize
): i32 {
  if (!glrDeferredIsDeferred(ref)) return ref;
  if (poolPtr == 0 || arenaPtr == 0) return -1;
  let p: GlrDeferredPool = changetype<GlrDeferredPool>(poolPtr);
  let idx: i32 = ref & DEFERRED_INDEX_MASK;
  if (idx < 0 || idx >= p.descCount) return -1;

  let d: GlrDeferredDesc = changetype<GlrDeferredDesc>(
    p.descsPtr + ((idx * sizeof(GlrDeferredDesc)) as usize)
  );
  if (d.matPtr >= 0) return d.matPtr;

  let rkind: i32 = ruleKindPtr != 0 ? load<i32>(ruleKindPtr + ((d.prod * 4) as usize)) : d.prod;
  let nodeId: i32 = cstNewNode(arenaPtr, rkind, -1, -1);
  d.matPtr = nodeId;

  for (let k: i32 = 0; k < d.childCount; k++) {
    let chRef: i32 = load<i32>(p.childrenPtr + (((d.childOff + k) * 4) as usize));
    let chId: i32 = glrDeferredMaterialize(poolPtr, arenaPtr, chRef, ruleKindPtr);
    if (chId >= 0) cstAddChild(arenaPtr, nodeId, chId);
  }
  return nodeId;
}
