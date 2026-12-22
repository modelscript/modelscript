// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6 — Round 2: First-Class `REG_SYMBOLIC` Acausal DAE Lowerer on MIR.
// Zero generics; Stage-0 compatible; no Class* pointer arrays.
// Provides:
//   - `SymbolicDaeSystem`: SoA acausal ports, equations, hybrid `when` events
//   - `expandConnections`: union-find potential equalities + Kirchhoff flow sum = 0
//   - `eliminateAliases`: `a = b` / `a = -b` elimination & expression rewriting
//   - `causalizeBlt`: bipartite augmenting-path matching + Tarjan SCC BLT ordering
//   - `homotopyInit`: lambda-continuation solver with Tikhonov fallback
//   - `mirLowerSymbolicRhs`: emits verified REG_SYMBOLIC -> MIR RHS evaluator
//   - `mirLowerSymbolicRk4Stepper`: emits verified RK4 + zero-crossing `when`/`reinit` stepper
import { alloc } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  AS_STACK,
  EFF_ALL,
  LINK_EXPORT,
  MIR_CC_SGE,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_LOAD,
  MIR_OP_SELECT,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  REG_SEQ,
  REG_SYMBOLIC,
  TY_MIR_BOOL,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../../ir/mir-types";
import { BUILTIN_F64_SQRT } from "../../ir/types";

export const SYM_VAR_STATE: i32 = 0;
export const SYM_VAR_ALG: i32 = 1;
export const SYM_VAR_PARAM: i32 = 2;

export const SYM_EXPR_CONST: i32 = 0;
export const SYM_EXPR_VAR: i32 = 1;
export const SYM_EXPR_DER: i32 = 2;
export const SYM_EXPR_ADD: i32 = 3;
export const SYM_EXPR_SUB: i32 = 4;
export const SYM_EXPR_MUL: i32 = 5;
export const SYM_EXPR_DIV: i32 = 6;
export const SYM_EXPR_NEG: i32 = 7;
export const SYM_EXPR_SQRT: i32 = 8;

const MAX_VARS: i32 = 128;
const MAX_EXPRS: i32 = 512;
const MAX_EQS: i32 = 128;
const MAX_PORTS: i32 = 64;
const MAX_EVENTS: i32 = 32;

function symIntArr(n: i32, initVal: i32): i32* {
  let sz = (n + 1) if n >= 0 else 1;
  unsafe { let arr = alloc((sz as usize) * 4) as i32*;
  for (let i = 0; i < sz; i += 1) arr[i] = initVal;
  return arr; }
}

function symF64Arr(n: i32): f64* {
  let sz = (n + 1) if n >= 0 else 1;
  unsafe { let arr = alloc((sz as usize) * 8) as f64*;
  for (let i = 0; i < sz; i += 1) arr[i] = 0.0;
  return arr; }
}

function symAbsF64(x: f64): f64 {
  return -x if x < 0.0 else x;
}

function symIsFinite(x: f64): bool {
  let inf = 1.0 / 0.0;
  return x == x && x > -inf && x < inf;
}

// ─── SoA Acausal Symbolic DAE System ─────────────────────────────────────────

export class SymbolicDaeSystem {
  // Variables SoA
  varCount: i32;
  varKind: i32*;
  varStart: f64*;
  varAliasOf: i32*;   // -1 if not aliased, else canonical varId
  varAliasSign: i32*; // +1 or -1
  varSlotIdx: i32*;   // dense index within its kind (state/alg/param)

  // Expressions SoA
  exprCount: i32;
  exprOp: i32*;
  exprVar: i32*;
  exprL: i32*;
  exprR: i32*;
  exprConst: f64*;

  // Equations SoA
  eqCount: i32;
  eqLhs: i32*;
  eqRhs: i32*;
  eqActive: i32*;

  // Acausal Ports & Connections SoA
  portCount: i32;
  portPotVar: i32*;
  portFlowVar: i32*;
  portParent: i32*;

  // Hybrid `when` / `reinit` events SoA
  evCount: i32;
  evCondVar: i32*;
  evThreshold: f64*;
  evDirSign: i32*;     // <0 triggers on downward crossing (cond <= thresh && prev > thresh)
  evTargetVar: i32*;
  evNewExpr: i32*;

  // Causalization / BLT results
  unkCount: i32;
  unkIsDer: i32*;
  unkVarId: i32*;
  eqToUnk: i32*;
  unkToEq: i32*;
  bltOrder: i32*;
  bltBlockStart: i32*;
  bltBlockSize: i32*;
  bltBlockCount: i32;

