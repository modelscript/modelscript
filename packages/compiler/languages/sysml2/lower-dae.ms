// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct SysML v2 -> DaeBuilder (std/dae/dae-builder.ms) Lowering for Simulation, FMU, & HIL.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import {
  DAE_CAUS_INPUT,
  DAE_CAUS_LOCAL,
  DAE_CAUS_OUTPUT,
  DAE_VFLAG_NONE,
  DB_EQ_SIMPLE,
  DB_FN_ABS,
  DB_FN_COS,
  DB_FN_EXP,
  DB_FN_LOG,
  DB_FN_MAX,
  DB_FN_MIN,
  DB_FN_SIN,
  DB_FN_SQRT,
  DB_FN_TIME,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_EQ,
  DB_OP_MUL,
  DB_OP_POW,
  DB_OP_SUB,
  daeBuilderNew,
  dbAddEq,
  dbAddVar,
  dbExprBin,
  dbExprCall,
  dbExprDer,
  dbExprNeg,
  dbExprReal,
  dbExprTime,
  dbExprVar,
  dbFindVar,
  dbSetVarBind,
  dbSetVarUnit,
} from "../../std/dae/dae-builder";
import {
  DAE_TYPE_BOOL,
  DAE_TYPE_INT,
  DAE_TYPE_REAL,
  DAE_VAR_CONTINUOUS,
  DAE_VAR_DISCRETE,
  DAE_VAR_PARAM,
} from "../../std/dae/dae-model";
import { CstNode, cstNodePtr } from "../../dsl/linear-cst";
import { CST_R_BLOCK_BODY, CST_R_EXPR, CST_R_NAMESPACE_MEMBER, CST_R_STMT_END } from "./glr-tables";
import {
  REL_CONNECTS,
  SYM_DEF,
  SYM_USAGE,
  SYF_IN,
  SYF_OUT,
  SYF_READONLY,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "./indexer";
import {
  SE_BIN,
  SE_BOOL,
  SE_CALL,
  SE_IDENT,
  SE_MEMBER,
  SE_NUM,
  SE_UNARY,
  SE_UNIT,
  SOP_ADD,
  SOP_DIV,
  SOP_EQ,
  SOP_MUL,
  SOP_NEG,
  SOP_POW,
  SOP_SUB,
  SysmlExprNode,
  sysmlEvalExpr,
  sysmlExprArenaNew,
  sysmlExprPtr,
  sysmlLowerCstExpr,
} from "./expr-ir";
import { sysmlQueryResolve } from "./queries";

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

function lowerExprToDae(bp: usize, ea: usize, exprId: i32, scopePrefixPtr: usize, scopePrefixLen: i32): i32 {
  if (ea == 0 || exprId < 0) return dbExprReal(bp, 0.0);
  let n: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, exprId));
  if (n.kind == SE_NUM) return dbExprReal(bp, n.numVal);
  if (n.kind == SE_BOOL) return dbExprReal(bp, n.boolVal != 0 ? 1.0 : 0.0);
  if (n.kind == SE_UNIT) return lowerExprToDae(bp, ea, n.left, scopePrefixPtr, scopePrefixLen);
  if (n.kind == SE_UNARY) {
    let inner: i32 = lowerExprToDae(bp, ea, n.left, scopePrefixPtr, scopePrefixLen);
    return n.op == SOP_NEG ? dbExprNeg(bp, inner) : inner;
  }
  if (n.kind == SE_IDENT) {
    if (stdSliceEq(n.textPtr, n.textLen, "time" as usize, 4)) return dbExprTime(bp);
    let vid: i32 = dbFindVar(bp, n.textPtr, n.textLen);
    if (vid < 0) {
      vid = dbAddVar(bp, n.textPtr, n.textLen, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 0.0);
    }
    return dbExprVar(bp, vid);
  }
  if (n.kind == SE_MEMBER) {
    // Flatten `a.b` as variable lookup `a_b` or `b`
    let inner: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, n.left));
    let vid: i32 = dbFindVar(bp, n.textPtr, n.textLen);
    if (vid < 0) {
      vid = dbAddVar(bp, n.textPtr, n.textLen, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 0.0);
    }
    return dbExprVar(bp, vid);
  }
  if (n.kind == SE_CALL) {
    let a0: i32 = n.left >= 0 ? lowerExprToDae(bp, ea, n.left, scopePrefixPtr, scopePrefixLen) : -1;
    let a1: i32 = n.right >= 0 ? lowerExprToDae(bp, ea, n.right, scopePrefixPtr, scopePrefixLen) : -1;
    if (stdSliceEq(n.textPtr, n.textLen, "der" as usize, 3) && a0 >= 0) return dbExprDer(bp, a0);
    if (stdSliceEq(n.textPtr, n.textLen, "sin" as usize, 3)) return dbExprCall(bp, DB_FN_SIN, a0, -1);
    if (stdSliceEq(n.textPtr, n.textLen, "cos" as usize, 3)) return dbExprCall(bp, DB_FN_COS, a0, -1);
    if (stdSliceEq(n.textPtr, n.textLen, "exp" as usize, 3)) return dbExprCall(bp, DB_FN_EXP, a0, -1);
    if (stdSliceEq(n.textPtr, n.textLen, "log" as usize, 3)) return dbExprCall(bp, DB_FN_LOG, a0, -1);
    if (stdSliceEq(n.textPtr, n.textLen, "sqrt" as usize, 4)) return dbExprCall(bp, DB_FN_SQRT, a0, -1);
    if (stdSliceEq(n.textPtr, n.textLen, "abs" as usize, 3)) return dbExprCall(bp, DB_FN_ABS, a0, -1);
    if (stdSliceEq(n.textPtr, n.textLen, "min" as usize, 3)) return dbExprCall(bp, DB_FN_MIN, a0, a1);
    if (stdSliceEq(n.textPtr, n.textLen, "max" as usize, 3)) return dbExprCall(bp, DB_FN_MAX, a0, a1);
    return a0 >= 0 ? a0 : dbExprReal(bp, 0.0);
  }
  if (n.kind == SE_BIN) {
    let l: i32 = lowerExprToDae(bp, ea, n.left, scopePrefixPtr, scopePrefixLen);
    let r: i32 = lowerExprToDae(bp, ea, n.right, scopePrefixPtr, scopePrefixLen);
    if (n.op == SOP_ADD) return dbExprBin(bp, DB_OP_ADD, l, r);
    if (n.op == SOP_SUB) return dbExprBin(bp, DB_OP_SUB, l, r);
    if (n.op == SOP_MUL) return dbExprBin(bp, DB_OP_MUL, l, r);
    if (n.op == SOP_DIV) return dbExprBin(bp, DB_OP_DIV, l, r);
    if (n.op == SOP_POW) return dbExprBin(bp, DB_OP_POW, l, r);
    if (n.op == SOP_EQ) return dbExprBin(bp, DB_OP_EQ, l, r);
  }
  return dbExprReal(bp, 0.0);
}

