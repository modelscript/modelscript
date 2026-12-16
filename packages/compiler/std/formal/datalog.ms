// SPDX-License-Identifier: AGPL-3.0-or-later
// Stratified Semi-Naive Datalog Engine with PosBool Provenance in Pure Linear Memory.
import { stdAlloc } from "../alloc/arena";

export const DL_RULE_JOIN: i32 = 0;
export const DL_RULE_NEG: i32 = 1;
export const DL_MAX_PREDS: i32 = 256;
export const DL_MAX_ITERS: i32 = 1024;

// Fact layout (32 bytes per fact)
export struct DlFact {
  pred: i32;      // 0 = tombstoned / empty, > 0 = predicate ID
  arg1: i32;
  arg2: i32;
  arg3: i32;
  prov: i32;      // PosBool provenance bitmask
  genIter: i32;   // Semi-naive iteration in which fact was derived/updated
  predNext: i32;  // 1-based next fact index in per-predicate list
  pad: i32;
}

// Rule layout (52 bytes -> pad to 56 bytes per rule)
export struct DlRule {
  kind: i32;       // DL_RULE_JOIN or DL_RULE_NEG
  stratum: i32;
  headPred: i32;
  b1Pred: i32;     // posPred for NEG
  b2Pred: i32;     // negPred for NEG (< 0 => single-premise projection)
  join1Slot1: i32; // 1..3 on b1, 0 = unused
  join1Slot2: i32; // 1..3 on b2, 0 = unused
  join2Slot1: i32; // 1..3 on b1, 0 = unused
  join2Slot2: i32; // 1..3 on b2, 0 = unused
  h1Src: i32;      // 0 = 0, 1..3 = b1.arg1..3, 4..6 = b2.arg1..3
  h2Src: i32;
  h3Src: i32;
  pad: i32;
}

export enum DatalogStatus {
  Fixpoint = 0,
  Derived = 1,
  CapacityFull = -1,
  Invalid = -2,
}

export struct DatalogEngine {
  factsPtr: usize;
  factCount: i32;
  factCap: i32;
  hashPtr: usize;
  hashMask: i32;
  predHeadPtr: usize;
  rulesPtr: usize;
  ruleCount: i32;
  ruleCap: i32;
  maxStratum: i32;
  curIter: i32;

  fn create(maxFacts: i32, maxRules: i32): ptr<DatalogEngine> {
    return dlNew(maxFacts, maxRules) as ptr<DatalogEngine>;
  }

  fn addFact(self: ptr<DatalogEngine>, pred: i32, a1: i32, a2: i32, a3: i32, prov: i32): i32 {
    return dlAddFact(self as usize, pred, a1, a2, a3, prov);
  }

  fn findFact(self: ptr<DatalogEngine>, pred: i32, a1: i32, a2: i32, a3: i32): i32 {
    return dlFindFact(self as usize, pred, a1, a2, a3);
  }

  fn factProv(self: ptr<DatalogEngine>, factIdx: i32): i32 {
    return dlFactProv(self as usize, factIdx);
  }

  fn factCount(self: ptr<DatalogEngine>): i32 {
    return dlFactCount(self as usize);
  }

  fn retractToken(self: ptr<DatalogEngine>, tokenId: i32): i32 {
    return dlRetractToken(self as usize, tokenId);
  }

  fn addJoinRule(
    self: ptr<DatalogEngine>,
    stratum: i32,
    headPred: i32,
    b1Pred: i32,
    b2Pred: i32,
    b1JoinSlot: i32,
    b2JoinSlot: i32,
    h1Src: i32,
    h2Src: i32,
    h3Src: i32
  ): i32 {
    return dlAddJoinRule(
      self as usize,
      stratum,
      headPred,
      b1Pred,
      b2Pred,
      b1JoinSlot,
      b2JoinSlot,
      h1Src,
      h2Src,
      h3Src
    );
  }

  fn addNegRule(
    self: ptr<DatalogEngine>,
    stratum: i32,
    headPred: i32,
    posPred: i32,
    negPred: i32,
    posSlot1: i32,
    negSlot1: i32,
    posSlot2: i32,
    negSlot2: i32,
    h1Src: i32,
    h2Src: i32,
    h3Src: i32
  ): i32 {
    return dlAddNegRule(
      self as usize,
      stratum,
      headPred,
      posPred,
      negPred,
      posSlot1,
      negSlot1,
      posSlot2,
      negSlot2,
      h1Src,
      h2Src,
      h3Src
    );
  }

