// SPDX-License-Identifier: AGPL-3.0-or-later
// Heap, Alias, Ownership, Typestate, Interprocedural Fixpoint, & Affine Loop Dependence Domains:
// - Separation-Logic / 3-Valued Shape Domain (shape_domain.ts)
// - Array Segment Domain (array_segment_domain.ts)
// - Finite-State Typestate & Resource Protocol Domain (typestate_domain.ts)
// - Ownership & Borrow Analyzer (ownership_domain.ts)
// - Field-Sensitive Memory Store Points-To Domain (memory_store_domain.ts)
// - Interprocedural Tarjan SCC Fixpoint & Relational Summary Engine (interprocedural_fixpoint.ts, relational_summary.ts)
// - Affine Loop-Carried Dependence Analyzer (affine_dependence.ts)

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { ScratchPool, ScratchScope, scratchPoolNew, scratchScope } from "../alloc/scratch-pool";
import { ceilF64, fabs, floorF64, fmax, fmin } from "../math/elementary";
import { Interval, f64NegInf, f64PosInf, ivIsFinite } from "../math/interval";
import { CongruenceVal } from "./ai-domains";

export newtype ShapeVarId = i32;
export newtype FieldId = i32;
export newtype ResourceId = i32;
export newtype ProtocolId = i32;
export newtype MemLocId = i32;
export newtype MemSlotId = i32;
export newtype CallNodeId = i32;
export newtype LoopVarId = i32;

export const SHAPE_NULL: ShapeVarId = 0 as ShapeVarId;
export const FIELD_NEXT: FieldId = 0 as FieldId;
export const FIELD_PREV: FieldId = 1 as FieldId;

// ============================================================================
// 1. Separation-Logic / 3-Valued Shape Domain
// ============================================================================

export enum PureKind {
  Eq = 0,
  Neq = 1,
  NonNull = 2,
  IsNull = 3,
}

export enum SpatialKind {
  Pts = 0,
  Lseg = 1,
  Dlseg = 2,
}

export struct SymbolicHeap {
  maxVars: i32;
  nextFreshVar: i32;

  // Pure constraints SoA
  pureCount: i32;
  pureCap: i32;
  pureKindPtr: ptr<i32>;
  pureLhsPtr: ptr<i32>;
  pureRhsPtr: ptr<i32>;

  // Spatial atoms SoA
  spatialCount: i32;
  spatialCap: i32;
  spKindPtr: ptr<i32>;
  spHeadPtr: ptr<i32>;      // varName for pts, head for lseg/dlseg
  spTailPtr: ptr<i32>;      // tail for lseg/dlseg
  spNextValPtr: ptr<i32>;   // target for pts[nextField] or dlseg.next
  spPrevValPtr: ptr<i32>;   // target for pts[prevField] or dlseg.prev
  spHasNextPtr: ptr<u8>;
  spHasPrevPtr: ptr<u8>;
  spNextFieldPtr: ptr<i32>;
  spPrevFieldPtr: ptr<i32>;
  spMinLenPtr: ptr<i32>;

  export create(maxVars: i32): ptr<SymbolicHeap> {
    let mv: i32 = maxVars if maxVars > 16 else 32;
    let h: ptr<SymbolicHeap> = stdAlloc(sizeof(SymbolicHeap) as i32) as ptr<SymbolicHeap>;
    h.maxVars = mv;
    h.nextFreshVar = mv / 2;
    h.pureCount = 0; h.pureCap = 32;
    h.pureKindPtr = stdAlloc(h.pureCap * 4) as ptr<i32>;
    h.pureLhsPtr = stdAlloc(h.pureCap * 4) as ptr<i32>;
    h.pureRhsPtr = stdAlloc(h.pureCap * 4) as ptr<i32>;

    h.spatialCount = 0; h.spatialCap = 32;
    h.spKindPtr = stdAlloc(h.spatialCap * 4) as ptr<i32>;
    h.spHeadPtr = stdAlloc(h.spatialCap * 4) as ptr<i32>;
    h.spTailPtr = stdAlloc(h.spatialCap * 4) as ptr<i32>;
    h.spNextValPtr = stdAlloc(h.spatialCap * 4) as ptr<i32>;
    h.spPrevValPtr = stdAlloc(h.spatialCap * 4) as ptr<i32>;
    h.spHasNextPtr = stdAlloc(h.spatialCap) as ptr<u8>;
    h.spHasPrevPtr = stdAlloc(h.spatialCap) as ptr<u8>;
    h.spNextFieldPtr = stdAlloc(h.spatialCap * 4) as ptr<i32>;
    h.spPrevFieldPtr = stdAlloc(h.spatialCap * 4) as ptr<i32>;
    h.spMinLenPtr = stdAlloc(h.spatialCap * 4) as ptr<i32>;
    return h;
  }

  export clone(): ptr<SymbolicHeap> {
    let c: ptr<SymbolicHeap> = SymbolicHeap.create(this.maxVars);
    c.nextFreshVar = this.nextFreshVar;
    for (let i: i32 = 0; i < this.pureCount; i += 1) {
      c.addPure(this.pureKindPtr[i] as PureKind, this.pureLhsPtr[i] as ShapeVarId, this.pureRhsPtr[i] as ShapeVarId);
    }
    for (let i: i32 = 0; i < this.spatialCount; i += 1) {
      let idx: i32 = c.spatialCount;
      c.spKindPtr[idx] = this.spKindPtr[i];
      c.spHeadPtr[idx] = this.spHeadPtr[i];
      c.spTailPtr[idx] = this.spTailPtr[i];
      c.spNextValPtr[idx] = this.spNextValPtr[i];
      c.spPrevValPtr[idx] = this.spPrevValPtr[i];
      c.spHasNextPtr[idx] = this.spHasNextPtr[i];
      c.spHasPrevPtr[idx] = this.spHasPrevPtr[i];
      c.spNextFieldPtr[idx] = this.spNextFieldPtr[i];
      c.spPrevFieldPtr[idx] = this.spPrevFieldPtr[i];
      c.spMinLenPtr[idx] = this.spMinLenPtr[i];
      c.spatialCount += 1;
    }
    return c;
  }

  export addPure(kind: PureKind, lhs: ShapeVarId, rhs: ShapeVarId): void {
    if (this.pureCount >= this.pureCap) return;
    let i: i32 = this.pureCount;
    this.pureKindPtr[i] = kind as i32;
    this.pureLhsPtr[i] = lhs as i32;
    this.pureRhsPtr[i] = rhs as i32;
    this.pureCount += 1;
  }

  export addPts(v: ShapeVarId, nextField: FieldId, nextTarget: ShapeVarId): void {
    if (this.spatialCount >= this.spatialCap) return;
    let i: i32 = this.spatialCount;
    this.spKindPtr[i] = SpatialKind.Pts as i32;
    this.spHeadPtr[i] = v as i32;
    this.spTailPtr[i] = 0;
    this.spNextValPtr[i] = nextTarget as i32;
    this.spPrevValPtr[i] = 0;
    this.spHasNextPtr[i] = 1;
    this.spHasPrevPtr[i] = 0;
    this.spNextFieldPtr[i] = nextField as i32;
    this.spPrevFieldPtr[i] = FIELD_PREV as i32;
    this.spMinLenPtr[i] = 1;
    this.spatialCount += 1;
  }

  export addLseg(head: ShapeVarId, tail: ShapeVarId, nextField: FieldId, minLen: i32): void {
    if (this.spatialCount >= this.spatialCap) return;
    let i: i32 = this.spatialCount;
    this.spKindPtr[i] = SpatialKind.Lseg as i32;
    this.spHeadPtr[i] = head as i32;
    this.spTailPtr[i] = tail as i32;
    this.spNextValPtr[i] = tail as i32;
    this.spPrevValPtr[i] = 0;
    this.spHasNextPtr[i] = 1;
    this.spHasPrevPtr[i] = 0;
    this.spNextFieldPtr[i] = nextField as i32;
    this.spPrevFieldPtr[i] = FIELD_PREV as i32;
    this.spMinLenPtr[i] = minLen if minLen > 0 else 0;
    this.spatialCount += 1;
  }

  export addDlseg(
    head: ShapeVarId,
    tail: ShapeVarId,
    nextV: ShapeVarId,
    prevV: ShapeVarId,
    minLen: i32,
  ): void {
    if (this.spatialCount >= this.spatialCap) return;
    let i: i32 = this.spatialCount;
    this.spKindPtr[i] = SpatialKind.Dlseg as i32;
    this.spHeadPtr[i] = head as i32;
    this.spTailPtr[i] = tail as i32;
    this.spNextValPtr[i] = nextV as i32;
    this.spPrevValPtr[i] = prevV as i32;
    this.spHasNextPtr[i] = 1;
    this.spHasPrevPtr[i] = 1;
    this.spNextFieldPtr[i] = FIELD_NEXT as i32;
    this.spPrevFieldPtr[i] = FIELD_PREV as i32;
    this.spMinLenPtr[i] = minLen if minLen > 0 else 0;
    this.spatialCount += 1;
  }
}

@no_gc
function shapeFindRep(parent: ptr<i32>, x: i32, maxV: i32): i32 {
  if (x < 0 || x >= maxV) return 0;
  let cur: i32 = x;
  while (parent[cur] != cur) {
    let p: i32 = parent[cur];
    parent[cur] = parent[p];
    cur = p;
  }
  return cur;
}

