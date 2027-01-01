// SPDX-License-Identifier: AGPL-3.0-or-later
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  NodeKind,
  appendChild,
  makeIdent,
  makeIdentView,
  makeInt,
  makeLet,
  makeLetView,
  makeType,
  newNode,
} from "../ir/ast";
import { copyAstNodeScalars } from "../ir/clone";
import {
  TK_ANDAND,
  TK_BANG,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_IN,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";
import { EnumVariantInfo, countFnsByName, evalComptimeExpr, findDeclByKindAndName, findFnByName, findMethodFnByName, findTypeDeclByName, joinMethodName } from "./decls";
import {} from "./exprs";

function writeElabTempDigits(buf: usize, startPos: i32, id: i32): String {
  let pos = startPos;
  let n = id;
  if (n == 0) {
    unsafe { (buf as u8*)[pos] = '0' as u8; }
    pos += 1;
  } else {
    let rev = alloc(12);
    let rc = 0;
    while (n > 0) {
      unsafe { (rev as u8*)[rc] = ('0' + (n % 10)) as u8; }
      rc += 1;
      n = n / 10;
    }
    while (rc > 0) {
      rc -= 1;
      unsafe { (buf as u8*)[pos] = (rev as u8*)[rc]; }
      pos += 1;
    }
  }
  unsafe { (buf as u8*)[pos] = 0 as u8;
  return String.fromBytes(buf as u8*, pos as isize); }
}

export function makeElabTempName(prefix0: u8, prefix1: u8, prefix2: u8, id: i32): String {
  let buf = alloc(18);
  unsafe { (buf as u8*)[0] = '_' as u8;
  (buf as u8*)[1] = prefix0;
  (buf as u8*)[2] = prefix1;
  (buf as u8*)[3] = prefix2;
  (buf as u8*)[4] = '_' as u8; }
  return writeElabTempDigits(buf, 5, id);
}

export function makeElabDoubleTempName(prefix0: u8, prefix1: u8, id: i32): String {
  let buf = alloc(16);
  unsafe { (buf as u8*)[0] = '_' as u8;
  (buf as u8*)[1] = '_' as u8;
  (buf as u8*)[2] = prefix0;
  (buf as u8*)[3] = prefix1; }
  return writeElabTempDigits(buf, 4, id);
}

export function makeElabNull(line: i32, col: i32): AstNode {
  return newNode(NodeKind.Null, line, col);
}

export function makeElabIdent(namePtr: usize, nameLen: i32, line: i32, col: i32): AstNode {
  return makeIdent(namePtr, nameLen, line, col);
}

export function makeElabFloat(v: f64, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.Float, line, col);
  n.setFloatVal(v);
  return n;
}

export function makeElabBin(op: i32, l: AstNode?, r: AstNode?, line: i32, col: i32): AstNode {
  let n = newNode(NodeKind.Binary, line, col);
  n.op = op;
  n.left = l;
  n.right = r;
  return n;
}

export function makeElabLet(namePtr: usize, nameLen: i32, typeNode: AstNode?, initExpr: AstNode?, line: i32, col: i32): AstNode {
  let n = makeLet(namePtr, nameLen, initExpr, line, col);
  if (typeNode != null) n.typeNode = typeNode;
  return n;
}

export function makeElabLetView(name: String, typeNode: AstNode?, initExpr: AstNode?, line: i32, col: i32): AstNode {
  return makeElabLet(name.data as usize, name.len as i32, typeNode, initExpr, line, col);
}

export function makeElabPtrTypeNode(innerTypeNode: AstNode?, line: i32, col: i32): AstNode {
  let pt = makeType("ptr" as usize, 3, line, col);
  appendChild(pt, cloneAstSubstIdent(innerTypeNode, 0, 0, 0, 0));
  return pt;
}

export function isElabOptTypeNode(typeNode: AstNode?): bool {
  if (typeNode == null) return false;
  return typeNode.kind == NodeKind.TypeNamed && typeNode.hasName(String.fromCString("opt" as usize));
}

export function unwrapElabOptTypeNode(typeNode: AstNode?): AstNode? {
  let cur = typeNode;
  let steps = 0;
  while (cur != null && steps < 8) {
    let fc = cur.firstChild;
    if (cur.kind == NodeKind.TypeNamed && fc != null && cur.hasName(String.fromCString("opt" as usize))) {
      cur = fc;
      steps += 1;
      continue;
    }
    break;
  }
  return cur;
}

export function isElabFnTypeNode(typeNode: AstNode?): bool {
  if (typeNode == null) return false;
  return typeNode.kind == NodeKind.TypeNamed && typeNode.hasName(String.fromCString("Fn" as usize));
}

export function isElabVoidTypeNode(typeNode: AstNode?): bool {
  if (typeNode == null) return true;
  return typeNode.kind == NodeKind.TypeNamed && typeNode.hasName(String.fromCString("void" as usize));
}

export function isElabF64TypeNode(typeNode: AstNode?): bool {
  if (typeNode == null) return false;
  return typeNode.kind == NodeKind.TypeNamed && typeNode.hasName(String.fromCString("f64" as usize));
}

export function isElabF32TypeNode(typeNode: AstNode?): bool {
  if (typeNode == null) return false;
  return typeNode.kind == NodeKind.TypeNamed && typeNode.hasName(String.fromCString("f32" as usize));
}

export function makeElabFnTypeNode(paramHead: AstNode?, retTyNode: AstNode?, line: i32, col: i32): AstNode {
  let fnTy = makeType("Fn" as usize, 2, line, col);
  let p = paramHead;
  while (p != null) {
    if (p.kind == NodeKind.Param) {
      let pt = cloneAstSubstIdent(p.typeNode, 0, 0, 0, 0) if p.typeNode != null else makeType("i32" as usize, 3, line, col);
      appendChild(fnTy, pt);
    }
    p = p.next;
  }
  if (retTyNode != null) {
    fnTy.right = cloneAstSubstIdent(retTyNode, 0, 0, 0, 0);
  } else {
    fnTy.right = makeType("void" as usize, 4, line, col);
  }
  return fnTy;
}

export function makeElabOptTypeNode(innerTypeNode: AstNode?, line: i32, col: i32): AstNode {
  if (isElabOptTypeNode(innerTypeNode)) {
    let cloned = cloneAstSubstIdent(innerTypeNode, 0, 0, 0, 0);
    if (cloned != null) return cloned;
  }
  let ot = makeType("opt" as usize, 3, line, col);
  appendChild(ot, cloneAstSubstIdent(innerTypeNode, 0, 0, 0, 0));
  return ot;
}

export function unwrapElabPtrOrOptType(typeNode: AstNode?): AstNode? {
  let cur = typeNode;
  let steps = 0;
  while (cur != null && steps < 8) {
    let fc = cur.firstChild;
    if (cur.kind == NodeKind.TypeNamed && fc != null &&
        (cur.hasName(String.fromCString("ptr" as usize)) || cur.hasName(String.fromCString("opt" as usize)))) {
      cur = fc;
      steps += 1;
      continue;
    }
    break;
  }
  return cur;
}

export function makeElabPtrType(isF64: bool, line: i32, col: i32): AstNode {
  let pt = makeType("ptr" as usize, 3, line, col);
  let inner = makeType("f64" as usize if isF64 else "i32" as usize, 3, line, col);
  appendChild(pt, inner);
  return pt;
}

export function isLikelyFloatExpr(expr: AstNode?): bool {
  if (expr == null) return false;
  if (expr.kind == NodeKind.Float) return true;
  let tn = expr.typeNode;
  if (expr.kind == NodeKind.Cast && tn != null) {
    if (tn.hasName(String.fromCString("f64" as usize))) {
      return true;
    }
  }
  if (isLikelyFloatExpr(expr.left)) return true;
  if (isLikelyFloatExpr(expr.right)) return true;
  return false;
}

// Returns 1=sum, 2=count, 3=min, 4=max, 5=any, 6=all, 0=none
export function matchCompReductionKind(name: String): i32 {
  if (name.equals(String.fromCString("sum" as usize))) return 1;
  if (name.equals(String.fromCString("count" as usize))) return 2;
  if (name.equals(String.fromCString("min" as usize))) return 3;
  if (name.equals(String.fromCString("max" as usize))) return 4;
  if (name.equals(String.fromCString("any" as usize))) return 5;
  if (name.equals(String.fromCString("all" as usize))) return 6;
  return 0;
}

