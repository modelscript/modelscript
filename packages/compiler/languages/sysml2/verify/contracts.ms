// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Contract, Parametric Constraint, Requirement Satisfaction, & UNSAT Core Verifier.
// Wired directly into std/formal/lra-simplex.ms, std/formal/verify-pipeline.ms, & std/data/reporters.ms.

import { stdAlloc, stdSliceEq } from "../../../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../../../std/alloc/scratch-pool";
import { diagBufCode, diagBufCount, diagBufEmit, diagBufMsgLen, diagBufMsgPtr, diagBufStart, StdBuf, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufSlice, stdBufStr } from "../../../std/text/buf";
import { stringInternerIntern } from "../../../std/text/interner";
import { CtrfReporter, DiagSeverity, SarifReporter, TestOutcome } from "../../../std/data/reporters";
import { BoundKind, LraLitId, LraSimplex, LraStatus, LraVarId } from "../../../std/formal/lra-simplex";
import { RelOp } from "../../../std/formal/dpll-t";
import { MultiPoly, NlsatConstraintId, NlsatSolver, NlsatStatus, NlsatVarId } from "../../../std/formal/nlsat-provers";
import { FormalVerifyPipeline, VerifyLevel, VerifyReport } from "../../../std/formal/verify-pipeline";
import { CST_ANON_LIST, CstArena, CstNode, cstNodePtr } from "../../../dsl/linear-cst";
import { CST_R_BLOCK_BODY, CST_R_EXPR, CST_R_NAMESPACE_MEMBER, CST_R_STMT_END, CST_R_VALUE_INIT } from "../glr-tables";
import {
  REL_SATISFIES,
  SYM_DEF,
  SYM_USAGE,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlIntern,
  sysmlRelArena,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "../indexer";
import {
  SE_BIN,
  SE_BOOL,
  SE_IDENT,
  SE_NUM,
  SE_UNARY,
  SE_UNIT,
  SOP_ADD,
  SOP_EQ,
  SOP_GE,
  SOP_GT,
  SOP_LE,
  SOP_LT,
  SOP_MUL,
  SOP_NEG,
  SOP_SUB,
  SysmlExprNode,
  sysmlEvalExpr,
  sysmlExprArenaNew,
  sysmlExprPtr,
  sysmlLowerCstExpr,
} from "../expr-ir";
import { sysmlQueryResolve } from "../queries";

fn kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

// Extract linear form `sum(coeffs[i]*vars[i]) <=/>=/== rhs` from an expr node.
@unsafe
function collectConstraintExprNodes(
  cstArenaPtr: usize,
  nodeId: i32,
  outIds: ptr<i32>,
  cntPtr: ptr<i32>,
  maxOut: i32,
  depth: i32
): void {
  if (nodeId < 0 || depth > 24 || cntPtr[0] >= maxOut) return;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, nodeId));
  let k: i32 = cn.kind;
  if (k == CST_R_EXPR) {
    outIds[cntPtr[0]] = nodeId;
    cntPtr[0] = cntPtr[0] + 1;
    return;
  }
  if (k == CST_R_NAMESPACE_MEMBER) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      let chn: CstNode = changetype<CstNode>(cstNodePtr(cstArenaPtr, ch));
      if (chn.kind == CST_R_EXPR) {
        outIds[cntPtr[0]] = ch;
        cntPtr[0] = cntPtr[0] + 1;
        return;
      }
      ch = chn.nextSibling;
    }
    return;
  }
  if (depth == 0 || k == CST_R_BLOCK_BODY || k == CST_R_STMT_END || k == CST_R_VALUE_INIT || k == CST_ANON_LIST) {
    let ch: i32 = cn.firstChild;
    while (ch >= 0) {
      collectConstraintExprNodes(cstArenaPtr, ch, outIds, cntPtr, maxOut, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(cstArenaPtr, ch)).nextSibling;
    }
  }
}

