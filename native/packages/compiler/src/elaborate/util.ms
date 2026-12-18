// SPDX-License-Identifier: AGPL-3.0-or-later
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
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
import { EnumVariantInfo, evalComptimeExpr, findFnByName, findTypeDeclByName, joinMethodName } from "./decls";
import {} from "./exprs";

function writeElabTempDigits(buf: usize, startPos: i32, id: i32): StringView {
  let pos = startPos;
  let n = id;
  if (n == 0) {
    (buf as u8*)[pos] = '0' as u8;
    pos += 1;
  } else {
    let rev = alloc(12);
    let rc = 0;
    while (n > 0) {
      (rev as u8*)[rc] = ('0' + (n % 10)) as u8;
      rc += 1;
      n = n / 10;
    }
    while (rc > 0) {
      rc -= 1;
      (buf as u8*)[pos] = (rev as u8*)[rc];
      pos += 1;
    }
  }
  (buf as u8*)[pos] = 0 as u8;
  return StringView.fromBytes(buf as u8*, pos as isize);
}

export function makeElabTempName(prefix0: u8, prefix1: u8, prefix2: u8, id: i32): StringView {
  let buf = alloc(18);
  (buf as u8*)[0] = '_' as u8;
  (buf as u8*)[1] = prefix0;
  (buf as u8*)[2] = prefix1;
  (buf as u8*)[3] = prefix2;
  (buf as u8*)[4] = '_' as u8;
  return writeElabTempDigits(buf, 5, id);
}