@no_gc
function shapeUnionReps(parent: ptr<i32>, a: i32, b: i32, maxV: i32): void {
  let ra: i32 = shapeFindRep(parent, a, maxV);
  let rb: i32 = shapeFindRep(parent, b, maxV);
  if (ra == rb) return;
  if (ra == 0) parent[rb] = 0;
  else if (rb == 0) parent[ra] = 0;
  else if (ra < rb) parent[rb] = ra;
  else parent[ra] = rb;
}

// Builds pure equivalence + separating conjunction consistency check.
export function shapeIsConsistent(heap: ptr<SymbolicHeap>, outParent: ptr<i32>, outNonNull: ptr<u8>): bool {
  let mv: i32 = heap.maxVars;
  for (let i: i32 = 0; i < mv; i += 1) {
    outParent[i] = i;
    outNonNull[i] = 0;
  }
  for (let i: i32 = 0; i < heap.pureCount; i += 1) {
    let k: PureKind = heap.pureKindPtr[i] as PureKind;
    if (k == PureKind.Eq) shapeUnionReps(outParent, heap.pureLhsPtr[i], heap.pureRhsPtr[i], mv);
    else if (k == PureKind.IsNull) shapeUnionReps(outParent, heap.pureLhsPtr[i], 0, mv);
  }

  let mark: usize = stdArenaMark();
  let ownedMask: ptr<u8> = stdAlloc(mv) as ptr<u8>;
  for (let i: i32 = 0; i < mv; i += 1) ownedMask[i] = 0;

  for (let i: i32 = 0; i < heap.spatialCount; i += 1) {
    let sk: SpatialKind = heap.spKindPtr[i] as SpatialKind;
    if (sk == SpatialKind.Pts) {
      let r: i32 = shapeFindRep(outParent, heap.spHeadPtr[i], mv);
      if (r == 0 || ownedMask[r] != 0) { stdArenaReset(mark); return false; }
      ownedMask[r] = 1;
      outNonNull[r] = 1;
    } else if (sk == SpatialKind.Lseg && heap.spMinLenPtr[i] >= 1) {
      let rh: i32 = shapeFindRep(outParent, heap.spHeadPtr[i], mv);
      let rt: i32 = shapeFindRep(outParent, heap.spTailPtr[i], mv);
      if (rh == 0 || rh == rt || ownedMask[rh] != 0) { stdArenaReset(mark); return false; }
      ownedMask[rh] = 1;
      outNonNull[rh] = 1;
    } else if (sk == SpatialKind.Dlseg && heap.spMinLenPtr[i] >= 1) {
      let rh: i32 = shapeFindRep(outParent, heap.spHeadPtr[i], mv);
      let rt: i32 = shapeFindRep(outParent, heap.spTailPtr[i], mv);
      if (rh == 0 || rt == 0 || ownedMask[rh] != 0) { stdArenaReset(mark); return false; }
      ownedMask[rh] = 1;
      outNonNull[rh] = 1;
      outNonNull[rt] = 1;
    }
  }

  for (let i: i32 = 0; i < heap.pureCount; i += 1) {
    let k: PureKind = heap.pureKindPtr[i] as PureKind;
    if (k == PureKind.NonNull) {
      let r: i32 = shapeFindRep(outParent, heap.pureLhsPtr[i], mv);
      if (r == 0) { stdArenaReset(mark); return false; }
      outNonNull[r] = 1;
    } else if (k == PureKind.Neq) {
      let ra: i32 = shapeFindRep(outParent, heap.pureLhsPtr[i], mv);
      let rb: i32 = shapeFindRep(outParent, heap.pureRhsPtr[i], mv);
      if (ra == rb) { stdArenaReset(mark); return false; }
      if (ra == 0) outNonNull[rb] = 1;
      if (rb == 0) outNonNull[ra] = 1;
    }
  }
  stdArenaReset(mark);
  return true;
}

export struct DerefSafetyResult {
  safe: bool;
  mayBeNull: bool;
  definiteNull: bool;
  mayBeDanglingOrMissing: bool;
}

export function checkDerefSafety(heap: ptr<SymbolicHeap>, varId: ShapeVarId, field: FieldId): ptr<DerefSafetyResult> {
  let res: ptr<DerefSafetyResult> = stdAlloc(sizeof(DerefSafetyResult) as i32) as ptr<DerefSafetyResult>;
  res.safe = false;
  res.mayBeNull = true;
  res.definiteNull = false;
  res.mayBeDanglingOrMissing = true;

  let mv: i32 = heap.maxVars;
  let mark: usize = stdArenaMark();
  let parent: ptr<i32> = stdAlloc(mv * 4) as ptr<i32>;
  let nonNull: ptr<u8> = stdAlloc(mv) as ptr<u8>;
  if (!shapeIsConsistent(heap, parent, nonNull)) {
    res.safe = true; res.mayBeNull = false; res.mayBeDanglingOrMissing = false;
    stdArenaReset(mark);
    return res;
  }

  let rep: i32 = shapeFindRep(parent, varId as i32, mv);
  if (rep == 0) {
    res.safe = false; res.mayBeNull = true; res.definiteNull = true; res.mayBeDanglingOrMissing = true;
    stdArenaReset(mark);
    return res;
  }

  for (let i: i32 = 0; i < heap.spatialCount; i += 1) {
    let sk: SpatialKind = heap.spKindPtr[i] as SpatialKind;
    if (sk == SpatialKind.Pts && shapeFindRep(parent, heap.spHeadPtr[i], mv) == rep) {
      if (heap.spHasNextPtr[i] != 0 && heap.spNextFieldPtr[i] == (field as i32)) {
        res.safe = true; res.mayBeNull = false; res.definiteNull = false; res.mayBeDanglingOrMissing = false;
        stdArenaReset(mark);
        return res;
      }
    } else if (sk == SpatialKind.Lseg && shapeFindRep(parent, heap.spHeadPtr[i], mv) == rep && heap.spNextFieldPtr[i] == (field as i32)) {
      let rt: i32 = shapeFindRep(parent, heap.spTailPtr[i], mv);
      if (heap.spMinLenPtr[i] >= 1 || rep != rt) {
        res.safe = true; res.mayBeNull = false; res.definiteNull = false; res.mayBeDanglingOrMissing = false;
        stdArenaReset(mark);
        return res;
      }
    } else if (sk == SpatialKind.Dlseg && shapeFindRep(parent, heap.spHeadPtr[i], mv) == rep) {
      if (heap.spMinLenPtr[i] >= 1) {
        res.safe = true; res.mayBeNull = false; res.definiteNull = false; res.mayBeDanglingOrMissing = false;
        stdArenaReset(mark);
        return res;
      }
    }
  }

  res.mayBeNull = nonNull[rep] == 0;
  stdArenaReset(mark);
  return res;
}

export function unfoldListSeg(heap: ptr<SymbolicHeap>, headVar: ShapeVarId, outDisjuncts: ptr<usize>): i32 {
  let mv: i32 = heap.maxVars;
  let mark0: usize = stdArenaMark();
  let parent: ptr<i32> = stdAlloc(mv * 4) as ptr<i32>;
  let nonNull: ptr<u8> = stdAlloc(mv) as ptr<u8>;
  let isCon: bool = shapeIsConsistent(heap, parent, nonNull);
  let targetRep: i32 = shapeFindRep(parent, headVar as i32, mv);
  let segIdx: i32 = -1;
  if (isCon) {
    for (let i: i32 = 0; i < heap.spatialCount; i += 1) {
      if (heap.spKindPtr[i] == (SpatialKind.Lseg as i32) && shapeFindRep(parent, heap.spHeadPtr[i], mv) == targetRep) {
        segIdx = i;
        break;
      }
    }
  }
  stdArenaReset(mark0);

  if (!isCon) return 0;
  if (segIdx == -1) {
    outDisjuncts[0] = heap.clone() as usize;
    return 1;
  }

  let outCnt: i32 = 0;
  let hV: ShapeVarId = heap.spHeadPtr[segIdx] as ShapeVarId;
  let tV: ShapeVarId = heap.spTailPtr[segIdx] as ShapeVarId;
  let nf: FieldId = heap.spNextFieldPtr[segIdx] as FieldId;
  let minL: i32 = heap.spMinLenPtr[segIdx];

  // Empty branch (when minLen == 0)
  if (minL == 0) {
    let eh: ptr<SymbolicHeap> = SymbolicHeap.create(mv);
    for (let i: i32 = 0; i < heap.pureCount; i += 1) {
      eh.addPure(heap.pureKindPtr[i] as PureKind, heap.pureLhsPtr[i] as ShapeVarId, heap.pureRhsPtr[i] as ShapeVarId);
    }
    eh.addPure(PureKind.Eq, hV, tV);
    for (let i: i32 = 0; i < heap.spatialCount; i += 1) {
      if (i != segIdx) {
        let idx: i32 = eh.spatialCount;
        eh.spKindPtr[idx] = heap.spKindPtr[i]; eh.spHeadPtr[idx] = heap.spHeadPtr[i];
        eh.spTailPtr[idx] = heap.spTailPtr[i]; eh.spNextValPtr[idx] = heap.spNextValPtr[i];
        eh.spHasNextPtr[idx] = heap.spHasNextPtr[i]; eh.spNextFieldPtr[idx] = heap.spNextFieldPtr[i];
        eh.spMinLenPtr[idx] = heap.spMinLenPtr[i]; eh.spatialCount += 1;
      }
    }
    let mE: usize = stdArenaMark();
    let pE: ptr<i32> = stdAlloc(mv * 4) as ptr<i32>;
    let nnE: ptr<u8> = stdAlloc(mv) as ptr<u8>;
    let okE: bool = shapeIsConsistent(eh, pE, nnE);
    stdArenaReset(mE);
    if (okE) {
      outDisjuncts[outCnt] = eh as usize;
      outCnt += 1;
    }
  }

  // Non-empty branch: head -> fresh * lseg(fresh, tail, minLen - 1)
  let fresh: ShapeVarId = heap.nextFreshVar as ShapeVarId;
  let nh: ptr<SymbolicHeap> = SymbolicHeap.create(mv);
  nh.nextFreshVar = (fresh as i32) + 1;
  for (let i: i32 = 0; i < heap.pureCount; i += 1) {
    nh.addPure(heap.pureKindPtr[i] as PureKind, heap.pureLhsPtr[i] as ShapeVarId, heap.pureRhsPtr[i] as ShapeVarId);
  }
  nh.addPure(PureKind.NonNull, hV, SHAPE_NULL);
  nh.addPure(PureKind.Neq, hV, tV);
  for (let i: i32 = 0; i < heap.spatialCount; i += 1) {
    if (i != segIdx) {
      let idx: i32 = nh.spatialCount;
      nh.spKindPtr[idx] = heap.spKindPtr[i]; nh.spHeadPtr[idx] = heap.spHeadPtr[i];
      nh.spTailPtr[idx] = heap.spTailPtr[i]; nh.spNextValPtr[idx] = heap.spNextValPtr[i];
      nh.spHasNextPtr[idx] = heap.spHasNextPtr[i]; nh.spNextFieldPtr[idx] = heap.spNextFieldPtr[i];
      nh.spMinLenPtr[idx] = heap.spMinLenPtr[i]; nh.spatialCount += 1;
    }
  }
  nh.addPts(hV, nf, fresh);
  nh.addLseg(fresh, tV, nf, (minL - 1) if minL > 0 else 0);
  let mN: usize = stdArenaMark();
  let pN: ptr<i32> = stdAlloc(mv * 4) as ptr<i32>;
  let nnN: ptr<u8> = stdAlloc(mv) as ptr<u8>;
  let okN: bool = shapeIsConsistent(nh, pN, nnN);
  stdArenaReset(mN);
  if (okN) {
    outDisjuncts[outCnt] = nh as usize;
    outCnt += 1;
  }
  return outCnt;
}