// Extract linear form `sum(coeffs[i]*vars[i]) <=/>=/== rhs` from an expr node.
// Returns true if comparison expression was successfully linearized.
export fn sysmlLinearizeCmp(
  lra: ptr<LraSimplex>,
  ea: usize,
  exprId: i32,
  varNameIds: ptr<i32>,
  lraVars: ptr<LraVarId>,
  varCountPtr: ptr<i32>,
  tp: usize,
  outKind: ptr<i32>,
  outVars: ptr<LraVarId>,
  outCoeffs: ptr<f64>,
  outLen: ptr<i32>,
  outRhs: ptr<f64>,
  negate: bool
): bool {
  if (ea == 0 || exprId < 0) return false;
  let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, exprId));
  if (en.kind != SE_BIN) return false;
  let op: i32 = en.op;
  if (op != SOP_LE && op != SOP_LT && op != SOP_GE && op != SOP_GT && op != SOP_EQ) return false;

  let bKind: BoundKind = BoundKind.Le;
  if (!negate) {
    if (op == SOP_LE) bKind = BoundKind.Le;
    else if (op == SOP_LT) bKind = BoundKind.Lt;
    else if (op == SOP_GE) bKind = BoundKind.Ge;
    else if (op == SOP_GT) bKind = BoundKind.Gt;
    else bKind = BoundKind.Eq;
  } else {
    if (op == SOP_LE) bKind = BoundKind.Gt;
    else if (op == SOP_LT) bKind = BoundKind.Ge;
    else if (op == SOP_GE) bKind = BoundKind.Lt;
    else if (op == SOP_GT) bKind = BoundKind.Le;
    else bKind = BoundKind.Lt; // strict inequality fallback for !=
  }

  let termsLen: i32 = 0;
  let rhsConst: f64 = 0.0;
  let lenBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let rhsBox: ptr<f64> = stdAlloc(8) as ptr<f64>;
  lenBox[0] = 0;
  rhsBox[0] = 0.0;

  if (!collectLinearSide(lra, ea, en.left, 1.0, varNameIds, lraVars, varCountPtr, tp, outVars, outCoeffs, lenBox, rhsBox)) {
    return false;
  }
  if (!collectLinearSide(lra, ea, en.right, -1.0, varNameIds, lraVars, varCountPtr, tp, outVars, outCoeffs, lenBox, rhsBox)) {
    return false;
  }
  termsLen = lenBox[0];
  rhsConst = -rhsBox[0];

  outKind[0] = bKind as i32;
  outLen[0] = termsLen;
  outRhs[0] = rhsConst;
  return true;
}

function getOrAddLraVar(
  lra: ptr<LraSimplex>,
  varNameIds: ptr<i32>,
  lraVars: ptr<LraVarId>,
  varCountPtr: ptr<i32>,
  nameId: i32
): LraVarId {
  let vc: i32 = varCountPtr[0];
  for (let i: i32 = 0; i < vc; i += 1) {
    if (varNameIds[i] == nameId) return lraVars[i];
  }
  let v: LraVarId = lra.newVar();
  if (vc < 64) {
    varNameIds[vc] = nameId;
    lraVars[vc] = v;
    varCountPtr[0] = vc + 1;
  }
  return v;
}

function collectLinearSide(
  lra: ptr<LraSimplex>,
  ea: usize,
  eid: i32,
  sign: f64,
  varNameIds: ptr<i32>,
  lraVars: ptr<LraVarId>,
  varCountPtr: ptr<i32>,
  tp: usize,
  outVars: ptr<LraVarId>,
  outCoeffs: ptr<f64>,
  lenBox: ptr<i32>,
  constBox: ptr<f64>
): bool {
  if (eid < 0) return false;
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (n.kind == SE_NUM) {
    constBox[0] = constBox[0] + sign * n.numVal;
    return true;
  }
  if (n.kind == SE_UNIT) {
    return collectLinearSide(lra, ea, n.left, sign, varNameIds, lraVars, varCountPtr, tp, outVars, outCoeffs, lenBox, constBox);
  }
  if (n.kind == SE_UNARY && n.op == SOP_NEG) {
    return collectLinearSide(lra, ea, n.left, -sign, varNameIds, lraVars, varCountPtr, tp, outVars, outCoeffs, lenBox, constBox);
  }
  if (n.kind == SE_IDENT) {
    let nid: i32 = sysmlIntern(tp, n.textPtr, n.textLen);
    let lv: LraVarId = getOrAddLraVar(lra, varNameIds, lraVars, varCountPtr, nid);
    let idx: i32 = lenBox[0];
    if (idx < 32) {
      outVars[idx] = lv;
      outCoeffs[idx] = sign;
      lenBox[0] = idx + 1;
    }
    return true;
  }
  if (n.kind == SE_BIN) {
    if (n.op == SOP_ADD) {
      return collectLinearSide(lra, ea, n.left, sign, varNameIds, lraVars, varCountPtr, tp, outVars, outCoeffs, lenBox, constBox) &&
        collectLinearSide(lra, ea, n.right, sign, varNameIds, lraVars, varCountPtr, tp, outVars, outCoeffs, lenBox, constBox);
    }
    if (n.op == SOP_SUB) {
      return collectLinearSide(lra, ea, n.left, sign, varNameIds, lraVars, varCountPtr, tp, outVars, outCoeffs, lenBox, constBox) &&
        collectLinearSide(lra, ea, n.right, -sign, varNameIds, lraVars, varCountPtr, tp, outVars, outCoeffs, lenBox, constBox);
    }
    if (n.op == SOP_MUL) {
      let ln: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, n.left));
      let rn: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, n.right));
      if (ln.kind == SE_NUM) {
        return collectLinearSide(lra, ea, n.right, sign * ln.numVal, varNameIds, lraVars, varCountPtr, tp, outVars, outCoeffs, lenBox, constBox);
      }
      if (rn.kind == SE_NUM) {
        return collectLinearSide(lra, ea, n.left, sign * rn.numVal, varNameIds, lraVars, varCountPtr, tp, outVars, outCoeffs, lenBox, constBox);
      }
    }
  }
  return false;
}

