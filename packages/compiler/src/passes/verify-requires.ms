import { alloc, arenaMark, arenaReset, sliceEq } from "../../stage0/arena";
import {
  OCT_INF,
  Octagon,
  octAddDiff,
  octAddLower,
  octAddUpper,
  octClose,
  octGet,
  octNew,
  octUpperBound,
  octWiden,
} from "../../std/verify/octagon";
import {
  reasonerAddDiff,
  reasonerAddLower,
  reasonerAddUpper,
  reasonerCheckConsistent,
  reasonerNew,
} from "../../std/knowledge/reasoner";
import { taxAddSubtype, taxComputeIntervals, taxIsSubtype, taxNew } from "../../std/knowledge/taxonomy";
import {
  ivAdd,
  ivConst,
  ivContainsZero,
  ivDiv,
  ivIsStrictlyNeg,
  ivMul,
  ivNew,
  ivSub,
} from "../../std/verify/interval";
import {
  verifyOntologySharedCount,
  verifyOntologySharedLens,
  verifyOntologySharedNames,
  verifyOntologySharedTaxPtr,
} from "./verify-ontology";
import {
  AstNode,
  NK_ANNOTATION,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_CALL,
  NK_CAST,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_LET,
  NK_METACLASS,
  NK_PROP,
  NK_RETURN,
  NK_STR,
  NK_SYM_BLOCK,
  NK_TERNARY,
  NK_TYPE_NAMED,
  NK_UNARY,
  NK_WHILE,
} from "../../stage0/ast";
import { CERR_REQUIRES_FAILED, checkErrorCode } from "../../stage0/checker";
import {
  TK_ANDAND,
  TK_BANG,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_OROR,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SLASH,
  TK_STAR,
} from "../../stage0/lexer";

let erasedChecks: i32 = 0;

export function verifyRequiresErasedCount(): i32 {
  return erasedChecks;
}

@unsafe
function getPtrSlot(arr: ptr<usize>, idx: i32): usize {
  return load<i64>((arr as usize) + ((idx * 8) as usize)) as usize;
}

@unsafe
function setPtrSlot(arr: ptr<usize>, idx: i32, val: usize): void {
  store<i64>((arr as usize) + ((idx * 8) as usize), val as i64);
}

function isRequireBlk(ptr: usize, len: i32): bool {
  return sliceEq(ptr, len, "require" as usize, 7);
}

function lookupEntityPropVal(entPtr: usize, namePtr: usize, nameLen: i32): usize {
  if (entPtr == 0) return 0;
  let cur = (entPtr as AstNode).firstChild;
  while (cur != 0) {
    let p = cur as AstNode;
    if (p.kind == NK_PROP && sliceEq(p.namePtr, p.nameLen, namePtr, nameLen)) {
      return p.right;
    }
    cur = p.next;
  }
  return 0;
}

function lookupEntityPropTypeNode(entPtr: usize, namePtr: usize, nameLen: i32): usize {
  if (entPtr == 0) return 0;
  let cur = (entPtr as AstNode).firstChild;
  while (cur != 0) {
    let p = cur as AstNode;
    if (p.kind == NK_PROP && sliceEq(p.namePtr, p.nameLen, namePtr, nameLen)) {
      return p.typeNode;
    }
    cur = p.next;
  }
  return 0;
}

@unsafe
function evalConstF64(entPtr: usize, exprPtr: usize, okPtr: usize): f64 {
  if (exprPtr == 0) { store<i32>(okPtr, 0); return 0.0; }
  let n = exprPtr as AstNode;
  let k = n.kind;
  if (k == NK_INT || k == NK_BOOL) return n.intVal as f64;
  if (k == NK_FLOAT) return n.floatVal;
  if (k == NK_IDENT) {
    let valExpr = lookupEntityPropVal(entPtr, n.namePtr, n.nameLen);
    if (valExpr == 0) { store<i32>(okPtr, 0); return 0.0; }
    return evalConstF64(entPtr, valExpr, okPtr);
  }
  if (k == NK_UNARY) {
    let v = evalConstF64(entPtr, n.left, okPtr);
    if (load<i32>(okPtr) == 0) return 0.0;
    if (n.op == TK_MINUS) return -v;
    if (n.op == TK_BANG) return 1.0 if v == 0.0 else 0.0;
    return v;
  }
  if (k == NK_BINARY) {
    let l = evalConstF64(entPtr, n.left, okPtr);
    if (load<i32>(okPtr) == 0) return 0.0;
    let r = evalConstF64(entPtr, n.right, okPtr);
    if (load<i32>(okPtr) == 0) return 0.0;
    let op = n.op;
    if (op == TK_PLUS) return l + r;
    if (op == TK_MINUS) return l - r;
    if (op == TK_STAR) return l * r;
    if (op == TK_SLASH) return (l / r) if r != 0.0 else 0.0;
    if (op == TK_EQEQ) return 1.0 if l == r else 0.0;
    if (op == TK_NEQ) return 1.0 if l != r else 0.0;
    if (op == TK_LT) return 1.0 if l < r else 0.0;
    if (op == TK_LTE) return 1.0 if l <= r else 0.0;
    if (op == TK_GT) return 1.0 if l > r else 0.0;
    if (op == TK_GTE) return 1.0 if l >= r else 0.0;
    if (op == TK_ANDAND) return 1.0 if (l != 0.0 && r != 0.0) else 0.0;
    if (op == TK_OROR) return 1.0 if (l != 0.0 || r != 0.0) else 0.0;
  }
  store<i32>(okPtr, 0);
  return 0.0;
}

@unsafe
function evalIntLit(exprPtr: usize, okPtr: usize): i32 {
  if (exprPtr == 0) { store<i32>(okPtr, 0); return 0; }
  let n = exprPtr as AstNode;
  if (n.kind == NK_INT) { store<i32>(okPtr, 1); return n.intVal; }
  if (n.kind == NK_BOOL) { store<i32>(okPtr, 1); return n.intVal; }
  if (n.kind == NK_UNARY && n.op == TK_MINUS && n.left != 0) {
    let inner = n.left as AstNode;
    if (inner.kind == NK_INT) { store<i32>(okPtr, 1); return -inner.intVal; }
  }
  store<i32>(okPtr, 0);
  return 0;
}

function internReqVar(
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  namePtr: usize,
  nameLen: i32
): i32 {
  let cnt: i32 = cntPtr[0];
  for (let i: i32 = 0; i < cnt; i++) {
    if (sliceEq(getPtrSlot(namesPtr, i), lensPtr[i], namePtr, nameLen)) return i;
  }
  if (cnt >= 32) return -1;
  setPtrSlot(namesPtr, cnt, namePtr);
  lensPtr[cnt] = nameLen;
  cntPtr[0] = cnt + 1;
  return cnt;
}

function findReqVar(
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  namePtr: usize,
  nameLen: i32
): i32 {
  let cnt: i32 = cntPtr[0];
  for (let i: i32 = 0; i < cnt; i++) {
    if (sliceEq(getPtrSlot(namesPtr, i), lensPtr[i], namePtr, nameLen)) return i;
  }
  return -1;
}

@unsafe
function internReqVarWithProp(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  entPtr: usize,
  namePtr: usize,
  nameLen: i32,
  okPtr: usize
): i32 {
  let existing: i32 = findReqVar(namesPtr, lensPtr, cntPtr, namePtr, nameLen);
  if (existing >= 0) return existing;
  let idx: i32 = internReqVar(namesPtr, lensPtr, cntPtr, namePtr, nameLen);
  if (idx >= 0 && entPtr != 0) {
    let valExpr: usize = lookupEntityPropVal(entPtr, namePtr, nameLen);
    if (valExpr != 0) {
      let vc: i32 = evalIntLit(valExpr, okPtr);
      if (load<i32>(okPtr) != 0) {
        octAddUpper(octPtr, idx, vc);
        octAddLower(octPtr, idx, vc);
      }
    }
  }
  return idx;
}

function cloneOctagon(srcPtr: usize): usize {
  let src: Octagon = srcPtr as Octagon;
  let dstPtr: usize = octNew(src.numVars);
  let dst: Octagon = dstPtr as Octagon;
  let total: i32 = src.dim * src.dim;
  let sm: ptr<i32> = src.matPtr as ptr<i32>;
  let dm: ptr<i32> = dst.matPtr as ptr<i32>;
  for (let i: i32 = 0; i < total; i++) {
    dm[i] = sm[i];
  }
  return dstPtr;
}

function octForgetVar(octPtr: usize, v: i32): void {
  if (octPtr == 0 || v < 0) return;
  let o: Octagon = octPtr as Octagon;
  let dim: i32 = o.dim;
  let i0: i32 = v * 2;
  let i1: i32 = v * 2 + 1;
  if (i1 >= dim) return;
  octClose(octPtr);
  let m: ptr<i32> = o.matPtr as ptr<i32>;
  for (let k: i32 = 0; k < dim; k++) {
    m[i0 * dim + k] = 0 if k == i0 else OCT_INF;
    m[i1 * dim + k] = 0 if k == i1 else OCT_INF;
    m[k * dim + i0] = 0 if k == i0 else OCT_INF;
    m[k * dim + i1] = 0 if k == i1 else OCT_INF;
  }
}

function flipRelOp(op: i32): i32 {
  if (op == TK_LT) return TK_GT;
  if (op == TK_LTE) return TK_GTE;
  if (op == TK_GT) return TK_LT;
  if (op == TK_GTE) return TK_LTE;
  return op;
}

function negateRelOp(op: i32): i32 {
  if (op == TK_LT) return TK_GTE;
  if (op == TK_LTE) return TK_GT;
  if (op == TK_GT) return TK_LTE;
  if (op == TK_GTE) return TK_LT;
  if (op == TK_EQEQ) return TK_NEQ;
  if (op == TK_NEQ) return TK_EQEQ;
  return 0;
}

function addOctBound(octPtr: usize, vx: i32, op: i32, c: i32): bool {
  if (op == TK_LTE) { octAddUpper(octPtr, vx, c); return true; }
  if (op == TK_LT) { octAddUpper(octPtr, vx, c - 1); return true; }
  if (op == TK_GTE) { octAddLower(octPtr, vx, c); return true; }
  if (op == TK_GT) { octAddLower(octPtr, vx, c + 1); return true; }
  if (op == TK_EQEQ) { octAddUpper(octPtr, vx, c); octAddLower(octPtr, vx, c); return true; }
  return false;
}

function addOctDiffBound(octPtr: usize, va: i32, vb: i32, op: i32, c: i32): bool {
  if (op == TK_LTE) { octAddDiff(octPtr, va, vb, c); return true; }
  if (op == TK_LT) { octAddDiff(octPtr, va, vb, c - 1); return true; }
  if (op == TK_GTE) { octAddDiff(octPtr, vb, va, -c); return true; }
  if (op == TK_GT) { octAddDiff(octPtr, vb, va, -(c + 1)); return true; }
  if (op == TK_EQEQ) { octAddDiff(octPtr, va, vb, c); octAddDiff(octPtr, vb, va, -c); return true; }
  return false;
}

// Adds a relational constraint (or its negation when negate=true) to an Octagon.
// Returns true if representable as a convex octagon constraint.
@unsafe
function addRelExprToOct(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  entPtr: usize,
  exprPtr: usize,
  okPtr: usize,
  negate: bool
): bool {
  if (exprPtr == 0) return false;
  let en: AstNode = exprPtr as AstNode;
  if (en.kind == NK_UNARY && en.op == TK_BANG && en.left != 0) {
    return addRelExprToOct(octPtr, namesPtr, lensPtr, cntPtr, entPtr, en.left, okPtr, !negate);
  }
  if (en.kind == NK_BINARY && en.op == TK_ANDAND && !negate) {
    let a: bool = addRelExprToOct(octPtr, namesPtr, lensPtr, cntPtr, entPtr, en.left, okPtr, false);
    let b: bool = addRelExprToOct(octPtr, namesPtr, lensPtr, cntPtr, entPtr, en.right, okPtr, false);
    return a || b;
  }
  if (en.kind == NK_BINARY && en.op == TK_OROR && negate) {
    let a: bool = addRelExprToOct(octPtr, namesPtr, lensPtr, cntPtr, entPtr, en.left, okPtr, true);
    let b: bool = addRelExprToOct(octPtr, namesPtr, lensPtr, cntPtr, entPtr, en.right, okPtr, true);
    return a || b;
  }
  if (en.kind != NK_BINARY || en.left == 0 || en.right == 0) return false;

  let op: i32 = negateRelOp(en.op) if negate else en.op;
  if (op != TK_LTE && op != TK_LT && op != TK_GTE && op != TK_GT && op != TK_EQEQ) return false;

  let lhs: AstNode = en.left as AstNode;
  let rhs: AstNode = en.right as AstNode;
  let cR: i32 = evalIntLit(en.right, okPtr);
  let hasIntR: bool = load<i32>(okPtr) != 0;
  let cL: i32 = evalIntLit(en.left, okPtr);
  let hasIntL: bool = load<i32>(okPtr) != 0;

  if (lhs.kind == NK_IDENT && hasIntR) {
    let vx: i32 = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, lhs.namePtr, lhs.nameLen, okPtr);
    if (vx >= 0) return addOctBound(octPtr, vx, op, cR);
  } else if (hasIntL && rhs.kind == NK_IDENT) {
    let vx: i32 = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, rhs.namePtr, rhs.nameLen, okPtr);
    if (vx >= 0) return addOctBound(octPtr, vx, flipRelOp(op), cL);
  } else if (lhs.kind == NK_BINARY && lhs.op == TK_MINUS && lhs.left != 0 && lhs.right != 0 && hasIntR) {
    let la: AstNode = lhs.left as AstNode;
    let lb: AstNode = lhs.right as AstNode;
    if (la.kind == NK_IDENT && lb.kind == NK_IDENT) {
      let va: i32 = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, la.namePtr, la.nameLen, okPtr);
      let vb: i32 = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, lb.namePtr, lb.nameLen, okPtr);
      if (va >= 0 && vb >= 0) return addOctDiffBound(octPtr, va, vb, op, cR);
    }
  } else if (lhs.kind == NK_IDENT && rhs.kind == NK_IDENT) {
    let va: i32 = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, lhs.namePtr, lhs.nameLen, okPtr);
    let vb: i32 = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, rhs.namePtr, rhs.nameLen, okPtr);
    if (va >= 0 && vb >= 0) return addOctDiffBound(octPtr, va, vb, op, 0);
  }
  return false;
}