export function foldSymbolicHeap(heap: ptr<SymbolicHeap>): ptr<SymbolicHeap> {
  let cur: ptr<SymbolicHeap> = heap.clone();
  let mv: i32 = cur.maxVars;
  let mark: usize = stdArenaMark();
  let parent: ptr<i32> = stdAlloc(mv * 4) as ptr<i32>;
  let nonNull: ptr<u8> = stdAlloc(mv) as ptr<u8>;

  let changed: bool = true;
  let guard: i32 = 0;
  while (changed && guard < 32) {
    guard += 1;
    changed = false;
    if (!shapeIsConsistent(cur, parent, nonNull)) break;

    // Fold a -> b * lseg(b, c) into lseg(a, c)
    for (let i: i32 = 0; i < cur.spatialCount && !changed; i += 1) {
      if (cur.spKindPtr[i] != (SpatialKind.Pts as i32)) continue;
      for (let j: i32 = 0; j < cur.spatialCount && !changed; j += 1) {
        if (i == j || cur.spKindPtr[j] != (SpatialKind.Lseg as i32)) continue;
        if (cur.spNextFieldPtr[i] != cur.spNextFieldPtr[j]) continue;
        let nextR: i32 = shapeFindRep(parent, cur.spNextValPtr[i], mv);
        let segHR: i32 = shapeFindRep(parent, cur.spHeadPtr[j], mv);
        let aR: i32 = shapeFindRep(parent, cur.spHeadPtr[i], mv);
        let tailR: i32 = shapeFindRep(parent, cur.spTailPtr[j], mv);
        if (nextR == segHR && aR != tailR) {
          cur.spKindPtr[i] = SpatialKind.Lseg as i32;
          cur.spTailPtr[i] = cur.spTailPtr[j];
          cur.spMinLenPtr[i] = cur.spMinLenPtr[j] + 1;
          // Remove j
          cur.spatialCount -= 1;
          if (j < cur.spatialCount) {
            cur.spKindPtr[j] = cur.spKindPtr[cur.spatialCount];
            cur.spHeadPtr[j] = cur.spHeadPtr[cur.spatialCount];
            cur.spTailPtr[j] = cur.spTailPtr[cur.spatialCount];
            cur.spNextValPtr[j] = cur.spNextValPtr[cur.spatialCount];
            cur.spNextFieldPtr[j] = cur.spNextFieldPtr[cur.spatialCount];
            cur.spMinLenPtr[j] = cur.spMinLenPtr[cur.spatialCount];
          }
          changed = true;
        }
      }
    }
  }
  stdArenaReset(mark);
  return cur;
}

export function shapeIsAcyclic(heap: ptr<SymbolicHeap>, rootVar: ShapeVarId): bool {
  let mv: i32 = heap.maxVars;
  let mark: usize = stdArenaMark();
  let parent: ptr<i32> = stdAlloc(mv * 4) as ptr<i32>;
  let nonNull: ptr<u8> = stdAlloc(mv) as ptr<u8>;
  if (!shapeIsConsistent(heap, parent, nonNull)) { stdArenaReset(mark); return true; }

  let state: ptr<u8> = stdAlloc(mv) as ptr<u8>;
  for (let i: i32 = 0; i < mv; i += 1) state[i] = 0;

  let rootR: i32 = shapeFindRep(parent, rootVar as i32, mv);
  let ok: bool = shapeAcyclicDfs(heap, parent, mv, rootR, state);
  stdArenaReset(mark);
  return ok;
}

function shapeAcyclicDfs(heap: ptr<SymbolicHeap>, parent: ptr<i32>, mv: i32, u: i32, state: ptr<u8>): bool {
  if (u == 0) return true;
  state[u] = 1;
  for (let i: i32 = 0; i < heap.spatialCount; i += 1) {
    let sk: SpatialKind = heap.spKindPtr[i] as SpatialKind;
    let srcR: i32 = shapeFindRep(parent, heap.spHeadPtr[i], mv);
    if (srcR != u) continue;
    let dstR: i32 = 0;
    let nonEmpty: bool = false;
    if (sk == SpatialKind.Pts) {
      dstR = shapeFindRep(parent, heap.spNextValPtr[i], mv);
      nonEmpty = true;
    } else if (sk == SpatialKind.Lseg) {
      dstR = shapeFindRep(parent, heap.spTailPtr[i], mv);
      nonEmpty = heap.spMinLenPtr[i] >= 1;
    }
    if (dstR != 0 && nonEmpty) {
      if (state[dstR] == 1) return false;
      if (state[dstR] == 0 && !shapeAcyclicDfs(heap, parent, mv, dstR, state)) return false;
    }
  }
  state[u] = 2;
  return true;
}

export struct ShapeState {
  isBottomFlag: bool;
  isTopFlag: bool;
  disjunctCount: i32;
  disjunctCap: i32;
  disjunctsPtr: ptr<usize>;

  export bottom(): ptr<ShapeState> {
    let s: ptr<ShapeState> = stdAlloc(sizeof(ShapeState) as i32) as ptr<ShapeState>;
    s.isBottomFlag = true; s.isTopFlag = false; s.disjunctCount = 0; s.disjunctCap = 4;
    s.disjunctsPtr = stdAlloc(s.disjunctCap * (sizeof(usize) as i32)) as ptr<usize>;
    return s;
  }

  export top(): ptr<ShapeState> {
    let s: ptr<ShapeState> = ShapeState.bottom();
    s.isBottomFlag = false; s.isTopFlag = true;
    return s;
  }

  export fromHeap(h: ptr<SymbolicHeap>): ptr<ShapeState> {
    let s: ptr<ShapeState> = ShapeState.bottom();
    let mv: i32 = h.maxVars;
    let mark: usize = stdArenaMark();
    let p: ptr<i32> = stdAlloc(mv * 4) as ptr<i32>;
    let nn: ptr<u8> = stdAlloc(mv) as ptr<u8>;
    let ok: bool = shapeIsConsistent(h, p, nn);
    stdArenaReset(mark);
    if (ok) {
      s.isBottomFlag = false;
      s.disjunctsPtr[0] = h.clone() as usize;
      s.disjunctCount = 1;
    }
    return s;
  }

  export domainJoin(other: ptr<ShapeState>): ptr<ShapeState> {
    if (this.isBottomFlag) return other;
    if (other.isBottomFlag) return this;
    if (this.isTopFlag || other.isTopFlag) return ShapeState.top();
    let tot: i32 = this.disjunctCount + other.disjunctCount;
    if (tot > 8) return ShapeState.top();
    let res: ptr<ShapeState> = ShapeState.bottom();
    res.isBottomFlag = false;
    res.disjunctCap = tot if tot > 4 else 4;
    res.disjunctsPtr = stdAlloc(res.disjunctCap * (sizeof(usize) as i32)) as ptr<usize>;
    for (let i: i32 = 0; i < this.disjunctCount; i += 1) {
      let sh: ptr<SymbolicHeap> = this.disjunctsPtr[i] as ptr<SymbolicHeap>;
      res.disjunctsPtr[res.disjunctCount] = sh.clone() as usize;
      res.disjunctCount += 1;
    }
    for (let i: i32 = 0; i < other.disjunctCount; i += 1) {
      let oh: ptr<SymbolicHeap> = other.disjunctsPtr[i] as ptr<SymbolicHeap>;
      res.disjunctsPtr[res.disjunctCount] = oh.clone() as usize;
      res.disjunctCount += 1;
    }
    return res;
  }