  constructor() {
    this.varCount = 0;
    this.varKind = symIntArr(MAX_VARS, 0);
    this.varStart = symF64Arr(MAX_VARS);
    this.varAliasOf = symIntArr(MAX_VARS, -1);
    this.varAliasSign = symIntArr(MAX_VARS, 1);
    this.varSlotIdx = symIntArr(MAX_VARS, -1);

    this.exprCount = 0;
    this.exprOp = symIntArr(MAX_EXPRS, 0);
    this.exprVar = symIntArr(MAX_EXPRS, -1);
    this.exprL = symIntArr(MAX_EXPRS, -1);
    this.exprR = symIntArr(MAX_EXPRS, -1);
    this.exprConst = symF64Arr(MAX_EXPRS);

    this.eqCount = 0;
    this.eqLhs = symIntArr(MAX_EQS, -1);
    this.eqRhs = symIntArr(MAX_EQS, -1);
    this.eqActive = symIntArr(MAX_EQS, 0);

    this.portCount = 0;
    this.portPotVar = symIntArr(MAX_PORTS, -1);
    this.portFlowVar = symIntArr(MAX_PORTS, -1);
    this.portParent = symIntArr(MAX_PORTS, 0);

    this.evCount = 0;
    this.evCondVar = symIntArr(MAX_EVENTS, -1);
    this.evThreshold = symF64Arr(MAX_EVENTS);
    this.evDirSign = symIntArr(MAX_EVENTS, -1);
    this.evTargetVar = symIntArr(MAX_EVENTS, -1);
    this.evNewExpr = symIntArr(MAX_EVENTS, -1);

    this.unkCount = 0;
    this.unkIsDer = symIntArr(MAX_EQS, 0);
    this.unkVarId = symIntArr(MAX_EQS, -1);
    this.eqToUnk = symIntArr(MAX_EQS, -1);
    this.unkToEq = symIntArr(MAX_EQS, -1);
    this.bltOrder = symIntArr(MAX_EQS, -1);
    this.bltBlockStart = symIntArr(MAX_EQS, 0);
    this.bltBlockSize = symIntArr(MAX_EQS, 0);
    this.bltBlockCount = 0;
  }

  addVar(kind: i32, startVal: f64): i32 {
    let id = this.varCount;
    unsafe { this.varKind[id] = kind; }
    unsafe { this.varStart[id] = startVal; }
    unsafe { this.varAliasOf[id] = -1; }
    unsafe { this.varAliasSign[id] = 1; }
    let slot = 0;
    for (let i = 0; i < id; i += 1) {
      unsafe { if (this.varKind[i] == kind && this.varAliasOf[i] < 0) slot += 1; }
    }
    unsafe { this.varSlotIdx[id] = slot; }
    this.varCount = id + 1;
    return id;
  }

  countKind(kind: i32): i32 {
    let c = 0;
    for (let i = 0; i < this.varCount; i += 1) {
      unsafe { if (this.varKind[i] == kind && this.varAliasOf[i] < 0) c += 1; }
    }
    return c;
  }

  private recomputeSlots(): void {
    let cs = 0;
    let ca = 0;
    let cp = 0;
    for (let i = 0; i < this.varCount; i += 1) {
      unsafe { if (this.varAliasOf[i] >= 0) {
        this.varSlotIdx[i] = -1;
        continue;
      } }
      unsafe { if (this.varKind[i] == SYM_VAR_STATE) { this.varSlotIdx[i] = cs; cs += 1; }
      else if (this.varKind[i] == SYM_VAR_ALG) { this.varSlotIdx[i] = ca; ca += 1; }
      else { this.varSlotIdx[i] = cp; cp += 1; } }
    }
  }

  addExprConst(v: f64): i32 {
    let id = this.exprCount;
    unsafe { this.exprOp[id] = SYM_EXPR_CONST; }
    unsafe { this.exprConst[id] = v; }
    this.exprCount = id + 1;
    return id;
  }

  addExprVar(varId: i32): i32 {
    let id = this.exprCount;
    unsafe { this.exprOp[id] = SYM_EXPR_VAR; }
    unsafe { this.exprVar[id] = varId; }
    this.exprCount = id + 1;
    return id;
  }

  addExprDer(varId: i32): i32 {
    let id = this.exprCount;
    unsafe { this.exprOp[id] = SYM_EXPR_DER; }
    unsafe { this.exprVar[id] = varId; }
    this.exprCount = id + 1;
    return id;
  }

  addExprBin(op: i32, l: i32, r: i32): i32 {
    let id = this.exprCount;
    unsafe { this.exprOp[id] = op; }
    unsafe { this.exprL[id] = l; }
    unsafe { this.exprR[id] = r; }
    this.exprCount = id + 1;
    return id;
  }

  addExprUnary(op: i32, a: i32): i32 {
    let id = this.exprCount;
    unsafe { this.exprOp[id] = op; }
    unsafe { this.exprL[id] = a; }
    this.exprCount = id + 1;
    return id;
  }

  addEq(lhsExpr: i32, rhsExpr: i32): i32 {
    let id = this.eqCount;
    unsafe { this.eqLhs[id] = lhsExpr; }
    unsafe { this.eqRhs[id] = rhsExpr; }
    unsafe { this.eqActive[id] = 1; }
    this.eqCount = id + 1;
    return id;
  }

  addPort(potVarId: i32, flowVarId: i32): i32 {
    let id = this.portCount;
    unsafe { this.portPotVar[id] = potVarId; }
    unsafe { this.portFlowVar[id] = flowVarId; }
    unsafe { this.portParent[id] = id; }
    this.portCount = id + 1;
    return id;
  }

  private findPortRoot(p: i32): i32 {
    let cur = p;
    unsafe { while (this.portParent[cur] != cur) {
      cur = this.portParent[cur];
    } }
    return cur;
  }

  connectPorts(portA: i32, portB: i32): void {
    let ra = this.findPortRoot(portA);
    let rb = this.findPortRoot(portB);
    if (ra != rb) {
      if (ra < rb) unsafe { this.portParent[rb] = ra; }
      else unsafe { this.portParent[ra] = rb; }
    }
  }

  addWhenEvent(condVarId: i32, threshold: f64, dirSign: i32, targetVarId: i32, newValExpr: i32): i32 {
    let id = this.evCount;
    unsafe { this.evCondVar[id] = condVarId; }
    unsafe { this.evThreshold[id] = threshold; }
    unsafe { this.evDirSign[id] = dirSign; }
    unsafe { this.evTargetVar[id] = targetVarId; }
    unsafe { this.evNewExpr[id] = newValExpr; }
    this.evCount = id + 1;
    return id;
  }

