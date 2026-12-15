// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-Memory Stratified Datalog Engine, DPLL SAT Solver, & Type-System Reasoner
// Ported from packages/dsl/src/codegen/runtime/typesys/{datalog_engine,sat}.ts & typesys/reasoner.ts
import { alloc } from "../stage0/arena";

export const DL_FACT_STRIDE: i32 = 4;
export const DL_PRED_SUBCLASS_OF: u32 = 0x53554243; // "SUBC"

export struct DatalogRule {
  headPred: u32;
  headVar0: i32;
  headVar1: i32;
  headVar2: i32;
  b1Pred: u32;
  b1Var0: i32;
  b1Var1: i32;
  b2Pred: u32;
  b2Var0: i32;
  b2Var1: i32;
  negPred: u32;
}

export struct DatalogEngine {
  factsPtr: ptr<u32>;
  factCount: i32;
  factCap: i32;
  hashTablePtr: ptr<i32>; // 1-based fact index
  hashCap: i32;
  predHeadPtr: ptr<i32>;  // 1-based fact index
  predNextPtr: ptr<i32>;  // 1-based next fact index
  predMask: u32;
  rulesPtr: usize;
  ruleCount: i32;
  ruleCap: i32;
  subtypeRuleAdded: i32;
}

function dlHashKey(pred: u32, a0: u32, a1: u32, a2: u32, cap: i32): i32 {
  let h: u32 = pred;
  h = h ^ (a0 * 2654435761);
  h = h ^ (a1 * 2246822519);
  h = h ^ (a2 * 3266489917);
  return (h % (cap as u32)) as i32;
}

export function datalogNew(): usize {
  let fCap: i32 = 1024;
  let hCap: i32 = 4096;
  let pCap: i32 = 512;
  let rCap: i32 = 64;
  let ptr: usize = alloc(sizeof(DatalogEngine));
  let dl: DatalogEngine = changetype<DatalogEngine>(ptr);
  dl.factsPtr = alloc(fCap * DL_FACT_STRIDE * 4) as ptr<u32>;
  dl.factCount = 0;
  dl.factCap = fCap;
  dl.hashTablePtr = alloc(hCap * 4) as ptr<i32>;
  dl.hashCap = hCap;
  for (let i: i32 = 0; i < hCap; i++) dl.hashTablePtr[i] = 0;
  dl.predHeadPtr = alloc(pCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < pCap; i++) dl.predHeadPtr[i] = 0;
  dl.predNextPtr = alloc(fCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < fCap; i++) dl.predNextPtr[i] = 0;
  dl.predMask = (pCap - 1) as u32;
  dl.rulesPtr = alloc(rCap * sizeof(DatalogRule));
  dl.ruleCount = 0;
  dl.ruleCap = rCap;
  dl.subtypeRuleAdded = 0;
  return ptr;
}

function dlFindFact(dl: DatalogEngine, pred: u32, a0: u32, a1: u32, a2: u32): i32 {
  let hk: i32 = dlHashKey(pred, a0, a1, a2, dl.hashCap);
  let guard: i32 = 0;
  while (guard < dl.hashCap) {
    let slot: i32 = dl.hashTablePtr[hk];
    if (slot == 0) return -1;
    let off: i32 = (slot - 1) * DL_FACT_STRIDE;
    if (
      dl.factsPtr[off + 0] == pred &&
      dl.factsPtr[off + 1] == a0 &&
      dl.factsPtr[off + 2] == a1 &&
      dl.factsPtr[off + 3] == a2
    ) {
      return slot - 1;
    }
    hk = (hk + 1) % dl.hashCap;
    guard += 1;
  }
  return -1;
}

export function datalogFactExists(dlPtr: usize, pred: u32, a0: u32, a1: u32, a2: u32): bool {
  if (dlPtr == 0) return false;
  let dl: DatalogEngine = changetype<DatalogEngine>(dlPtr);
  return dlFindFact(dl, pred, a0, a1, a2) >= 0;
}

