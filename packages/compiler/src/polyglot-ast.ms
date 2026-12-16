// SPDX-License-Identifier: AGPL-3.0-or-later
// Polyglot IR -> ModelScript Entity AST Synthesizer for Static Reification (`sym-emitter.ms`).

import { alloc } from "../stage0/arena";
import {
  appendChild,
  AstNode,
  newNode,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_CALL,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_IDENT,
  NK_INT,
  NK_PROP,
  NK_SYM_BLOCK,
  NK_TYPE_NAMED,
  NK_UNARY,
} from "../stage0/ast";
import {
  TK_CARET,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_PLUS,
  TK_SLASH,
  TK_STAR,
} from "../stage0/lexer";
import {
  DAE_TYPE_BOOL,
  DAE_TYPE_INT,
  DAE_VAR_CONST,
  DAE_VAR_PARAM,
} from "../std/dae/dae-model";
import {
  DaeBuilder,
  DaeEqRec,
  DaeExprRec,
  DaeVarRec,
  DB_EQ_ASSERT,
  DB_EQ_INITIAL,
  DB_EQ_REMOVED,
  DB_EQ_SIMPLE,
  DB_EQ_WHEN,
  DB_EXPR_BIN,
  DB_EXPR_BOOL,
  DB_EXPR_CALL,
  DB_EXPR_DER,
  DB_EXPR_IF,
  DB_EXPR_INT,
  DB_EXPR_NEG,
  DB_EXPR_REAL,
  DB_EXPR_VAR,
  DB_FN_ABS,
  DB_FN_ACOS,
  DB_FN_ASIN,
  DB_FN_ATAN,
  DB_FN_ATAN2,
  DB_FN_CHANGE,
  DB_FN_CEIL,
  DB_FN_COS,
  DB_FN_COSH,
  DB_FN_EDGE,
  DB_FN_EXP,
  DB_FN_FLOOR,
  DB_FN_INITIAL,
  DB_FN_LOG,
  DB_FN_MAX,
  DB_FN_MIN,
  DB_FN_MOD,
  DB_FN_PRE,
  DB_FN_REINIT,
  DB_FN_REM,
  DB_FN_SAMPLE,
  DB_FN_SIGN,
  DB_FN_SIN,
  DB_FN_SINH,
  DB_FN_SQRT,
  DB_FN_TAN,
  DB_FN_TANH,
  DB_FN_TERMINAL,
  DB_FN_TERMINATE,
  DB_FN_TIME,
  DB_OP_ADD,
  DB_OP_DIV,
  DB_OP_EQ,
  DB_OP_GE,
  DB_OP_GT,
  DB_OP_LE,
  DB_OP_LT,
  DB_OP_MUL,
  DB_OP_NE,
  DB_OP_POW,
  DB_OP_SUB,
  dbEqPtr,
  dbExprPtr,
  dbStrLen,
  dbStrPtr,
  dbVarPtr,
} from "../std/dae/dae-builder";
import { dbEvalExpr } from "../std/dae/const-eval";
import { DatalogEngine, DlFact } from "../std/formal/datalog";
import { OntologyModel } from "../std/formal/ontology";
import { reasonerCheckSubtype, TypeReasoner } from "../std/formal/reasoner";
import { taxComputeIntervals } from "../std/formal/taxonomy";
import { DataTable, tableGetPtr, tableLen, tableRowsPtr } from "../std/data/table";
import { PsseRawCase } from "../languages/psse/raw-parser";
import { SysmlSummaryRow } from "../languages/sysml2/import-adapter";

@unsafe
function copyStrBuf(src: usize, len: i32): usize {
  let out: usize = alloc(len + 1);
  for (let i: i32 = 0; i < len; i += 1) {
    store<u8>(out + (i as usize), load<u8>(src + (i as usize)));
  }
  store<u8>(out + (len as usize), 0);
  return out;
}

@unsafe
function makeIdentNode(namePtr: usize, nameLen: i32): usize {
  let nPtr: usize = newNode(NK_IDENT, 1, 1);
  let n: AstNode = changetype<AstNode>(nPtr);
  n.namePtr = namePtr;
  n.nameLen = nameLen;
  return nPtr;
}