  export widen(other: ptr<ShapeState>): ptr<ShapeState> {
    if (this.isBottomFlag) return other;
    if (other.isBottomFlag) return this;
    if (this.isTopFlag || other.isTopFlag) return ShapeState.top();
    let tot: i32 = this.disjunctCount + other.disjunctCount;
    if (tot > 8) return ShapeState.top();
    let res: ptr<ShapeState> = ShapeState.bottom();
    res.isBottomFlag = false;
    res.disjunctCap = tot if tot > 4 else 4;
    res.disjunctsPtr = stdAlloc(res.disjunctCap * (sizeof(usize) as i32)) as ptr<usize>;
    for (let i: i32 = 0; i < this.disjunctCount; i += 1) {
      let sh: ptr<SymbolicHeap> = this.disjunctsPtr[i] as ptr<SymbolicHeap>;
      res.disjunctsPtr[res.disjunctCount] = foldSymbolicHeap(sh) as usize;
      res.disjunctCount += 1;
    }
    for (let i: i32 = 0; i < other.disjunctCount; i += 1) {
      let oh: ptr<SymbolicHeap> = other.disjunctsPtr[i] as ptr<SymbolicHeap>;
      res.disjunctsPtr[res.disjunctCount] = foldSymbolicHeap(oh) as usize;
      res.disjunctCount += 1;
    }
    return res;
  }
}

// ============================================================================
// 2. Array Segment Abstract Domain (5-Part Symbolic Partition)
// ============================================================================

export enum ArrayBoundsVerdict {
  Safe = 0,
  OutOfBounds = 1,
  PotentialOutOfBounds = 2,
}

export struct ArraySegmentState {
  length: Interval;
  universalSummary: Interval;
  currentElement: Interval;
  prefixSummary: Interval;
  suffixSummary: Interval;

  export create(len: Interval, univ: Interval, cur: Interval, pfx: Interval, sfx: Interval): ptr<ArraySegmentState> {
    let a: ptr<ArraySegmentState> = stdAlloc(sizeof(ArraySegmentState) as i32) as ptr<ArraySegmentState>;
    a.length = len;
    a.universalSummary = univ;
    a.currentElement = cur;
    a.prefixSummary = pfx;
    a.suffixSummary = sfx;
    return a;
  }

  export bottom(): ptr<ArraySegmentState> {
    let e: Interval = Interval.empty();
    return ArraySegmentState.create(e, e, e, e, e);
  }

  export top(): ptr<ArraySegmentState> {
    let t: Interval = Interval.entire();
    return ArraySegmentState.create(Interval.fromBounds(0.0, f64PosInf()), t, t, t, t);
  }

  export isBottom(): bool {
    return this.length.isEmpty();
  }

  export domainJoin(other: ptr<ArraySegmentState>): ptr<ArraySegmentState> {
    if (this.isBottom()) return other;
    if (other.isBottom()) return this;
    return ArraySegmentState.create(
      this.length.hull(other.length),
      this.universalSummary.hull(other.universalSummary),
      this.currentElement.hull(other.currentElement),
      this.prefixSummary.hull(other.prefixSummary),
      this.suffixSummary.hull(other.suffixSummary),
    );
  }

  export meet(other: ptr<ArraySegmentState>): ptr<ArraySegmentState> {
    if (this.isBottom() || other.isBottom()) return ArraySegmentState.bottom();
    let len: Interval = this.length.intersect(other.length);
    if (len.isEmpty()) return ArraySegmentState.bottom();
    return ArraySegmentState.create(
      len,
      this.universalSummary.intersect(other.universalSummary),
      this.currentElement.intersect(other.currentElement),
      this.prefixSummary.intersect(other.prefixSummary),
      this.suffixSummary.intersect(other.suffixSummary),
    );
  }

  export checkInBounds(indexIv: Interval): ArrayBoundsVerdict {
    if (this.isBottom() || indexIv.isEmpty()) return ArrayBoundsVerdict.Safe;
    let minLegal: f64 = 1.0;
    let maxLegal: f64 = this.length.hi;
    if (indexIv.hi < minLegal || (ivIsFinite(maxLegal) && indexIv.lo > maxLegal)) {
      return ArrayBoundsVerdict.OutOfBounds;
    }
    if (indexIv.lo >= minLegal && indexIv.hi <= this.length.lo) {
      return ArrayBoundsVerdict.Safe;
    }
    return ArrayBoundsVerdict.PotentialOutOfBounds;
  }

  export updateElement(value: Interval): ptr<ArraySegmentState> {
    return ArraySegmentState.create(
      this.length,
      this.universalSummary.hull(value),
      value,
      this.prefixSummary.hull(this.currentElement),
      this.suffixSummary,
    );
  }
}

// ============================================================================
// 3. Finite-State Typestate & Resource Protocol Domain (Powerset Lattice)
// ============================================================================

export enum TypestateProtocolKind {
  FileProtocol = 0,
  MutexProtocol = 1,
  HeapLeakProtocol = 2,
}

export enum FileStateBit {
  Closed = 1,
  OpenRead = 2,
  OpenWrite = 4,
  OpenRw = 8,
  Null = 16,
}

export enum MutexStateBit {
  Unlocked = 1,
  Locked = 2,
}

export enum HeapStateBit {
  Unallocated = 1,
  Alive = 2,
  Freed = 4,
  Escaped = 8,
  Null = 16,
}

export enum TypestateOp {
  FileOpenR = 0,
  FileOpenW = 1,
  FileOpenRw = 2,
  FileRead = 3,
  FileWrite = 4,
  FileClose = 5,
  MutexLock = 10,
  MutexUnlock = 11,
  HeapAlloc = 20,
  HeapFree = 21,
  HeapUse = 22,
  HeapEscape = 23,
}

export struct TypestateDomain {
  maxResources: i32;
  protoPtr: ptr<i32>;      // maxResources
  statesMaskPtr: ptr<u32>; // maxResources
  lockAdjPtr: ptr<u32>;    // maxResources bitmask of lock edges u -> v
  escapedMask: u32;
  isBottomFlag: bool;

  export create(maxResources: i32): ptr<TypestateDomain> {
    let mr: i32 = maxResources if maxResources > 8 else 16;
    if (mr > 31) mr = 31;
    let td: ptr<TypestateDomain> = stdAlloc(sizeof(TypestateDomain) as i32) as ptr<TypestateDomain>;
    td.maxResources = mr;
    td.protoPtr = stdAlloc(mr * 4) as ptr<i32>;
    td.statesMaskPtr = stdAlloc(mr * 4) as ptr<u32>;
    td.lockAdjPtr = stdAlloc(mr * 4) as ptr<u32>;
    for (let i: i32 = 0; i < mr; i += 1) {
      td.protoPtr[i] = -1;
      td.statesMaskPtr[i] = 0;
      td.lockAdjPtr[i] = 0;
    }
    td.escapedMask = 0;
    td.isBottomFlag = false;
    return td;
  }

  export clone(): ptr<TypestateDomain> {
    let c: ptr<TypestateDomain> = TypestateDomain.create(this.maxResources);
    c.isBottomFlag = this.isBottomFlag;
    c.escapedMask = this.escapedMask;
    for (let i: i32 = 0; i < this.maxResources; i += 1) {
      c.protoPtr[i] = this.protoPtr[i];
      c.statesMaskPtr[i] = this.statesMaskPtr[i];
      c.lockAdjPtr[i] = this.lockAdjPtr[i];
    }
    return c;
  }

  export initResource(rid: ResourceId, proto: TypestateProtocolKind): void {
    let r: i32 = rid as i32;
    if (r < 0 || r >= this.maxResources) return;
    this.protoPtr[r] = proto as i32;
    this.statesMaskPtr[r] = 1; // initialState bit is always bit 0
  }

