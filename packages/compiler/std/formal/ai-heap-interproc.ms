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
import { Interval, f64NegInf, f64PosInf, ivIsFinite } from "../solve/interval";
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

  export fn create(maxVars: i32): ptr<SymbolicHeap> {
    let mv: i32 = maxVars > 16 ? maxVars : 32;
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

  export fn clone(self: ptr<SymbolicHeap>): ptr<SymbolicHeap> {
    let c: ptr<SymbolicHeap> = SymbolicHeap.create(self.maxVars);
    c.nextFreshVar = self.nextFreshVar;
    for (let i: i32 = 0; i < self.pureCount; i += 1) {
      c.addPure(self.pureKindPtr[i] as PureKind, self.pureLhsPtr[i] as ShapeVarId, self.pureRhsPtr[i] as ShapeVarId);
    }
    for (let i: i32 = 0; i < self.spatialCount; i += 1) {
      let idx: i32 = c.spatialCount;
      c.spKindPtr[idx] = self.spKindPtr[i];
      c.spHeadPtr[idx] = self.spHeadPtr[i];
      c.spTailPtr[idx] = self.spTailPtr[i];
      c.spNextValPtr[idx] = self.spNextValPtr[i];
      c.spPrevValPtr[idx] = self.spPrevValPtr[i];
      c.spHasNextPtr[idx] = self.spHasNextPtr[i];
      c.spHasPrevPtr[idx] = self.spHasPrevPtr[i];
      c.spNextFieldPtr[idx] = self.spNextFieldPtr[i];
      c.spPrevFieldPtr[idx] = self.spPrevFieldPtr[i];
      c.spMinLenPtr[idx] = self.spMinLenPtr[i];
      c.spatialCount += 1;
    }
    return c;
  }

  export fn addPure(self: ptr<SymbolicHeap>, kind: PureKind, lhs: ShapeVarId, rhs: ShapeVarId): void {
    if (self.pureCount >= self.pureCap) return;
    let i: i32 = self.pureCount;
    self.pureKindPtr[i] = kind as i32;
    self.pureLhsPtr[i] = lhs as i32;
    self.pureRhsPtr[i] = rhs as i32;
    self.pureCount += 1;
  }

  export fn addPts(self: ptr<SymbolicHeap>, v: ShapeVarId, nextField: FieldId, nextTarget: ShapeVarId): void {
    if (self.spatialCount >= self.spatialCap) return;
    let i: i32 = self.spatialCount;
    self.spKindPtr[i] = SpatialKind.Pts as i32;
    self.spHeadPtr[i] = v as i32;
    self.spTailPtr[i] = 0;
    self.spNextValPtr[i] = nextTarget as i32;
    self.spPrevValPtr[i] = 0;
    self.spHasNextPtr[i] = 1;
    self.spHasPrevPtr[i] = 0;
    self.spNextFieldPtr[i] = nextField as i32;
    self.spPrevFieldPtr[i] = FIELD_PREV as i32;
    self.spMinLenPtr[i] = 1;
    self.spatialCount += 1;
  }

  export fn addLseg(self: ptr<SymbolicHeap>, head: ShapeVarId, tail: ShapeVarId, nextField: FieldId, minLen: i32): void {
    if (self.spatialCount >= self.spatialCap) return;
    let i: i32 = self.spatialCount;
    self.spKindPtr[i] = SpatialKind.Lseg as i32;
    self.spHeadPtr[i] = head as i32;
    self.spTailPtr[i] = tail as i32;
    self.spNextValPtr[i] = tail as i32;
    self.spPrevValPtr[i] = 0;
    self.spHasNextPtr[i] = 1;
    self.spHasPrevPtr[i] = 0;
    self.spNextFieldPtr[i] = nextField as i32;
    self.spPrevFieldPtr[i] = FIELD_PREV as i32;
    self.spMinLenPtr[i] = minLen > 0 ? minLen : 0;
    self.spatialCount += 1;
  }

  export fn addDlseg(
    self: ptr<SymbolicHeap>,
    head: ShapeVarId,
    tail: ShapeVarId,
    nextV: ShapeVarId,
    prevV: ShapeVarId,
    minLen: i32,
  ): void {
    if (self.spatialCount >= self.spatialCap) return;
    let i: i32 = self.spatialCount;
    self.spKindPtr[i] = SpatialKind.Dlseg as i32;
    self.spHeadPtr[i] = head as i32;
    self.spTailPtr[i] = tail as i32;
    self.spNextValPtr[i] = nextV as i32;
    self.spPrevValPtr[i] = prevV as i32;
    self.spHasNextPtr[i] = 1;
    self.spHasPrevPtr[i] = 1;
    self.spNextFieldPtr[i] = FIELD_NEXT as i32;
    self.spPrevFieldPtr[i] = FIELD_PREV as i32;
    self.spMinLenPtr[i] = minLen > 0 ? minLen : 0;
    self.spatialCount += 1;
  }
}