@unsafe
function makeCallNode(fnPtr: usize, fnLen: i32, a1: usize, a2: usize, a3: usize): usize {
  let cPtr: usize = newNode(NK_CALL, 1, 1);
  let c: AstNode = changetype<AstNode>(cPtr);
  c.left = makeIdentNode(fnPtr, fnLen);
  c.namePtr = fnPtr;
  c.nameLen = fnLen;
  if (a1 != 0) appendChild(cPtr, a1);
  if (a2 != 0) appendChild(cPtr, a2);
  if (a3 != 0) appendChild(cPtr, a3);
  return cPtr;
}

function mapDbOpToToken(op: i32): i32 {
  if (op == DB_OP_ADD) return TK_PLUS;
  if (op == DB_OP_SUB) return TK_MINUS;
  if (op == DB_OP_MUL) return TK_STAR;
  if (op == DB_OP_DIV) return TK_SLASH;
  if (op == DB_OP_POW) return TK_CARET;
  if (op == DB_OP_EQ) return TK_EQEQ;
  if (op == DB_OP_NE) return TK_NEQ;
  if (op == DB_OP_LT) return TK_LT;
  if (op == DB_OP_LE) return TK_LTE;
  if (op == DB_OP_GT) return TK_GT;
  if (op == DB_OP_GE) return TK_GTE;
  return TK_MINUS;
}

function mapFnIdName(fnId: i32, lenOut: ptr<i32>): usize {
  if (fnId == DB_FN_SIN) { lenOut[0] = 3; return "sin" as usize; }
  if (fnId == DB_FN_COS) { lenOut[0] = 3; return "cos" as usize; }
  if (fnId == DB_FN_TAN) { lenOut[0] = 3; return "tan" as usize; }
  if (fnId == DB_FN_ASIN) { lenOut[0] = 4; return "asin" as usize; }
  if (fnId == DB_FN_ACOS) { lenOut[0] = 4; return "acos" as usize; }
  if (fnId == DB_FN_ATAN) { lenOut[0] = 4; return "atan" as usize; }
  if (fnId == DB_FN_ATAN2) { lenOut[0] = 5; return "atan2" as usize; }
  if (fnId == DB_FN_SINH) { lenOut[0] = 4; return "sinh" as usize; }
  if (fnId == DB_FN_COSH) { lenOut[0] = 4; return "cosh" as usize; }
  if (fnId == DB_FN_TANH) { lenOut[0] = 4; return "tanh" as usize; }
  if (fnId == DB_FN_EXP) { lenOut[0] = 3; return "exp" as usize; }
  if (fnId == DB_FN_LOG) { lenOut[0] = 3; return "log" as usize; }
  if (fnId == DB_FN_SQRT) { lenOut[0] = 4; return "sqrt" as usize; }
  if (fnId == DB_FN_ABS) { lenOut[0] = 3; return "abs" as usize; }
  if (fnId == DB_FN_MIN) { lenOut[0] = 3; return "min" as usize; }
  if (fnId == DB_FN_MAX) { lenOut[0] = 3; return "max" as usize; }
  if (fnId == DB_FN_FLOOR) { lenOut[0] = 5; return "floor" as usize; }
  if (fnId == DB_FN_CEIL) { lenOut[0] = 4; return "ceil" as usize; }
  if (fnId == DB_FN_MOD) { lenOut[0] = 3; return "mod" as usize; }
  if (fnId == DB_FN_REM) { lenOut[0] = 3; return "rem" as usize; }
  if (fnId == DB_FN_SIGN) { lenOut[0] = 4; return "sign" as usize; }
  if (fnId == DB_FN_EDGE) { lenOut[0] = 4; return "edge" as usize; }
  if (fnId == DB_FN_PRE) { lenOut[0] = 3; return "pre" as usize; }
  if (fnId == DB_FN_SAMPLE) { lenOut[0] = 6; return "sample" as usize; }
  if (fnId == DB_FN_INITIAL) { lenOut[0] = 7; return "initial" as usize; }
  if (fnId == DB_FN_TERMINAL) { lenOut[0] = 8; return "terminal" as usize; }
  if (fnId == DB_FN_CHANGE) { lenOut[0] = 6; return "change" as usize; }
  lenOut[0] = 0;
  return 0;
}