  // Expands acausal port connections into potential equalities (v_i = v_root)
  // and Kirchhoff flow conservation equations (sum(i_k) = 0).
  expandConnections(): i32 {
    let generated = 0;
    for (let r = 0; r < this.portCount; r += 1) {
      if (this.findPortRoot(r) != r) continue;
      let count = 0;
      let flowSum = -1;
      for (let p = 0; p < this.portCount; p += 1) {
        if (this.findPortRoot(p) != r) continue;
        count += 1;
        if (p != r) {
          unsafe { this.addEq(this.addExprVar(this.portPotVar[p]), this.addExprVar(this.portPotVar[r])); }
          generated += 1;
        }
        unsafe { let fv = this.addExprVar(this.portFlowVar[p]);
        flowSum = fv if flowSum < 0 else this.addExprBin(SYM_EXPR_ADD, flowSum, fv); }
      }
      if (count >= 2 && flowSum >= 0) {
        this.addEq(flowSum, this.addExprConst(0.0));
        generated += 1;
      }
    }
    return generated;
  }

  private rewriteExprAliases(eId: i32): i32 {
    if (eId < 0) return -1;
    unsafe { let op = this.exprOp[eId];
    if (op == SYM_EXPR_CONST) return eId;
    if (op == SYM_EXPR_VAR) {
      let v = this.exprVar[eId];
      let sign = 1;
      let steps = 0;
      while (v >= 0 && this.varAliasOf[v] >= 0 && steps < MAX_VARS) {
        sign = sign * this.varAliasSign[v];
        v = this.varAliasOf[v];
        steps += 1;
      }
      if (v == this.exprVar[eId] && sign == 1) return eId;
      let nv = this.addExprVar(v);
      return nv if sign == 1 else this.addExprUnary(SYM_EXPR_NEG, nv);
    }
    if (op == SYM_EXPR_DER) return eId;
    if (op == SYM_EXPR_NEG || op == SYM_EXPR_SQRT) {
      let nl = this.rewriteExprAliases(this.exprL[eId]);
      this.exprL[eId] = nl;
      return eId;
    } }
    unsafe { let nl = this.rewriteExprAliases(this.exprL[eId]);
    let nr = this.rewriteExprAliases(this.exprR[eId]);
    this.exprL[eId] = nl;
    this.exprR[eId] = nr; }
    return eId;
  }

  // Eliminates simple `varA = varB` and `varA = -varB` algebraic alias equations.
  eliminateAliases(): i32 {
    let eliminated = 0;
    let changed = true;
    while (changed) {
      changed = false;
      for (let e = 0; e < this.eqCount; e += 1) {
        unsafe { if (this.eqActive[e] == 0) continue; }
        unsafe { let l = this.eqLhs[e];
        let r = this.eqRhs[e];
        let va = -1;
        let vb = -1;
        let sign = 1;
        if (this.exprOp[l] == SYM_EXPR_VAR && this.exprOp[r] == SYM_EXPR_VAR) {
          va = this.exprVar[l];
          vb = this.exprVar[r];
          sign = 1;
        } else if (this.exprOp[l] == SYM_EXPR_VAR && this.exprOp[r] == SYM_EXPR_NEG && this.exprOp[this.exprL[r]] == SYM_EXPR_VAR) {
          va = this.exprVar[l];
          vb = this.exprVar[this.exprL[r]];
          sign = -1;
        } else if (this.exprOp[r] == SYM_EXPR_VAR && this.exprOp[l] == SYM_EXPR_NEG && this.exprOp[this.exprL[l]] == SYM_EXPR_VAR) {
          va = this.exprVar[r];
          vb = this.exprVar[this.exprL[l]];
          sign = -1;
        }
        if (va < 0 || vb < 0 || va == vb) continue;
        // Prefer keeping STATE / PARAM as canonical variable, eliminating ALG.
        let elim = -1;
        let keep = -1;
        if (this.varKind[va] == SYM_VAR_ALG && this.varAliasOf[va] < 0) { elim = va; keep = vb; }
        else if (this.varKind[vb] == SYM_VAR_ALG && this.varAliasOf[vb] < 0) { elim = vb; keep = va; }
        if (elim < 0) continue;
        this.varAliasOf[elim] = keep;
        this.varAliasSign[elim] = sign; }
        unsafe { this.eqActive[e] = 0; }
        eliminated += 1;
        changed = true;
        for (let k = 0; k < this.eqCount; k += 1) {
          unsafe { if (this.eqActive[k] != 0) {
            this.eqLhs[k] = this.rewriteExprAliases(this.eqLhs[k]);
            this.eqRhs[k] = this.rewriteExprAliases(this.eqRhs[k]);
          } }
        }
      }
    }
    this.recomputeSlots();
    return eliminated;
  }

  private exprContainsUnk(eId: i32, isDer: i32, varId: i32): bool {
    if (eId < 0) return false;
    unsafe { let op = this.exprOp[eId];
    if (op == SYM_EXPR_CONST) return false;
    if (op == SYM_EXPR_VAR) return isDer == 0 && this.exprVar[eId] == varId;
    if (op == SYM_EXPR_DER) return isDer != 0 && this.exprVar[eId] == varId;
    if (op == SYM_EXPR_NEG || op == SYM_EXPR_SQRT) {
      return this.exprContainsUnk(this.exprL[eId], isDer, varId);
    } }
    unsafe { return this.exprContainsUnk(this.exprL[eId], isDer, varId) ||
           this.exprContainsUnk(this.exprR[eId], isDer, varId); }
  }