  fn evalFixedPoint(self: ptr<DatalogEngine>): i32 {
    return dlEvalFixedPoint(self as usize);
  }

  fn evalStatus(self: ptr<DatalogEngine>): DatalogStatus {
    if ((self as usize) == (0 as usize)) return (-2) as DatalogStatus;
    let derived: i32 = dlEvalFixedPoint(self as usize);
    if (self.factCount >= self.factCap) return (-1) as DatalogStatus;
    if (derived > 0) return 1 as DatalogStatus;
    return 0 as DatalogStatus;
  }
}

function dlNextPow2(v: i32): i32 {
  let p: i32 = 64;
  while (p < v && p < 1048576) {
    p = p * 2;
  }
  return p;
}

function dlHash(pred: i32, a1: i32, a2: i32, a3: i32): i32 {
  let h: i32 = (pred * 73856093) ^ (a1 * 19349663) ^ (a2 * 83492791) ^ (a3 * 297121507);
  return h & 0x7fffffff;
}

@unsafe
function dlFactPtr(dbPtr: usize, idx: i32): usize {
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  return db.factsPtr + ((idx * 32) as usize);
}

@unsafe
function dlRulePtr(dbPtr: usize, idx: i32): usize {
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  return db.rulesPtr + ((idx * 52) as usize);
}

@unsafe
export function dlNew(maxFacts: i32, maxRules: i32): usize {
  let fc: i32 = maxFacts > 16 ? maxFacts : 256;
  let rc: i32 = maxRules > 8 ? maxRules : 64;
  let hCap: i32 = dlNextPow2(fc * 2);

  let dbPtr: usize = stdAlloc(sizeof(DatalogEngine));
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  db.factCap = fc;
  db.factCount = 0;
  db.factsPtr = stdAlloc(fc * 32);

  db.hashMask = hCap - 1;
  db.hashPtr = stdAlloc(hCap * 4);
  for (let i: i32 = 0; i < hCap; i++) {
    store<i32>(db.hashPtr + ((i * 4) as usize), 0);
  }

  db.predHeadPtr = stdAlloc(DL_MAX_PREDS * 4);
  for (let i: i32 = 0; i < DL_MAX_PREDS; i++) {
    store<i32>(db.predHeadPtr + ((i * 4) as usize), 0);
  }

  db.ruleCap = rc;
  db.ruleCount = 0;
  db.rulesPtr = stdAlloc(rc * 52);
  db.maxStratum = 0;
  db.curIter = 0;
  return dbPtr;
}

@unsafe
export function dlFindFact(dbPtr: usize, pred: i32, a1: i32, a2: i32, a3: i32): i32 {
  if (dbPtr == 0 || pred <= 0) return -1;
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  let slot: i32 = dlHash(pred, a1, a2, a3) & db.hashMask;
  let guard: i32 = 0;
  let cap: i32 = db.hashMask + 1;
  while (guard < cap) {
    let entry: i32 = load<i32>(db.hashPtr + ((slot * 4) as usize));
    if (entry == 0) return -1;
    let fIdx: i32 = entry - 1;
    let f: DlFact = changetype<DlFact>(dlFactPtr(dbPtr, fIdx));
    if (f.pred == pred && f.arg1 == a1 && f.arg2 == a2 && f.arg3 == a3) {
      return fIdx;
    }
    slot = (slot + 1) & db.hashMask;
    guard += 1;
  }
  return -1;
}