@unsafe
function dbExprToAst(bp: usize, exprId: i32, depth: i32): usize {
  if (exprId < 0 || depth > 96) {
    let fPtr: usize = newNode(NK_FLOAT, 1, 1);
    changetype<AstNode>(fPtr).floatVal = 0.0;
    return fPtr;
  }
  let ep: usize = dbExprPtr(bp, exprId);
  if (ep == 0) {
    let fPtr: usize = newNode(NK_FLOAT, 1, 1);
    changetype<AstNode>(fPtr).floatVal = 0.0;
    return fPtr;
  }
  let e: DaeExprRec = changetype<DaeExprRec>(ep);
  if (e.kind == DB_EXPR_REAL) {
    let nPtr: usize = newNode(NK_FLOAT, 1, 1);
    changetype<AstNode>(nPtr).floatVal = e.realVal;
    return nPtr;
  }
  if (e.kind == DB_EXPR_INT || e.kind == DB_EXPR_BOOL) {
    let nPtr: usize = newNode(NK_INT, 1, 1);
    let n: AstNode = changetype<AstNode>(nPtr);
    n.intVal = e.data1;
    n.floatVal = e.data1 as f64;
    return nPtr;
  }
  if (e.kind == DB_EXPR_VAR) {
    let vp: usize = dbVarPtr(bp, e.data1);
    if (vp == 0) return makeIdentNode("x" as usize, 1);
    let v: DaeVarRec = changetype<DaeVarRec>(vp);
    let np: usize = copyStrBuf(dbStrPtr(bp, v.nameId), dbStrLen(bp, v.nameId));
    return makeIdentNode(np, dbStrLen(bp, v.nameId));
  }
  if (e.kind == DB_EXPR_DER) {
    let inner: usize = dbExprToAst(bp, e.left, depth + 1);
    return makeCallNode("der" as usize, 3, inner, 0, 0);
  }
  if (e.kind == DB_EXPR_NEG) {
    let uPtr: usize = newNode(NK_UNARY, 1, 1);
    let u: AstNode = changetype<AstNode>(uPtr);
    u.op = TK_MINUS;
    u.left = dbExprToAst(bp, e.left, depth + 1);
    return uPtr;
  }
  if (e.kind == DB_EXPR_BIN) {
    let bPtr: usize = newNode(NK_BINARY, 1, 1);
    let b: AstNode = changetype<AstNode>(bPtr);
    b.op = mapDbOpToToken(e.op);
    b.left = dbExprToAst(bp, e.left, depth + 1);
    b.right = dbExprToAst(bp, e.right, depth + 1);
    return bPtr;
  }
  if (e.kind == DB_EXPR_CALL) {
    if (e.data1 == DB_FN_TIME) {
      return makeIdentNode("time" as usize, 4);
    }
    let fnLenBox: ptr<i32> = alloc(4) as ptr<i32>;
    let fnName: usize = mapFnIdName(e.data1, fnLenBox);
    if (fnName != 0) {
      let a1: usize = e.left >= 0 ? dbExprToAst(bp, e.left, depth + 1) : 0;
      let a2: usize = e.right >= 0 ? dbExprToAst(bp, e.right, depth + 1) : 0;
      return makeCallNode(fnName, fnLenBox[0], a1, a2, 0);
    }
    if (e.left >= 0) return dbExprToAst(bp, e.left, depth + 1);
  }
  if (e.kind == DB_EXPR_IF) {
    let cAst: usize = dbExprToAst(bp, e.data1, depth + 1);
    let tAst: usize = dbExprToAst(bp, e.left, depth + 1);
    let eAst: usize = dbExprToAst(bp, e.right, depth + 1);
    return makeCallNode("if_else" as usize, 7, cAst, tAst, eAst);
  }
  let zPtr: usize = newNode(NK_FLOAT, 1, 1);
  changetype<AstNode>(zPtr).floatVal = 0.0;
  return zPtr;
}