  private eqIncidence(e: i32, u: i32): bool {
    unsafe { let isDer = this.unkIsDer[u];
    let vid = this.unkVarId[u];
    return this.exprContainsUnk(this.eqLhs[e], isDer, vid) ||
           this.exprContainsUnk(this.eqRhs[e], isDer, vid); }
  }

  private tryAugment(e: i32, activeEqs: i32*, actCount: i32, seen: i32*): bool {
    for (let u = 0; u < this.unkCount; u += 1) {
      unsafe { if (seen[u] != 0) continue; }
      unsafe { if (!this.eqIncidence(activeEqs[e], u)) continue; }
      unsafe { seen[u] = 1; }
      unsafe { let prevE = this.unkToEq[u];
      if (prevE < 0 || this.tryAugment(prevE, activeEqs, actCount, seen)) {
        this.eqToUnk[e] = u;
        this.unkToEq[u] = e;
        return true;
      } }
    }
    return false;
  }

  // Bipartite augmenting-path matching + Tarjan SCC topological BLT ordering.
  causalizeBlt(): bool {
    this.recomputeSlots();
    this.unkCount = 0;
    for (let v = 0; v < this.varCount; v += 1) {
      unsafe { if (this.varAliasOf[v] >= 0) continue; }
      unsafe { if (this.varKind[v] == SYM_VAR_STATE) {
        this.unkIsDer[this.unkCount] = 1;
        this.unkVarId[this.unkCount] = v;
        this.unkCount += 1;
      } else if (this.varKind[v] == SYM_VAR_ALG) {
        this.unkIsDer[this.unkCount] = 0;
        this.unkVarId[this.unkCount] = v;
        this.unkCount += 1;
      } }
    }

    let activeEqs = symIntArr(MAX_EQS, -1);
    let actCount = 0;
    for (let e = 0; e < this.eqCount; e += 1) {
      unsafe { if (this.eqActive[e] != 0) {
        activeEqs[actCount] = e;
        actCount += 1;
      } }
    }
    if (actCount != this.unkCount || actCount == 0) return false;

    for (let i = 0; i < actCount; i += 1) {
      unsafe { this.eqToUnk[i] = -1; }
      unsafe { this.unkToEq[i] = -1; }
    }

    let matched = 0;
    for (let e = 0; e < actCount; e += 1) {
      let seen = symIntArr(this.unkCount, 0);
      if (this.tryAugment(e, activeEqs, actCount, seen)) matched += 1;
    }
    if (matched != actCount) return false;

    // Tarjan SCC on equation dependency graph (u -> v if eq u references unknown assigned to eq v).
    let indexArr = symIntArr(actCount, -1);
    let lowlink = symIntArr(actCount, -1);
    let onStack = symIntArr(actCount, 0);
    let stack = symIntArr(actCount + 4, 0);
    let spPtr = symIntArr(1, 0);
    let idxPtr = symIntArr(1, 0);
    let outOrdPtr = symIntArr(1, 0);
    this.bltBlockCount = 0;

    for (let e = 0; e < actCount; e += 1) {
      unsafe { if (indexArr[e] < 0) {
        this.tarjanDfs(e, activeEqs, actCount, indexArr, lowlink, onStack, stack, spPtr, idxPtr, outOrdPtr);
      } }
    }
    // Map compact active index back to global eq index.
    for (let i = 0; i < actCount; i += 1) {
      unsafe { let localE = this.bltOrder[i];
      this.bltOrder[i] = activeEqs[localE]; }
    }
    return true;
  }

  private tarjanDfs(
    e: i32,
    activeEqs: i32*,
    actCount: i32,
    indexArr: i32*,
    lowlink: i32*,
    onStack: i32*,
    stack: i32*,
    spPtr: i32*,
    idxPtr: i32*,
    outOrdPtr: i32*
  ): void {
    unsafe { let myIdx = idxPtr[0];
    idxPtr[0] = myIdx + 1;
    indexArr[e] = myIdx;
    lowlink[e] = myIdx; }
    unsafe { stack[spPtr[0]] = e; }
    unsafe { spPtr[0] += 1; }
    unsafe { onStack[e] = 1; }

    unsafe { let myUnk = this.eqToUnk[e];
    for (let u = 0; u < this.unkCount; u += 1) {
      if (u == myUnk) continue;
      if (this.eqIncidence(activeEqs[e], u)) {
        let depE = this.unkToEq[u];
        if (depE >= 0 && depE < actCount) {
          if (indexArr[depE] < 0) {
            this.tarjanDfs(depE, activeEqs, actCount, indexArr, lowlink, onStack, stack, spPtr, idxPtr, outOrdPtr);
            if (lowlink[depE] < lowlink[e]) lowlink[e] = lowlink[depE];
          } else if (onStack[depE] != 0) {
            if (indexArr[depE] < lowlink[e]) lowlink[e] = indexArr[depE];
          }
        }
      }
    } }

    unsafe { if (lowlink[e] == indexArr[e]) {
      let bStart = outOrdPtr[0];
      let bSize = 0;
      while (true) {
        spPtr[0] -= 1;
        let w = stack[spPtr[0]];
        onStack[w] = 0;
        this.bltOrder[outOrdPtr[0]] = w;
        outOrdPtr[0] += 1;
        bSize += 1;
        if (w == e) break;
      }
      let bc = this.bltBlockCount;
      this.bltBlockStart[bc] = bStart;
      this.bltBlockSize[bc] = bSize;
      this.bltBlockCount = bc + 1;
    } }
  }
}

// ─── Homotopy Continuation Initialization Solver ─────────────────────────────