@unsafe
function dlInsertInternal(
  dbPtr: usize,
  pred: i32,
  a1: i32,
  a2: i32,
  a3: i32,
  prov: i32,
  iterTag: i32,
  outDeltaPtr: usize
): i32 {
  if (dbPtr == 0 || pred <= 0) return -1;
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  let existing: i32 = dlFindFact(dbPtr, pred, a1, a2, a3);
  if (existing >= 0) {
    let ef: DlFact = changetype<DlFact>(dlFactPtr(dbPtr, existing));
    let merged: i32 = ef.prov | prov;
    if (merged != ef.prov) {
      ef.prov = merged;
      ef.genIter = iterTag;
      if (outDeltaPtr != 0) store<i32>(outDeltaPtr, 1);
    } else if (outDeltaPtr != 0) {
      store<i32>(outDeltaPtr, 0);
    }
    return existing;
  }

  if (db.factCount >= db.factCap) {
    if (outDeltaPtr != 0) store<i32>(outDeltaPtr, 0);
    return -1;
  }

  let fIdx: i32 = db.factCount;
  db.factCount += 1;
  let f: DlFact = changetype<DlFact>(dlFactPtr(dbPtr, fIdx));
  f.pred = pred;
  f.arg1 = a1;
  f.arg2 = a2;
  f.arg3 = a3;
  f.prov = prov;
  f.genIter = iterTag;

  let pSlot: i32 = pred & (DL_MAX_PREDS - 1);
  let pHeadAddr: usize = db.predHeadPtr + ((pSlot * 4) as usize);
  f.predNext = load<i32>(pHeadAddr);
  store<i32>(pHeadAddr, fIdx + 1);

  let hSlot: i32 = dlHash(pred, a1, a2, a3) & db.hashMask;
  let cap: i32 = db.hashMask + 1;
  let guard: i32 = 0;
  while (guard < cap) {
    let hAddr: usize = db.hashPtr + ((hSlot * 4) as usize);
    if (load<i32>(hAddr) == 0) {
      store<i32>(hAddr, fIdx + 1);
      break;
    }
    hSlot = (hSlot + 1) & db.hashMask;
    guard += 1;
  }

  if (outDeltaPtr != 0) store<i32>(outDeltaPtr, 1);
  return fIdx;
}

export function dlAddFact(dbPtr: usize, pred: i32, a1: i32, a2: i32, a3: i32, prov: i32): i32 {
  let p: i32 = prov != 0 ? prov : 1;
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  return dlInsertInternal(dbPtr, pred, a1, a2, a3, p, db.curIter, 0);
}

@unsafe
export function dlFactProv(dbPtr: usize, factIdx: i32): i32 {
  if (dbPtr == 0 || factIdx < 0) return 0;
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  if (factIdx >= db.factCount) return 0;
  let f: DlFact = changetype<DlFact>(dlFactPtr(dbPtr, factIdx));
  if (f.pred <= 0) return 0;
  return f.prov;
}

@unsafe
export function dlFactCount(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  let live: i32 = 0;
  for (let i: i32 = 0; i < db.factCount; i++) {
    let f: DlFact = changetype<DlFact>(dlFactPtr(dbPtr, i));
    if (f.pred > 0) live += 1;
  }
  return live;
}

@unsafe
export function dlRetractToken(dbPtr: usize, tokenId: i32): i32 {
  if (dbPtr == 0 || tokenId < 0 || tokenId >= 31) return 0;
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  let mask: i32 = 1 << tokenId;
  let retracted: i32 = 0;
  for (let i: i32 = 0; i < db.factCount; i++) {
    let f: DlFact = changetype<DlFact>(dlFactPtr(dbPtr, i));
    if (f.pred <= 0) continue;
    if ((f.prov & mask) != 0) {
      f.prov = f.prov & (~mask);
      if (f.prov == 0) {
        f.pred = 0;
        retracted += 1;
      }
    }
  }
  return retracted;
}

@unsafe
export function dlAddJoinRule(
  dbPtr: usize,
  stratum: i32,
  headPred: i32,
  b1Pred: i32,
  b2Pred: i32,
  b1JoinSlot: i32,
  b2JoinSlot: i32,
  h1Src: i32,
  h2Src: i32,
  h3Src: i32
): i32 {
  if (dbPtr == 0) return -1;
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  if (db.ruleCount >= db.ruleCap) return -1;
  let idx: i32 = db.ruleCount;
  db.ruleCount += 1;
  let r: DlRule = changetype<DlRule>(dlRulePtr(dbPtr, idx));
  r.kind = DL_RULE_JOIN;
  r.stratum = stratum;
  r.headPred = headPred;
  r.b1Pred = b1Pred;
  r.b2Pred = b2Pred;
  r.join1Slot1 = b1JoinSlot;
  r.join1Slot2 = b2JoinSlot;
  r.join2Slot1 = 0;
  r.join2Slot2 = 0;
  r.h1Src = h1Src;
  r.h2Src = h2Src;
  r.h3Src = h3Src;
  if (stratum > db.maxStratum) db.maxStratum = stratum;
  return idx;
}