@unsafe
function appendVarPropNode(entPtr: usize, bp: usize, varIdx: i32, okBox: ptr<i32>): void {
  let vp: usize = dbVarPtr(bp, varIdx);
  if (vp == 0) return;
  let v: DaeVarRec = changetype<DaeVarRec>(vp);
  let pPtr: usize = newNode(NK_PROP, 1, 1);
  let p: AstNode = changetype<AstNode>(pPtr);
  let vLen: i32 = dbStrLen(bp, v.nameId);
  p.namePtr = copyStrBuf(dbStrPtr(bp, v.nameId), vLen);
  p.nameLen = vLen;

  let tyPtr: usize = newNode(NK_TYPE_NAMED, 1, 1);
  let ty: AstNode = changetype<AstNode>(tyPtr);
  if (v.varType == DAE_TYPE_INT) {
    ty.namePtr = "i32" as usize;
    ty.nameLen = 3;
  } else if (v.varType == DAE_TYPE_BOOL) {
    ty.namePtr = "bool" as usize;
    ty.nameLen = 4;
  } else {
    ty.namePtr = "f64" as usize;
    ty.nameLen = 3;
  }
  p.typeNode = tyPtr;

  let val: f64 = v.startVal;
  if ((v.variability == DAE_VAR_PARAM || v.variability == DAE_VAR_CONST) && v.bindExpr >= 0) {
    let ev: f64 = dbEvalExpr(bp, v.bindExpr, okBox);
    if (okBox[0] != 0) val = ev;
  }
  let valNode: usize = newNode(NK_FLOAT, 1, 1);
  changetype<AstNode>(valNode).floatVal = val;
  p.right = valNode;
  appendChild(entPtr, pPtr);
}