function dlRehash(dl: DatalogEngine): void {
  let newHCap: i32 = dl.hashCap * 2;
  let newHt: ptr<i32> = alloc(newHCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < newHCap; i++) newHt[i] = 0;
  for (let i: i32 = 0; i < dl.factCount; i++) {
    let off: i32 = i * DL_FACT_STRIDE;
    let hk: i32 = dlHashKey(dl.factsPtr[off], dl.factsPtr[off + 1], dl.factsPtr[off + 2], dl.factsPtr[off + 3], newHCap);
    while (newHt[hk] != 0) {
      hk = (hk + 1) % newHCap;
    }
    newHt[hk] = i + 1;
  }
  dl.hashTablePtr = newHt;
  dl.hashCap = newHCap;
}

export function datalogAddFact(dlPtr: usize, pred: u32, a0: u32, a1: u32, a2: u32): i32 {
  if (dlPtr == 0 || pred == 0) return -1;
  let dl: DatalogEngine = changetype<DatalogEngine>(dlPtr);
  let existing: i32 = dlFindFact(dl, pred, a0, a1, a2);
  if (existing >= 0) return existing;

  if (dl.factCount >= dl.factCap) {
    let newCap: i32 = dl.factCap * 2;
    let newFacts: ptr<u32> = alloc(newCap * DL_FACT_STRIDE * 4) as ptr<u32>;
    let newNext: ptr<i32> = alloc(newCap * 4) as ptr<i32>;
    let words: i32 = dl.factCount * DL_FACT_STRIDE;
    for (let i: i32 = 0; i < words; i++) newFacts[i] = dl.factsPtr[i];
    for (let i: i32 = 0; i < dl.factCount; i++) newNext[i] = dl.predNextPtr[i];
    for (let i: i32 = dl.factCount; i < newCap; i++) newNext[i] = 0;
    dl.factsPtr = newFacts;
    dl.predNextPtr = newNext;
    dl.factCap = newCap;
  }
  if (dl.factCount * 2 >= dl.hashCap) {
    dlRehash(dl);
  }

  let fIdx: i32 = dl.factCount;
  dl.factCount += 1;
  let off: i32 = fIdx * DL_FACT_STRIDE;
  dl.factsPtr[off + 0] = pred;
  dl.factsPtr[off + 1] = a0;
  dl.factsPtr[off + 2] = a1;
  dl.factsPtr[off + 3] = a2;

  let hk: i32 = dlHashKey(pred, a0, a1, a2, dl.hashCap);
  while (dl.hashTablePtr[hk] != 0) {
    hk = (hk + 1) % dl.hashCap;
  }
  dl.hashTablePtr[hk] = fIdx + 1;

  let pSlot: i32 = (pred & dl.predMask) as i32;
  dl.predNextPtr[fIdx] = dl.predHeadPtr[pSlot];
  dl.predHeadPtr[pSlot] = fIdx + 1;
  return fIdx;
}

export function datalogAddRule(
  dlPtr: usize,
  headPred: u32,
  headVar0: i32,
  headVar1: i32,
  headVar2: i32,
  b1Pred: u32,
  b1Var0: i32,
  b1Var1: i32,
  b2Pred: u32,
  b2Var0: i32,
  b2Var1: i32,
  negPred: u32
): i32 {
  if (dlPtr == 0) return -1;
  let dl: DatalogEngine = changetype<DatalogEngine>(dlPtr);
  if (dl.ruleCount >= dl.ruleCap) {
    let newCap: i32 = dl.ruleCap * 2;
    let newBuf: usize = alloc(newCap * sizeof(DatalogRule));
    let bytes: i32 = dl.ruleCount * sizeof(DatalogRule);
    for (let i: i32 = 0; i < bytes; i++) {
      store<u8>(newBuf + (i as usize), load<u8>(dl.rulesPtr + (i as usize)));
    }
    dl.rulesPtr = newBuf;
    dl.ruleCap = newCap;
  }
  let idx: i32 = dl.ruleCount;
  dl.ruleCount += 1;
  let r: DatalogRule = changetype<DatalogRule>(dl.rulesPtr + ((idx * sizeof(DatalogRule)) as usize));
  r.headPred = headPred;
  r.headVar0 = headVar0;
  r.headVar1 = headVar1;
  r.headVar2 = headVar2;
  r.b1Pred = b1Pred;
  r.b1Var0 = b1Var0;
  r.b1Var1 = b1Var1;
  r.b2Pred = b2Pred;
  r.b2Var0 = b2Var0;
  r.b2Var1 = b2Var1;
  r.negPred = negPred;
  return idx;
}