function findTaxClassId(
  taxNames: ptr<usize>,
  taxLens: ptr<i32>,
  taxCnt: i32,
  namePtr: usize,
  nameLen: i32
): i32 {
  if (namePtr == 0 || nameLen <= 0) return -1;
  for (let i: i32 = 0; i < taxCnt; i++) {
    if (sliceEq(getPtrSlot(taxNames, i), taxLens[i], namePtr, nameLen)) return i;
  }
  return -1;
}

function resolveTaxArgClass(
  entPtr: usize,
  argPtr: usize,
  taxNames: ptr<usize>,
  taxLens: ptr<i32>,
  taxCnt: i32
): i32 {
  if (argPtr == 0) return -1;
  let a: AstNode = argPtr as AstNode;
  if (a.kind == NK_IDENT || a.kind == NK_STR || a.kind == NK_TYPE_NAMED) {
    let cid: i32 = findTaxClassId(taxNames, taxLens, taxCnt, a.namePtr, a.nameLen);
    if (cid >= 0) return cid;
    if (a.kind == NK_IDENT && entPtr != 0) {
      let tnPtr: usize = lookupEntityPropTypeNode(entPtr, a.namePtr, a.nameLen);
      if (tnPtr != 0) {
        let tn: AstNode = tnPtr as AstNode;
        if (tn.nameLen > 0) {
          return findTaxClassId(taxNames, taxLens, taxCnt, tn.namePtr, tn.nameLen);
        }
      }
    }
  }
  return -1;
}

function isSubtypeCalleeName(ptr: usize, len: i32): bool {
  return (
    sliceEq(ptr, len, "subtype" as usize, 7) ||
    sliceEq(ptr, len, "isSubtype" as usize, 9) ||
    sliceEq(ptr, len, "is_subtype" as usize, 10) ||
    sliceEq(ptr, len, "subtypeOf" as usize, 9)
  );
}

// Returns 1 if statically proven subtype, -1 if statically proven non-subtype, 0 if unknown.
function evalTaxonomyExpr(
  entPtr: usize,
  exprPtr: usize,
  taxPtr: usize,
  taxNames: ptr<usize>,
  taxLens: ptr<i32>,
  taxCnt: i32
): i32 {
  if (exprPtr == 0 || taxPtr == 0) return 0;
  let n: AstNode = exprPtr as AstNode;
  if (n.kind == NK_CALL && n.left != 0 && n.firstChild != 0) {
    let callee: AstNode = n.left as AstNode;
    if (callee.kind == NK_IDENT && isSubtypeCalleeName(callee.namePtr, callee.nameLen)) {
      let arg0: usize = n.firstChild;
      let arg1: usize = (arg0 as AstNode).next;
      if (arg1 != 0 && (arg1 as AstNode).next == 0) {
        let cid: i32 = resolveTaxArgClass(entPtr, arg0, taxNames, taxLens, taxCnt);
        let pid: i32 = resolveTaxArgClass(entPtr, arg1, taxNames, taxLens, taxCnt);
        if (cid >= 0 && pid >= 0) {
          return 1 if taxIsSubtype(taxPtr, cid, pid) else -1;
        }
      }
    }
  }
  return 0;
}

function testOctNegatedUnsat(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  entPtr: usize,
  exprPtr: usize,
  okPtr: usize
): bool {
  let cOct: usize = cloneOctagon(octPtr);
  if (!addRelExprToOct(cOct, namesPtr, lensPtr, cntPtr, entPtr, exprPtr, okPtr, true)) return false;
  return !octClose(cOct);
}

function testOctPositiveUnsat(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  entPtr: usize,
  exprPtr: usize,
  okPtr: usize
): bool {
  let cOct: usize = cloneOctagon(octPtr);
  if (!addRelExprToOct(cOct, namesPtr, lensPtr, cntPtr, entPtr, exprPtr, okPtr, false)) return false;
  return !octClose(cOct);
}

@unsafe
function checkOctEqTruth(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  entPtr: usize,
  exprPtr: usize,
  okPtr: usize,
  isNeq: bool
): i32 {
  let en: AstNode = exprPtr as AstNode;
  let lhs: AstNode = en.left as AstNode;
  let rhs: AstNode = en.right as AstNode;
  let cR: i32 = evalIntLit(en.right, okPtr);
  let hasIntR: bool = load<i32>(okPtr) != 0;
  let cL: i32 = evalIntLit(en.left, okPtr);
  let hasIntL: bool = load<i32>(okPtr) != 0;

  let isSingleVar: bool = false;
  let vx: i32 = -1;
  let cv: i32 = 0;
  let isDiff: bool = false;
  let va: i32 = -1;
  let vb: i32 = -1;
  let cd: i32 = 0;

  if (lhs.kind == NK_IDENT && hasIntR) {
    vx = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, lhs.namePtr, lhs.nameLen, okPtr);
    cv = cR;
    isSingleVar = vx >= 0;
  } else if (hasIntL && rhs.kind == NK_IDENT) {
    vx = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, rhs.namePtr, rhs.nameLen, okPtr);
    cv = cL;
    isSingleVar = vx >= 0;
  } else if (lhs.kind == NK_BINARY && lhs.op == TK_MINUS && lhs.left != 0 && lhs.right != 0 && hasIntR) {
    let la: AstNode = lhs.left as AstNode;
    let lb: AstNode = lhs.right as AstNode;
    if (la.kind == NK_IDENT && lb.kind == NK_IDENT) {
      va = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, la.namePtr, la.nameLen, okPtr);
      vb = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, lb.namePtr, lb.nameLen, okPtr);
      cd = cR;
      isDiff = va >= 0 && vb >= 0;
    }
  } else if (lhs.kind == NK_IDENT && rhs.kind == NK_IDENT) {
    va = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, lhs.namePtr, lhs.nameLen, okPtr);
    vb = internReqVarWithProp(octPtr, namesPtr, lensPtr, cntPtr, entPtr, rhs.namePtr, rhs.nameLen, okPtr);
    cd = 0;
    isDiff = va >= 0 && vb >= 0;
  }

  if (!isSingleVar && !isDiff) return 0;

  // Test if (lhs == rhs) is inconsistent with known facts
  let eqOct: usize = cloneOctagon(octPtr);
  if (isSingleVar) {
    octAddUpper(eqOct, vx, cv);
    octAddLower(eqOct, vx, cv);
  } else {
    octAddDiff(eqOct, va, vb, cd);
    octAddDiff(eqOct, vb, va, -cd);
  }
  let eqUnsat: bool = !octClose(eqOct);
  if (eqUnsat) {
    return 1 if isNeq else -1;
  }

  // Test if (lhs < rhs) is inconsistent AND (lhs > rhs) is inconsistent => (lhs == rhs) holds
  let ltOct: usize = cloneOctagon(octPtr);
  let gtOct: usize = cloneOctagon(octPtr);
  if (isSingleVar) {
    octAddUpper(ltOct, vx, cv - 1);
    octAddLower(gtOct, vx, cv + 1);
  } else {
    octAddDiff(ltOct, va, vb, cd - 1);
    octAddDiff(gtOct, vb, va, -(cd + 1));
  }
  if (!octClose(ltOct) && !octClose(gtOct)) {
    return -1 if isNeq else 1;
  }
  return 0;
}

// Statically evaluates a condition using Constant Folding + Taxonomy + Octagon.
// Returns 1 if proven TRUE, -1 if proven FALSE, 0 if unknown.
@unsafe
function checkStaticTruth(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  entPtr: usize,
  exprPtr: usize,
  okPtr: usize,
  taxPtr: usize,
  taxNames: ptr<usize>,
  taxLens: ptr<i32>,
  taxCnt: i32
): i32 {
  if (exprPtr == 0) return 0;

  store<i32>(okPtr, 1);
  let cVal: f64 = evalConstF64(entPtr, exprPtr, okPtr);
  if (load<i32>(okPtr) != 0) {
    return 1 if cVal != 0.0 else -1;
  }

  let taxRes: i32 = evalTaxonomyExpr(entPtr, exprPtr, taxPtr, taxNames, taxLens, taxCnt);
  if (taxRes != 0) return taxRes;

  let n: AstNode = exprPtr as AstNode;
  if (n.kind == NK_UNARY && n.op == TK_BANG && n.left != 0) {
    let inner: i32 = checkStaticTruth(
      octPtr, namesPtr, lensPtr, cntPtr, entPtr, n.left, okPtr, taxPtr, taxNames, taxLens, taxCnt
    );
    if (inner == 1) return -1;
    if (inner == -1) return 1;
    return 0;
  }

  if (n.kind == NK_BINARY && n.left != 0 && n.right != 0) {
    let op: i32 = n.op;
    if (op == TK_ANDAND) {
      let tl: i32 = checkStaticTruth(
        octPtr, namesPtr, lensPtr, cntPtr, entPtr, n.left, okPtr, taxPtr, taxNames, taxLens, taxCnt
      );
      if (tl == -1) return -1;
      let tr: i32 = checkStaticTruth(
        octPtr, namesPtr, lensPtr, cntPtr, entPtr, n.right, okPtr, taxPtr, taxNames, taxLens, taxCnt
      );
      if (tr == -1) return -1;
      if (tl == 1 && tr == 1) return 1;
      if (tl == 0 && tr == 0 && octPtr != 0) {
        let conjOct: usize = cloneOctagon(octPtr);
        let okA: bool = addRelExprToOct(conjOct, namesPtr, lensPtr, cntPtr, entPtr, n.left, okPtr, false);
        let okB: bool = addRelExprToOct(conjOct, namesPtr, lensPtr, cntPtr, entPtr, n.right, okPtr, false);
        if (okA && okB && !octClose(conjOct)) return -1;
      }
      return 0;
    }
    if (op == TK_OROR) {
      let tl: i32 = checkStaticTruth(
        octPtr, namesPtr, lensPtr, cntPtr, entPtr, n.left, okPtr, taxPtr, taxNames, taxLens, taxCnt
      );
      if (tl == 1) return 1;
      let tr: i32 = checkStaticTruth(
        octPtr, namesPtr, lensPtr, cntPtr, entPtr, n.right, okPtr, taxPtr, taxNames, taxLens, taxCnt
      );
      if (tr == 1) return 1;
      if (tl == -1 && tr == -1) return -1;
      if (tl == 0 && tr == 0 && octPtr != 0) {
        let disjOct: usize = cloneOctagon(octPtr);
        let okA: bool = addRelExprToOct(disjOct, namesPtr, lensPtr, cntPtr, entPtr, n.left, okPtr, true);
        let okB: bool = addRelExprToOct(disjOct, namesPtr, lensPtr, cntPtr, entPtr, n.right, okPtr, true);
        if (okA && okB && !octClose(disjOct)) return 1;
      }
      return 0;
    }
    if (op == TK_EQEQ || op == TK_NEQ) {
      return checkOctEqTruth(octPtr, namesPtr, lensPtr, cntPtr, entPtr, exprPtr, okPtr, op == TK_NEQ);
    }
    if (op == TK_LTE || op == TK_LT || op == TK_GTE || op == TK_GT) {
      if (testOctNegatedUnsat(octPtr, namesPtr, lensPtr, cntPtr, entPtr, exprPtr, okPtr)) return 1;
      if (testOctPositiveUnsat(octPtr, namesPtr, lensPtr, cntPtr, entPtr, exprPtr, okPtr)) return -1;
    }
  }
  return 0;
}

// Marks a statically proven check node as proof-erased (no-op NK_EXPR_STMT with intVal = 0),
// preserving `next` in the parent statement/expression linked list.
@unsafe
function eraseProvenNode(nodePtr: usize): void {
  if (nodePtr == 0) return;
  let n: AstNode = nodePtr as AstNode;
  n.kind = NK_EXPR_STMT;
  n.op = 0;
  n.intVal = 0;
  n.floatVal = 0.0;
  n.namePtr = 0;
  n.nameLen = 0;
  n.typeNode = 0;
  n.left = 0;
  n.right = 0;
  n.extra = 0;
  n.firstChild = 0;
  erasedChecks += 1;
}

function isTrapCallName(ptr: usize, len: i32): bool {
  return (
    sliceEq(ptr, len, "host_exit" as usize, 9) ||
    sliceEq(ptr, len, "trap" as usize, 4) ||
    sliceEq(ptr, len, "abort" as usize, 5) ||
    sliceEq(ptr, len, "panic" as usize, 5) ||
    sliceEq(ptr, len, "unreachable" as usize, 11) ||
    sliceEq(ptr, len, "require_fail" as usize, 12) ||
    sliceEq(ptr, len, "__require_fail" as usize, 14) ||
    sliceEq(ptr, len, "assert_fail" as usize, 11) ||
    sliceEq(ptr, len, "__assert_fail" as usize, 13) ||
    sliceEq(ptr, len, "fail" as usize, 4)
  );
}

function isTerminatingCallName(ptr: usize, len: i32): bool {
  return (
    sliceEq(ptr, len, "host_exit" as usize, 9) ||
    sliceEq(ptr, len, "abort" as usize, 5) ||
    sliceEq(ptr, len, "panic" as usize, 5) ||
    sliceEq(ptr, len, "unreachable" as usize, 11)
  );
}

function isTrapStmt(stmtPtr: usize): bool {
  if (stmtPtr == 0) return false;
  let s: AstNode = stmtPtr as AstNode;
  if (s.kind == NK_BLOCK) {
    let ch: usize = s.firstChild;
    if (ch == 0) return false;
    while (ch != 0) {
      let nxt: usize = (ch as AstNode).next;
      if (nxt == 0) return isTrapStmt(ch);
      ch = nxt;
    }
    return false;
  }
  if (s.kind == NK_EXPR_STMT && s.left != 0) {
    let e: AstNode = s.left as AstNode;
    if (e.kind == NK_CALL && e.left != 0) {
      let callee: AstNode = e.left as AstNode;
      if (callee.kind == NK_IDENT && isTrapCallName(callee.namePtr, callee.nameLen)) {
        return true;
      }
    }
  }
  return false;
}