fn stringInternerLookupOrIntern(tp: usize, p: usize, len: i32): i32 {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  return sysmlInternHelper(tbl.internerPtr, p, len);
}

fn sysmlInternHelper(ip: usize, p: usize, len: i32): i32 {
  return stringInternerIntern(ip, p, len);
}

// Run constraint/requirement/contract/UNSAT-core verification (5001, 5002, 5003, 5009, 5010, 5011)
export fn sysmlVerifyContracts(tp: usize, diagBufPtr: usize, level: VerifyLevel): i32 {
  if (tp == 0 || diagBufPtr == 0) return 0;
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let pool: ptr<ScratchPool> = scratchPoolNew(262144);
  let pipe: ptr<FormalVerifyPipeline> = FormalVerifyPipeline.create(level, pool);
  let lra: ptr<LraSimplex> = LraSimplex.create(64);
  let varNameIds: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
  let lraVars: ptr<LraVarId> = stdAlloc(64 * 4) as ptr<LraVarId>;
  let varCountPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  varCountPtr[0] = 0;

  let outKind: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outVars: ptr<LraVarId> = stdAlloc(32 * 4) as ptr<LraVarId>;
  let outCoeffs: ptr<f64> = stdAlloc(32 * 8) as ptr<f64>;
  let outLen: ptr<i32> = stdAlloc(4) as ptr<i32>;
  let outRhs: ptr<f64> = stdAlloc(8) as ptr<f64>;

  // Collect numeric attribute bindings inside each parent scope
  let maxVars: i32 = 64;
  let bindNames: ptr<usize> = stdAlloc(maxVars * sizeof(usize)) as ptr<usize>;
  let bindLens: ptr<i32> = stdAlloc(maxVars * 4) as ptr<i32>;
  let bindVals: ptr<f64> = stdAlloc(maxVars * 8) as ptr<f64>;
  let ea: usize = sysmlExprArenaNew(64);
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  let reqConstraintLits: i32 = 0;
  let reqLitSymMap: ptr<i32> = stdAlloc(128 * 4) as ptr<i32>;

  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    let seArena: usize = sysmlSymArena(tp, i);

    // Bind scalar attribute values into LRA for global/package consistency checks
    if (se.valCstId >= 0 && kwIs(tp, se.elemKwId, "attribute" as ptr<u8>, 9)) {
      let veid: i32 = sysmlLowerCstExpr(ea, seArena, se.valCstId);
      let v: f64 = sysmlEvalExpr(ea, veid, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
      if (okBox[0] != 0 && se.nameId >= 0) {
        let lv: LraVarId = getOrAddLraVar(lra, varNameIds, lraVars, varCountPtr, se.nameId);
        lra.assertBound(lv, BoundKind.Eq, v, (i + 1) as LraLitId);
      }
    }

    // Check `assert` / `require` / `constraint` / `assume` usages with value expressions or constraint bodies
    let isAssert: bool = kwIs(tp, se.elemKwId, "assert" as ptr<u8>, 6);
    let isRequire: bool = kwIs(tp, se.elemKwId, "require" as ptr<u8>, 7);
    let isAssume: bool = kwIs(tp, se.elemKwId, "assume" as ptr<u8>, 6);
    if (isAssert || isRequire || isAssume) {
      // Gather sibling attribute bindings from enclosing scope
      let nBinds: i32 = 0;
      for (let j: i32 = 0; j < tbl.symCount && nBinds < maxVars; j += 1) {
        let sib: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
        if (sib.parentId == se.parentId && sib.valCstId >= 0 && kwIs(tp, sib.elemKwId, "attribute" as ptr<u8>, 9) && sib.nameId >= 0) {
          let ve: i32 = sysmlLowerCstExpr(ea, sysmlSymArena(tp, j), sib.valCstId);
          let val: f64 = sysmlEvalExpr(ea, ve, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
          if (okBox[0] != 0) {
            store<usize>((bindNames as usize) + ((nBinds * sizeof(usize)) as usize), sysmlStrPtr(tp, sib.nameId));
            bindLens[nBinds] = sysmlStrLen(tp, sib.nameId);
            bindVals[nBinds] = val;
            nBinds += 1;
          }
        }
      }

      // Inspect CST children of this constraint node for boolean expressions
      let exprBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
      let exprCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
      exprCntBox[0] = 0;
      collectConstraintExprNodes(seArena, se.cstNodeId, exprBuf, exprCntBox, 64, 0);
      let nExprs: i32 = exprCntBox[0];
      for (let ei0: i32 = 0; ei0 < nExprs; ei0 += 1) {
        let curE: i32 = exprBuf[ei0];
        let chN: CstNode = changetype<CstNode>(cstNodePtr(seArena, curE));
        let eid: i32 = sysmlLowerCstExpr(ea, seArena, curE);
        if (eid >= 0) {
          let evalRes: f64 = sysmlEvalExpr(ea, eid, bindNames as usize, bindLens, bindVals, nBinds, okBox);
          if (okBox[0] != 0 && evalRes == 0.0) {
            let code: i32 = isRequire ? 5002 : (isAssume ? 5003 : 5001);
            let msg: ptr<u8> = isRequire
              ? ("Requirement constraint evaluated to false." as ptr<u8>)
              : (isAssume ? ("Interface assumption contract violated." as ptr<u8>) : ("Assert constraint evaluated to false." as ptr<u8>));
            let msgLen: i32 = isRequire ? 42 : (isAssume ? 39 : 37);
            diagBufEmit(diagBufPtr, code, chN.start, chN.end, msg as usize, msgLen);
          }
          if (sysmlLinearizeCmp(lra, ea, eid, varNameIds, lraVars, varCountPtr, tp, outKind, outVars, outCoeffs, outLen, outRhs, false)) {
            let litId: i32 = 1000 + reqConstraintLits;
            if (reqConstraintLits < 128) {
              reqLitSymMap[reqConstraintLits] = se.parentId >= 0 ? se.parentId : i;
              reqConstraintLits += 1;
            }
            lra.assertLinear(outVars, outCoeffs, outLen[0], outKind[0] as BoundKind, outRhs[0], litId as LraLitId);
          }
        }
      }
    }
  }

  // Check conflicting requirements via LraSimplex UNSAT core (5010)
  // Note: FormalVerifyPipeline treats LRA UNSAT as CheckSafe (for violation queries);
  // for requirement consistency, UNSAT means the requirement set is mutually conflicting.
  if (reqConstraintLits > 0) {
    pipe.addLraCheck("sysml-constraints" as usize, 17, lra, 256, "model.sysml" as usize, 11, 1);
    let rep: VerifyReport = pipe.runAll();
    if (rep.allSafe) {
      let cc: i32 = lra.getConflictCount();
      if (cc > 0) {
        let msg: ptr<u8> = "Conflicting requirements detected (UNSAT core)." as ptr<u8>;
        diagBufEmit(diagBufPtr, 5010, 0, 0, msg as usize, 49);
      }
    }
  }

  // Check `satisfy req by part` against evaluated requirements (5009)
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind != REL_SATISFIES || r.srcNameId < 0) continue;
    let reqSym: i32 = sysmlQueryResolve(tp, r.ownerSymId, r.srcNameId);
    if (reqSym < 0) continue;
    let partSym: i32 = r.tgtNameId >= 0 ? sysmlQueryResolve(tp, r.ownerSymId, r.tgtNameId) : r.ownerSymId;
    if (partSym < 0) continue;

    // Gather part attribute bindings
    let nBinds: i32 = 0;
    for (let j: i32 = 0; j < tbl.symCount && nBinds < maxVars; j += 1) {
      let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
      if (ch.parentId == partSym && ch.valCstId >= 0 && ch.nameId >= 0) {
        let ve: i32 = sysmlLowerCstExpr(ea, sysmlSymArena(tp, j), ch.valCstId);
        let val: f64 = sysmlEvalExpr(ea, ve, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
        if (okBox[0] != 0) {
          store<usize>((bindNames as usize) + ((nBinds * sizeof(usize)) as usize), sysmlStrPtr(tp, ch.nameId));
          bindLens[nBinds] = sysmlStrLen(tp, ch.nameId);
          bindVals[nBinds] = val;
          nBinds += 1;
        }
      }
    }
    if (nBinds == 0) continue;

    // Evaluate require constraints inside reqSym
    for (let j: i32 = 0; j < tbl.symCount; j += 1) {
      let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
      if (ch.parentId == reqSym && (kwIs(tp, ch.elemKwId, "require" as ptr<u8>, 7) || kwIs(tp, ch.elemKwId, "constraint" as ptr<u8>, 10))) {
        let chArena: usize = sysmlSymArena(tp, j);
        let exprBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
        let exprCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
        exprCntBox[0] = 0;
        collectConstraintExprNodes(chArena, ch.cstNodeId, exprBuf, exprCntBox, 64, 0);
        for (let ei0: i32 = 0; ei0 < exprCntBox[0]; ei0 += 1) {
          let eid: i32 = sysmlLowerCstExpr(ea, chArena, exprBuf[ei0]);
          if (eid >= 0) {
            let v: f64 = sysmlEvalExpr(ea, eid, bindNames as usize, bindLens, bindVals, nBinds, okBox);
            if (okBox[0] != 0 && v == 0.0) {
              let msg: ptr<u8> = "Part violates satisfied requirement constraint." as ptr<u8>;
              diagBufEmit(diagBufPtr, 5009, r.startByte, r.endByte, msg as usize, 48);
            }
          }
        }
      }
    }
  }

  // Lower nonlinear polynomial expressions into MultiPoly + NlsatSolver when Exhaustive
  let nlVarNames: ptr<i32> = stdAlloc(32) as ptr<i32>;
  let nlVarCountPtr: ptr<i32> = stdAlloc(4) as ptr<i32>;
  nlVarCountPtr[0] = 0;
  let nlsat: ptr<NlsatSolver> = NlsatSolver.create(8);
  let nlsatCount: i32 = 0;
  if (level == VerifyLevel.Exhaustive) {
    for (let i: i32 = 0; i < tbl.symCount; i += 1) {
      let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
      if (!kwIs(tp, se.elemKwId, "assert" as ptr<u8>, 6) && !kwIs(tp, se.elemKwId, "require" as ptr<u8>, 7)) continue;
      let seArena: usize = sysmlSymArena(tp, i);
      let exprBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
      let exprCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
      exprCntBox[0] = 0;
      collectConstraintExprNodes(seArena, se.cstNodeId, exprBuf, exprCntBox, 64, 0);
      for (let ei0: i32 = 0; ei0 < exprCntBox[0]; ei0 += 1) {
        let eid: i32 = sysmlLowerCstExpr(ea, seArena, exprBuf[ei0]);
        if (eid >= 0) {
          let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
          if (en.kind == SE_BIN && (en.op == SOP_LE || en.op == SOP_LT || en.op == SOP_GE || en.op == SOP_GT || en.op == SOP_EQ)) {
            if (!sysmlLinearizeCmp(lra, ea, eid, varNameIds, lraVars, varCountPtr, tp, outKind, outVars, outCoeffs, outLen, outRhs, false)) {
              let lhsP: ptr<MultiPoly> = lowerToMultiPoly(ea, en.left, tp, nlVarNames, nlVarCountPtr);
              let rhsP: ptr<MultiPoly> = lowerToMultiPoly(ea, en.right, tp, nlVarNames, nlVarCountPtr);
              if ((lhsP as usize) != 0 && (rhsP as usize) != 0) {
                let diffP: ptr<MultiPoly> = lhsP.sub(rhsP);
                let relOp: RelOp = RelOp.Le;
                if (en.op == SOP_LT) relOp = RelOp.Lt;
                else if (en.op == SOP_GE) relOp = RelOp.Ge;
                else if (en.op == SOP_GT) relOp = RelOp.Gt;
                else if (en.op == SOP_EQ) relOp = RelOp.Eq;
                nlsat.addConstraint((nlsatCount + 1) as NlsatConstraintId, diffP, relOp);
                nlsatCount += 1;
              }
            }
          }
        }
      }
    }
    if (nlsatCount > 0) {
      let nRes: NlsatStatus = nlsat.solve(256);
      if (nRes == NlsatStatus.Unsat) {
        let msg: ptr<u8> = "Nonlinear real arithmetic constraint system is unsatisfiable." as ptr<u8>;
        diagBufEmit(diagBufPtr, 5010, 0, 0, msg as usize, 61);
      }
    }
  }

  // 5011: Interprocedural contract check on `perform` / `calc` calls with `assume`/`in` preconditions
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let callSym: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (callSym.typeNameId < 0 || !kwIs(tp, callSym.elemKwId, "perform" as ptr<u8>, 7)) continue;
    let calleeId: i32 = sysmlQueryResolve(tp, callSym.parentId, callSym.typeNameId);
    if (calleeId < 0) continue;
    // Gather caller sibling bindings
    let nBinds: i32 = 0;
    for (let j: i32 = 0; j < tbl.symCount && nBinds < maxVars; j += 1) {
      let sib: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
      if (sib.parentId == callSym.parentId && sib.valCstId >= 0 && sib.nameId >= 0) {
        let ve: i32 = sysmlLowerCstExpr(ea, sysmlSymArena(tp, j), sib.valCstId);
        let val: f64 = sysmlEvalExpr(ea, ve, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
        if (okBox[0] != 0) {
          store<usize>((bindNames as usize) + ((nBinds * sizeof(usize)) as usize), sysmlStrPtr(tp, sib.nameId));
          bindLens[nBinds] = sysmlStrLen(tp, sib.nameId);
          bindVals[nBinds] = val;
          nBinds += 1;
        }
      }
    }
    if (nBinds == 0) continue;
    for (let j: i32 = 0; j < tbl.symCount; j += 1) {
      let pre: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
      if (pre.parentId == calleeId && kwIs(tp, pre.elemKwId, "assume" as ptr<u8>, 6)) {
        let preArena: usize = sysmlSymArena(tp, j);
        let exprBuf: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
        let exprCntBox: ptr<i32> = stdAlloc(4) as ptr<i32>;
        exprCntBox[0] = 0;
        collectConstraintExprNodes(preArena, pre.cstNodeId, exprBuf, exprCntBox, 64, 0);
        for (let ei0: i32 = 0; ei0 < exprCntBox[0]; ei0 += 1) {
          let eid: i32 = sysmlLowerCstExpr(ea, preArena, exprBuf[ei0]);
          if (eid >= 0) {
            let v: f64 = sysmlEvalExpr(ea, eid, bindNames as usize, bindLens, bindVals, nBinds, okBox);
            if (okBox[0] != 0 && v == 0.0) {
              let msg: ptr<u8> = "Interprocedural precondition contract violated at call site." as ptr<u8>;
              diagBufEmit(diagBufPtr, 5011, callSym.startByte, callSym.endByte, msg as usize, 58);
            }
          }
        }
      }
    }
  }

  pipe.dispose();
  return diagBufCount(diagBufPtr);
}

