// SPDX-License-Identifier: AGPL-3.0-or-later
// Tarjan BLT SCC causalization & Cellier/Elmqvist tearing for DAE systems.
import { allocUninit } from "../mem/arena";
import { fillBytes } from "../mem/bytes";
import {
  DAE_EX_BIN,
  DAE_EX_CALL,
  DAE_EX_DER,
  DAE_EX_IF,
  DAE_EX_NEG,
  DAE_EX_SUBSCRIPT,
  DAE_EX_VAR,
  DaeModel,
} from "./dae-model";

// -----------------------------------------------------------------------------
// Bipartite matching (DFS augmenting path)
// -----------------------------------------------------------------------------

function bltDfsMatch(eq: i32, n: i32, incMat: i32*, varMatchEq: i32*, varSeen: i32*): bool {
  for (let v: i32 = 0; v < n; v += 1) {
    let edge: i32 = 0;
    let seen: i32 = 0;
    unsafe {
      edge = incMat[eq * n + v];
      seen = varSeen[v];
    }
    if (edge == 0 || seen != 0) continue;
    unsafe { varSeen[v] = 1; }
    let prevEq: i32 = -1;
    unsafe { prevEq = varMatchEq[v]; }
    if (prevEq < 0 || bltDfsMatch(prevEq, n, incMat, varMatchEq, varSeen)) {
      unsafe { varMatchEq[v] = eq; }
      return true;
    }
  }
  return false;
}

class BltTarjanCtx {
  n: i32;
  incMat: i32*;
  eqMatchVar: i32*;
  idxArr: i32*;
  lowArr: i32*;
  onStk: i32*;
  stk: i32*;
  stkTop: i32;
  curIdx: i32;
  sccCount: i32;
  outEqOrder: i32*;
  orderPos: i32;
  outSccOffsets: i32*;
  outSccIdOfEq: i32*;
}

function bltStrongConnect(ctx: BltTarjanCtx, eq: i32): void {
  let n: i32 = ctx.n;
  unsafe {
    ctx.idxArr[eq] = ctx.curIdx;
    ctx.lowArr[eq] = ctx.curIdx;
    ctx.curIdx += 1;
    ctx.stk[ctx.stkTop] = eq;
    ctx.stkTop += 1;
    ctx.onStk[eq] = 1;
  }

  // Equation `eq` depends on equation `depEq` if `depEq` solves for a variable `v` appearing in `eq`
  for (let depEq: i32 = 0; depEq < n; depEq += 1) {
    if (depEq == eq) continue;
    let depVar: i32 = -1;
    let usesDep: i32 = 0;
    unsafe {
      depVar = ctx.eqMatchVar[depEq];
      if (depVar >= 0) usesDep = ctx.incMat[eq * n + depVar];
    }
    if (usesDep == 0) continue;
    let depIdx: i32 = -1;
    let depOnStk: i32 = 0;
    unsafe {
      depIdx = ctx.idxArr[depEq];
      depOnStk = ctx.onStk[depEq];
    }
    if (depIdx < 0) {
      bltStrongConnect(ctx, depEq);
      unsafe {
        if (ctx.lowArr[depEq] < ctx.lowArr[eq]) ctx.lowArr[eq] = ctx.lowArr[depEq];
      }
    } else if (depOnStk != 0) {
      unsafe {
        if (ctx.idxArr[depEq] < ctx.lowArr[eq]) ctx.lowArr[eq] = ctx.idxArr[depEq];
      }
    }
  }

  let isRoot: bool = false;
  unsafe { isRoot = ctx.lowArr[eq] == ctx.idxArr[eq]; }
  if (isRoot) {
    let cid: i32 = ctx.sccCount;
    unsafe { ctx.outSccOffsets[cid] = ctx.orderPos; }
    while (ctx.stkTop > 0) {
      ctx.stkTop -= 1;
      let w: i32 = 0;
      unsafe {
        w = ctx.stk[ctx.stkTop];
        ctx.onStk[w] = 0;
        ctx.outSccIdOfEq[w] = cid;
        ctx.outEqOrder[ctx.orderPos] = w;
      }
      ctx.orderPos += 1;
      if (w == eq) break;
    }
    ctx.sccCount = cid + 1;
  }
}