export function buildRangeLoopCmp(
  varName: String,
  loExpr: AstNode?,
  hiExpr: AstNode?,
  inclusive: bool,
  condExpr: AstNode?,
  bodyStmt: AstNode?,
  line: i32,
  col: i32
): AstNode {
  let forN = newNode(NodeKind.For, line, col);
  forN.extra = makeLetView(varName, loExpr, line, col);
  let cmpOp = TK_LTE if inclusive else TK_LT;
  forN.left = makeElabBin(cmpOp, makeIdentView(varName, line, col), hiExpr, line, col);
  let sn = newNode(NodeKind.Assign, line, col);
  sn.op = TK_PLUSEQ;
  sn.left = makeIdentView(varName, line, col);
  sn.right = makeInt(1, line, col);
  forN.right = sn;
  if (condExpr != null) {
    let ifN = newNode(NodeKind.If, line, col);
    ifN.left = condExpr;
    ifN.right = bodyStmt;
    let blk = newNode(NodeKind.Block, line, col);
    appendChild(blk, ifN);
    forN.firstChild = blk;
  } else {
    forN.firstChild = bodyStmt;
  }
  return forN;
}

export function buildRangeLoop(
  varName: String,
  loExpr: AstNode?,
  hiExpr: AstNode?,
  condExpr: AstNode?,
  bodyStmt: AstNode?,
  line: i32,
  col: i32
): AstNode {
  return buildRangeLoopCmp(varName, loExpr, hiExpr, false, condExpr, bodyStmt, line, col);
}

export class AstNodeBox {
  node: AstNode?;
}

export class ElabCallArgSlot {
  param: AstNode;
  val: AstNode?;
  filled: bool;
  next: ElabCallArgSlot?;
}

export function buildElabCallArgSlots(firstParam: AstNode?, onlyParamKind: bool): ElabCallArgSlot? {
  let head: ElabCallArgSlot? = null;
  let tail: ElabCallArgSlot? = null;
  let pCur = firstParam;
  while (pCur != null) {
    if (!onlyParamKind || pCur.kind == NodeKind.Param) {
      let s = ElabCallArgSlot { param: pCur, val: null, filled: false, next: null };
      if (tail == null) {
        head = s;
        tail = s;
      } else {
        tail.next = s;
        tail = s;
      }
    }
    pCur = pCur.next;
  }
  return head;
}

export class LambdaBinding {
  varPtr: usize;
  varLen: i32;
  fnPtr: usize;
  fnLen: i32;
  capHead: AstNode?;
  capCount: i32;
  next: LambdaBinding?;
}

class PrefixBinding {
  pfxPtr: usize;
  pfxLen: i32;
  uriPtr: usize;
  uriLen: i32;
  next: PrefixBinding?;
}

export class ElaborationLocal {
  varPtr: usize;
  varLen: i32;
  typeKind: i32; // 0 = i32/other, 1 = f64, 2 = u8*/str, 3 = MsValue, 4 = _Tup_
  arrLen: i32;
  typeNode: AstNode?;
  next: ElaborationLocal?;
}

class CaptureBound {
  namePtr: usize;
  nameLen: i32;
  next: CaptureBound?;
}

function isNameInParams(name: String, paramHead: AstNode?): bool {
  let p = paramHead;
  while (p != null) {
    if (p.hasName(name)) return true;
    p = p.next;
  }
  return false;
}

function isNameInCaptureBound(name: String, boundHead: CaptureBound?): bool {
  let cur = boundHead;
  while (cur != null) {
    if (name.equals(String.new(cur.namePtr, cur.nameLen as isize))) return true;
    cur = cur.next;
  }
  return false;
}

function pushCaptureBound(name: String, head: CaptureBound?): CaptureBound? {
  if (name.isEmpty() || (name.data as usize) == 0) return head;
  let b = CaptureBound {
    namePtr: name.data as usize,
    nameLen: name.len as i32,
    next: head,
  };
  return b;
}

let gElabPrimI32: AstNode? = null;
let gElabPrimI64: AstNode? = null;
let gElabPrimF32: AstNode? = null;
let gElabPrimF64: AstNode? = null;
let gElabPrimBool: AstNode? = null;
let gElabPrimU8Ptr: AstNode? = null;
let gElabPrimString: AstNode? = null;
let gElabPrimUsize: AstNode? = null;

function getElabPrimI32(): AstNode {
  let p = gElabPrimI32;
  if (p != null) return p;
  let n = makeType("i32" as usize, 3, 1, 1);
  gElabPrimI32 = n;
  return n;
}

function getElabPrimI64(): AstNode {
  let p = gElabPrimI64;
  if (p != null) return p;
  let n = makeType("i64" as usize, 3, 1, 1);
  gElabPrimI64 = n;
  return n;
}

function getElabPrimF32(): AstNode {
  let p = gElabPrimF32;
  if (p != null) return p;
  let n = makeType("f32" as usize, 3, 1, 1);
  gElabPrimF32 = n;
  return n;
}

function getElabPrimF64(): AstNode {
  let p = gElabPrimF64;
  if (p != null) return p;
  let n = makeType("f64" as usize, 3, 1, 1);
  gElabPrimF64 = n;
  return n;
}

function getElabPrimBool(): AstNode {
  let p = gElabPrimBool;
  if (p != null) return p;
  let n = makeType("bool" as usize, 4, 1, 1);
  gElabPrimBool = n;
  return n;
}

function getElabPrimU8Ptr(): AstNode {
  let p = gElabPrimU8Ptr;
  if (p != null) return p;
  let n = makeType("ptr" as usize, 3, 1, 1);
  appendChild(n, makeType("u8" as usize, 2, 1, 1));
  gElabPrimU8Ptr = n;
  return n;
}

function getElabPrimString(): AstNode {
  let p = gElabPrimString;
  if (p != null) return p;
  let n = makeType("String" as usize, 6, 1, 1);
  gElabPrimString = n;
  return n;
}

function getElabPrimUsize(): AstNode {
  let p = gElabPrimUsize;
  if (p != null) return p;
  let n = makeType("usize" as usize, 5, 1, 1);
  gElabPrimUsize = n;
  return n;
}