function dlEvalRuleRange(
  dlPtr: usize,
  dl: DatalogEngine,
  r: DatalogRule,
  deltaStart: i32,
  deltaEnd: i32,
  env: ptr<u32>
): void {
  let pSlot1: i32 = (r.b1Pred & dl.predMask) as i32;
  let cur1: i32 = dl.predHeadPtr[pSlot1];
  while (cur1 != 0) {
    let f1: i32 = cur1 - 1;
    cur1 = dl.predNextPtr[f1];
    if (f1 < deltaStart || f1 >= deltaEnd) continue;
    let off1: i32 = f1 * DL_FACT_STRIDE;
    if (dl.factsPtr[off1] != r.b1Pred) continue;

    let a10: u32 = dl.factsPtr[off1 + 1];
    let a11: u32 = dl.factsPtr[off1 + 2];
    if (r.b1Var0 == r.b1Var1 && a10 != a11) continue;

    env[r.b1Var0] = a10;
    env[r.b1Var1] = a11;

    if (r.b2Pred == 0) {
      let ha0: u32 = r.headVar0 >= 0 ? env[r.headVar0] : 0;
      let ha1: u32 = r.headVar1 >= 0 ? env[r.headVar1] : 0;
      let ha2: u32 = r.headVar2 >= 0 ? env[r.headVar2] : 0;
      if (r.negPred == 0 || dlFindFact(dl, r.negPred, ha0, ha1, 0) < 0) {
        datalogAddFact(dlPtr, r.headPred, ha0, ha1, ha2);
      }
    } else {
      let pSlot2: i32 = (r.b2Pred & dl.predMask) as i32;
      let cur2: i32 = dl.predHeadPtr[pSlot2];
      while (cur2 != 0) {
        let f2: i32 = cur2 - 1;
        cur2 = dl.predNextPtr[f2];
        if (f2 >= deltaEnd) continue;
        let off2: i32 = f2 * DL_FACT_STRIDE;
        if (dl.factsPtr[off2] != r.b2Pred) continue;

        let a20: u32 = dl.factsPtr[off2 + 1];
        let a21: u32 = dl.factsPtr[off2 + 2];
        if (r.b2Var0 == r.b1Var0 && a20 != env[r.b1Var0]) continue;
        if (r.b2Var0 == r.b1Var1 && a20 != env[r.b1Var1]) continue;
        if (r.b2Var1 == r.b1Var0 && a21 != env[r.b1Var0]) continue;
        if (r.b2Var1 == r.b1Var1 && a21 != env[r.b1Var1]) continue;
        if (r.b2Var0 == r.b2Var1 && a20 != a21) continue;

        env[r.b2Var0] = a20;
        env[r.b2Var1] = a21;
        let ha0: u32 = r.headVar0 >= 0 ? env[r.headVar0] : 0;
        let ha1: u32 = r.headVar1 >= 0 ? env[r.headVar1] : 0;
        let ha2: u32 = r.headVar2 >= 0 ? env[r.headVar2] : 0;
        if (r.negPred == 0 || dlFindFact(dl, r.negPred, ha0, ha1, 0) < 0) {
          datalogAddFact(dlPtr, r.headPred, ha0, ha1, ha2);
        }
      }
    }
  }
}

export function datalogSolve(dlPtr: usize, maxIter: i32): i32 {
  if (dlPtr == 0) return 0;
  let dl: DatalogEngine = changetype<DatalogEngine>(dlPtr);
  let limit: i32 = maxIter > 0 ? maxIter : 100;
  let deltaStart: i32 = 0;
  let deltaEnd: i32 = dl.factCount;
  let env: ptr<u32> = alloc(16 * 4) as ptr<u32>;
  let iter: i32 = 0;

  while (iter < limit && deltaStart < deltaEnd) {
    let prevEnd: i32 = dl.factCount;
    for (let rIdx: i32 = 0; rIdx < dl.ruleCount; rIdx++) {
      let r: DatalogRule = changetype<DatalogRule>(dl.rulesPtr + ((rIdx * sizeof(DatalogRule)) as usize));
      dlEvalRuleRange(dlPtr, dl, r, deltaStart, deltaEnd, env);
    }
    deltaStart = prevEnd;
    deltaEnd = dl.factCount;
    iter += 1;
  }
  return dl.factCount;
}