@no_gc
fn shapeFindRep(parent: ptr<i32>, x: i32, maxV: i32): i32 {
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
fn shapeUnionReps(parent: ptr<i32>, a: i32, b: i32, maxV: i32): void {
  let ra: i32 = shapeFindRep(parent, a, maxV);
  let rb: i32 = shapeFindRep(parent, b, maxV);
  if (ra == rb) return;
  if (ra == 0) parent[rb] = 0;
  else if (rb == 0) parent[ra] = 0;
  else if (ra < rb) parent[rb] = ra;
  else parent[ra] = rb;
}

// Builds pure equivalence + separating conjunction consistency check.
export fn shapeIsConsistent(heap: ptr<SymbolicHeap>, outParent: ptr<i32>, outNonNull: ptr<u8>): bool {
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

export fn checkDerefSafety(heap: ptr<SymbolicHeap>, varId: ShapeVarId, field: FieldId): ptr<DerefSafetyResult> {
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

export fn unfoldListSeg(heap: ptr<SymbolicHeap>, headVar: ShapeVarId, outDisjuncts: ptr<usize>): i32 {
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
  nh.addLseg(fresh, tV, nf, minL > 0 ? (minL - 1) : 0);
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

export fn foldSymbolicHeap(heap: ptr<SymbolicHeap>): ptr<SymbolicHeap> {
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

export fn shapeIsAcyclic(heap: ptr<SymbolicHeap>, rootVar: ShapeVarId): bool {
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

fn shapeAcyclicDfs(heap: ptr<SymbolicHeap>, parent: ptr<i32>, mv: i32, u: i32, state: ptr<u8>): bool {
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

  export fn bottom(): ptr<ShapeState> {
    let s: ptr<ShapeState> = stdAlloc(sizeof(ShapeState) as i32) as ptr<ShapeState>;
    s.isBottomFlag = true; s.isTopFlag = false; s.disjunctCount = 0; s.disjunctCap = 4;
    s.disjunctsPtr = stdAlloc(s.disjunctCap * (sizeof(usize) as i32)) as ptr<usize>;
    return s;
  }

  export fn top(): ptr<ShapeState> {
    let s: ptr<ShapeState> = ShapeState.bottom();
    s.isBottomFlag = false; s.isTopFlag = true;
    return s;
  }

  export fn fromHeap(h: ptr<SymbolicHeap>): ptr<ShapeState> {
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

  export fn domainJoin(self: ptr<ShapeState>, other: ptr<ShapeState>): ptr<ShapeState> {
    if (self.isBottomFlag) return other;
    if (other.isBottomFlag) return self;
    if (self.isTopFlag || other.isTopFlag) return ShapeState.top();
    let tot: i32 = self.disjunctCount + other.disjunctCount;
    if (tot > 8) return ShapeState.top();
    let res: ptr<ShapeState> = ShapeState.bottom();
    res.isBottomFlag = false;
    res.disjunctCap = tot > 4 ? tot : 4;
    res.disjunctsPtr = stdAlloc(res.disjunctCap * (sizeof(usize) as i32)) as ptr<usize>;
    for (let i: i32 = 0; i < self.disjunctCount; i += 1) {
      let sh: ptr<SymbolicHeap> = self.disjunctsPtr[i] as ptr<SymbolicHeap>;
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

  export fn widen(self: ptr<ShapeState>, other: ptr<ShapeState>): ptr<ShapeState> {
    if (self.isBottomFlag) return other;
    if (other.isBottomFlag) return self;
    if (self.isTopFlag || other.isTopFlag) return ShapeState.top();
    let tot: i32 = self.disjunctCount + other.disjunctCount;
    if (tot > 8) return ShapeState.top();
    let res: ptr<ShapeState> = ShapeState.bottom();
    res.isBottomFlag = false;
    res.disjunctCap = tot > 4 ? tot : 4;
    res.disjunctsPtr = stdAlloc(res.disjunctCap * (sizeof(usize) as i32)) as ptr<usize>;
    for (let i: i32 = 0; i < self.disjunctCount; i += 1) {
      let sh: ptr<SymbolicHeap> = self.disjunctsPtr[i] as ptr<SymbolicHeap>;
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

  export fn create(len: Interval, univ: Interval, cur: Interval, pfx: Interval, sfx: Interval): ptr<ArraySegmentState> {
    let a: ptr<ArraySegmentState> = stdAlloc(sizeof(ArraySegmentState) as i32) as ptr<ArraySegmentState>;
    a.length = len;
    a.universalSummary = univ;
    a.currentElement = cur;
    a.prefixSummary = pfx;
    a.suffixSummary = sfx;
    return a;
  }

  export fn bottom(): ptr<ArraySegmentState> {
    let e: Interval = Interval.empty();
    return ArraySegmentState.create(e, e, e, e, e);
  }

  export fn top(): ptr<ArraySegmentState> {
    let t: Interval = Interval.entire();
    return ArraySegmentState.create(Interval.fromBounds(0.0, f64PosInf()), t, t, t, t);
  }

  export fn isBottom(self: ptr<ArraySegmentState>): bool {
    return self.length.isEmpty();
  }

  export fn domainJoin(self: ptr<ArraySegmentState>, other: ptr<ArraySegmentState>): ptr<ArraySegmentState> {
    if (self.isBottom()) return other;
    if (other.isBottom()) return self;
    return ArraySegmentState.create(
      self.length.hull(other.length),
      self.universalSummary.hull(other.universalSummary),
      self.currentElement.hull(other.currentElement),
      self.prefixSummary.hull(other.prefixSummary),
      self.suffixSummary.hull(other.suffixSummary),
    );
  }

  export fn meet(self: ptr<ArraySegmentState>, other: ptr<ArraySegmentState>): ptr<ArraySegmentState> {
    if (self.isBottom() || other.isBottom()) return ArraySegmentState.bottom();
    let len: Interval = self.length.intersect(other.length);
    if (len.isEmpty()) return ArraySegmentState.bottom();
    return ArraySegmentState.create(
      len,
      self.universalSummary.intersect(other.universalSummary),
      self.currentElement.intersect(other.currentElement),
      self.prefixSummary.intersect(other.prefixSummary),
      self.suffixSummary.intersect(other.suffixSummary),
    );
  }

  export fn checkInBounds(self: ptr<ArraySegmentState>, indexIv: Interval): ArrayBoundsVerdict {
    if (self.isBottom() || indexIv.isEmpty()) return ArrayBoundsVerdict.Safe;
    let minLegal: f64 = 1.0;
    let maxLegal: f64 = self.length.hi;
    if (indexIv.hi < minLegal || (ivIsFinite(maxLegal) && indexIv.lo > maxLegal)) {
      return ArrayBoundsVerdict.OutOfBounds;
    }
    if (indexIv.lo >= minLegal && indexIv.hi <= self.length.lo) {
      return ArrayBoundsVerdict.Safe;
    }
    return ArrayBoundsVerdict.PotentialOutOfBounds;
  }

  export fn updateElement(self: ptr<ArraySegmentState>, value: Interval): ptr<ArraySegmentState> {
    return ArraySegmentState.create(
      self.length,
      self.universalSummary.hull(value),
      value,
      self.prefixSummary.hull(self.currentElement),
      self.suffixSummary,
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

  export fn create(maxResources: i32): ptr<TypestateDomain> {
    let mr: i32 = maxResources > 8 ? maxResources : 16;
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

  export fn clone(self: ptr<TypestateDomain>): ptr<TypestateDomain> {
    let c: ptr<TypestateDomain> = TypestateDomain.create(self.maxResources);
    c.isBottomFlag = self.isBottomFlag;
    c.escapedMask = self.escapedMask;
    for (let i: i32 = 0; i < self.maxResources; i += 1) {
      c.protoPtr[i] = self.protoPtr[i];
      c.statesMaskPtr[i] = self.statesMaskPtr[i];
      c.lockAdjPtr[i] = self.lockAdjPtr[i];
    }
    return c;
  }

  export fn initResource(self: ptr<TypestateDomain>, rid: ResourceId, proto: TypestateProtocolKind): void {
    let r: i32 = rid as i32;
    if (r < 0 || r >= self.maxResources) return;
    self.protoPtr[r] = proto as i32;
    self.statesMaskPtr[r] = 1; // initialState bit is always bit 0
  }

  // Returns violation count (0 = valid transition)
  export fn transition(self: ptr<TypestateDomain>, rid: ResourceId, op: TypestateOp): i32 {
    if (self.isBottomFlag) return 0;
    let r: i32 = rid as i32;
    if (r < 0 || r >= self.maxResources) return 0;
    let cur: u32 = self.statesMaskPtr[r];
    if (cur == 0) cur = 1;
    let nextMask: u32 = 0;
    let bad: i32 = 0;
    let proto: TypestateProtocolKind = self.protoPtr[r] as TypestateProtocolKind;

    if (proto == TypestateProtocolKind.FileProtocol) {
      if (op == TypestateOp.FileOpenR || op == TypestateOp.FileOpenW || op == TypestateOp.FileOpenRw) {
        let ok: u32 = (FileStateBit.Closed as u32) | (FileStateBit.Null as u32);
        if ((cur & ~ok) != 0) bad += 1;
        if ((cur & ok) != 0) {
          nextMask = op == TypestateOp.FileOpenR ? (FileStateBit.OpenRead as u32) : (op == TypestateOp.FileOpenW ? (FileStateBit.OpenWrite as u32) : (FileStateBit.OpenRw as u32));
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
          for (let other: i32 = 0; other < self.maxResources; other += 1) {
            if (other != r && self.protoPtr[other] == (TypestateProtocolKind.MutexProtocol as i32)) {
              if ((self.statesMaskPtr[other] & (MutexStateBit.Locked as u32)) != 0) {
                self.lockAdjPtr[other] = self.lockAdjPtr[other] | ((1 as u32) << (r as u32));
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
        self.escapedMask |= (1 as u32) << (r as u32);
        nextMask = HeapStateBit.Escaped as u32;
      }
    }

    if (nextMask != 0) self.statesMaskPtr[r] = nextMask;
    return bad;
  }

  export fn detectLockOrderCycle(self: ptr<TypestateDomain>): bool {
    let n: i32 = self.maxResources;
    // Transitive closure of lockAdjPtr via Warshall over u32 bitmasks
    let reach: ptr<u32> = stdAlloc(n * 4) as ptr<u32>;
    for (let i: i32 = 0; i < n; i += 1) reach[i] = self.lockAdjPtr[i];
    for (let k: i32 = 0; k < n; k += 1) {
      let kBit: u32 = (1 as u32) << (k as u32);
      for (let i: i32 = 0; i < n; i += 1) {
        if ((reach[i] & kBit) != 0) reach[i] = reach[i] | reach[k];
      }
    }
    for (let i: i32 = 0; i < n; i += 1) {
      if ((reach[i] & ((1 as u32) << (i as u32))) != 0) return true;
    }
    return false;
  }

  export fn checkScopeExitLeaks(self: ptr<TypestateDomain>): i32 {
    let leaks: i32 = 0;
    for (let r: i32 = 0; r < self.maxResources; r += 1) {
      if (self.protoPtr[r] < 0) continue;
      let proto: TypestateProtocolKind = self.protoPtr[r] as TypestateProtocolKind;
      let cur: u32 = self.statesMaskPtr[r];
      if (proto == TypestateProtocolKind.FileProtocol) {
        let term: u32 = (FileStateBit.Closed as u32) | (FileStateBit.Null as u32);
        if ((cur & ~term) != 0) leaks += 1;
      } else if (proto == TypestateProtocolKind.MutexProtocol) {
        if ((cur & ~(MutexStateBit.Unlocked as u32)) != 0) leaks += 1;
      } else if (proto == TypestateProtocolKind.HeapLeakProtocol) {
        if ((self.escapedMask & ((1 as u32) << (r as u32))) != 0) continue;
        let term: u32 = (HeapStateBit.Unallocated as u32) | (HeapStateBit.Freed as u32) | (HeapStateBit.Escaped as u32) | (HeapStateBit.Null as u32);
        if ((cur & ~term) != 0) leaks += 1;
      }
    }
    return leaks;
  }

  export fn domainJoin(self: ptr<TypestateDomain>, other: ptr<TypestateDomain>): ptr<TypestateDomain> {
    if (self.isBottomFlag) return other.clone();
    if (other.isBottomFlag) return self.clone();
    let res: ptr<TypestateDomain> = self.clone();
    res.escapedMask = self.escapedMask & other.escapedMask;
    for (let i: i32 = 0; i < res.maxResources; i += 1) {
      res.statesMaskPtr[i] = self.statesMaskPtr[i] | other.statesMaskPtr[i];
      res.lockAdjPtr[i] = self.lockAdjPtr[i] | other.lockAdjPtr[i];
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

  export fn create(maxVars: i32): ptr<OwnershipBorrowAnalyzer> {
    let mv: i32 = maxVars > 8 ? maxVars : 32;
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

  fn recordViolation(self: ptr<OwnershipBorrowAnalyzer>, code: OwnershipViolationCode, v: i32): void {
    if (self.violationCount < 64) {
      self.violationCodesPtr[self.violationCount] = code as i32;
      self.violationVarsPtr[self.violationCount] = v;
      self.violationCount += 1;
    }
  }

  export fn allocVar(self: ptr<OwnershipBorrowAnalyzer>, v: i32, origin: OwnershipOrigin): void {
    if (v < 0 || v >= self.maxVars) return;
    if (self.originPtr[v] == (OwnershipOrigin.Heap as i32) && self.allocIdPtr[v] >= 0 &&
        self.statePtr[v] != (OwnershipState.Freed as i32) && self.statePtr[v] != (OwnershipState.Moved as i32) &&
        self.escapedPtr[v] == 0) {
      self.recordViolation(OwnershipViolationCode.Leak, v);
    }
    self.statePtr[v] = OwnershipState.Owned as i32;
    self.originPtr[v] = origin as i32;
    self.allocIdPtr[v] = origin == OwnershipOrigin.Heap ? self.nextAllocId : -1;
    if (origin == OwnershipOrigin.Heap) self.nextAllocId += 1;
    self.escapedPtr[v] = 0;
    self.mayMovedFreedPtr[v] = 0;
  }

  export fn moveVar(self: ptr<OwnershipBorrowAnalyzer>, fromV: i32, toV: i32): void {
    if (fromV < 0 || fromV >= self.maxVars) return;
    if (self.statePtr[fromV] == (OwnershipState.Moved as i32) || self.statePtr[fromV] == (OwnershipState.Freed as i32) || self.mayMovedFreedPtr[fromV] != 0) {
      self.recordViolation(OwnershipViolationCode.UseAfterMove, fromV);
      return;
    }
    if (self.activeMutBorrowerPtr[fromV] >= 0 || self.activeSharedMaskPtr[fromV] != 0) {
      self.recordViolation(OwnershipViolationCode.MutAlias, fromV);
    }
    let aid: i32 = self.allocIdPtr[fromV];
    let org: i32 = self.originPtr[fromV];
    self.statePtr[fromV] = OwnershipState.Moved as i32;
    self.mayMovedFreedPtr[fromV] = 1;
    if (toV >= 0 && toV < self.maxVars) {
      self.statePtr[toV] = OwnershipState.Owned as i32;
      self.originPtr[toV] = org;
      self.allocIdPtr[toV] = aid;
      self.mayMovedFreedPtr[toV] = 0;
    }
  }

  export fn freeVar(self: ptr<OwnershipBorrowAnalyzer>, v: i32): void {
    if (v < 0 || v >= self.maxVars) return;
    if (self.statePtr[v] == (OwnershipState.Freed as i32) || self.statePtr[v] == (OwnershipState.Moved as i32) || self.mayMovedFreedPtr[v] != 0) {
      self.recordViolation(OwnershipViolationCode.UseAfterMove, v);
      return;
    }
    if (self.activeMutBorrowerPtr[v] >= 0 || self.activeSharedMaskPtr[v] != 0) {
      self.recordViolation(OwnershipViolationCode.DanglingBorrow, v);
    }
    self.statePtr[v] = OwnershipState.Freed as i32;
    self.mayMovedFreedPtr[v] = 1;
  }

  export fn mutBorrow(self: ptr<OwnershipBorrowAnalyzer>, borrower: i32, target: i32): void {
    if (target < 0 || target >= self.maxVars || borrower < 0 || borrower >= self.maxVars) return;
    if (self.mayMovedFreedPtr[target] != 0) {
      self.recordViolation(OwnershipViolationCode.UseAfterMove, target);
      return;
    }
    if (self.activeMutBorrowerPtr[target] >= 0 || self.activeSharedMaskPtr[target] != 0) {
      self.recordViolation(OwnershipViolationCode.MutAlias, target);
      return;
    }
    self.activeMutBorrowerPtr[target] = borrower;
    self.statePtr[target] = OwnershipState.BorrowedMut as i32;
    self.borrowTargetPtr[borrower] = target;
  }

  export fn sharedBorrow(self: ptr<OwnershipBorrowAnalyzer>, borrower: i32, target: i32): void {
    if (target < 0 || target >= self.maxVars || borrower < 0 || borrower >= 31) return;
    if (self.mayMovedFreedPtr[target] != 0) {
      self.recordViolation(OwnershipViolationCode.UseAfterMove, target);
      return;
    }
    if (self.activeMutBorrowerPtr[target] >= 0) {
      self.recordViolation(OwnershipViolationCode.MutAlias, target);
      return;
    }
    self.activeSharedMaskPtr[target] |= (1 as u32) << (borrower as u32);
    self.statePtr[target] = OwnershipState.BorrowedShared as i32;
    self.borrowTargetPtr[borrower] = target;
  }

  export fn endBorrow(self: ptr<OwnershipBorrowAnalyzer>, borrower: i32): void {
    if (borrower < 0 || borrower >= self.maxVars) return;
    let target: i32 = self.borrowTargetPtr[borrower];
    if (target < 0) return;
    if (self.activeMutBorrowerPtr[target] == borrower) self.activeMutBorrowerPtr[target] = -1;
    if (borrower < 31) self.activeSharedMaskPtr[target] &= ~((1 as u32) << (borrower as u32));
    if (self.activeMutBorrowerPtr[target] < 0 && self.activeSharedMaskPtr[target] == 0 && self.mayMovedFreedPtr[target] == 0) {
      self.statePtr[target] = OwnershipState.Owned as i32;
    }
    self.borrowTargetPtr[borrower] = -1;
  }

  export fn checkFunctionExit(self: ptr<OwnershipBorrowAnalyzer>): i32 {
    let before: i32 = self.violationCount;
    for (let v: i32 = 0; v < self.maxVars; v += 1) {
      if (self.originPtr[v] == (OwnershipOrigin.Heap as i32) && self.allocIdPtr[v] >= 0 &&
          self.statePtr[v] != (OwnershipState.Freed as i32) && self.statePtr[v] != (OwnershipState.Moved as i32) &&
          self.escapedPtr[v] == 0) {
        self.recordViolation(OwnershipViolationCode.Leak, v);
      }
    }
    return self.violationCount - before;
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

  export fn create(cap: i32, canBeNull: bool, canBeUninit: bool): ptr<AbstractPtrVal> {
    let c: i32 = cap > 4 ? cap : 8;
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

  export fn ptrTo(loc: MemLocId, field: i32, offset: Interval, canBeNull: bool): ptr<AbstractPtrVal> {
    let p: ptr<AbstractPtrVal> = AbstractPtrVal.create(4, canBeNull, false);
    p.targetLocsPtr[0] = loc as i32;
    p.targetFieldsPtr[0] = field;
    p.offsetLoPtr[0] = offset.lo;
    p.offsetHiPtr[0] = offset.hi;
    p.targetCount = 1;
    return p;
  }

  export fn domainJoin(self: ptr<AbstractPtrVal>, other: ptr<AbstractPtrVal>): ptr<AbstractPtrVal> {
    let out: ptr<AbstractPtrVal> = AbstractPtrVal.create(self.targetCount + other.targetCount + 2, self.canBeNull || other.canBeNull, self.canBeUninit || other.canBeUninit);
    for (let i: i32 = 0; i < self.targetCount; i += 1) {
      out.targetLocsPtr[i] = self.targetLocsPtr[i];
      out.targetFieldsPtr[i] = self.targetFieldsPtr[i];
      out.offsetLoPtr[i] = self.offsetLoPtr[i];
      out.offsetHiPtr[i] = self.offsetHiPtr[i];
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

  export fn create(maxLocs: i32, maxSlots: i32): ptr<MemoryStoreState> {
    let ml: i32 = maxLocs > 8 ? maxLocs : 32;
    let ms: i32 = maxSlots > 8 ? maxSlots : 64;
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

  export fn allocLocation(self: ptr<MemoryStoreState>, loc: MemLocId, kind: MemLocKind, isSummary: bool): void {
    let li: i32 = loc as i32;
    if (li < 0 || li >= self.maxLocs) return;
    self.locKindPtr[li] = kind as i32;
    self.locLivenessPtr[li] = AllocLiveness.Alive as i32;
    self.locSummaryPtr[li] = isSummary ? 1 : 0;
  }

  export fn writeSlot(self: ptr<MemoryStoreState>, slot: MemSlotId, val: ptr<AbstractPtrVal>, forceWeak: bool): void {
    let si: i32 = slot as i32;
    if (si < 0 || si >= self.maxSlots) return;
    if (forceWeak && self.slotValPtr[si] != 0) {
      let curVal: ptr<AbstractPtrVal> = self.slotValPtr[si] as ptr<AbstractPtrVal>;
      self.slotValPtr[si] = curVal.domainJoin(val) as usize;
    } else {
      self.slotValPtr[si] = val as usize;
    }
  }

  export fn derefRead(self: ptr<MemoryStoreState>, ptrVal: ptr<AbstractPtrVal>): ptr<DerefCheckReport> {
    let rep: ptr<DerefCheckReport> = stdAlloc(sizeof(DerefCheckReport) as i32) as ptr<DerefCheckReport>;
    rep.mayBeNull = ptrVal.canBeNull;
    rep.definiteNull = ptrVal.targetCount == 0 && ptrVal.canBeNull && !ptrVal.canBeUninit;
    rep.mayBeUninit = ptrVal.canBeUninit;
    let mayFreed: bool = false;
    let allFreed: bool = ptrVal.targetCount > 0;
    for (let i: i32 = 0; i < ptrVal.targetCount; i += 1) {
      let lid: i32 = ptrVal.targetLocsPtr[i];
      if (lid >= 0 && lid < self.maxLocs) {
        let lv: AllocLiveness = self.locLivenessPtr[lid] as AllocLiveness;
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

  export fn freePointer(self: ptr<MemoryStoreState>, ptrVal: ptr<AbstractPtrVal>): bool {
    let doubleFree: bool = false;
    let isMulti: bool = ptrVal.targetCount > 1;
    for (let i: i32 = 0; i < ptrVal.targetCount; i += 1) {
      let lid: i32 = ptrVal.targetLocsPtr[i];
      if (lid < 0 || lid >= self.maxLocs) continue;
      let lv: AllocLiveness = self.locLivenessPtr[lid] as AllocLiveness;
      if (lv == AllocLiveness.Freed || lv == AllocLiveness.MaybeFreed) doubleFree = true;
      self.locLivenessPtr[lid] = (isMulti || self.locSummaryPtr[lid] != 0) ? (AllocLiveness.MaybeFreed as i32) : (AllocLiveness.Freed as i32);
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

  export fn create(numNodes: i32): ptr<CallGraph> {
    let n: i32 = numNodes > 0 ? numNodes : 1;
    let cg: ptr<CallGraph> = stdAlloc(sizeof(CallGraph) as i32) as ptr<CallGraph>;
    cg.numNodes = n;
    cg.adjMatPtr = stdAlloc(n * n) as ptr<u8>;
    for (let i: i32 = 0; i < n * n; i += 1) cg.adjMatPtr[i] = 0;
    return cg;
  }

  export fn addEdge(self: ptr<CallGraph>, caller: CallNodeId, callee: CallNodeId): void {
    let u: i32 = caller as i32;
    let v: i32 = callee as i32;
    if (u >= 0 && u < self.numNodes && v >= 0 && v < self.numNodes) {
      self.adjMatPtr[u * self.numNodes + v] = 1;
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

export fn computeCallGraphSccs(cg: ptr<CallGraph>): ptr<SccDecomposition> {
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

fn tarjanStrongConnect(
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

  export fn create(numVars: i32): ptr<RelationalSummary> {
    let nv: i32 = numVars > 1 ? numVars : 2;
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

  export fn addLinearConstraint(self: ptr<RelationalSummary>, coeffsPtr: ptr<f64>, rhs: f64): void {
    if (self.consCount >= self.consCap) return;
    let off: i32 = self.consCount * self.numVars;
    for (let i: i32 = 0; i < self.numVars; i += 1) self.consCoeffsPtr[off + i] = coeffsPtr[i];
    self.consRhsPtr[self.consCount] = rhs;
    self.consCount += 1;
  }

  // Contracts caller variable intervals [callerLo, callerHi] against relational summary + propagates float errors
  export fn applyToCaller(
    self: ptr<RelationalSummary>,
    callerLoPtr: ptr<f64>,
    callerHiPtr: ptr<f64>,
    callerErrPtr: ptr<f64>,
    maxIters: i32,
  ): bool {
    let nv: i32 = self.numVars;
    let retIdx: i32 = nv - 1;
    callerLoPtr[retIdx] = fmax(callerLoPtr[retIdx], self.returnInterval.lo);
    callerHiPtr[retIdx] = fmin(callerHiPtr[retIdx], self.returnInterval.hi);
    if (callerLoPtr[retIdx] > callerHiPtr[retIdx]) return false;

    for (let iter: i32 = 0; iter < maxIters; iter += 1) {
      let changed: bool = false;
      for (let ci: i32 = 0; ci < self.consCount; ci += 1) {
        let off: i32 = ci * nv;
        let rhs: f64 = self.consRhsPtr[ci];
        for (let tv: i32 = 0; tv < nv; tv += 1) {
          let tc: f64 = self.consCoeffsPtr[off + tv];
          if (fabs(tc) <= 1.0e-12) continue;
          let restMin: f64 = 0.0;
          let unb: bool = false;
          for (let ov: i32 = 0; ov < nv; ov += 1) {
            if (ov == tv) continue;
            let oc: f64 = self.consCoeffsPtr[off + ov];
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
        totErr += fabs(self.errScalePtr[i]) * fmax(0.0, callerErrPtr[i]) + fmax(0.0, self.errAddPtr[i]);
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
fn gcdAffine(a: i32, b: i32): i32 {
  let x: i32 = a < 0 ? -a : a;
  let y: i32 = b < 0 ? -b : b;
  while (y != 0) {
    let t: i32 = x % y;
    x = y;
    y = t;
  }
  return x;
}

// Tests whether c1 * i + d1 == c2 * j + d2 has a solution with i, j in loopBounds and i != j.
export fn analyzeAffineDependence(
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
    let l: i32 = ivIsFinite(loopBounds.lo) ? (ceilF64(loopBounds.lo) as i32) : 1;
    let u: i32 = ivIsFinite(loopBounds.hi) ? (floorF64(loopBounds.hi) as i32) : (l + 1);
    res.dependent = true;
    if (u > l) { res.hasWitness = true; res.witnessI = l; res.witnessJ = l + 1; }
    return res;
  }

  // 1. GCD / Congruence test
  let g: i32 = gcdAffine(c1In, c2In);
  if (g > 0) {
    let cw: CongruenceVal = CongruenceVal.make((c1In < 0 ? -c1In : c1In) as i64, d1In as i64);
    let cr: CongruenceVal = CongruenceVal.make((c2In < 0 ? -c2In : c2In) as i64, d2In as i64);
    if (cw.meet(cr).isBottom() || (rhs % g) != 0) {
      res.reason = DepDisjointReason.GcdDisjoint;
      return res;
    }
  }

  // 2. Banerjee / Interval bounds test
  if (finiteBounds) {
    let L: i32 = ceilF64(loopBounds.lo) as i32;
    let U: i32 = floorF64(loopBounds.hi) as i32;
    let minC1: i32 = c1In >= 0 ? c1In * L : c1In * U;
    let maxC1: i32 = c1In >= 0 ? c1In * U : c1In * L;
    let minNegC2: i32 = -c2In >= 0 ? -c2In * L : -c2In * U;
    let maxNegC2: i32 = -c2In >= 0 ? -c2In * U : -c2In * L;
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
            res.witnessJ = i == L ? (L + 1) : L;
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