  // Returns violation count (0 = valid transition)
  export transition(rid: ResourceId, op: TypestateOp): i32 {
    if (this.isBottomFlag) return 0;
    let r: i32 = rid as i32;
    if (r < 0 || r >= this.maxResources) return 0;
    let cur: u32 = this.statesMaskPtr[r];
    if (cur == 0) cur = 1;
    let nextMask: u32 = 0;
    let bad: i32 = 0;
    let proto: TypestateProtocolKind = this.protoPtr[r] as TypestateProtocolKind;

    if (proto == TypestateProtocolKind.FileProtocol) {
      if (op == TypestateOp.FileOpenR || op == TypestateOp.FileOpenW || op == TypestateOp.FileOpenRw) {
        let ok: u32 = (FileStateBit.Closed as u32) | (FileStateBit.Null as u32);
        if ((cur & ~ok) != 0) bad += 1;
        if ((cur & ok) != 0) {
          nextMask = (FileStateBit.OpenRead as u32) if op == TypestateOp.FileOpenR else ((FileStateBit.OpenWrite as u32) if op == TypestateOp.FileOpenW else (FileStateBit.OpenRw as u32));
        }
      } else if (op == TypestateOp.FileRead) {
        let ok: u32 = (FileStateBit.OpenRead as u32) | (FileStateBit.OpenRw as u32);
        if ((cur & ~ok) != 0) bad += 1;
        nextMask = cur & ok;
      } else if (op == TypestateOp.FileWrite) {
        let ok: u32 = (FileStateBit.OpenWrite as u32) | (FileStateBit.OpenRw as u32);
        if ((cur & ~ok) != 0) bad += 1;
        nextMask = cur & ok;
      } else if (op == TypestateOp.FileClose) {
        let ok: u32 = (FileStateBit.OpenRead as u32) | (FileStateBit.OpenWrite as u32) | (FileStateBit.OpenRw as u32);
        if ((cur & ~ok) != 0) bad += 1;
        if ((cur & ok) != 0) nextMask = FileStateBit.Closed as u32;
      }
    } else if (proto == TypestateProtocolKind.MutexProtocol) {
      if (op == TypestateOp.MutexLock) {
        if ((cur & (MutexStateBit.Locked as u32)) != 0) bad += 1;
        if ((cur & (MutexStateBit.Unlocked as u32)) != 0) {
          nextMask = MutexStateBit.Locked as u32;
          // Record lock-order edges from any currently held mutexes -> r
          for (let other: i32 = 0; other < this.maxResources; other += 1) {
            if (other != r && this.protoPtr[other] == (TypestateProtocolKind.MutexProtocol as i32)) {
              if ((this.statesMaskPtr[other] & (MutexStateBit.Locked as u32)) != 0) {
                this.lockAdjPtr[other] = this.lockAdjPtr[other] | ((1u32) << (r as u32));
              }
            }
          }
        }
      } else if (op == TypestateOp.MutexUnlock) {
        if ((cur & (MutexStateBit.Unlocked as u32)) != 0) bad += 1;
        if ((cur & (MutexStateBit.Locked as u32)) != 0) nextMask = MutexStateBit.Unlocked as u32;
      }
    } else if (proto == TypestateProtocolKind.HeapLeakProtocol) {
      if (op == TypestateOp.HeapAlloc) {
        let ok: u32 = (HeapStateBit.Unallocated as u32) | (HeapStateBit.Freed as u32) | (HeapStateBit.Null as u32);
        if ((cur & ~ok) != 0) bad += 1;
        if ((cur & ok) != 0) nextMask = HeapStateBit.Alive as u32;
      } else if (op == TypestateOp.HeapFree) {
        let ok: u32 = (HeapStateBit.Alive as u32) | (HeapStateBit.Escaped as u32) | (HeapStateBit.Null as u32);
        if ((cur & ~ok) != 0) bad += 1;
        if ((cur & ((HeapStateBit.Alive as u32) | (HeapStateBit.Escaped as u32))) != 0) nextMask |= HeapStateBit.Freed as u32;
        if ((cur & (HeapStateBit.Null as u32)) != 0) nextMask |= HeapStateBit.Null as u32;
      } else if (op == TypestateOp.HeapUse) {
        let ok: u32 = (HeapStateBit.Alive as u32) | (HeapStateBit.Escaped as u32);
        if ((cur & ~ok) != 0) bad += 1;
        nextMask = cur & ok;
      } else if (op == TypestateOp.HeapEscape) {
        this.escapedMask |= (1u32) << (r as u32);
        nextMask = HeapStateBit.Escaped as u32;
      }
    }

    if (nextMask != 0) this.statesMaskPtr[r] = nextMask;
    return bad;
  }

  export detectLockOrderCycle(): bool {
    let n: i32 = this.maxResources;
    // Transitive closure of lockAdjPtr via Warshall over u32 bitmasks
    let reach: ptr<u32> = stdAlloc(n * 4) as ptr<u32>;
    for (let i: i32 = 0; i < n; i += 1) reach[i] = this.lockAdjPtr[i];
    for (let k: i32 = 0; k < n; k += 1) {
      let kBit: u32 = (1u32) << (k as u32);
      for (let i: i32 = 0; i < n; i += 1) {
        if ((reach[i] & kBit) != 0) reach[i] = reach[i] | reach[k];
      }
    }
    for (let i: i32 = 0; i < n; i += 1) {
      if ((reach[i] & ((1u32) << (i as u32))) != 0) return true;
    }
    return false;
  }

  export checkScopeExitLeaks(): i32 {
    let leaks: i32 = 0;
    for (let r: i32 = 0; r < this.maxResources; r += 1) {
      if (this.protoPtr[r] < 0) continue;
      let proto: TypestateProtocolKind = this.protoPtr[r] as TypestateProtocolKind;
      let cur: u32 = this.statesMaskPtr[r];
      if (proto == TypestateProtocolKind.FileProtocol) {
        let term: u32 = (FileStateBit.Closed as u32) | (FileStateBit.Null as u32);
        if ((cur & ~term) != 0) leaks += 1;
      } else if (proto == TypestateProtocolKind.MutexProtocol) {
        if ((cur & ~(MutexStateBit.Unlocked as u32)) != 0) leaks += 1;
      } else if (proto == TypestateProtocolKind.HeapLeakProtocol) {
        if ((this.escapedMask & ((1u32) << (r as u32))) != 0) continue;
        let term: u32 = (HeapStateBit.Unallocated as u32) | (HeapStateBit.Freed as u32) | (HeapStateBit.Escaped as u32) | (HeapStateBit.Null as u32);
        if ((cur & ~term) != 0) leaks += 1;
      }
    }
    return leaks;
  }

  export domainJoin(other: ptr<TypestateDomain>): ptr<TypestateDomain> {
    if (this.isBottomFlag) return other.clone();
    if (other.isBottomFlag) return this.clone();
    let res: ptr<TypestateDomain> = this.clone();
    res.escapedMask = this.escapedMask & other.escapedMask;
    for (let i: i32 = 0; i < res.maxResources; i += 1) {
      res.statesMaskPtr[i] = this.statesMaskPtr[i] | other.statesMaskPtr[i];
      res.lockAdjPtr[i] = this.lockAdjPtr[i] | other.lockAdjPtr[i];
    }
    return res;
  }
}

// ============================================================================
// 4. Ownership & Borrow Analyzer
// ============================================================================

export enum OwnershipState {
  Owned = 0,
  BorrowedMut = 1,
  BorrowedShared = 2,
  Moved = 3,
  Freed = 4,
}

export enum OwnershipOrigin {
  Heap = 0,
  Stack = 1,
  Param = 2,
  Global = 3,
}

export enum OwnershipViolationCode {
  UseAfterMove = 0,
  MutAlias = 1,
  DanglingBorrow = 2,
  Leak = 3,
}

export struct OwnershipBorrowAnalyzer {
  maxVars: i32;
  statePtr: ptr<i32>;
  originPtr: ptr<i32>;
  allocIdPtr: ptr<i32>;
  borrowTargetPtr: ptr<i32>;
  activeMutBorrowerPtr: ptr<i32>;
  activeSharedMaskPtr: ptr<u32>;
  escapedPtr: ptr<u8>;
  mayMovedFreedPtr: ptr<u8>;
  nextAllocId: i32;
  violationCount: i32;
  violationCodesPtr: ptr<i32>;
  violationVarsPtr: ptr<i32>;

  export create(maxVars: i32): ptr<OwnershipBorrowAnalyzer> {
    let mv: i32 = maxVars if maxVars > 8 else 32;
    let ob: ptr<OwnershipBorrowAnalyzer> = stdAlloc(sizeof(OwnershipBorrowAnalyzer) as i32) as ptr<OwnershipBorrowAnalyzer>;
    ob.maxVars = mv;
    ob.statePtr = stdAlloc(mv * 4) as ptr<i32>;
    ob.originPtr = stdAlloc(mv * 4) as ptr<i32>;
    ob.allocIdPtr = stdAlloc(mv * 4) as ptr<i32>;
    ob.borrowTargetPtr = stdAlloc(mv * 4) as ptr<i32>;
    ob.activeMutBorrowerPtr = stdAlloc(mv * 4) as ptr<i32>;
    ob.activeSharedMaskPtr = stdAlloc(mv * 4) as ptr<u32>;
    ob.escapedPtr = stdAlloc(mv) as ptr<u8>;
    ob.mayMovedFreedPtr = stdAlloc(mv) as ptr<u8>;
    for (let i: i32 = 0; i < mv; i += 1) {
      ob.statePtr[i] = OwnershipState.Owned as i32;
      ob.originPtr[i] = OwnershipOrigin.Stack as i32;
      ob.allocIdPtr[i] = -1;
      ob.borrowTargetPtr[i] = -1;
      ob.activeMutBorrowerPtr[i] = -1;
      ob.activeSharedMaskPtr[i] = 0;
      ob.escapedPtr[i] = 0;
      ob.mayMovedFreedPtr[i] = 0;
    }
    ob.nextAllocId = 1;
    ob.violationCount = 0;
    ob.violationCodesPtr = stdAlloc(64 * 4) as ptr<i32>;
    ob.violationVarsPtr = stdAlloc(64 * 4) as ptr<i32>;
    return ob;
  }

  recordViolation(code: OwnershipViolationCode, v: i32): void {
    if (this.violationCount < 64) {
      this.violationCodesPtr[this.violationCount] = code as i32;
      this.violationVarsPtr[this.violationCount] = v;
      this.violationCount += 1;
    }
  }