@unsafe
export function dlAddNegRule(
  dbPtr: usize,
  stratum: i32,
  headPred: i32,
  posPred: i32,
  negPred: i32,
  posSlot1: i32,
  negSlot1: i32,
  posSlot2: i32,
  negSlot2: i32,
  h1Src: i32,
  h2Src: i32,
  h3Src: i32
): i32 {
  if (dbPtr == 0) return -1;
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  if (db.ruleCount >= db.ruleCap) return -1;
  let idx: i32 = db.ruleCount;
  db.ruleCount += 1;
  let r: DlRule = changetype<DlRule>(dlRulePtr(dbPtr, idx));
  r.kind = DL_RULE_NEG;
  r.stratum = stratum;
  r.headPred = headPred;
  r.b1Pred = posPred;
  r.b2Pred = negPred;
  r.join1Slot1 = posSlot1;
  r.join1Slot2 = negSlot1;
  r.join2Slot1 = posSlot2;
  r.join2Slot2 = negSlot2;
  r.h1Src = h1Src;
  r.h2Src = h2Src;
  r.h3Src = h3Src;
  if (stratum > db.maxStratum) db.maxStratum = stratum;
  return idx;
}

function dlGetSlot(f: DlFact, slot: i32): i32 {
  if (slot == 1) return f.arg1;
  if (slot == 2) return f.arg2;
  if (slot == 3) return f.arg3;
  return 0;
}

function dlPickHeadArg(src: i32, f1: DlFact, f2Ptr: usize): i32 {
  if (src == 0) return 0;
  if (src >= 1 && src <= 3) return dlGetSlot(f1, src);
  if (src >= 4 && src <= 6 && f2Ptr != 0) {
    let f2: DlFact = changetype<DlFact>(f2Ptr);
    return dlGetSlot(f2, src - 3);
  }
  return 0;
}