export class Elaborator {
  prog: AstNode;
  curFn: AstNode?;
  compTempCounter: i32;
  withTempCounter: i32;
  matchTempCounter: i32;
  lamHead: LambdaBinding?;
  prefixHead: PrefixBinding?;
  localHead: ElaborationLocal?;
  freeLocalHead: ElaborationLocal?;
  firstEnumVar: EnumVariantInfo?;
  freeHoistHead: AstNode?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.curFn = null;
    this.compTempCounter = 0;
    this.withTempCounter = 0;
    this.matchTempCounter = 0;
    this.lamHead = null;
    this.prefixHead = null;
    this.localHead = null;
    this.freeLocalHead = null;
    this.firstEnumVar = null;
    this.freeHoistHead = null;
  }

  releaseElabLocalsTo(saved: ElaborationLocal?): void {
    let cur = this.localHead;
    while (cur != null && cur != saved) {
      let nxt = cur.next;
      cur.typeNode = null;
      cur.next = this.freeLocalHead;
      this.freeLocalHead = cur;
      cur = nxt;
    }
    this.localHead = saved;
  }

  acquireHoistBlock(line: i32, col: i32): AstNode {
    let head = this.freeHoistHead;
    if (head != null) {
      this.freeHoistHead = head.next;
      head.next = null;
      head.firstChild = null;
      head.line = line;
      head.col = col;
      return head;
    }
    return newNode(NodeKind.Block, line, col);
  }

  releaseHoistBlock(blk: AstNode): void {
    blk.firstChild = null;
    blk.next = this.freeHoistHead;
    this.freeHoistHead = blk;
  }

  freshCompTempId(): i32 {
    let tid = this.compTempCounter;
    this.compTempCounter += 1;
    return tid;
  }

  recordElabPrefix(pfx: String, uri: String): void {
    let p = PrefixBinding {
      pfxPtr: pfx.data as usize,
      pfxLen: pfx.len as i32,
      uriPtr: uri.data as usize,
      uriLen: uri.len as i32,
      next: this.prefixHead,
    };
    this.prefixHead = p;
  }

  resolveElabPrefixUri(pfx: String, loc: String): String {
    let cur = this.prefixHead;
    let locLen = loc.len as i32;
    while (cur != null) {
      if (pfx.equals(String.new(cur.pfxPtr, cur.pfxLen as isize))) {
        let total = cur.uriLen + locLen;
        let buf = alloc(total + 1);
        copyBytes(buf, cur.uriPtr, cur.uriLen as usize);
        copyBytes(buf + (cur.uriLen as usize), loc.data as usize, locLen as usize);
        unsafe { (buf as u8*)[total] = 0 as u8;
        return String.fromBytes(buf as u8*, total as isize); }
      }
      cur = cur.next;
    }
    return String.new(0, 0);
  }

  findElabLam(name: String): LambdaBinding? {
    let cur = this.lamHead;
    while (cur != null) {
      if (name.equals(String.new(cur.varPtr, cur.varLen as isize))) return cur;
      cur = cur.next;
    }
    return null;
  }

  invalidateElabLam(name: String): void {
    let prev: LambdaBinding? = null;
    let cur = this.lamHead;
    while (cur != null) {
      let nxt = cur.next;
      if (name.equals(String.new(cur.varPtr, cur.varLen as isize))) {
        if (prev == null) this.lamHead = nxt;
        else prev.next = nxt;
      } else {
        prev = cur;
      }
      cur = nxt;
    }
  }

  findElabLocal(name: String): ElaborationLocal? {
    let nPtr = name.data as usize;
    let nLen = name.len as i32;
    let cur = this.localHead;
    while (cur != null) {
      if (cur.varLen == nLen && bytesSliceEqual(cur.varPtr, cur.varLen, nPtr, nLen)) return cur;
      cur = cur.next;
    }
    return null;
  }

  findElabLocalType(name: String): i32 {
    let lp = this.findElabLocal(name);
    if (lp != null) return lp.typeKind;
    return -1;
  }

  findElabLocalArrLen(name: String): i32 {
    let lp = this.findElabLocal(name);
    if (lp != null) return lp.arrLen;
    return 0;
  }

  resolveElabLocalCallRetType(name: String): AstNode? {
    let loc = this.findElabLocal(name);
    if (loc != null) {
      let ltn = unwrapElabOptTypeNode(loc.typeNode);
      if (ltn != null && isElabFnTypeNode(ltn)) {
        return ltn.right;
      }
    }
    return null;
  }

  inferElabArrLen(expr: AstNode?): i32 {
    if (expr == null) return 0;
    if (expr.kind == NodeKind.ArrayLit && expr.op == 0) {
      let cnt = 0;
      let c = expr.firstChild;
      while (c != null) { cnt += 1; c = c.next; }
      return cnt;
    }
    if (expr.kind == NodeKind.Ident) {
      return this.findElabLocalArrLen(expr.nameView());
    }
    if (expr.kind == NodeKind.Binary && expr.intVal == 1) {
      let ll = this.inferElabArrLen(expr.left);
      if (ll > 0) return ll;
      return this.inferElabArrLen(expr.right);
    }
    return 0;
  }

  inferTypeNodeFromExprRefDepth(expr: AstNode?, depth: i32): AstNode? {
    if (expr == null || depth > 16) return null;
    let line = expr.line;
    let col = expr.col;
    let tn = expr.typeNode;
    if (expr.kind == NodeKind.Cast && tn != null) {
      return tn;
    }
    if (expr.kind == NodeKind.NewExpr && tn != null) {
      return tn;
    }
    if (expr.kind == NodeKind.Int) {
      let maxU32 = ((1 as i64) << (32 as i64)) - (1 as i64);
      let minI32 = (0 as i64) - ((1 as i64) << (31 as i64));
      if ((expr.intVal64 as i32) == expr.intVal && (expr.intVal64 > maxU32 || expr.intVal64 < minI32)) {
        return getElabPrimI64();
      }
      return getElabPrimI32();
    }
    if (expr.kind == NodeKind.Float) {
      if (expr.op == 1) return getElabPrimF32();
      return getElabPrimF64();
    }
    if (expr.kind == NodeKind.Bool) {
      return getElabPrimBool();
    }
    if (expr.kind == NodeKind.Str || expr.kind == NodeKind.Fstr) {
      return getElabPrimU8Ptr();
    }
    if (expr.kind == NodeKind.Template) {
      return getElabPrimString();
    }
    if (expr.kind == NodeKind.Null) {
      return getElabPrimUsize();
    }
    if (expr.kind == NodeKind.Lambda) {
      let nr = expr.right;
      let explicitRet = expr.typeNode;
      let isVoidL = isElabVoidTypeNode(explicitRet) if explicitRet != null else (nr == null || (nr.kind == NodeKind.Block && !this.blockHasReturn(nr)));
      let retTy: AstNode? = null;
      if (!isVoidL) {
        if (explicitRet != null) {
          retTy = cloneAstSubstIdent(explicitRet, 0, 0, 0, 0);
        } else {
          let savedLoc = this.localHead;
          let lp = expr.firstChild;
          while (lp != null) {
            if (lp.kind == NodeKind.Param && lp.typeNode != null) {
              this.recordElabLocal(lp.nameView(), lp.typeNode, null);
            }
            lp = lp.next;
          }
          retTy = this.inferLambdaReturnTypeNode(nr);
          if (retTy != null && isElabVoidTypeNode(retTy)) {
            retTy = null;
          } else if (retTy == null) {
            let rk = this.inferLambdaReturnKind(nr);
            if (rk == 1) retTy = makeElabF64Type(line, col);
            else if (rk == 2) retTy = makeElabU8PtrType(line, col);
            else retTy = makeType("i32" as usize, 3, line, col);
          }
          this.releaseElabLocalsTo(savedLoc);
        }
      }
      return makeElabFnTypeNode(expr.firstChild, retTy, line, col);
    }
    let el = expr.left;
    if (expr.kind == NodeKind.RecordLit && el != null && el.kind == NodeKind.Ident) {
      let rt = makeType(el.namePtr, el.nameLen, line, col);
      let eex = expr.extra;
      if (eex != null) appendChild(rt, cloneAstSubstIdent(eex, 0, 0, 0, 0));
      return rt;
    }
    if (expr.kind == NodeKind.ArrayLit && expr.op == 0) {
      let fc = expr.firstChild;
      let elemTy = this.inferTypeNodeFromExprRefDepth(fc, depth + 1) if fc != null else getElabPrimI32();
      if (elemTy == null) elemTy = getElabPrimI32();
      let pt = makeType("ptr" as usize, 3, line, col);
      appendChild(pt, cloneAstSubstIdent(elemTy, 0, 0, 0, 0));
      return pt;
    }
    if (expr.kind == NodeKind.Ident) {
      let nv = expr.nameView();
      let lp = this.findElabLocal(nv);
      if (lp != null) {
        let ltn = lp.typeNode;
        if (ltn != null) return ltn;
      }
      let gl = findDeclByKindAndName(this.prog, NodeKind.GlobalLet, nv);
      if (gl != null) {
        let gtn = gl.typeNode;
        if (gtn != null) return gtn;
      }
      return null;
    }
    if (expr.kind == NodeKind.Index && el != null) {
      let at = this.inferTypeNodeFromExprRefDepth(el, depth + 1);
      if (at != null) {
        let atc = at.firstChild;
        if (
          at.kind == NodeKind.TypeNamed &&
          atc != null &&
          (at.hasName(String.fromCString("ptr" as usize)) || at.hasName(String.fromCString("Slice" as usize)))
        ) {
          return atc;
        }
      }
      return null;
    }
    if ((expr.kind == NodeKind.Member || expr.kind == NodeKind.OptMember) && el != null) {
      let recvTy = unwrapElabPtrOrOptType(this.inferTypeNodeFromExprRefDepth(el, depth + 1));
      if (recvTy != null) {
        let decl = findTypeDeclByName(this.prog, recvTy.nameView());
        let hops = 0;
        while (decl != null && hops < 8) {
          let ch = decl.firstChild;
          while (ch != null) {
            let ftn = ch.typeNode;
            if ((ch.kind == NodeKind.Field || ch.kind == NodeKind.Prop) && ch.hasName(expr.nameView()) && ftn != null) {
              if (expr.kind == NodeKind.OptMember) return makeElabOptTypeNode(ftn, line, col);
              return ftn;
            }
            ch = ch.next;
          }
          let baseRef = decl.right if decl.kind == NodeKind.Class else decl.left;
          if (
            (decl.kind == NodeKind.Class || decl.kind == NodeKind.Metaclass || decl.kind == NodeKind.Entity) &&
            baseRef != null &&
            (baseRef.kind == NodeKind.Ident || baseRef.kind == NodeKind.TypeNamed)
          ) {
            decl = findTypeDeclByName(this.prog, baseRef.nameView());
            hops += 1;
          } else {
            break;
          }
        }
      }
      if (recvTy == null && el.kind == NodeKind.Ident) {
        let ev = this.findEnumVarForEnum(el.nameView(), expr.nameView());
        if (ev != null) return makeType(ev.enumNamePtr, ev.enumNameLen, line, col);
      }
      return null;
    }
    if (expr.kind == NodeKind.Call && el != null) {
      if (el.kind == NodeKind.Ident) {
        let locRet = this.resolveElabLocalCallRetType(el.nameView());
        if (locRet != null) return locRet;
        let cf = findFnByName(this.prog, el.nameView());
        if (cf != null) {
          let cfe = cf.extra;
          if (cfe != null) return cfe;
        }
      } else if (el.kind == NodeKind.Member || el.kind == NodeKind.OptMember) {
        let cll = el.left;
        if (cll != null) {
          let recvTy = unwrapElabPtrOrOptType(this.inferTypeNodeFromExprRefDepth(cll, depth + 1));
          if (recvTy != null) {
            let cf = findMethodFnByName(this.prog, recvTy.nameView(), el.nameView());
            if (cf != null) {
              let cfe = cf.extra;
              if (cfe != null) {
                if (el.kind == NodeKind.OptMember) return makeElabOptTypeNode(cfe, line, col);
                return cfe;
              }
            }
          } else if (cll.kind == NodeKind.Ident) {
            let cf = findMethodFnByName(this.prog, cll.nameView(), el.nameView());
            if (cf != null) {
              let cfe = cf.extra;
              if (cfe != null) return cfe;
            }
          }
        }
      }
      return null;
    }
    if (expr.kind == NodeKind.Unary) {
      if (expr.op == TK_BANG) return getElabPrimBool();
      if (expr.op == TK_STAR && el != null) {
        let pt = this.inferTypeNodeFromExprRefDepth(el, depth + 1);
        if (pt != null) {
          let ptc = pt.firstChild;
          if (pt.kind == NodeKind.TypeNamed && pt.hasName(String.fromCString("ptr" as usize)) && ptc != null) {
            return ptc;
          }
        }
        return null;
      }
      if (expr.op == TK_MINUS && el != null) return this.inferTypeNodeFromExprRefDepth(el, depth + 1);
      return null;
    }
    let er = expr.right;
    if (expr.kind == NodeKind.Binary) {
      let op = expr.op;
      if (op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_LTE || op == TK_GT || op == TK_GTE || op == TK_ANDAND || op == TK_OROR || op == TK_IN) {
        return getElabPrimBool();
      }
      let lt = this.inferTypeNodeFromExprRefDepth(el, depth + 1);
      let rt = this.inferTypeNodeFromExprRefDepth(er, depth + 1);
      if (lt != null && lt.hasName(String.fromCString("f64" as usize))) return lt;
      if (rt != null && rt.hasName(String.fromCString("f64" as usize))) return rt;
      return lt if lt != null else rt;
    }
    if (expr.kind == NodeKind.Coalesce && er != null) {
      return this.inferTypeNodeFromExprRefDepth(er, depth + 1);
    }
    let ee = expr.extra;
    if (expr.kind == NodeKind.Ternary) {
      if (er != null && er.kind == NodeKind.Null && ee != null) {
        let et = this.inferTypeNodeFromExprRefDepth(ee, depth + 1);
        if (et != null) return makeElabOptTypeNode(et, line, col);
        return null;
      }
      if (ee != null && ee.kind == NodeKind.Null && er != null) {
        let tt = this.inferTypeNodeFromExprRefDepth(er, depth + 1);
        if (tt != null) return makeElabOptTypeNode(tt, line, col);
        return null;
      }
      let tt = this.inferTypeNodeFromExprRefDepth(er, depth + 1);
      if (tt != null) return tt;
      return this.inferTypeNodeFromExprRefDepth(ee, depth + 1);
    }
    let fc = expr.firstChild;
    if (expr.kind == NodeKind.Block && fc != null) {
      let last: AstNode = fc;
      while (true) {
        let nxt = last.next;
        if (nxt == null) break;
        last = nxt;
      }
      return this.inferTypeNodeFromExprRefDepth(last, depth + 1);
    }
    return null;
  }

  inferTypeNodeFromExprRef(expr: AstNode?): AstNode? {
    return this.inferTypeNodeFromExprRefDepth(expr, 0);
  }

  inferTypeNodeFromExpr(expr: AstNode?): AstNode? {
    let res = this.inferTypeNodeFromExprRefDepth(expr, 0);
    if (res == null) return null;
    let cloned = cloneAstSubstIdent(res, 0, 0, 0, 0);
    if (cloned != null && expr != null && cloned.line == 1 && cloned.col == 1) {
      cloned.line = expr.line;
      cloned.col = expr.col;
    }
    return cloned;
  }

  inferTypeKindFromAst(typeNode: AstNode?, initExpr: AstNode?): i32 {
    if (typeNode != null) {
      let tv = typeNode.nameView();
      if (tv.startsWith(String.fromCString("_Tup_" as usize))) return 4;
      if (tv.equals(String.fromCString("Tuple" as usize))) return 4;
      if (tv.equals(String.fromCString("MsValue" as usize))) return 3;
      if (tv.equals(String.fromCString("f64" as usize))) return 1;
      if (tv.equals(String.fromCString("str" as usize))) return 2;
      let fc = typeNode.firstChild;
      if (tv.equals(String.fromCString("ptr" as usize)) && fc != null) {
        if (fc.hasName(String.fromCString("u8" as usize))) return 2; // u8*
      }
    }
    if (initExpr != null) {
      if (initExpr.kind == NodeKind.Float) return 0 if initExpr.op == 1 else 1;
      if (initExpr.kind == NodeKind.Str || initExpr.kind == NodeKind.Fstr) return 2;
      let itn = initExpr.typeNode;
      if (initExpr.kind == NodeKind.Cast && itn != null) {
        return this.inferTypeKindFromAst(itn, null);
      }
      if (initExpr.kind == NodeKind.NewExpr && itn != null) {
        return this.inferTypeKindFromAst(itn, null);
      }
      if (initExpr.kind == NodeKind.ArrayLit && initExpr.op == 1) return 4;
      if (initExpr.kind == NodeKind.Ident) {
        let lk = this.findElabLocalType(initExpr.nameView());
        if (lk > 0) return lk;
      }
      if (initExpr.kind == NodeKind.Index || initExpr.kind == NodeKind.Member) {
        let et = this.inferTypeNodeFromExprRef(initExpr);
        if (et != null) return this.inferTypeKindFromAst(et, null);
      }
      let rl = initExpr.left;
      if (initExpr.kind == NodeKind.RecordLit && rl != null) {
        if (rl.nameView().startsWith(String.fromCString("_Tup_" as usize))) return 4;
      }
      if (initExpr.kind == NodeKind.Call && rl != null) {
        if (rl.kind == NodeKind.Ident) {
          let locRet = this.resolveElabLocalCallRetType(rl.nameView());
          if (locRet != null) {
            let rtk = this.inferTypeKindFromAst(locRet, null);
            if (rtk > 0) return rtk;
          }
          let cf = findFnByName(this.prog, rl.nameView());
          if (cf != null) {
            let cfe = cf.extra;
            if (cfe != null) {
              let rtk = this.inferTypeKindFromAst(cfe, null);
              if (rtk > 0) return rtk;
            }
          }
        }
      }
      if (initExpr.kind == NodeKind.Binary) {
        if (this.inferTypeKindFromAst(null, initExpr.left) == 1 || this.inferTypeKindFromAst(null, initExpr.right) == 1) return 1;
      }
    }
    return 0;
  }

  recordElabLocal(name: String, typeNode: AstNode?, initExpr: AstNode?): void {
    if ((name.data as usize) == 0 || name.isEmpty()) return;
    let tk = this.inferTypeKindFromAst(typeNode, initExpr);
    let alen = this.inferElabArrLen(initExpr);
    let tyNode = typeNode;
    if (tyNode == null && initExpr != null) {
      if (alen > 0) {
        tyNode = makeElabPtrType(tk == 1, 1, 1);
      } else {
        tyNode = this.inferTypeNodeFromExprRef(initExpr);
        if (tyNode == null) {
          if (tk == 1) tyNode = getElabPrimF64();
          else if (tk == 2) tyNode = getElabPrimU8Ptr();
        }
      }
    }
    let l = this.freeLocalHead;
    if (l != null) {
      this.freeLocalHead = l.next;
      l.varPtr = name.data as usize;
      l.varLen = name.len as i32;
      l.typeKind = tk;
      l.arrLen = alen;
      l.typeNode = tyNode;
      l.next = this.localHead;
    } else {
      l = ElaborationLocal {
        varPtr: name.data as usize,
        varLen: name.len as i32,
        typeKind: tk,
        arrLen: alen,
        typeNode: tyNode,
        next: this.localHead,
      };
    }
    this.localHead = l;
  }
}