@unsafe
export fn daeBuilderToAstEntity(bp: usize, entNamePtr: usize, entNameLen: i32): usize {
  let entPtr: usize = newNode(NK_ENTITY, 1, 1);
  let ent: AstNode = changetype<AstNode>(entPtr);
  ent.namePtr = copyStrBuf(entNamePtr, entNameLen);
  ent.nameLen = entNameLen;
  if (bp == 0) return entPtr;

  let b: DaeBuilder = changetype<DaeBuilder>(bp);
  let okBox: ptr<i32> = alloc(4) as ptr<i32>;

  // Two-pass NK_PROP emission: parameters/constants first so daeBindStaticProps binds them before algebraic unknowns
  for (let pass: i32 = 0; pass < 2; pass += 1) {
    for (let i: i32 = 0; i < b.varCount; i += 1) {
      let vp: usize = dbVarPtr(bp, i);
      if (vp == 0) continue;
      let v: DaeVarRec = changetype<DaeVarRec>(vp);
      if (v.removed != 0) continue;
      let isParamOrConst: bool = v.variability == DAE_VAR_PARAM || v.variability == DAE_VAR_CONST;
      if ((pass == 0 && isParamOrConst) || (pass == 1 && !isParamOrConst)) {
        appendVarPropNode(entPtr, bp, i, okBox);
      }
    }
  }

  let eqBlkPtr: usize = newNode(NK_SYM_BLOCK, 1, 1);
  let eqBlk: AstNode = changetype<AstNode>(eqBlkPtr);
  eqBlk.namePtr = "equation" as usize;
  eqBlk.nameLen = 8;
  let hasEqs: bool = false;

  // Emit non-parameter variable bindings as equations
  for (let i: i32 = 0; i < b.varCount; i += 1) {
    let vp: usize = dbVarPtr(bp, i);
    if (vp == 0) continue;
    let v: DaeVarRec = changetype<DaeVarRec>(vp);
    if (v.removed != 0) continue;
    if (v.variability != DAE_VAR_PARAM && v.variability != DAE_VAR_CONST && v.bindExpr >= 0) {
      let vLen: i32 = dbStrLen(bp, v.nameId);
      let lhs: usize = makeIdentNode(copyStrBuf(dbStrPtr(bp, v.nameId), vLen), vLen);
      let rhs: usize = dbExprToAst(bp, v.bindExpr, 0);
      let binPtr: usize = newNode(NK_ASSIGN, 1, 1);
      let bin: AstNode = changetype<AstNode>(binPtr);
      bin.op = TK_EQ;
      bin.left = lhs;
      bin.right = rhs;
      let stPtr: usize = newNode(NK_EXPR_STMT, 1, 1);
      changetype<AstNode>(stPtr).left = binPtr;
      appendChild(eqBlkPtr, stPtr);
      hasEqs = true;
    }
  }

  let initBlkPtr: usize = newNode(NK_SYM_BLOCK, 1, 1);
  let initBlk: AstNode = changetype<AstNode>(initBlkPtr);
  initBlk.namePtr = "initial_equation" as usize;
  initBlk.nameLen = 16;
  let hasInitEqs: bool = false;

  for (let i: i32 = 0; i < b.eqCount; i += 1) {
    let ep: usize = dbEqPtr(bp, i);
    if (ep == 0) continue;
    let eq: DaeEqRec = changetype<DaeEqRec>(ep);
    if (eq.kind == DB_EQ_REMOVED) continue;

    let targetBlk: usize = eq.isInitial != 0 ? initBlkPtr : eqBlkPtr;
    let added: bool = false;

    if (eq.kind == DB_EQ_SIMPLE || eq.kind == DB_EQ_INITIAL) {
      let binPtr: usize = newNode(NK_ASSIGN, 1, 1);
      let bin: AstNode = changetype<AstNode>(binPtr);
      bin.op = TK_EQ;
      bin.left = dbExprToAst(bp, eq.lhs, 0);
      bin.right = dbExprToAst(bp, eq.rhs, 0);
      let stPtr: usize = newNode(NK_EXPR_STMT, 1, 1);
      changetype<AstNode>(stPtr).left = binPtr;
      appendChild(targetBlk, stPtr);
      added = true;
    } else if (eq.kind == DB_EQ_ASSERT) {
      let condAst: usize = dbExprToAst(bp, eq.lhs, 0);
      let callPtr: usize = makeCallNode("assert" as usize, 6, condAst, 0, 0);
      let stPtr: usize = newNode(NK_EXPR_STMT, 1, 1);
      changetype<AstNode>(stPtr).left = callPtr;
      appendChild(targetBlk, stPtr);
      added = true;
    } else if (eq.kind == DB_EQ_WHEN) {
      let condAst: usize = dbExprToAst(bp, eq.lhs, 0);
      let actAst: usize = 0;
      let rp: usize = dbExprPtr(bp, eq.rhs);
      if (rp != 0) {
        let re: DaeExprRec = changetype<DaeExprRec>(rp);
        if (re.kind == DB_EXPR_CALL && re.data1 == DB_FN_REINIT) {
          actAst = makeCallNode("reinit" as usize, 6, dbExprToAst(bp, re.left, 0), dbExprToAst(bp, re.right, 0), 0);
        } else if (re.kind == DB_EXPR_CALL && re.data1 == DB_FN_TERMINATE) {
          actAst = makeCallNode("terminate" as usize, 9, 0, 0, 0);
        } else if (re.kind == DB_EXPR_BIN && re.op == DB_OP_EQ) {
          let assignPtr: usize = newNode(NK_ASSIGN, 1, 1);
          let an: AstNode = changetype<AstNode>(assignPtr);
          an.op = TK_EQ;
          an.left = dbExprToAst(bp, re.left, 0);
          an.right = dbExprToAst(bp, re.right, 0);
          actAst = assignPtr;
        } else {
          actAst = dbExprToAst(bp, eq.rhs, 0);
        }
      }
      if (actAst != 0) {
        let wPtr: usize = makeCallNode("when" as usize, 4, condAst, actAst, 0);
        let stPtr: usize = newNode(NK_EXPR_STMT, 1, 1);
        changetype<AstNode>(stPtr).left = wPtr;
        appendChild(targetBlk, stPtr);
        added = true;
      }
    }

    if (added) {
      if (eq.isInitial != 0) hasInitEqs = true;
      else hasEqs = true;
    }
  }

  if (hasInitEqs) {
    appendChild(entPtr, initBlkPtr);
  }
  if (hasEqs) {
    appendChild(entPtr, eqBlkPtr);
  }
  return entPtr;
}