function isTerminatingTrapStmt(stmtPtr: usize): bool {
  if (stmtPtr == 0) return false;
  let s: AstNode = stmtPtr as AstNode;
  if (s.kind == NK_BLOCK) {
    let ch: usize = s.firstChild;
    while (ch != 0) {
      let nxt: usize = (ch as AstNode).next;
      if (nxt == 0) return isTerminatingTrapStmt(ch);
      ch = nxt;
    }
    return false;
  }
  if (s.kind == NK_RETURN) return true;
  if (s.kind == NK_EXPR_STMT && s.left != 0) {
    let e: AstNode = s.left as AstNode;
    if (e.kind == NK_CALL && e.left != 0) {
      let callee: AstNode = e.left as AstNode;
      if (callee.kind == NK_IDENT && isTerminatingCallName(callee.namePtr, callee.nameLen)) {
        return true;
      }
    }
  }
  return false;
}

function isEmptyOrNoopStmt(stmtPtr: usize): bool {
  if (stmtPtr == 0) return true;
  let s: AstNode = stmtPtr as AstNode;
  if (s.kind == NK_EXPR_STMT && s.left == 0) return true;
  if (s.kind == NK_BLOCK) {
    let ch: usize = s.firstChild;
    while (ch != 0) {
      if (!isEmptyOrNoopStmt(ch)) return false;
      ch = (ch as AstNode).next;
    }
    return true;
  }
  return false;
}

@unsafe
function verifyBlockRelational(entPtr: usize, blkPtr: usize, okPtr: usize): void {
  let rPtr: usize = reasonerNew(4, 32, 8);
  let namesPtr: ptr<usize> = alloc(32 * 8) as ptr<usize>;
  let lensPtr: ptr<i32> = alloc(32 * 4) as ptr<i32>;
  let cntPtr: ptr<i32> = alloc(8) as ptr<i32>;
  cntPtr[0] = 0;
  let relCnt: i32 = 0;
  let lastRelExpr: usize = 0;

  let neqExprs: ptr<usize> = alloc(32 * 8) as ptr<usize>;
  let neqCnt: i32 = 0;

  let ex = (blkPtr as AstNode).firstChild;
  while (ex != 0) {
    let en = ex as AstNode;
    if (en.kind == NK_BINARY && en.left != 0 && en.right != 0) {
      let op = en.op;
      if (op == TK_LTE || op == TK_LT || op == TK_GTE || op == TK_GT || op == TK_EQEQ) {
        let lhs = en.left as AstNode;
        let rhs = en.right as AstNode;
        let c: i32 = evalIntLit(en.right, okPtr);
        let hasIntRhs: bool = load<i32>(okPtr) != 0;

        if (lhs.kind == NK_IDENT && hasIntRhs) {
          let vx: i32 = internReqVar(namesPtr, lensPtr, cntPtr, lhs.namePtr, lhs.nameLen);
          if (vx >= 0) {
            if (op == TK_LTE) reasonerAddUpper(rPtr, vx, c);
            else if (op == TK_LT) reasonerAddUpper(rPtr, vx, c - 1);
            else if (op == TK_GTE) reasonerAddLower(rPtr, vx, c);
            else if (op == TK_GT) reasonerAddLower(rPtr, vx, c + 1);
            else { reasonerAddUpper(rPtr, vx, c); reasonerAddLower(rPtr, vx, c); }
            relCnt += 1;
            lastRelExpr = ex;
          }
        } else if (lhs.kind == NK_BINARY && lhs.op == TK_MINUS && lhs.left != 0 && lhs.right != 0 && hasIntRhs) {
          let la = lhs.left as AstNode;
          let lb = lhs.right as AstNode;
          if (la.kind == NK_IDENT && lb.kind == NK_IDENT) {
            let va: i32 = internReqVar(namesPtr, lensPtr, cntPtr, la.namePtr, la.nameLen);
            let vb: i32 = internReqVar(namesPtr, lensPtr, cntPtr, lb.namePtr, lb.nameLen);
            if (va >= 0 && vb >= 0) {
              if (op == TK_LTE) reasonerAddDiff(rPtr, va, vb, c);
              else if (op == TK_LT) reasonerAddDiff(rPtr, va, vb, c - 1);
              else if (op == TK_GTE) reasonerAddDiff(rPtr, vb, va, -c);
              else if (op == TK_GT) reasonerAddDiff(rPtr, vb, va, -(c + 1));
              else { reasonerAddDiff(rPtr, va, vb, c); reasonerAddDiff(rPtr, vb, va, -c); }
              relCnt += 1;
              lastRelExpr = ex;
            }
          }
        } else if (lhs.kind == NK_IDENT && rhs.kind == NK_IDENT) {
          let va: i32 = internReqVar(namesPtr, lensPtr, cntPtr, lhs.namePtr, lhs.nameLen);
          let vb: i32 = internReqVar(namesPtr, lensPtr, cntPtr, rhs.namePtr, rhs.nameLen);
          if (va >= 0 && vb >= 0) {
            if (op == TK_LTE) reasonerAddDiff(rPtr, va, vb, 0);
            else if (op == TK_LT) reasonerAddDiff(rPtr, va, vb, -1);
            else if (op == TK_GTE) reasonerAddDiff(rPtr, vb, va, 0);
            else if (op == TK_GT) reasonerAddDiff(rPtr, vb, va, -1);
            else { reasonerAddDiff(rPtr, va, vb, 0); reasonerAddDiff(rPtr, vb, va, 0); }
            relCnt += 1;
            lastRelExpr = ex;
          }
        }
      } else if (op == TK_NEQ && neqCnt < 32) {
        setPtrSlot(neqExprs, neqCnt, ex);
        neqCnt += 1;
      }
    }
    ex = en.next;
  }

  let varCnt: i32 = cntPtr[0];
  for (let vi: i32 = 0; vi < varCnt; vi++) {
    let valExpr: usize = lookupEntityPropVal(entPtr, getPtrSlot(namesPtr, vi), lensPtr[vi]);
    if (valExpr != 0) {
      let vc: i32 = evalIntLit(valExpr, okPtr);
      if (load<i32>(okPtr) != 0) {
        reasonerAddUpper(rPtr, vi, vc);
        reasonerAddLower(rPtr, vi, vc);
      }
    }
  }

  if (relCnt > 0 && !reasonerCheckConsistent(rPtr) && lastRelExpr != 0) {
    checkErrorCode(lastRelExpr as AstNode, CERR_REQUIRES_FAILED, 0, 0);
    return;
  }

  if (neqCnt > 0) {
    let octCheck: usize = octNew(32);
    let chkNames: ptr<usize> = alloc(32 * 8) as ptr<usize>;
    let chkLens: ptr<i32> = alloc(32 * 4) as ptr<i32>;
    let chkCnt: ptr<i32> = alloc(8) as ptr<i32>;
    chkCnt[0] = 0;
    let ex2: usize = (blkPtr as AstNode).firstChild;
    while (ex2 != 0) {
      addRelExprToOct(octCheck, chkNames, chkLens, chkCnt, entPtr, ex2, okPtr, false);
      ex2 = (ex2 as AstNode).next;
    }
    if (octClose(octCheck)) {
      for (let ni: i32 = 0; ni < neqCnt; ni++) {
        let neqEx: usize = getPtrSlot(neqExprs, ni);
        let truth: i32 = checkOctEqTruth(octCheck, chkNames, chkLens, chkCnt, entPtr, neqEx, okPtr, true);
        if (truth == -1) {
          checkError(neqEx as AstNode);
        }
      }
    }
  }
}

function stripProvenRequireBlock(
  entPtr: usize,
  blkPtr: usize,
  okPtr: usize,
  taxPtr: usize,
  taxNames: ptr<usize>,
  taxLens: ptr<i32>,
  taxCnt: i32
): void {
  let rKnown: usize = octNew(32);
  let namesPtr: ptr<usize> = alloc(32 * 8) as ptr<usize>;
  let lensPtr: ptr<i32> = alloc(32 * 4) as ptr<i32>;
  let cntPtr: ptr<i32> = alloc(8) as ptr<i32>;
  cntPtr[0] = 0;

  let ex: usize = (blkPtr as AstNode).firstChild;
  while (ex != 0) {
    let en: AstNode = ex as AstNode;
    let nxt: usize = en.next;
    if (en.kind == NK_EXPR_STMT && en.left == 0) {
      ex = nxt;
      continue;
    }
    if (en.kind == NK_IF && en.left != 0) {
      let truth: i32 = checkStaticTruth(
        rKnown, namesPtr, lensPtr, cntPtr, entPtr, en.left, okPtr, taxPtr, taxNames, taxLens, taxCnt
      );
      if (en.extra == 0 && isTrapStmt(en.right) && truth == -1) {
        eraseProvenNode(ex);
      } else if (en.extra != 0 && isTrapStmt(en.extra) && isEmptyOrNoopStmt(en.right) && truth == 1) {
        eraseProvenNode(ex);
      } else if (en.extra == 0 && isEmptyOrNoopStmt(en.right) && truth == 1) {
        eraseProvenNode(ex);
      }
      ex = nxt;
      continue;
    }

    let truth: i32 = checkStaticTruth(
      rKnown, namesPtr, lensPtr, cntPtr, entPtr, ex, okPtr, taxPtr, taxNames, taxLens, taxCnt
    );
    if (truth == 1) {
      eraseProvenNode(ex);
    } else {
      addRelExprToOct(rKnown, namesPtr, lensPtr, cntPtr, entPtr, ex, okPtr, false);
    }
    ex = nxt;
  }
}

function invalidateAssignedInOct(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  nodePtr: usize
): void {
  if (nodePtr == 0) return;
  let n: AstNode = nodePtr as AstNode;
  let k: i32 = n.kind;
  if (k == NK_ASSIGN && n.left != 0) {
    let lhs: AstNode = n.left as AstNode;
    if (lhs.kind == NK_IDENT) {
      let vi: i32 = findReqVar(namesPtr, lensPtr, cntPtr, lhs.namePtr, lhs.nameLen);
      if (vi >= 0) octForgetVar(octPtr, vi);
    }
  }
  if (k == NK_BLOCK) {
    let c: usize = n.firstChild;
    while (c != 0) {
      invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, c);
      c = (c as AstNode).next;
    }
    return;
  }
  if (n.left != 0) invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, n.left);
  if (n.right != 0) invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, n.right);
  if (n.extra != 0) invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, n.extra);
  if (k == NK_FOR && n.firstChild != 0) {
    invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, n.firstChild);
  }
}

@unsafe
function evalF64Interval(exprPtr: usize): usize {
  if (exprPtr == 0) return 0;
  let e: AstNode = exprPtr as AstNode;
  if (e.kind == NK_FLOAT) return ivConst(e.floatVal);
  if (e.kind == NK_INT) return ivConst(e.intVal as f64);
  if (e.kind == NK_UNARY && e.op == TK_MINUS && e.left != 0) {
    let sub: usize = evalF64Interval(e.left);
    if (sub == 0) return 0;
    return ivSub(ivNew(0.0, 0.0), sub);
  }
  if (e.kind == NK_BINARY && e.left != 0 && e.right != 0) {
    let l: usize = evalF64Interval(e.left);
    let r: usize = evalF64Interval(e.right);
    if (l == 0 || r == 0) return 0;
    if (e.op == TK_PLUS) return ivAdd(l, r);
    if (e.op == TK_MINUS) return ivSub(l, r);
    if (e.op == TK_STAR) return ivMul(l, r);
    if (e.op == TK_SLASH) return ivDiv(l, r);
  }
  return 0;
}

function unwrapCastIdent(exprPtr: usize): usize {
  let cur: usize = exprPtr;
  while (cur != 0 && (cur as AstNode).kind == NK_CAST) {
    cur = (cur as AstNode).left;
  }
  return cur;
}