export class BltPlan {
  dim: i32;
  matchedCount: i32;
  numSccs: i32;
  sccOffsets: i32*;
  sccIdOfEq: i32*;
  eqOrder: i32*;
  varOrder: i32*;
  eqMatchVar: i32*;
  varMatchEq: i32*;
  incMat: i32*;
}

// Computes exact bipartite matching + Tarjan BLT SCC decomposition in causal evaluation order.
// Returns number of SCCs.
export function daeTarjanBlt(
  n: i32,
  incMat: i32*,
  outEqOrder: i32*,
  outSccOffsets: i32*,
  outSccIdOfEq: i32*,
  outEqMatchVar: i32*,
  outVarMatchEq: i32*
): i32 {
  if (n <= 0) return 0;
  let varSeen: i32* = 0 as i32*;
  unsafe {
    varSeen = allocUninit((n as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < n; i += 1) {
      outEqMatchVar[i] = -1;
      outVarMatchEq[i] = -1;
    }
  }
  for (let eq: i32 = 0; eq < n; eq += 1) {
    unsafe { fillBytes(varSeen as usize, 0u8, (n as usize) * 4usize); }
    bltDfsMatch(eq, n, incMat, outVarMatchEq, varSeen);
  }
  unsafe {
    for (let v: i32 = 0; v < n; v += 1) {
      let e: i32 = outVarMatchEq[v];
      if (e >= 0) outEqMatchVar[e] = v;
    }
  }

  let ctx: BltTarjanCtx = new BltTarjanCtx();
  ctx.n = n;
  ctx.incMat = incMat;
  ctx.eqMatchVar = outEqMatchVar;
  ctx.stkTop = 0;
  ctx.curIdx = 0;
  ctx.sccCount = 0;
  ctx.outEqOrder = outEqOrder;
  ctx.orderPos = 0;
  ctx.outSccOffsets = outSccOffsets;
  ctx.outSccIdOfEq = outSccIdOfEq;
  unsafe {
    ctx.idxArr = allocUninit((n as usize) * 4usize) as i32*;
    ctx.lowArr = allocUninit((n as usize) * 4usize) as i32*;
    ctx.onStk = allocUninit((n as usize) * 4usize) as i32*;
    ctx.stk = allocUninit((n as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < n; i += 1) {
      ctx.idxArr[i] = -1;
      ctx.lowArr[i] = -1;
      ctx.onStk[i] = 0;
      outSccIdOfEq[i] = -1;
    }
  }

  for (let eq: i32 = 0; eq < n; eq += 1) {
    let seen: i32 = -1;
    unsafe { seen = ctx.idxArr[eq]; }
    if (seen < 0) bltStrongConnect(ctx, eq);
  }
  unsafe { ctx.outSccOffsets[ctx.sccCount] = ctx.orderPos; }
  return ctx.sccCount;
}

function bltMarkExprVars(
  m: DaeModel,
  exprId: i32,
  varToCol: i32*,
  nTotalVars: i32,
  rowOut: i32*
): void {
  if (exprId < 0 || exprId >= m.exCount) return;
  let k: i32 = 0;
  let d1: i32 = 0;
  let l: i32 = -1;
  let r: i32 = -1;
  let ex: i32 = -1;
  unsafe {
    k = m.exKind[exprId];
    d1 = m.exData1[exprId];
    l = m.exLeft[exprId];
    r = m.exRight[exprId];
    ex = m.exExtra[exprId];
  }
  if (k == DAE_EX_VAR) {
    if (d1 >= 0 && d1 < nTotalVars) {
      let col: i32 = -1;
      unsafe { col = varToCol[d1]; }
      if (col >= 0) unsafe { rowOut[col] = 1; }
    }
    return;
  }
  if (k == DAE_EX_NEG || k == DAE_EX_SUBSCRIPT) {
    bltMarkExprVars(m, l, varToCol, nTotalVars, rowOut);
    return;
  }
  if (k == DAE_EX_DER) {
    // Only mark algebraic unknown occurrences; skip der(state) since state derivative is treated as unknown if needed
    return;
  }
  if (k == DAE_EX_BIN || k == DAE_EX_CALL) {
    bltMarkExprVars(m, l, varToCol, nTotalVars, rowOut);
    if (r >= 0) bltMarkExprVars(m, r, varToCol, nTotalVars, rowOut);
    return;
  }
  if (k == DAE_EX_IF) {
    bltMarkExprVars(m, l, varToCol, nTotalVars, rowOut);
    bltMarkExprVars(m, r, varToCol, nTotalVars, rowOut);
    bltMarkExprVars(m, ex, varToCol, nTotalVars, rowOut);
  }
}

// Builds a causal BLT decomposition directly from a DaeModel subset of equations & unknown vars.
export function daeBuildBlt(
  m: DaeModel,
  unknownVars: i32*,
  activeEqs: i32*,
  n: i32
): BltPlan {
  let plan: BltPlan = new BltPlan();
  plan.dim = n;
  plan.matchedCount = 0;
  plan.numSccs = 0;
  let sz: i32 = n if n > 0 else 1;
  unsafe {
    plan.incMat = allocUninit(((sz * sz) as usize) * 4usize) as i32*;
    fillBytes(plan.incMat as usize, 0u8, ((sz * sz) as usize) * 4usize);
    plan.eqOrder = allocUninit((sz as usize) * 4usize) as i32*;
    plan.varOrder = allocUninit((sz as usize) * 4usize) as i32*;
    plan.sccOffsets = allocUninit(((sz + 1) as usize) * 4usize) as i32*;
    plan.sccIdOfEq = allocUninit((sz as usize) * 4usize) as i32*;
    plan.eqMatchVar = allocUninit((sz as usize) * 4usize) as i32*;
    plan.varMatchEq = allocUninit((sz as usize) * 4usize) as i32*;
  }
  if (n <= 0) return plan;

  let varToCol: i32* = 0 as i32*;
  unsafe {
    varToCol = allocUninit((m.varCount as usize) * 4usize) as i32*;
    for (let i: i32 = 0; i < m.varCount; i += 1) varToCol[i] = -1;
    for (let c: i32 = 0; c < n; c += 1) {
      let vid: i32 = unknownVars[c];
      if (vid >= 0 && vid < m.varCount) varToCol[vid] = c;
    }
  }

  for (let r: i32 = 0; r < n; r += 1) {
    let ei: i32 = 0;
    let lhs: i32 = -1;
    let rhs: i32 = -1;
    let rowPtr: i32* = 0 as i32*;
    unsafe {
      ei = activeEqs[r];
      lhs = m.eqLhs[ei];
      rhs = m.eqRhs[ei];
      rowPtr = ((plan.incMat as usize) + ((r * n) as usize) * 4usize) as i32*;
    }
    bltMarkExprVars(m, lhs, varToCol, m.varCount, rowPtr);
    bltMarkExprVars(m, rhs, varToCol, m.varCount, rowPtr);
  }

  plan.numSccs = daeTarjanBlt(
    n,
    plan.incMat,
    plan.eqOrder,
    plan.sccOffsets,
    plan.sccIdOfEq,
    plan.eqMatchVar,
    plan.varMatchEq
  );

  let mc: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      let mv: i32 = plan.eqMatchVar[i];
      if (mv >= 0) mc += 1;
      let eo: i32 = plan.eqOrder[i];
      plan.varOrder[i] = plan.eqMatchVar[eo];
    }
  }
  plan.matchedCount = mc;
  return plan;
}