@unsafe
function ontoSymIdent(o: OntologyModel, symId: i32): usize {
  if (symId <= 0 || symId > o.symCount) return 0;
  let sp: usize = load<usize>(o.symPtrs + ((symId * 8) as usize));
  let sl: i32 = load<i32>(o.symLens + ((symId * 4) as usize));
  if (sp == 0 || sl <= 0) return 0;
  return makeIdentNode(copyStrBuf(sp, sl), sl);
}

@unsafe
export fn appendOntoBlocksToEntity(entPtr: usize, ontoPtr: usize): void {
  if (entPtr == 0 || ontoPtr == 0) return;
  let o: OntologyModel = changetype<OntologyModel>(ontoPtr);
  if (o.symCount <= 0) return;

  let axBlkPtr: usize = newNode(NK_SYM_BLOCK, 1, 1);
  let axBlk: AstNode = changetype<AstNode>(axBlkPtr);
  axBlk.namePtr = "axiom" as usize;
  axBlk.nameLen = 5;
  let hasAxioms: bool = false;

  if (o.reasonerPtr != 0) {
    let tr: TypeReasoner = changetype<TypeReasoner>(o.reasonerPtr);
    if (tr.taxPtr != 0) {
      taxComputeIntervals(tr.taxPtr);
      for (let c: i32 = 1; c <= o.symCount; c += 1) {
        for (let p: i32 = 1; p <= o.symCount; p += 1) {
          if (c != p && reasonerCheckSubtype(o.reasonerPtr, c, p)) {
            let cNode: usize = ontoSymIdent(o, c);
            let pNode: usize = ontoSymIdent(o, p);
            if (cNode != 0 && pNode != 0) {
              appendChild(axBlkPtr, makeCallNode("subClass" as usize, 8, cNode, pNode, 0));
              hasAxioms = true;
            }
          }
        }
      }
    }
  }

  for (let i: i32 = 0; i < o.disjointCount; i += 1) {
    let a: i32 = load<i32>(o.disjointA + ((i * 4) as usize));
    let b: i32 = load<i32>(o.disjointB + ((i * 4) as usize));
    let aNode: usize = ontoSymIdent(o, a);
    let bNode: usize = ontoSymIdent(o, b);
    if (aNode != 0 && bNode != 0) {
      appendChild(axBlkPtr, makeCallNode("disjoint" as usize, 8, aNode, bNode, 0));
      hasAxioms = true;
    }
  }

  for (let i: i32 = 0; i < o.equivCount; i += 1) {
    let a: i32 = load<i32>(o.equivA + ((i * 4) as usize));
    let b: i32 = load<i32>(o.equivB + ((i * 4) as usize));
    let aNode: usize = ontoSymIdent(o, a);
    let bNode: usize = ontoSymIdent(o, b);
    if (aNode != 0 && bNode != 0) {
      appendChild(axBlkPtr, makeCallNode("equivalent" as usize, 10, aNode, bNode, 0));
      hasAxioms = true;
    }
  }

  if (hasAxioms) {
    appendChild(entPtr, axBlkPtr);
  }

  if (o.dlPtr != 0) {
    let dl: DatalogEngine = changetype<DatalogEngine>(o.dlPtr);
    if (dl.factCount > 0) {
      let fBlkPtr: usize = newNode(NK_SYM_BLOCK, 1, 1);
      let fBlk: AstNode = changetype<AstNode>(fBlkPtr);
      fBlk.namePtr = "facts" as usize;
      fBlk.nameLen = 5;
      let hasFacts: bool = false;

      for (let i: i32 = 0; i < dl.factCount; i += 1) {
        let f: DlFact = changetype<DlFact>(dl.factsPtr + ((i * 32) as usize));
        if (f.pred <= 0 || f.pred > o.symCount) continue;
        let predPtr: usize = load<usize>(o.symPtrs + ((f.pred * 8) as usize));
        let predLen: i32 = load<i32>(o.symLens + ((f.pred * 4) as usize));
        if (predPtr == 0 || predLen <= 0) continue;
        let a1: usize = ontoSymIdent(o, f.arg1);
        let a2: usize = ontoSymIdent(o, f.arg2);
        let a3: usize = ontoSymIdent(o, f.arg3);
        appendChild(fBlkPtr, makeCallNode(copyStrBuf(predPtr, predLen), predLen, a1, a2, a3));
        hasFacts = true;
      }

      if (hasFacts) {
        appendChild(entPtr, fBlkPtr);
      }
    }
  }
}