function checkOctExprSafety(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  exprPtr: usize,
  okPtr: usize
): void {
  if (exprPtr == 0 || octPtr == 0) return;
  let e: AstNode = exprPtr as AstNode;
  if (e.kind == NK_TERNARY && e.left != 0) {
    checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, e.left, okPtr);
    let truth: i32 = checkStaticTruth(
      octPtr, namesPtr, lensPtr, cntPtr, 0, e.left, okPtr, 0, 0 as ptr<usize>, 0 as ptr<i32>, 0
    );
    if (e.right != 0 && truth != -1) {
      let thenOct: usize = cloneOctagon(octPtr);
      addRelExprToOct(thenOct, namesPtr, lensPtr, cntPtr, 0, e.left, okPtr, false);
      if (octClose(thenOct)) {
        checkOctExprSafety(thenOct, namesPtr, lensPtr, cntPtr, e.right, okPtr);
      }
    }
    if (e.extra != 0 && truth != 1) {
      let elseOct: usize = cloneOctagon(octPtr);
      addRelExprToOct(elseOct, namesPtr, lensPtr, cntPtr, 0, e.left, okPtr, true);
      if (octClose(elseOct)) {
        checkOctExprSafety(elseOct, namesPtr, lensPtr, cntPtr, e.extra, okPtr);
      }
    }
    return;
  }
  if (e.kind == NK_BINARY && (e.op == TK_ANDAND || e.op == TK_OROR) && e.left != 0 && e.right != 0) {
    checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, e.left, okPtr);
    let lTruth: i32 = checkStaticTruth(
      octPtr, namesPtr, lensPtr, cntPtr, 0, e.left, okPtr, 0, 0 as ptr<usize>, 0 as ptr<i32>, 0
    );
    if (e.op == TK_ANDAND && lTruth != -1) {
      let rhsOct: usize = cloneOctagon(octPtr);
      addRelExprToOct(rhsOct, namesPtr, lensPtr, cntPtr, 0, e.left, okPtr, false);
      if (octClose(rhsOct)) {
        checkOctExprSafety(rhsOct, namesPtr, lensPtr, cntPtr, e.right, okPtr);
      }
    } else if (e.op == TK_OROR && lTruth != 1) {
      let rhsOct: usize = cloneOctagon(octPtr);
      addRelExprToOct(rhsOct, namesPtr, lensPtr, cntPtr, 0, e.left, okPtr, true);
      if (octClose(rhsOct)) {
        checkOctExprSafety(rhsOct, namesPtr, lensPtr, cntPtr, e.right, okPtr);
      }
    }
    return;
  }
  if (e.kind == NK_BINARY && (e.op == TK_SLASH || e.op == TK_PERCENT) && e.right != 0) {
    let rhsIv: usize = evalF64Interval(e.right);
    if (rhsIv != 0 && ivContainsZero(rhsIv)) {
      checkErrorCode(e, CERR_REQUIRES_FAILED, 0, 0);
    }
    let rhsPtr: usize = unwrapCastIdent(e.right);
    if (rhsPtr != 0 && (rhsPtr as AstNode).kind == NK_IDENT) {
      let rhs: AstNode = rhsPtr as AstNode;
      let vx: i32 = findReqVar(namesPtr, lensPtr, cntPtr, rhs.namePtr, rhs.nameLen);
      if (vx >= 0 && octClose(octPtr)) {
        if (octUpperBound(octPtr, vx) == 0 && octGet(octPtr, vx * 2, vx * 2 + 1) == 0) {
          checkErrorCode(e, CERR_REQUIRES_FAILED, 0, 0);
        }
      }
    }
  } else if (e.kind == NK_BINARY && (e.op == TK_SHL || e.op == TK_SHR) && e.right != 0) {
    let rhsPtr: usize = unwrapCastIdent(e.right);
    if (rhsPtr != 0 && (rhsPtr as AstNode).kind == NK_IDENT) {
      let rhs: AstNode = rhsPtr as AstNode;
      let vx: i32 = findReqVar(namesPtr, lensPtr, cntPtr, rhs.namePtr, rhs.nameLen);
      if (vx >= 0 && octClose(octPtr)) {
        let ub: i32 = octUpperBound(octPtr, vx);
        let negLbRaw: i32 = octGet(octPtr, vx * 2, vx * 2 + 1);
        if (ub < 0 || (negLbRaw < 0 && (-negLbRaw) / 2 >= 32)) {
          checkErrorCode(e, CERR_REQUIRES_FAILED, 0, 0);
        }
      }
    }
  } else if (e.kind == NK_CALL && e.left != 0 && e.firstChild != 0) {
    let callee: AstNode = e.left as AstNode;
    if (callee.kind == NK_IDENT && sliceEq(callee.namePtr, callee.nameLen, "sqrt" as usize, 4)) {
      let argIv: usize = evalF64Interval(e.firstChild);
      if (argIv != 0 && ivIsStrictlyNeg(argIv)) {
        checkErrorCode(e, CERR_REQUIRES_FAILED, 0, 0);
      } else {
        let argPtr: usize = unwrapCastIdent(e.firstChild);
        if (argPtr != 0 && (argPtr as AstNode).kind == NK_IDENT) {
          let argN: AstNode = argPtr as AstNode;
          let vx: i32 = findReqVar(namesPtr, lensPtr, cntPtr, argN.namePtr, argN.nameLen);
          if (vx >= 0 && octClose(octPtr) && octUpperBound(octPtr, vx) < 0) {
            checkErrorCode(e, CERR_REQUIRES_FAILED, 0, 0);
          }
        }
      }
    }
  } else if (e.kind == NK_INDEX && e.right != 0) {
    if (e.left != 0) {
      let basePtr: usize = unwrapCastIdent(e.left);
      if (basePtr != 0 && (basePtr as AstNode).kind == NK_IDENT) {
        let base: AstNode = basePtr as AstNode;
        let vb: i32 = findReqVar(namesPtr, lensPtr, cntPtr, base.namePtr, base.nameLen);
        if (vb >= 0 && octClose(octPtr)) {
          if (octUpperBound(octPtr, vb) == 0 && octGet(octPtr, vb * 2, vb * 2 + 1) == 0) {
            checkErrorCode(e, CERR_REQUIRES_FAILED, 0, 0);
          }
        }
      }
    }
    let idxPtr: usize = unwrapCastIdent(e.right);
    if (idxPtr != 0 && (idxPtr as AstNode).kind == NK_IDENT) {
      let idx: AstNode = idxPtr as AstNode;
      let vx: i32 = findReqVar(namesPtr, lensPtr, cntPtr, idx.namePtr, idx.nameLen);
      if (vx >= 0 && octClose(octPtr)) {
        if (octUpperBound(octPtr, vx) < 0) {
          checkErrorCode(e, CERR_REQUIRES_FAILED, 0, 0);
        }
      }
    }
  } else if (((e.kind == NK_UNARY && e.op == TK_STAR) || e.kind == NK_MEMBER) && e.left != 0) {
    let tgtPtr: usize = unwrapCastIdent(e.left);
    if (tgtPtr != 0 && (tgtPtr as AstNode).kind == NK_IDENT) {
      let tgt: AstNode = tgtPtr as AstNode;
      let vx: i32 = findReqVar(namesPtr, lensPtr, cntPtr, tgt.namePtr, tgt.nameLen);
      if (vx >= 0 && octClose(octPtr)) {
        if (octUpperBound(octPtr, vx) == 0 && octGet(octPtr, vx * 2, vx * 2 + 1) == 0) {
          checkErrorCode(e, CERR_REQUIRES_FAILED, 0, 0);
        }
      }
    }
  }
  if (e.left != 0) checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, e.left, okPtr);
  if (e.right != 0) checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, e.right, okPtr);
  if (e.extra != 0) checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, e.extra, okPtr);
  let ch: usize = e.firstChild;
  while (ch != 0) {
    checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, ch, okPtr);
    ch = (ch as AstNode).next;
  }
}

function verifyAndStripStmt(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  stmtPtr: usize,
  okPtr: usize,
  taxPtr: usize,
  taxNames: ptr<usize>,
  taxLens: ptr<i32>,
  taxCnt: i32,
  hasRequireAnn: bool
): void {
  if (stmtPtr == 0) return;
  let s: AstNode = stmtPtr as AstNode;
  let k: i32 = s.kind;

  if (k == NK_BLOCK) {
    let c: usize = s.firstChild;
    while (c != 0) {
      let nxt: usize = (c as AstNode).next;
      verifyAndStripStmt(
        octPtr, namesPtr, lensPtr, cntPtr, c, okPtr, taxPtr, taxNames, taxLens, taxCnt, hasRequireAnn
      );
      c = nxt;
    }
    return;
  }

  if (k == NK_LET) {
    let oldIdx: i32 = findReqVar(namesPtr, lensPtr, cntPtr, s.namePtr, s.nameLen);
    if (oldIdx >= 0) octForgetVar(octPtr, oldIdx);
    if (s.right != 0) {
      checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, s.right, okPtr);
      let cVal: i32 = evalIntLit(s.right, okPtr);
      if (load<i32>(okPtr) != 0) {
        let vx: i32 = internReqVar(namesPtr, lensPtr, cntPtr, s.namePtr, s.nameLen);
        if (vx >= 0) {
          octAddUpper(octPtr, vx, cVal);
          octAddLower(octPtr, vx, cVal);
        }
      } else {
        let rhs: AstNode = s.right as AstNode;
        if (rhs.kind == NK_IDENT) {
          let vx: i32 = internReqVar(namesPtr, lensPtr, cntPtr, s.namePtr, s.nameLen);
          let vy: i32 = internReqVar(namesPtr, lensPtr, cntPtr, rhs.namePtr, rhs.nameLen);
          if (vx >= 0 && vy >= 0) {
            octAddDiff(octPtr, vx, vy, 0);
            octAddDiff(octPtr, vy, vx, 0);
          }
        } else if (rhs.kind == NK_BINARY && (rhs.op == TK_PLUS || rhs.op == TK_MINUS) && rhs.left != 0 && rhs.right != 0) {
          let rl: AstNode = rhs.left as AstNode;
          let delta: i32 = evalIntLit(rhs.right, okPtr);
          if (rl.kind == NK_IDENT && load<i32>(okPtr) != 0) {
            let d: i32 = delta if rhs.op == TK_PLUS else -delta;
            let vx: i32 = internReqVar(namesPtr, lensPtr, cntPtr, s.namePtr, s.nameLen);
            let vy: i32 = internReqVar(namesPtr, lensPtr, cntPtr, rl.namePtr, rl.nameLen);
            if (vx >= 0 && vy >= 0) {
              octAddDiff(octPtr, vx, vy, d);
              octAddDiff(octPtr, vy, vx, -d);
            }
          }
        }
      }
      invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.right);
    }
    return;
  }

  if (k == NK_EXPR_STMT) {
    if (s.left != 0) {
      let e: AstNode = s.left as AstNode;
      if (e.kind == NK_CALL && e.left != 0 && e.firstChild != 0) {
        let callee: AstNode = e.left as AstNode;
        if (
          callee.kind == NK_IDENT &&
          (sliceEq(callee.namePtr, callee.nameLen, "require" as usize, 7) ||
            sliceEq(callee.namePtr, callee.nameLen, "__require" as usize, 9))
        ) {
          let condArg: usize = e.firstChild;
          let truth: i32 = checkStaticTruth(
            octPtr, namesPtr, lensPtr, cntPtr, 0, condArg, okPtr, taxPtr, taxNames, taxLens, taxCnt
          );
          if (truth == -1) {
            checkError(s);
          } else if (truth == 1) {
            eraseProvenNode(stmtPtr);
            return;
          } else {
            addRelExprToOct(octPtr, namesPtr, lensPtr, cntPtr, 0, condArg, okPtr, false);
          }
          return;
        }
      }
      checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, s.left, okPtr);
      invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.left);
    }
    return;
  }

  if (k == NK_RETURN) {
    if (s.left != 0) checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, s.left, okPtr);
    return;
  }

  if (k == NK_IF && s.left != 0) {
    checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, s.left, okPtr);
    let truth: i32 = checkStaticTruth(
      octPtr, namesPtr, lensPtr, cntPtr, 0, s.left, okPtr, taxPtr, taxNames, taxLens, taxCnt
    );
    let thenIsTrap: bool = isTrapStmt(s.right) || (hasRequireAnn && isTerminatingTrapStmt(s.right));
    let elseIsTrap: bool = s.extra != 0 && (isTrapStmt(s.extra) || (hasRequireAnn && isTerminatingTrapStmt(s.extra)));

    if (s.extra == 0 && thenIsTrap) {
      if (truth == -1) {
        eraseProvenNode(stmtPtr);
        return;
      }
      let thenOct: usize = cloneOctagon(octPtr);
      addRelExprToOct(thenOct, namesPtr, lensPtr, cntPtr, 0, s.left, okPtr, false);
      if (octClose(thenOct)) {
        verifyAndStripStmt(
          thenOct, namesPtr, lensPtr, cntPtr, s.right, okPtr, taxPtr, taxNames, taxLens, taxCnt, hasRequireAnn
        );
      }
      if (isTerminatingTrapStmt(s.right)) {
        addRelExprToOct(octPtr, namesPtr, lensPtr, cntPtr, 0, s.left, okPtr, true);
      }
      return;
    }

    if (elseIsTrap && isEmptyOrNoopStmt(s.right)) {
      if (truth == 1) {
        eraseProvenNode(stmtPtr);
        return;
      }
      let elseOct: usize = cloneOctagon(octPtr);
      addRelExprToOct(elseOct, namesPtr, lensPtr, cntPtr, 0, s.left, okPtr, true);
      if (octClose(elseOct)) {
        verifyAndStripStmt(
          elseOct, namesPtr, lensPtr, cntPtr, s.extra, okPtr, taxPtr, taxNames, taxLens, taxCnt, hasRequireAnn
        );
      }
      if (isTerminatingTrapStmt(s.extra)) {
        addRelExprToOct(octPtr, namesPtr, lensPtr, cntPtr, 0, s.left, okPtr, false);
      }
      return;
    }

    if (s.right != 0 && truth != -1) {
      let thenOct: usize = cloneOctagon(octPtr);
      addRelExprToOct(thenOct, namesPtr, lensPtr, cntPtr, 0, s.left, okPtr, false);
      if (octClose(thenOct)) {
        verifyAndStripStmt(
          thenOct, namesPtr, lensPtr, cntPtr, s.right, okPtr, taxPtr, taxNames, taxLens, taxCnt, hasRequireAnn
        );
      }
    }
    if (s.extra != 0 && truth != 1) {
      let elseOct: usize = cloneOctagon(octPtr);
      addRelExprToOct(elseOct, namesPtr, lensPtr, cntPtr, 0, s.left, okPtr, true);
      if (octClose(elseOct)) {
        verifyAndStripStmt(
          elseOct, namesPtr, lensPtr, cntPtr, s.extra, okPtr, taxPtr, taxNames, taxLens, taxCnt, hasRequireAnn
        );
      }
    }
    if (truth != -1) invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.right);
    if (truth != 1) invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.extra);
    return;
  }

  if (k == NK_WHILE) {
    invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.right);
    let loopOct: usize = cloneOctagon(octPtr);
    if (s.left != 0) addRelExprToOct(loopOct, namesPtr, lensPtr, cntPtr, 0, s.left, okPtr, false);
    if (octClose(loopOct)) {
      verifyAndStripStmt(
        loopOct, namesPtr, lensPtr, cntPtr, s.right, okPtr, taxPtr, taxNames, taxLens, taxCnt, hasRequireAnn
      );
    }
    return;
  }

  if (k == NK_FOR) {
    let preOct: usize = cloneOctagon(octPtr);
    invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.extra);
    invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.firstChild);
    let loopOct: usize = cloneOctagon(octPtr);
    if (s.left != 0) addRelExprToOct(loopOct, namesPtr, lensPtr, cntPtr, 0, s.left, okPtr, false);
    if (octClose(loopOct)) {
      verifyAndStripStmt(
        loopOct, namesPtr, lensPtr, cntPtr, s.firstChild, okPtr, taxPtr, taxNames, taxLens, taxCnt, hasRequireAnn
      );
      // Preserve invariants that hold in both pre-loop and loop-body states via Octagon widening
      let widened: usize = octWiden(preOct, loopOct);
      if (widened != 0 && octClose(widened)) {
        let w: Octagon = widened as Octagon;
        let dst: Octagon = octPtr as Octagon;
        if (w.dim == dst.dim) {
          let nCells: i32 = w.dim * w.dim;
          for (let ci: i32 = 0; ci < nCells; ci++) {
            let v: i32 = (w.matPtr as ptr<i32>)[ci];
            if (v < (dst.matPtr as ptr<i32>)[ci]) (dst.matPtr as ptr<i32>)[ci] = v;
          }
        }
      }
    }
  }
}