// -----------------------------------------------------------------------------
// Cellier / Elmqvist Tearing for coupled BLT SCCs
// -----------------------------------------------------------------------------

export class TearPlan {
  dim: i32;
  tearCount: i32;
  residualCount: i32;
  isTearVar: i32*;
  eqOrder: i32*;
  varOrder: i32*;
  residualEqs: i32*;
}

// Cellier/Elmqvist heuristic tearing:
// 1. Causalize any equation with exactly 1 remaining unknown variable (record solve pair).
// 2. If stuck in an algebraic loop, pick the remaining variable maximizing newly unlocked
//    degree-1 equations (breaking ties by total remaining incidence degree) as a tearing variable.
// 3. Any equation left with 0 remaining unknowns becomes a residual equation.
export function daeTearSccCellier(
  n: i32,
  incMat: i32*,
  outIsTearVar: i32*,
  outEqOrder: i32*,
  outVarOrder: i32*,
  outResidualEqs: i32*
): i32 {
  if (n <= 0) return 0;
  let eqDone: i32* = 0 as i32*;
  let varDone: i32* = 0 as i32*;
  unsafe {
    eqDone = allocUninit((n as usize) * 4usize) as i32*;
    varDone = allocUninit((n as usize) * 4usize) as i32*;
    fillBytes(eqDone as usize, 0u8, (n as usize) * 4usize);
    fillBytes(varDone as usize, 0u8, (n as usize) * 4usize);
    for (let i: i32 = 0; i < n; i += 1) {
      outIsTearVar[i] = 0;
      outEqOrder[i] = -1;
      outVarOrder[i] = -1;
      outResidualEqs[i] = -1;
    }
  }

  let orderPos: i32 = 0;
  let resPos: i32 = 0;
  let tearCount: i32 = 0;
  let remainingEqs: i32 = n;

  while (remainingEqs > 0) {
    let progressed: bool = false;
    for (let eq: i32 = 0; eq < n; eq += 1) {
      let done: i32 = 0;
      unsafe { done = eqDone[eq]; }
      if (done != 0) continue;
      let deg: i32 = 0;
      let lastV: i32 = -1;
      for (let v: i32 = 0; v < n; v += 1) {
        unsafe {
          if (varDone[v] == 0 && incMat[eq * n + v] != 0) {
            deg += 1;
            lastV = v;
          }
        }
      }
      if (deg == 1) {
        unsafe {
          eqDone[eq] = 1;
          varDone[lastV] = 1;
          outEqOrder[orderPos] = eq;
          outVarOrder[orderPos] = lastV;
        }
        orderPos += 1;
        remainingEqs -= 1;
        progressed = true;
      } else if (deg == 0) {
        unsafe {
          eqDone[eq] = 1;
          outResidualEqs[resPos] = eq;
        }
        resPos += 1;
        remainingEqs -= 1;
        progressed = true;
      }
    }
    if (progressed) continue;

    // Pick tearing variable maximizing number of degree-2 equations containing it (which become degree-1)
    let bestV: i32 = -1;
    let bestUnlock: i32 = -1;
    let bestDeg: i32 = -1;
    for (let v: i32 = 0; v < n; v += 1) {
      let vDone: i32 = 0;
      unsafe { vDone = varDone[v]; }
      if (vDone != 0) continue;
      let unlock: i32 = 0;
      let deg: i32 = 0;
      for (let eq: i32 = 0; eq < n; eq += 1) {
        let eDone: i32 = 0;
        let present: i32 = 0;
        unsafe {
          eDone = eqDone[eq];
          present = incMat[eq * n + v];
        }
        if (eDone != 0 || present == 0) continue;
        deg += 1;
        let eqDeg: i32 = 0;
        for (let u: i32 = 0; u < n; u += 1) {
          unsafe {
            if (varDone[u] == 0 && incMat[eq * n + u] != 0) eqDeg += 1;
          }
        }
        if (eqDeg == 2) unlock += 1;
      }
      if (unlock > bestUnlock || (unlock == bestUnlock && deg > bestDeg)) {
        bestUnlock = unlock;
        bestDeg = deg;
        bestV = v;
      }
    }
    if (bestV < 0) break;
    unsafe {
      varDone[bestV] = 1;
      outIsTearVar[bestV] = 1;
    }
    tearCount += 1;
  }
  return tearCount;
}

export function daeBuildTearPlan(n: i32, incMat: i32*): TearPlan {
  let tp: TearPlan = new TearPlan();
  tp.dim = n;
  let sz: i32 = n if n > 0 else 1;
  unsafe {
    tp.isTearVar = allocUninit((sz as usize) * 4usize) as i32*;
    tp.eqOrder = allocUninit((sz as usize) * 4usize) as i32*;
    tp.varOrder = allocUninit((sz as usize) * 4usize) as i32*;
    tp.residualEqs = allocUninit((sz as usize) * 4usize) as i32*;
  }
  tp.tearCount = daeTearSccCellier(n, incMat, tp.isTearVar, tp.eqOrder, tp.varOrder, tp.residualEqs);
  let rc: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      if (tp.residualEqs[i] >= 0) rc += 1;
    }
  }
  tp.residualCount = rc;
  return tp;
}