export function makeElabF64Type(line: i32, col: i32): AstNode {
  return makeType("f64" as usize, 3, line, col);
}

export function makeElabF32Type(line: i32, col: i32): AstNode {
  return makeType("f32" as usize, 3, line, col);
}

export function makeElabI32Type(line: i32, col: i32): AstNode {
  return makeType("i32" as usize, 3, line, col);
}

export function makeElabI64Type(line: i32, col: i32): AstNode {
  return makeType("i64" as usize, 3, line, col);
}

export function makeElabUsizeType(line: i32, col: i32): AstNode {
  return makeType("usize" as usize, 5, line, col);
}

export function makeElabI64PtrType(line: i32, col: i32): AstNode {
  let pt = makeType("ptr" as usize, 3, line, col);
  appendChild(pt, makeElabI64Type(line, col));
  return pt;
}

export function makeElabCast(expr: AstNode?, typeNode: AstNode?, line: i32, col: i32): AstNode {
  let c = newNode(NodeKind.Cast, line, col);
  c.left = expr;
  c.typeNode = typeNode;
  return c;
}

export function makeElabCall1(fnName: String, arg0: AstNode?, line: i32, col: i32): AstNode {
  let c = newNode(NodeKind.Call, line, col);
  c.left = makeIdentView(fnName, line, col);
  appendChild(c, arg0);
  return c;
}