@unsafe
function verifyAndStripFnRequires(
  fnPtr: usize,
  okPtr: usize,
  taxPtr: usize,
  taxNames: ptr<usize>,
  taxLens: ptr<i32>,
  taxCnt: i32
): void {
  let reqMark: usize = arenaMark();
  let fnNode: AstNode = fnPtr as AstNode;
  let fnOct: usize = octNew(32);
  let namesPtr: ptr<usize> = alloc(32 * 8) as ptr<usize>;
  let lensPtr: ptr<i32> = alloc(32 * 4) as ptr<i32>;
  let cntPtr: ptr<i32> = alloc(8) as ptr<i32>;
  cntPtr[0] = 0;

  let hasRequireAnn: bool = false;
  let annPtr: usize = fnNode.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = annPtr as AstNode;
    if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, "require" as usize, 7)) {
      hasRequireAnn = true;
      if (ann.left != 0) {
        let truth: i32 = checkStaticTruth(
          fnOct, namesPtr, lensPtr, cntPtr, 0, ann.left, okPtr, taxPtr, taxNames, taxLens, taxCnt
        );
        if (truth == -1) {
          checkError(ann);
        } else if (truth == 1) {
          ann.intVal = 0;
          ann.left = 0;
          erasedChecks += 1;
        } else {
          addRelExprToOct(fnOct, namesPtr, lensPtr, cntPtr, 0, ann.left, okPtr, false);
        }
      }
    }
    annPtr = ann.next;
  }

  if (fnNode.right != 0) {
    verifyAndStripStmt(
      fnOct, namesPtr, lensPtr, cntPtr, fnNode.right, okPtr, taxPtr, taxNames, taxLens, taxCnt, hasRequireAnn
    );
  }
  arenaReset(reqMark);
}

function internTaxClass(
  namesOut: ptr<usize>,
  lensOut: ptr<i32>,
  cntPtr: ptr<i32>,
  namePtr: usize,
  nameLen: i32,
  maxClasses: i32
): i32 {
  let cnt: i32 = cntPtr[0];
  for (let i: i32 = 0; i < cnt; i++) {
    if (sliceEq(getPtrSlot(namesOut, i), lensOut[i], namePtr, nameLen)) return i;
  }
  if (cnt >= maxClasses) return -1;
  setPtrSlot(namesOut, cnt, namePtr);
  lensOut[cnt] = nameLen;
  cntPtr[0] = cnt + 1;
  return cnt;
}

// Build an O(1) Pre-Order Interval TaxonomyIndex over all entity/meta inheritance links (`ent.left`, `ent.typeNode`).
function daeScanEqVars(
  exprPtr: usize,
  varNames: ptr<usize>,
  varLens: ptr<i32>,
  varCnt: i32,
  adjRow: ptr<i32>
): void {
  if (exprPtr == 0) return;
  let n: AstNode = exprPtr as AstNode;
  if (n.kind == NK_IDENT && n.nameLen > 0) {
    for (let j: i32 = 0; j < varCnt; j++) {
      if (sliceEq(getPtrSlot(varNames, j), varLens[j], n.namePtr, n.nameLen)) {
        adjRow[j] = 1;
      }
    }
  }
  if (n.left != 0) daeScanEqVars(n.left, varNames, varLens, varCnt, adjRow);
  if (n.right != 0) daeScanEqVars(n.right, varNames, varLens, varCnt, adjRow);
  if (n.extra != 0) daeScanEqVars(n.extra, varNames, varLens, varCnt, adjRow);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    daeScanEqVars(ch, varNames, varLens, varCnt, adjRow);
    ch = (ch as AstNode).next;
  }
}

function daeKuhnDfs(
  eqIdx: i32,
  varCnt: i32,
  adjMat: ptr<i32>,
  visited: ptr<i32>,
  matchVar: ptr<i32>
): bool {
  let rowOff: i32 = eqIdx * varCnt;
  for (let v: i32 = 0; v < varCnt; v++) {
    if (adjMat[rowOff + v] == 0 || visited[v] != 0) continue;
    visited[v] = 1;
    if (matchVar[v] < 0 || daeKuhnDfs(matchVar[v], varCnt, adjMat, visited, matchVar)) {
      matchVar[v] = eqIdx;
      return true;
    }
  }
  return false;
}

export function buildEntityTaxonomy(
  progPtr: usize,
  namesOut: ptr<usize>,
  lensOut: ptr<i32>,
  countOut: ptr<i32>
): usize {
  let maxClasses: i32 = 128;
  let taxPtr: usize = taxNew(maxClasses);
  countOut[0] = 0;
  if (progPtr == 0) return taxPtr;

  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if ((d.kind == NK_ENTITY || d.kind == NK_METACLASS) && d.nameLen > 0) {
      let cid: i32 = internTaxClass(namesOut, lensOut, countOut, d.namePtr, d.nameLen, maxClasses);
      if (cid >= 0 && d.left != 0) {
        let baseRef: AstNode = d.left as AstNode;
        if (baseRef.nameLen > 0) {
          let pid: i32 = internTaxClass(namesOut, lensOut, countOut, baseRef.namePtr, baseRef.nameLen, maxClasses);
          if (pid >= 0) taxAddSubtype(taxPtr, pid, cid);
        }
      }
      if (cid >= 0 && d.typeNode != 0) {
        let metaRef: AstNode = d.typeNode as AstNode;
        if (metaRef.nameLen > 0) {
          let pid: i32 = internTaxClass(namesOut, lensOut, countOut, metaRef.namePtr, metaRef.nameLen, maxClasses);
          if (pid >= 0) taxAddSubtype(taxPtr, pid, cid);
        }
      }
    }
    cur = d.next;
  }
  taxComputeIntervals(taxPtr);
  return taxPtr;
}

// O(1) entity/meta subtype check (`child <: parent`) backed by interval taxonomy encoding.
export function checkEntitySubtype(
  progPtr: usize,
  childPtr: usize,
  childLen: i32,
  parentPtr: usize,
  parentLen: i32
): bool {
  let namesOut: ptr<usize> = alloc(128 * 8) as ptr<usize>;
  let lensOut: ptr<i32> = alloc(128 * 4) as ptr<i32>;
  let cntOut: ptr<i32> = alloc(8) as ptr<i32>;
  let taxPtr: usize = buildEntityTaxonomy(progPtr, namesOut, lensOut, cntOut);
  let cnt: i32 = cntOut[0];
  let cid: i32 = -1;
  let pid: i32 = -1;
  for (let i: i32 = 0; i < cnt; i++) {
    if (sliceEq(getPtrSlot(namesOut, i), lensOut[i], childPtr, childLen)) cid = i;
    if (sliceEq(getPtrSlot(namesOut, i), lensOut[i], parentPtr, parentLen)) pid = i;
  }
  if (cid < 0 || pid < 0) return false;
  return taxIsSubtype(taxPtr, cid, pid);
}

@unsafe
export function verifyRequiresProgram(progPtr: usize): void {
  erasedChecks = 0;
  if (progPtr == 0) return;
  let okPtr = alloc(4);

  let sharedTax: usize = verifyOntologySharedTaxPtr();
  let taxNames: ptr<usize> = verifyOntologySharedNames() if sharedTax != 0 else (alloc(128 * 8) as ptr<usize>);
  let taxLens: ptr<i32> = verifyOntologySharedLens() if sharedTax != 0 else (alloc(128 * 4) as ptr<i32>);
  let taxCntOut: ptr<i32> = alloc(8) as ptr<i32>;
  let taxPtr: usize = sharedTax if sharedTax != 0 else buildEntityTaxonomy(progPtr, taxNames, taxLens, taxCntOut);
  let taxCnt: i32 = verifyOntologySharedCount() if sharedTax != 0 else taxCntOut[0];

  let cur = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d = cur as AstNode;
    if (d.kind == NK_ENTITY || d.kind == NK_METACLASS) {
      let ch = d.firstChild;
      while (ch != 0) {
        let blk = ch as AstNode;
        if (blk.kind == NK_SYM_BLOCK && isRequireBlk(blk.namePtr, blk.nameLen)) {
          let ex = blk.firstChild;
          while (ex != 0) {
            let exNode = ex as AstNode;
            if (exNode.kind != NK_IF && exNode.kind != NK_BLOCK && exNode.kind != NK_EXPR_STMT) {
              store<i32>(okPtr, 1);
              let res = evalConstF64(cur, ex, okPtr);
              if (load<i32>(okPtr) != 0 && res == 0.0) {
                checkError(exNode);
              }
              let taxRes: i32 = evalTaxonomyExpr(cur, ex, taxPtr, taxNames, taxLens, taxCnt);
              if (taxRes == -1) {
                checkError(exNode);
              }
            }
            ex = exNode.next;
          }
          verifyBlockRelational(cur, ch, okPtr);
          stripProvenRequireBlock(cur, ch, okPtr, taxPtr, taxNames, taxLens, taxCnt);
        } else if (blk.kind == NK_SYM_BLOCK && sliceEq(blk.namePtr, blk.nameLen, "equation" as usize, 8)) {
          // DAE structural balance lint: flag over-determined flat equation blocks (eqCount > fieldCount)
          let fieldCnt: i32 = 0;
          let fc: usize = d.firstChild;
          while (fc != 0) {
            let fnN: AstNode = fc as AstNode;
            if (fnN.kind == NK_FIELD || fnN.kind == NK_PROP) fieldCnt += 1;
            fc = fnN.next;
          }
          let eqCnt: i32 = 0;
          let hasComplex: bool = false;
          let eqPtr: usize = blk.firstChild;
          while (eqPtr != 0) {
            let eqN: AstNode = eqPtr as AstNode;
            if (eqN.kind == NK_IF || eqN.kind == NK_FOR || eqN.kind == NK_WHILE || eqN.kind == NK_LET) {
              hasComplex = true;
            } else if (eqN.kind == NK_CALL && eqN.left != 0) {
              let cal: AstNode = eqN.left as AstNode;
              if (
                cal.kind == NK_IDENT &&
                (sliceEq(cal.namePtr, cal.nameLen, "connect" as usize, 7) ||
                 sliceEq(cal.namePtr, cal.nameLen, "when" as usize, 4) ||
                 sliceEq(cal.namePtr, cal.nameLen, "assert" as usize, 6) ||
                 sliceEq(cal.namePtr, cal.nameLen, "terminate" as usize, 9))
              ) {
                hasComplex = true;
              }
              eqCnt += 1;
            } else if (eqN.kind == NK_EXPR_STMT && eqN.left != 0) {
              let inner: AstNode = eqN.left as AstNode;
              if (inner.kind == NK_CALL && inner.left != 0) {
                let cal: AstNode = inner.left as AstNode;
                if (
                  cal.kind == NK_IDENT &&
                  (sliceEq(cal.namePtr, cal.nameLen, "connect" as usize, 7) ||
                   sliceEq(cal.namePtr, cal.nameLen, "when" as usize, 4) ||
                   sliceEq(cal.namePtr, cal.nameLen, "assert" as usize, 6) ||
                   sliceEq(cal.namePtr, cal.nameLen, "terminate" as usize, 9))
                ) {
                  hasComplex = true;
                }
              }
              eqCnt += 1;
            } else {
              eqCnt += 1;
            }
            eqPtr = eqN.next;
          }
          if (!hasComplex && fieldCnt > 0) {
            if (eqCnt > fieldCnt) {
              checkError(blk);
            } else if (eqCnt > 0 && eqCnt <= 64 && fieldCnt <= 64) {
              // BLT bipartite matching (Hall's condition) over (equations x entity fields)
              let vNames: ptr<usize> = alloc(64 * 8) as ptr<usize>;
              let vLens: ptr<i32> = alloc(64 * 4) as ptr<i32>;
              let vIdx: i32 = 0;
              let fc2: usize = d.firstChild;
              while (fc2 != 0 && vIdx < 64) {
                let fn2: AstNode = fc2 as AstNode;
                if (fn2.kind == NK_FIELD || fn2.kind == NK_PROP) {
                  setPtrSlot(vNames, vIdx, fn2.namePtr);
                  vLens[vIdx] = fn2.nameLen;
                  vIdx += 1;
                }
                fc2 = fn2.next;
              }
              let adjMat: ptr<i32> = alloc(eqCnt * vIdx * 4) as ptr<i32>;
              let matchVar: ptr<i32> = alloc(vIdx * 4) as ptr<i32>;
              let visited: ptr<i32> = alloc(vIdx * 4) as ptr<i32>;
              for (let mi: i32 = 0; mi < vIdx; mi++) matchVar[mi] = -1;
              let eqPtr2: usize = blk.firstChild;
              let ei: i32 = 0;
              while (eqPtr2 != 0 && ei < eqCnt) {
                let eqN2: AstNode = eqPtr2 as AstNode;
                let rowPtr: ptr<i32> = (adjMat as usize + ((ei * vIdx * 4) as usize)) as ptr<i32>;
                daeScanEqVars(eqPtr2, vNames, vLens, vIdx, rowPtr);
                for (let vi: i32 = 0; vi < vIdx; vi++) visited[vi] = 0;
                if (!daeKuhnDfs(ei, vIdx, adjMat, visited, matchVar)) {
                  checkError(eqN2);
                }
                ei += 1;
                eqPtr2 = eqN2.next;
              }
            }
          }
        }
        ch = blk.next;
      }
    } else if (d.kind == NK_FN && (d.op & 2) == 0) {
      verifyAndStripFnRequires(cur, okPtr, taxPtr, taxNames, taxLens, taxCnt);
      verifyFnShapeAnnotations(cur, okPtr);
    }
    cur = d.next;
  }
}

