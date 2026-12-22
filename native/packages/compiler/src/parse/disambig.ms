// SPDX-License-Identifier: AGPL-3.0-or-later
// Precedence- and associativity-aware GLR ambiguity & deferred-node disambiguation
// Ported from packages/dsl/src/codegen/runtime/parser/loop/{loop-deferred,loop-glr,loop-tree}.ts
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { CST_ERROR, CstArena, CstNode, cstNodeKind } from "./cst";

export enum Associativity {
  None = 0,
  Left = 1,
  Right = 2,
  NonAssoc = 3,
}

export const PREC_FLAG_FRAGILE: i32 = 1;
export const PREC_FLAG_PASSTHROUGH: i32 = 2;

struct GlrPrecedenceRule {
  ruleId: i32;
  prec: i32;
  assoc: i32;
  isFragile: i32;
}

class GlrPrecedenceTable {
  entriesPtr: usize;
  count: i32;
  cap: i32;
}

// Structural view matching GlrStack in recovery.ms to avoid cyclic imports.
class GlrStackHeader {
  statesPtr: usize;
  nodesPtr: usize;
  depth: i32;
  cap: i32;
  next: GlrStackHeader?;
  reduceCount: i32;
}

let activePrecTblPtr: usize = 0;

export function glrActivePrecTable(): usize {
  return activePrecTblPtr;
}

export function glrSetActivePrecTable(precTblPtr: usize): void {
  activePrecTblPtr = precTblPtr;
}

export function glrNewPrecTable(cap: i32): usize {
  let c = cap if cap > 0 else 1;
  let tbl = GlrPrecedenceTable {
    entriesPtr: alloc(c * sizeof(GlrPrecedenceRule)),
    count: 0,
    cap: c,
  };
  return tbl as usize;
}

export function glrAddPrecRule(
  precTblPtr: usize,
  ruleId: i32,
  prec: i32,
  assoc: i32,
  isFragile: i32
): void {
  if (precTblPtr == 0) return;
  unsafe { let t = precTblPtr as GlrPrecedenceTable;
  if (t.count >= t.cap) return;
  let rp = (t.entriesPtr + ((t.count * sizeof(GlrPrecedenceRule)) as usize)) as GlrPrecedenceRule;
  rp.ruleId = ruleId;
  rp.prec = prec;
  rp.assoc = assoc;
  rp.isFragile = isFragile;
  t.count += 1; }
}

function findPrecRule(precTblPtr: usize, ruleId: i32): usize {
  if (precTblPtr == 0) return 0;
  unsafe { let t = precTblPtr as GlrPrecedenceTable;
  for (let i = 0; i < t.count; i++) {
    let rp = t.entriesPtr + ((i * sizeof(GlrPrecedenceRule)) as usize);
    if ((rp as GlrPrecedenceRule).ruleId == ruleId) return rp;
  } }
  return 0;
}

// Returns < 0 if ruleA is preferred, > 0 if ruleB is preferred, 0 if tied.
function glrPickByPrec(precTblPtr: usize, ruleA: i32, ruleB: i32): i32 {
  if (ruleA == ruleB) return 0;
  let rpA = findPrecRule(precTblPtr, ruleA);
  let rpB = findPrecRule(precTblPtr, ruleB);
  if (rpA == 0 || rpB == 0) return 0;
  unsafe { let precA = (rpA as GlrPrecedenceRule).prec;
  let precB = (rpB as GlrPrecedenceRule).prec;
  if (precA != precB) return -1 if precA > precB else 1;

  let fragA = ((rpA as GlrPrecedenceRule).isFragile & PREC_FLAG_FRAGILE) if rpA != 0 else 0;
  let fragB = ((rpB as GlrPrecedenceRule).isFragile & PREC_FLAG_FRAGILE) if rpB != 0 else 0;
  if (fragA != fragB) return -1 if fragA < fragB else 1;

  let assocA = (rpA as GlrPrecedenceRule).assoc if rpA != 0 else Associativity.None;
  let assocB = (rpB as GlrPrecedenceRule).assoc if rpB != 0 else Associativity.None;
  if (assocA == Associativity.Left && assocB != Associativity.Left) return -1;
  if (assocB == Associativity.Left && assocA != Associativity.Left) return 1;
  if (assocA == Associativity.Right && assocB != Associativity.Right) return 1;
  if (assocB == Associativity.Right && assocA != Associativity.Right) return -1; }
  return 0;
}

let gErrCountStack: i32* = 0 as i32*;
let gErrCountStackCap: i32 = 0;

let gDynScoreOut: i32 = 0;

function scoreSubtree(arena: CstArena, rootId: i32, precTblPtr: usize, maxVisit: i32): i32 {
  gDynScoreOut = 0;
  if ((arena as usize) == 0 || rootId < 0) return 0;
  if (gErrCountStackCap < maxVisit) {
    unsafe { gErrCountStack = alloc((maxVisit as usize) * 4) as i32*; }
    gErrCountStackCap = maxVisit;
  }
  let stack = gErrCountStack;
  let sp = 0;
  unsafe { stack[sp] = rootId; }
  sp += 1;
  let errs = 0;
  let dynScore = 0;
  let visited = 0;
  while (sp > 0 && visited < maxVisit) {
    sp -= 1;
    visited += 1;
    unsafe { let nid = stack[sp];
    let n = arena.nodePtr(nid) as CstNode;
    let nk = cstNodeKind(n);
    if (nk == CST_ERROR) errs += 1;
    if (precTblPtr != 0) {
      let rp = findPrecRule(precTblPtr, nk);
      if (rp != 0 && (rp as GlrPrecedenceRule).assoc == Associativity.None) {
        dynScore += (rp as GlrPrecedenceRule).prec;
      }
    }
    let c = n.firstChild;
    while (c >= 0 && sp < maxVisit) {
      stack[sp] = c;
      sp += 1;
      c = (arena.nodePtr(c) as CstNode).nextSibling;
    } }
  }
  gDynScoreOut = dynScore;
  return errs;
}