function lowerToMultiPoly(
  ea: usize,
  eid: i32,
  tp: usize,
  varNameIds: ptr<i32>,
  varCountPtr: ptr<i32>
): ptr<MultiPoly> {
  if (eid < 0) return 0 as ptr<MultiPoly>;
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
  if (n.kind == SE_NUM) return MultiPoly.constant(8, n.numVal);
  if (n.kind == SE_UNIT) return lowerToMultiPoly(ea, n.left, tp, varNameIds, varCountPtr);
  if (n.kind == SE_IDENT) {
    let nid: i32 = sysmlIntern(tp, n.textPtr, n.textLen);
    let vc: i32 = varCountPtr[0];
    let idx: i32 = -1;
    for (let i: i32 = 0; i < vc; i += 1) {
      if (varNameIds[i] == nid) { idx = i; break; }
    }
    if (idx < 0 && vc < 8) {
      idx = vc;
      varNameIds[vc] = nid;
      varCountPtr[0] = vc + 1;
    }
    if (idx < 0) return 0 as ptr<MultiPoly>;
    return MultiPoly.variable(8, idx as NlsatVarId, 1.0);
  }
  if (n.kind == SE_UNARY && n.op == SOP_NEG) {
    let inner: ptr<MultiPoly> = lowerToMultiPoly(ea, n.left, tp, varNameIds, varCountPtr);
    return (inner as usize) != 0 ? inner.scale(-1.0) : (0 as ptr<MultiPoly>);
  }
  if (n.kind == SE_BIN) {
    let l: ptr<MultiPoly> = lowerToMultiPoly(ea, n.left, tp, varNameIds, varCountPtr);
    let r: ptr<MultiPoly> = lowerToMultiPoly(ea, n.right, tp, varNameIds, varCountPtr);
    if ((l as usize) == 0 || (r as usize) == 0) return 0 as ptr<MultiPoly>;
    if (n.op == SOP_ADD) return l.add(r);
    if (n.op == SOP_SUB) return l.sub(r);
    if (n.op == SOP_MUL) return l.mul(r);
  }
  return 0 as ptr<MultiPoly>;
}