// --- DPLL SAT Solver ---

export const SAT_UNASSIGNED: i32 = 0;
export const SAT_TRUE: i32 = 1;
export const SAT_FALSE: i32 = 2;

export struct SatClause {
  size: i32;
  litsPtr: ptr<u32>;
}

export struct SatSolver {
  numVars: i32;
  assignPtr: ptr<i32>;
  levelPtr: ptr<i32>;
  trailPtr: ptr<u32>;
  trailTop: i32;
  propTop: i32;
  decLevel: i32;
  clausesPtr: usize;
  clauseCount: i32;
  clauseCap: i32;
  unsatOnInit: i32;
}

export function satNew(numVars: i32): usize {
  let nv: i32 = numVars > 0 ? numVars : 16;
  let cCap: i32 = 128;
  let ptr: usize = alloc(sizeof(SatSolver));
  let s: SatSolver = changetype<SatSolver>(ptr);
  s.numVars = nv;
  s.assignPtr = alloc((nv + 1) * 4) as ptr<i32>;
  s.levelPtr = alloc((nv + 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i <= nv; i++) {
    s.assignPtr[i] = SAT_UNASSIGNED;
    s.levelPtr[i] = 0;
  }
  s.trailPtr = alloc((nv + 1) * 4) as ptr<u32>;
  s.trailTop = 0;
  s.propTop = 0;
  s.decLevel = 0;
  s.clausesPtr = alloc(cCap * sizeof(SatClause));
  s.clauseCount = 0;
  s.clauseCap = cCap;
  s.unsatOnInit = 0;
  return ptr;
}

function satLitVal(s: SatSolver, lit: u32): i32 {
  let v: i32 = (lit >> 1) as i32;
  if (v <= 0 || v > s.numVars) return SAT_UNASSIGNED;
  let asgn: i32 = s.assignPtr[v];
  if (asgn == SAT_UNASSIGNED) return SAT_UNASSIGNED;
  let sign: u32 = lit & 1;
  if (sign == 0) return asgn;
  return asgn == SAT_TRUE ? SAT_FALSE : SAT_TRUE;
}

function satAssign(s: SatSolver, lit: u32): bool {
  let v: i32 = (lit >> 1) as i32;
  if (v <= 0 || v > s.numVars) return false;
  let sign: u32 = lit & 1;
  let targetVal: i32 = sign == 0 ? SAT_TRUE : SAT_FALSE;
  let cur: i32 = s.assignPtr[v];
  if (cur == SAT_UNASSIGNED) {
    s.assignPtr[v] = targetVal;
    s.levelPtr[v] = s.decLevel;
    s.trailPtr[s.trailTop] = lit;
    s.trailTop += 1;
    return true;
  }
  return cur == targetVal;
}

export function satAddClause(satPtr: usize, litsPtr: ptr<u32>, len: i32): bool {
  if (satPtr == 0 || len <= 0) return false;
  let s: SatSolver = changetype<SatSolver>(satPtr);
  if (len == 1) {
    if (!satAssign(s, litsPtr[0])) {
      s.unsatOnInit = 1;
      return false;
    }
    return true;
  }
  if (s.clauseCount >= s.clauseCap) {
    let newCap: i32 = s.clauseCap * 2;
    let newBuf: usize = alloc(newCap * sizeof(SatClause));
    let bytes: i32 = s.clauseCount * sizeof(SatClause);
    for (let i: i32 = 0; i < bytes; i++) {
      store<u8>(newBuf + (i as usize), load<u8>(s.clausesPtr + (i as usize)));
    }
    s.clausesPtr = newBuf;
    s.clauseCap = newCap;
  }
  let idx: i32 = s.clauseCount;
  s.clauseCount += 1;
  let cl: SatClause = changetype<SatClause>(s.clausesPtr + ((idx * sizeof(SatClause)) as usize));
  cl.size = len;
  cl.litsPtr = alloc(len * 4) as ptr<u32>;
  for (let i: i32 = 0; i < len; i++) {
    cl.litsPtr[i] = litsPtr[i];
  }
  return true;
}

function satPropagate(s: SatSolver): bool {
  let changed: bool = true;
  while (changed) {
    changed = false;
    for (let i: i32 = 0; i < s.clauseCount; i++) {
      let cl: SatClause = changetype<SatClause>(s.clausesPtr + ((i * sizeof(SatClause)) as usize));
      let sat: bool = false;
      let unassignedCount: i32 = 0;
      let lastUnassigned: u32 = 0;
      for (let k: i32 = 0; k < cl.size; k++) {
        let lit: u32 = cl.litsPtr[k];
        let val: i32 = satLitVal(s, lit);
        if (val == SAT_TRUE) {
          sat = true;
          break;
        }
        if (val == SAT_UNASSIGNED) {
          unassignedCount += 1;
          lastUnassigned = lit;
        }
      }
      if (!sat) {
        if (unassignedCount == 0) return false; // conflict
        if (unassignedCount == 1) {
          if (!satAssign(s, lastUnassigned)) return false;
          changed = true;
        }
      }
    }
  }
  return true;
}

function satBacktrack(s: SatSolver, level: i32): void {
  while (s.trailTop > 0) {
    let lit: u32 = s.trailPtr[s.trailTop - 1];
    let v: i32 = (lit >> 1) as i32;
    if (s.levelPtr[v] <= level) break;
    s.assignPtr[v] = SAT_UNASSIGNED;
    s.levelPtr[v] = 0;
    s.trailTop -= 1;
  }
  s.decLevel = level;
}

function satDpllRec(s: SatSolver): bool {
  if (!satPropagate(s)) return false;

  let nextVar: i32 = 0;
  for (let v: i32 = 1; v <= s.numVars; v++) {
    if (s.assignPtr[v] == SAT_UNASSIGNED) {
      nextVar = v;
      break;
    }
  }
  if (nextVar == 0) return true; // all variables assigned without conflict

  let savedLevel: i32 = s.decLevel;
  s.decLevel = savedLevel + 1;

  // Try TRUE
  satAssign(s, (nextVar as u32) << 1);
  if (satDpllRec(s)) return true;
  satBacktrack(s, savedLevel);

  // Try FALSE
  s.decLevel = savedLevel + 1;
  satAssign(s, ((nextVar as u32) << 1) | 1);
  if (satDpllRec(s)) return true;
  satBacktrack(s, savedLevel);

  return false;
}

export function satSolve(satPtr: usize): bool {
  if (satPtr == 0) return false;
  let s: SatSolver = changetype<SatSolver>(satPtr);
  if (s.unsatOnInit != 0) return false;
  return satDpllRec(s);
}

export function satGetValue(satPtr: usize, varIdx: i32): i32 {
  if (satPtr == 0) return SAT_UNASSIGNED;
  let s: SatSolver = changetype<SatSolver>(satPtr);
  if (varIdx <= 0 || varIdx > s.numVars) return SAT_UNASSIGNED;
  return s.assignPtr[varIdx];
}

// --- Type-System Reasoner ---

export function reasonerAddSubtype(dlPtr: usize, subTypeHash: u32, superTypeHash: u32): void {
  if (dlPtr == 0) return;
  let dl: DatalogEngine = changetype<DatalogEngine>(dlPtr);
  if (dl.subtypeRuleAdded == 0) {
    // subClassOf(X, Z) :- subClassOf(X, Y), subClassOf(Y, Z)
    datalogAddRule(dlPtr, DL_PRED_SUBCLASS_OF, 0, 2, -1, DL_PRED_SUBCLASS_OF, 0, 1, DL_PRED_SUBCLASS_OF, 1, 2, 0);
    dl.subtypeRuleAdded = 1;
  }
  datalogAddFact(dlPtr, DL_PRED_SUBCLASS_OF, subTypeHash, superTypeHash, 0);
}

export function reasonerCheckSubtype(dlPtr: usize, subTypeHash: u32, superTypeHash: u32): bool {
  if (subTypeHash == superTypeHash) return true;
  if (dlPtr == 0) return false;
  if (datalogFactExists(dlPtr, DL_PRED_SUBCLASS_OF, subTypeHash, superTypeHash, 0)) return true;
  datalogSolve(dlPtr, 64);
  return datalogFactExists(dlPtr, DL_PRED_SUBCLASS_OF, subTypeHash, superTypeHash, 0);
}