export function stripElabModPrefix(name: String): String {
  let len = name.len as i32;
  unsafe {
    if (len > 3 && name.data[0] == ('_' as u8) && name.data[1] == ('m' as u8)) {
      let k = 2;
      while (k < len && name.data[k] >= ('0' as u8) && name.data[k] <= ('9' as u8)) k += 1;
      if (k < len && k > 2 && name.data[k] == ('_' as u8)) {
        return name.slice((k + 1) as isize, name.len);
      }
    }
  }
  return name;
}

export function isElabPtrOrRefCaptureType(prog: AstNode, ty: AstNode?): bool {
  if (ty == null) return false;
  if (isElabFnTypeNode(ty)) return true;
  if (ty.kind != NodeKind.TypeNamed) return false;
  if (
    ty.hasName(String.fromCString("ptr" as usize)) ||
    ty.hasName(String.fromCString("usize" as usize)) ||
    ty.hasName(String.fromCString("str" as usize))
  ) {
    return true;
  }
  if (ty.hasName(String.fromCString("opt" as usize)) && ty.firstChild != null) {
    let inner = ty.firstChild;
    if (inner != null && inner.kind == NodeKind.TypeNamed) {
      let itd = findTypeDeclByName(prog, inner.nameView());
      // Value structs inside `opt<Struct>` are boxed pointers `(Struct?)*`; classes are always refs.
      // Primitives and payload-free int enums stay inline (`__Opt__<T>`) and return false.
      if (itd != null && (itd.kind == NodeKind.Struct || itd.kind == NodeKind.Class)) {
        return true;
      }
    }
    return isElabPtrOrRefCaptureType(prog, inner);
  }
  let td = findTypeDeclByName(prog, ty.nameView());
  if (td != null && td.kind == NodeKind.Class) return true;
  return false;
}

export function emitElabPackPtrCaptureSlot(
  hoistBlk: AstNode,
  cbName: String,
  slotIdx: i32,
  valExpr: AstNode,
  line: i32,
  col: i32
): void {
  // Zero the full 64-bit closure slot first: `(cbName as i64*)[slotIdx] = 0 as i64`
  let zeroIdx = newNode(NodeKind.Index, line, col);
  zeroIdx.left = makeElabCast(makeIdentView(cbName, line, col), makeElabI64PtrType(line, col), line, col);
  zeroIdx.right = makeInt(slotIdx, line, col);
  appendChild(
    hoistBlk,
    makeElabExprStmt(
      makeElabAssign(TK_EQ, zeroIdx, makeElabCast(makeInt(0, line, col), makeElabI64Type(line, col), line, col), line, col),
      line,
      col
    )
  );
  // Store pointer-sized capture via typed `u8**` slot at byte offset `slotIdx * 8`:
  // `(((cbName as usize) + (slotIdx * 8) as usize) as u8**)[0] = valExpr as u8*`
  // Works identically on both 32-bit and 64-bit targets while preserving pointer provenance.
  let u8PtrPtr = makeType("ptr" as usize, 3, line, col);
  appendChild(u8PtrPtr, makeElabU8PtrType(line, col));
  let slotAddr = makeElabBin(
    TK_PLUS,
    makeElabCast(makeIdentView(cbName, line, col), makeElabUsizeType(line, col), line, col),
    makeElabCast(makeInt(slotIdx * 8, line, col), makeElabUsizeType(line, col), line, col),
    line,
    col
  );
  let ptrIdx = newNode(NodeKind.Index, line, col);
  ptrIdx.left = makeElabCast(slotAddr, u8PtrPtr, line, col);
  ptrIdx.right = makeInt(0, line, col);
  appendChild(
    hoistBlk,
    makeElabExprStmt(
      makeElabAssign(TK_EQ, ptrIdx, makeElabCast(valExpr, makeElabU8PtrType(line, col), line, col), line, col),
      line,
      col
    )
  );
}