function symSolveLinearOrTikhonov(jMat: f64*, rhs: f64*, n: i32, outDz: f64*): bool {
  let work = symF64Arr(n * n);
  let rWork = symF64Arr(n);
  let mu = 0.0;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (attempt == 0) {
      for (let i = 0; i < n * n; i += 1) unsafe { work[i] = jMat[i]; }
      for (let i = 0; i < n; i += 1) unsafe { rWork[i] = rhs[i]; }
    } else {
      for (let i = 0; i < n; i += 1) {
        let g = 0.0;
        for (let k = 0; k < n; k += 1) unsafe { g += jMat[k * n + i] * rhs[k]; }
        unsafe { rWork[i] = g; }
        for (let j = 0; j < n; j += 1) {
          let s = 0.0;
          for (let k = 0; k < n; k += 1) unsafe { s += jMat[k * n + i] * jMat[k * n + j]; }
          if (i == j) s += mu;
          unsafe { work[i * n + j] = s; }
        }
      }
    }
    let ok = true;
    for (let col = 0; col < n; col += 1) {
      let piv = col;
      unsafe { let best = symAbsF64(work[col * n + col]);
      for (let r = col + 1; r < n; r += 1) {
        let a = symAbsF64(work[r * n + col]);
        if (a > best) { best = a; piv = r; }
      }
      if (best < 1e-13 || !symIsFinite(best)) { ok = false; break; } }
      if (piv != col) {
        for (let c = col; c < n; c += 1) {
          unsafe { let tmp = work[col * n + c];
          work[col * n + c] = work[piv * n + c];
          work[piv * n + c] = tmp; }
        }
        unsafe { let tr = rWork[col]; rWork[col] = rWork[piv]; rWork[piv] = tr; }
      }
      unsafe { let diag = work[col * n + col];
      for (let r = col + 1; r < n; r += 1) {
        let f = work[r * n + col] / diag;
        for (let c = col + 1; c < n; c += 1) work[r * n + c] -= f * work[col * n + c];
        rWork[r] -= f * rWork[col];
      } }
    }
    if (ok) {
      let r = n - 1;
      while (r >= 0) {
        unsafe { let s = rWork[r];
        for (let c = r + 1; c < n; c += 1) s -= work[r * n + c] * outDz[c];
        outDz[r] = s / work[r * n + r]; }
        unsafe { if (!symIsFinite(outDz[r])) { ok = false; break; } }
        r -= 1;
      }
      if (ok) return true;
    }
    mu = 1e-5 if mu == 0.0 else mu * 10.0;
  }
  return false;
}

// Solves F(x) = 0 via adaptive lambda-continuation: H(x, lam) = lam*F(x) + (1-lam)*(x - x0) = 0.
export function homotopyInit(
  x0: f64*,
  n: i32,
  residualFn: (f64*, f64*, usize) => void,
  ctx: usize,
  outX: f64*
): bool {
  if (n <= 0) return true;
  let x = symF64Arr(n);
  let fVal = symF64Arr(n);
  let hVal = symF64Arr(n);
  let hPert = symF64Arr(n);
  let xPert = symF64Arr(n);
  let jMat = symF64Arr(n * n);
  let rhs = symF64Arr(n);
  let dz = symF64Arr(n);

  for (let i = 0; i < n; i += 1) unsafe { x[i] = x0[i]; }

  let lam = 0.0;
  let step = 0.25;
  let steps = 0;
  while (lam < 1.0 - 1e-12 && steps < 200) {
    steps += 1;
    let targetLam = lam + step;
    if (targetLam > 1.0) targetLam = 1.0;

    let xSave = symF64Arr(n);
    for (let i = 0; i < n; i += 1) unsafe { xSave[i] = x[i]; }

    let converged = false;
    for (let nit = 0; nit < 25; nit += 1) {
      residualFn(x, fVal, ctx);
      let norm = 0.0;
      for (let i = 0; i < n; i += 1) {
        unsafe { hVal[i] = targetLam * fVal[i] + (1.0 - targetLam) * (x[i] - x0[i]); }
        unsafe { norm += symAbsF64(hVal[i]); }
        unsafe { rhs[i] = -hVal[i]; }
      }
      if (norm < 1e-10) {
        converged = true;
        break;
      }
      // Finite-difference Jacobian of H(x, targetLam).
      let eps = 1e-7;
      for (let j = 0; j < n; j += 1) {
        for (let i = 0; i < n; i += 1) unsafe { xPert[i] = x[i]; }
        unsafe { xPert[j] += eps; }
        residualFn(xPert, fVal, ctx);
        for (let i = 0; i < n; i += 1) {
          unsafe { hPert[i] = targetLam * fVal[i] + (1.0 - targetLam) * (xPert[i] - x0[i]); }
          unsafe { jMat[i * n + j] = (hPert[i] - hVal[i]) / eps; }
        }
      }
      if (!symSolveLinearOrTikhonov(jMat, rhs, n, dz)) break;
      for (let i = 0; i < n; i += 1) unsafe { x[i] += dz[i]; }
    }

    if (converged) {
      lam = targetLam;
      step = step * 1.5;
      if (step > 0.5) step = 0.5;
    } else {
      for (let i = 0; i < n; i += 1) unsafe { x[i] = xSave[i]; }
      step = step * 0.5;
      if (step < 1e-6) return false;
    }
  }

  if (lam < 1.0 - 1e-9) return false;
  for (let i = 0; i < n; i += 1) unsafe { outX[i] = x[i]; }
  return true;
}

// ─── MIR Lowering Helpers ────────────────────────────────────────────────────