// Emit OASIS SARIF 2.1.0 report JSON from DiagBuf
export fn sysmlEmitSarifReport(diagBufPtr: usize, uriPtr: usize, uriLen: i32): usize {
  let rep: ptr<SarifReporter> = SarifReporter.create("modelscript-sysml2" as usize, 18, "2.0.0" as usize, 5, 0 as ptr<ScratchPool>);
  rep.setDefaultTarget(uriPtr, uriLen);
  let n: i32 = diagBufCount(diagBufPtr);
  for (let i: i32 = 0; i < n; i += 1) {
    let code: i32 = diagBufCode(diagBufPtr, i);
    let rb: usize = stdBufNew(16);
    stdBufStr(rb, "SYSML" as ptr<u8>);
    stdBufI32(rb, code);
    let sev: DiagSeverity = code >= 4000 || (code >= 2002 && code <= 3999) ? DiagSeverity.Error : DiagSeverity.Warning;
    rep.addResult(
      stdBufDataPtr(rb),
      stdBufLen(rb),
      sev,
      diagBufMsgPtr(diagBufPtr, i),
      diagBufMsgLen(diagBufPtr, i),
      uriPtr,
      uriLen,
      1,
      diagBufStart(diagBufPtr, i) + 1,
      1,
      diagBufStart(diagBufPtr, i) + 2
    );
  }
  let out: usize = stdBufNew(1024);
  rep.formatSarif(out as ptr<StdBuf>);
  rep.dispose();
  return out;
}

// Emit CTRF JSON report from DiagBuf
export fn sysmlEmitCtrfReport(diagBufPtr: usize): usize {
  let ctrf: ptr<CtrfReporter> = CtrfReporter.create("modelscript-sysml2" as usize, 18, "2.0.0" as usize, 5, 0 as ptr<ScratchPool>);
  let n: i32 = diagBufCount(diagBufPtr);
  if (n == 0) {
    ctrf.addTest("sysml2-verify" as usize, 13, TestOutcome.Passed, 1, 0, 0);
  } else {
    for (let i: i32 = 0; i < n; i += 1) {
      let tb: usize = stdBufNew(16);
      stdBufStr(tb, "SYSML" as ptr<u8>);
      stdBufI32(tb, diagBufCode(diagBufPtr, i));
      ctrf.addTest(
        stdBufDataPtr(tb),
        stdBufLen(tb),
        TestOutcome.Failed,
        1,
        diagBufMsgPtr(diagBufPtr, i),
        diagBufMsgLen(diagBufPtr, i)
      );
    }
  }
  let out: usize = stdBufNew(1024);
  ctrf.formatCtrf(out as ptr<StdBuf>);
  ctrf.dispose();
  return out;
}