@unsafe
export fn ontoModelToAstEntity(ontoPtr: usize, entNamePtr: usize, entNameLen: i32): usize {
  let entPtr: usize = newNode(NK_ENTITY, 1, 1);
  let ent: AstNode = changetype<AstNode>(entPtr);
  ent.namePtr = copyStrBuf(entNamePtr, entNameLen);
  ent.nameLen = entNameLen;
  appendOntoBlocksToEntity(entPtr, ontoPtr);
  return entPtr;
}

@unsafe
function makeIntNode(v: i32): usize {
  let nPtr: usize = newNode(NK_INT, 1, 1);
  let n: AstNode = changetype<AstNode>(nPtr);
  n.intVal = v;
  n.floatVal = v as f64;
  return nPtr;
}

@unsafe
function makeFloatNode(v: f64): usize {
  let nPtr: usize = newNode(NK_FLOAT, 1, 1);
  changetype<AstNode>(nPtr).floatVal = v;
  return nPtr;
}

@unsafe
function startTableBlock(typeNamePtr: usize, typeNameLen: i32): usize {
  let blkPtr: usize = newNode(NK_SYM_BLOCK, 1, 1);
  let blk: AstNode = changetype<AstNode>(blkPtr);
  blk.namePtr = "table" as usize;
  blk.nameLen = 5;
  appendChild(blkPtr, makeIdentNode(typeNamePtr, typeNameLen));
  return blkPtr;
}

@unsafe
function addTableCol(colsPtr: usize, colNamePtr: usize, colNameLen: i32): void {
  appendChild(colsPtr, makeIdentNode(colNamePtr, colNameLen));
}

@unsafe
export fn appendPsseTableBlocksToEntity(entPtr: usize, rawPtr: usize): void {
  if (entPtr == 0 || rawPtr == 0) return;
  let raw: PsseRawCase = changetype<PsseRawCase>(rawPtr);
  if (raw.nBuses > 0) {
    let busBlk: usize = startTableBlock("Bus" as usize, 3);
    let cols: usize = newNode(NK_ARRAY_LIT, 1, 1);
    addTableCol(cols, "id" as usize, 2);
    addTableCol(cols, "kv" as usize, 2);
    addTableCol(cols, "kind" as usize, 4);
    addTableCol(cols, "vm" as usize, 2);
    addTableCol(cols, "va" as usize, 2);
    addTableCol(cols, "p_mw" as usize, 4);
    addTableCol(cols, "q_mvar" as usize, 6);
    appendChild(busBlk, cols);

    for (let i: i32 = 0; i < raw.nBuses; i += 1) {
      let row: usize = newNode(NK_ARRAY_LIT, 1, 1);
      appendChild(row, makeIntNode(raw.busIds[i]));
      appendChild(row, makeFloatNode(raw.sbase > 0.0 ? raw.sbase : 100.0));
      appendChild(row, makeIntNode(raw.busTypes[i]));
      appendChild(row, makeFloatNode(raw.busVm[i]));
      appendChild(row, makeFloatNode(raw.busVaRad[i]));
      appendChild(row, makeFloatNode(raw.busPMw[i]));
      appendChild(row, makeFloatNode(raw.busQMvar[i]));
      appendChild(busBlk, row);
    }
    appendChild(entPtr, busBlk);
  }

  if (raw.nBranches > 0 && raw.nBuses > 0) {
    let brBlk: usize = startTableBlock("Branch" as usize, 6);
    let cols: usize = newNode(NK_ARRAY_LIT, 1, 1);
    addTableCol(cols, "from" as usize, 4);
    addTableCol(cols, "to" as usize, 2);
    addTableCol(cols, "r" as usize, 1);
    addTableCol(cols, "x" as usize, 1);
    addTableCol(cols, "b" as usize, 1);
    addTableCol(cols, "tap" as usize, 3);
    appendChild(brBlk, cols);

    for (let k: i32 = 0; k < raw.nBranches; k += 1) {
      let fIdx: i32 = raw.brFrom[k];
      let tIdx: i32 = raw.brTo[k];
      if (fIdx < 0 || fIdx >= raw.nBuses || tIdx < 0 || tIdx >= raw.nBuses) continue;
      let row: usize = newNode(NK_ARRAY_LIT, 1, 1);
      appendChild(row, makeIntNode(raw.busIds[fIdx]));
      appendChild(row, makeIntNode(raw.busIds[tIdx]));
      appendChild(row, makeFloatNode(raw.brR[k]));
      appendChild(row, makeFloatNode(raw.brX[k]));
      appendChild(row, makeFloatNode(raw.brB[k]));
      appendChild(row, makeFloatNode(raw.brTap[k]));
      appendChild(brBlk, row);
    }
    appendChild(entPtr, brBlk);
  }
}