@unsafe
function verifyFnShapeAnnotations(fnPtr: usize, okPtr: usize): void {
  let d: AstNode = fnPtr as AstNode;
  let annPtr: usize = d.typeNode;
  let symNames: ptr<usize> = 0 as ptr<usize>;
  let symLens: ptr<i32> = 0 as ptr<i32>;
  let symVals: ptr<i32> = 0 as ptr<i32>;
  let symCount: i32 = 0;
  while (annPtr != 0) {
    let ann: AstNode = annPtr as AstNode;
    if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, "shape" as usize, 5)) {
      let arg: usize = ann.firstChild;
      if (arg == 0 && ann.left != 0) arg = ann.left;
      while (arg != 0) {
        let an: AstNode = arg as AstNode;
        if (an.kind == NK_BINARY || an.kind == NK_TERNARY) {
          store<i32>(okPtr, 1);
          let res: f64 = evalConstF64(fnPtr, arg, okPtr);
          if (load<i32>(okPtr) != 0 && res == 0.0) {
            checkError(an);
          }
        } else if (an.kind == NK_PROP && an.right != 0 && (an.right as AstNode).kind == NK_ARRAY_LIT) {
          if (symCount == 0 && (symNames as usize) == 0) {
            symNames = alloc(32 * 8) as ptr<usize>;
            symLens = alloc(32 * 4) as ptr<i32>;
            symVals = alloc(32 * 4) as ptr<i32>;
          }
          let dim: usize = (an.right as AstNode).firstChild;
          while (dim != 0) {
            let dn: AstNode = dim as AstNode;
            if (dn.kind == NK_INT && dn.intVal < 0) {
              checkError(dn);
            } else if (dn.kind == NK_IDENT && symCount < 32) {
              let found: i32 = -1;
              for (let si: i32 = 0; si < symCount; si++) {
                if (sliceEq(symNames[si], symLens[si], dn.namePtr, dn.nameLen)) { found = si; break; }
              }
              if (found < 0) {
                symNames[symCount] = dn.namePtr;
                symLens[symCount] = dn.nameLen;
                symVals[symCount] = -1;
                symCount += 1;
              }
            }
            dim = dn.next;
          }
        }
        arg = an.next;
      }
    }
    annPtr = ann.next;
  }
}

struct ParIdxAccess {
  nodePtr: usize;
  stmtPtr: usize;
  basePtr: usize;
  idxExpr: usize;
  isWrite: i32;
  isLinear: i32;
  hasIndVar: i32;
  stride: i32;
  offset: i32;
  symPtr: usize;
  symLen: i32;
}

struct ParLinearRes {
  valid: i32;
  hasIndVar: i32;
  stride: i32;
  offset: i32;
  symPtr: usize;
  symLen: i32;
}

struct ParLocalEnv {
  letNames: ptr<usize>;
  letLens: ptr<i32>;
  letExprs: ptr<usize>;
  letCnt: i32;
  modNames: ptr<usize>;
  modLens: ptr<i32>;
  modCnt: i32;
}

function parFloorDiv2(val: i32): i32 {
  return (val / 2) if val >= 0 else ((val - 1) / 2);
}

function hasParallelAnnotation(fnNode: AstNode): bool {
  let annPtr: usize = fnNode.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = annPtr as AstNode;
    if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, "parallel" as usize, 8)) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

function sameArrayBase(aPtr: usize, bPtr: usize): bool {
  if (aPtr == 0 || bPtr == 0) return false;
  let a: AstNode = aPtr as AstNode;
  let b: AstNode = bPtr as AstNode;
  if (a.kind == NK_CAST) return sameArrayBase(a.left, bPtr);
  if (b.kind == NK_CAST) return sameArrayBase(aPtr, b.left);
  if (a.kind != b.kind) return false;
  if (a.kind == NK_IDENT) {
    return sliceEq(a.namePtr, a.nameLen, b.namePtr, b.nameLen);
  }
  if (a.kind == NK_INDEX) {
    return sameArrayBase(a.left, b.left) && sameArrayBase(a.right, b.right);
  }
  if (a.kind == NK_INT || a.kind == NK_BOOL) {
    return a.intVal == b.intVal;
  }
  return sliceEq(a.namePtr, a.nameLen, b.namePtr, b.nameLen) && sameArrayBase(a.left, b.left);
}

function unwrapInitAssign(initPtr: usize): usize {
  if (initPtr == 0) return 0;
  let n: AstNode = initPtr as AstNode;
  if (n.kind == NK_EXPR_STMT && n.left != 0) return n.left;
  return initPtr;
}

@unsafe
function extractForInductionVar(
  forNode: AstNode,
  okPtr: usize,
  ivPtrOut: ptr<usize>,
  ivLenOut: ptr<i32>
): bool {
  if (forNode.right == 0) return false;
  let step: AstNode = forNode.right as AstNode;
  if (step.kind != NK_ASSIGN || step.left == 0 || step.right == 0) return false;
  let lhs: AstNode = step.left as AstNode;
  if (lhs.kind != NK_IDENT || lhs.nameLen <= 0) return false;

  let incOk: bool = false;
  if (step.op == TK_PLUSEQ) {
    let sv: i32 = evalIntLit(step.right, okPtr);
    if (load<i32>(okPtr) != 0 && sv > 0) incOk = true;
  } else if (step.op == TK_EQ) {
    let rhs: AstNode = step.right as AstNode;
    if (rhs.kind == NK_BINARY && rhs.op == TK_PLUS && rhs.left != 0 && rhs.right != 0) {
      let rl: AstNode = rhs.left as AstNode;
      let rr: AstNode = rhs.right as AstNode;
      let cR: i32 = evalIntLit(rhs.right, okPtr);
      let hasR: bool = load<i32>(okPtr) != 0;
      let cL: i32 = evalIntLit(rhs.left, okPtr);
      let hasL: bool = load<i32>(okPtr) != 0;
      if (rl.kind == NK_IDENT && sliceEq(rl.namePtr, rl.nameLen, lhs.namePtr, lhs.nameLen) && hasR && cR > 0) {
        incOk = true;
      } else if (rr.kind == NK_IDENT && sliceEq(rr.namePtr, rr.nameLen, lhs.namePtr, lhs.nameLen) && hasL && cL > 0) {
        incOk = true;
      }
    }
  }
  if (!incOk) return false;

  if (forNode.extra != 0) {
    let initPtr: usize = unwrapInitAssign(forNode.extra);
    let initNode: AstNode = initPtr as AstNode;
    if (initNode.kind == NK_LET) {
      if (!sliceEq(initNode.namePtr, initNode.nameLen, lhs.namePtr, lhs.nameLen)) return false;
    } else if (initNode.kind == NK_ASSIGN && initNode.left != 0) {
      let il: AstNode = initNode.left as AstNode;
      if (il.kind != NK_IDENT || !sliceEq(il.namePtr, il.nameLen, lhs.namePtr, lhs.nameLen)) return false;
    }
  }

  setPtrSlot(ivPtrOut, 0, lhs.namePtr);
  ivLenOut[0] = lhs.nameLen;
  return true;
}

function parEnvAddMod(env: ParLocalEnv, ptr: usize, len: i32): void {
  if (ptr == 0 || len <= 0) return;
  for (let i: i32 = 0; i < env.modCnt; i++) {
    if (sliceEq(getPtrSlot(env.modNames, i), env.modLens[i], ptr, len)) return;
  }
  if (env.modCnt < 32) {
    setPtrSlot(env.modNames, env.modCnt, ptr);
    env.modLens[env.modCnt] = len;
    env.modCnt += 1;
  }
}

function parEnvIsMod(env: ParLocalEnv, ptr: usize, len: i32): bool {
  for (let i: i32 = 0; i < env.modCnt; i++) {
    if (sliceEq(getPtrSlot(env.modNames, i), env.modLens[i], ptr, len)) return true;
  }
  return false;
}

function parEnvFindLet(env: ParLocalEnv, ptr: usize, len: i32): usize {
  for (let i: i32 = 0; i < env.letCnt; i++) {
    if (sliceEq(getPtrSlot(env.letNames, i), env.letLens[i], ptr, len)) return getPtrSlot(env.letExprs, i);
  }
  return 0;
}

function collectLoopEnv(nodePtr: usize, env: ParLocalEnv): void {
  if (nodePtr == 0) return;
  let n: AstNode = nodePtr as AstNode;
  let k: i32 = n.kind;
  if (k == NK_LET) {
    if (n.nameLen > 0 && n.right != 0 && env.letCnt < 32) {
      setPtrSlot(env.letNames, env.letCnt, n.namePtr);
      env.letLens[env.letCnt] = n.nameLen;
      setPtrSlot(env.letExprs, env.letCnt, n.right);
      env.letCnt += 1;
    }
    collectLoopEnv(n.right, env);
    return;
  }
  if (k == NK_ASSIGN && n.left != 0) {
    let lhs: AstNode = n.left as AstNode;
    if (lhs.kind == NK_IDENT) {
      parEnvAddMod(env, lhs.namePtr, lhs.nameLen);
    }
  }
  if (k == NK_BLOCK) {
    let c: usize = n.firstChild;
    while (c != 0) {
      collectLoopEnv(c, env);
      c = (c as AstNode).next;
    }
    return;
  }
  if (n.left != 0) collectLoopEnv(n.left, env);
  if (n.right != 0) collectLoopEnv(n.right, env);
  if (n.extra != 0) collectLoopEnv(n.extra, env);
  if (k == NK_FOR && n.firstChild != 0) collectLoopEnv(n.firstChild, env);
}

function exprMentionsLoopVar(exprPtr: usize, ivPtr: usize, ivLen: i32, env: ParLocalEnv, depth: i32): bool {
  if (exprPtr == 0 || depth > 8) return false;
  let n: AstNode = exprPtr as AstNode;
  if (n.kind == NK_IDENT) {
    if (sliceEq(n.namePtr, n.nameLen, ivPtr, ivLen)) return true;
    if (parEnvIsMod(env, n.namePtr, n.nameLen)) return true;
    let le: usize = parEnvFindLet(env, n.namePtr, n.nameLen);
    if (le != 0) return exprMentionsLoopVar(le, ivPtr, ivLen, env, depth + 1);
    return false;
  }
  if (n.kind == NK_BLOCK || n.kind == NK_CALL) {
    let c: usize = n.firstChild;
    while (c != 0) {
      if (exprMentionsLoopVar(c, ivPtr, ivLen, env, depth + 1)) return true;
      c = (c as AstNode).next;
    }
  }
  if (n.left != 0 && exprMentionsLoopVar(n.left, ivPtr, ivLen, env, depth + 1)) return true;
  if (n.right != 0 && exprMentionsLoopVar(n.right, ivPtr, ivLen, env, depth + 1)) return true;
  if (n.extra != 0 && exprMentionsLoopVar(n.extra, ivPtr, ivLen, env, depth + 1)) return true;
  return false;
}

function evalLinearIndex(
  exprPtr: usize,
  ivPtr: usize,
  ivLen: i32,
  env: ParLocalEnv,
  okPtr: usize,
  depth: i32,
  outPtr: usize
): void {
  let res: ParLinearRes = outPtr as ParLinearRes;
  res.valid = 0;
  res.hasIndVar = 0;
  res.stride = 0;
  res.offset = 0;
  res.symPtr = 0;
  res.symLen = 0;
  if (exprPtr == 0 || depth > 8) return;

  let n: AstNode = exprPtr as AstNode;
  if (n.kind == NK_INT || n.kind == NK_BOOL) {
    res.valid = 1;
    res.offset = n.intVal;
    return;
  }
  if (n.kind == NK_CAST) {
    evalLinearIndex(n.left, ivPtr, ivLen, env, okPtr, depth + 1, outPtr);
    return;
  }
  if (n.kind == NK_IDENT) {
    if (sliceEq(n.namePtr, n.nameLen, ivPtr, ivLen)) {
      res.valid = 1;
      res.hasIndVar = 1;
      res.stride = 1;
      return;
    }
    if (!parEnvIsMod(env, n.namePtr, n.nameLen)) {
      let le: usize = parEnvFindLet(env, n.namePtr, n.nameLen);
      if (le != 0) {
        evalLinearIndex(le, ivPtr, ivLen, env, okPtr, depth + 1, outPtr);
        return;
      }
      res.valid = 1;
      res.symPtr = n.namePtr;
      res.symLen = n.nameLen;
      return;
    }
    return;
  }
  if (n.kind == NK_UNARY && n.op == TK_MINUS && n.left != 0) {
    evalLinearIndex(n.left, ivPtr, ivLen, env, okPtr, depth + 1, outPtr);
    if (res.valid != 0 && res.symPtr == 0) {
      res.stride = -res.stride;
      res.offset = -res.offset;
    } else if (res.valid != 0 && res.hasIndVar == 0) {
      res.symPtr = 0;
      res.symLen = 0;
    } else {
      res.valid = 0;
    }
    return;
  }
  if (n.kind == NK_BINARY && n.left != 0 && n.right != 0) {
    let lp: usize = alloc(sizeof(ParLinearRes));
    let rp: usize = alloc(sizeof(ParLinearRes));
    evalLinearIndex(n.left, ivPtr, ivLen, env, okPtr, depth + 1, lp);
    evalLinearIndex(n.right, ivPtr, ivLen, env, okPtr, depth + 1, rp);
    let l: ParLinearRes = lp as ParLinearRes;
    let r: ParLinearRes = rp as ParLinearRes;

    if (n.op == TK_PLUS && l.valid != 0 && r.valid != 0) {
      if (l.symPtr == 0 || r.symPtr == 0) {
        res.valid = 1;
        res.hasIndVar = 1 if (l.hasIndVar != 0 || r.hasIndVar != 0) else 0;
        res.stride = l.stride + r.stride;
        res.offset = l.offset + r.offset;
        if (l.symPtr != 0) { res.symPtr = l.symPtr; res.symLen = l.symLen; }
        else if (r.symPtr != 0) { res.symPtr = r.symPtr; res.symLen = r.symLen; }
        return;
      }
    } else if (n.op == TK_MINUS && l.valid != 0 && r.valid != 0 && r.symPtr == 0) {
      res.valid = 1;
      res.hasIndVar = 1 if (l.hasIndVar != 0 || r.hasIndVar != 0) else 0;
      res.stride = l.stride - r.stride;
      res.offset = l.offset - r.offset;
      res.symPtr = l.symPtr;
      res.symLen = l.symLen;
      return;
    } else if (n.op == TK_STAR && l.valid != 0 && r.valid != 0) {
      if (l.hasIndVar == 0 && l.symPtr == 0 && r.symPtr == 0) {
        res.valid = 1;
        res.hasIndVar = r.hasIndVar;
        res.stride = l.offset * r.stride;
        res.offset = l.offset * r.offset;
        return;
      }
      if (r.hasIndVar == 0 && r.symPtr == 0 && l.symPtr == 0) {
        res.valid = 1;
        res.hasIndVar = l.hasIndVar;
        res.stride = r.offset * l.stride;
        res.offset = r.offset * l.offset;
        return;
      }
    }
  }

  if (!exprMentionsLoopVar(exprPtr, ivPtr, ivLen, env, 0)) {
    res.valid = 1;
    res.hasIndVar = 0;
    res.stride = 0;
    res.offset = 0;
  }
}