  export allocVar(v: i32, origin: OwnershipOrigin): void {
    if (v < 0 || v >= this.maxVars) return;
    if (this.originPtr[v] == (OwnershipOrigin.Heap as i32) && this.allocIdPtr[v] >= 0 &&
        this.statePtr[v] != (OwnershipState.Freed as i32) && this.statePtr[v] != (OwnershipState.Moved as i32) &&
        this.escapedPtr[v] == 0) {
      this.recordViolation(OwnershipViolationCode.Leak, v);
    }
    this.statePtr[v] = OwnershipState.Owned as i32;
    this.originPtr[v] = origin as i32;
    this.allocIdPtr[v] = this.nextAllocId if origin == OwnershipOrigin.Heap else -1;
    if (origin == OwnershipOrigin.Heap) this.nextAllocId += 1;
    this.escapedPtr[v] = 0;
    this.mayMovedFreedPtr[v] = 0;
  }

  export moveVar(fromV: i32, toV: i32): void {
    if (fromV < 0 || fromV >= this.maxVars) return;
    if (this.statePtr[fromV] == (OwnershipState.Moved as i32) || this.statePtr[fromV] == (OwnershipState.Freed as i32) || this.mayMovedFreedPtr[fromV] != 0) {
      this.recordViolation(OwnershipViolationCode.UseAfterMove, fromV);
      return;
    }
    if (this.activeMutBorrowerPtr[fromV] >= 0 || this.activeSharedMaskPtr[fromV] != 0) {
      this.recordViolation(OwnershipViolationCode.MutAlias, fromV);
    }
    let aid: i32 = this.allocIdPtr[fromV];
    let org: i32 = this.originPtr[fromV];
    this.statePtr[fromV] = OwnershipState.Moved as i32;
    this.mayMovedFreedPtr[fromV] = 1;
    if (toV >= 0 && toV < this.maxVars) {
      this.statePtr[toV] = OwnershipState.Owned as i32;
      this.originPtr[toV] = org;
      this.allocIdPtr[toV] = aid;
      this.mayMovedFreedPtr[toV] = 0;
    }
  }

  export freeVar(v: i32): void {
    if (v < 0 || v >= this.maxVars) return;
    if (this.statePtr[v] == (OwnershipState.Freed as i32) || this.statePtr[v] == (OwnershipState.Moved as i32) || this.mayMovedFreedPtr[v] != 0) {
      this.recordViolation(OwnershipViolationCode.UseAfterMove, v);
      return;
    }
    if (this.activeMutBorrowerPtr[v] >= 0 || this.activeSharedMaskPtr[v] != 0) {
      this.recordViolation(OwnershipViolationCode.DanglingBorrow, v);
    }
    this.statePtr[v] = OwnershipState.Freed as i32;
    this.mayMovedFreedPtr[v] = 1;
  }

  export mutBorrow(borrower: i32, target: i32): void {
    if (target < 0 || target >= this.maxVars || borrower < 0 || borrower >= this.maxVars) return;
    if (this.mayMovedFreedPtr[target] != 0) {
      this.recordViolation(OwnershipViolationCode.UseAfterMove, target);
      return;
    }
    if (this.activeMutBorrowerPtr[target] >= 0 || this.activeSharedMaskPtr[target] != 0) {
      this.recordViolation(OwnershipViolationCode.MutAlias, target);
      return;
    }
    this.activeMutBorrowerPtr[target] = borrower;
    this.statePtr[target] = OwnershipState.BorrowedMut as i32;
    this.borrowTargetPtr[borrower] = target;
  }

  export sharedBorrow(borrower: i32, target: i32): void {
    if (target < 0 || target >= this.maxVars || borrower < 0 || borrower >= 31) return;
    if (this.mayMovedFreedPtr[target] != 0) {
      this.recordViolation(OwnershipViolationCode.UseAfterMove, target);
      return;
    }
    if (this.activeMutBorrowerPtr[target] >= 0) {
      this.recordViolation(OwnershipViolationCode.MutAlias, target);
      return;
    }
    this.activeSharedMaskPtr[target] |= (1u32) << (borrower as u32);
    this.statePtr[target] = OwnershipState.BorrowedShared as i32;
    this.borrowTargetPtr[borrower] = target;
  }

  export endBorrow(borrower: i32): void {
    if (borrower < 0 || borrower >= this.maxVars) return;
    let target: i32 = this.borrowTargetPtr[borrower];
    if (target < 0) return;
    if (this.activeMutBorrowerPtr[target] == borrower) this.activeMutBorrowerPtr[target] = -1;
    if (borrower < 31) this.activeSharedMaskPtr[target] &= ~((1u32) << (borrower as u32));
    if (this.activeMutBorrowerPtr[target] < 0 && this.activeSharedMaskPtr[target] == 0 && this.mayMovedFreedPtr[target] == 0) {
      this.statePtr[target] = OwnershipState.Owned as i32;
    }
    this.borrowTargetPtr[borrower] = -1;
  }

  export checkFunctionExit(): i32 {
    let before: i32 = this.violationCount;
    for (let v: i32 = 0; v < this.maxVars; v += 1) {
      if (this.originPtr[v] == (OwnershipOrigin.Heap as i32) && this.allocIdPtr[v] >= 0 &&
          this.statePtr[v] != (OwnershipState.Freed as i32) && this.statePtr[v] != (OwnershipState.Moved as i32) &&
          this.escapedPtr[v] == 0) {
        this.recordViolation(OwnershipViolationCode.Leak, v);
      }
    }
    return this.violationCount - before;
  }
}

// ============================================================================
// 5. Field-Sensitive Memory Store Points-To & Allocation Liveness Domain
// ============================================================================

export enum AllocLiveness {
  Unallocated = 0,
  Alive = 1,
  Freed = 2,
  MaybeFreed = 3,
  Escaped = 4,
}

export enum MemLocKind {
  Stack = 0,
  Param = 1,
  Heap = 2,
  Global = 3,
  Summary = 4,
}

export struct AbstractPtrVal {
  canBeNull: bool;
  canBeUninit: bool;
  targetCount: i32;
  targetLocsPtr: ptr<i32>;
  targetFieldsPtr: ptr<i32>;
  offsetLoPtr: ptr<f64>;
  offsetHiPtr: ptr<f64>;

  export create(cap: i32, canBeNull: bool, canBeUninit: bool): ptr<AbstractPtrVal> {
    let c: i32 = cap if cap > 4 else 8;
    let p: ptr<AbstractPtrVal> = stdAlloc(sizeof(AbstractPtrVal) as i32) as ptr<AbstractPtrVal>;
    p.canBeNull = canBeNull;
    p.canBeUninit = canBeUninit;
    p.targetCount = 0;
    p.targetLocsPtr = stdAlloc(c * 4) as ptr<i32>;
    p.targetFieldsPtr = stdAlloc(c * 4) as ptr<i32>;
    p.offsetLoPtr = stdAlloc(c * 8) as ptr<f64>;
    p.offsetHiPtr = stdAlloc(c * 8) as ptr<f64>;
    return p;
  }

  export ptrTo(loc: MemLocId, field: i32, offset: Interval, canBeNull: bool): ptr<AbstractPtrVal> {
    let p: ptr<AbstractPtrVal> = AbstractPtrVal.create(4, canBeNull, false);
    p.targetLocsPtr[0] = loc as i32;
    p.targetFieldsPtr[0] = field;
    p.offsetLoPtr[0] = offset.lo;
    p.offsetHiPtr[0] = offset.hi;
    p.targetCount = 1;
    return p;
  }

  export domainJoin(other: ptr<AbstractPtrVal>): ptr<AbstractPtrVal> {
    let out: ptr<AbstractPtrVal> = AbstractPtrVal.create(this.targetCount + other.targetCount + 2, this.canBeNull || other.canBeNull, this.canBeUninit || other.canBeUninit);
    for (let i: i32 = 0; i < this.targetCount; i += 1) {
      out.targetLocsPtr[i] = this.targetLocsPtr[i];
      out.targetFieldsPtr[i] = this.targetFieldsPtr[i];
      out.offsetLoPtr[i] = this.offsetLoPtr[i];
      out.offsetHiPtr[i] = this.offsetHiPtr[i];
      out.targetCount += 1;
    }
    for (let j: i32 = 0; j < other.targetCount; j += 1) {
      let loc: i32 = other.targetLocsPtr[j];
      let fld: i32 = other.targetFieldsPtr[j];
      let found: i32 = -1;
      for (let i: i32 = 0; i < out.targetCount; i += 1) {
        if (out.targetLocsPtr[i] == loc && out.targetFieldsPtr[i] == fld) { found = i; break; }
      }
      if (found >= 0) {
        out.offsetLoPtr[found] = fmin(out.offsetLoPtr[found], other.offsetLoPtr[j]);
        out.offsetHiPtr[found] = fmax(out.offsetHiPtr[found], other.offsetHiPtr[j]);
      } else {
        let k: i32 = out.targetCount;
        out.targetLocsPtr[k] = loc;
        out.targetFieldsPtr[k] = fld;
        out.offsetLoPtr[k] = other.offsetLoPtr[j];
        out.offsetHiPtr[k] = other.offsetHiPtr[j];
        out.targetCount += 1;
      }
    }
    return out;
  }
}