function sConstF64(bld: MirBuilder, v: f64): i32 {
  return bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(v), 0);
}

function sConstI32(bld: MirBuilder, v: i32): i32 {
  return bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, v as i64, 0);
}

function sLoadPtrF64(bld: MirBuilder, basePtr: i32, byteOff: i32): i32 {
  if (byteOff == 0) return bld.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, basePtr);
  let addr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, byteOff, 0 as i64, 0, basePtr);
  return bld.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, addr);
}

function sStorePtrF64(bld: MirBuilder, basePtr: i32, byteOff: i32, v: i32): void {
  if (byteOff == 0) {
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, basePtr, v);
  } else {
    let addr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, byteOff, 0 as i64, 0, basePtr);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, addr, v);
  }
}

function sAllocF64Slot(mod: MirModule, bld: MirBuilder): i32 {
  let ptrTy = mod.internPtrType(TY_MIR_F64, AS_STACK);
  return bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 8, 0 as i64, 0);
}

function sAllocI32Slot(mod: MirModule, bld: MirBuilder): i32 {
  let ptrTy = mod.internPtrType(TY_MIR_I32, AS_STACK);
  return bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 4, 0 as i64, 0);
}

function sLoadF64Slot(bld: MirBuilder, slot: i32): i32 {
  return bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, slot);
}

function sStoreF64Slot(bld: MirBuilder, slot: i32, v: i32): void {
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, slot, v);
}

function sMakeFnSig(mod: MirModule, paramTys: i32*, paramCount: i32, retTy: i32, cc: i32, eff: i32): i32 {
  let s = mod.tyExtraUsed;
  for (let i = 0; i < paramCount; i += 1) unsafe { mod.pushTypeExtra(paramTys[i]); }
  return mod.internFnType(retTy, s, paramCount, cc, eff);
}

function emitSymExpr(
  bld: MirBuilder,
  sys: SymbolicDaeSystem,
  eId: i32,
  varSlots: i32*,
  derSlots: i32*,
  statePtr: i32,
  paramPtr: i32
): i32 {
  unsafe { let op = sys.exprOp[eId];
  if (op == SYM_EXPR_CONST) return sConstF64(bld, sys.exprConst[eId]);
  if (op == SYM_EXPR_VAR) {
    let vid = sys.exprVar[eId];
    if (varSlots[vid] >= 0) return sLoadF64Slot(bld, varSlots[vid]);
    let kind = sys.varKind[vid];
    let slot = sys.varSlotIdx[vid];
    if (kind == SYM_VAR_STATE) return sLoadPtrF64(bld, statePtr, slot * 8);
    if (kind == SYM_VAR_PARAM) return sLoadPtrF64(bld, paramPtr, slot * 8);
    return sConstF64(bld, 0.0);
  }
  if (op == SYM_EXPR_DER) {
    let vid = sys.exprVar[eId];
    if (derSlots[vid] >= 0) return sLoadF64Slot(bld, derSlots[vid]);
    return sConstF64(bld, 0.0);
  }
  if (op == SYM_EXPR_NEG) {
    let a = emitSymExpr(bld, sys, sys.exprL[eId], varSlots, derSlots, statePtr, paramPtr);
    return bld.appendInst1(MIR_OP_FNEG, TY_MIR_F64, 0, 0, 0 as i64, 0, a);
  }
  if (op == SYM_EXPR_SQRT) {
    let a = emitSymExpr(bld, sys, sys.exprL[eId], varSlots, derSlots, statePtr, paramPtr);
    return bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_SQRT, 0 as i64, 0, a);
  }
  let l = emitSymExpr(bld, sys, sys.exprL[eId], varSlots, derSlots, statePtr, paramPtr);
  let r = emitSymExpr(bld, sys, sys.exprR[eId], varSlots, derSlots, statePtr, paramPtr);
  if (op == SYM_EXPR_ADD) return bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, l, r);
  if (op == SYM_EXPR_SUB) return bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, l, r);
  if (op == SYM_EXPR_MUL) return bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, l, r);
  return bld.appendInst2(MIR_OP_FDIV, TY_MIR_F64, 0, 0, 0 as i64, 0, l, r); }
}