function reasonerTestLinearOverlap(k1: i32, k2: i32): bool {
  // Var 0 = i1, Var 1 = i2, Var 2 = idx1, Var 3 = idx2
  // Test i1 < i2 (i1 - i2 <= -1) with idx1 = i1 + k1, idx2 = i2 + k2, idx1 == idx2
  let r1: usize = reasonerNew(1, 4, 1);
  reasonerAddDiff(r1, 2, 0, k1);
  reasonerAddDiff(r1, 0, 2, -k1);
  reasonerAddDiff(r1, 3, 1, k2);
  reasonerAddDiff(r1, 1, 3, -k2);
  reasonerAddDiff(r1, 2, 3, 0);
  reasonerAddDiff(r1, 3, 2, 0);
  reasonerAddDiff(r1, 0, 1, -1);
  if (reasonerCheckConsistent(r1)) return true;

  // Test i1 > i2 (i2 - i1 <= -1)
  let r2: usize = reasonerNew(1, 4, 1);
  reasonerAddDiff(r2, 2, 0, k1);
  reasonerAddDiff(r2, 0, 2, -k1);
  reasonerAddDiff(r2, 3, 1, k2);
  reasonerAddDiff(r2, 1, 3, -k2);
  reasonerAddDiff(r2, 2, 3, 0);
  reasonerAddDiff(r2, 3, 2, 0);
  reasonerAddDiff(r2, 1, 0, -1);
  return reasonerCheckConsistent(r2);
}

function reasonerProveOffsetInStride(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  acc: ParIdxAccess,
  strideAbs: i32
): bool {
  if (strideAbs <= 1) return acc.offset == 0 && acc.symPtr == 0;
  // Var 0 = k, Var 1 = stride
  let rLow: usize = reasonerNew(1, 2, 1);
  let rHigh: usize = reasonerNew(1, 2, 1);
  reasonerAddLower(rHigh, 1, strideAbs);
  reasonerAddUpper(rHigh, 1, strideAbs);

  if (acc.symPtr == 0) {
    reasonerAddLower(rLow, 0, acc.offset);
    reasonerAddUpper(rLow, 0, acc.offset);
    reasonerAddLower(rHigh, 0, acc.offset);
    reasonerAddUpper(rHigh, 0, acc.offset);
  } else {
    let vi: i32 = findReqVar(namesPtr, lensPtr, cntPtr, acc.symPtr, acc.symLen);
    if (vi < 0 || !octClose(octPtr)) return false;
    let rawLo: i32 = octGet(octPtr, vi * 2, vi * 2 + 1);
    let hi: i32 = octUpperBound(octPtr, vi);
    if (rawLo < OCT_INF / 2) {
      let lo: i32 = -parFloorDiv2(rawLo);
      reasonerAddLower(rLow, 0, lo + acc.offset);
      reasonerAddLower(rHigh, 0, lo + acc.offset);
    }
    if (hi < OCT_INF / 2) {
      reasonerAddUpper(rLow, 0, hi + acc.offset);
      reasonerAddUpper(rHigh, 0, hi + acc.offset);
    }
  }

  // Test if k < 0 is consistent
  reasonerAddUpper(rLow, 0, -1);
  if (reasonerCheckConsistent(rLow)) return false;

  // Test if k >= stride (stride - k <= 0) is consistent
  reasonerAddDiff(rHigh, 1, 0, 0);
  if (reasonerCheckConsistent(rHigh)) return false;

  return true;
}

function recordLoopAccess(
  accBuf: usize,
  accCntPtr: ptr<i32>,
  nodePtr: usize,
  stmtPtr: usize,
  isWrite: i32,
  ivPtr: usize,
  ivLen: i32,
  env: ParLocalEnv,
  okPtr: usize
): void {
  let cnt: i32 = accCntPtr[0];
  if (cnt >= 64) return;
  let idxNode: AstNode = nodePtr as AstNode;
  let lrPtr: usize = alloc(sizeof(ParLinearRes));
  evalLinearIndex(idxNode.right, ivPtr, ivLen, env, okPtr, 0, lrPtr);
  let lr: ParLinearRes = lrPtr as ParLinearRes;

  let a: ParIdxAccess = (accBuf + ((cnt * sizeof(ParIdxAccess)) as usize)) as ParIdxAccess;
  a.nodePtr = nodePtr;
  a.stmtPtr = stmtPtr;
  a.basePtr = idxNode.left;
  a.idxExpr = idxNode.right;
  a.isWrite = isWrite;
  a.isLinear = lr.valid;
  a.hasIndVar = lr.hasIndVar;
  a.stride = lr.stride;
  a.offset = lr.offset;
  a.symPtr = lr.symPtr;
  a.symLen = lr.symLen;
  accCntPtr[0] = cnt + 1;
}