export function glrIsPreferredSubtree(
  arena: CstArena,
  nodeA: i32,
  nodeB: i32,
  reduceCountA: i32,
  reduceCountB: i32,
  precTblPtr: usize
): bool {
  if (nodeA >= 0 && nodeB < 0) return true;
  if (nodeA < 0 && nodeB >= 0) return false;

  if ((arena as usize) != 0 && nodeA >= 0 && nodeB >= 0) {
    unsafe { let nA = arena.nodePtr(nodeA) as CstNode;
    let nB = arena.nodePtr(nodeB) as CstNode;

    let isErrA = cstNodeKind(nA) == CST_ERROR;
    let isErrB = cstNodeKind(nB) == CST_ERROR;
    if (isErrA != isErrB) return !isErrA;

    let errsA = scoreSubtree(arena, nodeA, precTblPtr, 256);
    let dynA = gDynScoreOut;
    let errsB = scoreSubtree(arena, nodeB, precTblPtr, 256);
    let dynB = gDynScoreOut;
    if (errsA != errsB) return errsA < errsB;

    if (dynA != dynB) return dynA > dynB;

    if (precTblPtr != 0) {
      let cmp = glrPickByPrec(precTblPtr, nA.kind, nB.kind);
      if (cmp != 0) return cmp < 0;
    }

    if (reduceCountA != reduceCountB) return reduceCountA < reduceCountB;

    let chA = arena.childCount(nodeA);
    let chB = arena.childCount(nodeB);
    if (chA != chB) return chA < chB;

    let spanA = nA.byteLen;
    let spanB = nB.byteLen;
    if (spanA != spanB) return spanA > spanB; }
  }

  return reduceCountA < reduceCountB;
}

function stackTopNode(s: GlrStackHeader): i32 {
  if (s.depth <= 0) return -1;
  unsafe { return (s.nodesPtr as i32*)[s.depth - 1]; }
}

@alloc(ManualScratch)
function glrPruneStacksByPrecNodes(
  arena: CstArena,
  head: GlrStackHeader?,
  maxStacks: i32,
  precTblPtr: usize
): GlrStackHeader? {
  if (head == null || maxStacks <= 0) return head;
  let total = 0;
  let cur: GlrStackHeader? = head;
  while (cur != null) {
    total += 1;
    cur = cur.next;
  }
  if (total <= maxStacks) return head;

  let scMark = scratchMark();
  unsafe { let arr = scratchAlloc((total as usize) * 8) as usize*;
  cur = head;
  let idx = 0;
  while (cur != null) {
    let nxt = cur.next;
    cur.next = null;
    arr[idx] = cur as usize;
    idx += 1;
    cur = nxt;
  }

  // Selection-rank top `maxStacks` preferred stacks in place.
  for (let i = 0; i < maxStacks; i++) {
    let bestIdx = i;
    for (let j = i + 1; j < total; j++) {
      let sBest = arr[bestIdx] as GlrStackHeader;
      let sCand = arr[j] as GlrStackHeader;
      let nBest = stackTopNode(sBest);
      let nCand = stackTopNode(sCand);
      if (glrIsPreferredSubtree(arena, nCand, nBest, sCand.reduceCount, sBest.reduceCount, precTblPtr)) {
        bestIdx = j;
      }
    }
    if (bestIdx != i) {
      let tmp = arr[i];
      arr[i] = arr[bestIdx];
      arr[bestIdx] = tmp;
    }
  }

  let outHead: GlrStackHeader? = null;
  let i = maxStacks - 1;
  while (i >= 0) {
    let sp = arr[i] as GlrStackHeader;
    sp.next = outHead;
    outHead = sp;
    i -= 1;
  }
  scratchReset(scMark);
  return outHead; }
}

// Keep `usize` boundary signature for `parse/recovery.ms` while typing internal stack nodes.
export function glrPruneStacksByPrec(
  arena: CstArena,
  headPtr: usize,
  maxStacks: i32,
  precTblPtr: usize
): usize {
  unsafe { let head = (headPtr as GlrStackHeader) if headPtr != 0 else null;
  let res = glrPruneStacksByPrecNodes(arena, head, maxStacks, precTblPtr);
  return (res as usize) if res != null else 0; }
}


export function glrIsPassThroughPrecRule(ruleId: i32): bool {
  if (activePrecTblPtr == 0) return false;
  unsafe { let pt = activePrecTblPtr as GlrPrecedenceTable;
  let i = 0;
  while (i < pt.count) {
    let e = (pt.entriesPtr + ((i * sizeof(GlrPrecedenceRule)) as usize)) as GlrPrecedenceRule;
    if (e.ruleId == ruleId) return (e.isFragile & PREC_FLAG_PASSTHROUGH) != 0;
    i += 1;
  } }
  return false;
}