fn isDescendantOrSelf(tp: usize, symId: i32, rootSymId: i32): bool {
  if (rootSymId < 0) return true;
  let cur: i32 = symId;
  while (cur >= 0) {
    if (cur == rootSymId) return true;
    cur = changetype<SysmlSymEntry>(sysmlSymPtr(tp, cur)).parentId;
  }
  return false;
}

export fn sysmlLowerToDae(tp: usize, targetNamePtr: usize, targetNameLen: i32): usize {
  let rootSym: i32 = -1;
  let modelNamePtr: usize = "SysmlModel" as usize;
  let modelNameLen: i32 = 10;

  if (tp != 0 && targetNamePtr != 0 && targetNameLen > 0) {
    let tbl: SysmlTable = changetype<SysmlTable>(tp);
    for (let i: i32 = 0; i < tbl.symCount; i += 1) {
      let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
      if (se.nameId >= 0 && stdSliceEq(sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId), targetNamePtr, targetNameLen)) {
        rootSym = i;
        modelNamePtr = sysmlStrPtr(tp, se.nameId);
        modelNameLen = sysmlStrLen(tp, se.nameId);
        break;
      }
    }
  } else if (tp != 0) {
    let tbl: SysmlTable = changetype<SysmlTable>(tp);
    for (let i: i32 = 0; i < tbl.symCount; i += 1) {
      let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
      if (se.kind == SYM_DEF && kwIs(tp, se.elemKwId, "part" as ptr<u8>, 4) && se.nameId >= 0) {
        rootSym = i;
        modelNamePtr = sysmlStrPtr(tp, se.nameId);
        modelNameLen = sysmlStrLen(tp, se.nameId);
        break;
      }
    }
  }

  let bp: usize = daeBuilderNew(modelNamePtr, modelNameLen);
  if (tp == 0) return bp;

  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let ea: usize = sysmlExprArenaNew(64);
  let okBox: ptr<i32> = stdAlloc(4) as ptr<i32>;

  // 1. Lower scalar attributes / parameters / states into DAE variables
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (!isDescendantOrSelf(tp, i, rootSym)) continue;
    if (se.nameId < 0) continue;

    let isAttr: bool = kwIs(tp, se.elemKwId, "attribute" as ptr<u8>, 9) || kwIs(tp, se.elemKwId, "feature" as ptr<u8>, 7);
    let isState: bool = kwIs(tp, se.elemKwId, "state" as ptr<u8>, 5) && se.kind == SYM_USAGE;
    if (!isAttr && !isState) continue;

    let vType: i32 = DAE_TYPE_REAL;
    if (se.typeNameId >= 0) {
      let tPtr: usize = sysmlStrPtr(tp, se.typeNameId);
      let tLen: i32 = sysmlStrLen(tp, se.typeNameId);
      if (stdSliceEq(tPtr, tLen, "Integer" as usize, 7)) vType = DAE_TYPE_INT;
      else if (stdSliceEq(tPtr, tLen, "Boolean" as usize, 7)) vType = DAE_TYPE_BOOL;
    }

    let caus: i32 = DAE_CAUS_LOCAL;
    if ((se.flags & SYF_IN) != 0) caus = DAE_CAUS_INPUT;
    else if ((se.flags & SYF_OUT) != 0) caus = DAE_CAUS_OUTPUT;

    let varb: i32 = DAE_VAR_CONTINUOUS;
    if (isState) varb = DAE_VAR_DISCRETE;
    else if ((se.flags & SYF_READONLY) != 0) varb = DAE_VAR_PARAM;

    let startVal: f64 = 0.0;
    let bindExprId: i32 = -1;
    let seArena: usize = sysmlSymArena(tp, i);
    if (se.valCstId >= 0) {
      let eid: i32 = sysmlLowerCstExpr(ea, seArena, se.valCstId);
      let cval: f64 = sysmlEvalExpr(ea, eid, 0, 0 as ptr<i32>, 0 as ptr<f64>, 0, okBox);
      if (okBox[0] != 0) {
        startVal = cval;
        if (varb == DAE_VAR_PARAM) bindExprId = dbExprReal(bp, cval);
      } else {
        bindExprId = lowerExprToDae(bp, ea, eid, 0, 0);
        varb = DAE_VAR_CONTINUOUS;
      }
    }

    let vid: i32 = dbAddVar(bp, sysmlStrPtr(tp, se.nameId), sysmlStrLen(tp, se.nameId), vType, varb, caus, DAE_VFLAG_NONE, startVal);
    if (bindExprId >= 0) dbSetVarBind(bp, vid, bindExprId);
  }

  // 2. Lower constraint / assert equality equations `lhs == rhs` into DAE equations
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (!isDescendantOrSelf(tp, i, rootSym)) continue;
    if (kwIs(tp, se.elemKwId, "constraint" as ptr<u8>, 10) || kwIs(tp, se.elemKwId, "assert" as ptr<u8>, 6) || kwIs(tp, se.elemKwId, "calc" as ptr<u8>, 4)) {
      let seArena: usize = sysmlSymArena(tp, i);
      let cstN: CstNode = changetype<CstNode>(cstNodePtr(seArena, se.cstNodeId));
      let c0: i32 = cstN.firstChild;
      while (c0 >= 0) {
        let cn0: CstNode = changetype<CstNode>(cstNodePtr(seArena, c0));
        let bodyNode: i32 = -1;
        if (cn0.kind == CST_R_BLOCK_BODY) {
          bodyNode = c0;
        } else if (cn0.kind == CST_R_STMT_END) {
          let sc: i32 = cn0.firstChild;
          while (sc >= 0) {
            if (changetype<CstNode>(cstNodePtr(seArena, sc)).kind == CST_R_BLOCK_BODY) {
              bodyNode = sc;
              break;
            }
            sc = changetype<CstNode>(cstNodePtr(seArena, sc)).nextSibling;
          }
        }
        if (bodyNode >= 0) {
          let sub: i32 = changetype<CstNode>(cstNodePtr(seArena, bodyNode)).firstChild;
          while (sub >= 0) {
            let subN: CstNode = changetype<CstNode>(cstNodePtr(seArena, sub));
            if (subN.kind == CST_R_NAMESPACE_MEMBER || subN.kind == CST_R_EXPR) {
              let eid: i32 = sysmlLowerCstExpr(ea, seArena, sub);
              if (eid >= 0) {
                let en: SysmlExprNode = changetype<SysmlExprNode>(sysmlExprPtr(ea, eid));
                if (en.kind == SE_BIN && en.op == SOP_EQ) {
                  let lhsD: i32 = lowerExprToDae(bp, ea, en.left, 0, 0);
                  let rhsD: i32 = lowerExprToDae(bp, ea, en.right, 0, 0);
                  dbAddEq(bp, DB_EQ_SIMPLE, lhsD, rhsD, 0);
                }
              }
            }
            sub = subN.nextSibling;
          }
        }
        c0 = cn0.nextSibling;
      }
    }
  }

  // 3. Lower port connections (`connect a to b`) as algebraic coupling equations
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.kind != REL_CONNECTS || r.srcNameId < 0 || r.tgtNameId < 0) continue;
    if (!isDescendantOrSelf(tp, r.ownerSymId, rootSym)) continue;
    let sVid: i32 = dbFindVar(bp, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId));
    if (sVid < 0) sVid = dbAddVar(bp, sysmlStrPtr(tp, r.srcNameId), sysmlStrLen(tp, r.srcNameId), DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 0.0);
    let tVid: i32 = dbFindVar(bp, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId));
    if (tVid < 0) tVid = dbAddVar(bp, sysmlStrPtr(tp, r.tgtNameId), sysmlStrLen(tp, r.tgtNameId), DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 0.0);
    dbAddEq(bp, DB_EQ_SIMPLE, dbExprVar(bp, sVid), dbExprVar(bp, tVid), 0);
  }

  return bp;
}