@unsafe
export fn appendPscadTableBlockToEntity(entPtr: usize, tablePtr: usize): void {
  if (entPtr == 0 || tablePtr == 0) return;
  let nRows: i32 = tableLen(tablePtr);
  if (nRows <= 0) return;
  let t: DataTable = changetype<DataTable>(tablePtr);
  if (t.rowSize < 48 || t.dataPtr == 0) return;

  let blk: usize = startTableBlock("EmtBranch" as usize, 9);
  let cols: usize = newNode(NK_ARRAY_LIT, 1, 1);
  addTableCol(cols, "r" as usize, 1);
  addTableCol(cols, "l" as usize, 1);
  addTableCol(cols, "c" as usize, 1);
  addTableCol(cols, "kind" as usize, 4);
  addTableCol(cols, "from" as usize, 4);
  addTableCol(cols, "to" as usize, 2);
  appendChild(blk, cols);

  let rowsBase: usize = tableRowsPtr(tablePtr);
  for (let i: i32 = 0; i < nRows; i += 1) {
    let rp: usize = rowsBase + ((i * t.rowSize) as usize);
    let row: usize = newNode(NK_ARRAY_LIT, 1, 1);
    for (let c: i32 = 0; c < 6; c += 1) {
      appendChild(row, makeFloatNode(load<f64>(rp + ((c * 8) as usize))));
    }
    appendChild(blk, row);
  }
  appendChild(entPtr, blk);
}

@unsafe
export fn appendSysmlTableBlockToEntity(entPtr: usize, tablePtr: usize): void {
  if (entPtr == 0 || tablePtr == 0) return;
  let nRows: i32 = tableLen(tablePtr);
  if (nRows <= 0) return;

  let blk: usize = startTableBlock("SysmlSymbol" as usize, 11);
  let cols: usize = newNode(NK_ARRAY_LIT, 1, 1);
  addTableCol(cols, "symId" as usize, 5);
  addTableCol(cols, "kind" as usize, 4);
  addTableCol(cols, "parentId" as usize, 8);
  addTableCol(cols, "flags" as usize, 5);
  appendChild(blk, cols);

  for (let i: i32 = 0; i < nRows; i += 1) {
    let rp: usize = tableGetPtr(tablePtr, i);
    if (rp == 0) continue;
    let sr: SysmlSummaryRow = changetype<SysmlSummaryRow>(rp);
    let row: usize = newNode(NK_ARRAY_LIT, 1, 1);
    appendChild(row, makeIntNode(sr.symId));
    appendChild(row, makeIntNode(sr.kind));
    appendChild(row, makeIntNode(sr.parentId));
    appendChild(row, makeIntNode(sr.flags));
    appendChild(blk, row);
  }
  appendChild(entPtr, blk);
}