export struct DerefCheckReport {
  mayBeNull: bool;
  definiteNull: bool;
  mayBeUninit: bool;
  mayBeFreed: bool;
  definiteFreed: bool;
}

export struct MemoryStoreState {
  maxLocs: i32;
  locKindPtr: ptr<i32>;
  locLivenessPtr: ptr<i32>;
  locSummaryPtr: ptr<u8>;

  maxSlots: i32;
  slotValPtr: ptr<usize>;
  isBottomFlag: bool;

  export create(maxLocs: i32, maxSlots: i32): ptr<MemoryStoreState> {
    let ml: i32 = maxLocs if maxLocs > 8 else 32;
    let ms: i32 = maxSlots if maxSlots > 8 else 64;
    let m: ptr<MemoryStoreState> = stdAlloc(sizeof(MemoryStoreState) as i32) as ptr<MemoryStoreState>;
    m.maxLocs = ml; m.maxSlots = ms;
    m.locKindPtr = stdAlloc(ml * 4) as ptr<i32>;
    m.locLivenessPtr = stdAlloc(ml * 4) as ptr<i32>;
    m.locSummaryPtr = stdAlloc(ml) as ptr<u8>;
    for (let i: i32 = 0; i < ml; i += 1) {
      m.locKindPtr[i] = -1;
      m.locLivenessPtr[i] = AllocLiveness.Unallocated as i32;
      m.locSummaryPtr[i] = 0;
    }
    m.slotValPtr = stdAlloc(ms * (sizeof(usize) as i32)) as ptr<usize>;
    for (let i: i32 = 0; i < ms; i += 1) m.slotValPtr[i] = 0;
    m.isBottomFlag = false;
    return m;
  }

  export allocLocation(loc: MemLocId, kind: MemLocKind, isSummary: bool): void {
    let li: i32 = loc as i32;
    if (li < 0 || li >= this.maxLocs) return;
    this.locKindPtr[li] = kind as i32;
    this.locLivenessPtr[li] = AllocLiveness.Alive as i32;
    this.locSummaryPtr[li] = 1 if isSummary else 0;
  }

  export writeSlot(slot: MemSlotId, val: ptr<AbstractPtrVal>, forceWeak: bool): void {
    let si: i32 = slot as i32;
    if (si < 0 || si >= this.maxSlots) return;
    if (forceWeak && this.slotValPtr[si] != 0) {
      let curVal: ptr<AbstractPtrVal> = this.slotValPtr[si] as ptr<AbstractPtrVal>;
      this.slotValPtr[si] = curVal.domainJoin(val) as usize;
    } else {
      this.slotValPtr[si] = val as usize;
    }
  }

  export derefRead(ptrVal: ptr<AbstractPtrVal>): ptr<DerefCheckReport> {
    let rep: ptr<DerefCheckReport> = stdAlloc(sizeof(DerefCheckReport) as i32) as ptr<DerefCheckReport>;
    rep.mayBeNull = ptrVal.canBeNull;
    rep.definiteNull = ptrVal.targetCount == 0 && ptrVal.canBeNull && !ptrVal.canBeUninit;
    rep.mayBeUninit = ptrVal.canBeUninit;
    let mayFreed: bool = false;
    let allFreed: bool = ptrVal.targetCount > 0;
    for (let i: i32 = 0; i < ptrVal.targetCount; i += 1) {
      let lid: i32 = ptrVal.targetLocsPtr[i];
      if (lid >= 0 && lid < this.maxLocs) {
        let lv: AllocLiveness = this.locLivenessPtr[lid] as AllocLiveness;
        if (lv == AllocLiveness.Freed) mayFreed = true;
        else if (lv == AllocLiveness.MaybeFreed) { mayFreed = true; allFreed = false; }
        else allFreed = false;
      } else {
        allFreed = false;
      }
    }
    rep.mayBeFreed = mayFreed;
    rep.definiteFreed = allFreed && !ptrVal.canBeNull && !ptrVal.canBeUninit;
    return rep;
  }

  export freePointer(ptrVal: ptr<AbstractPtrVal>): bool {
    let doubleFree: bool = false;
    let isMulti: bool = ptrVal.targetCount > 1;
    for (let i: i32 = 0; i < ptrVal.targetCount; i += 1) {
      let lid: i32 = ptrVal.targetLocsPtr[i];
      if (lid < 0 || lid >= this.maxLocs) continue;
      let lv: AllocLiveness = this.locLivenessPtr[lid] as AllocLiveness;
      if (lv == AllocLiveness.Freed || lv == AllocLiveness.MaybeFreed) doubleFree = true;
      this.locLivenessPtr[lid] = (AllocLiveness.MaybeFreed as i32) if (isMulti || this.locSummaryPtr[lid] != 0) else (AllocLiveness.Freed as i32);
    }
    return doubleFree;
  }
}

// ============================================================================
// 6. Interprocedural Tarjan SCC Fixpoint & Relational Summary Engine
// ============================================================================

export struct CallGraph {
  numNodes: i32;
  adjMatPtr: ptr<u8>; // numNodes * numNodes

  export create(numNodes: i32): ptr<CallGraph> {
    let n: i32 = numNodes if numNodes > 0 else 1;
    let cg: ptr<CallGraph> = stdAlloc(sizeof(CallGraph) as i32) as ptr<CallGraph>;
    cg.numNodes = n;
    cg.adjMatPtr = stdAlloc(n * n) as ptr<u8>;
    for (let i: i32 = 0; i < n * n; i += 1) cg.adjMatPtr[i] = 0;
    return cg;
  }

  export addEdge(caller: CallNodeId, callee: CallNodeId): void {
    let u: i32 = caller as i32;
    let v: i32 = callee as i32;
    if (u >= 0 && u < this.numNodes && v >= 0 && v < this.numNodes) {
      this.adjMatPtr[u * this.numNodes + v] = 1;
    }
  }
}

export struct SccDecomposition {
  numNodes: i32;
  sccCount: i32;
  nodeSccPtr: ptr<i32>;   // node -> sccId
  sccSizePtr: ptr<i32>;   // sccId -> size
  sccNodesPtr: ptr<i32>;  // flat list of nodes in bottom-up topological SCC order
  sccOffsetPtr: ptr<i32>; // sccId -> start index in sccNodesPtr
}

export function computeCallGraphSccs(cg: ptr<CallGraph>): ptr<SccDecomposition> {
  let n: i32 = cg.numNodes;
  let dec: ptr<SccDecomposition> = stdAlloc(sizeof(SccDecomposition) as i32) as ptr<SccDecomposition>;
  dec.numNodes = n;
  dec.sccCount = 0;
  dec.nodeSccPtr = stdAlloc(n * 4) as ptr<i32>;
  dec.sccSizePtr = stdAlloc(n * 4) as ptr<i32>;
  dec.sccNodesPtr = stdAlloc(n * 4) as ptr<i32>;
  dec.sccOffsetPtr = stdAlloc(n * 4) as ptr<i32>;

  let mark: usize = stdArenaMark();
  let indices: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let lowlink: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let onStack: ptr<u8> = stdAlloc(n) as ptr<u8>;
  let stack: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let statePtr: ptr<i32> = stdAlloc(12) as ptr<i32>; // [0]=nextIdx, [1]=stackTop, [2]=outPos
  statePtr[0] = 0; statePtr[1] = 0; statePtr[2] = 0;
  for (let i: i32 = 0; i < n; i += 1) { indices[i] = -1; lowlink[i] = -1; onStack[i] = 0; }

  for (let v: i32 = 0; v < n; v += 1) {
    if (indices[v] == -1) {
      tarjanStrongConnect(cg, v, indices, lowlink, onStack, stack, statePtr, dec);
    }
  }
  stdArenaReset(mark);
  return dec;
}

function tarjanStrongConnect(
  cg: ptr<CallGraph>,
  v: i32,
  indices: ptr<i32>,
  lowlink: ptr<i32>,
  onStack: ptr<u8>,
  stack: ptr<i32>,
  statePtr: ptr<i32>,
  dec: ptr<SccDecomposition>,
): void {
  let n: i32 = cg.numNodes;
  let idx: i32 = statePtr[0];
  indices[v] = idx;
  lowlink[v] = idx;
  statePtr[0] = idx + 1;
  stack[statePtr[1]] = v;
  statePtr[1] = statePtr[1] + 1;
  onStack[v] = 1;

  for (let w: i32 = 0; w < n; w += 1) {
    if (cg.adjMatPtr[v * n + w] == 0) continue;
    if (indices[w] == -1) {
      tarjanStrongConnect(cg, w, indices, lowlink, onStack, stack, statePtr, dec);
      if (lowlink[w] < lowlink[v]) lowlink[v] = lowlink[w];
    } else if (onStack[w] != 0) {
      if (indices[w] < lowlink[v]) lowlink[v] = indices[w];
    }
  }

  if (lowlink[v] == indices[v]) {
    let sccId: i32 = dec.sccCount;
    dec.sccOffsetPtr[sccId] = statePtr[2];
    let sz: i32 = 0;
    while (statePtr[1] > 0) {
      statePtr[1] = statePtr[1] - 1;
      let w: i32 = stack[statePtr[1]];
      onStack[w] = 0;
      dec.nodeSccPtr[w] = sccId;
      dec.sccNodesPtr[statePtr[2]] = w;
      statePtr[2] = statePtr[2] + 1;
      sz += 1;
      if (w == v) break;
    }
    dec.sccSizePtr[sccId] = sz;
    dec.sccCount += 1;
  }
}