export function makeElabDoubleTempName(prefix0: u8, prefix1: u8, id: i32): StringView {
  let buf = alloc(16);
  (buf as u8*)[0] = '_' as u8;
  (buf as u8*)[1] = '_' as u8;
  (buf as u8*)[2] = prefix0;
  (buf as u8*)[3] = prefix1;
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
  n.floatVal = v;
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

export function makeElabLetView(name: StringView, typeNode: AstNode?, initExpr: AstNode?, line: i32, col: i32): AstNode {
  return makeElabLet(name.data as usize, name.len as i32, typeNode, initExpr, line, col);
}

export function makeElabPtrTypeNode(innerTypeNode: AstNode?, line: i32, col: i32): AstNode {
  let pt = makeType("ptr" as usize, 3, line, col);
  appendChild(pt, cloneAstSubstIdent(innerTypeNode, 0, 0, 0, 0));
  return pt;
}

export function isElabOptTypeNode(typeNode: AstNode?): bool {
  if (typeNode == null) return false;
  return typeNode.kind == NodeKind.TypeNamed && typeNode.hasName(StringView.fromCString("opt" as usize));
}

export function unwrapElabOptTypeNode(typeNode: AstNode?): AstNode? {
  let cur = typeNode;
  let steps = 0;
  while (cur != null && steps < 8) {
    let fc = cur.firstChild;
    if (cur.kind == NodeKind.TypeNamed && fc != null && cur.hasName(StringView.fromCString("opt" as usize))) {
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
  return typeNode.kind == NodeKind.TypeNamed && typeNode.hasName(StringView.fromCString("Fn" as usize));
}

export function isElabVoidTypeNode(typeNode: AstNode?): bool {
  if (typeNode == null) return true;
  return typeNode.kind == NodeKind.TypeNamed && typeNode.hasName(StringView.fromCString("void" as usize));
}

export function isElabF64TypeNode(typeNode: AstNode?): bool {
  if (typeNode == null) return false;
  return typeNode.kind == NodeKind.TypeNamed && typeNode.hasName(StringView.fromCString("f64" as usize));
}

export function isElabF32TypeNode(typeNode: AstNode?): bool {
  if (typeNode == null) return false;
  return typeNode.kind == NodeKind.TypeNamed && typeNode.hasName(StringView.fromCString("f32" as usize));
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
        (cur.hasName(StringView.fromCString("ptr" as usize)) || cur.hasName(StringView.fromCString("opt" as usize)))) {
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
    if (tn.hasName(StringView.fromCString("f64" as usize))) {
      return true;
    }
  }
  if (isLikelyFloatExpr(expr.left)) return true;
  if (isLikelyFloatExpr(expr.right)) return true;
  return false;
}

// Returns 1=sum, 2=count, 3=min, 4=max, 5=any, 6=all, 0=none
export function matchCompReductionKind(name: StringView): i32 {
  if (name.equals(StringView.fromCString("sum" as usize))) return 1;
  if (name.equals(StringView.fromCString("count" as usize))) return 2;
  if (name.equals(StringView.fromCString("min" as usize))) return 3;
  if (name.equals(StringView.fromCString("max" as usize))) return 4;
  if (name.equals(StringView.fromCString("any" as usize))) return 5;
  if (name.equals(StringView.fromCString("all" as usize))) return 6;
  return 0;
}

export function buildRangeLoopCmp(
  varName: StringView,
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
  varName: StringView,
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

function isNameInParams(name: StringView, paramHead: AstNode?): bool {
  let p = paramHead;
  while (p != null) {
    if (p.hasName(name)) return true;
    p = p.next;
  }
  return false;
}

function isNameInCaptureBound(name: StringView, boundHead: CaptureBound?): bool {
  let cur = boundHead;
  while (cur != null) {
    if (name.equals(StringView.new(cur.namePtr, cur.nameLen as isize))) return true;
    cur = cur.next;
  }
  return false;
}

function pushCaptureBound(name: StringView, head: CaptureBound?): CaptureBound? {
  if (name.isEmpty() || (name.data as usize) == 0) return head;
  let b = CaptureBound {
    namePtr: name.data as usize,
    nameLen: name.len as i32,
    next: head,
  };
  return b;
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
  firstEnumVar: EnumVariantInfo?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.curFn = null;
    this.compTempCounter = 0;
    this.withTempCounter = 0;
    this.matchTempCounter = 0;
    this.lamHead = null;
    this.prefixHead = null;
    this.localHead = null;
    this.firstEnumVar = null;
  }

  freshCompTempId(): i32 {
    let tid = this.compTempCounter;
    this.compTempCounter += 1;
    return tid;
  }

  recordElabPrefix(pfx: StringView, uri: StringView): void {
    let p = PrefixBinding {
      pfxPtr: pfx.data as usize,
      pfxLen: pfx.len as i32,
      uriPtr: uri.data as usize,
      uriLen: uri.len as i32,
      next: this.prefixHead,
    };
    this.prefixHead = p;
  }

  resolveElabPrefixUri(pfx: StringView, loc: StringView): StringView {
    let cur = this.prefixHead;
    let locLen = loc.len as i32;
    while (cur != null) {
      if (pfx.equals(StringView.new(cur.pfxPtr, cur.pfxLen as isize))) {
        let total = cur.uriLen + locLen;
        let buf = alloc(total + 1);
        copyBytes(buf, cur.uriPtr, cur.uriLen as usize);
        copyBytes(buf + (cur.uriLen as usize), loc.data as usize, locLen as usize);
        (buf as u8*)[total] = 0 as u8;
        return StringView.fromBytes(buf as u8*, total as isize);
      }
      cur = cur.next;
    }
    return StringView.new(0, 0);
  }

  findElabLam(name: StringView): LambdaBinding? {
    let cur = this.lamHead;
    while (cur != null) {
      if (name.equals(StringView.new(cur.varPtr, cur.varLen as isize))) return cur;
      cur = cur.next;
    }
    return null;
  }

  invalidateElabLam(name: StringView): void {
    let prev: LambdaBinding? = null;
    let cur = this.lamHead;
    while (cur != null) {
      let nxt = cur.next;
      if (name.equals(StringView.new(cur.varPtr, cur.varLen as isize))) {
        if (prev == null) this.lamHead = nxt;
        else prev.next = nxt;
      } else {
        prev = cur;
      }
      cur = nxt;
    }
  }

  findElabLocal(name: StringView): ElaborationLocal? {
    let cur = this.localHead;
    while (cur != null) {
      if (name.equals(StringView.new(cur.varPtr, cur.varLen as isize))) return cur;
      cur = cur.next;
    }
    return null;
  }

  findElabLocalType(name: StringView): i32 {
    let lp = this.findElabLocal(name);
    if (lp != null) return lp.typeKind;
    return -1;
  }

  findElabLocalArrLen(name: StringView): i32 {
    let lp = this.findElabLocal(name);
    if (lp != null) return lp.arrLen;
    return 0;
  }

  resolveElabLocalCallRetType(name: StringView): AstNode? {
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

  inferTypeNodeFromExprDepth(expr: AstNode?, depth: i32): AstNode? {
    if (expr == null || depth > 16) return null;
    let line = expr.line;
    let col = expr.col;
    let tn = expr.typeNode;
    if (expr.kind == NodeKind.Cast && tn != null) {
      return cloneAstSubstIdent(tn, 0, 0, 0, 0);
    }
    if (expr.kind == NodeKind.NewExpr && tn != null) {
      return cloneAstSubstIdent(tn, 0, 0, 0, 0);
    }
    if (expr.kind == NodeKind.Int) {
      let maxU32 = ((1 as i64) << (32 as i64)) - (1 as i64);
      let minI32 = (0 as i64) - ((1 as i64) << (31 as i64));
      if ((expr.intVal64 as i32) == expr.intVal && (expr.intVal64 > maxU32 || expr.intVal64 < minI32)) {
        return makeType("i64" as usize, 3, line, col);
      }
      return makeType("i32" as usize, 3, line, col);
    }
    if (expr.kind == NodeKind.Float) {
      if (expr.op == 1) return makeType("f32" as usize, 3, line, col);
      return makeType("f64" as usize, 3, line, col);
    }
    if (expr.kind == NodeKind.Bool) {
      return makeType("bool" as usize, 4, line, col);
    }
    if (expr.kind == NodeKind.Str || expr.kind == NodeKind.Fstr) {
      return makeElabU8PtrType(line, col);
    }
    if (expr.kind == NodeKind.Template) {
      return makeType("StringView" as usize, 10, line, col);
    }
    if (expr.kind == NodeKind.Null) {
      return makeType("usize" as usize, 5, line, col);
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
          this.localHead = savedLoc;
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
      let elemTy = this.inferTypeNodeFromExprDepth(fc, depth + 1) if fc != null else makeType("i32" as usize, 3, line, col);
      if (elemTy == null) elemTy = makeType("i32" as usize, 3, line, col);
      let pt = makeType("ptr" as usize, 3, line, col);
      appendChild(pt, elemTy);
      return pt;
    }
    if (expr.kind == NodeKind.Ident) {
      let lp = this.findElabLocal(expr.nameView());
      if (lp != null) {
        let ltn = lp.typeNode;
        if (ltn != null) return cloneAstSubstIdent(ltn, 0, 0, 0, 0);
      }
      let cur = this.prog.firstChild;
      while (cur != null) {
        if (cur.kind == NodeKind.GlobalLet && cur.hasName(expr.nameView())) {
          let gtn = cur.typeNode;
          if (gtn != null) return cloneAstSubstIdent(gtn, 0, 0, 0, 0);
        }
        cur = cur.next;
      }
      return null;
    }
    if (expr.kind == NodeKind.Index && el != null) {
      let at = this.inferTypeNodeFromExprDepth(el, depth + 1);
      if (at != null) {
        let atc = at.firstChild;
        if (
          at.kind == NodeKind.TypeNamed &&
          atc != null &&
          (at.hasName(StringView.fromCString("ptr" as usize)) || at.hasName(StringView.fromCString("Slice" as usize)))
        ) {
          return cloneAstSubstIdent(atc, 0, 0, 0, 0);
        }
      }
      return null;
    }
    if ((expr.kind == NodeKind.Member || expr.kind == NodeKind.OptMember) && el != null) {
      let recvTy = unwrapElabPtrOrOptType(this.inferTypeNodeFromExprDepth(el, depth + 1));
      if (recvTy != null) {
        let decl = findTypeDeclByName(this.prog, recvTy.nameView());
        let hops = 0;
        while (decl != null && hops < 8) {
          let ch = decl.firstChild;
          while (ch != null) {
            let ftn = ch.typeNode;
            if ((ch.kind == NodeKind.Field || ch.kind == NodeKind.Prop) && ch.hasName(expr.nameView()) && ftn != null) {
              if (expr.kind == NodeKind.OptMember) return makeElabOptTypeNode(ftn, line, col);
              return cloneAstSubstIdent(ftn, 0, 0, 0, 0);
            }
            ch = ch.next;
          }
          let baseRef = decl.left;
          if (decl.kind == NodeKind.Class && baseRef != null && (baseRef.kind == NodeKind.Ident || baseRef.kind == NodeKind.TypeNamed)) {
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
        if (locRet != null) return cloneAstSubstIdent(locRet, 0, 0, 0, 0);
        let cf = findFnByName(this.prog, el.nameView());
        if (cf != null) {
          let cfe = cf.extra;
          if (cfe != null) return cloneAstSubstIdent(cfe, 0, 0, 0, 0);
        }
      } else if (el.kind == NodeKind.Member || el.kind == NodeKind.OptMember) {
        let cll = el.left;
        if (cll != null) {
          let recvTy = unwrapElabPtrOrOptType(this.inferTypeNodeFromExprDepth(cll, depth + 1));
          if (recvTy != null) {
            let mName = joinMethodName(recvTy.nameView(), el.nameView());
            let cf = findFnByName(this.prog, mName);
            if (cf != null) {
              let cfe = cf.extra;
              if (cfe != null) {
                if (el.kind == NodeKind.OptMember) return makeElabOptTypeNode(cfe, line, col);
                return cloneAstSubstIdent(cfe, 0, 0, 0, 0);
              }
            }
          } else if (cll.kind == NodeKind.Ident) {
            let mName = joinMethodName(cll.nameView(), el.nameView());
            let cf = findFnByName(this.prog, mName);
            if (cf != null) {
              let cfe = cf.extra;
              if (cfe != null) return cloneAstSubstIdent(cfe, 0, 0, 0, 0);
            }
          }
        }
      }
      return null;
    }
    if (expr.kind == NodeKind.Unary) {
      if (expr.op == TK_BANG) return makeType("bool" as usize, 4, line, col);
      if (expr.op == TK_STAR && el != null) {
        let pt = this.inferTypeNodeFromExprDepth(el, depth + 1);
        if (pt != null) {
          let ptc = pt.firstChild;
          if (pt.kind == NodeKind.TypeNamed && pt.hasName(StringView.fromCString("ptr" as usize)) && ptc != null) {
            return cloneAstSubstIdent(ptc, 0, 0, 0, 0);
          }
        }
        return null;
      }
      if (expr.op == TK_MINUS && el != null) return this.inferTypeNodeFromExprDepth(el, depth + 1);
      return null;
    }
    let er = expr.right;
    if (expr.kind == NodeKind.Binary) {
      let op = expr.op;
      if (op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_LTE || op == TK_GT || op == TK_GTE || op == TK_ANDAND || op == TK_OROR || op == TK_IN) {
        return makeType("bool" as usize, 4, line, col);
      }
      let lt = this.inferTypeNodeFromExprDepth(el, depth + 1);
      let rt = this.inferTypeNodeFromExprDepth(er, depth + 1);
      if (lt != null && lt.hasName(StringView.fromCString("f64" as usize))) return lt;
      if (rt != null && rt.hasName(StringView.fromCString("f64" as usize))) return rt;
      return lt if lt != null else rt;
    }
    if (expr.kind == NodeKind.Coalesce && er != null) {
      return this.inferTypeNodeFromExprDepth(er, depth + 1);
    }
    let ee = expr.extra;
    if (expr.kind == NodeKind.Ternary) {
      if (er != null && er.kind == NodeKind.Null && ee != null) {
        let et = this.inferTypeNodeFromExprDepth(ee, depth + 1);
        if (et != null) return makeElabOptTypeNode(et, line, col);
        return null;
      }
      if (ee != null && ee.kind == NodeKind.Null && er != null) {
        let tt = this.inferTypeNodeFromExprDepth(er, depth + 1);
        if (tt != null) return makeElabOptTypeNode(tt, line, col);
        return null;
      }
      let tt = this.inferTypeNodeFromExprDepth(er, depth + 1);
      if (tt != null) return tt;
      return this.inferTypeNodeFromExprDepth(ee, depth + 1);
    }
    let fc = expr.firstChild;
    if (expr.kind == NodeKind.Block && fc != null) {
      let last: AstNode = fc;
      while (true) {
        let nxt = last.next;
        if (nxt == null) break;
        last = nxt;
      }
      return this.inferTypeNodeFromExprDepth(last, depth + 1);
    }
    return null;
  }

  inferTypeNodeFromExpr(expr: AstNode?): AstNode? {
    return this.inferTypeNodeFromExprDepth(expr, 0);
  }

  inferTypeKindFromAst(typeNode: AstNode?, initExpr: AstNode?): i32 {
    if (typeNode != null) {
      let tv = typeNode.nameView();
      if (tv.startsWith(StringView.fromCString("_Tup_" as usize))) return 4;
      if (tv.equals(StringView.fromCString("Tuple" as usize))) return 4;
      if (tv.equals(StringView.fromCString("MsValue" as usize))) return 3;
      if (tv.equals(StringView.fromCString("f64" as usize))) return 1;
      if (tv.equals(StringView.fromCString("str" as usize))) return 2;
      let fc = typeNode.firstChild;
      if (tv.equals(StringView.fromCString("ptr" as usize)) && fc != null) {
        if (fc.hasName(StringView.fromCString("u8" as usize))) return 2; // u8*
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
        let et = this.inferTypeNodeFromExpr(initExpr);
        if (et != null) return this.inferTypeKindFromAst(et, null);
      }
      let rl = initExpr.left;
      if (initExpr.kind == NodeKind.RecordLit && rl != null) {
        if (rl.nameView().startsWith(StringView.fromCString("_Tup_" as usize))) return 4;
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

  recordElabLocal(name: StringView, typeNode: AstNode?, initExpr: AstNode?): void {
    if ((name.data as usize) == 0 || name.isEmpty()) return;
    let tk = this.inferTypeKindFromAst(typeNode, initExpr);
    let alen = this.inferElabArrLen(initExpr);
    let tyNode = typeNode;
    if (tyNode == null && initExpr != null) {
      if (alen > 0) {
        tyNode = makeElabPtrType(tk == 1, 1, 1);
      } else {
        tyNode = this.inferTypeNodeFromExpr(initExpr);
        if (tyNode == null) {
          if (tk == 1) tyNode = makeType("f64" as usize, 3, 1, 1);
          else if (tk == 2) tyNode = makeElabU8PtrType(1, 1);
        }
      }
    }
    let l = ElaborationLocal {
      varPtr: name.data as usize,
      varLen: name.len as i32,
      typeKind: tk,
      arrLen: alen,
      typeNode: tyNode,
      next: this.localHead,
    };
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

export function makeElabCall1(fnName: StringView, arg0: AstNode?, line: i32, col: i32): AstNode {
  let c = newNode(NodeKind.Call, line, col);
  c.left = makeIdentView(fnName, line, col);
  appendChild(c, arg0);
  return c;
}

export extend Elaborator {
  rewriteClosureCallExpr(n: AstNode, hoistBlk: AstNode?): void {
    let origCalleeTy = unwrapElabOptTypeNode(this.inferTypeNodeFromExpr(n.left));
    this.lowerExprInStmt(n.left, hoistBlk);
    if (!isElabFnTypeNode(origCalleeTy)) {
      origCalleeTy = unwrapElabOptTypeNode(this.inferTypeNodeFromExpr(n.left));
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
    appendChild(hoistBlk, makeElabLetView(cfName, makeElabI64PtrType(n.line, n.col), makeElabCast(makeElabCall1(StringView.fromCString("__stackAlloc" as usize), cfBytes, n.line, n.col), makeElabI64PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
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
      } else {
        appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(cfName, makeInt(ai, n.line, n.col), n.line, n.col), makeElabCast(valNode, makeElabI64Type(n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
      }
      ai += 1;
      ac = aNext;
      if (pWalk != null) pWalk = pWalk.next;
    }

    if (hasFnSig && origCalleeTy != null) {
      let ciCall = newNode(NodeKind.Call, n.line, n.col);
      ciCall.left = makeIdentView(StringView.fromCString("callIndirect1" as usize), n.line, n.col);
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

    n.left = makeIdentView(StringView.fromCString("callIndirect1" as usize), n.line, n.col);
    n.firstChild = null;
    appendChild(n, makeElabCast(makeElabIdx(feName, makeInt(0, n.line, n.col), n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col));
    appendChild(n, makeElabCast(makeIdentView(cfName, n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col));
  }
}

function fstrSkipWs(src: StringView, posPtr: i32*): void {
  let ptr = src.data as usize;
  let len = src.len as i32;
  let p = posPtr[0];
  while (p < len) {
    let b = (ptr as u8*)[p];
    if (b != ' ' && b != '\t' && b != '\n' && b != '\r') break;
    p += 1;
  }
  posPtr[0] = p;
}

function fstrIsIdentStart(b: u8): bool {
  return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_';
}

function fstrIsIdentCont(b: u8): bool {
  return fstrIsIdentStart(b) || (b >= '0' && b <= '9');
}

function parseFstrPrimary(src: StringView, posPtr: i32*, line: i32, col: i32): AstNode {
  let ptr = src.data as usize;
  let len = src.len as i32;
  fstrSkipWs(src, posPtr);
  let p = posPtr[0];
  if (p >= len) return makeInt(0, line, col);
  let b = (ptr as u8*)[p];
  if (b == '(') {
    posPtr[0] = p + 1;
    let inner = parseFstrAdd(src, posPtr, line, col);
    fstrSkipWs(src, posPtr);
    let p2 = posPtr[0];
    if (p2 < len && (ptr as u8*)[p2] == ')') posPtr[0] = p2 + 1;
    return inner;
  }
  if (b == '-') {
    posPtr[0] = p + 1;
    let opd = parseFstrPrimary(src, posPtr, line, col);
    let u = newNode(NodeKind.Unary, line, col);
    u.op = TK_MINUS;
    u.left = opd;
    return u;
  }
  if (b >= '0' && b <= '9') {
    let val = 0;
    let isFlt = false;
    let start = p;
    while (p < len) {
      let d = (ptr as u8*)[p];
      if (d >= '0' && d <= '9') {
        val = val * 10 + ((d - '0') as i32);
        p += 1;
      } else if (d == '.' && !isFlt && p + 1 < len && (ptr as u8*)[p + 1] >= '0' && (ptr as u8*)[p + 1] <= '9') {
        isFlt = true;
        p += 1;
      } else {
        break;
      }
    }
    posPtr[0] = p;
    if (!isFlt) return makeInt(val, line, col);
    let fv = 0.0;
    let frac = 0.1;
    let seenDot = false;
    let q = start;
    while (q < p) {
      let c = (ptr as u8*)[q];
      if (c == '.') { seenDot = true; }
      else if (!seenDot) { fv = fv * 10.0 + ((c - '0') as f64); }
      else { fv = fv + ((c - '0') as f64) * frac; frac = frac * 0.1; }
      q += 1;
    }
    return makeElabFloat(fv, line, col);
  }
  if (b == '"') {
    p += 1;
    let sStart = p;
    while (p < len && (ptr as u8*)[p] != '"') p += 1;
    let sLen = p - sStart;
    if (p < len) p += 1;
    posPtr[0] = p;
    let sn = newNode(NodeKind.Str, line, col);
    sn.namePtr = ptr + (sStart as usize);
    sn.nameLen = sLen;
    return sn;
  }
  if (fstrIsIdentStart(b)) {
    let iStart = p;
    while (p < len && fstrIsIdentCont((ptr as u8*)[p])) p += 1;
    posPtr[0] = p;
    return makeIdent(ptr + (iStart as usize), p - iStart, line, col);
  }
  return makeInt(0, line, col);
}

function parseFstrPostfix(src: StringView, posPtr: i32*, line: i32, col: i32): AstNode {
  let ptr = src.data as usize;
  let len = src.len as i32;
  let expr = parseFstrPrimary(src, posPtr, line, col);
  while (true) {
    fstrSkipWs(src, posPtr);
    let p = posPtr[0];
    if (p >= len) break;
    let b = (ptr as u8*)[p];
    if (b == '.') {
      p += 1;
      let mStart = p;
      while (p < len && fstrIsIdentCont((ptr as u8*)[p])) p += 1;
      posPtr[0] = p;
      let mem = newNode(NodeKind.Member, line, col);
      mem.left = expr;
      mem.namePtr = ptr + (mStart as usize);
      mem.nameLen = p - mStart;
      expr = mem;
    } else if (b == '[') {
      posPtr[0] = p + 1;
      let idx = parseFstrAdd(src, posPtr, line, col);
      fstrSkipWs(src, posPtr);
      let p2 = posPtr[0];
      if (p2 < len && (ptr as u8*)[p2] == ']') posPtr[0] = p2 + 1;
      let ix = newNode(NodeKind.Index, line, col);
      ix.left = expr;
      ix.right = idx;
      expr = ix;
    } else if (b == '(') {
      posPtr[0] = p + 1;
      let callP = newNode(NodeKind.Call, line, col);
      callP.left = expr;
      while (true) {
        fstrSkipWs(src, posPtr);
        let p2 = posPtr[0];
        if (p2 >= len) break;
        if ((ptr as u8*)[p2] == ')') { posPtr[0] = p2 + 1; break; }
        let arg = parseFstrAdd(src, posPtr, line, col);
        appendChild(callP, arg);
        fstrSkipWs(src, posPtr);
        let p3 = posPtr[0];
        if (p3 < len && (ptr as u8*)[p3] == ',') posPtr[0] = p3 + 1;
      }
      expr = callP;
    } else {
      break;
    }
  }
  return expr;
}

function parseFstrMul(src: StringView, posPtr: i32*, line: i32, col: i32): AstNode {
  let ptr = src.data as usize;
  let len = src.len as i32;
  let lhs = parseFstrPostfix(src, posPtr, line, col);
  while (true) {
    fstrSkipWs(src, posPtr);
    let p = posPtr[0];
    if (p >= len) break;
    let b = (ptr as u8*)[p];
    if (b == '*' || b == '/') {
      posPtr[0] = p + 1;
      let rhs = parseFstrPostfix(src, posPtr, line, col);
      lhs = makeElabBin(TK_STAR if b == '*' else TK_SLASH, lhs, rhs, line, col);
    } else {
      break;
    }
  }
  return lhs;
}

export function parseFstrAdd(src: StringView, posPtr: i32*, line: i32, col: i32): AstNode {
  let ptr = src.data as usize;
  let len = src.len as i32;
  let lhs = parseFstrMul(src, posPtr, line, col);
  while (true) {
    fstrSkipWs(src, posPtr);
    let p = posPtr[0];
    if (p >= len) break;
    let b = (ptr as u8*)[p];
    if (b == '+' || b == '-') {
      posPtr[0] = p + 1;
      let rhs = parseFstrMul(src, posPtr, line, col);
      lhs = makeElabBin(TK_PLUS if b == '+' else TK_MINUS, lhs, rhs, line, col);
    } else {
      break;
    }
  }
  return lhs;
}

export function emitElabIntToBuf(
  bufName: StringView,
  posName: StringView,
  valExpr: AstNode?,
  hoistBlk: AstNode?,
  subTid: i32,
  line: i32,
  col: i32
): void {
  let vName = makeElabTempName('f', 's', 'v', subTid);
  let dName = makeElabTempName('f', 's', 'd', subTid);
  let kName = makeElabTempName('f', 's', 'k', subTid);
  appendChild(hoistBlk, makeElabLetView(vName, makeElabI32Type(line, col), makeElabCast(valExpr, makeElabI32Type(line, col), line, col), line, col));

  let negIf = newNode(NodeKind.If, line, col);
  negIf.left = makeElabBin(TK_LT, makeIdentView(vName, line, col), makeInt(0, line, col), line, col);
  let negBlk = newNode(NodeKind.Block, line, col);
  appendChild(negBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(posName, line, col), line, col), makeInt('-', line, col), line, col), line, col));
  appendChild(negBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(posName, line, col), makeInt(1, line, col), line, col), line, col));
  appendChild(negBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(vName, line, col), makeElabBin(TK_MINUS, makeInt(0, line, col), makeIdentView(vName, line, col), line, col), line, col), line, col));
  negIf.right = negBlk;
  appendChild(hoistBlk, negIf);

  let tmpCast = makeElabCast(makeElabAllocCall(makeInt(16, line, col), line, col), makeElabU8PtrType(line, col), line, col);
  appendChild(hoistBlk, makeElabLetView(dName, makeElabU8PtrType(line, col), tmpCast, line, col));
  appendChild(hoistBlk, makeLetView(kName, makeInt(0, line, col), line, col));

  let zIf = newNode(NodeKind.If, line, col);
  zIf.left = makeElabBin(TK_EQEQ, makeIdentView(vName, line, col), makeInt(0, line, col), line, col);
  let zBlk = newNode(NodeKind.Block, line, col);
  appendChild(zBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(dName, makeInt(0, line, col), line, col), makeInt('0', line, col), line, col), line, col));
  appendChild(zBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(kName, line, col), makeInt(1, line, col), line, col), line, col));
  zIf.right = zBlk;

  let wLoop = newNode(NodeKind.While, line, col);
  wLoop.left = makeElabBin(TK_GT, makeIdentView(vName, line, col), makeInt(0, line, col), line, col);
  let wBlk = newNode(NodeKind.Block, line, col);
  let div10 = makeElabBin(TK_SLASH, makeIdentView(vName, line, col), makeInt(10, line, col), line, col);
  let rem = makeElabBin(TK_MINUS, makeIdentView(vName, line, col), makeElabBin(TK_STAR, div10, makeInt(10, line, col), line, col), line, col);
  appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(dName, makeIdentView(kName, line, col), line, col), makeElabBin(TK_PLUS, makeInt('0', line, col), rem, line, col), line, col), line, col));
  appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(vName, line, col), makeElabBin(TK_SLASH, makeIdentView(vName, line, col), makeInt(10, line, col), line, col), line, col), line, col));
  appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(kName, line, col), makeInt(1, line, col), line, col), line, col));
  wLoop.right = wBlk;
  zIf.extra = wLoop;
  appendChild(hoistBlk, zIf);

  let cpLoop = newNode(NodeKind.While, line, col);
  cpLoop.left = makeElabBin(TK_GT, makeIdentView(kName, line, col), makeInt(0, line, col), line, col);
  let cpBlk = newNode(NodeKind.Block, line, col);
  appendChild(cpBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(kName, line, col), makeInt(-1, line, col), line, col), line, col));
  appendChild(cpBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(posName, line, col), line, col), makeElabIdx(dName, makeIdentView(kName, line, col), line, col), line, col), line, col));
  appendChild(cpBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(posName, line, col), makeInt(1, line, col), line, col), line, col));
  cpLoop.right = cpBlk;
  appendChild(hoistBlk, cpLoop);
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