function collectLoopExprAccesses(
  exprPtr: usize,
  stmtPtr: usize,
  accBuf: usize,
  accCntPtr: ptr<i32>,
  ivPtr: usize,
  ivLen: i32,
  env: ParLocalEnv,
  okPtr: usize
): void {
  if (exprPtr == 0) return;
  let n: AstNode = exprPtr as AstNode;
  let k: i32 = n.kind;
  if (k == NK_ASSIGN && n.left != 0) {
    let lhs: AstNode = n.left as AstNode;
    if (lhs.kind == NK_INDEX) {
      recordLoopAccess(accBuf, accCntPtr, n.left, stmtPtr if stmtPtr != 0 else exprPtr, 1, ivPtr, ivLen, env, okPtr);
      collectLoopExprAccesses(lhs.left, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
      collectLoopExprAccesses(lhs.right, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    } else {
      collectLoopExprAccesses(n.left, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    }
    collectLoopExprAccesses(n.right, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    return;
  }
  if (k == NK_INDEX) {
    recordLoopAccess(accBuf, accCntPtr, exprPtr, stmtPtr if stmtPtr != 0 else exprPtr, 0, ivPtr, ivLen, env, okPtr);
    collectLoopExprAccesses(n.left, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    collectLoopExprAccesses(n.right, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    return;
  }
  if (k == NK_CALL || k == NK_ARRAY_LIT || k == NK_RECORD_LIT) {
    let c: usize = n.firstChild;
    while (c != 0) {
      collectLoopExprAccesses(c, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
      c = (c as AstNode).next;
    }
  }
  if (n.left != 0) collectLoopExprAccesses(n.left, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
  if (n.right != 0) collectLoopExprAccesses(n.right, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
  if (n.extra != 0) collectLoopExprAccesses(n.extra, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
}

function collectLoopStmtAccesses(
  stmtPtr: usize,
  accBuf: usize,
  accCntPtr: ptr<i32>,
  ivPtr: usize,
  ivLen: i32,
  env: ParLocalEnv,
  okPtr: usize
): void {
  if (stmtPtr == 0) return;
  let s: AstNode = stmtPtr as AstNode;
  let k: i32 = s.kind;
  if (k == NK_BLOCK) {
    let c: usize = s.firstChild;
    while (c != 0) {
      collectLoopStmtAccesses(c, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
      c = (c as AstNode).next;
    }
    return;
  }
  if (k == NK_EXPR_STMT) {
    collectLoopExprAccesses(s.left, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    return;
  }
  if (k == NK_LET || k == NK_RETURN) {
    collectLoopExprAccesses(s.left, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    collectLoopExprAccesses(s.right, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    return;
  }
  if (k == NK_IF) {
    collectLoopExprAccesses(s.left, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    collectLoopStmtAccesses(s.right, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    collectLoopStmtAccesses(s.extra, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    return;
  }
  if (k == NK_WHILE) {
    collectLoopExprAccesses(s.left, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    collectLoopStmtAccesses(s.right, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    return;
  }
  if (k == NK_FOR) {
    collectLoopStmtAccesses(s.extra, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    collectLoopExprAccesses(s.left, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    collectLoopExprAccesses(s.right, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    collectLoopStmtAccesses(s.firstChild, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
    return;
  }
  collectLoopExprAccesses(stmtPtr, stmtPtr, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);
}

function accessesCanOverlap(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  w: ParIdxAccess,
  o: ParIdxAccess,
  hasLoopLo: bool,
  loopLo: i32
): bool {
  if (w.isLinear == 0 || o.isLinear == 0) return true;
  if (w.hasIndVar == 0) return true;
  if (o.hasIndVar == 0) {
    if (o.symPtr == 0 && hasLoopLo && w.stride > 0) {
      // Check if w.stride * i1 + w.offset == o.offset is possible for i1 >= loopLo
      let diff: i32 = o.offset - w.offset;
      if ((diff % w.stride) != 0) return false;
      let hitI: i32 = diff / w.stride;
      let r: usize = reasonerNew(1, 2, 1);
      reasonerAddLower(r, 0, loopLo);
      reasonerAddLower(r, 0, hitI);
      reasonerAddUpper(r, 0, hitI);
      return reasonerCheckConsistent(r);
    }
    return true;
  }

  let s1: i32 = w.stride;
  let s2: i32 = o.stride;
  if (s1 == 0 || s2 == 0) return true;
  if (s1 != s2) return true;

  let strideAbs: i32 = s1 if s1 >= 0 else -s1;
  if (strideAbs == 1) {
    if (w.symPtr != 0 || o.symPtr != 0) {
      if (w.symPtr != 0 && o.symPtr != 0 && sliceEq(w.symPtr, w.symLen, o.symPtr, o.symLen)) {
        return reasonerTestLinearOverlap(w.offset, o.offset);
      }
      return true;
    }
    return reasonerTestLinearOverlap(w.offset, o.offset);
  }

  // Strided access: i * stride + k
  let wInRange: bool = reasonerProveOffsetInStride(octPtr, namesPtr, lensPtr, cntPtr, w, strideAbs);
  let oInRange: bool = reasonerProveOffsetInStride(octPtr, namesPtr, lensPtr, cntPtr, o, strideAbs);
  if (wInRange && oInRange) {
    // Both offsets proven in [0, strideAbs): i1*stride + k1 == i2*stride + k2 => i1 == i2
    return reasonerTestLinearOverlap(0, 0);
  }

  if (w.symPtr == 0 && o.symPtr == 0) {
    let diff: i32 = o.offset - w.offset;
    if ((diff % s1) == 0) {
      let q: i32 = diff / s1;
      return reasonerTestLinearOverlap(0, q);
    }
    return false;
  }
  return true;
}

@unsafe
function verifyParallelForLoop(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  forPtr: usize,
  okPtr: usize
): i32 {
  let forNode: AstNode = forPtr as AstNode;
  let ivPtrOut: ptr<usize> = alloc(8) as ptr<usize>;
  let ivLenOut: ptr<i32> = alloc(8) as ptr<i32>;
  if (!extractForInductionVar(forNode, okPtr, ivPtrOut, ivLenOut)) return 0;
  let ivPtr: usize = getPtrSlot(ivPtrOut, 0);
  let ivLen: i32 = ivLenOut[0];

  let hasLoopLo: bool = false;
  let loopLo: i32 = 0;
  if (forNode.extra != 0) {
    let initPtr: usize = unwrapInitAssign(forNode.extra);
    let initNode: AstNode = initPtr as AstNode;
    if ((initNode.kind == NK_LET || initNode.kind == NK_ASSIGN) && initNode.right != 0) {
      let lv: i32 = evalIntLit(initNode.right, okPtr);
      if (load<i32>(okPtr) != 0) {
        hasLoopLo = true;
        loopLo = lv;
      }
    }
  }

  let envPtr: usize = alloc(sizeof(ParLocalEnv));
  let env: ParLocalEnv = envPtr as ParLocalEnv;
  env.letNames = alloc(32 * 8) as ptr<usize>;
  env.letLens = alloc(32 * 4) as ptr<i32>;
  env.letExprs = alloc(32 * 8) as ptr<usize>;
  env.letCnt = 0;
  env.modNames = alloc(32 * 8) as ptr<usize>;
  env.modLens = alloc(32 * 4) as ptr<i32>;
  env.modCnt = 0;
  collectLoopEnv(forNode.firstChild, env);

  let accBuf: usize = alloc(64 * sizeof(ParIdxAccess));
  let accCntPtr: ptr<i32> = alloc(8) as ptr<i32>;
  accCntPtr[0] = 0;
  collectLoopStmtAccesses(forNode.firstChild, accBuf, accCntPtr, ivPtr, ivLen, env, okPtr);

  let cnt: i32 = accCntPtr[0];
  let races: i32 = 0;
  for (let i: i32 = 0; i < cnt; i++) {
    let w: ParIdxAccess = (accBuf + ((i * sizeof(ParIdxAccess)) as usize)) as ParIdxAccess;
    if (w.isWrite == 0) continue;

    // Reject writes to an invariant index inside a @parallel loop
    if (w.isLinear != 0 && w.hasIndVar == 0) {
      checkError(w.stmtPtr as AstNode);
      races += 1;
      continue;
    }

    if (w.isLinear != 0 && w.hasIndVar != 0) {
      let flagged: bool = false;
      for (let j: i32 = 0; j < cnt; j++) {
        let o: ParIdxAccess = (accBuf + ((j * sizeof(ParIdxAccess)) as usize)) as ParIdxAccess;
        if (o.nodePtr == w.nodePtr) continue;
        if (!sameArrayBase(w.basePtr, o.basePtr)) continue;
        if (accessesCanOverlap(octPtr, namesPtr, lensPtr, cntPtr, w, o, hasLoopLo, loopLo)) {
          checkError(w.stmtPtr as AstNode);
          races += 1;
          flagged = true;
          break;
        }
      }
      if (flagged) continue;
    }
  }
  return races;
}

@unsafe
function verifyParallelStmt(
  octPtr: usize,
  namesPtr: ptr<usize>,
  lensPtr: ptr<i32>,
  cntPtr: ptr<i32>,
  stmtPtr: usize,
  okPtr: usize
): i32 {
  if (stmtPtr == 0) return 0;
  let s: AstNode = stmtPtr as AstNode;
  let k: i32 = s.kind;
  let races: i32 = 0;

  if (k == NK_BLOCK) {
    let c: usize = s.firstChild;
    while (c != 0) {
      races += verifyParallelStmt(octPtr, namesPtr, lensPtr, cntPtr, c, okPtr);
      c = (c as AstNode).next;
    }
    return races;
  }

  if (k == NK_LET) {
    let oldIdx: i32 = findReqVar(namesPtr, lensPtr, cntPtr, s.namePtr, s.nameLen);
    if (oldIdx >= 0) octForgetVar(octPtr, oldIdx);
    if (s.right != 0) {
      checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, s.right, okPtr);
      let cVal: i32 = evalIntLit(s.right, okPtr);
      if (load<i32>(okPtr) != 0) {
        let vx: i32 = internReqVar(namesPtr, lensPtr, cntPtr, s.namePtr, s.nameLen);
        if (vx >= 0) {
          octAddUpper(octPtr, vx, cVal);
          octAddLower(octPtr, vx, cVal);
        }
      }
    }
    return 0;
  }

  if (k == NK_EXPR_STMT && s.left != 0) {
    let e: AstNode = s.left as AstNode;
    if (e.kind == NK_CALL && e.left != 0 && e.firstChild != 0) {
      let callee: AstNode = e.left as AstNode;
      if (
        callee.kind == NK_IDENT &&
        (sliceEq(callee.namePtr, callee.nameLen, "require" as usize, 7) ||
          sliceEq(callee.namePtr, callee.nameLen, "__require" as usize, 9))
      ) {
        addRelExprToOct(octPtr, namesPtr, lensPtr, cntPtr, 0, e.firstChild, okPtr, false);
        return 0;
      }
    }
    invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.left);
    return 0;
  }

  if (k == NK_RETURN) {
    if (s.left != 0) checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, s.left, okPtr);
    return 0;
  }

  if (k == NK_IF && s.left != 0) {
    checkOctExprSafety(octPtr, namesPtr, lensPtr, cntPtr, s.left, okPtr);
    if (s.right != 0) {
      let thenOct: usize = cloneOctagon(octPtr);
      addRelExprToOct(thenOct, namesPtr, lensPtr, cntPtr, 0, s.left, okPtr, false);
      if (octClose(thenOct)) {
        races += verifyParallelStmt(thenOct, namesPtr, lensPtr, cntPtr, s.right, okPtr);
      }
    }
    if (s.extra != 0) {
      let elseOct: usize = cloneOctagon(octPtr);
      addRelExprToOct(elseOct, namesPtr, lensPtr, cntPtr, 0, s.left, okPtr, true);
      if (octClose(elseOct)) {
        races += verifyParallelStmt(elseOct, namesPtr, lensPtr, cntPtr, s.extra, okPtr);
      }
    }
    invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.right);
    invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.extra);
    return races;
  }

  if (k == NK_WHILE) {
    invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.right);
    return verifyParallelStmt(octPtr, namesPtr, lensPtr, cntPtr, s.right, okPtr);
  }

  if (k == NK_FOR) {
    races += verifyParallelForLoop(octPtr, namesPtr, lensPtr, cntPtr, stmtPtr, okPtr);
    invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.extra);
    invalidateAssignedInOct(octPtr, namesPtr, lensPtr, cntPtr, s.firstChild);
    races += verifyParallelStmt(octPtr, namesPtr, lensPtr, cntPtr, s.firstChild, okPtr);
    return races;
  }

  return 0;
}

export function verifyParallelDisjointness(progPtr: usize): i32 {
  if (progPtr == 0) return 0;
  let okPtr: usize = alloc(8);
  let totalRaces: i32 = 0;

  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.right != 0 && hasParallelAnnotation(d)) {
      let fnOct: usize = octNew(32);
      let namesPtr: ptr<usize> = alloc(32 * 8) as ptr<usize>;
      let lensPtr: ptr<i32> = alloc(32 * 4) as ptr<i32>;
      let cntPtr: ptr<i32> = alloc(8) as ptr<i32>;
      cntPtr[0] = 0;

      let annPtr: usize = d.typeNode;
      while (annPtr != 0) {
        let ann: AstNode = annPtr as AstNode;
        if (ann.kind == NK_ANNOTATION && sliceEq(ann.namePtr, ann.nameLen, "require" as usize, 7) && ann.left != 0) {
          addRelExprToOct(fnOct, namesPtr, lensPtr, cntPtr, 0, ann.left, okPtr, false);
        }
        annPtr = ann.next;
      }

      totalRaces += verifyParallelStmt(fnOct, namesPtr, lensPtr, cntPtr, d.right, okPtr);
    }
    cur = d.next;
  }
  return totalRaces;
}

function hasRtosNoAllocAnnotation(fnNode: AstNode): bool {
  let annPtr: usize = fnNode.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = annPtr as AstNode;
    if (
      ann.kind == NK_ANNOTATION &&
      (sliceEq(ann.namePtr, ann.nameLen, "isr_safe" as usize, 8) ||
        sliceEq(ann.namePtr, ann.nameLen, "no_alloc" as usize, 8))
    ) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

function findProgramFnByName(progPtr: usize, namePtr: usize, nameLen: i32): usize {
  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && sliceEq(d.namePtr, d.nameLen, namePtr, nameLen)) return cur;
    cur = d.next;
  }
  return 0;
}

function scanRtosNodeForAlloc(progPtr: usize, nodePtr: usize, depth: i32): i32 {
  if (nodePtr == 0 || depth > 16) return 0;
  let n: AstNode = nodePtr as AstNode;
  let violations: i32 = 0;

  if (n.kind == NK_CALL && n.left != 0) {
    let callee: AstNode = n.left as AstNode;
    if (callee.kind == NK_IDENT) {
      if (sliceEq(callee.namePtr, callee.nameLen, "alloc" as usize, 5)) {
        checkError(n);
        violations += 1;
      } else if (n.resolvedIdx == -5) {
        checkError(n);
        violations += 1;
      } else if (callee.nameLen > 0) {
        let tgtFn: usize = findProgramFnByName(progPtr, callee.namePtr, callee.nameLen);
        if (tgtFn != 0) {
          let tf: AstNode = tgtFn as AstNode;
          if ((tf.op & 2) == 0 && tf.right != 0) {
            violations += scanRtosNodeForAlloc(progPtr, tf.right, depth + 1);
          }
        }
      }
    } else if (callee.kind == NK_MEMBER && callee.left != 0) {
      let lhs: AstNode = callee.left as AstNode;
      if (
        lhs.kind == NK_IDENT &&
        sliceEq(lhs.namePtr, lhs.nameLen, "memory" as usize, 6) &&
        sliceEq(callee.namePtr, callee.nameLen, "grow" as usize, 4)
      ) {
        checkError(n);
        violations += 1;
      }
    }
  }

  if (n.left != 0) violations += scanRtosNodeForAlloc(progPtr, n.left, depth);
  if (n.right != 0) violations += scanRtosNodeForAlloc(progPtr, n.right, depth);
  if (n.extra != 0) violations += scanRtosNodeForAlloc(progPtr, n.extra, depth);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    violations += scanRtosNodeForAlloc(progPtr, ch, depth);
    ch = (ch as AstNode).next;
  }
  return violations;
}

export function verifyRtosConstraints(progPtr: usize): i32 {
  if (progPtr == 0) return 0;
  let totalViolations: i32 = 0;
  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.right != 0 && hasRtosNoAllocAnnotation(d)) {
      totalViolations += scanRtosNodeForAlloc(progPtr, d.right, 0);
    }
    cur = d.next;
  }
  return totalViolations;
}

function hasUserPtrAnnotation(d: AstNode): bool {
  let annPtr: usize = d.typeNode;
  while (annPtr != 0) {
    let ann: AstNode = annPtr as AstNode;
    if (ann.kind == NK_ANNOTATION && ann.nameLen == 8 && sliceEq(ann.namePtr, ann.nameLen, "user_ptr" as ptr<u8> as usize, 8)) {
      return true;
    }
    annPtr = ann.next;
  }
  return false;
}

function scanUserPtrViolations(nodePtr: usize): i32 {
  if (nodePtr == 0) return 0;
  let n: AstNode = nodePtr as AstNode;
  let v: i32 = 0;
  if (n.kind == NK_CALL && n.left != 0) {
    let callee: AstNode = n.left as AstNode;
    if (callee.kind == NK_IDENT) {
      if (
        (callee.nameLen == 4 && sliceEq(callee.namePtr, callee.nameLen, "load" as ptr<u8> as usize, 4)) ||
        (callee.nameLen == 5 && sliceEq(callee.namePtr, callee.nameLen, "store" as ptr<u8> as usize, 5))
      ) {
        v += 1;
      }
    }
  }
  v += scanUserPtrViolations(n.left);
  v += scanUserPtrViolations(n.right);
  v += scanUserPtrViolations(n.extra);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    v += scanUserPtrViolations(ch);
    ch = (ch as AstNode).next;
  }
  return v;
}

export function verifyUserPtrSafety(progPtr: usize): i32 {
  if (progPtr == 0) return 0;
  let totalViolations: i32 = 0;
  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.right != 0 && hasUserPtrAnnotation(d)) {
      totalViolations += scanUserPtrViolations(d.right);
    }
    cur = d.next;
  }
  return totalViolations;
}

function scanNodeMaxCalleeStack(
  progPtr: usize,
  nodePtr: usize,
  depth: i32,
  visitedBuf: usize
): i32 {
  if (nodePtr == 0 || depth > 16) return 0;
  let n: AstNode = nodePtr as AstNode;
  let mx: i32 = 0;

  if (n.kind == NK_CALL && n.left != 0) {
    let callee: AstNode = n.left as AstNode;
    if (callee.kind == NK_IDENT && callee.nameLen > 0) {
      let tgtFn: usize = findProgramFnByName(progPtr, callee.namePtr, callee.nameLen);
      if (tgtFn != 0) {
        let cs: i32 = computeFnMaxStack(progPtr, tgtFn, depth, visitedBuf);
        if (cs > mx) mx = cs;
      }
    }
  }

  if (n.left != 0) {
    let lm: i32 = scanNodeMaxCalleeStack(progPtr, n.left, depth, visitedBuf);
    if (lm > mx) mx = lm;
  }
  if (n.right != 0) {
    let rm: i32 = scanNodeMaxCalleeStack(progPtr, n.right, depth, visitedBuf);
    if (rm > mx) mx = rm;
  }
  if (n.extra != 0) {
    let em: i32 = scanNodeMaxCalleeStack(progPtr, n.extra, depth, visitedBuf);
    if (em > mx) mx = em;
  }
  let ch: usize = n.firstChild;
  while (ch != 0) {
    let cm: i32 = scanNodeMaxCalleeStack(progPtr, ch, depth, visitedBuf);
    if (cm > mx) mx = cm;
    ch = (ch as AstNode).next;
  }
  return mx;
}

@unsafe
function computeFnMaxStack(
  progPtr: usize,
  fnPtr: usize,
  depth: i32,
  visitedBuf: usize
): i32 {
  if (fnPtr == 0 || depth > 16) return 0;
  for (let i: i32 = 0; i < depth; i++) {
    if ((load<i64>(visitedBuf + ((i * 8) as usize)) as usize) == fnPtr) return 0;
  }
  let fnNode: AstNode = fnPtr as AstNode;
  if (fnNode.kind != NK_FN || (fnNode.op & 2) != 0) return 0;
  store<i64>(visitedBuf + ((depth * 8) as usize), fnPtr as i64);

  let selfBytes: i32 = (fnNode.intVal + 4) * 4;
  let maxCallee: i32 = 0;
  if (fnNode.right != 0) {
    maxCallee = scanNodeMaxCalleeStack(progPtr, fnNode.right, depth + 1, visitedBuf);
  }
  return selfBytes + maxCallee;
}

function scanNodeForPinConflicts(nodePtr: usize, maskPtr: ptr<i32>): i32 {
  if (nodePtr == 0) return 0;
  let n: AstNode = nodePtr as AstNode;
  let violations: i32 = 0;

  if (n.kind == NK_CALL && n.left != 0 && n.firstChild != 0) {
    let callee: AstNode = n.left as AstNode;
    if (callee.kind == NK_IDENT && sliceEq(callee.namePtr, callee.nameLen, "pinClaim" as usize, 8)) {
      let arg0: AstNode = n.firstChild as AstNode;
      if (arg0.next != 0) {
        let arg1: AstNode = arg0.next as AstNode;
        if (arg1.kind == NK_INT) {
          let pin: i32 = arg1.intVal;
          if (pin >= 0 && pin < 32) {
            let bit: i32 = 1 << pin;
            let curMask: i32 = maskPtr[0];
            if ((curMask & bit) != 0) {
              checkError(n);
              violations += 1;
            } else {
              maskPtr[0] = curMask | bit;
            }
          }
        }
      }
    }
  }

  if (n.left != 0) violations += scanNodeForPinConflicts(n.left, maskPtr);
  if (n.right != 0) violations += scanNodeForPinConflicts(n.right, maskPtr);
  if (n.extra != 0) violations += scanNodeForPinConflicts(n.extra, maskPtr);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    violations += scanNodeForPinConflicts(ch, maskPtr);
    ch = (ch as AstNode).next;
  }
  return violations;
}

export function verifyStaticStackAndPins(progPtr: usize, maxStackBytes: i32): i32 {
  if (progPtr == 0) return 0;
  let violations: i32 = 0;
  let visitedBuf: usize = alloc(20 * 8);
  let maskPtr: ptr<i32> = alloc(8) as ptr<i32>;

  let cur: usize = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d: AstNode = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      let stackBytes: i32 = computeFnMaxStack(progPtr, cur, 0, visitedBuf);
      if (stackBytes > maxStackBytes) {
        checkError(d);
        violations += 1;
      }
      if (d.right != 0) {
        maskPtr[0] = 0;
        violations += scanNodeForPinConflicts(d.right, maskPtr);
      }
    }
    cur = d.next;
  }
  return violations;
}