@unsafe
export function dlEvalFixedPoint(dbPtr: usize): i32 {
  if (dbPtr == 0) return 0;
  let db: DatalogEngine = changetype<DatalogEngine>(dbPtr);
  let totalDerived: i32 = 0;
  let deltaFlagBuf: usize = stdAlloc(4);

  for (let s: i32 = 0; s <= db.maxStratum; s++) {
    let iterCount: i32 = 0;
    let firstPassInStratum: bool = true;
    while (iterCount < DL_MAX_ITERS) {
      let prevIter: i32 = db.curIter;
      db.curIter += 1;
      let nextIter: i32 = db.curIter;
      let roundChanges: i32 = 0;

      for (let ri: i32 = 0; ri < db.ruleCount; ri++) {
        let r: DlRule = changetype<DlRule>(dlRulePtr(dbPtr, ri));
        if (r.stratum != s) continue;

        let p1Slot: i32 = r.b1Pred & (DL_MAX_PREDS - 1);
        let entry1: i32 = load<i32>(db.predHeadPtr + ((p1Slot * 4) as usize));

        if (r.kind == DL_RULE_NEG) {
          // Stratified negation evaluates against lower strata or fixed base
          if (!firstPassInStratum) {
            // Check only facts updated in prevIter if self-recursion exists, else skip
          }
          let cur1: i32 = entry1;
          while (cur1 > 0) {
            let f1: DlFact = changetype<DlFact>(dlFactPtr(dbPtr, cur1 - 1));
            let next1: i32 = f1.predNext;
            if (f1.pred == r.b1Pred && (firstPassInStratum || f1.genIter == prevIter)) {
              let blocked: bool = false;
              let p2Slot: i32 = r.b2Pred & (DL_MAX_PREDS - 1);
              let cur2: i32 = load<i32>(db.predHeadPtr + ((p2Slot * 4) as usize));
              while (cur2 > 0) {
                let f2: DlFact = changetype<DlFact>(dlFactPtr(dbPtr, cur2 - 1));
                if (f2.pred == r.b2Pred) {
                  let ok1: bool = (r.join1Slot1 == 0) || (dlGetSlot(f1, r.join1Slot1) == dlGetSlot(f2, r.join1Slot2));
                  let ok2: bool = (r.join2Slot1 == 0) || (dlGetSlot(f1, r.join2Slot1) == dlGetSlot(f2, r.join2Slot2));
                  if (ok1 && ok2) {
                    blocked = true;
                    break;
                  }
                }
                cur2 = f2.predNext;
              }
              if (!blocked) {
                let ha1: i32 = dlPickHeadArg(r.h1Src, f1, 0);
                let ha2: i32 = dlPickHeadArg(r.h2Src, f1, 0);
                let ha3: i32 = dlPickHeadArg(r.h3Src, f1, 0);
                store<i32>(deltaFlagBuf, 0);
                dlInsertInternal(dbPtr, r.headPred, ha1, ha2, ha3, f1.prov, nextIter, deltaFlagBuf);
                if (load<i32>(deltaFlagBuf) != 0) {
                  roundChanges += 1;
                }
              }
            }
            cur1 = next1;
          }
        } else if (r.b2Pred < 0) {
          // Single-premise projection/copy rule
          let cur1: i32 = entry1;
          while (cur1 > 0) {
            let f1: DlFact = changetype<DlFact>(dlFactPtr(dbPtr, cur1 - 1));
            let next1: i32 = f1.predNext;
            if (f1.pred == r.b1Pred && (firstPassInStratum || f1.genIter == prevIter)) {
              let ha1: i32 = dlPickHeadArg(r.h1Src, f1, 0);
              let ha2: i32 = dlPickHeadArg(r.h2Src, f1, 0);
              let ha3: i32 = dlPickHeadArg(r.h3Src, f1, 0);
              store<i32>(deltaFlagBuf, 0);
              dlInsertInternal(dbPtr, r.headPred, ha1, ha2, ha3, f1.prov, nextIter, deltaFlagBuf);
              if (load<i32>(deltaFlagBuf) != 0) {
                roundChanges += 1;
              }
            }
            cur1 = next1;
          }
        } else {
          // Semi-naive two-premise join
          let p2Slot: i32 = r.b2Pred & (DL_MAX_PREDS - 1);
          let entry2: i32 = load<i32>(db.predHeadPtr + ((p2Slot * 4) as usize));
          let cur1: i32 = entry1;
          while (cur1 > 0) {
            let f1: DlFact = changetype<DlFact>(dlFactPtr(dbPtr, cur1 - 1));
            let next1: i32 = f1.predNext;
            if (f1.pred == r.b1Pred && f1.genIter < nextIter) {
              let f1Fresh: bool = firstPassInStratum || f1.genIter == prevIter;
              let cur2: i32 = entry2;
              while (cur2 > 0) {
                let f2Ptr: usize = dlFactPtr(dbPtr, cur2 - 1);
                let f2: DlFact = changetype<DlFact>(f2Ptr);
                let next2: i32 = f2.predNext;
                if (f2.pred == r.b2Pred && f2.genIter < nextIter) {
                  let f2Fresh: bool = firstPassInStratum || f2.genIter == prevIter;
                  if (f1Fresh || f2Fresh) {
                    let match1: bool = (r.join1Slot1 == 0) || (dlGetSlot(f1, r.join1Slot1) == dlGetSlot(f2, r.join1Slot2));
                    if (match1) {
                      let jProv: i32 = f1.prov & f2.prov;
                      let ha1: i32 = dlPickHeadArg(r.h1Src, f1, f2Ptr);
                      let ha2: i32 = dlPickHeadArg(r.h2Src, f1, f2Ptr);
                      let ha3: i32 = dlPickHeadArg(r.h3Src, f1, f2Ptr);
                      store<i32>(deltaFlagBuf, 0);
                      dlInsertInternal(dbPtr, r.headPred, ha1, ha2, ha3, jProv, nextIter, deltaFlagBuf);
                      if (load<i32>(deltaFlagBuf) != 0) {
                        roundChanges += 1;
                      }
                    }
                  }
                }
                cur2 = next2;
              }
            }
            cur1 = next1;
          }
        }
      }

      firstPassInStratum = false;
      totalDerived += roundChanges;
      iterCount += 1;
      if (roundChanges == 0) break;
    }
  }

  return totalDerived;
}