export extend Elaborator {
  rewriteClosureCallExpr(n: AstNode, hoistBlk: AstNode?): void {
    // Defer closure calls containing pack spreads (`f(...args)`) until monomorph expands the pack.
    let spChk = n.firstChild;
    while (spChk != null) {
      if (spChk.kind == NodeKind.Spread) return;
      spChk = spChk.next;
    }
    let origCalleeTy = unwrapElabOptTypeNode(this.inferTypeNodeFromExprRef(n.left));
    this.lowerExprInStmt(n.left, hoistBlk);
    if (!isElabFnTypeNode(origCalleeTy)) {
      origCalleeTy = unwrapElabOptTypeNode(this.inferTypeNodeFromExprRef(n.left));
    }
    let hasFnSig = isElabFnTypeNode(origCalleeTy);
    let expParamCur: AstNode? = origCalleeTy.firstChild if (hasFnSig && origCalleeTy != null) else null;
    let retTyNode: AstNode? = origCalleeTy.right if (hasFnSig && origCalleeTy != null) else null;

    let ac = n.firstChild;
    let argumentCount = 0;
    let pWalk = expParamCur;
    while (ac != null) {
      if (pWalk != null) {
        this.prepareFnArgNode(ac, pWalk, hoistBlk);
      }
      this.lowerExprInStmt(ac, hoistBlk);
      argumentCount += 1;
      ac = ac.next;
      if (pWalk != null) pWalk = pWalk.next;
    }
    let tid = this.freshCompTempId();
    let feName = makeElabTempName('c', 'f', 'e', tid); // _cfe_N
    let cfName = makeElabTempName('c', 'f', 'r', tid); // _cfr_N

    if (hasFnSig && origCalleeTy != null) {
      let cftName = makeElabTempName('c', 'f', 't', tid); // _cft_N
      appendChild(hoistBlk, makeElabLetView(cftName, cloneAstSubstIdent(origCalleeTy, 0, 0, 0, 0), n.left, n.line, n.col));
      appendChild(hoistBlk, makeElabLetView(feName, makeElabI64PtrType(n.line, n.col), makeElabCast(makeIdentView(cftName, n.line, n.col), makeElabI64PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
    } else {
      appendChild(hoistBlk, makeElabLetView(feName, makeElabI64PtrType(n.line, n.col), makeElabCast(n.left, makeElabI64PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
    }
    let cfBytes = makeInt((1 + argumentCount) * 8, n.line, n.col);
    appendChild(hoistBlk, makeElabLetView(cfName, makeElabI64PtrType(n.line, n.col), makeElabCast(makeElabCall1(String.fromCString("__stackAlloc" as usize), cfBytes, n.line, n.col), makeElabI64PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
    appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(cfName, makeInt(0, n.line, n.col), n.line, n.col), makeElabCast(makeElabCast(makeIdentView(feName, n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col), makeElabI64Type(n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));

    ac = n.firstChild;
    pWalk = expParamCur;
    let ai = 1;
    while (ac != null) {
      let aNext = ac.next;
      ac.next = null;
      let valNode: AstNode = ac;
      let expIsF64 = false;
      let expIsF32 = false;
      if (pWalk != null) {
        let caTid = this.freshCompTempId();
        let caName = makeElabTempName('c', 'a', 'r', caTid); // _car_N
        appendChild(hoistBlk, makeElabLetView(caName, cloneAstSubstIdent(pWalk, 0, 0, 0, 0), ac, n.line, n.col));
        valNode = makeIdentView(caName, ac.line, ac.col);
        expIsF64 = isElabF64TypeNode(pWalk);
        expIsF32 = isElabF32TypeNode(pWalk);
      }
      if (expIsF64 || (pWalk == null && isLikelyFloatExpr(ac))) {
        let cfF64 = makeElabCast(makeElabCast(makeIdentView(cfName, n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col), makeElabPtrType(true, n.line, n.col), n.line, n.col);
        let f64Idx = newNode(NodeKind.Index, n.line, n.col);
        f64Idx.left = cfF64;
        f64Idx.right = makeInt(ai, n.line, n.col);
        appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, f64Idx, valNode, n.line, n.col), n.line, n.col));
      } else if (expIsF32) {
        let cfF64 = makeElabCast(makeElabCast(makeIdentView(cfName, n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col), makeElabPtrType(true, n.line, n.col), n.line, n.col);
        let f64Idx = newNode(NodeKind.Index, n.line, n.col);
        f64Idx.left = cfF64;
        f64Idx.right = makeInt(ai, n.line, n.col);
        appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, f64Idx, makeElabCast(valNode, makeElabF64Type(n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
      } else if (pWalk != null && isElabPtrOrRefCaptureType(this.prog, pWalk) && hoistBlk != null) {
        emitElabPackPtrCaptureSlot(hoistBlk, cfName, ai, valNode, n.line, n.col);
      } else {
        appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(cfName, makeInt(ai, n.line, n.col), n.line, n.col), makeElabCast(valNode, makeElabI64Type(n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
      }
      ai += 1;
      ac = aNext;
      if (pWalk != null) pWalk = pWalk.next;
    }

    if (hasFnSig && origCalleeTy != null) {
      let ciCall = newNode(NodeKind.Call, n.line, n.col);
      ciCall.left = makeIdentView(String.fromCString("callIndirect1" as usize), n.line, n.col);
      ciCall.typeNode = cloneAstSubstIdent(origCalleeTy, 0, 0, 0, 0);
      ciCall.intVal = argumentCount;
      appendChild(ciCall, makeElabCast(makeElabIdx(feName, makeInt(0, n.line, n.col), n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col));
      appendChild(ciCall, makeElabCast(makeIdentView(cfName, n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col));
      appendChild(hoistBlk, makeElabExprStmt(ciCall, n.line, n.col));

      n.op = 0;
      n.intVal = 0;
      n.namePtr = 0;
      n.nameLen = 0;
      n.extra = null;
      n.firstChild = null;
      if (isElabVoidTypeNode(retTyNode)) {
        n.kind = NodeKind.Block;
        n.left = null;
        n.right = null;
        n.typeNode = null;
      } else if (isElabF64TypeNode(retTyNode)) {
        let cfF64 = makeElabCast(makeElabCast(makeIdentView(cfName, n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col), makeElabPtrType(true, n.line, n.col), n.line, n.col);
        n.kind = NodeKind.Index;
        n.left = cfF64;
        n.right = makeInt(0, n.line, n.col);
        n.typeNode = null;
      } else if (isElabF32TypeNode(retTyNode)) {
        let cfF64 = makeElabCast(makeElabCast(makeIdentView(cfName, n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col), makeElabPtrType(true, n.line, n.col), n.line, n.col);
        let fIdx = newNode(NodeKind.Index, n.line, n.col);
        fIdx.left = cfF64;
        fIdx.right = makeInt(0, n.line, n.col);
        n.kind = NodeKind.Cast;
        n.left = fIdx;
        n.right = null;
        n.typeNode = cloneAstSubstIdent(retTyNode, 0, 0, 0, 0);
      } else {
        n.kind = NodeKind.Cast;
        n.left = makeElabIdx(cfName, makeInt(0, n.line, n.col), n.line, n.col);
        n.right = null;
        n.typeNode = cloneAstSubstIdent(retTyNode, 0, 0, 0, 0);
      }
      return;
    }

    n.left = makeIdentView(String.fromCString("callIndirect1" as usize), n.line, n.col);
    n.firstChild = null;
    appendChild(n, makeElabCast(makeElabIdx(feName, makeInt(0, n.line, n.col), n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col));
    appendChild(n, makeElabCast(makeIdentView(cfName, n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col));
  }
}

export function makeElabU8PtrType(line: i32, col: i32): AstNode {
  let pt = makeType("ptr" as usize, 3, line, col);
  appendChild(pt, makeType("u8" as usize, 2, line, col));
  return pt;
}

export function makeElabExprStmt(expr: AstNode?, line: i32, col: i32): AstNode {
  let es = newNode(NodeKind.ExprStmt, line, col);
  es.left = expr;
  return es;
}

export function makeElabAssign(op: i32, lhs: AstNode?, rhs: AstNode?, line: i32, col: i32): AstNode {
  let a = newNode(NodeKind.Assign, line, col);
  a.op = op;
  a.left = lhs;
  a.right = rhs;
  return a;
}

export function makeElabIdx(arrName: String, idxExpr: AstNode?, line: i32, col: i32): AstNode {
  let ix = newNode(NodeKind.Index, line, col);
  ix.left = makeIdentView(arrName, line, col);
  ix.right = idxExpr;
  return ix;
}

export function makeElabAllocCall(bytesExpr: AstNode?, line: i32, col: i32): AstNode {
  let allocCall = newNode(NodeKind.Call, line, col);
  let allocNm = alloc(6);
  unsafe { copyBytes(allocNm, "alloc" as usize, 5); (allocNm as u8*)[5] = 0 as u8; }
  allocCall.left = makeIdent(allocNm, 5, line, col);
  appendChild(allocCall, bytesExpr);
  return allocCall;
}

export function cloneAstSubstIdent(node: AstNode?, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): AstNode? {
  if (node == null) return null;
  if (node.kind == NodeKind.Ident && bytesSliceEqual(node.namePtr, node.nameLen, oldPtr, oldLen)) {
    let id = makeIdent(newPtr, newLen, node.line, node.col);
    id.endSpan = node.endSpan;
    id.fileId = node.fileId;
    return id;
  }
  let dst = newNode(node.kind, node.line, node.col);
  copyAstNodeScalars(dst, node);
  dst.typeNode = cloneAstSubstIdent(node.typeNode, oldPtr, oldLen, newPtr, newLen);
  dst.throwsType = cloneAstSubstIdent(node.throwsType, oldPtr, oldLen, newPtr, newLen);
  dst.left = cloneAstSubstIdent(node.left, oldPtr, oldLen, newPtr, newLen);
  dst.right = cloneAstSubstIdent(node.right, oldPtr, oldLen, newPtr, newLen);
  dst.extra = cloneAstSubstIdent(node.extra, oldPtr, oldLen, newPtr, newLen);
  let ch = node.firstChild;
  while (ch != null) {
    appendChild(dst, cloneAstSubstIdent(ch, oldPtr, oldLen, newPtr, newLen));
    ch = ch.next;
  }
  return dst;
}

export function cloneAstSubstGroup(
  node: AstNode?,
  gName: String,
  keyExpr: AstNode?,
  cntExpr: AstNode?,
  sumExpr: AstNode?,
  minExpr: AstNode?,
  maxExpr: AstNode?
): AstNode? {
  if (node == null) return null;
  let sl = node.left;
  if (node.kind == NodeKind.Member && sl != null && sl.kind == NodeKind.Ident) {
    if (sl.hasName(gName)) {
      if (node.hasName(String.fromCString("key" as usize))) {
        return cloneAstSubstIdent(keyExpr, 0, 0, 0, 0);
      }
      if (node.hasName(String.fromCString("count" as usize))) {
        return cloneAstSubstIdent(cntExpr, 0, 0, 0, 0);
      }
      if (node.hasName(String.fromCString("sum" as usize))) {
        return cloneAstSubstIdent(sumExpr, 0, 0, 0, 0);
      }
      if (node.hasName(String.fromCString("min" as usize))) {
        return cloneAstSubstIdent(minExpr, 0, 0, 0, 0);
      }
      if (node.hasName(String.fromCString("max" as usize))) {
        return cloneAstSubstIdent(maxExpr, 0, 0, 0, 0);
      }
      if (node.hasName(String.fromCString("avg" as usize))) {
        return makeElabBin(
          TK_SLASH,
          cloneAstSubstIdent(sumExpr, 0, 0, 0, 0),
          cloneAstSubstIdent(cntExpr, 0, 0, 0, 0),
          node.line,
          node.col
        );
      }
    }
  }
  let dst = newNode(node.kind, node.line, node.col);
  copyAstNodeScalars(dst, node);
  dst.typeNode = node.typeNode;
  dst.throwsType = cloneAstSubstGroup(node.throwsType, gName, keyExpr, cntExpr, sumExpr, minExpr, maxExpr);
  dst.left = cloneAstSubstGroup(node.left, gName, keyExpr, cntExpr, sumExpr, minExpr, maxExpr);
  dst.right = cloneAstSubstGroup(node.right, gName, keyExpr, cntExpr, sumExpr, minExpr, maxExpr);
  dst.extra = cloneAstSubstGroup(node.extra, gName, keyExpr, cntExpr, sumExpr, minExpr, maxExpr);
  let ch = node.firstChild;
  while (ch != null) {
    appendChild(dst, cloneAstSubstGroup(ch, gName, keyExpr, cntExpr, sumExpr, minExpr, maxExpr));
    ch = ch.next;
  }
  return dst;
}

function pushCaptureBoundList(first: AstNode?, head: CaptureBound?): CaptureBound? {
  let b = head;
  let cur = first;
  while (cur != null) {
    b = pushCaptureBound(cur.nameView(), b);
    cur = cur.next;
  }
  return b;
}

export function matchElabBufCounterName(bufName: String): String {
  let bufPtr = bufName.data as usize;
  let bufLen = bufName.len as i32;
  unsafe { if (bufLen < 6 || (bufPtr as u8*)[0] != '_' || (bufPtr as u8*)[2] != 'b' || (bufPtr as u8*)[3] != 'f' || (bufPtr as u8*)[4] != '_') {
    return String.new(0, 0);
  }
  let p1 = (bufPtr as u8*)[1];
  if (p1 != 'q' && p1 != 'g' && p1 != 'c' && p1 != 'p') return String.new(0, 0);
  let outPtr = alloc(32) as u8*;
  outPtr[0] = '_' as u8;
  outPtr[1] = p1;
  if (p1 == 'q') {
    // _qin_N
    outPtr[2] = 'i' as u8;
    outPtr[3] = 'n' as u8;
  } else {
    // _gix_N, _cix_N, _pix_N
    outPtr[2] = 'i' as u8;
    outPtr[3] = 'x' as u8;
  }
  outPtr[4] = '_' as u8;
  for (let i = 5; i < bufLen && i < 31; i++) {
    outPtr[i] = (bufPtr as u8*)[i];
  }
  let outLen = bufLen if bufLen < 31 else 31;
  return String.fromBytes(outPtr, outLen as isize); }
}

export function isFilterPredExpr(expr: AstNode?): bool {
  if (expr == null) return false;
  if (expr.kind == NodeKind.Is) return true;
  if (expr.kind == NodeKind.Binary) {
    if (expr.op == TK_EQEQ || expr.op == TK_NEQ || expr.op == TK_LT || expr.op == TK_LTE ||
        expr.op == TK_GT || expr.op == TK_GTE || expr.op == TK_ANDAND || expr.op == TK_OROR) {
      return true;
    }
    return false;
  }
  if (expr.kind == NodeKind.Unary && expr.op == TK_BANG) {
    return true;
  }
  return false;
}

export function matchStreamTermKind(name: String): i32 {
  let r = matchCompReductionKind(name);
  if (r != 0) return r;
  if (name.equals(String.fromCString("toVec" as usize))) {
    return 7;
  }
  return 0;
}

export extend Elaborator {
  collectFreeCaptures(node: AstNode?, paramHead: AstNode?, innerBound: CaptureBound?, outBox: AstNodeBox): CaptureBound? {
    if (node == null) return innerBound;
    let k = node.kind;
    if (k == NodeKind.Ident) {
      let nv = node.nameView();
      if (isNameInParams(nv, paramHead) || isNameInCaptureBound(nv, innerBound)) {
        return innerBound;
      }
      let loc = this.findElabLocal(nv);
      if (loc == null) return innerBound;
      let cur = outBox.node;
      while (cur != null) {
        if (cur.hasName(nv)) return innerBound;
        cur = cur.next;
      }
      let cp = newNode(NodeKind.Param, node.line, node.col);
      cp.namePtr = node.namePtr;
      cp.nameLen = node.nameLen;
      let ltn = loc.typeNode;
      if (ltn != null) {
        cp.typeNode = cloneAstSubstIdent(ltn, 0, 0, 0, 0);
      } else if (loc.typeKind == 1) {
        cp.typeNode = makeType("f64" as usize, 3, node.line, node.col);
      } else if (loc.typeKind == 2) {
        cp.typeNode = makeElabU8PtrType(node.line, node.col);
      } else {
        cp.typeNode = makeType("i32" as usize, 3, node.line, node.col);
      }
      cp.next = outBox.node;
      outBox.node = cp;
      return innerBound;
    }
    if (k == NodeKind.Member) {
      this.collectFreeCaptures(node.left, paramHead, innerBound, outBox);
      return innerBound;
    }
    if (k == NodeKind.RecordLit) {
      let ch = node.firstChild;
      while (ch != null) {
        this.collectFreeCaptures(ch, paramHead, innerBound, outBox);
        ch = ch.next;
      }
      return innerBound;
    }
    if (k == NodeKind.Cast || k == NodeKind.Is) {
      this.collectFreeCaptures(node.left, paramHead, innerBound, outBox);
      return innerBound;
    }
    if (k == NodeKind.Let) {
      let nr = node.right;
      if (nr != null) this.collectFreeCaptures(nr, paramHead, innerBound, outBox);
      let b = pushCaptureBound(node.nameView(), innerBound);
      if (node.op == 1 || node.op == 2) b = pushCaptureBoundList(node.firstChild, b);
      return b;
    }
    if (k == NodeKind.Block) {
      let b = innerBound;
      let ch = node.firstChild;
      while (ch != null) {
        b = this.collectFreeCaptures(ch, paramHead, b, outBox);
        ch = ch.next;
      }
      return innerBound;
    }
    if (k == NodeKind.For) {
      let b = innerBound;
      let ne = node.extra;
      if (ne != null) b = this.collectFreeCaptures(ne, paramHead, b, outBox);
      this.collectFreeCaptures(node.left, paramHead, b, outBox);
      this.collectFreeCaptures(node.right, paramHead, b, outBox);
      this.collectFreeCaptures(node.firstChild, paramHead, b, outBox);
      return innerBound;
    }
    if (k == NodeKind.ForIn) {
      this.collectFreeCaptures(node.left, paramHead, innerBound, outBox);
      let b = pushCaptureBound(node.nameView(), innerBound);
      if (node.op == 1 || node.op == 2) b = pushCaptureBoundList(node.firstChild, b);
      this.collectFreeCaptures(node.right, paramHead, b, outBox);
      return innerBound;
    }
    if (k == NodeKind.Lambda) {
      let b = pushCaptureBoundList(node.firstChild, innerBound);
      this.collectFreeCaptures(node.right, paramHead, b, outBox);
      return innerBound;
    }
    if (k == NodeKind.Match) {
      this.collectFreeCaptures(node.left, paramHead, innerBound, outBox);
      let arm = node.firstChild;
      while (arm != null) {
        let b = pushCaptureBound(arm.extView(), innerBound);
        if (arm.op == 3) {
          let alt = arm.firstChild;
          while (alt != null) {
            b = pushCaptureBound(alt.extView(), b);
            let bc = alt.firstChild;
            while (bc != null) {
              if (bc.kind == NodeKind.Ident) b = pushCaptureBound(bc.nameView(), b);
              bc = bc.next;
            }
            alt = alt.next;
          }
        } else {
          let bc = arm.firstChild;
          while (bc != null) {
            if (bc.kind == NodeKind.Ident) b = pushCaptureBound(bc.nameView(), b);
            bc = bc.next;
          }
        }
        let ae = arm.extra;
        let ar = arm.right;
        if (ae != null) this.collectFreeCaptures(ae, paramHead, b, outBox);
        if (ar != null) this.collectFreeCaptures(ar, paramHead, b, outBox);
        arm = arm.next;
      }
      return innerBound;
    }
    this.collectFreeCaptures(node.left, paramHead, innerBound, outBox);
    this.collectFreeCaptures(node.right, paramHead, innerBound, outBox);
    if (k != NodeKind.Call) {
      this.collectFreeCaptures(node.extra, paramHead, innerBound, outBox);
    }
    let ch = node.firstChild;
    while (ch != null) {
      this.collectFreeCaptures(ch, paramHead, innerBound, outBox);
      ch = ch.next;
    }
    return innerBound;
  }

  buildIterLoop(
    varName: String,
    iter: AstNode?,
    condExpr: AstNode?,
    bodyStmt: AstNode?,
    hoistBlk: AstNode?,
    line: i32,
    col: i32
  ): AstNode {
    if (iter == null) return newNode(NodeKind.Block, line, col);
    if (iter.kind == NodeKind.Range) {
      return buildRangeLoopCmp(varName, iter.left, iter.right, iter.op == 1, condExpr, bodyStmt, line, col);
    }
    if (iter.kind == NodeKind.ArrayLit) {
      let elemCount = 0;
      let ac = iter.firstChild;
      while (ac != null) { elemCount += 1; ac = ac.next; }
      let tid = this.freshCompTempId();
      let aName = makeElabTempName('q', 'a', 'r', tid); // _qar_N
      let iName = makeElabTempName('q', 'i', 'x', tid); // _qix_N
      appendChild(hoistBlk, makeLetView(aName, iter, line, col));
      let elemLet = makeLetView(varName, makeElabIdx(aName, makeIdentView(iName, line, col), line, col), line, col);
      let wrapBlk = newNode(NodeKind.Block, line, col);
      appendChild(wrapBlk, elemLet);
      if (condExpr != null) {
        let ifP = newNode(NodeKind.If, line, col);
        ifP.left = condExpr;
        ifP.right = bodyStmt;
        appendChild(wrapBlk, ifP);
      } else {
        appendChild(wrapBlk, bodyStmt);
      }
      return buildRangeLoop(iName, makeInt(0, line, col), makeInt(elemCount, line, col), null, wrapBlk, line, col);
    }
    if (iter.kind == NodeKind.Ident) {
      let cntName = matchElabBufCounterName(iter.nameView());
      if (!cntName.isEmpty()) {
        let tid = this.freshCompTempId();
        let iName = makeElabTempName('q', 'i', 'x', tid);
        let elemLet = makeLetView(varName, makeElabIdx(iter.nameView(), makeIdentView(iName, line, col), line, col), line, col);
        let wrapBlk = newNode(NodeKind.Block, line, col);
        appendChild(wrapBlk, elemLet);
        if (condExpr != null) {
          let ifP = newNode(NodeKind.If, line, col);
          ifP.left = condExpr;
          ifP.right = bodyStmt;
          appendChild(wrapBlk, ifP);
        } else {
          appendChild(wrapBlk, bodyStmt);
        }
        return buildRangeLoop(iName, makeInt(0, line, col), makeIdentView(cntName, line, col), null, wrapBlk, line, col);
      }
    }
    return newNode(NodeKind.Block, line, col);
  }

  lowerBroadcastLoop(n: AstNode, op: i32, lhs: AstNode?, rhs: AstNode?, isPow: bool, hoistBlk: AstNode?): bool {
    let lLen = this.inferElabArrLen(lhs);
    let rLen = this.inferElabArrLen(rhs);
    let bLen = lLen if lLen > 0 else rLen;
    if (bLen <= 0) return false;
    this.lowerExprInStmt(lhs, hoistBlk);
    this.lowerExprInStmt(rhs, hoistBlk);
    let tid = this.freshCompTempId();
    let lName = makeElabTempName('b', 'c', 'l', tid);
    let rName = makeElabTempName('b', 'c', 'r', tid);
    let bName = makeElabTempName('b', 'c', 'b', tid);
    let iName = makeElabTempName('b', 'c', 'i', tid);
    let isF64 = isLikelyFloatExpr(lhs) || isLikelyFloatExpr(rhs);
    let elemSz = 8 if isF64 else 4;
    appendChild(hoistBlk, makeLetView(lName, lhs, n.line, n.col));
    appendChild(hoistBlk, makeLetView(rName, rhs, n.line, n.col));
    let castAlloc = newNode(NodeKind.Cast, n.line, n.col);
    castAlloc.left = makeElabAllocCall(makeInt(bLen * elemSz, n.line, n.col), n.line, n.col);
    castAlloc.typeNode = makeElabPtrType(isF64, n.line, n.col);
    appendChild(hoistBlk, makeElabLetView(bName, makeElabPtrType(isF64, n.line, n.col), castAlloc, n.line, n.col));
    let lr = ElaborationLocal {
      varPtr: bName.data as usize,
      varLen: bName.len as i32,
      typeKind: 1 if isF64 else 0,
      arrLen: bLen,
      typeNode: makeElabPtrType(isF64, n.line, n.col),
      next: this.localHead,
    };
    this.localHead = lr;

    let lhsEl = makeElabIdx(lName, makeIdentView(iName, n.line, n.col), n.line, n.col) if lLen > 0 else makeIdentView(lName, n.line, n.col);
    let rhsEl = makeElabIdx(rName, makeIdentView(iName, n.line, n.col), n.line, n.col) if rLen > 0 else makeIdentView(rName, n.line, n.col);
    let valExpr: AstNode? = null;
    if (isPow) {
      let cp = newNode(NodeKind.Call, n.line, n.col);
      cp.left = makeIdentView(String.fromCString("__pow" as usize), n.line, n.col);
      appendChild(cp, lhsEl);
      appendChild(cp, rhsEl);
      this.lowerExprInStmt(cp, hoistBlk);
      valExpr = cp;
    } else {
      valExpr = makeElabBin(op, lhsEl, rhsEl, n.line, n.col);
    }
    let bodyBlk = newNode(NodeKind.Block, n.line, n.col);
    appendChild(bodyBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bName, makeIdentView(iName, n.line, n.col), n.line, n.col), valExpr, n.line, n.col), n.line, n.col));
    appendChild(hoistBlk, buildRangeLoop(iName, makeInt(0, n.line, n.col), makeInt(bLen, n.line, n.col), null, bodyBlk, n.line, n.col));

    n.kind = NodeKind.Ident;
    n.namePtr = bName.data as usize;
    n.nameLen = bName.len as i32;
    n.intVal = 0;
    n.left = null;
    n.right = null;
    n.firstChild = null;
    return true;
  }

  reorderNamedCallArgs(callNode: AstNode): void {
    let cal = callNode.left;
    if (cal == null || cal.kind != NodeKind.Ident) return;
    let hasNamed = false;
    let cur = callNode.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Prop) { hasNamed = true; break; }
      cur = cur.next;
    }
    if (!hasNamed) return;
    if (countFnsByName(this.prog, cal.nameView()) != 1) return;
    let fnNode = findFnByName(this.prog, cal.nameView());
    if (fnNode == null) return;
    let slotsHead = buildElabCallArgSlots(fnNode.firstChild, false);
    if (slotsHead == null) return;
    // Validate first: if positional-after-named, unknown name, or duplicate slot,
    // leave callNode untouched so check/exprs.ms emits a proper compile error.
    let seenNamed = false;
    let valPos: ElabCallArgSlot? = slotsHead;
    cur = callNode.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Prop) {
        seenNamed = true;
        let s: ElabCallArgSlot? = slotsHead;
        let matched = false;
        while (s != null) {
          if (s.param.hasName(cur.nameView())) {
            if (s.filled) return;
            if (cur.right == null) return;
            s.filled = true;
            matched = true;
            break;
          }
          s = s.next;
        }
        if (!matched) return;
      } else {
        if (seenNamed) return;
        if (valPos == null || valPos.filled) return;
        valPos.filled = true;
        valPos = valPos.next;
      }
      cur = cur.next;
    }
    let clr: ElabCallArgSlot? = slotsHead;
    while (clr != null) {
      clr.filled = false;
      clr = clr.next;
    }
    let posSlot: ElabCallArgSlot? = slotsHead;
    cur = callNode.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      if (cur.kind == NodeKind.Prop) {
        let s: ElabCallArgSlot? = slotsHead;
        while (s != null) {
          if (s.param.hasName(cur.nameView())) {
            let cr = cur.right;
            if (cr != null) {
              s.val = cr;
              s.filled = true;
            }
            break;
          }
          s = s.next;
        }
      } else if (posSlot != null) {
        posSlot.val = cur;
        posSlot.filled = true;
        posSlot = posSlot.next;
      }
      cur = nxt;
    }
    callNode.firstChild = null;
    let s: ElabCallArgSlot? = slotsHead;
    while (s != null) {
      let v: AstNode? = null;
      if (s.filled) {
        v = s.val;
      } else {
        let pr = s.param.right;
        if (pr != null) v = cloneAstSubstIdent(pr, 0, 0, 0, 0);
      }
      if (v != null) {
        v.next = null;
        appendChild(callNode, v);
      }
      s = s.next;
    }
  }
}

