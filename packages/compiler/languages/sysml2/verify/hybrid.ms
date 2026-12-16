// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Hybrid / Temporal STL & Polyglot Contract Verification Bridge.
// Wired directly into std/formal/stl.ms, std/formal/barriers-flowpipe.ms, & std/formal/polyglot-contracts.ms.

import { stdAlloc, stdSliceEq } from "../../../std/alloc/arena";
import { StlSignal, StlSign, stlAlways, stlClassify, stlEventually, stlGt, stlLt } from "../../../std/formal/stl";
import { Interval } from "../../../std/solve/interval";
import { certifyPsdInterval } from "../../../std/formal/barriers-flowpipe";
import { CstNode, cstNodePtr } from "../../../dsl/linear-cst";
import { SysmlSymEntry, SysmlTable, sysmlStrLen, sysmlStrPtr, sysmlSymPtr } from "../indexer";
import { sysmlEvalExpr, sysmlExprArenaNew, sysmlLowerCstExpr } from "../expr-ir";

// Check a simulated trajectory buffer against an upper/lower safety bound using STL Always
export fn sysmlCheckTrajectoryBounds(
  timesPtr: ptr<f64>,
  valsPtr: ptr<f64>,
  count: i32,
  minBound: f64,
  maxBound: f64,
  tStart: f64,
  tEnd: f64,
  outMarginPtr: ptr<f64>
): bool {
  if (count <= 0) return true;
  let rob: ptr<f64> = stdAlloc(count * 8) as ptr<f64>;
  for (let i: i32 = 0; i < count; i += 1) {
    let v: f64 = valsPtr[i];
    let rLo: f64 = stlGt(v, minBound);
    let rHi: f64 = stlLt(v, maxBound);
    rob[i] = rLo < rHi ? rLo : rHi;
  }
  let sig: ptr<StlSignal> = StlSignal.fromBuffers(timesPtr, rob, count);
  let margin: f64 = sig.always(tStart, tEnd);
  if ((outMarginPtr as usize) != 0) outMarginPtr[0] = margin;
  return stlClassify(margin) != StlSign.Violated;
}

// Check parametric interval safety margin `[lo, hi] subset [reqLo, reqHi]`
export fn sysmlCheckIntervalMargin(valLo: f64, valHi: f64, reqLo: f64, reqHi: f64, outMarginPtr: ptr<f64>): bool {
  let mLo: f64 = valLo - reqLo;
  let mHi: f64 = reqHi - valHi;
  let m: f64 = mLo < mHi ? mLo : mHi;
  if ((outMarginPtr as usize) != 0) outMarginPtr[0] = m;
  return m >= 0.0;
}

// Certify quadratic Lyapunov / barrier matrix PSD margin via outward-rounded interval Cholesky
export fn sysmlCertifyBarrierMargin(matPtr: ptr<f64>, dim: i32, margin: f64): bool {
  let outMin: ptr<f64> = stdAlloc(8) as ptr<f64>;
  return certifyPsdInterval(matPtr, dim, margin, outMin);
}

// Design Space Exploration (DSE): sweep parameter `paramName` over [lo, hi] in `steps` increments
// Returns number of feasible design points where all `assert`/`require` constraints pass; writes best margin
export fn sysmlRunDseSweep(
  tp: usize,
  paramNamePtr: usize,
  paramNameLen: i32,
  lo: f64,
  hi: f64,
  steps: i32,
  outBestValPtr: ptr<f64>
): i32 {
  if (tp == 0 || steps <= 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ea: usize = sysmlExprArenaNew(64);
  let bindNames: ptr<usize> = stdAlloc(64 * sizeof(usize)) as ptr<usize>;
  let bindLens: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let bindVals: ptr<f64> = stdAlloc(64 * 8) as ptr<f64>;
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let nBinds: i32 = 1;
  store<usize>(bindNames as usize, paramNamePtr);
  bindLens[0] = paramNameLen;
  bindVals[0] = lo;

  for (let i: i32 = 0; i < tbl.symCount && nBinds < 64; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.valCstId >= 0 && se.nameId >= 0) {
      let np: usize = sysmlStrPtr(tp, se.nameId);
      let nl: i32 = sysmlStrLen(tp, se.nameId);
      if (stdSliceEq(np, nl, paramNamePtr, paramNameLen)) continue;
      let eid: i32 = sysmlLowerCstExpr(ea, tbl.arenaPtr, se.valCstId);
      let v: f64 = sysmlEvalExpr(ea, eid, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
      if (okBox[0] != 0) {
        store<usize>((bindNames as usize) + ((nBinds * sizeof(usize)) as usize), np);
        bindLens[nBinds] = nl;
        bindVals[nBinds] = v;
        nBinds += 1;
      }
    }
  }

  let feasible: i32 = 0;
  let bestVal: f64 = lo;
  for (let s: i32 = 0; s <= steps; s += 1) {
    let pVal: f64 = lo + ((hi - lo) * (s as f64)) / (steps as f64);
    bindVals[0] = pVal;
    let allOk: bool = true;
    for (let i: i32 = 0; i < tbl.symCount; i += 1) {
      let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
      if (se.elemKwId >= 0) {
        let kp: usize = sysmlStrPtr(tp, se.elemKwId);
        let kl: i32 = sysmlStrLen(tp, se.elemKwId);
        if (stdSliceEq(kp, kl, "assert" as usize, 6) || stdSliceEq(kp, kl, "require" as usize, 7)) {
          let caNode: i32 = se.cstNodeId;
          if (caNode >= 0) {
            let cn: CstNode = changetype<CstNode>(cstNodePtr(tbl.arenaPtr, caNode));
            let c0: i32 = cn.firstChild;
            while (c0 >= 0) {
              let chN: CstNode = changetype<CstNode>(cstNodePtr(tbl.arenaPtr, c0));
              if (chN.kind == 33) {
                let sub: i32 = chN.firstChild;
                while (sub >= 0) {
                  let eid: i32 = sysmlLowerCstExpr(ea, tbl.arenaPtr, sub);
                  if (eid >= 0) {
                    let res: f64 = sysmlEvalExpr(ea, eid, bindNames as usize, bindLens, bindVals, nBinds, okBox);
                    if (okBox[0] != 0 && res == 0.0) allOk = false;
                  }
                  sub = changetype<CstNode>(cstNodePtr(tbl.arenaPtr, sub)).nextSibling;
                }
              }
              c0 = chN.nextSibling;
            }
          }
        }
      }
    }
    if (allOk) {
      feasible += 1;
      bestVal = pVal;
    }
  }
  if ((outBestValPtr as usize) != 0) outBestValPtr[0] = bestVal;
  return feasible;
}

// Count hazard / fault-tree nodes in CauseAndEffect / safety SysML models
export fn sysmlAnalyzeFaultTree(tp: usize): i32 {
  if (tp == 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let hazards: i32 = 0;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.typeNameId >= 0) {
      let tp2: usize = sysmlStrPtr(tp, se.typeNameId);
      let tl2: i32 = sysmlStrLen(tp, se.typeNameId);
      if (stdSliceEq(tp2, tl2, "Hazard" as usize, 6) || stdSliceEq(tp2, tl2, "Fault" as usize, 5) || stdSliceEq(tp2, tl2, "FailureMode" as usize, 11)) {
        hazards += 1;
      }
    }
  }
  return hazards;
}