export struct RelationalSummary {
  numVars: i32; // params 0..numParams-1, returnVar = numVars-1
  returnInterval: Interval;
  // Linear constraints sum c_j * v_j <= rhs
  consCount: i32;
  consCap: i32;
  consCoeffsPtr: ptr<f64>; // consCap * numVars
  consRhsPtr: ptr<f64>;
  // Float error transfer bounds per param: outErr += scale * inErr + addErr
  errScalePtr: ptr<f64>;
  errAddPtr: ptr<f64>;

  export create(numVars: i32): ptr<RelationalSummary> {
    let nv: i32 = numVars if numVars > 1 else 2;
    let rs: ptr<RelationalSummary> = stdAlloc(sizeof(RelationalSummary) as i32) as ptr<RelationalSummary>;
    rs.numVars = nv;
    rs.returnInterval = Interval.entire();
    rs.consCount = 0; rs.consCap = 16;
    rs.consCoeffsPtr = stdAlloc(rs.consCap * nv * 8) as ptr<f64>;
    rs.consRhsPtr = stdAlloc(rs.consCap * 8) as ptr<f64>;
    rs.errScalePtr = stdAlloc(nv * 8) as ptr<f64>;
    rs.errAddPtr = stdAlloc(nv * 8) as ptr<f64>;
    for (let i: i32 = 0; i < nv; i += 1) { rs.errScalePtr[i] = 0.0; rs.errAddPtr[i] = 0.0; }
    return rs;
  }

  export addLinearConstraint(coeffsPtr: ptr<f64>, rhs: f64): void {
    if (this.consCount >= this.consCap) return;
    let off: i32 = this.consCount * this.numVars;
    for (let i: i32 = 0; i < this.numVars; i += 1) this.consCoeffsPtr[off + i] = coeffsPtr[i];
    this.consRhsPtr[this.consCount] = rhs;
    this.consCount += 1;
  }

  // Contracts caller variable intervals [callerLo, callerHi] against relational summary + propagates float errors
  export applyToCaller(
    callerLoPtr: ptr<f64>,
    callerHiPtr: ptr<f64>,
    callerErrPtr: ptr<f64>,
    maxIters: i32,
  ): bool {
    let nv: i32 = this.numVars;
    let retIdx: i32 = nv - 1;
    callerLoPtr[retIdx] = fmax(callerLoPtr[retIdx], this.returnInterval.lo);
    callerHiPtr[retIdx] = fmin(callerHiPtr[retIdx], this.returnInterval.hi);
    if (callerLoPtr[retIdx] > callerHiPtr[retIdx]) return false;

    for (let iter: i32 = 0; iter < maxIters; iter += 1) {
      let changed: bool = false;
      for (let ci: i32 = 0; ci < this.consCount; ci += 1) {
        let off: i32 = ci * nv;
        let rhs: f64 = this.consRhsPtr[ci];
        for (let tv: i32 = 0; tv < nv; tv += 1) {
          let tc: f64 = this.consCoeffsPtr[off + tv];
          if (fabs(tc) <= 1.0e-12) continue;
          let restMin: f64 = 0.0;
          let unb: bool = false;
          for (let ov: i32 = 0; ov < nv; ov += 1) {
            if (ov == tv) continue;
            let oc: f64 = this.consCoeffsPtr[off + ov];
            if (fabs(oc) <= 1.0e-12) continue;
            if (oc > 0.0) {
              if (!ivIsFinite(callerLoPtr[ov])) { unb = true; break; }
              restMin += oc * callerLoPtr[ov];
            } else {
              if (!ivIsFinite(callerHiPtr[ov])) { unb = true; break; }
              restMin += oc * callerHiPtr[ov];
            }
          }
          if (unb) continue;
          let bnd: f64 = (rhs - restMin) / tc;
          if (tc > 0.0 && bnd < callerHiPtr[tv]) { callerHiPtr[tv] = bnd; changed = true; }
          else if (tc < 0.0 && bnd > callerLoPtr[tv]) { callerLoPtr[tv] = bnd; changed = true; }
          if (callerLoPtr[tv] > callerHiPtr[tv] + 1.0e-9) return false;
        }
      }
      if (!changed) break;
    }

    if ((callerErrPtr as usize) != 0) {
      let totErr: f64 = 0.0;
      for (let i: i32 = 0; i < retIdx; i += 1) {
        totErr += fabs(this.errScalePtr[i]) * fmax(0.0, callerErrPtr[i]) + fmax(0.0, this.errAddPtr[i]);
      }
      callerErrPtr[retIdx] = totErr;
    }
    return true;
  }
}

// ============================================================================
// 7. Affine Loop-Carried Dependence Analyzer (GCD / Congruence + Banerjee)
// ============================================================================

export enum DepDisjointReason {
  None = 0,
  GcdDisjoint = 1,
  BoundsDisjoint = 2,
  LoopIndependent = 3,
  EmptyLoop = 4,
}

export struct AffineDependenceResult {
  dependent: bool;
  reason: DepDisjointReason;
  hasWitness: bool;
  witnessI: i32;
  witnessJ: i32;
}

@no_gc
function gcdAffine(a: i32, b: i32): i32 {
  let x: i32 = -a if a < 0 else a;
  let y: i32 = -b if b < 0 else b;
  while (y != 0) {
    let t: i32 = x % y;
    x = y;
    y = t;
  }
  return x;
}

// Tests whether c1 * i + d1 == c2 * j + d2 has a solution with i, j in loopBounds and i != j.
export function analyzeAffineDependence(
  c1In: i32,
  d1In: i32,
  c2In: i32,
  d2In: i32,
  loopBounds: Interval,
): ptr<AffineDependenceResult> {
  let res: ptr<AffineDependenceResult> = stdAlloc(sizeof(AffineDependenceResult) as i32) as ptr<AffineDependenceResult>;
  res.dependent = false;
  res.reason = DepDisjointReason.None;
  res.hasWitness = false;
  res.witnessI = 0;
  res.witnessJ = 0;

  if (loopBounds.isEmpty()) {
    res.reason = DepDisjointReason.EmptyLoop;
    return res;
  }

  let finiteBounds: bool = ivIsFinite(loopBounds.lo) && ivIsFinite(loopBounds.hi);
  if (finiteBounds) {
    let l: i32 = ceilF64(loopBounds.lo) as i32;
    let u: i32 = floorF64(loopBounds.hi) as i32;
    if (l > u) { res.reason = DepDisjointReason.EmptyLoop; return res; }
    if (l == u) { res.reason = DepDisjointReason.LoopIndependent; return res; }
  }

  if (c1In == c2In && d1In == d2In && c1In != 0) {
    res.reason = DepDisjointReason.LoopIndependent;
    return res;
  }

  let rhs: i32 = d2In - d1In;
  if (c1In == 0 && c2In == 0) {
    if (d1In != d2In) { res.reason = DepDisjointReason.GcdDisjoint; return res; }
    let l: i32 = (ceilF64(loopBounds.lo) as i32) if ivIsFinite(loopBounds.lo) else 1;
    let u: i32 = (floorF64(loopBounds.hi) as i32) if ivIsFinite(loopBounds.hi) else (l + 1);
    res.dependent = true;
    if (u > l) { res.hasWitness = true; res.witnessI = l; res.witnessJ = l + 1; }
    return res;
  }

  // 1. GCD / Congruence test
  let g: i32 = gcdAffine(c1In, c2In);
  if (g > 0) {
    let cw: CongruenceVal = CongruenceVal.make((-c1In if c1In < 0 else c1In) as i64, d1In as i64);
    let cr: CongruenceVal = CongruenceVal.make((-c2In if c2In < 0 else c2In) as i64, d2In as i64);
    if (cw.meet(cr).isBottom() || (rhs % g) != 0) {
      res.reason = DepDisjointReason.GcdDisjoint;
      return res;
    }
  }

  // 2. Banerjee / Interval bounds test
  if (finiteBounds) {
    let L: i32 = ceilF64(loopBounds.lo) as i32;
    let U: i32 = floorF64(loopBounds.hi) as i32;
    let minC1: i32 = c1In * L if c1In >= 0 else c1In * U;
    let maxC1: i32 = c1In * U if c1In >= 0 else c1In * L;
    let minNegC2: i32 = -c2In * L if -c2In >= 0 else -c2In * U;
    let maxNegC2: i32 = -c2In * U if -c2In >= 0 else -c2In * L;
    if (rhs < minC1 + minNegC2 || rhs > maxC1 + maxNegC2) {
      res.reason = DepDisjointReason.BoundsDisjoint;
      return res;
    }

    if (U - L <= 256) {
      for (let i: i32 = L; i <= U; i += 1) {
        let val: i32 = c1In * i + d1In;
        if (c2In == 0) {
          if (val == d2In) {
            res.dependent = true;
            res.hasWitness = true;
            res.witnessI = i;
            res.witnessJ = (L + 1) if i == L else L;
            return res;
          }
        } else {
          let num: i32 = val - d2In;
          if ((num % c2In) == 0) {
            let j: i32 = num / c2In;
            if (j >= L && j <= U && j != i) {
              res.dependent = true;
              res.hasWitness = true;
              res.witnessI = i;
              res.witnessJ = j;
              return res;
            }
          }
        }
      }
      res.reason = DepDisjointReason.BoundsDisjoint;
      return res;
    }
  }

  res.dependent = true;
  return res;
}