export function makeElabIdx(arrName: StringView, idxExpr: AstNode?, line: i32, col: i32): AstNode {
  let ix = newNode(NodeKind.Index, line, col);
  ix.left = makeIdentView(arrName, line, col);
  ix.right = idxExpr;
  return ix;
}

export function makeElabAllocCall(bytesExpr: AstNode?, line: i32, col: i32): AstNode {
  let allocCall = newNode(NodeKind.Call, line, col);
  let allocNm = alloc(6);
  copyBytes(allocNm, "alloc" as usize, 5); (allocNm as u8*)[5] = 0 as u8;
  allocCall.left = makeIdent(allocNm, 5, line, col);
  appendChild(allocCall, bytesExpr);
  return allocCall;
}

export function cloneAstSubstIdent(node: AstNode?, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): AstNode? {
  if (node == null) return null;
  if (node.kind == NodeKind.Ident && bytesSliceEqual(node.namePtr, node.nameLen, oldPtr, oldLen)) {
    let id = makeIdent(newPtr, newLen, node.line, node.col);
    id.endLine = node.endLine;
    id.endCol = node.endCol;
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
  gName: StringView,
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
      if (node.hasName(StringView.fromCString("key" as usize))) {
        return cloneAstSubstIdent(keyExpr, 0, 0, 0, 0);
      }
      if (node.hasName(StringView.fromCString("count" as usize))) {
        return cloneAstSubstIdent(cntExpr, 0, 0, 0, 0);
      }
      if (node.hasName(StringView.fromCString("sum" as usize))) {
        return cloneAstSubstIdent(sumExpr, 0, 0, 0, 0);
      }
      if (node.hasName(StringView.fromCString("min" as usize))) {
        return cloneAstSubstIdent(minExpr, 0, 0, 0, 0);
      }
      if (node.hasName(StringView.fromCString("max" as usize))) {
        return cloneAstSubstIdent(maxExpr, 0, 0, 0, 0);
      }
      if (node.hasName(StringView.fromCString("avg" as usize))) {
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

export function matchElabBufCounterName(bufName: StringView): StringView {
  let bufPtr = bufName.data as usize;
  let bufLen = bufName.len as i32;
  if (bufLen < 6 || (bufPtr as u8*)[0] != '_' || (bufPtr as u8*)[2] != 'b' || (bufPtr as u8*)[3] != 'f' || (bufPtr as u8*)[4] != '_') {
    return StringView.new(0, 0);
  }
  let p1 = (bufPtr as u8*)[1];
  if (p1 != 'q' && p1 != 'g' && p1 != 'c' && p1 != 'p') return StringView.new(0, 0);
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
  return StringView.fromBytes(outPtr, outLen as isize);
}

export function isFilterPredExpr(expr: AstNode?): bool {
  if (expr == null) return false;
  if (expr.kind == NodeKind.Is) return true;
  if (expr.kind == NodeKind.Ident && expr.hasName(StringView.fromCString("it" as usize))) return true;
  if (expr.kind == NodeKind.Binary) {
    if (expr.op == TK_EQEQ || expr.op == TK_NEQ || expr.op == TK_LT || expr.op == TK_LTE ||
        expr.op == TK_GT || expr.op == TK_GTE || expr.op == TK_ANDAND || expr.op == TK_OROR) {
      return true;
    }
    if (isFilterPredExpr(expr.left) || isFilterPredExpr(expr.right)) return true;
  }
  if (expr.kind == NodeKind.Unary || expr.kind == NodeKind.Member || expr.kind == NodeKind.Call) {
    if (isFilterPredExpr(expr.left)) return true;
  }
  return false;
}

export function matchStreamTermKind(name: StringView): i32 {
  let r = matchCompReductionKind(name);
  if (r != 0) return r;
  if (name.equals(StringView.fromCString("toVec" as usize))) {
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
    this.collectFreeCaptures(node.extra, paramHead, innerBound, outBox);
    let ch = node.firstChild;
    while (ch != null) {
      this.collectFreeCaptures(ch, paramHead, innerBound, outBox);
      ch = ch.next;
    }
    return innerBound;
  }

  buildIterLoop(
    varName: StringView,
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
      cp.left = makeIdentView(StringView.fromCString("__pow" as usize), n.line, n.col);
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
    let fnNode = findFnByName(this.prog, cal.nameView());
    if (fnNode == null) return;
    let slotsHead = buildElabCallArgSlots(fnNode.firstChild, false);
    if (slotsHead == null) return;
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

class MutCapVar {
  namePtr: usize;
  nameLen: i32;
  next: MutCapVar?;
}

class MutCapBox {
  head: MutCapVar?;
}

class MutRefMap {
  varPtr: usize;
  varLen: i32;
  refPtr: usize;
  refLen: i32;
  next: MutRefMap?;
}

function isNameInMutCapList(name: StringView, head: MutCapVar?): bool {
  let cur = head;
  while (cur != null) {
    if (name.equals(StringView.new(cur.namePtr, cur.nameLen as isize))) return true;
    cur = cur.next;
  }
  return false;
}

function pushMutCapVar(name: StringView, head: MutCapVar?): MutCapVar? {
  if (name.isEmpty() || (name.data as usize) == 0 || isNameInMutCapList(name, head)) return head;
  let m = MutCapVar {
    namePtr: name.data as usize,
    nameLen: name.len as i32,
    next: head,
  };
  return m;
}

function pushMutRefMap(varName: StringView, refName: StringView, head: MutRefMap?): MutRefMap? {
  if (varName.isEmpty() || (varName.data as usize) == 0) return head;
  let r = MutRefMap {
    varPtr: varName.data as usize,
    varLen: varName.len as i32,
    refPtr: refName.data as usize,
    refLen: refName.len as i32,
    next: head,
  };
  return r;
}

function findMutRefMap(name: StringView, head: MutRefMap?): MutRefMap? {
  let cur = head;
  while (cur != null) {
    if (name.equals(StringView.new(cur.varPtr, cur.varLen as isize))) return cur;
    cur = cur.next;
  }
  return null;
}

function collectMutAssignedInLambdas(node: AstNode?, inLamDepth: i32, lamBound: CaptureBound?, outBox: MutCapBox): CaptureBound? {
  if (node == null) return lamBound;
  let k = node.kind;
  if (k == NodeKind.ComptimeIf) {
    let chosen = node.right if evalComptimeExpr(node.left) != 0 else node.extra;
    if (chosen != null) collectMutAssignedInLambdas(chosen, inLamDepth, lamBound, outBox);
    return lamBound;
  }
  if (k == NodeKind.Lambda) {
    let b = pushCaptureBoundList(node.firstChild, lamBound);
    collectMutAssignedInLambdas(node.right, inLamDepth + 1, b, outBox);
    return lamBound;
  }
  if (k == NodeKind.Block) {
    let b = lamBound;
    let ch = node.firstChild;
    while (ch != null) {
      b = collectMutAssignedInLambdas(ch, inLamDepth, b, outBox);
      ch = ch.next;
    }
    return lamBound;
  }
  if (k == NodeKind.Let) {
    let nr = node.right;
    if (nr != null) collectMutAssignedInLambdas(nr, inLamDepth, lamBound, outBox);
    if (inLamDepth > 0) {
      let b = pushCaptureBound(node.nameView(), lamBound);
      if (node.op == 1 || node.op == 2) b = pushCaptureBoundList(node.firstChild, b);
      return b;
    }
    return lamBound;
  }
  if (k == NodeKind.For) {
    let b = lamBound;
    let ne = node.extra;
    if (ne != null) b = collectMutAssignedInLambdas(ne, inLamDepth, b, outBox);
    collectMutAssignedInLambdas(node.left, inLamDepth, b, outBox);
    collectMutAssignedInLambdas(node.right, inLamDepth, b, outBox);
    collectMutAssignedInLambdas(node.firstChild, inLamDepth, b, outBox);
    return lamBound;
  }
  if (k == NodeKind.ForIn) {
    collectMutAssignedInLambdas(node.left, inLamDepth, lamBound, outBox);
    let b = lamBound;
    if (inLamDepth > 0) {
      b = pushCaptureBound(node.nameView(), b);
      if (node.op == 1 || node.op == 2) b = pushCaptureBoundList(node.firstChild, b);
    }
    collectMutAssignedInLambdas(node.right, inLamDepth, b, outBox);
    return lamBound;
  }
  if (k == NodeKind.Match) {
    collectMutAssignedInLambdas(node.left, inLamDepth, lamBound, outBox);
    let arm = node.firstChild;
    while (arm != null) {
      let b = pushCaptureBound(arm.extView(), lamBound) if inLamDepth > 0 else lamBound;
      if (inLamDepth > 0) {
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
      }
      let ae = arm.extra;
      let ar = arm.right;
      if (ae != null) collectMutAssignedInLambdas(ae, inLamDepth, b, outBox);
      if (ar != null) collectMutAssignedInLambdas(ar, inLamDepth, b, outBox);
      arm = arm.next;
    }
    return lamBound;
  }
  let nl = node.left;
  if (k == NodeKind.Assign && inLamDepth > 0 && nl != null && nl.kind == NodeKind.Ident) {
    let nv = nl.nameView();
    if (!isNameInCaptureBound(nv, lamBound)) {
      outBox.head = pushMutCapVar(nv, outBox.head);
    }
  }
  collectMutAssignedInLambdas(node.left, inLamDepth, lamBound, outBox);
  collectMutAssignedInLambdas(node.right, inLamDepth, lamBound, outBox);
  collectMutAssignedInLambdas(node.extra, inLamDepth, lamBound, outBox);
  let ch = node.firstChild;
  while (ch != null) {
    collectMutAssignedInLambdas(ch, inLamDepth, lamBound, outBox);
    ch = ch.next;
  }
  return lamBound;
}

function makeBoxAllocInitStmts(
  elemTypeNode: AstNode?,
  initExpr: AstNode?,
  refName: StringView,
  prog: AstNode,
  line: i32,
  col: i32
): AstNode {
  let etOpt = cloneAstSubstIdent(elemTypeNode, 0, 0, 0, 0) if elemTypeNode != null else makeElabI32Type(line, col);
  let et = etOpt if etOpt != null else makeElabI32Type(line, col);
  let ptrTy = makeElabPtrTypeNode(et, line, col);
  let szExpr: AstNode? = null;
  if (et.kind == NodeKind.TypeNamed && et.firstChild == null &&
      findTypeDeclByName(prog, et.nameView()) != null) {
    szExpr = makeElabCall1(StringView.fromCString("sizeof" as usize), makeIdent(et.namePtr, et.nameLen, line, col), line, col);
  } else {
    szExpr = makeInt(8, line, col);
  }
  let castAlloc = makeElabCast(makeElabAllocCall(szExpr, line, col), cloneAstSubstIdent(ptrTy, 0, 0, 0, 0), line, col);
  let letRef = makeElabLetView(refName, ptrTy, castAlloc, line, col);
  if (initExpr != null) {
    let initAssign = makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(refName, makeInt(0, line, col), line, col), initExpr, line, col), line, col);
    letRef.next = initAssign;
  }
  return letRef;
}

export extend Elaborator {
  rewriteMutExpr(expr: AstNode?, activeMap: MutRefMap?): void {
    if (expr == null) return;
    let k = expr.kind;
    if (k == NodeKind.Ident) {
      let rm = findMutRefMap(expr.nameView(), activeMap);
      if (rm != null) {
        if (rm.refPtr != 0 && rm.refLen > 0) {
          expr.kind = NodeKind.Index;
          expr.left = makeIdent(rm.refPtr, rm.refLen, expr.line, expr.col);
          expr.right = makeInt(0, expr.line, expr.col);
          expr.namePtr = 0;
          expr.nameLen = 0;
        }
      }
      return;
    }
    if (k == NodeKind.RecordLit) {
      let ch = expr.firstChild;
      while (ch != null) {
        this.rewriteMutExpr(ch, activeMap);
        ch = ch.next;
      }
      return;
    }
    if (k == NodeKind.Prop) {
      this.rewriteMutExpr(expr.right, activeMap);
      return;
    }
    if (k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.PathRec || k == NodeKind.PathInv) {
      this.rewriteMutExpr(expr.left, activeMap);
      return;
    }
    if (k == NodeKind.Lambda) {
      let innerMap = activeMap;
      let p = expr.firstChild;
      while (p != null) {
        innerMap = pushMutRefMap(p.nameView(), StringView.new(0, 0), innerMap);
        p = p.next;
      }
      let er = expr.right;
      if (er != null) {
        if (er.kind == NodeKind.Block) {
          this.rewriteMutStmt(er, null, innerMap);
        } else {
          this.rewriteMutExpr(er, innerMap);
        }
      }
      return;
    }
    if (k == NodeKind.Block) {
      this.rewriteMutStmt(expr, null, activeMap);
      return;
    }
    if (k == NodeKind.Match) {
      this.rewriteMutExpr(expr.left, activeMap);
      let arm = expr.firstChild;
      while (arm != null) {
        let aMap = activeMap;
        if (arm.extLen > 0) aMap = pushMutRefMap(arm.extView(), StringView.new(0, 0), aMap);
        if (arm.op != 3) {
          let bc = arm.firstChild;
          while (bc != null) {
            if (bc.kind == NodeKind.Ident) aMap = pushMutRefMap(bc.nameView(), StringView.new(0, 0), aMap);
            bc = bc.next;
          }
        }
        let ae = arm.extra;
        let ar = arm.right;
        if (ae != null) this.rewriteMutExpr(ae, aMap);
        if (ar != null) this.rewriteMutStmt(ar, null, aMap);
        arm = arm.next;
      }
      return;
    }
    if (k == NodeKind.Comp || k == NodeKind.Query) {
      this.rewriteMutExpr(expr.right, activeMap);
      let qMap = pushMutRefMap(expr.nameView(), StringView.new(0, 0), activeMap);
      this.rewriteMutExpr(expr.left, qMap);
      this.rewriteMutExpr(expr.extra, qMap);
      let ch = expr.firstChild;
      while (ch != null) {
        this.rewriteMutExpr(ch, qMap);
        ch = ch.next;
      }
      return;
    }
    this.rewriteMutExpr(expr.left, activeMap);
    this.rewriteMutExpr(expr.right, activeMap);
    if (k != NodeKind.Cast && k != NodeKind.Is) this.rewriteMutExpr(expr.extra, activeMap);
    let ch = expr.firstChild;
    while (ch != null) {
      this.rewriteMutExpr(ch, activeMap);
      ch = ch.next;
    }
  }

  rewriteMutStmt(stmt: AstNode?, mutCapHead: MutCapVar?, activeMap: MutRefMap?): MutRefMap? {
    if (stmt == null) return activeMap;
    let k = stmt.kind;
    if (k == NodeKind.Block) {
      let savedLoc = this.localHead;
      let curMap = activeMap;
      let prev: AstNode? = null;
      let ch = stmt.firstChild;
      while (ch != null) {
        let nxt = ch.next;
        if (ch.kind == NodeKind.Let && ch.op == 0) {
          let ctn = ch.typeNode;
          let elemTy = ctn if ctn != null else this.inferTypeNodeFromExpr(ch.right);
          this.rewriteMutExpr(ch.right, curMap);
          this.recordElabLocal(ch.nameView(), elemTy, ch.right);
          if (mutCapHead != null && isNameInMutCapList(ch.nameView(), mutCapHead)) {
            let tid = this.freshCompTempId();
            let refName = makeElabTempName('r', 'e', 'f', tid);
            let boxHead = makeBoxAllocInitStmts(elemTy, ch.right, refName, this.prog, ch.line, ch.col);
            let boxTail: AstNode = boxHead;
            while (true) {
              let bnxt = boxTail.next;
              if (bnxt == null) break;
              boxTail = bnxt;
            }
            boxTail.next = nxt;
            if (prev == null) stmt.firstChild = boxHead;
            else prev.next = boxHead;
            this.recordElabLocal(refName, boxHead.typeNode, null);
            curMap = pushMutRefMap(ch.nameView(), refName, curMap);
            prev = boxTail;
            ch = nxt;
            continue;
          }
          curMap = pushMutRefMap(ch.nameView(), StringView.new(0, 0), curMap);
        } else if (ch.kind == NodeKind.Let && ch.op == 1) {
          let cnR = ch.right;
          this.rewriteMutExpr(cnR, curMap);
          let bCur = ch.firstChild;
          let eCur = cnR.firstChild if (cnR != null && cnR.kind == NodeKind.ArrayLit) else null;
          let tupTy = this.inferTypeNodeFromExpr(cnR) if (eCur == null && cnR != null) else null;
          let tElemCur: AstNode? = null;
          if (tupTy != null && tupTy.kind == NodeKind.TypeNamed && tupTy.hasName(StringView.fromCString("Tuple" as usize))) {
            tElemCur = tupTy.firstChild;
          }
          let extraHead: AstNode? = null;
          let extraTail: AstNode? = null;
          while (bCur != null) {
            let elemTy: AstNode? = null;
            if (eCur != null) elemTy = this.inferTypeNodeFromExpr(eCur);
            else if (tElemCur != null) elemTy = cloneAstSubstIdent(tElemCur, 0, 0, 0, 0);
            if (mutCapHead != null && isNameInMutCapList(bCur.nameView(), mutCapHead)) {
              let origName = bCur.nameView();
              let dTid = this.freshCompTempId();
              let tmpBind = makeElabTempName('d', 's', 't', dTid);
              let rTid = this.freshCompTempId();
              let refName = makeElabTempName('r', 'e', 'f', rTid);
              bCur.namePtr = tmpBind.data as usize;
              bCur.nameLen = tmpBind.len as i32;
              if (elemTy == null) elemTy = makeElabI32Type(bCur.line, bCur.col);
              let bHead = makeBoxAllocInitStmts(elemTy, makeIdentView(tmpBind, bCur.line, bCur.col), refName, this.prog, bCur.line, bCur.col);
              let bTail: AstNode = bHead;
              while (true) {
                let bnxt = bTail.next;
                if (bnxt == null) break;
                bTail = bnxt;
              }
              if (extraTail == null) {
                extraHead = bHead;
                extraTail = bTail;
              } else {
                extraTail.next = bHead;
                extraTail = bTail;
              }
              this.recordElabLocal(refName, bHead.typeNode, null);
              curMap = pushMutRefMap(origName, refName, curMap);
            } else {
              this.recordElabLocal(bCur.nameView(), elemTy, eCur);
              curMap = pushMutRefMap(bCur.nameView(), StringView.new(0, 0), curMap);
            }
            if (eCur != null) eCur = eCur.next;
            if (tElemCur != null) tElemCur = tElemCur.next;
            bCur = bCur.next;
          }
          if (extraHead != null && extraTail != null) {
            ch.next = extraHead;
            extraTail.next = nxt;
            prev = extraTail;
            ch = nxt;
            continue;
          }
        } else {
          curMap = this.rewriteMutStmt(ch, mutCapHead, curMap);
        }
        prev = ch;
        ch = nxt;
      }
      this.localHead = savedLoc;
      return activeMap;
    }
    if (k == NodeKind.Let) {
      let sr = stmt.right;
      if (sr != null) this.rewriteMutExpr(sr, activeMap);
      return pushMutRefMap(stmt.nameView(), StringView.new(0, 0), activeMap);
    }
    if (k == NodeKind.ExprStmt || k == NodeKind.Return || k == NodeKind.Throw) {
      this.rewriteMutExpr(stmt.left, activeMap);
      return activeMap;
    }
    if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
      this.rewriteMutExpr(stmt.left, activeMap);
      this.rewriteMutStmt(stmt.right, mutCapHead, activeMap);
      let se = stmt.extra;
      if (se != null) this.rewriteMutStmt(se, mutCapHead, activeMap);
      return activeMap;
    }
    if (k == NodeKind.While || k == NodeKind.With) {
      this.rewriteMutExpr(stmt.left, activeMap);
      this.rewriteMutStmt(stmt.right, mutCapHead, activeMap);
      return activeMap;
    }
    if (k == NodeKind.Defer) {
      this.rewriteMutStmt(stmt.left, mutCapHead, activeMap);
      this.rewriteMutStmt(stmt.right, mutCapHead, activeMap);
      return activeMap;
    }
    if (k == NodeKind.For) {
      let fMap = activeMap;
      let se = stmt.extra;
      if (se != null) fMap = this.rewriteMutStmt(se, null, fMap);
      this.rewriteMutExpr(stmt.left, fMap);
      this.rewriteMutExpr(stmt.right, fMap);
      let sfc = stmt.firstChild;
      if (sfc != null) this.rewriteMutStmt(sfc, mutCapHead, fMap);
      return activeMap;
    }
    if (k == NodeKind.ForIn) {
      this.rewriteMutExpr(stmt.left, activeMap);
      let fMap = activeMap;
      if (stmt.op == 1) {
        let bc = stmt.firstChild;
        while (bc != null) {
          fMap = pushMutRefMap(bc.nameView(), StringView.new(0, 0), fMap);
          bc = bc.next;
        }
      } else {
        fMap = pushMutRefMap(stmt.nameView(), StringView.new(0, 0), fMap);
      }
      this.rewriteMutStmt(stmt.right, mutCapHead, fMap);
      return activeMap;
    }
    if (k == NodeKind.Match) {
      this.rewriteMutExpr(stmt.left, activeMap);
      let arm = stmt.firstChild;
      while (arm != null) {
        let aMap = activeMap;
        if (arm.extLen > 0) aMap = pushMutRefMap(arm.extView(), StringView.new(0, 0), aMap);
        if (arm.op != 3) {
          let bc = arm.firstChild;
          while (bc != null) {
            if (bc.kind == NodeKind.Ident) aMap = pushMutRefMap(bc.nameView(), StringView.new(0, 0), aMap);
            bc = bc.next;
          }
        }
        let ae = arm.extra;
        let ar = arm.right;
        if (ae != null) this.rewriteMutExpr(ae, aMap);
        if (ar != null) this.rewriteMutStmt(ar, mutCapHead, aMap);
        arm = arm.next;
      }
      return activeMap;
    }
    if (k == NodeKind.Try) {
      if (stmt.op == 3) {
        let sl = stmt.left;
        if (sl != null) this.rewriteMutStmt(sl, mutCapHead, activeMap);
      } else {
        this.rewriteMutExpr(stmt.left, activeMap);
      }
      let tMap = activeMap;
      if (stmt.nameLen > 0) tMap = pushMutRefMap(stmt.nameView(), StringView.new(0, 0), tMap);
      let sr = stmt.right;
      if (sr != null) this.rewriteMutStmt(sr, mutCapHead, tMap);
      return activeMap;
    }
    this.rewriteMutExpr(stmt, activeMap);
    return activeMap;
  }

  boxMutCapturedInFn(fn: AstNode?): void {
    if (fn == null) return;
    let body = fn.right;
    if (body == null || body.kind != NodeKind.Block) return;
    let mutCapBox = MutCapBox { head: null };
    collectMutAssignedInLambdas(body, 0, null, mutCapBox);
    let mutCapHead = mutCapBox.head;
    if (mutCapHead == null) return;

    let savedLoc = this.localHead;
    let activeMap: MutRefMap? = null;
    let prependHead: AstNode? = null;
    let prependTail: AstNode? = null;
    let p = fn.firstChild;
    while (p != null) {
      if (p.kind == NodeKind.Param && isNameInMutCapList(p.nameView(), mutCapHead)) {
        let tid = this.freshCompTempId();
        let refName = makeElabTempName('r', 'e', 'f', tid);
        let boxHead = makeBoxAllocInitStmts(p.typeNode, makeIdent(p.namePtr, p.nameLen, p.line, p.col), refName, this.prog, p.line, p.col);
        let boxTail: AstNode = boxHead;
        while (true) {
          let bnxt = boxTail.next;
          if (bnxt == null) break;
          boxTail = bnxt;
        }
        if (prependTail == null) {
          prependHead = boxHead;
          prependTail = boxTail;
        } else {
          prependTail.next = boxHead;
          prependTail = boxTail;
        }
        this.recordElabLocal(refName, boxHead.typeNode, null);
        activeMap = pushMutRefMap(p.nameView(), refName, activeMap);
      }
      p = p.next;
    }

    this.rewriteMutStmt(body, mutCapHead, activeMap);
    this.localHead = savedLoc;

    if (prependHead != null && prependTail != null) {
      prependTail.next = body.firstChild;
      body.firstChild = prependHead;
    }
  }
}