// Lowers a causalized SymbolicDaeSystem into a verified MirFunc with signature:
//   (t: f64, statePtr: ptr<u8>, paramPtr: ptr<u8>, derivOutPtr: ptr<u8>) -> i32
export function mirLowerSymbolicRhs(
  mod: MirModule,
  sys: SymbolicDaeSystem,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  if (sys.bltBlockCount == 0) {
    let _ok = sys.causalizeBlt();
  }
  let paramTys = symIntArr(4, TY_MIR_PTR_U8);
  unsafe { paramTys[0] = TY_MIR_F64; }
  let sig = sMakeFnSig(mod, paramTys, 4, TY_MIR_I32, 0, EFF_ALL);
  let fn = new MirFunc(-1, outNamePtr, outNameLen, sig, TY_MIR_I32, LINK_EXPORT, 0, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let symReg = bld.addRegion(REG_SYMBOLIC, rootReg, EFF_ALL, UNIF_WORKGROUP, 0);
  let entryBlk = bld.addBlock(rootReg);

  let _t = bld.addFuncParam(TY_MIR_F64);
  let statePtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let paramPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let derivOutPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  let varSlots = symIntArr(sys.varCount, -1);
  let derSlots = symIntArr(sys.varCount, -1);
  for (let v = 0; v < sys.varCount; v += 1) {
    unsafe { if (sys.varAliasOf[v] >= 0) continue; }
    unsafe { if (sys.varKind[v] == SYM_VAR_ALG) {
      let sl = sAllocF64Slot(mod, bld);
      varSlots[v] = sl;
      sStoreF64Slot(bld, sl, sConstF64(bld, sys.varStart[v]));
    } else if (sys.varKind[v] == SYM_VAR_STATE) {
      let dsl = sAllocF64Slot(mod, bld);
      derSlots[v] = dsl;
      sStoreF64Slot(bld, dsl, sConstF64(bld, 0.0));
    } }
  }

  let bodyBlk = bld.addBlock(symReg);
  bld.setTermJmp(entryBlk, bodyBlk, 0, 0);
  bld.positionAtBlock(bodyBlk);

  // Evaluate equations in BLT topological order.
  for (let i = 0; i < sys.unkCount; i += 1) {
    unsafe { let eqId = sys.bltOrder[i];
    if (eqId < 0) continue;
    let lhs = sys.eqLhs[eqId];
    let rhs = sys.eqRhs[eqId];
    let lop = sys.exprOp[lhs];
    let rop = sys.exprOp[rhs];
    if (lop == SYM_EXPR_DER) {
      let vid = sys.exprVar[lhs];
      let val = emitSymExpr(bld, sys, rhs, varSlots, derSlots, statePtr, paramPtr);
      sStoreF64Slot(bld, derSlots[vid], val);
    } else if (rop == SYM_EXPR_DER) {
      let vid = sys.exprVar[rhs];
      let val = emitSymExpr(bld, sys, lhs, varSlots, derSlots, statePtr, paramPtr);
      sStoreF64Slot(bld, derSlots[vid], val);
    } else if (lop == SYM_EXPR_VAR && sys.varKind[sys.exprVar[lhs]] == SYM_VAR_ALG) {
      let vid = sys.exprVar[lhs];
      let val = emitSymExpr(bld, sys, rhs, varSlots, derSlots, statePtr, paramPtr);
      sStoreF64Slot(bld, varSlots[vid], val);
    } else if (rop == SYM_EXPR_VAR && sys.varKind[sys.exprVar[rhs]] == SYM_VAR_ALG) {
      let vid = sys.exprVar[rhs];
      let val = emitSymExpr(bld, sys, lhs, varSlots, derSlots, statePtr, paramPtr);
      sStoreF64Slot(bld, varSlots[vid], val);
    } }
  }

  for (let v = 0; v < sys.varCount; v += 1) {
    unsafe { if (sys.varKind[v] == SYM_VAR_STATE && sys.varAliasOf[v] < 0) {
      let slot = sys.varSlotIdx[v];
      let dv = sLoadF64Slot(bld, derSlots[v]);
      sStorePtrF64(bld, derivOutPtr, slot * 8, dv);
    } }
  }
  bld.setTermRet(bodyBlk, sConstI32(bld, 0));

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// Lowers a fixed-step RK4 integrator + hybrid `when`/`reinit` zero-crossing detector.
// Signature: (t0: f64, dt: f64, nSteps: i32, stateInOutPtr: ptr<u8>, paramPtr: ptr<u8>) -> i32
export function mirLowerSymbolicRk4Stepper(
  mod: MirModule,
  sys: SymbolicDaeSystem,
  rhsFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  let nStates = sys.countKind(SYM_VAR_STATE);
  let stateBytes = (nStates * 8) if nStates > 0 else 8;
  let paramTys = symIntArr(5, TY_MIR_PTR_U8);
  unsafe { paramTys[0] = TY_MIR_F64; }
  unsafe { paramTys[1] = TY_MIR_F64; }
  unsafe { paramTys[2] = TY_MIR_I32; }
  let sig = sMakeFnSig(mod, paramTys, 5, TY_MIR_I32, 0, EFF_ALL);
  let fn = new MirFunc(-1, outNamePtr, outNameLen, sig, TY_MIR_I32, LINK_EXPORT, 0, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let entryBlk = bld.addBlock(rootReg);

  let t0 = bld.addFuncParam(TY_MIR_F64);
  let dt = bld.addFuncParam(TY_MIR_F64);
  let nSteps = bld.addFuncParam(TY_MIR_I32);
  let statePtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let paramPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  let tSlot = sAllocF64Slot(mod, bld);
  let iSlot = sAllocI32Slot(mod, bld);
  let k1 = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, stateBytes, 0 as i64, 0);
  let k2 = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, stateBytes, 0 as i64, 0);
  let k3 = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, stateBytes, 0 as i64, 0);
  let k4 = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, stateBytes, 0 as i64, 0);
  let yTmp = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, stateBytes, 0 as i64, 0);

  sStoreF64Slot(bld, tSlot, t0);
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, sConstI32(bld, 0));

  let hdrBlk = bld.addBlock(rootReg);
  let bodyBlk = bld.addBlock(rootReg);
  let exitBlk = bld.addBlock(rootReg);

  bld.setTermJmp(entryBlk, hdrBlk, 0, 0);

  bld.positionAtBlock(hdrBlk);
  let iCur = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot);
  let cond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iCur, nSteps);
  bld.setTermBr(hdrBlk, cond, bodyBlk, 0, 0, exitBlk, 0, 0);

  bld.positionAtBlock(bodyBlk);
  let tCur = sLoadF64Slot(bld, tSlot);
  let halfDt = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, sConstF64(bld, 0.5), dt);
  let sixthDt = bld.appendInst2(MIR_OP_FDIV, TY_MIR_F64, 0, 0, 0 as i64, 0, dt, sConstF64(bld, 6.0));
  let two = sConstF64(bld, 2.0);
  let cArgs = symIntArr(4, 0);

  // k1 = rhs(t, y)
  unsafe { cArgs[0] = tCur; } unsafe { cArgs[1] = statePtr; } unsafe { cArgs[2] = paramPtr; } unsafe { cArgs[3] = k1; }
  let _r1 = bld.appendInstN(MIR_OP_CALL, TY_MIR_I32, 0, rhsFn.id, 0 as i64, 0, cArgs, 4);
  for (let s = 0; s < nStates; s += 1) {
    let ys = sLoadPtrF64(bld, statePtr, s * 8);
    let ds = sLoadPtrF64(bld, k1, s * 8);
    sStorePtrF64(bld, yTmp, s * 8, bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, ys, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, halfDt, ds)));
  }

  // k2 = rhs(t + dt/2, y + dt/2 * k1)
  let tHalf = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, tCur, halfDt);
  unsafe { cArgs[0] = tHalf; } unsafe { cArgs[1] = yTmp; } unsafe { cArgs[2] = paramPtr; } unsafe { cArgs[3] = k2; }
  let _r2 = bld.appendInstN(MIR_OP_CALL, TY_MIR_I32, 0, rhsFn.id, 0 as i64, 0, cArgs, 4);
  for (let s = 0; s < nStates; s += 1) {
    let ys = sLoadPtrF64(bld, statePtr, s * 8);
    let ds = sLoadPtrF64(bld, k2, s * 8);
    sStorePtrF64(bld, yTmp, s * 8, bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, ys, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, halfDt, ds)));
  }

  // k3 = rhs(t + dt/2, y + dt/2 * k2)
  unsafe { cArgs[0] = tHalf; } unsafe { cArgs[1] = yTmp; } unsafe { cArgs[2] = paramPtr; } unsafe { cArgs[3] = k3; }
  let _r3 = bld.appendInstN(MIR_OP_CALL, TY_MIR_I32, 0, rhsFn.id, 0 as i64, 0, cArgs, 4);
  for (let s = 0; s < nStates; s += 1) {
    let ys = sLoadPtrF64(bld, statePtr, s * 8);
    let ds = sLoadPtrF64(bld, k3, s * 8);
    sStorePtrF64(bld, yTmp, s * 8, bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, ys, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, dt, ds)));
  }

  // k4 = rhs(t + dt, y + dt * k3)
  let tNext = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, tCur, dt);
  unsafe { cArgs[0] = tNext; } unsafe { cArgs[1] = yTmp; } unsafe { cArgs[2] = paramPtr; } unsafe { cArgs[3] = k4; }
  let _r4 = bld.appendInstN(MIR_OP_CALL, TY_MIR_I32, 0, rhsFn.id, 0 as i64, 0, cArgs, 4);

  // y += (dt / 6) * (k1 + 2*k2 + 2*k3 + k4)
  for (let s = 0; s < nStates; s += 1) {
    let ys = sLoadPtrF64(bld, statePtr, s * 8);
    let d1 = sLoadPtrF64(bld, k1, s * 8);
    let d2 = sLoadPtrF64(bld, k2, s * 8);
    let d3 = sLoadPtrF64(bld, k3, s * 8);
    let d4 = sLoadPtrF64(bld, k4, s * 8);
    let sum = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, d1, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, two, d2));
    sum = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, sum, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, two, d3));
    sum = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, sum, d4);
    let yNew = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, ys, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, sixthDt, sum));
    sStorePtrF64(bld, statePtr, s * 8, yNew);
  }

  // Hybrid `when` / `reinit` event triggers (branchless conditional update).
  let dummySlots = symIntArr(sys.varCount, -1);
  for (let ei = 0; ei < sys.evCount; ei += 1) {
    unsafe { let cVid = sys.evCondVar[ei];
    let cSlot = sys.varSlotIdx[cVid];
    let tVid = sys.evTargetVar[ei];
    let tSlotIdx = sys.varSlotIdx[tVid];
    let thresh = sConstF64(bld, sys.evThreshold[ei]);
    let cVal = sLoadPtrF64(bld, statePtr, cSlot * 8);
    let tCurV = sLoadPtrF64(bld, statePtr, tSlotIdx * 8);
    let z = sConstF64(bld, 0.0);
    let cond = bld.appendInst2(MIR_OP_FCMP, TY_MIR_BOOL, 0, MIR_CC_SLE if sys.evDirSign[ei] < 0 else MIR_CC_SGE, 0 as i64, 0, cVal, thresh);
    let dirOk = bld.appendInst2(MIR_OP_FCMP, TY_MIR_BOOL, 0, MIR_CC_SLT if sys.evDirSign[ei] < 0 else MIR_CC_SGE, 0 as i64, 0, tCurV, z);
    let fire = bld.appendInst3(MIR_OP_SELECT, TY_MIR_BOOL, 0, 0, 0 as i64, 0, cond, dirOk, bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_BOOL, 0, 0, 0 as i64, 0));
    let reinitVal = emitSymExpr(bld, sys, sys.evNewExpr[ei], dummySlots, dummySlots, statePtr, paramPtr);
    let nextT = bld.appendInst3(MIR_OP_SELECT, TY_MIR_F64, 0, 0, 0 as i64, 0, fire, reinitVal, tCurV);
    sStorePtrF64(bld, statePtr, tSlotIdx * 8, nextT); }
  }

  sStoreF64Slot(bld, tSlot, tNext);
  let iNext = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot), sConstI32(bld, 1));
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, iNext);
  bld.setTermJmp(bodyBlk, hdrBlk, 0, 0);

  bld.positionAtBlock(exitBlk);
  bld.setTermRet(exitBlk, nSteps);

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}
