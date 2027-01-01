// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { exit } from "@modelscript/std/sys/bootstrap/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  DECL_FLAG_GETTER,
  DECL_FLAG_SETTER,
  NodeKind,
  appendChild,
  makeBool,
  makeIdent,
  makeIdentView,
  makeInt,
  makeLet,
  makeLetView,
  makeType,
  newNode,
} from "../ir/ast";
import { diagErrorAt, diagErrorAtFileId, diagErrorAtFileIdSpan } from "../diag";
import { getCheckerExitOnError } from "../check/diag";
import { inferLambdaFromExpectedCallType } from "../check/infer-lambda";
import { cloneAstTree } from "../ir/clone";
import {
  TK_AMP,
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
  TK_PERCENT,
  TK_PERCENTEQ,
  TK_PLUS,
  TK_PLUSEQ,
  TK_QUESTION,
  TK_SLASH,
  TK_SLASHEQ,
  TK_STAR,
  TK_STAREQ,
} from "../parse/tokens";
import {
  EnumVariantInfo,
  countFnsByName,
  declHasDerive,
  findAccessorFnByName,
  findDeclByKindAndName,
  findFnByName,
  findMethodFnByName,
  findTraitAccessorFnInProg,
  findTypeDeclByName,
  hasFnByName,
  hasImplForTraitAndType,
  hasMethodFnByName,
  joinAccessorMethodName,
  joinMethodName,
  makeVariantFieldName,
} from "./decls";
import {
  AstNodeBox,
  ElabCallArgSlot,
  Elaborator,
  LambdaBinding,
  buildElabCallArgSlots,
  buildRangeLoop,
  buildRangeLoopCmp,
  cloneAstSubstIdent,
  emitElabPackPtrCaptureSlot,
  isElabF32TypeNode,
  isElabF64TypeNode,
  isElabFnTypeNode,
  isElabOptTypeNode,
  isElabPtrOrRefCaptureType,
  isElabVoidTypeNode,
  isFilterPredExpr,
  isLikelyFloatExpr,
  makeElabAllocCall,
  makeElabAssign,
  makeElabBin,
  makeElabCall1,
  makeElabCast,
  makeElabDoubleTempName,
  makeElabExprStmt,
  makeElabF32Type,
  makeElabF64Type,
  makeElabFloat,
  makeElabFnTypeNode,
  makeElabI32Type,
  makeElabI64PtrType,
  makeElabI64Type,
  makeElabIdx,
  makeElabLetView,
  makeElabNull,
  makeElabPtrType,
  makeElabTempName,
  makeElabU8PtrType,
  makeElabUsizeType,
  matchCompReductionKind,
  matchElabBufCounterName,
  matchStreamTermKind,
  stripElabModPrefix,
  unwrapElabOptTypeNode,
  unwrapElabPtrOrOptType,
} from "./util";
import {
  ensureTupleStruct,
  isTupStructName,
  makeTupFieldName,
} from "./index";
import { getSimdBroadcast } from "../passes/alloc-config";
import {} from "./queries";

class MatchArmRev {
  node: AstNode;
  prev: MatchArmRev?;
}

class OptChainLink {
  node: AstNode;
  next: OptChainLink?;
}

class CellNameNode {
  namePtr: usize;
  nameLen: i32;
  next: CellNameNode?;
}

class CellNameBox {
  head: CellNameNode?;
}

class CellVarMap {
  varPtr: usize;
  varLen: i32;
  cellPtr: usize;
  cellLen: i32;
  next: CellVarMap?;
}

function makeAccessorMethodMemberName(isSetter: bool, prop: String): String {
  let pLen = prop.len as i32;
  let total = 5 + pLen;
  let buf = alloc(total + 1);
  let tag = "_set_" as usize if isSetter else "_get_" as usize;
  copyBytes(buf, tag, 5);
  copyBytes(buf + 5, prop.data as usize, pLen as usize);
  unsafe { (buf as u8*)[total] = 0 as u8;
  return String.fromBytes(buf as u8*, total as isize); }
}

function hasAccessorMethodPrefix(name: String): bool {
  return name.startsWith(String.fromCString("_get_" as usize)) ||
    name.startsWith(String.fromCString("_set_" as usize));
}

function typeDeclHasField(prog: AstNode, typeName: String, fieldName: String): bool {
  let fPtr = fieldName.data as usize;
  let fLen = fieldName.len as i32;
  let curName = typeName;
  let steps = 0;
  while (curName.len > 0 && steps < 32) {
    let decl = findTypeDeclByName(prog, curName);
    if (decl == null) break;
    let ch = decl.firstChild;
    while (ch != null) {
      if ((ch.kind == NodeKind.Field || ch.kind == NodeKind.Prop) && ch.nameLen == fLen && bytesSliceEqual(ch.namePtr, fLen, fPtr, fLen)) {
        return true;
      }
      ch = ch.next;
    }
    let baseRef = decl.right;
    if (decl.kind == NodeKind.Class && baseRef != null && (baseRef.kind == NodeKind.TypeNamed || baseRef.kind == NodeKind.Ident)) {
      curName = baseRef.nameView();
      steps += 1;
    } else {
      break;
    }
  }
  return false;
}

function findTypeAccessorFn(prog: AstNode, typeName: String, isSetter: bool, propName: String): AstNode? {
  let flag = DECL_FLAG_SETTER if isSetter else DECL_FLAG_GETTER;
  let curName = typeName;
  let steps = 0;
  while (curName.len > 0 && steps < 32) {
    let fnNode = findAccessorFnByName(prog, curName, isSetter, propName);
    if (fnNode != null && (fnNode.op & flag) != 0) {
      return fnNode;
    }
    let decl = findTypeDeclByName(prog, curName);
    let baseRef = decl.right if decl != null else null;
    if (decl != null && decl.kind == NodeKind.Class && baseRef != null && (baseRef.kind == NodeKind.TypeNamed || baseRef.kind == NodeKind.Ident)) {
      curName = baseRef.nameView();
      steps += 1;
    } else {
      break;
    }
  }
  return findTraitAccessorFnInProg(prog, typeName, isSetter, propName);
}

function compoundAssignToBinOp(op: i32): i32 {
  if (op == TK_PLUSEQ) return TK_PLUS;
  if (op == TK_MINUSEQ) return TK_MINUS;
  if (op == TK_STAREQ) return TK_STAR;
  if (op == TK_SLASHEQ) return TK_SLASH;
  if (op == TK_PERCENTEQ) return TK_PERCENT;
  return 0;
}

function isTypeNodeInParamList(ty: AstNode?, paramHead: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return false;
  let p = paramHead;
  while (p != null) {
    if (p.nameView().equals(ty.nameView())) return true;
    p = p.next;
  }
  return false;
}

function typeContainsUnresolvedParam(ty: AstNode?, paramHead: AstNode?, depth: i32): bool {
  if (ty == null || paramHead == null || depth > 16) return false;
  if (isTypeNodeInParamList(ty, paramHead)) return true;
  if (typeContainsUnresolvedParam(ty.right, paramHead, depth + 1)) return true;
  let ch = ty.firstChild;
  while (ch != null) {
    if (typeContainsUnresolvedParam(ch, paramHead, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function substElabTypeParams(ty: AstNode?, paramHead: AstNode?, argHead: AstNode?, depth: i32): AstNode? {
  if (ty == null || depth > 16) return null;
  if (ty.kind == NodeKind.TypeNamed && ty.firstChild == null && paramHead != null && argHead != null) {
    let p: AstNode? = paramHead;
    let a: AstNode? = argHead;
    while (p != null && a != null) {
      if (p.nameView().equals(ty.nameView())) {
        return cloneAstSubstIdent(a, 0, 0, 0, 0);
      }
      p = p.next;
      a = a.next;
    }
  }
  let cp = newNode(ty.kind, ty.line, ty.col);
  cp.op = ty.op;
  cp.intVal = ty.intVal;
  cp.namePtr = ty.namePtr;
  cp.nameLen = ty.nameLen;
  cp.extPtr = ty.extPtr;
  cp.extLen = ty.extLen;
  if (ty.right != null) cp.right = substElabTypeParams(ty.right, paramHead, argHead, depth + 1);
  let ch = ty.firstChild;
  while (ch != null) {
    let sub = substElabTypeParams(ch, paramHead, argHead, depth + 1);
    if (sub != null) appendChild(cp, sub);
    ch = ch.next;
  }
  return cp;
}

let gLastCellBoxedFn: AstNode? = null;

export function setLastCellBoxedFn(fn: AstNode?): void {
  gLastCellBoxedFn = fn;
}

function isNameInCellList(name: String, head: CellNameNode?): bool {
  let cur = head;
  while (cur != null) {
    if (name.equals(String.new(cur.namePtr, cur.nameLen as isize))) return true;
    cur = cur.next;
  }
  return false;
}

function pushCellName(name: String, head: CellNameNode?): CellNameNode? {
  if (name.isEmpty() || (name.data as usize) == 0 || isNameInCellList(name, head)) return head;
  return CellNameNode {
    namePtr: name.data as usize,
    nameLen: name.len as i32,
    next: head,
  };
}

function pushCellBoundList(first: AstNode?, head: CellNameNode?): CellNameNode? {
  let b = head;
  let cur = first;
  while (cur != null) {
    b = pushCellName(cur.nameView(), b);
    cur = cur.next;
  }
  return b;
}

function pushCellVarMap(varName: String, cellName: String, head: CellVarMap?): CellVarMap? {
  if (varName.isEmpty() || (varName.data as usize) == 0) return head;
  return CellVarMap {
    varPtr: varName.data as usize,
    varLen: varName.len as i32,
    cellPtr: cellName.data as usize,
    cellLen: cellName.len as i32,
    next: head,
  };
}

function findCellVarMap(name: String, head: CellVarMap?): CellVarMap? {
  let cur = head;
  while (cur != null) {
    if (name.equals(String.new(cur.varPtr, cur.varLen as isize))) return cur;
    cur = cur.next;
  }
  return null;
}

function isPointerOrRefCaptureType(prog: AstNode, ty: AstNode?): bool {
  return isElabPtrOrRefCaptureType(prog, ty);
}

function emitPackPtrCaptureSlot(
  hoistBlk: AstNode,
  cbName: String,
  slotIdx: i32,
  valExpr: AstNode,
  line: i32,
  col: i32
): void {
  emitElabPackPtrCaptureSlot(hoistBlk, cbName, slotIdx, valExpr, line, col);
}

function appendCellTypeMangle(buf: usize, startPos: i32, ty: AstNode?): i32 {
  let pos = startPos;
  if (pos >= 210) return pos;
  if (ty == null) {
    copyBytes(buf + (pos as usize), "i32" as usize, 3);
    return pos + 3;
  }
  if (isElabFnTypeNode(ty)) {
    copyBytes(buf + (pos as usize), "fn" as usize, 2);
    pos += 2;
    let pc = ty.firstChild;
    while (pc != null && pos < 200) {
      unsafe { (buf as u8*)[pos] = '_' as u8; }
      pos += 1;
      pos = appendCellTypeMangle(buf, pos, pc);
      pc = pc.next;
    }
    if (pos < 200) {
      copyBytes(buf + (pos as usize), "_r_" as usize, 3);
      pos += 3;
      let retTy = ty.right;
      if (retTy != null) {
        pos = appendCellTypeMangle(buf, pos, retTy);
      } else {
        copyBytes(buf + (pos as usize), "void" as usize, 4);
        pos += 4;
      }
    }
    return pos;
  }
  if (ty.kind == NodeKind.TypeNamed && ty.nameLen > 0) {
    let nlen = ty.nameLen;
    if (pos + nlen >= 210) nlen = 210 - pos;
    if (nlen > 0) {
      copyBytes(buf + (pos as usize), ty.namePtr, nlen as usize);
      pos += nlen;
    }
    let tc = ty.firstChild;
    while (tc != null && pos < 205) {
      unsafe { (buf as u8*)[pos] = '_' as u8; }
      pos += 1;
      pos = appendCellTypeMangle(buf, pos, tc);
      tc = tc.next;
    }
    let tr = ty.right;
    if (tr != null && pos < 205) {
      unsafe { (buf as u8*)[pos] = '_' as u8; }
      pos += 1;
      if (tr.kind == NodeKind.Int) {
        let numV = tr.intVal;
        if (numV < 0) numV = 0;
        let rev = alloc(16);
        let rn = 0;
        if (numV == 0) {
          unsafe { (rev as u8*)[0] = '0' as u8; }
          rn = 1;
        } else {
          while (numV > 0 && rn < 15) {
            unsafe { (rev as u8*)[rn] = ('0' + (numV % 10)) as u8; }
            numV = numV / 10;
            rn += 1;
          }
        }
        while (rn > 0 && pos < 210) {
          rn -= 1;
          unsafe { (buf as u8*)[pos] = (rev as u8*)[rn]; }
          pos += 1;
        }
      } else {
        pos = appendCellTypeMangle(buf, pos, tr);
      }
    }
    return pos;
  }
  copyBytes(buf + (pos as usize), "i32" as usize, 3);
  return pos + 3;
}

function ensureCellClass(prog: AstNode, elemTy: AstNode?, line: i32, col: i32): String {
  let etOpt = cloneAstSubstIdent(elemTy, 0, 0, 0, 0) if elemTy != null else makeElabI32Type(line, col);
  let et = etOpt if etOpt != null else makeElabI32Type(line, col);
  let buf = alloc(256);
  copyBytes(buf, "__Cell_" as usize, 7);
  let pos = appendCellTypeMangle(buf, 7, et);
  unsafe { (buf as u8*)[pos] = 0 as u8;
  let cellName = String.fromBytes(buf as u8*, pos as isize);

  let existingCell = findDeclByKindAndName(prog, NodeKind.Class, cellName);
  if (existingCell != null) {
    return existingCell.nameView();
  }

  let cls = newNode(NodeKind.Class, line, col);
  cls.namePtr = buf;
  cls.nameLen = pos;
  let fld = newNode(NodeKind.Field, line, col);
  fld.namePtr = "val" as usize;
  fld.nameLen = 3;
  fld.typeNode = cloneAstSubstIdent(et, 0, 0, 0, 0);
  appendChild(cls, fld);
  appendChild(prog, cls);

  let ctorName = joinMethodName(cellName, String.fromCString("constructor" as usize));
  let ctorFn = newNode(NodeKind.Fn, line, col);
  ctorFn.namePtr = ctorName.data as usize;
  ctorFn.nameLen = ctorName.len as i32;
  let pThis = newNode(NodeKind.Param, line, col);
  pThis.namePtr = "this" as usize;
  pThis.nameLen = 4;
  pThis.typeNode = makeType(buf, pos, line, col);
  appendChild(ctorFn, pThis);
  let pVal = newNode(NodeKind.Param, line, col);
  pVal.namePtr = "v" as usize;
  pVal.nameLen = 1;
  pVal.typeNode = cloneAstSubstIdent(et, 0, 0, 0, 0);
  appendChild(ctorFn, pVal);
  let ctorBlk = newNode(NodeKind.Block, line, col);
  let thisVal = newNode(NodeKind.Member, line, col);
  thisVal.left = makeIdent("this" as usize, 4, line, col);
  thisVal.namePtr = "val" as usize;
  thisVal.nameLen = 3;
  appendChild(ctorBlk, makeElabExprStmt(makeElabAssign(TK_EQ, thisVal, makeIdent("v" as usize, 1, line, col), line, col), line, col));
  ctorFn.right = ctorBlk;
  appendChild(prog, ctorFn);

  return cellName; }
}

function astHasLambda(node: AstNode?): bool {
  if (node == null) return false;
  if (node.kind == NodeKind.Lambda) return true;
  if (astHasLambda(node.left)) return true;
  if (astHasLambda(node.right)) return true;
  if (node.kind != NodeKind.Cast && node.kind != NodeKind.Is && astHasLambda(node.extra)) return true;
  let ch = node.firstChild;
  while (ch != null) {
    if (astHasLambda(ch)) return true;
    ch = ch.next;
  }
  return false;
}

function collectCapturedInLambdas(node: AstNode?, inLamDepth: i32, lamBound: CellNameNode?, outBox: CellNameBox): CellNameNode? {
  if (node == null) return lamBound;
  let k = node.kind;
  if (k == NodeKind.Lambda) {
    let b = pushCellBoundList(node.firstChild, lamBound);
    collectCapturedInLambdas(node.right, inLamDepth + 1, b, outBox);
    return lamBound;
  }
  if (k == NodeKind.Block) {
    let b = lamBound;
    let ch = node.firstChild;
    while (ch != null) {
      b = collectCapturedInLambdas(ch, inLamDepth, b, outBox);
      ch = ch.next;
    }
    return lamBound;
  }
  if (k == NodeKind.Let) {
    let nr = node.right;
    if (nr != null) collectCapturedInLambdas(nr, inLamDepth, lamBound, outBox);
    if (inLamDepth > 0) {
      let b = pushCellName(node.nameView(), lamBound);
      if (node.op == 1 || node.op == 2) b = pushCellBoundList(node.firstChild, b);
      return b;
    }
    return lamBound;
  }
  if (k == NodeKind.For) {
    let b = lamBound;
    let ne = node.extra;
    if (ne != null) b = collectCapturedInLambdas(ne, inLamDepth, b, outBox);
    collectCapturedInLambdas(node.left, inLamDepth, b, outBox);
    collectCapturedInLambdas(node.right, inLamDepth, b, outBox);
    collectCapturedInLambdas(node.firstChild, inLamDepth, b, outBox);
    return lamBound;
  }
  if (k == NodeKind.ForIn) {
    collectCapturedInLambdas(node.left, inLamDepth, lamBound, outBox);
    let b = lamBound;
    if (inLamDepth > 0) {
      b = pushCellName(node.nameView(), b);
      if (node.op == 1 || node.op == 2) b = pushCellBoundList(node.firstChild, b);
    }
    collectCapturedInLambdas(node.right, inLamDepth, b, outBox);
    return lamBound;
  }
  if (k == NodeKind.Match) {
    collectCapturedInLambdas(node.left, inLamDepth, lamBound, outBox);
    let arm = node.firstChild;
    while (arm != null) {
      let b = pushCellName(arm.extView(), lamBound) if inLamDepth > 0 else lamBound;
      if (inLamDepth > 0) {
        if (arm.op == 3) {
          let alt = arm.firstChild;
          while (alt != null) {
            b = pushCellName(alt.extView(), b);
            let bc = alt.firstChild;
            while (bc != null) {
              if (bc.kind == NodeKind.Ident) b = pushCellName(bc.nameView(), b);
              bc = bc.next;
            }
            alt = alt.next;
          }
        } else {
          let bc = arm.firstChild;
          while (bc != null) {
            if (bc.kind == NodeKind.Ident) b = pushCellName(bc.nameView(), b);
            bc = bc.next;
          }
        }
      }
      collectCapturedInLambdas(arm.extra, inLamDepth, b, outBox);
      collectCapturedInLambdas(arm.right, inLamDepth, b, outBox);
      arm = arm.next;
    }
    return lamBound;
  }
  if (k == NodeKind.Try) {
    collectCapturedInLambdas(node.left, inLamDepth, lamBound, outBox);
    let b = lamBound;
    if (inLamDepth > 0 && node.nameLen > 0) {
      b = pushCellName(node.nameView(), b);
    }
    collectCapturedInLambdas(node.right, inLamDepth, b, outBox);
    return lamBound;
  }
  if (k == NodeKind.Ident) {
    if (inLamDepth > 0 && !isNameInCellList(node.nameView(), lamBound)) {
      outBox.head = pushCellName(node.nameView(), outBox.head);
    }
    return lamBound;
  }
  if (k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.PathRec || k == NodeKind.PathInv) {
    collectCapturedInLambdas(node.left, inLamDepth, lamBound, outBox);
    return lamBound;
  }
  if (k == NodeKind.Prop) {
    collectCapturedInLambdas(node.right, inLamDepth, lamBound, outBox);
    return lamBound;
  }
  if (k == NodeKind.RecordLit) {
    let ch = node.firstChild;
    while (ch != null) {
      collectCapturedInLambdas(ch, inLamDepth, lamBound, outBox);
      ch = ch.next;
    }
    return lamBound;
  }
  if (k == NodeKind.Cast || k == NodeKind.Is) {
    collectCapturedInLambdas(node.left, inLamDepth, lamBound, outBox);
    return lamBound;
  }
  if (k == NodeKind.Comp || k == NodeKind.Query) {
    collectCapturedInLambdas(node.right, inLamDepth, lamBound, outBox);
    let b = pushCellName(node.nameView(), lamBound) if inLamDepth > 0 else lamBound;
    collectCapturedInLambdas(node.left, inLamDepth, b, outBox);
    collectCapturedInLambdas(node.extra, inLamDepth, b, outBox);
    let ch = node.firstChild;
    while (ch != null) {
      collectCapturedInLambdas(ch, inLamDepth, b, outBox);
      ch = ch.next;
    }
    return lamBound;
  }
  collectCapturedInLambdas(node.left, inLamDepth, lamBound, outBox);
  collectCapturedInLambdas(node.right, inLamDepth, lamBound, outBox);
  collectCapturedInLambdas(node.extra, inLamDepth, lamBound, outBox);
  let ch = node.firstChild;
  while (ch != null) {
    collectCapturedInLambdas(ch, inLamDepth, lamBound, outBox);
    ch = ch.next;
  }
  return lamBound;
}

function collectAssignedVarsInFn(node: AstNode?, inLamDepth: i32, lamBound: CellNameNode?, outBox: CellNameBox): CellNameNode? {
  if (node == null) return lamBound;
  let k = node.kind;
  if (k == NodeKind.Lambda) {
    let b = pushCellBoundList(node.firstChild, lamBound);
    collectAssignedVarsInFn(node.right, inLamDepth + 1, b, outBox);
    return lamBound;
  }
  if (k == NodeKind.Block) {
    let b = lamBound;
    let ch = node.firstChild;
    while (ch != null) {
      b = collectAssignedVarsInFn(ch, inLamDepth, b, outBox);
      ch = ch.next;
    }
    return lamBound;
  }
  if (k == NodeKind.Let) {
    let nr = node.right;
    if (nr != null) collectAssignedVarsInFn(nr, inLamDepth, lamBound, outBox);
    if (inLamDepth > 0) {
      let b = pushCellName(node.nameView(), lamBound);
      if (node.op == 1 || node.op == 2) b = pushCellBoundList(node.firstChild, b);
      return b;
    }
    return lamBound;
  }
  if (k == NodeKind.For) {
    let b = lamBound;
    let ne = node.extra;
    if (ne != null) b = collectAssignedVarsInFn(ne, inLamDepth, b, outBox);
    collectAssignedVarsInFn(node.left, inLamDepth, b, outBox);
    collectAssignedVarsInFn(node.right, inLamDepth, b, outBox);
    collectAssignedVarsInFn(node.firstChild, inLamDepth, b, outBox);
    return lamBound;
  }
  if (k == NodeKind.ForIn) {
    collectAssignedVarsInFn(node.left, inLamDepth, lamBound, outBox);
    let b = lamBound;
    if (inLamDepth > 0) {
      b = pushCellName(node.nameView(), b);
      if (node.op == 1 || node.op == 2) b = pushCellBoundList(node.firstChild, b);
    }
    collectAssignedVarsInFn(node.right, inLamDepth, b, outBox);
    return lamBound;
  }
  if (k == NodeKind.Match) {
    collectAssignedVarsInFn(node.left, inLamDepth, lamBound, outBox);
    let arm = node.firstChild;
    while (arm != null) {
      let b = pushCellName(arm.extView(), lamBound) if inLamDepth > 0 else lamBound;
      if (inLamDepth > 0) {
        if (arm.op == 3) {
          let alt = arm.firstChild;
          while (alt != null) {
            b = pushCellName(alt.extView(), b);
            let bc = alt.firstChild;
            while (bc != null) {
              if (bc.kind == NodeKind.Ident) b = pushCellName(bc.nameView(), b);
              bc = bc.next;
            }
            alt = alt.next;
          }
        } else {
          let bc = arm.firstChild;
          while (bc != null) {
            if (bc.kind == NodeKind.Ident) b = pushCellName(bc.nameView(), b);
            bc = bc.next;
          }
        }
      }
      collectAssignedVarsInFn(arm.extra, inLamDepth, b, outBox);
      collectAssignedVarsInFn(arm.right, inLamDepth, b, outBox);
      arm = arm.next;
    }
    return lamBound;
  }
  if (k == NodeKind.Try) {
    collectAssignedVarsInFn(node.left, inLamDepth, lamBound, outBox);
    let b = lamBound;
    if (inLamDepth > 0 && node.nameLen > 0) {
      b = pushCellName(node.nameView(), b);
    }
    collectAssignedVarsInFn(node.right, inLamDepth, b, outBox);
    return lamBound;
  }
  let nl = node.left;
  if (k == NodeKind.Assign && nl != null && nl.kind == NodeKind.Ident) {
    if (inLamDepth == 0 || !isNameInCellList(nl.nameView(), lamBound)) {
      outBox.head = pushCellName(nl.nameView(), outBox.head);
    }
  }
  collectAssignedVarsInFn(node.left, inLamDepth, lamBound, outBox);
  collectAssignedVarsInFn(node.right, inLamDepth, lamBound, outBox);
  if (k != NodeKind.Cast && k != NodeKind.Is) collectAssignedVarsInFn(node.extra, inLamDepth, lamBound, outBox);
  let ch = node.firstChild;
  while (ch != null) {
    collectAssignedVarsInFn(ch, inLamDepth, lamBound, outBox);
    ch = ch.next;
  }
  return lamBound;
}

function isVarCapturedInStmtList(name: String, firstStmt: AstNode?): bool {
  let capBox = CellNameBox { head: null };
  let cur = firstStmt;
  while (cur != null) {
    collectCapturedInLambdas(cur, 0, null, capBox);
    if (isNameInCellList(name, capBox.head)) return true;
    cur = cur.next;
  }
  return false;
}

function hasStringViewDecl(prog: AstNode?): bool {
  if (prog == null) return false;
  let d = findTypeDeclByName(prog, String.fromCString("String" as usize));
  return d != null && d.kind == NodeKind.Struct;
}

function isStringViewTypeNodeElab(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed || ty.firstChild != null) return false;
  return (
    ty.hasName(String.fromCString("String" as usize))
  );
}

function isStringCoercionBinOp(op: i32): bool {
  return (
    op == TK_PLUS ||
    op == TK_EQEQ ||
    op == TK_NEQ ||
    op == TK_LT ||
    op == TK_LTE ||
    op == TK_GT ||
    op == TK_GTE
  );
}

function coerceStrToStringViewElab(strNode: AstNode): void {
  let line = strNode.line;
  let col = strNode.col;
  let byteLen = strNode.nameLen;
  let sCopy = newNode(NodeKind.Str, line, col);
  sCopy.fileId = strNode.fileId;
  sCopy.namePtr = strNode.namePtr;
  sCopy.nameLen = byteLen;

  let castN = makeElabCast(sCopy, makeElabU8PtrType(line, col), line, col);
  let pData = newNode(NodeKind.Prop, line, col);
  pData.fileId = strNode.fileId;
  pData.namePtr = "data" as usize;
  pData.nameLen = 4;
  pData.right = castN;

  let pLen = newNode(NodeKind.Prop, line, col);
  pLen.fileId = strNode.fileId;
  pLen.namePtr = "len" as usize;
  pLen.nameLen = 3;
  pLen.right = makeElabCast(makeInt(byteLen, line, col), makeType("isize" as usize, 5, line, col), line, col);

  strNode.kind = NodeKind.RecordLit;
  strNode.op = 0;
  strNode.intVal = 0;
  strNode.left = makeIdent("String" as usize, 6, line, col);
  strNode.right = null;
  strNode.extra = null;
  strNode.namePtr = 0;
  strNode.nameLen = 0;
  strNode.firstChild = null;
  appendChild(strNode, pData);
  appendChild(strNode, pLen);
}

function coerceStrOrTernaryToStringViewElab(node: AstNode?, depth: i32): void {
  if (node == null || depth > 16) return;
  if (node.kind == NodeKind.Str) {
    coerceStrToStringViewElab(node);
    return;
  }
  if (node.kind == NodeKind.Ternary) {
    coerceStrOrTernaryToStringViewElab(node.right, depth + 1);
    coerceStrOrTernaryToStringViewElab(node.extra, depth + 1);
  }
}

function matchElabTypeParamFromArg(paramTy: AstNode?, argTy: AstNode?, tpName: String, depth: i32): AstNode? {
  if (paramTy == null || argTy == null || depth > 12) return null;
  if (paramTy.kind == NodeKind.TypeNamed && paramTy.firstChild == null && paramTy.hasName(tpName)) {
    return cloneAstSubstIdent(argTy, 0, 0, 0, 0);
  }
  if (paramTy.kind == NodeKind.TypeNamed && argTy.kind == NodeKind.TypeNamed && paramTy.hasName(argTy.nameView())) {
    let pc = paramTy.firstChild;
    let ac = argTy.firstChild;
    while (pc != null && ac != null) {
      let m = matchElabTypeParamFromArg(pc, ac, tpName, depth + 1);
      if (m != null) return m;
      pc = pc.next;
      ac = ac.next;
    }
    if (paramTy.right != null && argTy.right != null) {
      return matchElabTypeParamFromArg(paramTy.right, argTy.right, tpName, depth + 1);
    }
  }
  return null;
}

function typeImplementsDisplay(prog: AstNode, typeName: String): bool {
  let dispName = String.fromCString("Display" as usize);
  let found = false;
  let decl = findTypeDeclByName(prog, typeName);
  if (decl != null && (decl.kind == NodeKind.Struct || decl.kind == NodeKind.Class || decl.kind == NodeKind.Enum)) {
    if (declHasDerive(decl, dispName)) {
      found = true;
    } else {
      let t = decl.typeNode;
      while (t != null) {
        if (t.kind == NodeKind.TypeNamed && t.hasName(dispName)) {
          found = true;
          break;
        }
        t = t.next;
      }
    }
  }
  if (!found) {
    found = hasImplForTraitAndType(prog, dispName, typeName);
  }
  if (!found) return false;
  return hasMethodFnByName(prog, typeName, String.fromCString("toString" as usize));
}

function emitNonDisplayTemplateError(fileId: i32, line: i32, col: i32, typeName: String): void {
  let mb = new ByteBuffer(96);
  mb.writeString("cannot interpolate value of type '" as u8*);
  if (typeName.len > 0) mb.writeView(typeName);
  else mb.writeString("<unknown>" as u8*);
  mb.writeString("' in template string: type does not implement 'Display'" as u8*);
  diagErrorAtFileId(fileId, line, col, mb.toView());
}

const BC_ELEM_UNKNOWN: i32 = 0;
const BC_ELEM_I32: i32 = 1;
const BC_ELEM_F32: i32 = 2;
const BC_ELEM_F64: i32 = 3;
const BC_ELEM_OTHER: i32 = 4;

const BC_LEAF_SCALAR: i32 = 0;
const BC_LEAF_ARRAY: i32 = 1;
const BC_LEAF_SLICE: i32 = 2;

const BC_SIMD_NONE: i32 = 0;
const BC_SIMD_F32X4: i32 = 1;
const BC_SIMD_F64X2: i32 = 2;

class BcTree {
  isOp: bool;
  op: i32;
  isPow: bool;
  left: BcTree?;
  right: BcTree?;
  leafKind: i32;
  elemKind: i32;
  arrLen: i32;
  valName: String;
  splatName: String;
  line: i32;
  col: i32;
}

class BcScanState {
  staticLen: i32;
  lenVar: String;
  hasArrayLeaf: bool;
  canSimd: bool;
  sawF64: bool;
  sawF32: bool;
  sawOtherElem: bool;
  sawScalarNonF64: bool;
  sawScalarNonF32: bool;
  sawAnyFloatLit: bool;
}

function isBroadcastArithOp(op: i32): bool {
  return op == TK_PLUS || op == TK_MINUS || op == TK_STAR || op == TK_SLASH;
}

function isBroadcastBinNode(expr: AstNode?): bool {
  if (expr == null) return false;
  if (expr.kind == NodeKind.Binary && expr.intVal == 1) return true;
  if (expr.kind == NodeKind.Call) {
    let cal = expr.left;
    let a0 = expr.firstChild;
    if (
      cal != null &&
      cal.kind == NodeKind.Ident &&
      cal.hasName(String.fromCString("__bpow" as usize)) &&
      a0 != null &&
      a0.next != null
    ) {
      return true;
    }
  }
  return false;
}

function bcScalarElemFromTypeNode(tn: AstNode?): i32 {
  if (tn == null || tn.kind != NodeKind.TypeNamed) return BC_ELEM_UNKNOWN;
  if (tn.hasName(String.fromCString("f64" as usize))) return BC_ELEM_F64;
  if (tn.hasName(String.fromCString("f32" as usize))) return BC_ELEM_F32;
  if (tn.hasName(String.fromCString("i32" as usize))) return BC_ELEM_I32;
  return BC_ELEM_OTHER;
}

function bcIsSliceTypeNode(tn: AstNode?): bool {
  if (tn == null || tn.kind != NodeKind.TypeNamed) return false;
  let nv = tn.nameView();
  return nv.equals(String.fromCString("Slice" as usize)) || nv.startsWith(String.fromCString("Slice__" as usize));
}

function bcContainerElemFromTypeNode(tn: AstNode?): i32 {
  if (tn == null || tn.kind != NodeKind.TypeNamed) return BC_ELEM_UNKNOWN;
  let nv = tn.nameView();
  if (nv.equals(String.fromCString("ptr" as usize)) || nv.equals(String.fromCString("Slice" as usize))) {
    return bcScalarElemFromTypeNode(tn.firstChild);
  }
  if (nv.equals(String.fromCString("Slice__f64" as usize))) return BC_ELEM_F64;
  if (nv.equals(String.fromCString("Slice__f32" as usize))) return BC_ELEM_F32;
  if (nv.equals(String.fromCString("Slice__i32" as usize))) return BC_ELEM_I32;
  return BC_ELEM_UNKNOWN;
}

function bcIsPtrTypeNode(tn: AstNode?): bool {
  if (tn == null || tn.kind != NodeKind.TypeNamed) return false;
  return tn.hasName(String.fromCString("ptr" as usize));
}

function bcArrayLitElemKind(arr: AstNode): i32 {
  let c = arr.firstChild;
  if (c == null) return BC_ELEM_UNKNOWN;
  let kind = BC_ELEM_UNKNOWN;
  while (c != null) {
    let ek = BC_ELEM_OTHER;
    let target: AstNode? = c;
    if (c.kind == NodeKind.Unary && c.op == TK_MINUS) target = c.left;
    if (target != null) {
      if (target.kind == NodeKind.Float) {
        ek = BC_ELEM_F32 if target.op == 1 else BC_ELEM_F64;
      } else if (target.kind == NodeKind.Int) {
        ek = BC_ELEM_I32;
      } else if (target.kind == NodeKind.Cast) {
        ek = bcScalarElemFromTypeNode(target.typeNode);
      }
    }
    if (kind == BC_ELEM_UNKNOWN) kind = ek;
    else if (kind != ek) return BC_ELEM_OTHER;
    c = c.next;
  }
  return kind;
}

function bcTypedPtrNode(elemKind: i32, line: i32, col: i32): AstNode {
  let pt = makeType("ptr" as usize, 3, line, col);
  if (elemKind == BC_ELEM_F64) appendChild(pt, makeElabF64Type(line, col));
  else if (elemKind == BC_ELEM_F32) appendChild(pt, makeElabF32Type(line, col));
  else appendChild(pt, makeElabI32Type(line, col));
  return pt;
}

function bcAddrOfIdx(arrName: String, idxExpr: AstNode, line: i32, col: i32): AstNode {
  let u = newNode(NodeKind.Unary, line, col);
  u.op = TK_AMP;
  u.left = makeElabIdx(arrName, idxExpr, line, col);
  return u;
}

function bcSimdBinName(simdMode: i32, op: i32): String {
  if (simdMode == BC_SIMD_F64X2) {
    if (op == TK_PLUS) return String.fromCString("f64x2Add" as usize);
    if (op == TK_MINUS) return String.fromCString("f64x2Sub" as usize);
    if (op == TK_STAR) return String.fromCString("f64x2Mul" as usize);
    return String.fromCString("f64x2Div" as usize);
  }
  if (op == TK_PLUS) return String.fromCString("f32x4Add" as usize);
  if (op == TK_MINUS) return String.fromCString("f32x4Sub" as usize);
  if (op == TK_STAR) return String.fromCString("f32x4Mul" as usize);
  return String.fromCString("f32x4Div" as usize);
}

function bcEmitSimdExpr(node: BcTree, idxName: String, simdMode: i32): AstNode {
  if (!node.isOp) {
    if (node.leafKind == BC_LEAF_SCALAR) {
      return makeIdentView(node.splatName, node.line, node.col);
    }
    let ld = newNode(NodeKind.Call, node.line, node.col);
    ld.left = makeIdentView(String.fromCString("simdLoad128" as usize), node.line, node.col);
    appendChild(ld, bcAddrOfIdx(node.valName, makeIdentView(idxName, node.line, node.col), node.line, node.col));
    return ld;
  }
  let lc = node.left;
  let rc = node.right;
  let lExpr = bcEmitSimdExpr(lc, idxName, simdMode) if lc != null else makeInt(0, node.line, node.col);
  let rExpr = bcEmitSimdExpr(rc, idxName, simdMode) if rc != null else makeInt(0, node.line, node.col);
  let call = newNode(NodeKind.Call, node.line, node.col);
  call.left = makeIdentView(bcSimdBinName(simdMode, node.op), node.line, node.col);
  appendChild(call, lExpr);
  appendChild(call, rExpr);
  return call;
}

export extend Elaborator {
  lowerExprMember(n: AstNode, hoistBlk: AstNode?): void {
    let nl = n.left;
    if (nl != null) {
      if (nl.kind == NodeKind.Str && hasStringViewDecl(this.prog)) {
        coerceStrToStringViewElab(nl);
      }
      this.lowerExprInStmt(nl, hoistBlk);
    }
    let uri = this.resolveElabPrefixUri(n.extView(), n.nameView());
    let voName = String.fromCString("valObjGet" as usize);
    let hasValObjGet = hasFnByName(this.prog, voName);
    let isMsVal = false;
    nl = n.left;
    if (nl != null && nl.kind == NodeKind.Ident) {
      if (this.findElabLocalType(nl.nameView()) == 3) isMsVal = true;
    }
    if (!uri.isEmpty() && hasValObjGet && isMsVal) {
      let uriStr = newNode(NodeKind.Str, n.line, n.col);
      uriStr.namePtr = uri.data as usize;
      uriStr.nameLen = uri.len as i32;
      let callArg0 = n.left;
      n.kind = NodeKind.Call;
      n.op = 0;
      n.left = makeIdentView(voName, n.line, n.col);
      n.firstChild = null;
      appendChild(n, callArg0);
      appendChild(n, uriStr);
      appendChild(n, makeInt(uri.len as i32, n.line, n.col));
      n.extPtr = 0;
      n.extLen = 0;
      return;
    }
    n.op = 0;
    n.extPtr = 0;
    n.extLen = 0;
  }

  lowerExprArrayLit(n: AstNode, hoistBlk: AstNode?): void {
    if (n.op == 1 && n.firstChild != null) {
      let c: AstNode? = n.firstChild;
      let tyHead: AstNode? = null;
      let tyTail: AstNode? = null;
      while (c != null) {
        let cNext = c.next;
        this.lowerExprInStmt(c, hoistBlk);
        let ety = this.inferElabTupleElemType(c, n.line, n.col);
        if (tyTail == null) {
          tyHead = ety;
          tyTail = ety;
        } else {
          tyTail.next = ety;
          tyTail = ety;
        }
        c = cNext;
      }
      let sName = ensureTupleStruct(this.prog, tyHead, n.line, n.col);
      let propHead: AstNode? = null;
      let propTail: AstNode? = null;
      let idx = 0;
      c = n.firstChild;
      while (c != null) {
        let cNext = c.next;
        c.next = null;
        let pn = newNode(NodeKind.Prop, n.line, n.col);
        let fName = makeTupFieldName(idx);
        pn.namePtr = fName.data as usize;
        pn.nameLen = fName.len as i32;
        pn.right = c;
        if (propTail == null) {
          propHead = pn;
          propTail = pn;
        } else {
          propTail.next = pn;
          propTail = pn;
        }
        idx += 1;
        c = cNext;
      }
      n.kind = NodeKind.RecordLit;
      n.op = 0;
      n.left = makeIdentView(sName, n.line, n.col);
      n.firstChild = propHead;
      return;
    }
    let cur = n.firstChild;
    while (cur != null) {
      this.lowerExprInStmt(cur, hoistBlk);
      if (cur.kind == NodeKind.RecordLit || cur.kind == NodeKind.ArrayLit) {
        let cLeft = cur.left;
        if (cur.kind == NodeKind.RecordLit && cLeft != null && isTupStructName(cLeft.nameView())) {
          n.extPtr = cLeft.namePtr;
          n.extLen = cLeft.nameLen;
        }
        let tidEl = this.freshCompTempId();
        let elName = makeElabTempName('a', 'e', 'l', tidEl); // _ael_N
        let cp = newNode(cur.kind, cur.line, cur.col);
        cp.op = cur.op; cp.intVal = cur.intVal; cp.resolvedIdx = cur.resolvedIdx;
        cp.namePtr = cur.namePtr; cp.nameLen = cur.nameLen;
        cp.left = cur.left; cp.right = cur.right; cp.extra = cur.extra;
        cp.typeNode = cur.typeNode; cp.firstChild = cur.firstChild;
        appendChild(hoistBlk, makeLetView(elName, cp, cur.line, cur.col));
        cur.kind = NodeKind.Ident;
        cur.namePtr = elName.data as usize;
        cur.nameLen = elName.len as i32;
        cur.left = null; cur.right = null; cur.extra = null; cur.typeNode = null; cur.firstChild = null;
      }
      cur = cur.next;
    }
    // Flatten any NodeKind.Spread(NodeKind.ArrayLit) elements inline
    let newHead: AstNode? = null;
    let newTail: AstNode? = null;
    cur = n.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      let cLeft = cur.left;
      if (cur.kind == NodeKind.Spread && cLeft != null && cLeft.kind == NodeKind.ArrayLit) {
        let inner = cLeft.firstChild;
        while (inner != null) {
          let iNxt = inner.next;
          inner.next = null;
          if (newTail == null) {
            newHead = inner;
            newTail = inner;
          } else {
            newTail.next = inner;
            newTail = inner;
          }
          inner = iNxt;
        }
      } else {
        if (newTail == null) {
          newHead = cur;
          newTail = cur;
        } else {
          newTail.next = cur;
          newTail = cur;
        }
      }
      cur = nxt;
    }
    n.firstChild = newHead;
  }

  inferScrutineeEnumName(scrutinee: AstNode?): String {
    if (scrutinee == null) return String.new(0, 0);
    let inferredTy = unwrapElabPtrOrOptType(this.inferTypeNodeFromExpr(scrutinee));
    if (inferredTy != null && inferredTy.kind == NodeKind.TypeNamed) {
      return inferredTy.nameView();
    }
    if (scrutinee.kind == NodeKind.Call) {
      let cal = scrutinee.left;
      if (cal != null && cal.kind == NodeKind.Member) {
        let ml = cal.left;
        if (ml != null && ml.kind == NodeKind.Ident) {
          let mName = ml.nameView();
          if (this.findEnumVarForEnum(mName, cal.nameView()) != null || this.isGenericEnumName(mName)) {
            return mName;
          }
        }
      }
    }
    if (scrutinee.kind == NodeKind.Member) {
      let ml = scrutinee.left;
      if (ml != null && ml.kind == NodeKind.Ident) {
        let mName = ml.nameView();
        if (this.findEnumVarForEnum(mName, scrutinee.nameView()) != null || this.isGenericEnumName(mName)) {
          return mName;
        }
      }
    }
    return String.new(0, 0);
  }

  private isGenericPatternAtom(pat: AstNode, scrutEnum: String): bool {
    if (pat.op != 0) return false;
    let qual = pat.typeNode.nameView() if pat.typeNode != null else String.new(0, 0);
    if (qual.len > 0 && this.isGenericEnumName(qual)) return true;
    if (this.resolvePatternEnumVar(pat, scrutEnum) == null && this.isGenericEnumVariantName(pat.nameView(), qual)) {
      return true;
    }
    return false;
  }

  shouldDeferGenericMatch(node: AstNode, scrutEnum: String): bool {
    if (this.isGenericEnumName(scrutEnum)) return true;
    let arm = node.firstChild;
    while (arm != null) {
      if (arm.op == 3) {
        let alt = arm.firstChild;
        while (alt != null) {
          if (this.isGenericPatternAtom(alt, scrutEnum)) return true;
          alt = alt.next;
        }
      } else if (this.isGenericPatternAtom(arm, scrutEnum)) {
        return true;
      }
      arm = arm.next;
    }
    return false;
  }

  resolvePatternEnumVar(pat: AstNode, scrutEnum: String): EnumVariantInfo? {
    if (pat.op != 0) return null;
    let varName = pat.nameView();
    let ptn = pat.typeNode;
    if (ptn != null) {
      let qual = ptn.nameView();
      let ev = this.findEnumVarForEnum(qual, varName);
      if (ev != null) return ev;
      if (scrutEnum.len > 0) {
        let ev2 = this.findEnumVarForEnum(scrutEnum, varName);
        if (ev2 != null) return ev2;
      }
      return null;
    }
    if (scrutEnum.len > 0) {
      let ev = this.findEnumVarForEnum(scrutEnum, varName);
      if (ev != null) return ev;
    }
    return this.findEnumVar(varName);
  }

  recordPatternBindings(pat: AstNode, ev: EnumVariantInfo?): void {
    if (ev == null || ev.isTaggedEnum == 0) return;
    if (pat.firstChild != null) {
      let b: AstNode? = pat.firstChild;
      let f: AstNode? = ev.payloadFields;
      while (b != null) {
        unsafe { if (b.kind == NodeKind.Ident && !(b.nameLen == 1 && ((b.namePtr as u8*)[0] as i32) == '_')) {
          let fTy = f.typeNode if f != null else null;
          this.recordElabLocal(b.nameView(), fTy, null);
        } }
        b = b.next;
        if (f != null) f = f.next;
      }
    } else if (pat.extPtr != 0 && pat.extLen > 0) {
      this.recordElabLocal(pat.extView(), ev.payloadTypeNode, null);
    }
  }

  emitPatternBindingLets(pat: AstNode, ev: EnumVariantInfo?, scrName: String, targetBlk: AstNode, line: i32, col: i32): bool {
    if (ev == null || ev.isTaggedEnum == 0) return false;
    let emitted = false;
    if (pat.firstChild != null) {
      let idx = 0;
      let b: AstNode? = pat.firstChild;
      while (b != null) {
        unsafe { if (b.kind == NodeKind.Ident && !(b.nameLen == 1 && ((b.namePtr as u8*)[0] as i32) == '_')) {
          let fname = makeVariantFieldName(ev.tag, idx);
          let memVal = newNode(NodeKind.Member, line, col);
          memVal.left = makeIdentView(scrName, line, col);
          memVal.namePtr = fname.data as usize;
          memVal.nameLen = fname.len as i32;
          appendChild(targetBlk, makeLet(b.namePtr, b.nameLen, memVal, line, col));
          emitted = true;
        } }
        idx += 1;
        b = b.next;
      }
    } else if (pat.extPtr != 0 && pat.extLen > 0) {
      let fname = makeVariantFieldName(ev.tag, 0);
      let memVal = newNode(NodeKind.Member, line, col);
      memVal.left = makeIdentView(scrName, line, col);
      memVal.namePtr = fname.data as usize;
      memVal.nameLen = fname.len as i32;
      appendChild(targetBlk, makeLet(pat.extPtr, pat.extLen, memVal, line, col));
      emitted = true;
    }
    return emitted;
  }

  buildPatternAtomCond(pat: AstNode, ev: EnumVariantInfo?, scrName: String): AstNode {
    let idScr = makeIdentView(scrName, pat.line, pat.col);
    if (pat.op == 1) {
      return makeElabBin(TK_EQEQ, idScr, makeInt(pat.intVal, pat.line, pat.col), pat.line, pat.col);
    }
    if (ev != null && ev.isTaggedEnum != 0) {
      let memTag = newNode(NodeKind.Member, pat.line, pat.col);
      memTag.left = idScr;
      memTag.namePtr = "tag" as usize;
      memTag.nameLen = 3;
      return makeElabBin(TK_EQEQ, memTag, makeInt(ev.tag, pat.line, pat.col), pat.line, pat.col);
    }
    if (ev != null) {
      return makeElabBin(TK_EQEQ, idScr, makeInt(ev.tag, pat.line, pat.col), pat.line, pat.col);
    }
    return makeElabBin(TK_EQEQ, idScr, makeIdent(pat.namePtr, pat.nameLen, pat.line, pat.col), pat.line, pat.col);
  }

  checkMatchExhaustive(node: AstNode, matchedEnumPtr: usize, matchedEnumLen: i32, hasDefault: bool, scrutEnum: String): void {
    if (matchedEnumPtr == 0 || hasDefault) return;
    let evCur = this.firstEnumVar;
    while (evCur != null) {
      if (evCur.enumNameLen == matchedEnumLen && bytesSliceEqual(evCur.enumNamePtr, evCur.enumNameLen, matchedEnumPtr, matchedEnumLen)) {
        let covered = false;
        let ca = node.firstChild;
        while (ca != null) {
          if (ca.extra == null) {
            if (ca.op == 2) {
              covered = true;
              break;
            }
            if (ca.op == 0) {
              let caEv = this.resolvePatternEnumVar(ca, scrutEnum);
              if (caEv != null && caEv.tag == evCur.tag) {
                covered = true;
                break;
              }
            } else if (ca.op == 3) {
              let alt = ca.firstChild;
              while (alt != null) {
                if (alt.op == 2) {
                  covered = true;
                  break;
                }
                if (alt.op == 0) {
                  let altEv = this.resolvePatternEnumVar(alt, scrutEnum);
                  if (altEv != null && altEv.tag == evCur.tag) {
                    covered = true;
                    break;
                  }
                }
                alt = alt.next;
              }
              if (covered) break;
            }
          }
          ca = ca.next;
        }
        if (!covered) {
          diagErrorAt(String.new(0, 0), node.line, node.col, String.fromCString("non-exhaustive switch on enum: missing variant" as usize));
          if (getCheckerExitOnError()) exit(1);
          return;
        }
      }
      evCur = evCur.next;
    }
  }

  patternHasBindings(pat: AstNode): bool {
    if (pat.op != 0) return false;
    if (pat.extPtr != 0 && pat.extLen > 0) return true;
    let b: AstNode? = pat.firstChild;
    while (b != null) {
      unsafe { if (b.kind == NodeKind.Ident && !(b.nameLen == 1 && ((b.namePtr as u8*)[0] as i32) == '_')) {
        return true;
      } }
      b = b.next;
    }
    return false;
  }

  orArmHasBindings(arm: AstNode): bool {
    if (arm.op != 3) return false;
    let alt = arm.firstChild;
    while (alt != null) {
      if (this.patternHasBindings(alt)) return true;
      alt = alt.next;
    }
    return false;
  }

  lowerExprBlock(blk: AstNode, unwrapTailExprStmt: bool): void {
    let prev: AstNode? = null;
    let ch = blk.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      if (nxt == null) {
        let ck = ch.kind;
        let cLeft = ch.left;
        if (unwrapTailExprStmt && ck == NodeKind.ExprStmt && cLeft != null) {
          let valExpr: AstNode = cLeft;
          let tailHoist = this.acquireHoistBlock(valExpr.line, valExpr.col);
          this.lowerExprInStmt(valExpr, tailHoist);
          valExpr.next = null;
          let hFirst = tailHoist.firstChild;
          if (hFirst != null) {
            let hLast: AstNode = hFirst;
            while (true) {
              let hn = hLast.next;
              if (hn == null) break;
              hLast = hn;
            }
            if (prev == null) blk.firstChild = hFirst;
            else prev.next = hFirst;
            hLast.next = valExpr;
          } else {
            if (prev == null) blk.firstChild = valExpr;
            else prev.next = valExpr;
          }
          this.releaseHoistBlock(tailHoist);
        } else if (ck == NodeKind.Block) {
          let savedInner = this.localHead;
          this.lowerExprBlock(ch, unwrapTailExprStmt);
          this.releaseElabLocalsTo(savedInner);
        } else if (
          ck == NodeKind.ExprStmt ||
          ck == NodeKind.Let ||
          ck == NodeKind.Return ||
          ck == NodeKind.If ||
          ck == NodeKind.While ||
          ck == NodeKind.For ||
          ck == NodeKind.ForIn ||
          ck == NodeKind.With ||
          ck == NodeKind.ComptimeIf ||
          ck == NodeKind.Defer ||
          ck == NodeKind.Try
        ) {
          if (ck == NodeKind.ExprStmt || ck == NodeKind.Let || ck == NodeKind.Return || ck == NodeKind.If) {
            let hoistBlk = this.acquireHoistBlock(ch.line, ch.col);
            this.lowerStmtExprs(ch, hoistBlk);
            let hFirst = hoistBlk.firstChild;
            if (hFirst != null) {
              let hLast: AstNode = hFirst;
              while (true) {
                let hn = hLast.next;
                if (hn == null) break;
                hLast = hn;
              }
              if (prev == null) blk.firstChild = hFirst;
              else prev.next = hFirst;
              hLast.next = ch;
            }
            this.releaseHoistBlock(hoistBlk);
          }
          this.lowerStmtNode(ch);
        } else {
          let tailHoist = this.acquireHoistBlock(ch.line, ch.col);
          this.lowerExprInStmt(ch, tailHoist);
          let hFirst = tailHoist.firstChild;
          if (hFirst != null) {
            let hLast: AstNode = hFirst;
            while (true) {
              let hn = hLast.next;
              if (hn == null) break;
              hLast = hn;
            }
            if (prev == null) blk.firstChild = hFirst;
            else prev.next = hFirst;
            hLast.next = ch;
          }
          this.releaseHoistBlock(tailHoist);
        }
        break;
      }
      let ck = ch.kind;
      let cLeft = ch.left;
      let isOptStmt = ck == NodeKind.ExprStmt && cLeft != null && this.isOptChainExpr(cLeft);
      if (!isOptStmt && (ck == NodeKind.Let || ck == NodeKind.Return || ck == NodeKind.ExprStmt || ck == NodeKind.If)) {
        let hoistBlk = this.acquireHoistBlock(ch.line, ch.col);
        this.lowerStmtExprs(ch, hoistBlk);
        let hFirst = hoistBlk.firstChild;
        if (hFirst != null) {
          let hLast: AstNode = hFirst;
          while (true) {
            let hn = hLast.next;
            if (hn == null) break;
            hLast = hn;
          }
          if (prev == null) blk.firstChild = hFirst;
          else prev.next = hFirst;
          hLast.next = ch;
          prev = hLast;
        }
        this.releaseHoistBlock(hoistBlk);
      }
      this.lowerStmtNode(ch);
      if (ck == NodeKind.Let && ch.kind == NodeKind.Block) {
        let sFirst = ch.firstChild;
        if (sFirst != null) {
          let sLast: AstNode = sFirst;
          while (true) {
            let sn = sLast.next;
            if (sn == null) break;
            sLast = sn;
          }
          if (prev == null) blk.firstChild = sFirst;
          else prev.next = sFirst;
          sLast.next = nxt;
          prev = sLast;
          ch = nxt;
          continue;
        }
      }
      prev = ch;
      ch = nxt;
    }
  }

  lowerMatchExprArmBody(rn: AstNode?, rhsHoist: AstNode, line: i32, col: i32): AstNode {
    if (rn == null) return makeInt(0, line, col);
    let rnl = rn.left;
    let rnfc = rn.firstChild;
    if (rn.kind == NodeKind.ExprStmt && rnl != null) {
      this.lowerExprInStmt(rnl, rhsHoist);
      return rnl;
    }
    if (rn.kind == NodeKind.Block && rnfc != null) {
      if (rnfc.next == null && rnfc.kind == NodeKind.ExprStmt) {
        let candL = rnfc.left;
        if (candL != null) {
          this.lowerExprInStmt(candL, rhsHoist);
          return candL;
        }
      }
      this.lowerExprBlock(rn, true);
      return rn;
    }
    return makeInt(0, line, col);
  }

  lowerExprMatch(n: AstNode, hoistBlk: AstNode?): void {
    let scrutEnum = this.inferScrutineeEnumName(n.left);
    if (this.shouldDeferGenericMatch(n, scrutEnum)) {
      return;
    }
    this.lowerExprInStmt(n.left, hoistBlk);
    let tid = this.freshCompTempId();
    let mName = makeElabTempName('m', 'e', 'x', tid); // _mex_N
    if (hoistBlk != null) {
      appendChild(hoistBlk, makeLetView(mName, n.left, n.line, n.col));
    }
    let defVal: AstNode = makeInt(0, n.line, n.col);
    let hasDefault = false;
    let lastArmUnguarded = false;
    let matchedEnumPtr: usize = 0;
    let matchedEnumLen = 0;
    let armRev: MatchArmRev? = null;
    let arm = n.firstChild;
    while (arm != null) {
      let ae = arm.extra;
      if (arm.op == 3 && this.orArmHasBindings(arm)) {
        let alt = arm.firstChild;
        while (alt != null) {
          let altEv = this.resolvePatternEnumVar(alt, scrutEnum) if alt.op == 0 else null;
          if (altEv != null) {
            matchedEnumPtr = altEv.enumNamePtr;
            matchedEnumLen = altEv.enumNameLen;
          }
          let altBodySrc = cloneAstTree(arm.right, 0) if alt.next != null else arm.right;
          let altGuardSrc = cloneAstTree(ae, 0) if (ae != null && alt.next != null) else ae;
          let savedLocH = this.localHead;
          if (alt.op == 0) this.recordPatternBindings(alt, altEv);
          let rhsHoist = newNode(NodeKind.Block, alt.line, alt.col);
          let rhsVal = this.lowerMatchExprArmBody(altBodySrc, rhsHoist, alt.line, alt.col);
          let bindBlk = newNode(NodeKind.Block, alt.line, alt.col);
          let hasBind = false;
          if (alt.op == 0) {
            hasBind = this.emitPatternBindingLets(alt, altEv, mName, bindBlk, alt.line, alt.col);
          }
          if (rhsHoist.firstChild != null || hasBind) {
            let wrapBlk = newNode(NodeKind.Block, alt.line, alt.col);
            let bc = bindBlk.firstChild;
            while (bc != null) {
              let nxtB = bc.next;
              bc.next = null;
              appendChild(wrapBlk, bc);
              bc = nxtB;
            }
            let hc = rhsHoist.firstChild;
            while (hc != null) {
              let nxtH = hc.next;
              hc.next = null;
              appendChild(wrapBlk, hc);
              hc = nxtH;
            }
            rhsVal.next = null;
            appendChild(wrapBlk, rhsVal);
            rhsVal = wrapBlk;
          }
          let condExpr: AstNode = this.buildPatternAtomCond(alt, altEv, mName);
          if (altGuardSrc != null) {
            let gHoist = newNode(NodeKind.Block, alt.line, alt.col);
            this.lowerExprInStmt(altGuardSrc, gHoist);
            let gBlk = newNode(NodeKind.Block, alt.line, alt.col);
            let gHasBind = false;
            if (alt.op == 0) {
              gHasBind = this.emitPatternBindingLets(alt, altEv, mName, gBlk, alt.line, alt.col);
            }
            let gExpr: AstNode = altGuardSrc;
            if (gHoist.firstChild != null || gHasBind) {
              let hc = gHoist.firstChild;
              while (hc != null) {
                let nxtH = hc.next;
                hc.next = null;
                appendChild(gBlk, hc);
                hc = nxtH;
              }
              altGuardSrc.next = null;
              appendChild(gBlk, altGuardSrc);
              gExpr = gBlk;
            }
            condExpr = makeElabBin(TK_ANDAND, condExpr, gExpr, alt.line, alt.col);
          }
          this.releaseElabLocalsTo(savedLocH);
          let tern = newNode(NodeKind.Ternary, alt.line, alt.col);
          tern.left = condExpr;
          tern.right = rhsVal;
          lastArmUnguarded = (ae == null);
          armRev = MatchArmRev { node: tern, prev: armRev };
          alt = alt.next;
        }
        arm = arm.next;
        continue;
      }
      let ev = this.resolvePatternEnumVar(arm, scrutEnum) if arm.op == 0 else null;
      let savedLocH = this.localHead;
      if (arm.op == 0) this.recordPatternBindings(arm, ev);
      let rhsHoist = newNode(NodeKind.Block, arm.line, arm.col);
      let rhsVal = this.lowerMatchExprArmBody(arm.right, rhsHoist, arm.line, arm.col);
      let bindBlk = newNode(NodeKind.Block, arm.line, arm.col);
      let hasBind = false;
      if (arm.op == 0) {
        hasBind = this.emitPatternBindingLets(arm, ev, mName, bindBlk, arm.line, arm.col);
      }
      if (rhsHoist.firstChild != null || hasBind) {
        let wrapBlk = newNode(NodeKind.Block, arm.line, arm.col);
        let bc = bindBlk.firstChild;
        while (bc != null) {
          let nxtB = bc.next;
          bc.next = null;
          appendChild(wrapBlk, bc);
          bc = nxtB;
        }
        let hc = rhsHoist.firstChild;
        while (hc != null) {
          let nxtH = hc.next;
          hc.next = null;
          appendChild(wrapBlk, hc);
          hc = nxtH;
        }
        rhsVal.next = null;
        appendChild(wrapBlk, rhsVal);
        rhsVal = wrapBlk;
      }
      if (arm.op == 2 && ae == null) {
        this.releaseElabLocalsTo(savedLocH);
        defVal = rhsVal;
        hasDefault = true;
      } else {
        let condExpr: AstNode? = null;
        if (arm.op == 2 && ae != null) {
          let gHoist = newNode(NodeKind.Block, arm.line, arm.col);
          this.lowerExprInStmt(ae, gHoist);
          if (gHoist.firstChild != null) {
            appendChild(gHoist, ae);
            condExpr = gHoist;
          } else {
            condExpr = ae;
          }
        } else {
          if (arm.op == 3) {
            let alt = arm.firstChild;
            while (alt != null) {
              let altEv = this.resolvePatternEnumVar(alt, scrutEnum) if alt.op == 0 else null;
              if (altEv != null) {
                matchedEnumPtr = altEv.enumNamePtr;
                matchedEnumLen = altEv.enumNameLen;
              }
              let altCond = this.buildPatternAtomCond(alt, altEv, mName);
              if (condExpr == null) condExpr = altCond;
              else condExpr = makeElabBin(TK_OROR, condExpr, altCond, alt.line, alt.col);
              alt = alt.next;
            }
            if (condExpr == null) condExpr = makeInt(0, arm.line, arm.col);
          } else {
            if (ev != null) {
              matchedEnumPtr = ev.enumNamePtr;
              matchedEnumLen = ev.enumNameLen;
            }
            condExpr = this.buildPatternAtomCond(arm, ev, mName);
          }
          if (ae != null) {
            let gHoist = newNode(NodeKind.Block, arm.line, arm.col);
            this.lowerExprInStmt(ae, gHoist);
            let gBlk = newNode(NodeKind.Block, arm.line, arm.col);
            let gHasBind = false;
            if (arm.op == 0) {
              gHasBind = this.emitPatternBindingLets(arm, ev, mName, gBlk, arm.line, arm.col);
            }
            let gExpr: AstNode = ae;
            if (gHoist.firstChild != null || gHasBind) {
              let hc = gHoist.firstChild;
              while (hc != null) {
                let nxtH = hc.next;
                hc.next = null;
                appendChild(gBlk, hc);
                hc = nxtH;
              }
              appendChild(gBlk, ae);
              gExpr = gBlk;
            }
            condExpr = makeElabBin(TK_ANDAND, condExpr, gExpr, arm.line, arm.col);
          }
        }
        this.releaseElabLocalsTo(savedLocH);
        let tern = newNode(NodeKind.Ternary, arm.line, arm.col);
        tern.left = condExpr;
        tern.right = rhsVal;
        lastArmUnguarded = (ae == null);
        armRev = MatchArmRev { node: tern, prev: armRev };
      }
      arm = arm.next;
    }
    this.checkMatchExhaustive(n, matchedEnumPtr, matchedEnumLen, hasDefault, scrutEnum);
    let curExpr: AstNode = defVal;
    if (!hasDefault && matchedEnumPtr != 0 && lastArmUnguarded && armRev != null) {
      let top = armRev.node;
      let tr = top.right;
      if (tr != null) {
        curExpr = tr;
        armRev = armRev.prev;
      }
    }
    while (armRev != null) {
      let tp = armRev.node;
      armRev = armRev.prev;
      tp.extra = curExpr;
      curExpr = tp;
    }
    n.kind = curExpr.kind;
    n.op = curExpr.op;
    n.intVal = curExpr.intVal;
    n.intVal64 = curExpr.intVal64;
    n.namePtr = curExpr.namePtr;
    n.nameLen = curExpr.nameLen;
    n.left = curExpr.left;
    n.right = curExpr.right;
    n.extra = curExpr.extra;
    n.firstChild = curExpr.firstChild;
  }

  tryRewriteTypedMsxComponentCall(n: AstNode, targetFn: AstNode): void {
    let calId = n.left;
    if (calId == null || calId.kind != NodeKind.Ident) return;
    let baseName = stripElabModPrefix(calId.nameView());
    let firstCh = 0;
    if (baseName.len > 0) {
      unsafe { firstCh = baseName.data[0] as i32; }
    }
    if (firstCh < ('A' as i32) || firstCh > ('Z' as i32)) return;

    // Require exactly 2 call args `(propsChain, childrenList)`.
    let arg1 = n.firstChild;
    if (arg1 == null) return;
    let arg2 = arg1.next;
    if (arg2 == null || arg2.next != null) return;

    // Inspect target component parameters.
    let firstParam: AstNode? = null;
    let paramCount = 0;
    let pCur = targetFn.firstChild;
    while (pCur != null) {
      if (pCur.kind == NodeKind.Param) {
        if (firstParam == null) firstParam = pCur;
        paramCount += 1;
      }
      pCur = pCur.next;
    }
    if (firstParam == null || paramCount < 1 || paramCount > 2) return;

    // First parameter must be a concrete Struct or Class (NOT MsxProp / opt<MsxProp>).
    let pTy = firstParam.typeNode;
    if (pTy == null || pTy.kind != NodeKind.TypeNamed || pTy.firstChild != null) return;
    let rawPropsName = pTy.nameView();
    if (stripElabModPrefix(rawPropsName).equals(String.fromCString("MsxProp" as usize))) return;
    let propsDecl = findTypeDeclByName(this.prog, rawPropsName);
    if (propsDecl == null || (propsDecl.kind != NodeKind.Struct && propsDecl.kind != NodeKind.Class)) return;

    // Validate the entire `msxProp("k", v, ...)` chain (terminated by `null`) before mutating `n`.
    let msxPropName = String.fromCString("msxProp" as usize);
    let cur: AstNode? = arg1;
    let hops = 0;
    while (cur != null && cur.kind != NodeKind.Null) {
      if (hops >= 128) return;
      if (cur.kind != NodeKind.Call) return;
      let callee = cur.left;
      if (callee == null || callee.kind != NodeKind.Ident) return;
      let baseCal = stripElabModPrefix(callee.nameView());
      if (!baseCal.equals(msxPropName) && !baseCal.startsWith(String.fromCString("msxProp__ov__" as usize))) return;
      let ka = cur.firstChild;
      if (ka == null || ka.kind != NodeKind.Str) return;
      let va = ka.next;
      if (va == null) return;
      let na = va.next;
      if (na == null || na.next != null) return;
      cur = na;
      hops += 1;
    }
    if (cur == null || cur.kind != NodeKind.Null) return;

    // Check whether PropsTy declares a `children` field (and whether it is optional).
    let childrenName = String.fromCString("children" as usize);
    let hasChildrenField = false;
    let childrenFieldIsOpt = false;
    let f = propsDecl.firstChild;
    while (f != null) {
      if (f.kind == NodeKind.Field && f.hasName(childrenName)) {
        hasChildrenField = true;
        let ftn = f.typeNode;
        if (ftn != null && ftn.kind == NodeKind.TypeNamed && ftn.hasName(String.fromCString("opt" as usize))) {
          childrenFieldIsOpt = true;
        }
        break;
      }
      f = f.next;
    }

    // Build `PropsTy { k1: v1, k2: v2, ... }` RecordLit (expanding `msxProp("...", expr, ...)` into `NodeKind.Spread`).
    let rec = newNode(NodeKind.RecordLit, n.line, n.col);
    rec.left = makeIdentView(rawPropsName, n.line, n.col);
    let passedChildrenProp = false;
    let hasSpread = false;
    let spreadKeyName = String.fromCString("..." as usize);
    cur = arg1;
    while (cur != null && cur.kind == NodeKind.Call) {
      let ka = cur.firstChild;
      if (ka == null) break;
      let va = ka.next;
      if (va == null) break;
      let na = va.next;
      if (ka.hasName(spreadKeyName)) {
        let sp = newNode(NodeKind.Spread, ka.line, ka.col);
        va.next = null;
        sp.left = va;
        appendChild(rec, sp);
        hasSpread = true;
      } else {
        let prop = newNode(NodeKind.Prop, ka.line, ka.col);
        prop.namePtr = ka.namePtr;
        prop.nameLen = ka.nameLen;
        if (prop.hasName(childrenName)) passedChildrenProp = true;
        va.next = null;
        prop.right = va;
        appendChild(rec, prop);
      }
      cur = na;
    }

    // Inject `children: arg2` when PropsTy declares `children` and no explicit prop was passed.
    if (hasChildrenField && !passedChildrenProp && (arg2.kind != NodeKind.Null || (!hasSpread && childrenFieldIsOpt))) {
      let cProp = newNode(NodeKind.Prop, arg2.line, arg2.col);
      cProp.namePtr = childrenName.data as usize;
      cProp.nameLen = childrenName.len as i32;
      if (paramCount == 1) {
        arg2.next = null;
        cProp.right = arg2;
      } else {
        cProp.right = cloneAstSubstIdent(arg2, 0, 0, 0, 0);
      }
      appendChild(rec, cProp);
    }

    if (paramCount == 1) {
      rec.next = null;
      n.firstChild = rec;
    } else {
      rec.next = arg2;
      arg2.next = null;
      n.firstChild = rec;
    }
  }

  rewriteTypedMsxComponentsInTree(node: AstNode?, depth: i32): void {
    if (node == null || depth > 128) return;
    let n = node;
    this.rewriteTypedMsxComponentsInTree(n.left, depth + 1);
    this.rewriteTypedMsxComponentsInTree(n.right, depth + 1);
    this.rewriteTypedMsxComponentsInTree(n.extra, depth + 1);
    let ch = n.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      this.rewriteTypedMsxComponentsInTree(ch, depth + 1);
      ch = nxt;
    }
    if (n.kind == NodeKind.Call) {
      let calId = n.left;
      if (calId != null && calId.kind == NodeKind.Ident) {
        let tf = findFnByName(this.prog, calId.nameView());
        if (tf != null) {
          this.tryRewriteTypedMsxComponentCall(n, tf);
        }
      }
    }
  }

  rewriteTypedMsxComponentsInProgram(prog: AstNode): void {
    let cur = prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn || cur.kind == NodeKind.Class || cur.kind == NodeKind.Struct) {
        this.rewriteTypedMsxComponentsInTree(cur, 0);
      }
      cur = cur.next;
    }
  }

  lowerExprCall4(n: AstNode, hoistBlk: AstNode?): bool {
    this.reorderNamedCallArgs(n);
    let calId = n.left;
    if (calId == null) return false;
    // Handle __pow(a, b) / __bpow(a, b) from ** / .**
    let powName = String.fromCString("__pow" as usize);
    let isBpow = calId.hasName(String.fromCString("__bpow" as usize));
    let isPow = calId.hasName(powName) || isBpow;
    let a0 = n.firstChild;
    if (isPow && a0 != null) {
      let a1 = a0.next;
      if (isBpow && a1 != null) {
        if (this.lowerBroadcastLoopFused(n, hoistBlk)) return true;
      }
      this.lowerExprInStmt(a0, hoistBlk);
      if (a1 != null) this.lowerExprInStmt(a1, hoistBlk);
      if (a1 != null && a1.kind == NodeKind.Int) {
        let ev = a1.intVal;
        if (ev == 0) {
          n.kind = NodeKind.Int;
          n.intVal = 1;
          n.left = null;
          n.firstChild = null;
          return true;
        }
        if (ev == 1) {
          n.kind = a0.kind; n.op = a0.op; n.intVal = a0.intVal; n.intVal64 = a0.intVal64;
          n.namePtr = a0.namePtr; n.nameLen = a0.nameLen; n.left = a0.left;
          n.right = a0.right; n.extra = a0.extra; n.firstChild = a0.firstChild;
          return true;
        }
        if (ev >= 2 && ev <= 8) {
          let baseExpr: AstNode = a0;
          if (a0.kind != NodeKind.Ident && a0.kind != NodeKind.Int && hoistBlk != null) {
            let tid = this.freshCompTempId();
            let pName = makeElabTempName('p', 'w', 'v', tid); // _pwv_N
            appendChild(hoistBlk, makeLetView(pName, a0, n.line, n.col));
            baseExpr = makeIdentView(pName, n.line, n.col);
          }
          let prod = cloneAstSubstIdent(baseExpr, 0, 0, 0, 0);
          let pi = 1;
          while (pi < ev) {
            prod = makeElabBin(TK_STAR, prod, cloneAstSubstIdent(baseExpr, 0, 0, 0, 0), n.line, n.col);
            pi += 1;
          }
          if (prod != null) {
            n.kind = prod.kind; n.op = prod.op; n.left = prod.left; n.right = prod.right;
          }
          n.firstChild = null;
          return true;
        }
      }
      // Synthesize __pow(base: i32, exp: i32): i32 if not user-defined
      calId.namePtr = powName.data as usize;
      calId.nameLen = powName.len as i32;
      if (!hasFnByName(this.prog, powName)) {
        let pFnN = newNode(NodeKind.Fn, n.line, n.col);
        pFnN.namePtr = powName.data as usize;
        pFnN.nameLen = powName.len as i32;
        let bName = "base" as usize; // base
        let eName = "exp" as usize; // exp
        let rName = "res" as usize; // res
        let p0 = newNode(NodeKind.Param, n.line, n.col);
        p0.namePtr = bName; p0.nameLen = 4;
        p0.typeNode = makeElabI32Type(n.line, n.col);
        let p1 = newNode(NodeKind.Param, n.line, n.col);
        p1.namePtr = eName; p1.nameLen = 3;
        p1.typeNode = makeElabI32Type(n.line, n.col);
        appendChild(pFnN, p0);
        appendChild(pFnN, p1);
        pFnN.extra = makeElabI32Type(n.line, n.col);
        let fBlk = newNode(NodeKind.Block, n.line, n.col);
        appendChild(fBlk, makeElabLetView(String.new(rName, 3), makeElabI32Type(n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col));
        let wLoop = newNode(NodeKind.While, n.line, n.col);
        wLoop.left = makeElabBin(TK_GT, makeIdent(eName, 3, n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col);
        let wBlk = newNode(NodeKind.Block, n.line, n.col);
        appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeIdent(rName, 3, n.line, n.col), makeElabBin(TK_STAR, makeIdent(rName, 3, n.line, n.col), makeIdent(bName, 4, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeIdent(eName, 3, n.line, n.col), makeElabBin(TK_MINUS, makeIdent(eName, 3, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        wLoop.right = wBlk;
        appendChild(fBlk, wLoop);
        let retN = newNode(NodeKind.Return, n.line, n.col);
        retN.left = makeIdent(rName, 3, n.line, n.col);
        appendChild(fBlk, retN);
        pFnN.right = fBlk;
        appendChild(this.prog, pFnN);
      }
      return true;
    }

    // Handle broadcast call f.(arrLit)
    let fc = n.firstChild;
    if (n.op == 1 && fc != null && fc.kind == NodeKind.ArrayLit && fc.next == null) {
      let arrLit = fc;
      this.lowerExprInStmt(arrLit, hoistBlk);
      let fnNameP = calId.namePtr;
      let fnNameL = calId.nameLen;
      let outArr = newNode(NodeKind.ArrayLit, n.line, n.col);
      let el = arrLit.firstChild;
      while (el != null) {
        let nxtEl = el.next;
        el.next = null;
        let c1 = newNode(NodeKind.Call, n.line, n.col);
        c1.left = makeIdent(fnNameP, fnNameL, n.line, n.col);
        appendChild(c1, el);
        appendChild(outArr, c1);
        el = nxtEl;
      }
      n.kind = NodeKind.ArrayLit;
      n.op = 0;
      n.left = null;
      n.firstChild = outArr.firstChild;
      return true;
    }

    // Handle named call arguments (foo(x = 1)) and default parameter values
    let targetFn = findFnByName(this.prog, calId.nameView());
    if (targetFn != null) {
      this.tryRewriteTypedMsxComponentCall(n, targetFn);
      let paramCount = 0;
      let hasDefaults = false;
      let pCur = targetFn.firstChild;
      while (pCur != null) {
        if (pCur.kind == NodeKind.Param) {
          paramCount += 1;
          if (pCur.right != null) hasDefaults = true;
        }
        pCur = pCur.next;
      }
      let argumentCount = 0;
      let hasNamed = false;
      let aCur = n.firstChild;
      while (aCur != null) {
        argumentCount += 1;
        let anL = aCur.left;
        if (aCur.kind == NodeKind.Assign && aCur.op == TK_EQ && anL != null && anL.kind == NodeKind.Ident) {
          hasNamed = true;
        }
        aCur = aCur.next;
      }
      if (paramCount > 0 && (hasNamed || (hasDefaults && argumentCount < paramCount))) {
        let slotsHead = buildElabCallArgSlots(targetFn.firstChild, true);
        let posSlot: ElabCallArgSlot? = slotsHead;
        aCur = n.firstChild;
        while (aCur != null) {
          let nxtA = aCur.next;
          aCur.next = null;
          let anL = aCur.left;
          let anR = aCur.right;
          if (aCur.kind == NodeKind.Assign && aCur.op == TK_EQ && anL != null && anL.kind == NodeKind.Ident) {
            let s = slotsHead;
            while (s != null) {
              if (s.param.hasName(anL.nameView())) {
                if (anR != null) {
                  this.prepareFnArgNode(anR, s.param.typeNode, hoistBlk);
                  this.lowerExprInStmt(anR, hoistBlk);
                  s.val = anR;
                  s.filled = true;
                }
                break;
              }
              s = s.next;
            }
          } else {
            while (posSlot != null && posSlot.filled) posSlot = posSlot.next;
            if (posSlot != null) {
              this.prepareFnArgNode(aCur, posSlot.param.typeNode, hoistBlk);
            }
            this.lowerExprInStmt(aCur, hoistBlk);
            if (posSlot != null) {
              posSlot.val = aCur;
              posSlot.filled = true;
              posSlot = posSlot.next;
            }
          }
          aCur = nxtA;
        }
        n.firstChild = null;
        let s = slotsHead;
        while (s != null) {
          let valNode: AstNode? = null;
          if (s.filled) {
            valNode = s.val;
          } else {
            let spr = s.param.right;
            if (spr != null) {
              valNode = cloneAstSubstIdent(spr, 0, 0, 0, 0);
              if (valNode != null) {
                this.prepareFnArgNode(valNode, s.param.typeNode, hoistBlk);
              }
              this.lowerExprInStmt(valNode, hoistBlk);
            }
          }
          if (valNode != null) appendChild(n, valNode);
          s = s.next;
        }
        this.prepareCallFnArgs(n, targetFn, false, hoistBlk);
        return true;
      }
      this.prepareCallFnArgs(n, targetFn, false, hoistBlk);
    }
    let qNode = n.firstChild;
    if (calId.hasName(String.fromCString("exists" as usize)) &&
        qNode != null && qNode.kind == NodeKind.Query) {
      this.lowerExprInStmt(qNode, hoistBlk);
      if (qNode.kind == NodeKind.Ident) {
        let cntName = matchElabBufCounterName(qNode.nameView());
        if (!cntName.isEmpty()) {
          n.kind = NodeKind.Binary;
          n.op = TK_GT;
          n.left = makeIdentView(cntName, n.line, n.col);
          n.right = makeInt(0, n.line, n.col);
          n.firstChild = null;
          return true;
        }
      }
    }
    let lb = this.findElabLam(calId.nameView());
    if (lb != null) {
      let ac = n.firstChild;
      while (ac != null) {
        this.lowerExprInStmt(ac, hoistBlk);
        ac = ac.next;
      }
      calId.namePtr = lb.fnPtr;
      calId.nameLen = lb.fnLen;
      if (lb.capHead != null && lb.capCount > 0) {
        let capArgsHead: AstNode? = null;
        let capArgsTail: AstNode? = null;
        let cCur: AstNode? = lb.capHead;
        let ci = 0;
        while (cCur != null && ci < lb.capCount) {
          let aId = makeIdent(cCur.namePtr, cCur.nameLen, n.line, n.col);
          if (capArgsTail == null) {
            capArgsHead = aId;
            capArgsTail = aId;
          } else {
            capArgsTail.next = aId;
            capArgsTail = aId;
          }
          cCur = cCur.next;
          ci += 1;
        }
        if (capArgsTail != null) {
          capArgsTail.next = n.firstChild;
          n.firstChild = capArgsHead;
        }
      }
      return true;
    }
    if (this.findElabLocalType(calId.nameView()) >= 0) {
      this.rewriteClosureCallExpr(n, hoistBlk);
      return true;
    }
    return false;
  }

  makeFrameF64Slot(ptrName: String, slotIdx: i32, line: i32, col: i32): AstNode {
    let f64Ptr = makeElabCast(
      makeElabCast(makeIdentView(ptrName, line, col), makeElabUsizeType(line, col), line, col),
      makeElabPtrType(true, line, col),
      line,
      col
    );
    let fIdx = newNode(NodeKind.Index, line, col);
    fIdx.left = f64Ptr;
    fIdx.right = makeInt(slotIdx, line, col);
    return fIdx;
  }

  unpackClosureSlot(ptrName: String, slotIdx: i32, tyNode: AstNode?, isF64Kind: bool, line: i32, col: i32): AstNode {
    if (isF64Kind || isElabF64TypeNode(tyNode)) {
      return this.makeFrameF64Slot(ptrName, slotIdx, line, col);
    }
    if (isElabF32TypeNode(tyNode)) {
      return makeElabCast(this.makeFrameF64Slot(ptrName, slotIdx, line, col), makeElabF32Type(line, col), line, col);
    }
    let argTy = cloneAstSubstIdent(tyNode, 0, 0, 0, 0) if tyNode != null else makeElabI32Type(line, col);
    if (isElabPtrOrRefCaptureType(this.prog, tyNode)) {
      let u8PtrPtr = makeType("ptr" as usize, 3, line, col);
      appendChild(u8PtrPtr, makeElabU8PtrType(line, col));
      let slotAddr = makeElabBin(
        TK_PLUS,
        makeElabCast(makeIdentView(ptrName, line, col), makeElabUsizeType(line, col), line, col),
        makeElabCast(makeInt(slotIdx * 8, line, col), makeElabUsizeType(line, col), line, col),
        line,
        col
      );
      let ptrIdx = newNode(NodeKind.Index, line, col);
      ptrIdx.left = makeElabCast(slotAddr, u8PtrPtr, line, col);
      ptrIdx.right = makeInt(0, line, col);
      return makeElabCast(ptrIdx, argTy, line, col);
    }
    return makeElabCast(makeElabIdx(ptrName, makeInt(slotIdx, line, col), line, col), argTy, line, col);
  }

  emitBoxFnReturn(
    boxBlk: AstNode,
    frName: String,
    fwdCall: AstNode,
    retTyNode: AstNode?,
    isVoid: bool,
    isF64Ret: bool,
    line: i32,
    col: i32
  ): void {
    if (isVoid) {
      appendChild(boxBlk, makeElabExprStmt(fwdCall, line, col));
      let boxRet = newNode(NodeKind.Return, line, col);
      boxRet.left = makeInt(0, line, col);
      appendChild(boxBlk, boxRet);
    } else if (isF64Ret || isElabF64TypeNode(retTyNode)) {
      let fIdx0 = this.makeFrameF64Slot(frName, 0, line, col);
      appendChild(boxBlk, makeElabExprStmt(makeElabAssign(TK_EQ, fIdx0, fwdCall, line, col), line, col));
      let boxRet = newNode(NodeKind.Return, line, col);
      boxRet.left = makeInt(0, line, col);
      appendChild(boxBlk, boxRet);
    } else if (isElabF32TypeNode(retTyNode)) {
      let fIdx0 = this.makeFrameF64Slot(frName, 0, line, col);
      appendChild(boxBlk, makeElabExprStmt(makeElabAssign(TK_EQ, fIdx0, makeElabCast(fwdCall, makeElabF64Type(line, col), line, col), line, col), line, col));
      let boxRet = newNode(NodeKind.Return, line, col);
      boxRet.left = makeInt(0, line, col);
      appendChild(boxBlk, boxRet);
    } else {
      appendChild(boxBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(frName, makeInt(0, line, col), line, col), makeElabCast(fwdCall, makeElabI64Type(line, col), line, col), line, col), line, col));
      let boxRet = newNode(NodeKind.Return, line, col);
      boxRet.left = makeElabCast(makeElabIdx(frName, makeInt(0, line, col), line, col), makeElabI32Type(line, col), line, col);
      appendChild(boxBlk, boxRet);
    }
  }

  emitFnClosureWrapper(
    node: AstNode,
    targetFn: AstNode,
    nonRecvFirstParam: AstNode?,
    recvExpr: AstNode?,
    recvTyNode: AstNode?,
    hoistBlk: AstNode
  ): void {
    let line = node.line;
    let col = node.col;
    let hasRecv = recvExpr != null;
    let tid = this.freshCompTempId();
    let boxFnName = makeElabTempName('l', 'm', 'b', tid); // _lmb_N
    let frName = makeElabTempName('f', 'r', 'm', tid); // _frm_N
    let enName = makeElabTempName('e', 'n', 'v', tid); // _env_N

    let boxFn = newNode(NodeKind.Fn, line, col);
    boxFn.namePtr = boxFnName.data as usize;
    boxFn.nameLen = boxFnName.len as i32;
    let frParam = newNode(NodeKind.Param, line, col);
    frParam.namePtr = frName.data as usize;
    frParam.nameLen = frName.len as i32;
    frParam.typeNode = makeElabI64PtrType(line, col);
    boxFn.firstChild = frParam;
    boxFn.extra = makeElabI32Type(line, col);

    let boxBlk = newNode(NodeKind.Block, line, col);
    if (hasRecv) {
      appendChild(boxBlk, makeElabLetView(enName, makeElabI64PtrType(line, col), makeElabCast(makeElabCast(makeElabIdx(frName, makeInt(0, line, col), line, col), makeElabUsizeType(line, col), line, col), makeElabI64PtrType(line, col), line, col), line, col));
    }
    let fwdCall = newNode(NodeKind.Call, line, col);
    fwdCall.left = makeIdentView(targetFn.nameView(), line, col);
    if (hasRecv) {
      let rTy = cloneAstSubstIdent(recvTyNode, 0, 0, 0, 0) if recvTyNode != null else makeElabUsizeType(line, col);
      appendChild(fwdCall, makeElabCast(makeElabIdx(enName, makeInt(1, line, col), line, col), rTy, line, col));
    }
    let pWalk = nonRecvFirstParam;
    let pi = 1;
    while (pWalk != null) {
      if (pWalk.kind == NodeKind.Param) {
        appendChild(fwdCall, this.unpackClosureSlot(frName, pi, pWalk.typeNode, false, line, col));
        pi += 1;
      }
      pWalk = pWalk.next;
    }

    let fnRetTy = targetFn.extra;
    this.emitBoxFnReturn(boxBlk, frName, fwdCall, fnRetTy, isElabVoidTypeNode(fnRetTy), false, line, col);
    boxFn.right = boxBlk;
    appendChild(this.prog, boxFn);

    let cbName = makeElabTempName('c', 'l', 'b', tid); // _clb_N
    let faCall = makeElabCall1(String.fromCString("fnAddr" as usize), makeIdentView(boxFnName, line, col), line, col);
    if (!hasRecv) {
      // Emit a zero-alloc static data-segment closure box via the compiler's existing `__vtab_` lowering.
      // Passing (fnAddr(_lmb_N), 0 as usize) emits an 8-byte little-endian i64 slot `[fIdx, 0]` in static data
      // shared by both WASM and C23 (restored on `__ms_reset()`), keeping `@effects(no_alloc)` / `@pure` loops heap-free.
      let vtBuf = alloc(24);
      unsafe { (vtBuf as u8*)[0] = '_' as u8;
      (vtBuf as u8*)[1] = '_' as u8;
      (vtBuf as u8*)[2] = 'v' as u8;
      (vtBuf as u8*)[3] = 't' as u8;
      (vtBuf as u8*)[4] = 'a' as u8;
      (vtBuf as u8*)[5] = 'b' as u8;
      (vtBuf as u8*)[6] = '_' as u8;
      (vtBuf as u8*)[7] = 'c' as u8;
      (vtBuf as u8*)[8] = 'l' as u8;
      (vtBuf as u8*)[9] = 'b' as u8;
      (vtBuf as u8*)[10] = '_' as u8; }
      let vtPos = 11;
      let vtVal = tid if tid >= 0 else 0;
      if (vtVal == 0) {
        unsafe { (vtBuf as u8*)[vtPos] = '0' as u8; }
        vtPos += 1;
      } else {
        let vtRev = alloc(12);
        let vtRn = 0;
        while (vtVal > 0) {
          unsafe { (vtRev as u8*)[vtRn] = ('0' as u8) + ((vtVal % 10) as u8); }
          vtVal = vtVal / 10;
          vtRn += 1;
        }
        while (vtRn > 0) {
          vtRn -= 1;
          unsafe { (vtBuf as u8*)[vtPos] = (vtRev as u8*)[vtRn]; }
          vtPos += 1;
        }
      }
      unsafe { (vtBuf as u8*)[vtPos] = 0 as u8;
      let vtName = String.fromBytes(vtBuf as u8*, vtPos as isize);

      let vtFn = newNode(NodeKind.Fn, line, col);
      vtFn.namePtr = vtName.data as usize;
      vtFn.nameLen = vtName.len as i32;
      let vtP0 = newNode(NodeKind.Param, line, col);
      vtP0.namePtr = "f0" as usize;
      vtP0.nameLen = 2;
      vtP0.typeNode = makeElabUsizeType(line, col);
      let vtP1 = newNode(NodeKind.Param, line, col);
      vtP1.namePtr = "f1" as usize;
      vtP1.nameLen = 2;
      vtP1.typeNode = makeElabUsizeType(line, col);
      appendChild(vtFn, vtP0);
      appendChild(vtFn, vtP1);
      vtFn.extra = makeElabUsizeType(line, col);
      let vtBlk = newNode(NodeKind.Block, line, col);
      let vtRet = newNode(NodeKind.Return, line, col);
      vtRet.left = makeIdent("f0" as usize, 2, line, col);
      appendChild(vtBlk, vtRet);
      vtFn.right = vtBlk;
      appendChild(this.prog, vtFn);

      let vtCall = newNode(NodeKind.Call, line, col);
      vtCall.left = makeIdentView(vtName, line, col);
      appendChild(vtCall, faCall);
      appendChild(vtCall, makeElabCast(makeInt(0, line, col), makeElabUsizeType(line, col), line, col));
      appendChild(hoistBlk, makeElabLetView(cbName, makeElabI64PtrType(line, col), makeElabCast(vtCall, makeElabI64PtrType(line, col), line, col), line, col)); }
    } else {
      appendChild(hoistBlk, makeElabLetView(cbName, makeElabI64PtrType(line, col), makeElabCast(makeElabAllocCall(makeInt(16, line, col), line, col), makeElabI64PtrType(line, col), line, col), line, col));
      appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(cbName, makeInt(0, line, col), line, col), makeElabCast(faCall, makeElabI64Type(line, col), line, col), line, col), line, col));
      if (recvExpr != null) {
        if (isPointerOrRefCaptureType(this.prog, recvTyNode)) {
          emitPackPtrCaptureSlot(hoistBlk, cbName, 1, recvExpr, line, col);
        } else {
          appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(cbName, makeInt(1, line, col), line, col), makeElabCast(recvExpr, makeElabI64Type(line, col), line, col), line, col), line, col));
        }
      }
    }

    node.kind = NodeKind.Cast;
    node.op = 0;
    node.left = makeIdentView(cbName, line, col);
    node.typeNode = makeElabFnTypeNode(nonRecvFirstParam, fnRetTy, line, col);
    node.right = null;
    node.extra = null;
    node.firstChild = null;
    node.extPtr = targetFn.namePtr;
    node.extLen = targetFn.nameLen;
  }

  applyExpectedFnParamTypesWithSubst(
    lamNode: AstNode?,
    expectedFnTy: AstNode?,
    paramHead: AstNode?,
    argHead: AstNode?,
    fnParamHead: AstNode?
  ): void {
    if (lamNode == null || lamNode.kind != NodeKind.Lambda) return;
    let rawFnTy = unwrapElabOptTypeNode(expectedFnTy);
    if (rawFnTy == null || !isElabFnTypeNode(rawFnTy)) return;
    let fnTy = substElabTypeParams(rawFnTy, paramHead, argHead, 0) if (paramHead != null && argHead != null) else rawFnTy;
    if (fnTy == null || !isElabFnTypeNode(fnTy)) return;
    let p = lamNode.firstChild;
    let expP = fnTy.firstChild;
    while (p != null && expP != null) {
      if (p.kind == NodeKind.Param) {
        if (p.typeNode == null) {
          let skipParam =
            (fnParamHead != null && typeContainsUnresolvedParam(expP, fnParamHead, 0)) ||
            (paramHead != null && argHead == null && typeContainsUnresolvedParam(expP, paramHead, 0));
          if (!skipParam) {
            p.typeNode = cloneAstSubstIdent(expP, 0, 0, 0, 0);
          }
        }
        expP = expP.next;
      }
      p = p.next;
    }
    let fnRet = fnTy.right;
    if (lamNode.typeNode == null && fnRet != null && isElabVoidTypeNode(fnRet)) {
      lamNode.typeNode = cloneAstSubstIdent(fnRet, 0, 0, 0, 0);
    }
  }

  applyExpectedFnParamTypes(lamNode: AstNode?, expectedFnTy: AstNode?): void {
    this.applyExpectedFnParamTypesWithSubst(lamNode, expectedFnTy, null, null, null);
  }

  prepareEmptyCollectionNode(argNode: AstNode, expectedTy: AstNode?): void {
    let exp = unwrapElabOptTypeNode(expectedTy);
    if (exp == null || exp.kind != NodeKind.TypeNamed || exp.nameLen <= 0) return;
    let curF = this.curFn;
    let curFnTParams = curF.left if curF != null else null;
    if (curFnTParams != null && typeContainsUnresolvedParam(exp, curFnTParams, 0)) return;
    let expName = exp.nameView();
    if (argNode.kind == NodeKind.ArrayLit && argNode.op == 0 && argNode.firstChild == null) {
      if (expName.equals(String.fromCString("Vector" as usize)) && exp.firstChild != null) {
        if (findTypeDeclByName(this.prog, expName) != null) {
          let clonedTy = cloneAstSubstIdent(exp, 0, 0, 0, 0);
          if (clonedTy != null) {
            argNode.kind = NodeKind.NewExpr;
            argNode.op = 0;
            argNode.left = null;
            argNode.right = null;
            argNode.extra = null;
            argNode.typeNode = clonedTy;
            argNode.firstChild = makeInt(8, argNode.line, argNode.col);
          }
        }
        return;
      }
      if (expName.equals(String.fromCString("Slice" as usize)) && exp.firstChild != null) {
        let elemTy = cloneAstSubstIdent(exp.firstChild, 0, 0, 0, 0);
        if (elemTy != null) {
          let ptrTy = makeType("ptr" as usize, 3, argNode.line, argNode.col);
          appendChild(ptrTy, cloneAstSubstIdent(elemTy, 0, 0, 0, 0));
          let pData = newNode(NodeKind.Prop, argNode.line, argNode.col);
          pData.fileId = argNode.fileId;
          pData.namePtr = "data" as usize;
          pData.nameLen = 4;
          pData.right = makeElabCast(makeInt(0, argNode.line, argNode.col), ptrTy, argNode.line, argNode.col);
          let pLen = newNode(NodeKind.Prop, argNode.line, argNode.col);
          pLen.fileId = argNode.fileId;
          pLen.namePtr = "len" as usize;
          pLen.nameLen = 3;
          pLen.right = makeInt(0, argNode.line, argNode.col);
          argNode.kind = NodeKind.RecordLit;
          argNode.op = 0;
          argNode.left = makeIdent("Slice" as usize, 5, argNode.line, argNode.col);
          argNode.right = null;
          argNode.extra = elemTy;
          argNode.typeNode = null;
          argNode.firstChild = null;
          appendChild(argNode, pData);
          appendChild(argNode, pLen);
        }
        return;
      }
    }
    if (
      argNode.kind == NodeKind.RecordLit &&
      argNode.left == null &&
      argNode.extra == null &&
      argNode.firstChild == null &&
      expName.equals(String.fromCString("HashMap" as usize)) &&
      exp.firstChild != null
    ) {
      let fc = exp.firstChild;
      if (fc != null && fc.next != null && findTypeDeclByName(this.prog, expName) != null) {
        let clonedTy = cloneAstSubstIdent(exp, 0, 0, 0, 0);
        if (clonedTy != null) {
          argNode.kind = NodeKind.NewExpr;
          argNode.op = 0;
          argNode.left = null;
          argNode.right = null;
          argNode.extra = null;
          argNode.typeNode = clonedTy;
          argNode.firstChild = makeInt(8, argNode.line, argNode.col);
        }
      }
    }
  }

  wrapNamedFnAsClosure(idNode: AstNode, hoistBlk: AstNode?): void {
    if (hoistBlk == null || idNode.kind != NodeKind.Ident) return;
    if (this.findElabLocal(idNode.nameView()) != null || this.findElabLam(idNode.nameView()) != null) return;
    if (countFnsByName(this.prog, idNode.nameView()) != 1) return;
    let targetFn = findFnByName(this.prog, idNode.nameView());
    if (targetFn == null) return;
    this.emitFnClosureWrapper(idNode, targetFn, targetFn.firstChild, null, null, hoistBlk);
  }

  wrapBoundMethodAsClosure(memNode: AstNode, hoistBlk: AstNode?): void {
    if (hoistBlk == null || memNode.kind != NodeKind.Member) return;
    let recvExpr = memNode.left;
    if (recvExpr == null) return;
    let recvTy = unwrapElabPtrOrOptType(this.inferTypeNodeFromExpr(recvExpr));
    let isTypeRecv = false;
    if (recvTy == null) {
      if (recvExpr.kind == NodeKind.Ident && this.findElabLocal(recvExpr.nameView()) == null) {
        if (this.findEnumVarForEnum(recvExpr.nameView(), memNode.nameView()) != null) return;
        let staticDecl = findTypeDeclByName(this.prog, recvExpr.nameView());
        if (staticDecl != null) {
          recvTy = makeType(staticDecl.namePtr, staticDecl.nameLen, memNode.line, memNode.col);
          isTypeRecv = true;
        }
      }
    }
    if (recvTy == null) return;
    let decl = findTypeDeclByName(this.prog, recvTy.nameView());
    if (decl != null) {
      let ch = decl.firstChild;
      while (ch != null) {
        if ((ch.kind == NodeKind.Field || ch.kind == NodeKind.Prop) && ch.hasName(memNode.nameView())) {
          return;
        }
        ch = ch.next;
      }
    }
    let mFullName = joinMethodName(recvTy.nameView(), memNode.nameView());
    if (countFnsByName(this.prog, mFullName) != 1) return;
    let targetFn = findFnByName(this.prog, mFullName);
    if (targetFn == null) return;
    let p0 = targetFn.firstChild;
    let hasRecv = p0 != null && (p0.hasName(String.fromCString("this" as usize)) || p0.hasName(String.fromCString("self" as usize)));
    if (isTypeRecv && hasRecv) return;
    let nonRecvFirstParam = p0.next if (hasRecv && p0 != null) else p0;
    if (hasRecv) {
      this.lowerExprInStmt(recvExpr, hoistBlk);
      let loweredRecv = memNode.left;
      let recvTyNode = p0.typeNode if (p0 != null && p0.typeNode != null) else recvTy;
      this.emitFnClosureWrapper(memNode, targetFn, nonRecvFirstParam, loweredRecv, recvTyNode, hoistBlk);
    } else {
      if (!isTypeRecv) this.lowerExprInStmt(recvExpr, hoistBlk);
      this.emitFnClosureWrapper(memNode, targetFn, nonRecvFirstParam, null, null, hoistBlk);
    }
  }

  prepareFnArgNodeWithSubst(
    argNode: AstNode,
    expectedTy: AstNode?,
    paramHead: AstNode?,
    argHead: AstNode?,
    fnParamHead: AstNode?,
    hoistBlk: AstNode?
  ): void {
    let effTy = substElabTypeParams(expectedTy, paramHead, argHead, 0) if (expectedTy != null && paramHead != null && argHead != null) else expectedTy;
    let skipEmpty = (fnParamHead != null && typeContainsUnresolvedParam(effTy, fnParamHead, 0)) ||
      (paramHead != null && argHead == null && typeContainsUnresolvedParam(effTy, paramHead, 0));
    if (!skipEmpty) {
      this.prepareEmptyCollectionNode(argNode, effTy);
      if (argNode.kind == NodeKind.Ternary && effTy != null && isStringViewTypeNodeElab(unwrapElabOptTypeNode(effTy)) && hasStringViewDecl(this.prog)) {
        coerceStrOrTernaryToStringViewElab(argNode, 0);
      }
    }
    if (!isElabFnTypeNode(unwrapElabOptTypeNode(effTy))) return;
    if (argNode.kind == NodeKind.Ident) {
      this.wrapNamedFnAsClosure(argNode, hoistBlk);
    } else if (argNode.kind == NodeKind.Member) {
      this.wrapBoundMethodAsClosure(argNode, hoistBlk);
    } else if (argNode.kind == NodeKind.Lambda) {
      inferLambdaFromExpectedCallType(this.prog, argNode, effTy, paramHead, argHead, fnParamHead);
    }
  }

  prepareFnArgNode(argNode: AstNode, expectedTy: AstNode?, hoistBlk: AstNode?): void {
    this.prepareFnArgNodeWithSubst(argNode, expectedTy, null, null, null, hoistBlk);
  }

  prepareCallFnArgsWithTypeArgs(
    n: AstNode,
    targetFn: AstNode,
    skipRecvParam: bool,
    paramHead: AstNode?,
    argHead: AstNode?,
    hoistBlk: AstNode?
  ): void {
    let firstParam = targetFn.firstChild;
    if (skipRecvParam && firstParam != null && (firstParam.hasName(String.fromCString("this" as usize)) || firstParam.hasName(String.fromCString("self" as usize)))) {
      firstParam = firstParam.next;
    }
    let fnParamHead = targetFn.left;
    let pCur = firstParam;
    let aCur = n.firstChild;
    while (aCur != null) {
      if (aCur.kind == NodeKind.Prop) {
        let ar = aCur.right;
        if (ar != null) {
          let mp = firstParam;
          while (mp != null) {
            if (mp.kind == NodeKind.Param && mp.hasName(aCur.nameView())) {
              this.prepareFnArgNodeWithSubst(ar, mp.typeNode, paramHead, argHead, fnParamHead, hoistBlk);
              break;
            }
            mp = mp.next;
          }
        }
        aCur = aCur.next;
        continue;
      }
      while (pCur != null && pCur.kind != NodeKind.Param) pCur = pCur.next;
      if (pCur == null) break;
      this.prepareFnArgNodeWithSubst(aCur, pCur.typeNode, paramHead, argHead, fnParamHead, hoistBlk);
      aCur = aCur.next;
      pCur = pCur.next;
    }
  }

  prepareCallFnArgs(n: AstNode, targetFn: AstNode, skipRecvParam: bool, hoistBlk: AstNode?): void {
    this.prepareCallFnArgsWithTypeArgs(n, targetFn, skipRecvParam, null, null, hoistBlk);
  }

  lowerExprCall3(n: AstNode, hoistBlk: AstNode?): bool {
    let mem = n.left;
    if (mem == null) return false;
    let termKind = matchStreamTermKind(mem.nameView());
    if (termKind != 0 && n.firstChild == null) {
      let curRecv = mem.left;
      let mapLam: AstNode? = null;
      let filtLam: AstNode? = null;
      let walkOk = true;
      while (walkOk && curRecv != null && curRecv.kind == NodeKind.Call) {
        let rcLeft = curRecv.left;
        let rcFirst = curRecv.firstChild;
        if (rcLeft != null && rcLeft.kind == NodeKind.Member && rcFirst != null && rcFirst.kind == NodeKind.Lambda) {
          if (mapLam == null && rcLeft.hasName(String.fromCString("map" as usize))) {
            mapLam = rcFirst;
            curRecv = rcLeft.left;
            continue;
          }
          if (rcLeft.hasName(String.fromCString("filter" as usize))) {
            filtLam = rcFirst;
            curRecv = rcLeft.left;
            continue;
          }
        }
        walkOk = false;
      }
      if (curRecv != null && (curRecv.kind == NodeKind.Range || curRecv.kind == NodeKind.ArrayLit)) {
        this.lowerExprInStmt(curRecv, hoistBlk);
        let tid = this.freshCompTempId();
        let vName = makeElabTempName('s', 'v', 'r', tid); // _svr_N

        let bodyExpr = makeIdentView(vName, n.line, n.col);
        let ml = mapLam;
        if (ml != null) {
          let mlfc = ml.firstChild;
          let mlr = ml.right;
          if (mlfc != null && mlr != null && mlr.kind != NodeKind.Block) {
            let b = cloneAstSubstIdent(mlr, mlfc.namePtr, mlfc.nameLen, vName.data as usize, vName.len as i32);
            if (b != null) bodyExpr = b;
          }
        }
        let condExpr: AstNode? = null;
        let fl = filtLam;
        if (fl != null) {
          let flfc = fl.firstChild;
          let flr = fl.right;
          if (flfc != null && flr != null && flr.kind != NodeKind.Block) {
            condExpr = cloneAstSubstIdent(flr, flfc.namePtr, flfc.nameLen, vName.data as usize, vName.len as i32);
          }
        }

        if (termKind == 7 && curRecv.kind == NodeKind.Range) {
          n.kind = NodeKind.Comp;
          n.namePtr = vName.data as usize;
          n.nameLen = vName.len as i32;
          n.left = bodyExpr;
          n.right = curRecv;
          n.extra = condExpr;
          n.firstChild = null;
          this.lowerExprInStmt(n, hoistBlk);
          return true;
        }
        if (termKind >= 1 && termKind <= 6) {
          let isF64 = termKind != 2 && termKind != 5 && termKind != 6 && isLikelyFloatExpr(bodyExpr);
          let accName = makeElabTempName('s', 'a', 'c', tid); // _sac_N
          let initExpr: AstNode? = null;
          if (termKind == 1 || termKind == 2 || termKind == 5) initExpr = makeElabFloat(0.0, n.line, n.col) if isF64 else makeInt(0, n.line, n.col);
          else if (termKind == 6) initExpr = makeInt(1, n.line, n.col);
          else if (termKind == 3) initExpr = makeElabFloat(1e300, n.line, n.col) if isF64 else makeInt(2147483647, n.line, n.col);
          else initExpr = makeElabFloat(-1e300, n.line, n.col) if isF64 else makeInt(-2147483647, n.line, n.col);
          appendChild(hoistBlk, makeLetView(accName, initExpr, n.line, n.col));

          let stepStmt: AstNode? = null;
          if (termKind == 1 || termKind == 2) {
            let rhsV = makeInt(1, n.line, n.col) if termKind == 2 else bodyExpr;
            stepStmt = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(accName, n.line, n.col), makeElabBin(TK_PLUS, makeIdentView(accName, n.line, n.col), rhsV, n.line, n.col), n.line, n.col), n.line, n.col);
          } else if (termKind == 3 || termKind == 4) {
            let tName = makeElabTempName('s', 't', 'm', tid);
            let letT = makeLetView(tName, bodyExpr, n.line, n.col);
            let cmpOp = TK_LT if termKind == 3 else TK_GT;
            let ifP = newNode(NodeKind.If, n.line, n.col);
            ifP.left = makeElabBin(cmpOp, makeIdentView(tName, n.line, n.col), makeIdentView(accName, n.line, n.col), n.line, n.col);
            ifP.right = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(accName, n.line, n.col), makeIdentView(tName, n.line, n.col), n.line, n.col), n.line, n.col);
            let bP = newNode(NodeKind.Block, n.line, n.col);
            appendChild(bP, letT);
            appendChild(bP, ifP);
            stepStmt = bP;
          } else {
            let cmpOp = TK_NEQ if termKind == 5 else TK_EQEQ;
            let bP = newNode(NodeKind.Block, n.line, n.col);
            appendChild(bP, makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(accName, n.line, n.col), makeInt(1 if termKind == 5 else 0, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(bP, newNode(NodeKind.Break, n.line, n.col));
            let ifP = newNode(NodeKind.If, n.line, n.col);
            ifP.left = makeElabBin(cmpOp, bodyExpr, makeInt(0, n.line, n.col), n.line, n.col);
            ifP.right = bP;
            stepStmt = ifP;
          }
          let loopBlk = newNode(NodeKind.Block, n.line, n.col);
          appendChild(loopBlk, stepStmt);
          appendChild(hoistBlk, this.buildIterLoop(vName, curRecv, condExpr, loopBlk, hoistBlk, n.line, n.col));
          n.kind = NodeKind.Ident;
          n.namePtr = accName.data as usize;
          n.nameLen = accName.len as i32;
          n.left = null;
          n.right = null;
          n.firstChild = null;
          return true;
        }
      }
    }
    return false;
  }

  lowerOptAccessExpr(n: AstNode, isCall: bool): void {
    let om: AstNode? = n.left if isCall else n;
    if (om == null) return;
    let recv = om.left;
    let origArgs = n.firstChild if isCall else null;
    let callExtra = n.extra if isCall else null;

    let aHoist = newNode(NodeKind.Block, n.line, n.col);
    this.lowerExprInStmt(recv, aHoist);

    let tid = this.freshCompTempId();
    let ocName = makeElabDoubleTempName('o', 'c', tid);

    let mem = newNode(NodeKind.Member, n.line, n.col);
    mem.left = makeIdentView(ocName, n.line, n.col);
    mem.namePtr = om.namePtr;
    mem.nameLen = om.nameLen;
    mem.op = om.op;
    mem.extPtr = om.extPtr;
    mem.extLen = om.extLen;
    mem.extra = om.extra;

    let elseHoist = newNode(NodeKind.Block, n.line, n.col);
    if (mem.op == 2 && mem.extPtr != 0) {
      this.lowerExprMember(mem, elseHoist);
    }

    let accessExpr = mem;
    if (isCall) {
      let ac = origArgs;
      while (ac != null) {
        this.lowerExprInStmt(ac, elseHoist);
        ac = ac.next;
      }
      let cc = newNode(NodeKind.Call, n.line, n.col);
      cc.left = mem;
      cc.firstChild = origArgs;
      cc.extra = callExtra;
      accessExpr = cc;
    }

    if (elseHoist.firstChild != null) {
      appendChild(elseHoist, accessExpr);
      accessExpr = elseHoist;
    }

    let condExpr = makeElabBin(TK_EQEQ, makeIdentView(ocName, n.line, n.col), makeElabNull(n.line, n.col), n.line, n.col);
    let tern = newNode(NodeKind.Ternary, n.line, n.col);
    tern.left = condExpr;
    tern.right = makeElabNull(n.line, n.col);
    tern.extra = accessExpr;

    n.kind = NodeKind.Block;
    n.op = 0;
    n.intVal = 0;
    n.namePtr = 0;
    n.nameLen = 0;
    n.typeNode = null;
    n.left = null;
    n.right = null;
    n.extra = null;
    n.extPtr = 0;
    n.extLen = 0;
    n.firstChild = aHoist.firstChild;
    appendChild(n, makeLetView(ocName, recv, n.line, n.col));
    appendChild(n, tern);
  }

  lowerExprCall2(n: AstNode, hoistBlk: AstNode?): void {
    this.lowerOptAccessExpr(n, true);
  }

  lowerExprBinary(n: AstNode, hoistBlk: AstNode?): bool {
    this.lowerExprInStmt(n.left, hoistBlk);
    this.lowerExprInStmt(n.right, hoistBlk);
    let lhs = n.left;
    let rhs = n.right;
    if (lhs != null && rhs != null && rhs.kind == NodeKind.Range) {
      let x1: AstNode = lhs;
      let x2: AstNode = lhs;
      if (lhs.kind != NodeKind.Ident && lhs.kind != NodeKind.Int) {
        let tid = this.freshCompTempId();
        let tName = makeElabTempName('i', 'n', 'v', tid); // _inv_N
        appendChild(hoistBlk, makeLetView(tName, lhs, n.line, n.col));
        x1 = makeIdentView(tName, n.line, n.col);
        x2 = makeIdentView(tName, n.line, n.col);
      } else if (lhs.kind == NodeKind.Ident) {
        x2 = makeIdent(lhs.namePtr, lhs.nameLen, n.line, n.col);
      } else {
        x2 = makeInt(lhs.intVal, n.line, n.col);
      }
      let c1 = makeElabBin(TK_LTE, rhs.left, x1, n.line, n.col);
      let c2 = makeElabBin(TK_LTE if rhs.op == 1 else TK_LT, x2, rhs.right, n.line, n.col);
      n.op = TK_ANDAND;
      n.left = c1;
      n.right = c2;
      return true;
    }
    return false;
  }

  lowerExprSlice(n: AstNode, hoistBlk: AstNode?): void {
    let nl = n.left;
    let nr = n.right;
    let ne = n.extra;
    if (nl != null) this.lowerExprInStmt(nl, hoistBlk);
    if (nr != null) this.lowerExprInStmt(nr, hoistBlk);
    if (ne != null) this.lowerExprInStmt(ne, hoistBlk);
    let loExpr = nr if nr != null else makeInt(0, n.line, n.col);
    let stepExpr = n.firstChild;
    if (stepExpr != null) {
      this.lowerExprInStmt(stepExpr, hoistBlk);
      let hiExpr = ne if ne != null else makeInt(8, n.line, n.col);
      let tid = this.freshCompTempId();
      let aName = makeElabTempName('s', 'l', 'a', tid); // _sla_N
      let bName = makeElabTempName('s', 'l', 'b', tid); // _slb_N
      let iName = makeElabTempName('s', 'l', 'i', tid); // _sli_N
      let kName = makeElabTempName('s', 'l', 'k', tid); // _slk_N

      let isF64 = isLikelyFloatExpr(n.left);
      let elemSz = 8 if isF64 else 4;
      appendChild(hoistBlk, makeLetView(aName, n.left, n.line, n.col));
      let castAlloc = newNode(NodeKind.Cast, n.line, n.col);
      castAlloc.left = makeElabAllocCall(makeInt(64 * elemSz, n.line, n.col), n.line, n.col);
      castAlloc.typeNode = makeElabPtrType(isF64, n.line, n.col);
      appendChild(hoistBlk, makeElabLetView(bName, makeElabPtrType(isF64, n.line, n.col), castAlloc, n.line, n.col));
      appendChild(hoistBlk, makeLetView(iName, loExpr, n.line, n.col));
      appendChild(hoistBlk, makeLetView(kName, makeInt(0, n.line, n.col), n.line, n.col));

      let whNode = newNode(NodeKind.While, n.line, n.col);
      whNode.left = makeElabBin(TK_LT, makeIdentView(iName, n.line, n.col), hiExpr, n.line, n.col);
      let wBlk = newNode(NodeKind.Block, n.line, n.col);
      appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bName, makeIdentView(kName, n.line, n.col), n.line, n.col), makeElabIdx(aName, makeIdentView(iName, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
      appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(kName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
      appendChild(wBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(iName, n.line, n.col), stepExpr, n.line, n.col), n.line, n.col));
      whNode.right = wBlk;
      appendChild(hoistBlk, whNode);

      n.kind = NodeKind.Ident;
      n.namePtr = bName.data as usize;
      n.nameLen = bName.len as i32;
      n.left = null;
      n.right = null;
      n.extra = null;
      n.firstChild = null;
      return;
    }
    // Fat-slice lowering (`s[lo..hi]`, `s[..hi]`, `s[lo..]`, `arr[lo..hi]`, `arr[lo:hi]`):
    // Produces `Slice<T> { data: &base.data[lo], len: hi - lo }` for `Slice<T>`/`Vector<T>`,
    // `String { data: &base.data[lo], len: hi - lo }` for `String`,
    // and `Slice<T> { data: &base[lo], len: hi - lo }` for `T*`/array literals when upper bound is known.
    let baseExpr = n.left;
    let baseTy = this.inferTypeNodeFromExpr(baseExpr);
    let isSliceOrVec = false;
    let isStringView = false;
    let isPtrBase = false;
    let elemTy: AstNode? = null;
    if (baseTy != null && baseTy.kind == NodeKind.TypeNamed) {
      let bfc = baseTy.firstChild;
      if (
        bfc != null &&
        (baseTy.hasName(String.fromCString("Slice" as usize)) || baseTy.hasName(String.fromCString("Vector" as usize)))
      ) {
        isSliceOrVec = true;
        elemTy = cloneAstSubstIdent(bfc, 0, 0, 0, 0);
      } else if (baseTy.hasName(String.fromCString("String" as usize))) {
        isStringView = true;
      } else if (bfc != null && baseTy.hasName(String.fromCString("ptr" as usize))) {
        isPtrBase = true;
        elemTy = cloneAstSubstIdent(bfc, 0, 0, 0, 0);
      }
    }
    let arrLen = this.inferElabArrLen(baseExpr);
    if (!isSliceOrVec && !isStringView && !isPtrBase && (ne != null || arrLen > 0)) {
      isPtrBase = true;
      let isF64 = isLikelyFloatExpr(baseExpr);
      elemTy = makeType("f64" as usize, 3, n.line, n.col) if isF64 else makeType("i32" as usize, 3, n.line, n.col);
    }

    if (isSliceOrVec || isStringView || (isPtrBase && (ne != null || arrLen > 0))) {
      let tid = this.freshCompTempId();
      let bName = makeElabTempName('s', 'l', 'b', tid); // _slb_N
      let loName = makeElabTempName('s', 'l', 'l', tid); // _sll_N
      let hiName = makeElabTempName('s', 'l', 'h', tid); // _slh_N
      let targetBlk = hoistBlk if hoistBlk != null else newNode(NodeKind.Block, n.line, n.col);

      appendChild(targetBlk, makeLetView(bName, baseExpr, n.line, n.col));
      appendChild(targetBlk, makeElabLetView(loName, makeType("isize" as usize, 5, n.line, n.col), loExpr, n.line, n.col));

      let hiInit: AstNode? = ne;
      if (hiInit == null) {
        if (isSliceOrVec || isStringView) {
          let lm = newNode(NodeKind.Member, n.line, n.col);
          lm.left = makeIdentView(bName, n.line, n.col);
          lm.namePtr = "len" as usize;
          lm.nameLen = 3;
          hiInit = lm;
        } else {
          hiInit = makeInt(arrLen, n.line, n.col);
        }
      }
      appendChild(targetBlk, makeElabLetView(hiName, makeType("isize" as usize, 5, n.line, n.col), hiInit, n.line, n.col));

      // Clamp: if (lo < 0) lo = 0;
      let ifLo = newNode(NodeKind.If, n.line, n.col);
      ifLo.left = makeElabBin(TK_LT, makeIdentView(loName, n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col);
      ifLo.right = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(loName, n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col), n.line, n.col);
      appendChild(targetBlk, ifLo);

      // Clamp lo and hi to container length when known (clamp lo BEFORE hi so OOB slices yield &data[len], len=0).
      if (isSliceOrVec || isStringView) {
        let lenMemLo1 = newNode(NodeKind.Member, n.line, n.col);
        lenMemLo1.left = makeIdentView(bName, n.line, n.col);
        lenMemLo1.namePtr = "len" as usize;
        lenMemLo1.nameLen = 3;
        let lenMemLo2 = newNode(NodeKind.Member, n.line, n.col);
        lenMemLo2.left = makeIdentView(bName, n.line, n.col);
        lenMemLo2.namePtr = "len" as usize;
        lenMemLo2.nameLen = 3;
        let ifLoMax = newNode(NodeKind.If, n.line, n.col);
        ifLoMax.left = makeElabBin(TK_GT, makeIdentView(loName, n.line, n.col), lenMemLo1, n.line, n.col);
        ifLoMax.right = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(loName, n.line, n.col), lenMemLo2, n.line, n.col), n.line, n.col);
        appendChild(targetBlk, ifLoMax);

        let lenMem2 = newNode(NodeKind.Member, n.line, n.col);
        lenMem2.left = makeIdentView(bName, n.line, n.col);
        lenMem2.namePtr = "len" as usize;
        lenMem2.nameLen = 3;
        let lenMem3 = newNode(NodeKind.Member, n.line, n.col);
        lenMem3.left = makeIdentView(bName, n.line, n.col);
        lenMem3.namePtr = "len" as usize;
        lenMem3.nameLen = 3;
        let ifHi = newNode(NodeKind.If, n.line, n.col);
        ifHi.left = makeElabBin(TK_GT, makeIdentView(hiName, n.line, n.col), lenMem2, n.line, n.col);
        ifHi.right = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(hiName, n.line, n.col), lenMem3, n.line, n.col), n.line, n.col);
        appendChild(targetBlk, ifHi);
      } else if (arrLen > 0) {
        let ifLoMax = newNode(NodeKind.If, n.line, n.col);
        ifLoMax.left = makeElabBin(TK_GT, makeIdentView(loName, n.line, n.col), makeInt(arrLen, n.line, n.col), n.line, n.col);
        ifLoMax.right = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(loName, n.line, n.col), makeInt(arrLen, n.line, n.col), n.line, n.col), n.line, n.col);
        appendChild(targetBlk, ifLoMax);

        let ifHi = newNode(NodeKind.If, n.line, n.col);
        ifHi.left = makeElabBin(TK_GT, makeIdentView(hiName, n.line, n.col), makeInt(arrLen, n.line, n.col), n.line, n.col);
        ifHi.right = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(hiName, n.line, n.col), makeInt(arrLen, n.line, n.col), n.line, n.col), n.line, n.col);
        appendChild(targetBlk, ifHi);
      }

      // Clamp: if (hi < lo) hi = lo;
      let ifOrd = newNode(NodeKind.If, n.line, n.col);
      ifOrd.left = makeElabBin(TK_LT, makeIdentView(hiName, n.line, n.col), makeIdentView(loName, n.line, n.col), n.line, n.col);
      ifOrd.right = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(hiName, n.line, n.col), makeIdentView(loName, n.line, n.col), n.line, n.col), n.line, n.col);
      appendChild(targetBlk, ifOrd);

      let dataBase: AstNode = makeIdentView(bName, n.line, n.col);
      if (isSliceOrVec || isStringView) {
        let dm = newNode(NodeKind.Member, n.line, n.col);
        dm.left = dataBase;
        dm.namePtr = "data" as usize;
        dm.nameLen = 4;
        dataBase = dm;
      }
      let idxNode = newNode(NodeKind.Index, n.line, n.col);
      idxNode.left = dataBase;
      idxNode.right = makeIdentView(loName, n.line, n.col);
      let addrNode = newNode(NodeKind.Unary, n.line, n.col);
      addrNode.op = TK_AMP;
      addrNode.left = idxNode;

      let pData = newNode(NodeKind.Prop, n.line, n.col);
      pData.namePtr = "data" as usize;
      pData.nameLen = 4;
      pData.right = addrNode;

      let pLen = newNode(NodeKind.Prop, n.line, n.col);
      pLen.namePtr = "len" as usize;
      pLen.nameLen = 3;
      pLen.right = makeElabBin(TK_MINUS, makeIdentView(hiName, n.line, n.col), makeIdentView(loName, n.line, n.col), n.line, n.col);

      let recIdent = makeIdent("String" as usize, 6, n.line, n.col) if isStringView else makeIdent("Slice" as usize, 5, n.line, n.col);

      if (hoistBlk != null) {
        n.kind = NodeKind.RecordLit;
        n.left = recIdent;
        n.right = null;
        n.extra = null if isStringView else elemTy;
        n.firstChild = null;
        appendChild(n, pData);
        appendChild(n, pLen);
      } else {
        let rec = newNode(NodeKind.RecordLit, n.line, n.col);
        rec.left = recIdent;
        rec.extra = null if isStringView else elemTy;
        appendChild(rec, pData);
        appendChild(rec, pLen);
        appendChild(targetBlk, rec);
        n.kind = NodeKind.Block;
        n.left = null;
        n.right = null;
        n.extra = null;
        n.firstChild = targetBlk.firstChild;
      }
      return;
    }

    let idxNode = newNode(NodeKind.Index, n.line, n.col);
    idxNode.left = n.left;
    idxNode.right = loExpr;
    n.kind = NodeKind.Unary;
    n.op = TK_AMP;
    n.left = idxNode;
    n.right = null;
    n.extra = null;
  }

  blockHasReturn(node: AstNode?): bool {
    if (node == null) return false;
    let k = node.kind;
    if (k == NodeKind.Return) return node.left != null;
    if (k == NodeKind.Lambda) return false;
    if (k == NodeKind.Block) {
      let ch = node.firstChild;
      while (ch != null) {
        if (this.blockHasReturn(ch)) return true;
        ch = ch.next;
      }
      return false;
    }
    if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
      return this.blockHasReturn(node.right) || this.blockHasReturn(node.extra);
    }
    if (k == NodeKind.While || k == NodeKind.With || k == NodeKind.ForIn) {
      return this.blockHasReturn(node.right);
    }
    if (k == NodeKind.For) return this.blockHasReturn(node.firstChild);
    if (k == NodeKind.Match) {
      let arm = node.firstChild;
      while (arm != null) {
        if (this.blockHasReturn(arm.right)) return true;
        arm = arm.next;
      }
      return false;
    }
    if (k == NodeKind.Try) return this.blockHasReturn(node.right);
    return false;
  }

  inferElabGenericCallArgs(call: AstNode, cf: AstNode, skipRecv: bool): AstNode? {
    let tpHead = cf.left;
    if (tpHead == null) return null;
    let argHead: AstNode? = null;
    let argTail: AstNode? = null;
    let tp: AstNode? = tpHead;
    while (tp != null) {
      let tpName = tp.nameView();
      let matched: AstNode? = null;
      let pCur = cf.firstChild;
      if (skipRecv && pCur != null && (pCur.hasName(String.fromCString("this" as usize)) || pCur.hasName(String.fromCString("self" as usize)))) {
        pCur = pCur.next;
      }
      let aCur = call.firstChild;
      while (pCur != null && aCur != null) {
        while (pCur != null && pCur.kind != NodeKind.Param) pCur = pCur.next;
        if (pCur == null) break;
        if (pCur.typeNode != null) {
          let argTy = this.inferTypeNodeFromExpr(aCur);
          if (argTy != null) {
            matched = matchElabTypeParamFromArg(pCur.typeNode, argTy, tpName, 0);
            if (matched != null) break;
          }
        }
        pCur = pCur.next;
        aCur = aCur.next;
      }
      if (matched == null) return null;
      matched.next = null;
      if (argTail == null) {
        argHead = matched;
        argTail = matched;
      } else {
        argTail.next = matched;
        argTail = matched;
      }
      tp = tp.next;
    }
    return argHead;
  }

  refineGenericCallRetType(call: AstNode): AstNode? {
    if (call.kind != NodeKind.Call) return null;
    let cal = call.left;
    if (cal == null) return null;
    if (cal.kind == NodeKind.Ident) {
      let cf = findFnByName(this.prog, cal.nameView());
      if (cf == null || cf.left == null || cf.extra == null) return null;
      let typeArgs = call.extra;
      if (typeArgs == null) {
        typeArgs = this.inferElabGenericCallArgs(call, cf, false);
      }
      if (typeArgs == null) return null;
      let sub = substElabTypeParams(cf.extra, cf.left, typeArgs, 0);
      if (sub != null && !typeContainsUnresolvedParam(sub, cf.left, 0)) return sub;
      return null;
    }
    if (cal.kind == NodeKind.Member || cal.kind == NodeKind.OptMember) {
      let cll = cal.left;
      if (cll == null) return null;
      let recvTy = unwrapElabPtrOrOptType(this.inferTypeNodeFromExprRef(cll));
      if (recvTy != null && recvTy.kind == NodeKind.TypeNamed) {
        let cf = findMethodFnByName(this.prog, recvTy.nameView(), cal.nameView());
        if (cf == null || cf.extra == null) return null;
        let retTy: AstNode? = cf.extra;
        let clsDecl = findTypeDeclByName(this.prog, recvTy.nameView());
        if (clsDecl != null && clsDecl.left != null && recvTy.firstChild != null) {
          retTy = substElabTypeParams(retTy, clsDecl.left, recvTy.firstChild, 0);
        }
        if (cf.left != null && retTy != null) {
          let typeArgs = call.extra;
          if (typeArgs == null) {
            typeArgs = this.inferElabGenericCallArgs(call, cf, true);
          }
          if (typeArgs != null) {
            retTy = substElabTypeParams(retTy, cf.left, typeArgs, 0);
          }
        }
        if (retTy != null) {
          if (clsDecl != null && clsDecl.left != null && typeContainsUnresolvedParam(retTy, clsDecl.left, 0)) return null;
          if (cf.left != null && typeContainsUnresolvedParam(retTy, cf.left, 0)) return null;
          if (retTy != cf.extra) return retTy;
        }
      } else if (cll.kind == NodeKind.Ident) {
        let cf = findMethodFnByName(this.prog, cll.nameView(), cal.nameView());
        if (cf == null || cf.left == null || cf.extra == null) return null;
        let typeArgs = call.extra;
        if (typeArgs == null) {
          typeArgs = this.inferElabGenericCallArgs(call, cf, false);
        }
        if (typeArgs == null) return null;
        let sub = substElabTypeParams(cf.extra, cf.left, typeArgs, 0);
        if (sub != null && !typeContainsUnresolvedParam(sub, cf.left, 0)) return sub;
      }
    }
    return null;
  }

  refineLocalFromGenericCall(name: String, initExpr: AstNode?): void {
    if (initExpr == null || initExpr.kind != NodeKind.Call) return;
    let loc = this.findElabLocal(name);
    if (loc == null) return;
    let refined = this.refineGenericCallRetType(initExpr);
    if (refined != null) {
      loc.typeNode = refined;
      return;
    }
    let cal = initExpr.left;
    if (cal != null && cal.kind == NodeKind.Ident) {
      let cf = findFnByName(this.prog, cal.nameView());
      if (cf != null && cf.left != null && typeContainsUnresolvedParam(loc.typeNode, cf.left, 0)) {
        loc.typeNode = null;
      }
    }
  }

  inferLambdaReturnTypeNode(node: AstNode?): AstNode? {
    if (node == null) return null;
    if (node.kind != NodeKind.Block) {
      if (node.kind == NodeKind.Call) {
        let refTy = this.refineGenericCallRetType(node);
        if (refTy != null) return refTy;
      }
      return this.inferTypeNodeFromExpr(node);
    }
    let savedLoc = this.localHead;
    let found: AstNode? = null;
    let ch = node.firstChild;
    while (ch != null) {
      let cl = ch.left;
      if (ch.kind == NodeKind.Let && ch.op == 0) {
        this.recordElabLocal(ch.nameView(), ch.typeNode, ch.right);
        if (ch.typeNode == null) {
          this.refineLocalFromGenericCall(ch.nameView(), ch.right);
        }
      } else if (ch.kind == NodeKind.Return && cl != null) {
        if (cl.kind == NodeKind.Call) {
          found = this.refineGenericCallRetType(cl);
        }
        if (found == null) found = this.inferTypeNodeFromExpr(cl);
      } else if (ch.kind == NodeKind.Block) {
        found = this.inferLambdaReturnTypeNode(ch);
      } else if (ch.kind == NodeKind.If) {
        found = this.inferLambdaReturnTypeNode(ch.right);
        if (found == null) found = this.inferLambdaReturnTypeNode(ch.extra);
      } else if (ch.kind == NodeKind.While) {
        found = this.inferLambdaReturnTypeNode(ch.right);
      } else if (ch.kind == NodeKind.For) {
        found = this.inferLambdaReturnTypeNode(ch.firstChild);
      }
      if (found != null) break;
      ch = ch.next;
    }
    this.releaseElabLocalsTo(savedLoc);
    return found;
  }

  inferLambdaReturnKind(node: AstNode?): i32 {
    if (node == null) return 0;
    if (node.kind != NodeKind.Block) return this.inferTypeKindFromAst(null, node);
    let ch = node.firstChild;
    while (ch != null) {
      let cl = ch.left;
      if (ch.kind == NodeKind.Return && cl != null) {
        let tk = this.inferTypeKindFromAst(null, cl);
        if (tk == 1 || tk == 2) return tk;
      } else if (ch.kind == NodeKind.Block) {
        let bk = this.inferLambdaReturnKind(ch);
        if (bk == 1 || bk == 2) return bk;
      } else if (ch.kind == NodeKind.If) {
        let tk1 = this.inferLambdaReturnKind(ch.right);
        if (tk1 == 1 || tk1 == 2) return tk1;
        let tk2 = this.inferLambdaReturnKind(ch.extra);
        if (tk2 == 1 || tk2 == 2) return tk2;
      } else if (ch.kind == NodeKind.While) {
        let wk = this.inferLambdaReturnKind(ch.right);
        if (wk == 1 || wk == 2) return wk;
      } else if (ch.kind == NodeKind.For) {
        let fk = this.inferLambdaReturnKind(ch.firstChild);
        if (fk == 1 || fk == 2) return fk;
      }
      ch = ch.next;
    }
    return 0;
  }

  lowerExprLambda(n: AstNode, hoistBlk: AstNode?): void {
    let tid = this.freshCompTempId();
    let fnName = makeElabTempName('l', 'a', 'm', tid); // _lam_N

    let fnN = newNode(NodeKind.Fn, n.line, n.col);
    fnN.namePtr = fnName.data as usize;
    fnN.nameLen = fnName.len as i32;
    // Collect free captured variables from body (both expression and block bodies)
    let capBox = AstNodeBox { node: null };
    let nr = n.right;
    if (nr != null) {
      this.collectFreeCaptures(nr, n.firstChild, null, capBox);
    }
    let capHead = capBox.node;
    // Ensure all params have a typeNode (default i32)
    let origParamHead = n.firstChild;
    let pCur = origParamHead;
    while (pCur != null) {
      if (pCur.typeNode == null) {
        pCur.typeNode = makeElabI32Type(pCur.line, pCur.col);
      }
      pCur = pCur.next;
    }
    let capCount = 0;
    if (capHead != null) {
      let cTail: AstNode = capHead;
      capCount = 1;
      while (true) {
        let cnxt = cTail.next;
        if (cnxt == null) break;
        cTail = cnxt;
        capCount += 1;
      }
      cTail.next = origParamHead;
      fnN.firstChild = capHead;
    } else {
      fnN.firstChild = origParamHead;
    }
    let savedLamH = this.lamHead;
    let savedLocH = this.localHead;
    this.lamHead = null;
    this.localHead = null;
    let lpC = fnN.firstChild;
    while (lpC != null) {
      this.recordElabLocal(lpC.nameView(), lpC.typeNode, null);
      lpC = lpC.next;
    }
    let explicitRet = n.typeNode;
    let isVoidLam = false;
    let retKind = 0;
    let retTyNode: AstNode? = null;
    if (explicitRet != null) {
      if (isElabVoidTypeNode(explicitRet)) {
        isVoidLam = true;
        fnN.extra = null;
      } else {
        retTyNode = cloneAstSubstIdent(explicitRet, 0, 0, 0, 0);
        this.lowerTupleTypeNode(retTyNode);
        retKind = this.inferTypeKindFromAst(retTyNode, null);
        fnN.extra = retTyNode;
      }
    } else {
      isVoidLam = nr == null || (nr.kind == NodeKind.Block && !this.blockHasReturn(nr));
      if (isVoidLam) {
        fnN.extra = null;
      } else {
        retTyNode = this.inferLambdaReturnTypeNode(nr);
        if (retTyNode != null && isElabVoidTypeNode(retTyNode)) {
          isVoidLam = true;
          retTyNode = null;
          fnN.extra = null;
        } else {
          retKind = this.inferTypeKindFromAst(retTyNode, null);
          if (retTyNode == null) retKind = this.inferLambdaReturnKind(nr);
          if (retTyNode != null) fnN.extra = retTyNode;
          else if (retKind == 1) fnN.extra = makeElabF64Type(n.line, n.col);
          else if (retKind == 2) fnN.extra = makeElabU8PtrType(n.line, n.col);
          else fnN.extra = makeElabI32Type(n.line, n.col);
        }
      }
    }
    let savedLastBoxed = gLastCellBoxedFn;
    if (nr != null && nr.kind == NodeKind.Block) {
      fnN.right = nr;
      this.boxMutCapturedInFn(fnN);
      this.lowerStmtNode(fnN.right);
    } else {
      let blk = newNode(NodeKind.Block, n.line, n.col);
      if (isVoidLam) {
        if (nr != null) appendChild(blk, makeElabExprStmt(nr, n.line, n.col));
      } else {
        let ret = newNode(NodeKind.Return, n.line, n.col);
        ret.left = nr;
        appendChild(blk, ret);
      }
      fnN.right = blk;
      this.boxMutCapturedInFn(fnN);
      this.lowerStmtNode(blk);
    }
    gLastCellBoxedFn = savedLastBoxed;
    this.lamHead = savedLamH;
    this.releaseElabLocalsTo(null);
    this.localHead = savedLocH;
    appendChild(this.prog, fnN);

    // Emit box trampoline _lmb_N(framePtr: i64*): i32 -> _lam_N(_env[1..], frame[1..])
    let boxFnName = makeElabTempName('l', 'm', 'b', tid); // _lmb_N
    let frName = makeElabTempName('f', 'r', 'm', tid); // _frm_N
    let enName = makeElabTempName('e', 'n', 'v', tid); // _env_N

    let boxFn = newNode(NodeKind.Fn, n.line, n.col);
    boxFn.namePtr = boxFnName.data as usize;
    boxFn.nameLen = boxFnName.len as i32;
    let frParam = newNode(NodeKind.Param, n.line, n.col);
    frParam.namePtr = frName.data as usize;
    frParam.nameLen = frName.len as i32;
    frParam.typeNode = makeElabI64PtrType(n.line, n.col);
    boxFn.firstChild = frParam;
    boxFn.extra = makeElabI32Type(n.line, n.col);
    let boxBlk = newNode(NodeKind.Block, n.line, n.col);
    if (capCount > 0) {
      appendChild(boxBlk, makeElabLetView(enName, makeElabI64PtrType(n.line, n.col), makeElabCast(makeElabCast(makeElabIdx(frName, makeInt(0, n.line, n.col), n.line, n.col), makeElabUsizeType(n.line, n.col), n.line, n.col), makeElabI64PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
    }
    let fwdCall = newNode(NodeKind.Call, n.line, n.col);
    fwdCall.left = makeIdentView(fnName, n.line, n.col);
    let ccUnpack = capHead;
    let ci = 1;
    while (ccUnpack != null && ci <= capCount) {
      let ctn = ccUnpack.typeNode;
      appendChild(fwdCall, this.unpackClosureSlot(enName, ci, ctn, this.inferTypeKindFromAst(ctn, null) == 1, n.line, n.col));
      ccUnpack = ccUnpack.next;
      ci += 1;
    }
    let opUnpack = origParamHead;
    let pi = 1;
    while (opUnpack != null) {
      let otn = opUnpack.typeNode;
      appendChild(fwdCall, this.unpackClosureSlot(frName, pi, otn, this.inferTypeKindFromAst(otn, null) == 1, n.line, n.col));
      opUnpack = opUnpack.next;
      pi += 1;
    }
    this.emitBoxFnReturn(boxBlk, frName, fwdCall, retTyNode, isVoidLam, retKind == 1, n.line, n.col);
    boxFn.right = boxBlk;
    appendChild(this.prog, boxFn);

    if (hoistBlk != null) {
      let cbName = makeElabTempName('c', 'l', 'b', tid); // _clb_N
      appendChild(hoistBlk, makeElabLetView(cbName, makeElabI64PtrType(n.line, n.col), makeElabCast(makeElabAllocCall(makeInt((1 + capCount) * 8, n.line, n.col), n.line, n.col), makeElabI64PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
      let faCall = makeElabCall1(String.fromCString("fnAddr" as usize), makeIdentView(boxFnName, n.line, n.col), n.line, n.col);
      appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(cbName, makeInt(0, n.line, n.col), n.line, n.col), makeElabCast(faCall, makeElabI64Type(n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
      let cc = capHead;
      let idxC = 1;
      while (cc != null && idxC <= capCount) {
        if (this.inferTypeKindFromAst(cc.typeNode, null) == 1) {
          let fIdx = this.makeFrameF64Slot(cbName, idxC, n.line, n.col);
          appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, fIdx, makeIdent(cc.namePtr, cc.nameLen, n.line, n.col), n.line, n.col), n.line, n.col));
        } else if (isElabF32TypeNode(cc.typeNode)) {
          let fIdx = this.makeFrameF64Slot(cbName, idxC, n.line, n.col);
          appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, fIdx, makeElabCast(makeIdent(cc.namePtr, cc.nameLen, n.line, n.col), makeElabF64Type(n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        } else if (isPointerOrRefCaptureType(this.prog, cc.typeNode)) {
          emitPackPtrCaptureSlot(hoistBlk, cbName, idxC, makeIdent(cc.namePtr, cc.nameLen, n.line, n.col), n.line, n.col);
        } else {
          appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(cbName, makeInt(idxC, n.line, n.col), n.line, n.col), makeElabCast(makeIdent(cc.namePtr, cc.nameLen, n.line, n.col), makeElabI64Type(n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        }
        cc = cc.next;
        idxC += 1;
      }
      n.kind = NodeKind.Cast;
      n.left = makeIdentView(cbName, n.line, n.col);
      n.typeNode = makeElabFnTypeNode(origParamHead, fnN.extra, n.line, n.col);
      n.extPtr = fnName.data as usize;
      n.extLen = fnName.len as i32;
      n.extra = capHead;
      n.intVal = capCount;
      n.firstChild = null;
      n.right = null;
    } else {
      n.kind = NodeKind.Ident;
      n.namePtr = fnName.data as usize;
      n.nameLen = fnName.len as i32;
      n.extra = capHead;
      n.intVal = capCount;
      n.firstChild = null;
      n.right = null;
    }
  }

  isBoxedRefExpr(expr: AstNode?): bool {
    if (expr == null) return false;
    let l = expr.left;
    if (expr.kind != NodeKind.Index || l == null) return false;
    return l.kind == NodeKind.Ident && l.nameView().startsWith(String.fromCString("_ref_" as usize));
  }

  isOptChainExpr(expr: AstNode?): bool {
    if (expr == null) return false;
    if (expr.kind == NodeKind.OptMember) return true;
    let nl = expr.left;
    return expr.kind == NodeKind.Call && nl != null && nl.kind == NodeKind.OptMember;
  }

  collectOptChainLinks(expr: AstNode?, baseBox: AstNodeBox): OptChainLink? {
    let head: OptChainLink? = null;
    let count = 0;
    let cur = expr;
    while (cur != null && count < 32) {
      let nl = cur.left;
      if (cur.kind == NodeKind.OptMember) {
        head = OptChainLink { node: cur, next: head };
        count += 1;
        cur = nl;
      } else if (cur.kind == NodeKind.Call && nl != null && nl.kind == NodeKind.OptMember) {
        head = OptChainLink { node: cur, next: head };
        count += 1;
        cur = nl.left;
      } else {
        break;
      }
    }
    baseBox.node = cur;
    return head;
  }

  makeMemberFromOptLink(ln: AstNode, recvExpr: AstNode?, hoistBlk: AstNode?, line: i32, col: i32): AstNode {
    let isCall = ln.kind == NodeKind.Call;
    let omOpt = ln.left if isCall else ln;
    let om = omOpt if omOpt != null else ln;
    if (!isCall && om.op == 4) {
      let idxN = newNode(NodeKind.Index, line, col);
      idxN.left = recvExpr;
      idxN.right = om.right;
      if (hoistBlk != null && idxN.right != null) {
        this.lowerExprInStmt(idxN.right, hoistBlk);
      }
      return idxN;
    }
    if (!isCall && om.op == 5) {
      let callN = newNode(NodeKind.Call, line, col);
      callN.left = recvExpr;
      callN.firstChild = om.firstChild;
      if (hoistBlk != null) {
        let ac = callN.firstChild;
        while (ac != null) {
          this.lowerExprInStmt(ac, hoistBlk);
          ac = ac.next;
        }
      }
      return callN;
    }
    let mem = newNode(NodeKind.Member, line, col);
    mem.left = recvExpr;
    mem.namePtr = om.namePtr;
    mem.nameLen = om.nameLen;
    mem.op = om.op;
    mem.extPtr = om.extPtr;
    mem.extLen = om.extLen;
    mem.extra = om.extra;
    if (hoistBlk != null && mem.op == 2 && mem.extPtr != 0) {
      this.lowerExprMember(mem, hoistBlk);
    }
    if (!isCall) return mem;
    if (hoistBlk != null) {
      let ac = ln.firstChild;
      while (ac != null) {
        this.lowerExprInStmt(ac, hoistBlk);
        ac = ac.next;
      }
    }
    let cc = newNode(NodeKind.Call, line, col);
    cc.left = mem;
    cc.firstChild = ln.firstChild;
    cc.extra = ln.extra;
    return cc;
  }

  lowerStmtOptChain(stmtNode: AstNode): void {
    let baseBox = AstNodeBox { node: null };
    let links = this.collectOptChainLinks(stmtNode.left, baseBox);
    if (links == null) return;

    let line = stmtNode.line;
    let col = stmtNode.col;
    let outerBlk = newNode(NodeKind.Block, line, col);
    let curBlk = outerBlk;
    let curRecv = baseBox.node;

    let link: OptChainLink? = links;
    while (link != null) {
      let tid = this.freshCompTempId();
      let ocName = makeElabDoubleTempName('o', 'c', tid);
      appendChild(curBlk, makeLetView(ocName, curRecv, line, col));

      let ifN = newNode(NodeKind.If, line, col);
      ifN.left = makeElabBin(TK_NEQ, makeIdentView(ocName, line, col), makeElabNull(line, col), line, col);
      let nextBlk = newNode(NodeKind.Block, line, col);
      ifN.right = nextBlk;
      appendChild(curBlk, ifN);

      let nextExpr = this.makeMemberFromOptLink(link.node, makeIdentView(ocName, line, col), null, line, col);
      let nxtLink = link.next;
      if (nxtLink == null) {
        appendChild(nextBlk, makeElabExprStmt(nextExpr, line, col));
      } else {
        curRecv = nextExpr;
        curBlk = nextBlk;
      }
      link = nxtLink;
    }

    stmtNode.kind = NodeKind.Block;
    stmtNode.op = 0;
    stmtNode.intVal = 0;
    stmtNode.left = null;
    stmtNode.right = null;
    stmtNode.extra = null;
    stmtNode.firstChild = outerBlk.firstChild;
  }

  isOptChainFinalNullable(base: AstNode?, links: OptChainLink?): bool {
    if (links == null) return false;
    let curTy = this.inferTypeNodeFromExpr(base);
    if (curTy == null) return false;
    let link: OptChainLink? = links;
    while (link != null) {
      let recvTy = unwrapElabPtrOrOptType(curTy);
      if (recvTy == null) return false;
      let recvName = recvTy.nameView();
      let ln = link.node;
      let isCall = ln.kind == NodeKind.Call;
      let omOpt = ln.left if isCall else ln;
      if (omOpt == null) return false;
      let nextTy: AstNode? = null;
      if (isCall) {
        let mName = joinMethodName(recvName, omOpt.nameView());
        let fnNode = findFnByName(this.prog, mName);
        if (fnNode != null) nextTy = fnNode.extra;
      } else {
        let decl = findTypeDeclByName(this.prog, recvName);
        if (decl != null) {
          let ch = decl.firstChild;
          while (ch != null) {
            if ((ch.kind == NodeKind.Field || ch.kind == NodeKind.Prop) && ch.hasName(omOpt.nameView())) {
              nextTy = ch.typeNode;
              break;
            }
            ch = ch.next;
          }
        }
      }
      if (nextTy == null) return false;
      curTy = nextTy;
      link = link.next;
    }
    return isElabOptTypeNode(curTy);
  }

  buildCoalesceOptChain(
    link: OptChainLink,
    isOuter: bool,
    recvExpr: AstNode?,
    prevHoist: AstNode?,
    fbExpr: AstNode?,
    finalIsOpt: bool,
    line: i32,
    col: i32
  ): AstNode {
    let tid = this.freshCompTempId();
    let ocName = makeElabDoubleTempName('o', 'c', tid);
    let blk = newNode(NodeKind.Block, line, col);
    if (prevHoist != null && prevHoist.firstChild != null) {
      blk.firstChild = prevHoist.firstChild;
    }
    appendChild(blk, makeLetView(ocName, recvExpr, line, col));

    let stepHoist = newNode(NodeKind.Block, line, col);
    let stepExpr = this.makeMemberFromOptLink(link.node, makeIdentView(ocName, line, col), stepHoist, line, col);
    let thenExpr: AstNode? = null;
    let nxtLink = link.next;
    if (nxtLink != null) {
      thenExpr = this.buildCoalesceOptChain(nxtLink, false, stepExpr, stepHoist, fbExpr, finalIsOpt, line, col);
    } else if (finalIsOpt) {
      let ncTid = this.freshCompTempId();
      let ncName = makeElabDoubleTempName('n', 'c', ncTid);
      let innerBlk = newNode(NodeKind.Block, line, col);
      if (stepHoist.firstChild != null) {
        innerBlk.firstChild = stepHoist.firstChild;
      }
      appendChild(innerBlk, makeLetView(ncName, stepExpr, line, col));
      let ncCond = makeElabBin(TK_NEQ, makeIdentView(ncName, line, col), makeElabNull(line, col), line, col);
      let ncTern = newNode(NodeKind.Ternary, line, col);
      ncTern.left = ncCond;
      ncTern.right = makeIdentView(ncName, line, col);
      ncTern.extra = cloneAstSubstIdent(fbExpr, 0, 0, 0, 0);
      appendChild(innerBlk, ncTern);
      thenExpr = innerBlk;
    } else if (stepHoist.firstChild != null) {
      appendChild(stepHoist, stepExpr);
      thenExpr = stepHoist;
    } else {
      thenExpr = stepExpr;
    }

    let cond = makeElabBin(TK_NEQ, makeIdentView(ocName, line, col), makeElabNull(line, col), line, col);
    let fbArm = fbExpr if isOuter else cloneAstSubstIdent(fbExpr, 0, 0, 0, 0);
    let tern = newNode(NodeKind.Ternary, line, col);
    tern.left = cond;
    tern.right = thenExpr;
    tern.extra = fbArm;
    appendChild(blk, tern);
    return blk;
  }

  lowerExprCoalesce(n: AstNode): void {
    let line = n.line;
    let col = n.col;
    let lhs = n.left;
    let rhs = n.right;
    let isNonNullAssert = n.op == 2;
    let narrowPtr: usize = 0;
    let narrowLen: i32 = 0;
    if (isNonNullAssert && lhs != null) {
      if (lhs.kind == NodeKind.Ident) {
        narrowPtr = lhs.namePtr;
        narrowLen = lhs.nameLen;
      } else if (lhs.kind == NodeKind.Member) {
        let cur: AstNode? = lhs;
        let depth = 0;
        while (cur != null && cur.kind == NodeKind.Member && depth < 16) {
          cur = cur.left;
          depth += 1;
        }
        if (cur != null && cur.kind == NodeKind.Ident) {
          unsafe { let parts = alloc((depth + 1) * (sizeof(AstNode) as i32)) as AstNode*;
          let walk: AstNode? = lhs;
          let idx = depth;
          while (walk != null && idx >= 0) {
            parts[idx] = walk;
            if (walk.kind == NodeKind.Member) walk = walk.left;
            else walk = null;
            idx -= 1;
          }
          let pb = new ByteBuffer(64);
          for (let pi = 0; pi <= depth; pi += 1) {
            if (pi > 0) pb.writeByte('.' as u8);
            pb.writeBytes(parts[pi].namePtr as u8*, parts[pi].nameLen as isize);
          }
          let pv = pb.toView();
          narrowPtr = pv.data as usize;
          narrowLen = pv.len as i32; }
        }
      }
    }

    let fbHoist = newNode(NodeKind.Block, line, col);
    this.lowerExprInStmt(rhs, fbHoist);
    let fbExpr = rhs;
    if (fbHoist.firstChild != null) {
      appendChild(fbHoist, rhs);
      fbExpr = fbHoist;
    }
    if (fbExpr != null) fbExpr.next = null;

    if (this.isOptChainExpr(lhs)) {
      let baseBox = AstNodeBox { node: null };
      let links = this.collectOptChainLinks(lhs, baseBox);
      if (links != null) {
        let finalIsOpt = this.isOptChainFinalNullable(baseBox.node, links);
        let baseHoist = newNode(NodeKind.Block, line, col);
        this.lowerExprInStmt(baseBox.node, baseHoist);
        let rb = this.buildCoalesceOptChain(links, true, baseBox.node, baseHoist, fbExpr, finalIsOpt, line, col);
        n.kind = NodeKind.Block;
        n.op = 3 if isNonNullAssert else 0;
        n.intVal = 0;
        n.namePtr = 0;
        n.nameLen = 0;
        n.typeNode = null;
        n.left = null;
        n.right = null;
        n.extra = null;
        n.extPtr = 0;
        n.extLen = 0;
        n.firstChild = rb.firstChild;
        return;
      }
    }

    let aHoist = newNode(NodeKind.Block, line, col);
    this.lowerExprInStmt(lhs, aHoist);
    let tid = this.freshCompTempId();
    let ncName = makeElabDoubleTempName('n', 'c', tid);
    let cond = makeElabBin(TK_NEQ, makeIdentView(ncName, line, col), makeElabNull(line, col), line, col);
    let tern = newNode(NodeKind.Ternary, line, col);
    tern.left = cond;
    tern.right = makeIdentView(ncName, line, col);
    tern.extra = fbExpr;

    n.kind = NodeKind.Block;
    n.op = 3 if isNonNullAssert else 0;
    n.intVal = 0;
    n.namePtr = narrowPtr;
    n.nameLen = narrowLen;
    n.typeNode = null;
    n.left = null;
    n.right = null;
    n.extra = null;
    n.extPtr = 0;
    n.extLen = 0;
    n.firstChild = aHoist.firstChild;
    appendChild(n, makeLetView(ncName, lhs, line, col));
    appendChild(n, tern);
  }

  lowerExprOptMember(n: AstNode, hoistBlk: AstNode?): void {
    this.lowerOptAccessExpr(n, false);
  }

  private buildQuantifierLoop(
    comp: AstNode,
    isAny: bool,
    accName: String,
    hoistBlk: AstNode?,
    line: i32,
    col: i32
  ): AstNode? {
    let inner = comp.left;
    let iterNode = comp.right;
    if (inner == null || iterNode == null) return null;
    this.lowerExprInStmt(iterNode, hoistBlk);
    let ce = comp.extra;
    if (ce != null) this.lowerExprInStmt(ce, hoistBlk);

    let loopBlk = newNode(NodeKind.Block, line, col);
    if (inner.kind == NodeKind.Comp) {
      let innerLoop = this.buildQuantifierLoop(inner, isAny, accName, loopBlk, line, col);
      if (innerLoop != null) appendChild(loopBlk, innerLoop);
      // Short-circuit outer loop if inner loop already decided the result.
      let checkAcc = makeIdentView(accName, line, col);
      let doneCond = checkAcc if isAny else newNode(NodeKind.Unary, line, col);
      if (!isAny) {
        doneCond.op = TK_BANG;
        doneCond.left = checkAcc;
      }
      let brkOuter = newNode(NodeKind.If, line, col);
      brkOuter.left = doneCond;
      brkOuter.right = newNode(NodeKind.Break, line, col);
      appendChild(loopBlk, brkOuter);
    } else {
      let predHoist = newNode(NodeKind.Block, line, col);
      this.lowerExprInStmt(inner, predHoist);
      let pf = predHoist.firstChild;
      while (pf != null) {
        let pnxt = pf.next;
        pf.next = null;
        appendChild(loopBlk, pf);
        pf = pnxt;
      }
      let condCmp: AstNode = inner;
      if (!isAny) {
        let notN = newNode(NodeKind.Unary, line, col);
        notN.op = TK_BANG;
        notN.left = inner;
        condCmp = notN;
      }
      let es = makeElabExprStmt(
        makeElabAssign(TK_EQ, makeIdentView(accName, line, col), makeBool(1 if isAny else 0, line, col), line, col),
        line,
        col
      );
      let brk = newNode(NodeKind.Break, line, col);
      let bP = newNode(NodeKind.Block, line, col);
      appendChild(bP, es);
      appendChild(bP, brk);
      let ifP = newNode(NodeKind.If, line, col);
      ifP.left = condCmp;
      ifP.right = bP;
      appendChild(loopBlk, ifP);
    }

    if (iterNode.kind == NodeKind.Range) {
      return buildRangeLoopCmp(comp.nameView(), iterNode.left, iterNode.right, iterNode.op == 1, ce, loopBlk, line, col);
    }
    // Slice/array iteration: `let __len = arr.len; for (let __i = 0; __i < __len; __i += 1) { let x = arr[__i]; ... }`
    let tid = this.freshCompTempId();
    let idxName = makeElabTempName('q', 'i', 'x', tid);
    let arrName = makeElabTempName('q', 'a', 'r', tid);
    let wrapBlk = newNode(NodeKind.Block, line, col);
    appendChild(wrapBlk, makeLetView(arrName, iterNode, line, col));
    let lenMem = newNode(NodeKind.Member, line, col);
    lenMem.left = makeIdentView(arrName, line, col);
    lenMem.namePtr = "len" as usize;
    lenMem.nameLen = 3;
    let elemBody = newNode(NodeKind.Block, line, col);
    appendChild(elemBody, makeLetView(comp.nameView(), makeElabIdx(arrName, makeIdentView(idxName, line, col), line, col), line, col));
    if (ce != null) {
      let innerIf = newNode(NodeKind.If, line, col);
      innerIf.left = ce;
      innerIf.right = loopBlk;
      appendChild(elemBody, innerIf);
    } else {
      let lc = loopBlk.firstChild;
      while (lc != null) {
        let lnxt = lc.next;
        lc.next = null;
        appendChild(elemBody, lc);
        lc = lnxt;
      }
    }
    appendChild(wrapBlk, buildRangeLoopCmp(idxName, makeInt(0, line, col), lenMem, false, null, elemBody, line, col));
    return wrapBlk;
  }

  lowerExprCall(n: AstNode, hoistBlk: AstNode?): bool {
    let cal = n.left;
    let comp = n.firstChild;
    if (cal == null || comp == null) return false;
    let redKind = matchCompReductionKind(cal.nameView()) if cal.kind == NodeKind.Ident else 0;
    if (redKind != 0) {
      if (redKind == 5 || redKind == 6) {
        if (hoistBlk == null) return false;
        let isAny = redKind == 5;
        let tid = this.freshCompTempId();
        let accName = makeElabTempName('a', 'c', 'c', tid);
        appendChild(hoistBlk, makeLetView(accName, makeBool(0 if isAny else 1, n.line, n.col), n.line, n.col));
        let qLoop = this.buildQuantifierLoop(comp, isAny, accName, hoistBlk, n.line, n.col);
        if (qLoop == null) return false;
        appendChild(hoistBlk, qLoop);
        n.kind = NodeKind.Ident;
        n.namePtr = accName.data as usize;
        n.nameLen = accName.len as i32;
        n.left = null;
        n.right = null;
        n.firstChild = null;
        return true;
      }
      this.lowerExprInStmt(comp.left, hoistBlk);
      this.lowerExprInStmt(comp.right, hoistBlk);
      let ce = comp.extra;
      if (ce != null) this.lowerExprInStmt(ce, hoistBlk);

      let iterNode = comp.right;
      if (iterNode != null && iterNode.kind == NodeKind.Range) {
        let isF64 = redKind != 2 && redKind != 5 && redKind != 6 && isLikelyFloatExpr(comp.left);
        let tid = this.freshCompTempId();
        let accName = makeElabTempName('a', 'c', 'c', tid); // _acc_N

        let initExpr: AstNode? = null;
        if (redKind == 1 || redKind == 2) {
          initExpr = makeElabFloat(0.0, n.line, n.col) if isF64 else makeInt(0, n.line, n.col);
        } else if (redKind == 3) {
          initExpr = makeElabFloat(1e300, n.line, n.col) if isF64 else makeInt(2147483647, n.line, n.col);
        } else {
          initExpr = makeElabFloat(-1e300, n.line, n.col) if isF64 else makeInt(-2147483647, n.line, n.col);
        }
        appendChild(hoistBlk, makeLetView(accName, initExpr, n.line, n.col));

        let stepStmt: AstNode? = null;
        if (redKind == 1 || redKind == 2) {
          let rhsVal = makeInt(1, n.line, n.col) if redKind == 2 else comp.left;
          stepStmt = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(accName, n.line, n.col), makeElabBin(TK_PLUS, makeIdentView(accName, n.line, n.col), rhsVal, n.line, n.col), n.line, n.col), n.line, n.col);
        } else {
          let vName = makeElabTempName('v', 'a', 'l', tid);
          let letV = makeLetView(vName, comp.left, n.line, n.col);
          let cmpOp = TK_LT if redKind == 3 else TK_GT;
          let condCmp = makeElabBin(cmpOp, makeIdentView(vName, n.line, n.col), makeIdentView(accName, n.line, n.col), n.line, n.col);
          let es = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(accName, n.line, n.col), makeIdentView(vName, n.line, n.col), n.line, n.col), n.line, n.col);
          let ifP = newNode(NodeKind.If, n.line, n.col);
          ifP.left = condCmp;
          ifP.right = es;
          let bP = newNode(NodeKind.Block, n.line, n.col);
          appendChild(bP, letV);
          appendChild(bP, ifP);
          stepStmt = bP;
        }

        let loopBlk = newNode(NodeKind.Block, n.line, n.col);
        appendChild(loopBlk, stepStmt);
        let loopNode = buildRangeLoopCmp(comp.nameView(), iterNode.left, iterNode.right, iterNode.op == 1, comp.extra, loopBlk, n.line, n.col);
        appendChild(hoistBlk, loopNode);

        n.kind = NodeKind.Ident;
        n.namePtr = accName.data as usize;
        n.nameLen = accName.len as i32;
        n.left = null;
        n.right = null;
        n.firstChild = null;
        return true;
      }
    }
    return false;
  }

  lowerExprInStmt(expr: AstNode?, hoistBlk: AstNode?): void {
    if (expr == null) return;
    let k = expr.kind;

    if (k == NodeKind.Qname) {
      let uri = this.resolveElabPrefixUri(expr.extView(), expr.nameView());
      if (!uri.isEmpty()) {
        expr.kind = NodeKind.Str;
        expr.namePtr = uri.data as usize;
        expr.nameLen = uri.len as i32;
        expr.extPtr = 0;
        expr.extLen = 0;
      } else if (expr.extPtr != 0) {
        let lhs = makeIdent(expr.extPtr, expr.extLen, expr.line, expr.col);
        expr.kind = NodeKind.Member;
        expr.op = 0;
        expr.left = lhs;
        expr.extPtr = 0;
        expr.extLen = 0;
      } else {
        expr.kind = NodeKind.Ident;
        expr.extPtr = 0;
        expr.extLen = 0;
      }
      return;
    }

    if (k == NodeKind.Member && expr.op == 2 && expr.extPtr != 0) {
      this.lowerExprMember(expr, hoistBlk);
      return;
    }

    if (k == NodeKind.Member && expr.op == 0 && expr.extra == null) {
      let ml = expr.left;
      if (ml != null && ml.kind == NodeKind.Str && hasStringViewDecl(this.prog)) {
        coerceStrToStringViewElab(ml);
      } else if (ml != null && ml.kind == NodeKind.Ident && this.findElabLocal(ml.nameView()) == null) {
        let ev = this.findEnumVarForEnum(ml.nameView(), expr.nameView());
        if (ev != null && ev.isTaggedEnum != 0 && ev.payloadCount == 0) {
          let memCopy = newNode(NodeKind.Member, expr.line, expr.col);
          memCopy.left = ml;
          memCopy.namePtr = expr.namePtr;
          memCopy.nameLen = expr.nameLen;
          expr.kind = NodeKind.Call;
          expr.left = memCopy;
          expr.namePtr = 0;
          expr.nameLen = 0;
          return;
        }
      }
      if (ml != null) {
        this.lowerExprInStmt(ml, hoistBlk);
        let propName = expr.nameView();
        if (!hasAccessorMethodPrefix(propName)) {
          let recvTy = unwrapElabPtrOrOptType(this.inferTypeNodeFromExprRef(ml));
          if (
            recvTy != null &&
            recvTy.kind == NodeKind.TypeNamed &&
            !typeDeclHasField(this.prog, recvTy.nameView(), propName) &&
            findTypeAccessorFn(this.prog, recvTy.nameView(), false, propName) != null
          ) {
            let memCopy = newNode(NodeKind.Member, expr.line, expr.col);
            memCopy.fileId = expr.fileId;
            memCopy.endSpan = expr.endSpan;
            memCopy.left = ml;
            memCopy.setNameView(makeAccessorMethodMemberName(false, propName));
            expr.kind = NodeKind.Call;
            expr.op = 0;
            expr.left = memCopy;
            expr.namePtr = 0;
            expr.nameLen = 0;
            expr.firstChild = null;
            return;
          }
        }
        return;
      }
    }

    let nl = expr.left;
    if (k == NodeKind.Is) {
      if (nl != null) this.lowerExprInStmt(nl, hoistBlk);
      return;
    }

    if (k == NodeKind.ArrayLit) {
      this.lowerExprArrayLit(expr, hoistBlk);
      return;
    }

    if (k == NodeKind.Unary && expr.op == TK_QUESTION && nl != null) {
      this.lowerExprInStmt(nl, hoistBlk);
      if (hoistBlk != null) {
        let tid = this.freshCompTempId();
        let qName = makeElabTempName('q', 'n', 'p', tid); // _qnp_N
        appendChild(hoistBlk, makeLetView(qName, nl, expr.line, expr.col));
        let ifZero = newNode(NodeKind.If, expr.line, expr.col);
        ifZero.left = makeElabBin(TK_EQEQ, makeIdentView(qName, expr.line, expr.col), makeInt(0, expr.line, expr.col), expr.line, expr.col);
        let retZero = newNode(NodeKind.Return, expr.line, expr.col);
        retZero.left = makeInt(0, expr.line, expr.col);
        ifZero.right = retZero;
        appendChild(hoistBlk, ifZero);
        expr.kind = NodeKind.Ident;
        expr.op = 0;
        expr.namePtr = qName.data as usize;
        expr.nameLen = qName.len as i32;
        expr.left = null;
      }
      return;
    }

    if (k == NodeKind.Match && nl != null) {
      this.lowerExprMatch(expr, hoistBlk);
      return;
    }

    nl = expr.left;
    if (k == NodeKind.NewExpr) {
      let nTy = expr.typeNode;
      if (nTy != null) {
        let ctorDecl = findTypeDeclByName(this.prog, nTy.nameView());
        let ctorFn = findMethodFnByName(this.prog, nTy.nameView(), String.fromCString("constructor" as usize));
        let cSkipRecv = true;
        if (ctorFn == null && ctorDecl != null) {
          let ctorName = String.fromCString("constructor" as usize);
          let mc = ctorDecl.firstChild;
          while (mc != null) {
            if (mc.kind == NodeKind.Fn && mc.hasName(ctorName)) {
              ctorFn = mc;
              cSkipRecv = false;
              break;
            }
            mc = mc.next;
          }
        }
        if (ctorFn != null) {
          let cTParams = ctorDecl.left if (ctorDecl != null && nTy.firstChild != null) else null;
          let cTArgs = nTy.firstChild if cTParams != null else null;
          this.prepareCallFnArgsWithTypeArgs(expr, ctorFn, cSkipRecv, cTParams, cTArgs, hoistBlk);
        }
      }
    }

    if (k == NodeKind.Call && nl != null && nl.kind == NodeKind.Ident) {
      if (this.lowerExprCall4(expr, hoistBlk)) return;
    }

    nl = expr.left;
    if (k == NodeKind.Call && nl != null && (nl.kind == NodeKind.Call || nl.kind == NodeKind.Lambda || this.isBoxedRefExpr(nl))) {
      this.rewriteClosureCallExpr(expr, hoistBlk);
      return;
    }

    // Fused stream pipeline: `(lo..hi).filter(x => cond).map(x => expr).sum()` (or count/min/max/any/all/toVec)
    if (k == NodeKind.Call && nl != null && nl.kind == NodeKind.Member) {
      if (this.lowerExprCall3(expr, hoistBlk)) return;
      let memCalleeTy = unwrapElabOptTypeNode(this.inferTypeNodeFromExprRef(nl));
      if (isElabFnTypeNode(memCalleeTy)) {
        this.rewriteClosureCallExpr(expr, hoistBlk);
        return;
      }
      let mRecv = nl.left;
      if (mRecv != null) {
        if (mRecv.kind == NodeKind.Str && hasStringViewDecl(this.prog)) {
          coerceStrToStringViewElab(mRecv);
        }
        let mRecvTy = unwrapElabPtrOrOptType(this.inferTypeNodeFromExprRef(mRecv));
        if (mRecvTy == null && mRecv.kind == NodeKind.Ident && this.findElabLocal(mRecv.nameView()) == null) {
          let staticDecl = findTypeDeclByName(this.prog, mRecv.nameView());
          if (staticDecl != null) {
            mRecvTy = makeType(staticDecl.namePtr, staticDecl.nameLen, mRecv.line, mRecv.col);
          }
        }
        if (mRecvTy != null) {
          let mDecl = findTypeDeclByName(this.prog, mRecvTy.nameView());
          let mFn = findMethodFnByName(this.prog, mRecvTy.nameView(), nl.nameView());
          let mSkipRecv = true;
          if (mFn == null && mDecl != null) {
            let mc = mDecl.firstChild;
            while (mc != null) {
              if (mc.kind == NodeKind.Fn && mc.hasName(nl.nameView())) {
                mFn = mc;
                mSkipRecv = false;
                break;
              }
              mc = mc.next;
            }
          }
          if (mFn != null) {
            let mTParams = mDecl.left if (mDecl != null && mRecvTy.firstChild != null) else null;
            let mTArgs = mRecvTy.firstChild if mTParams != null else null;
            this.prepareCallFnArgsWithTypeArgs(expr, mFn, mSkipRecv, mTParams, mTArgs, hoistBlk);
          } else if (
            !hasAccessorMethodPrefix(nl.nameView()) &&
            !typeDeclHasField(this.prog, mRecvTy.nameView(), nl.nameView())
          ) {
            let getterFn = findTypeAccessorFn(this.prog, mRecvTy.nameView(), false, nl.nameView());
            if (getterFn != null && isElabFnTypeNode(unwrapElabOptTypeNode(getterFn.extra))) {
              this.lowerExprInStmt(mRecv, hoistBlk);
              let gMem = newNode(NodeKind.Member, nl.line, nl.col);
              gMem.fileId = nl.fileId;
              gMem.endSpan = nl.endSpan;
              gMem.left = mRecv;
              gMem.setNameView(makeAccessorMethodMemberName(false, nl.nameView()));
              let gCall = newNode(NodeKind.Call, nl.line, nl.col);
              gCall.fileId = nl.fileId;
              gCall.endSpan = nl.endSpan;
              gCall.left = gMem;
              expr.left = gCall;
              this.rewriteClosureCallExpr(expr, hoistBlk);
              return;
            }
          }
        }
      }
    }

    nl = expr.left;
    let nrAssign = expr.right;
    if (k == NodeKind.Assign && nl != null && nl.kind == NodeKind.Ident) {
      this.invalidateElabLam(nl.nameView());
    }
    if (k == NodeKind.Assign && nl != null && nl.kind == NodeKind.Member && nl.op == 0 && nl.extra == null) {
      let ml = nl.left;
      if (ml != null) {
        this.lowerExprInStmt(ml, hoistBlk);
        let propName = nl.nameView();
        if (!hasAccessorMethodPrefix(propName)) {
          let recvTy = unwrapElabPtrOrOptType(this.inferTypeNodeFromExprRef(ml));
          if (
            recvTy != null &&
            recvTy.kind == NodeKind.TypeNamed &&
            !typeDeclHasField(this.prog, recvTy.nameView(), propName)
          ) {
            let setterFn = findTypeAccessorFn(this.prog, recvTy.nameView(), true, propName);
            let getterFn = findTypeAccessorFn(this.prog, recvTy.nameView(), false, propName);
            if (expr.op == TK_EQ && setterFn != null && nrAssign != null) {
              let sp0 = setterFn.firstChild;
              let sp1 = sp0.next if sp0 != null else null;
              if (sp1 != null && sp1.typeNode != null) {
                this.prepareFnArgNode(nrAssign, sp1.typeNode, hoistBlk);
              }
              this.lowerExprInStmt(nrAssign, hoistBlk);
              let sMem = newNode(NodeKind.Member, nl.line, nl.col);
              sMem.fileId = nl.fileId;
              sMem.endSpan = nl.endSpan;
              sMem.left = ml;
              sMem.setNameView(makeAccessorMethodMemberName(true, propName));
              nrAssign.next = null;
              expr.kind = NodeKind.Call;
              expr.op = 0;
              expr.left = sMem;
              expr.right = null;
              expr.firstChild = nrAssign;
              return;
            }
            let binOp = compoundAssignToBinOp(expr.op);
            if (binOp != 0 && setterFn != null && getterFn != null && nrAssign != null) {
              this.lowerExprInStmt(nrAssign, hoistBlk);
              let recvForGet = ml;
              let recvForSet = ml;
              if (ml.kind == NodeKind.Ident) {
                recvForGet = makeIdent(ml.namePtr, ml.nameLen, nl.line, nl.col);
                recvForSet = makeIdent(ml.namePtr, ml.nameLen, nl.line, nl.col);
              } else if (hoistBlk != null) {
                let tidP = this.freshCompTempId();
                let pTmp = makeElabTempName('p', 'r', 'p', tidP);
                appendChild(hoistBlk, makeLetView(pTmp, ml, nl.line, nl.col));
                recvForGet = makeIdentView(pTmp, nl.line, nl.col);
                recvForSet = makeIdentView(pTmp, nl.line, nl.col);
              }
              let gMem = newNode(NodeKind.Member, nl.line, nl.col);
              gMem.fileId = nl.fileId;
              gMem.left = recvForGet;
              gMem.setNameView(makeAccessorMethodMemberName(false, propName));
              let gCall = newNode(NodeKind.Call, nl.line, nl.col);
              gCall.fileId = nl.fileId;
              gCall.left = gMem;
              let rhsCombined = makeElabBin(binOp, gCall, nrAssign, expr.line, expr.col);
              let sMem = newNode(NodeKind.Member, nl.line, nl.col);
              sMem.fileId = nl.fileId;
              sMem.endSpan = nl.endSpan;
              sMem.left = recvForSet;
              sMem.setNameView(makeAccessorMethodMemberName(true, propName));
              rhsCombined.next = null;
              expr.kind = NodeKind.Call;
              expr.op = 0;
              expr.left = sMem;
              expr.right = null;
              expr.firstChild = rhsCombined;
              return;
            }
            if (getterFn != null && setterFn == null) {
              let errMsg = `Cannot assign to read-only property '${propName}'`;
              diagErrorAtFileIdSpan(nl.fileId, nl.line, nl.col, nl.getEndLine(), nl.getEndCol(), errMsg);
              return;
            }
          }
        }
      }
    }
    if (k == NodeKind.Assign && expr.op == TK_EQ && nrAssign != null) {
      let lhsTy = this.inferTypeNodeFromExprRef(nl);
      this.prepareFnArgNode(nrAssign, lhsTy, hoistBlk);
      if (nrAssign.kind == NodeKind.Str && isStringViewTypeNodeElab(lhsTy) && hasStringViewDecl(this.prog)) {
        coerceStrToStringViewElab(nrAssign);
      }
    }

    nl = expr.left;
    if (k == NodeKind.Call && nl != null && nl.kind == NodeKind.OptMember) {
      this.lowerExprCall2(expr, hoistBlk);
      return;
    }

    if (k == NodeKind.Binary && expr.intVal == 1) {
      if (this.lowerBroadcastLoopFused(expr, hoistBlk)) return;
    }

    if (k == NodeKind.Binary && expr.op == TK_IN) {
      if (this.lowerExprBinary(expr, hoistBlk)) return;
    }

    if (k == NodeKind.Slice) {
      this.lowerExprSlice(expr, hoistBlk);
      return;
    }

    if (k == NodeKind.Template) {
      this.lowerExprTemplate(expr, hoistBlk);
      return;
    }

    if (k == NodeKind.Lambda) {
      this.lowerExprLambda(expr, hoistBlk);
      return;
    }

    if (k == NodeKind.Try) {
      let tl = expr.left;
      let tr = expr.right;
      if (tl != null) this.lowerExprInStmt(tl, hoistBlk);
      if (tr != null) {
        if (tr.kind == NodeKind.Block) {
          let savedLoc = this.localHead;
          this.lowerStmtBlock(tr);
          this.releaseElabLocalsTo(savedLoc);
        } else {
          this.lowerExprInStmt(tr, hoistBlk);
        }
      }
      return;
    }

    if (k == NodeKind.Block) {
      let savedLoc = this.localHead;
      this.lowerExprBlock(expr, false);
      this.releaseElabLocalsTo(savedLoc);
      return;
    }

    let etn = expr.typeNode;
    if ((k == NodeKind.Cast || k == NodeKind.Is || k == NodeKind.NewExpr) && etn != null) {
      this.lowerTupleTypeNode(etn);
    }

    nl = expr.left;
    let nr = expr.right;
    if (k == NodeKind.Index && nl != null && nr != null && nr.kind == NodeKind.Int) {
      this.lowerExprInStmt(nl, hoistBlk);
      let nl2 = expr.left;
      let nl2Left = nl2.left if nl2 != null else null;
      let isTupIdx = nl2 != null && (
        (nl2.kind == NodeKind.RecordLit && nl2Left != null && isTupStructName(nl2Left.nameView())) ||
        (nl2.kind == NodeKind.Ident && this.findElabLocalType(nl2.nameView()) == 4)
      );
      if (isTupIdx) {
        let fName = makeTupFieldName(nr.intVal);
        expr.kind = NodeKind.Member;
        expr.setNameView(fName);
        expr.right = null;
        return;
      }
    }

    nl = expr.left;
    nr = expr.right;
    if (
      k == NodeKind.Index &&
      nl != null &&
      nr != null &&
      nr.kind != NodeKind.Ident &&
      isFilterPredExpr(nr) &&
      this.findElabLocal(String.fromCString("it" as usize)) == null
    ) {
      let itName = String.fromCString("it" as usize);
      let qWhere = newNode(NodeKind.Query, expr.line, expr.col);
      qWhere.op = 1;
      qWhere.left = nr;
      expr.kind = NodeKind.Query;
      expr.intVal = 0;
      expr.namePtr = itName.data as usize;
      expr.nameLen = itName.len as i32;
      expr.right = makeIdentView(itName, expr.line, expr.col);
      expr.firstChild = qWhere;
      this.lowerExprInStmt(expr, hoistBlk);
      return;
    }

    if ((k == NodeKind.PathRec || k == NodeKind.PathInv) && nl != null) {
      if (this.lowerExprPathRec(expr, hoistBlk)) return;
    }

    if (k == NodeKind.Query) {
      if (this.lowerExprQuery(expr, hoistBlk)) return;
    }

    if (k == NodeKind.OptMember) {
      this.lowerExprOptMember(expr, hoistBlk);
      return;
    }

    if (k == NodeKind.Coalesce) {
      this.lowerExprCoalesce(expr);
      return;
    }

    let nfc = expr.firstChild;
    if (k == NodeKind.Call && nl != null && nfc != null && nfc.kind == NodeKind.Comp) {
      if (this.lowerExprCall(expr, hoistBlk)) return;
    }

    if (k == NodeKind.Comp) {
      if (this.lowerExprComp(expr, hoistBlk)) return;
    }

    if (hoistBlk != null && k == NodeKind.Binary && (expr.op == TK_ANDAND || expr.op == TK_OROR)) {
      nl = expr.left;
      nr = expr.right;
      if (nl != null) this.lowerExprInStmt(nl, hoistBlk);
      if (nr != null) {
        let rhsHoist = this.acquireHoistBlock(expr.line, expr.col);
        this.lowerExprInStmt(nr, rhsHoist);
        if (rhsHoist.firstChild != null) {
          nr.next = null;
          appendChild(rhsHoist, nr);
          expr.right = rhsHoist;
        } else {
          this.releaseHoistBlock(rhsHoist);
        }
      }
      return;
    }

    if (hoistBlk != null && k == NodeKind.Ternary) {
      nl = expr.left;
      nr = expr.right;
      let ne = expr.extra;
      if (nl != null) this.lowerExprInStmt(nl, hoistBlk);
      if (nr != null) {
        let thenHoist = this.acquireHoistBlock(expr.line, expr.col);
        this.lowerExprInStmt(nr, thenHoist);
        if (thenHoist.firstChild != null) {
          nr.next = null;
          appendChild(thenHoist, nr);
          expr.right = thenHoist;
        } else {
          this.releaseHoistBlock(thenHoist);
        }
      }
      if (ne != null) {
        let elseHoist = this.acquireHoistBlock(expr.line, expr.col);
        this.lowerExprInStmt(ne, elseHoist);
        if (elseHoist.firstChild != null) {
          ne.next = null;
          appendChild(elseHoist, ne);
          expr.extra = elseHoist;
        } else {
          this.releaseHoistBlock(elseHoist);
        }
      }
      if (nr != null && ne != null && hasStringViewDecl(this.prog)) {
        if (nr.kind == NodeKind.Str && ne.kind != NodeKind.Str) {
          if (isStringViewTypeNodeElab(this.inferTypeNodeFromExprRef(ne))) {
            coerceStrToStringViewElab(nr);
          }
        } else if (ne.kind == NodeKind.Str && nr.kind != NodeKind.Str) {
          if (isStringViewTypeNodeElab(this.inferTypeNodeFromExprRef(nr))) {
            coerceStrToStringViewElab(ne);
          }
        }
      }
      return;
    }

    nl = expr.left;
    nr = expr.right;
    let ne = expr.extra;
    let skipEnumCallee = false;
    let isMemberCallCallee = false;
    if (k == NodeKind.Call && nl != null && nl.kind == NodeKind.Member) {
      isMemberCallCallee = true;
      if (nl.extra == null) {
        let nll = nl.left;
        if (nll != null && nll.kind == NodeKind.Ident && this.findEnumVarForEnum(nll.nameView(), nl.nameView()) != null) {
          skipEnumCallee = true;
        }
      }
    }
    if (nl != null && !skipEnumCallee) {
      if (isMemberCallCallee) {
        if (nl.left != null) this.lowerExprInStmt(nl.left, hoistBlk);
      } else {
        this.lowerExprInStmt(nl, hoistBlk);
      }
    }
    if (nr != null) this.lowerExprInStmt(nr, hoistBlk);
    if (k == NodeKind.Binary && isStringCoercionBinOp(expr.op) && nl != null && nr != null && hasStringViewDecl(this.prog)) {
      if (nl.kind == NodeKind.Str && nr.kind == NodeKind.Str) {
        coerceStrToStringViewElab(nl);
        coerceStrToStringViewElab(nr);
      } else if (nr.kind == NodeKind.Str && nl.kind != NodeKind.Str) {
        if (isStringViewTypeNodeElab(this.inferTypeNodeFromExprRef(nl))) {
          coerceStrToStringViewElab(nr);
        }
      } else if (nl.kind == NodeKind.Str && nr.kind != NodeKind.Str) {
        if (isStringViewTypeNodeElab(this.inferTypeNodeFromExprRef(nr))) {
          coerceStrToStringViewElab(nl);
        }
      }
    }
    if (ne != null && k != NodeKind.Cast) this.lowerExprInStmt(ne, hoistBlk);
    let ch = expr.firstChild;
    while (ch != null) {
      this.lowerExprInStmt(ch, hoistBlk);
      ch = ch.next;
    }
  }

  rewriteCellExpr(expr: AstNode?, activeMap: CellVarMap?): void {
    if (expr == null) return;
    let k = expr.kind;
    if (k == NodeKind.Ident) {
      let rm = findCellVarMap(expr.nameView(), activeMap);
      if (rm != null && rm.cellPtr != 0 && rm.cellLen > 0) {
        expr.kind = NodeKind.Member;
        expr.left = makeIdent(rm.cellPtr, rm.cellLen, expr.line, expr.col);
        expr.namePtr = "val" as usize;
        expr.nameLen = 3;
        expr.op = 0;
        expr.extPtr = 0;
        expr.extLen = 0;
        expr.extra = null;
      }
      return;
    }
    if (k == NodeKind.RecordLit) {
      let ch = expr.firstChild;
      while (ch != null) {
        this.rewriteCellExpr(ch, activeMap);
        ch = ch.next;
      }
      return;
    }
    if (k == NodeKind.Prop) {
      this.rewriteCellExpr(expr.right, activeMap);
      return;
    }
    if (k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.PathRec || k == NodeKind.PathInv) {
      this.rewriteCellExpr(expr.left, activeMap);
      return;
    }
    if (k == NodeKind.Lambda) {
      let innerMap = activeMap;
      let p = expr.firstChild;
      while (p != null) {
        innerMap = pushCellVarMap(p.nameView(), String.new(0, 0), innerMap);
        p = p.next;
      }
      let er = expr.right;
      if (er != null) {
        if (er.kind == NodeKind.Block) {
          this.rewriteCellStmt(er, null, innerMap);
        } else {
          this.rewriteCellExpr(er, innerMap);
        }
      }
      return;
    }
    if (k == NodeKind.Block) {
      this.rewriteCellStmt(expr, null, activeMap);
      return;
    }
    if (k == NodeKind.Match) {
      this.rewriteCellExpr(expr.left, activeMap);
      let arm = expr.firstChild;
      while (arm != null) {
        let aMap = activeMap;
        if (arm.extLen > 0) aMap = pushCellVarMap(arm.extView(), String.new(0, 0), aMap);
        if (arm.op == 3) {
          let alt = arm.firstChild;
          while (alt != null) {
            if (alt.extLen > 0) aMap = pushCellVarMap(alt.extView(), String.new(0, 0), aMap);
            let bc = alt.firstChild;
            while (bc != null) {
              if (bc.kind == NodeKind.Ident) aMap = pushCellVarMap(bc.nameView(), String.new(0, 0), aMap);
              bc = bc.next;
            }
            alt = alt.next;
          }
        } else {
          let bc = arm.firstChild;
          while (bc != null) {
            if (bc.kind == NodeKind.Ident) aMap = pushCellVarMap(bc.nameView(), String.new(0, 0), aMap);
            bc = bc.next;
          }
        }
        let ae = arm.extra;
        let ar = arm.right;
        if (ae != null) this.rewriteCellExpr(ae, aMap);
        if (ar != null) this.rewriteCellStmt(ar, null, aMap);
        arm = arm.next;
      }
      return;
    }
    if (k == NodeKind.Try) {
      this.rewriteCellExpr(expr.left, activeMap);
      let tMap = activeMap;
      if (expr.nameLen > 0) tMap = pushCellVarMap(expr.nameView(), String.new(0, 0), tMap);
      let er = expr.right;
      if (er != null) {
        if (expr.op == 1 || expr.op == 3) this.rewriteCellStmt(er, null, tMap);
        else this.rewriteCellExpr(er, tMap);
      }
      return;
    }
    if (k == NodeKind.Comp || k == NodeKind.Query) {
      this.rewriteCellExpr(expr.right, activeMap);
      let qMap = pushCellVarMap(expr.nameView(), String.new(0, 0), activeMap);
      this.rewriteCellExpr(expr.left, qMap);
      this.rewriteCellExpr(expr.extra, qMap);
      let ch = expr.firstChild;
      while (ch != null) {
        this.rewriteCellExpr(ch, qMap);
        ch = ch.next;
      }
      return;
    }
    this.rewriteCellExpr(expr.left, activeMap);
    this.rewriteCellExpr(expr.right, activeMap);
    if (k != NodeKind.Cast && k != NodeKind.Is) this.rewriteCellExpr(expr.extra, activeMap);
    let ch = expr.firstChild;
    while (ch != null) {
      this.rewriteCellExpr(ch, activeMap);
      ch = ch.next;
    }
  }

  rewriteCellStmt(stmt: AstNode?, needCellHead: CellNameNode?, activeMap: CellVarMap?): CellVarMap? {
    if (stmt == null) return activeMap;
    let k = stmt.kind;
    if (k == NodeKind.Block) {
      let savedLoc = this.localHead;
      let curMap = activeMap;
      let ch = stmt.firstChild;
      while (ch != null) {
        let nxt = ch.next;
        if (ch.kind == NodeKind.Let && ch.op == 0) {
          let ctn = ch.typeNode;
          let elemTy = ctn if ctn != null else this.inferTypeNodeFromExpr(ch.right);
          this.rewriteCellExpr(ch.right, curMap);
          if (
            needCellHead != null &&
            isNameInCellList(ch.nameView(), needCellHead) &&
            isVarCapturedInStmtList(ch.nameView(), nxt)
          ) {
            let cellName = ensureCellClass(this.prog, elemTy, ch.line, ch.col);
            let cellTy = makeType(cellName.data as usize, cellName.len as i32, ch.line, ch.col);
            let newE = newNode(NodeKind.NewExpr, ch.line, ch.col);
            newE.typeNode = cloneAstSubstIdent(cellTy, 0, 0, 0, 0);
            let initR = ch.right;
            if (initR != null) {
              initR.next = null;
              appendChild(newE, initR);
            } else {
              let zeroTy = cloneAstSubstIdent(elemTy, 0, 0, 0, 0) if elemTy != null else makeElabI32Type(ch.line, ch.col);
              appendChild(newE, makeElabCast(makeInt(0, ch.line, ch.col), zeroTy, ch.line, ch.col));
            }
            ch.typeNode = cellTy;
            ch.right = newE;
            this.recordElabLocal(ch.nameView(), cellTy, ch.right);
            curMap = pushCellVarMap(ch.nameView(), ch.nameView(), curMap);
          } else {
            this.recordElabLocal(ch.nameView(), elemTy, ch.right);
            curMap = pushCellVarMap(ch.nameView(), String.new(0, 0), curMap);
          }
        } else if (ch.kind == NodeKind.Let && ch.op == 1) {
          let cnR = ch.right;
          this.rewriteCellExpr(cnR, curMap);
          let bCur = ch.firstChild;
          let eCur = cnR.firstChild if (cnR != null && cnR.kind == NodeKind.ArrayLit) else null;
          let tupTy = this.inferTypeNodeFromExpr(cnR) if (eCur == null && cnR != null) else null;
          let tElemCur: AstNode? = null;
          if (tupTy != null && tupTy.kind == NodeKind.TypeNamed && tupTy.hasName(String.fromCString("Tuple" as usize))) {
            tElemCur = tupTy.firstChild;
          }
          let extraHead: AstNode? = null;
          let extraTail: AstNode? = null;
          while (bCur != null) {
            let elemTy: AstNode? = null;
            if (eCur != null) elemTy = this.inferTypeNodeFromExpr(eCur);
            else if (tElemCur != null) elemTy = cloneAstSubstIdent(tElemCur, 0, 0, 0, 0);
            if (
              needCellHead != null &&
              isNameInCellList(bCur.nameView(), needCellHead) &&
              isVarCapturedInStmtList(bCur.nameView(), nxt)
            ) {
              let origName = bCur.nameView();
              let dTid = this.freshCompTempId();
              let tmpBind = makeElabTempName('d', 's', 't', dTid);
              let cTid = this.freshCompTempId();
              let celName = makeElabTempName('c', 'e', 'l', cTid);
              bCur.namePtr = tmpBind.data as usize;
              bCur.nameLen = tmpBind.len as i32;
              if (elemTy == null) elemTy = makeElabI32Type(bCur.line, bCur.col);
              let cellName = ensureCellClass(this.prog, elemTy, bCur.line, bCur.col);
              let cellTy = makeType(cellName.data as usize, cellName.len as i32, bCur.line, bCur.col);
              let newE = newNode(NodeKind.NewExpr, bCur.line, bCur.col);
              newE.typeNode = cloneAstSubstIdent(cellTy, 0, 0, 0, 0);
              appendChild(newE, makeIdentView(tmpBind, bCur.line, bCur.col));
              let letCell = makeElabLetView(celName, cellTy, newE, bCur.line, bCur.col);
              if (extraTail == null) {
                extraHead = letCell;
                extraTail = letCell;
              } else {
                extraTail.next = letCell;
                extraTail = letCell;
              }
              this.recordElabLocal(celName, cellTy, null);
              curMap = pushCellVarMap(origName, celName, curMap);
            } else {
              this.recordElabLocal(bCur.nameView(), elemTy, eCur);
              curMap = pushCellVarMap(bCur.nameView(), String.new(0, 0), curMap);
            }
            if (eCur != null) eCur = eCur.next;
            if (tElemCur != null) tElemCur = tElemCur.next;
            bCur = bCur.next;
          }
          if (extraHead != null && extraTail != null) {
            ch.next = extraHead;
            extraTail.next = nxt;
          }
        } else {
          curMap = this.rewriteCellStmt(ch, needCellHead, curMap);
        }
        ch = nxt;
      }
      this.releaseElabLocalsTo(savedLoc);
      return activeMap;
    }
    if (k == NodeKind.Let) {
      let sr = stmt.right;
      if (sr != null) this.rewriteCellExpr(sr, activeMap);
      return pushCellVarMap(stmt.nameView(), String.new(0, 0), activeMap);
    }
    if (k == NodeKind.ExprStmt || k == NodeKind.Return || k == NodeKind.Throw) {
      this.rewriteCellExpr(stmt.left, activeMap);
      return activeMap;
    }
    if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
      this.rewriteCellExpr(stmt.left, activeMap);
      this.rewriteCellStmt(stmt.right, needCellHead, activeMap);
      let se = stmt.extra;
      if (se != null) this.rewriteCellStmt(se, needCellHead, activeMap);
      return activeMap;
    }
    if (k == NodeKind.While || k == NodeKind.With) {
      this.rewriteCellExpr(stmt.left, activeMap);
      this.rewriteCellStmt(stmt.right, needCellHead, activeMap);
      return activeMap;
    }
    if (k == NodeKind.Defer) {
      this.rewriteCellStmt(stmt.left, needCellHead, activeMap);
      this.rewriteCellStmt(stmt.right, needCellHead, activeMap);
      return activeMap;
    }
    if (k == NodeKind.For) {
      let fMap = activeMap;
      let se = stmt.extra;
      if (se != null) fMap = this.rewriteCellStmt(se, null, fMap);
      this.rewriteCellExpr(stmt.left, fMap);
      this.rewriteCellExpr(stmt.right, fMap);
      let sfc = stmt.firstChild;
      if (sfc != null) this.rewriteCellStmt(sfc, needCellHead, fMap);
      return activeMap;
    }
    if (k == NodeKind.ForIn) {
      this.rewriteCellExpr(stmt.left, activeMap);
      let fMap = activeMap;
      if (stmt.op == 1 || stmt.op == 2) {
        let bc = stmt.firstChild;
        while (bc != null) {
          fMap = pushCellVarMap(bc.nameView(), String.new(0, 0), fMap);
          bc = bc.next;
        }
      } else {
        fMap = pushCellVarMap(stmt.nameView(), String.new(0, 0), fMap);
      }
      this.rewriteCellStmt(stmt.right, needCellHead, fMap);
      return activeMap;
    }
    if (k == NodeKind.Match) {
      this.rewriteCellExpr(stmt.left, activeMap);
      let arm = stmt.firstChild;
      while (arm != null) {
        let aMap = activeMap;
        if (arm.extLen > 0) aMap = pushCellVarMap(arm.extView(), String.new(0, 0), aMap);
        if (arm.op == 3) {
          let alt = arm.firstChild;
          while (alt != null) {
            if (alt.extLen > 0) aMap = pushCellVarMap(alt.extView(), String.new(0, 0), aMap);
            let bc = alt.firstChild;
            while (bc != null) {
              if (bc.kind == NodeKind.Ident) aMap = pushCellVarMap(bc.nameView(), String.new(0, 0), aMap);
              bc = bc.next;
            }
            alt = alt.next;
          }
        } else {
          let bc = arm.firstChild;
          while (bc != null) {
            if (bc.kind == NodeKind.Ident) aMap = pushCellVarMap(bc.nameView(), String.new(0, 0), aMap);
            bc = bc.next;
          }
        }
        let ae = arm.extra;
        let ar = arm.right;
        if (ae != null) this.rewriteCellExpr(ae, aMap);
        if (ar != null) this.rewriteCellStmt(ar, needCellHead, aMap);
        arm = arm.next;
      }
      return activeMap;
    }
    if (k == NodeKind.Try) {
      if (stmt.op == 3) {
        let sl = stmt.left;
        if (sl != null) this.rewriteCellStmt(sl, needCellHead, activeMap);
      } else {
        this.rewriteCellExpr(stmt.left, activeMap);
      }
      let tMap = activeMap;
      if (stmt.nameLen > 0) tMap = pushCellVarMap(stmt.nameView(), String.new(0, 0), tMap);
      let sr = stmt.right;
      if (sr != null) this.rewriteCellStmt(sr, needCellHead, tMap);
      return activeMap;
    }
    this.rewriteCellExpr(stmt, activeMap);
    return activeMap;
  }

  // Unified closure boxing pass (`__Cell_<T>`) for variables captured by a lambda
  // and mutated either inside the lambda or in the enclosing function.
  boxMutCapturedInFn(fn: AstNode?): void {
    this.boxOuterMutCapturedInFn(fn, null, null);
  }

  boxOuterMutCapturedInFn(fn: AstNode?, curStmt: AstNode?, curHoistBlk: AstNode?): void {
    if (fn == null || fn == gLastCellBoxedFn) return;
    gLastCellBoxedFn = fn;
    let body = fn.right;
    if (body == null || body.kind != NodeKind.Block) return;
    if (!astHasLambda(body)) return;

    let capBox = CellNameBox { head: null };
    collectCapturedInLambdas(body, 0, null, capBox);
    if (capBox.head == null) return;

    let mutBox = CellNameBox { head: null };
    collectAssignedVarsInFn(body, 0, null, mutBox);
    if (mutBox.head == null) return;

    let needCellHead: CellNameNode? = null;
    let cur: CellNameNode? = capBox.head;
    while (cur != null) {
      let nv = String.new(cur.namePtr, cur.nameLen as isize);
      if (isNameInCellList(nv, mutBox.head)) {
        needCellHead = pushCellName(nv, needCellHead);
      }
      cur = cur.next;
    }
    if (needCellHead == null) return;

    let savedLoc = this.localHead;
    let activeMap: CellVarMap? = null;
    let prependHead: AstNode? = null;
    let prependTail: AstNode? = null;
    let canBoxParams = (curStmt == null) || (curHoistBlk != null && curStmt == body.firstChild);
    if (canBoxParams) {
      let p = fn.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param && isNameInCellList(p.nameView(), needCellHead)) {
          let tid = this.freshCompTempId();
          let celName = makeElabTempName('c', 'e', 'l', tid);
          let cellName = ensureCellClass(this.prog, p.typeNode, p.line, p.col);
          let cellTy = makeType(cellName.data as usize, cellName.len as i32, p.line, p.col);
          let newE = newNode(NodeKind.NewExpr, p.line, p.col);
          newE.typeNode = cloneAstSubstIdent(cellTy, 0, 0, 0, 0);
          appendChild(newE, makeIdent(p.namePtr, p.nameLen, p.line, p.col));
          let letCell = makeElabLetView(celName, cellTy, newE, p.line, p.col);
          if (curHoistBlk != null && curStmt == body.firstChild) {
            appendChild(curHoistBlk, letCell);
            this.recordElabLocal(celName, cellTy, null);
          } else {
            if (prependTail == null) {
              prependHead = letCell;
              prependTail = letCell;
            } else {
              prependTail.next = letCell;
              prependTail = letCell;
            }
            this.recordElabLocal(celName, cellTy, null);
          }
          activeMap = pushCellVarMap(p.nameView(), celName, activeMap);
        }
        p = p.next;
      }
    }

    this.rewriteCellStmt(body, needCellHead, activeMap);
    // Keep param cell locals recorded if they were hoisted into curHoistBlk
    if (curHoistBlk == null || curStmt != body.firstChild) {
      this.releaseElabLocalsTo(savedLoc);
    }

    if (prependHead != null && prependTail != null) {
      prependTail.next = body.firstChild;
      body.firstChild = prependHead;
    }
  }

  lowerStmtExprs(cNode: AstNode, hoistBlk: AstNode): void {
    let curF0 = this.curFn;
    if (curF0 != null && curF0 != gLastCellBoxedFn) {
      gLastCellBoxedFn = curF0;
      this.boxOuterMutCapturedInFn(curF0, cNode, hoistBlk);
    }
    let ck = cNode.kind;
    let cr = cNode.right;
    if (ck == NodeKind.Let) {
      this.recordElabLocal(cNode.nameView(), cNode.typeNode, cr);
      if (cNode.typeNode == null && cr != null && cr.kind == NodeKind.Call) {
        this.refineLocalFromGenericCall(cNode.nameView(), cr);
      }
      if (cr != null && cNode.typeNode == null && cr.kind == NodeKind.ArrayLit && cr.op == 0) {
        let locA = this.findElabLocal(cNode.nameView());
        let ekA = bcArrayLitElemKind(cr);
        if (locA != null && (ekA == BC_ELEM_F64 || ekA == BC_ELEM_F32)) {
          locA.typeKind = 1 if ekA == BC_ELEM_F64 else 0;
          locA.typeNode = bcTypedPtrNode(ekA, cr.line, cr.col);
        }
      }
      if (cr != null) {
        if (cNode.typeNode != null) {
          this.prepareFnArgNode(cr, cNode.typeNode, hoistBlk);
          if (cr.kind == NodeKind.Str && isStringViewTypeNodeElab(cNode.typeNode) && hasStringViewDecl(this.prog)) {
            coerceStrToStringViewElab(cr);
          }
        } else if (cr.kind == NodeKind.Str && hasStringViewDecl(this.prog)) {
          coerceStrToStringViewElab(cr);
          let locS = this.findElabLocal(cNode.nameView());
          if (locS != null) {
            locS.typeNode = makeType("String" as usize, 6, cr.line, cr.col);
          }
        } else if (cr.kind == NodeKind.Member) {
          this.wrapBoundMethodAsClosure(cr, hoistBlk);
        }
        let wasLam = cr.kind == NodeKind.Lambda;
        this.lowerExprInStmt(cr, hoistBlk);
        if (cNode.typeNode == null) {
          let loc = this.findElabLocal(cNode.nameView());
          if (cr.typeNode != null) {
            if (loc != null && (wasLam || loc.typeNode == null)) {
              loc.typeNode = cloneAstSubstIdent(cr.typeNode, 0, 0, 0, 0);
            }
          } else if (loc != null && loc.typeNode == null) {
            let infStr = this.inferTypeNodeFromExprRef(cr);
            if (isStringViewTypeNodeElab(infStr)) {
              loc.typeNode = makeType("String" as usize, 6, cr.line, cr.col);
            }
          }
        }
        if (wasLam) {
          let lb = LambdaBinding {
            varPtr: cNode.namePtr,
            varLen: cNode.nameLen,
            fnPtr: cr.extPtr if cr.kind == NodeKind.Cast else cr.namePtr,
            fnLen: cr.extLen if cr.kind == NodeKind.Cast else cr.nameLen,
            capHead: cr.extra,
            capCount: cr.intVal,
            next: this.lamHead,
          };
          if (cr.kind == NodeKind.Cast) {
            cr.extPtr = 0;
            cr.extLen = 0;
            cr.extra = null;
            cr.intVal = 0;
          }
          this.lamHead = lb;
        }
      }
    } else if (ck == NodeKind.Return && cNode.left != null) {
      let rl = cNode.left;
      let curF = this.curFn;
      if (rl != null && curF != null) {
        this.prepareFnArgNode(rl, curF.extra, hoistBlk);
      }
      this.lowerExprInStmt(cNode.left, hoistBlk);
    } else if ((ck == NodeKind.ExprStmt || ck == NodeKind.If || ck == NodeKind.While || ck == NodeKind.Throw || ck == NodeKind.DeleteStmt) && cNode.left != null) {
      this.lowerExprInStmt(cNode.left, hoistBlk);
    } else if (ck == NodeKind.For) {
      let ce = cNode.extra;
      let cl = cNode.left;
      if (ce != null) this.lowerStmtExprs(ce, hoistBlk);
      if (cl != null) this.lowerExprInStmt(cl, hoistBlk);
      if (cr != null) this.lowerExprInStmt(cr, hoistBlk);
    }
  }

  lowerExprTemplate(n: AstNode, hoistBlk: AstNode?): void {
    let line = n.line;
    let col = n.col;
    if (n.intVal == 0) {
      let byteLen = n.nameLen;
      let sCopy = newNode(NodeKind.Str, line, col);
      sCopy.fileId = n.fileId;
      sCopy.namePtr = n.namePtr;
      sCopy.nameLen = byteLen;

      let castN = makeElabCast(sCopy, makeElabU8PtrType(line, col), line, col);
      let pData = newNode(NodeKind.Prop, line, col);
      pData.fileId = n.fileId;
      pData.namePtr = "data" as usize;
      pData.nameLen = 4;
      pData.right = castN;

      let pLen = newNode(NodeKind.Prop, line, col);
      pLen.fileId = n.fileId;
      pLen.namePtr = "len" as usize;
      pLen.nameLen = 3;
      pLen.right = makeElabCast(makeInt(byteLen, line, col), makeType("isize" as usize, 5, line, col), line, col);

      n.kind = NodeKind.RecordLit;
      n.op = 0;
      n.intVal = 0;
      n.left = makeIdent("String" as usize, 6, line, col);
      n.right = null;
      n.extra = null;
      n.namePtr = 0;
      n.nameLen = 0;
      n.firstChild = null;
      appendChild(n, pData);
      appendChild(n, pLen);
      return;
    }

    let tid = this.freshCompTempId();
    let bufName = makeElabTempName('t', 'p', 'l', tid); // _tpl_N
    let targetBlk: AstNode = hoistBlk if hoistBlk != null else newNode(NodeKind.Block, line, col);

    let newBb = newNode(NodeKind.NewExpr, line, col);
    newBb.fileId = n.fileId;
    newBb.typeNode = makeType("ByteBuffer" as usize, 10, line, col);
    appendChild(newBb, makeElabCast(makeInt(64, line, col), makeType("isize" as usize, 5, line, col), line, col));
    appendChild(targetBlk, makeElabLetView(bufName, makeType("ByteBuffer" as usize, 10, line, col), newBb, line, col));

    let part = n.firstChild;
    while (part != null) {
      let nxt = part.next;
      part.next = null;
      if (part.kind == NodeKind.Str && part.op == 1) {
        part.op = 0;
        if (part.nameLen > 0) {
          let mem = newNode(NodeKind.Member, line, col);
          mem.left = makeIdentView(bufName, line, col);
          mem.namePtr = "writeBytes" as usize;
          mem.nameLen = 10;
          let call = newNode(NodeKind.Call, line, col);
          call.left = mem;
          appendChild(call, makeElabCast(part, makeElabU8PtrType(line, col), line, col));
          appendChild(call, makeElabCast(makeInt(part.nameLen, line, col), makeType("isize" as usize, 5, line, col), line, col));
          appendChild(targetBlk, makeElabExprStmt(call, line, col));
        }
      } else {
        let wasTemplate = part.kind == NodeKind.Template;
        this.lowerExprInStmt(part, targetBlk);
        let pTy = makeType("String" as usize, 6, line, col) if wasTemplate else this.inferTypeNodeFromExpr(part);
        let handled = false;
        if (pTy != null && pTy.kind == NodeKind.TypeNamed) {
          let tv = pTy.nameView();
          if (tv.equals(String.fromCString("String" as usize))) {
            let mem = newNode(NodeKind.Member, line, col);
            mem.left = makeIdentView(bufName, line, col);
            mem.namePtr = "writeView" as usize;
            mem.nameLen = 9;
            let call = newNode(NodeKind.Call, line, col);
            call.left = mem;
            appendChild(call, part);
            appendChild(targetBlk, makeElabExprStmt(call, line, col));
            handled = true;
          } else if (tv.equals(String.fromCString("bool" as usize))) {
            let bIf = newNode(NodeKind.If, line, col);
            bIf.left = part;
            let tBlk = newNode(NodeKind.Block, line, col);
            let tStr = newNode(NodeKind.Str, line, col);
            tStr.namePtr = "true" as usize;
            tStr.nameLen = 4;
            let tMem = newNode(NodeKind.Member, line, col);
            tMem.left = makeIdentView(bufName, line, col);
            tMem.namePtr = "writeBytes" as usize;
            tMem.nameLen = 10;
            let tCall = newNode(NodeKind.Call, line, col);
            tCall.left = tMem;
            appendChild(tCall, makeElabCast(tStr, makeElabU8PtrType(line, col), line, col));
            appendChild(tCall, makeElabCast(makeInt(4, line, col), makeType("isize" as usize, 5, line, col), line, col));
            appendChild(tBlk, makeElabExprStmt(tCall, line, col));
            bIf.right = tBlk;
            let fBlk = newNode(NodeKind.Block, line, col);
            let fStr = newNode(NodeKind.Str, line, col);
            fStr.namePtr = "false" as usize;
            fStr.nameLen = 5;
            let fMem = newNode(NodeKind.Member, line, col);
            fMem.left = makeIdentView(bufName, line, col);
            fMem.namePtr = "writeBytes" as usize;
            fMem.nameLen = 10;
            let fCall = newNode(NodeKind.Call, line, col);
            fCall.left = fMem;
            appendChild(fCall, makeElabCast(fStr, makeElabU8PtrType(line, col), line, col));
            appendChild(fCall, makeElabCast(makeInt(5, line, col), makeType("isize" as usize, 5, line, col), line, col));
            appendChild(fBlk, makeElabExprStmt(fCall, line, col));
            bIf.extra = fBlk;
            appendChild(targetBlk, bIf);
            handled = true;
          } else if (tv.equals(String.fromCString("i64" as usize)) || tv.equals(String.fromCString("isize" as usize))) {
            let mem = newNode(NodeKind.Member, line, col);
            mem.left = makeIdentView(bufName, line, col);
            mem.namePtr = "writeDecimalI64" as usize;
            mem.nameLen = 15;
            let call = newNode(NodeKind.Call, line, col);
            call.left = mem;
            appendChild(call, makeElabCast(part, makeElabI64Type(line, col), line, col));
            appendChild(targetBlk, makeElabExprStmt(call, line, col));
            handled = true;
          } else if (
            tv.equals(String.fromCString("u64" as usize)) ||
            tv.equals(String.fromCString("usize" as usize)) ||
            tv.equals(String.fromCString("u32" as usize)) ||
            tv.equals(String.fromCString("u16" as usize)) ||
            tv.equals(String.fromCString("u8" as usize))
          ) {
            let mem = newNode(NodeKind.Member, line, col);
            mem.left = makeIdentView(bufName, line, col);
            mem.namePtr = "writeDecimalU64" as usize;
            mem.nameLen = 15;
            let call = newNode(NodeKind.Call, line, col);
            call.left = mem;
            appendChild(call, makeElabCast(part, makeType("u64" as usize, 3, line, col), line, col));
            appendChild(targetBlk, makeElabExprStmt(call, line, col));
            handled = true;
          } else if (tv.equals(String.fromCString("f64" as usize)) || tv.equals(String.fromCString("f32" as usize))) {
            let mem = newNode(NodeKind.Member, line, col);
            mem.left = makeIdentView(bufName, line, col);
            mem.namePtr = "writeDecimalF64" as usize;
            mem.nameLen = 15;
            let call = newNode(NodeKind.Call, line, col);
            call.left = mem;
            appendChild(call, makeElabCast(part, makeElabF64Type(line, col), line, col));
            appendChild(call, makeInt(6, line, col));
            appendChild(targetBlk, makeElabExprStmt(call, line, col));
            handled = true;
          } else if (
            tv.equals(String.fromCString("i32" as usize)) ||
            tv.equals(String.fromCString("i16" as usize)) ||
            tv.equals(String.fromCString("i8" as usize))
          ) {
            let mem = newNode(NodeKind.Member, line, col);
            mem.left = makeIdentView(bufName, line, col);
            mem.namePtr = "writeDecimalI32" as usize;
            mem.nameLen = 15;
            let call = newNode(NodeKind.Call, line, col);
            call.left = mem;
            appendChild(call, makeElabCast(part, makeElabI32Type(line, col), line, col));
            appendChild(targetBlk, makeElabExprStmt(call, line, col));
            handled = true;
          } else if (tv.equals(String.fromCString("ptr" as usize))) {
            let pfc = pTy.firstChild;
            if (pfc != null && pfc.hasName(String.fromCString("u8" as usize))) {
              let mem = newNode(NodeKind.Member, line, col);
              mem.left = makeIdentView(bufName, line, col);
              mem.namePtr = "writeString" as usize;
              mem.nameLen = 11;
              let call = newNode(NodeKind.Call, line, col);
              call.left = mem;
              appendChild(call, makeElabCast(part, makeElabU8PtrType(line, col), line, col));
              appendChild(targetBlk, makeElabExprStmt(call, line, col));
              handled = true;
            } else {
              emitNonDisplayTemplateError(n.fileId, line, col, tv);
              handled = true;
            }
          } else if (typeImplementsDisplay(this.prog, tv)) {
            let dTid = this.freshCompTempId();
            let dName = makeElabTempName('d', 's', 'p', dTid); // _dsp_N
            appendChild(targetBlk, makeElabLetView(dName, cloneAstSubstIdent(pTy, 0, 0, 0, 0), part, line, col));
            let tsMem = newNode(NodeKind.Member, line, col);
            tsMem.left = makeIdentView(dName, line, col);
            tsMem.namePtr = "toString" as usize;
            tsMem.nameLen = 8;
            let tsCall = newNode(NodeKind.Call, line, col);
            tsCall.left = tsMem;
            let mem = newNode(NodeKind.Member, line, col);
            mem.left = makeIdentView(bufName, line, col);
            mem.namePtr = "writeView" as usize;
            mem.nameLen = 9;
            let call = newNode(NodeKind.Call, line, col);
            call.left = mem;
            appendChild(call, tsCall);
            appendChild(targetBlk, makeElabExprStmt(call, line, col));
            handled = true;
          } else if (
            tv.equals(String.fromCString("opt" as usize)) ||
            tv.equals(String.fromCString("Slice" as usize)) ||
            tv.equals(String.fromCString("fn" as usize))
          ) {
            emitNonDisplayTemplateError(n.fileId, line, col, tv);
            handled = true;
          } else {
            let td = findTypeDeclByName(this.prog, tv);
            if (td != null && (td.kind == NodeKind.Struct || td.kind == NodeKind.Class)) {
              emitNonDisplayTemplateError(n.fileId, line, col, tv);
              handled = true;
            }
          }
        } else if (pTy != null && isElabFnTypeNode(pTy)) {
          emitNonDisplayTemplateError(n.fileId, line, col, String.fromCString("fn" as usize));
          handled = true;
        }
        if (!handled) {
          let mem = newNode(NodeKind.Member, line, col);
          mem.left = makeIdentView(bufName, line, col);
          mem.namePtr = "writeDecimalI32" as usize;
          mem.nameLen = 15;
          let call = newNode(NodeKind.Call, line, col);
          call.left = mem;
          appendChild(call, makeElabCast(part, makeElabI32Type(line, col), line, col));
          appendChild(targetBlk, makeElabExprStmt(call, line, col));
        }
      }
      part = nxt;
    }

    let toViewMem = newNode(NodeKind.Member, line, col);
    toViewMem.left = makeIdentView(bufName, line, col);
    toViewMem.namePtr = "toView" as usize;
    toViewMem.nameLen = 6;
    if (hoistBlk == null) {
      let toViewCall = newNode(NodeKind.Call, line, col);
      toViewCall.left = toViewMem;
      appendChild(targetBlk, toViewCall);
      n.kind = NodeKind.Block;
      n.op = 0;
      n.intVal = 0;
      n.namePtr = 0;
      n.nameLen = 0;
      n.left = null;
      n.right = null;
      n.extra = null;
      n.firstChild = targetBlk.firstChild;
    } else {
      n.kind = NodeKind.Call;
      n.op = 0;
      n.intVal = 0;
      n.namePtr = 0;
      n.nameLen = 0;
      n.left = toViewMem;
      n.right = null;
      n.extra = null;
      n.firstChild = null;
    }
  }

  wrapHoistIntoBlock(node: AstNode, hoistBlk: AstNode): void {
    let cp = newNode(node.kind, node.line, node.col);
    cp.op = node.op;
    cp.intVal = node.intVal;
    cp.intVal64 = node.intVal64;
    cp.namePtr = node.namePtr;
    cp.nameLen = node.nameLen;
    cp.typeNode = node.typeNode;
    cp.left = node.left;
    cp.right = node.right;
    cp.extra = node.extra;
    cp.firstChild = node.firstChild;
    cp.extPtr = node.extPtr;
    cp.extLen = node.extLen;
    this.lowerStmtNode(cp);
    appendChild(hoistBlk, cp);
    node.kind = NodeKind.Block;
    node.op = 0;
    node.intVal = 0;
    node.namePtr = 0;
    node.nameLen = 0;
    node.typeNode = null;
    node.left = null;
    node.right = null;
    node.extra = null;
    node.firstChild = hoistBlk.firstChild;
    node.extPtr = 0;
    node.extLen = 0;
  }

  bcHoistSimdSplats(node: BcTree?, hoistBlk: AstNode?, simdMode: i32): void {
    if (node == null) return;
    if (node.isOp) {
      this.bcHoistSimdSplats(node.left, hoistBlk, simdMode);
      this.bcHoistSimdSplats(node.right, hoistBlk, simdMode);
      return;
    }
    if (node.leafKind == BC_LEAF_SCALAR) {
      let tid = this.freshCompTempId();
      let sName = makeElabTempName('b', 'c', 'v', tid);
      let splatCall = newNode(NodeKind.Call, node.line, node.col);
      let fnName = String.fromCString("f64x2Splat" as usize) if simdMode == BC_SIMD_F64X2 else String.fromCString("f32x4Splat" as usize);
      splatCall.left = makeIdentView(fnName, node.line, node.col);
      appendChild(splatCall, makeIdentView(node.valName, node.line, node.col));
      appendChild(hoistBlk, makeLetView(sName, splatCall, node.line, node.col));
      node.splatName = sName;
    }
  }

  bcEmitScalarExpr(node: BcTree, idxName: String, hoistBlk: AstNode?): AstNode {
    if (!node.isOp) {
      if (node.leafKind == BC_LEAF_SCALAR) {
        return makeIdentView(node.valName, node.line, node.col);
      }
      return makeElabIdx(node.valName, makeIdentView(idxName, node.line, node.col), node.line, node.col);
    }
    let lc = node.left;
    let rc = node.right;
    let lExpr = this.bcEmitScalarExpr(lc, idxName, hoistBlk) if lc != null else makeInt(0, node.line, node.col);
    let rExpr = this.bcEmitScalarExpr(rc, idxName, hoistBlk) if rc != null else makeInt(0, node.line, node.col);
    if (node.isPow) {
      let cp = newNode(NodeKind.Call, node.line, node.col);
      cp.left = makeIdentView(String.fromCString("__pow" as usize), node.line, node.col);
      appendChild(cp, lExpr);
      appendChild(cp, rExpr);
      this.lowerExprInStmt(cp, hoistBlk);
      return cp;
    }
    return makeElabBin(node.op, lExpr, rExpr, node.line, node.col);
  }

  buildBcTree(expr: AstNode?, hoistBlk: AstNode?, st: BcScanState): BcTree? {
    if (expr == null) return null;
    if (isBroadcastBinNode(expr)) {
      let isPow = expr.kind == NodeKind.Call;
      let op = 0 if isPow else expr.op;
      let lhs: AstNode? = expr.firstChild if isPow else expr.left;
      let rhs: AstNode? = lhs.next if (isPow && lhs != null) else expr.right;
      if (isPow || !isBroadcastArithOp(op)) {
        st.canSimd = false;
      }
      let lTree = this.buildBcTree(lhs, hoistBlk, st);
      let rTree = this.buildBcTree(rhs, hoistBlk, st);
      let node = new BcTree();
      node.isOp = true;
      node.op = op;
      node.isPow = isPow;
      node.left = lTree;
      node.right = rTree;
      node.leafKind = BC_LEAF_SCALAR;
      node.elemKind = BC_ELEM_UNKNOWN;
      node.arrLen = 0;
      node.valName = String.new(0, 0);
      node.splatName = String.new(0, 0);
      node.line = expr.line;
      node.col = expr.col;
      return node;
    }

    // Leaf operand: inspect type & array/slice kind before lowering mutates ArrayLit
    let origKind = expr.kind;
    let origOp = expr.op;
    let arrLitElem = BC_ELEM_UNKNOWN;
    let arrLitLen = 0;
    if (origKind == NodeKind.ArrayLit && origOp == 0) {
      arrLitElem = bcArrayLitElemKind(expr);
      let c = expr.firstChild;
      while (c != null) { arrLitLen += 1; c = c.next; }
    }
    let scalarOrigElem = BC_ELEM_UNKNOWN;
    if (origKind == NodeKind.Float) {
      scalarOrigElem = BC_ELEM_F32 if origOp == 1 else BC_ELEM_F64;
    } else if (origKind == NodeKind.Unary && origOp == TK_MINUS) {
      let ul = expr.left;
      if (ul != null && ul.kind == NodeKind.Float) {
        scalarOrigElem = BC_ELEM_F32 if ul.op == 1 else BC_ELEM_F64;
      } else if (ul != null && ul.kind == NodeKind.Int) {
        scalarOrigElem = BC_ELEM_I32;
      }
    } else if (origKind == NodeKind.Int) {
      scalarOrigElem = BC_ELEM_I32;
    }

    this.lowerExprInStmt(expr, hoistBlk);

    let aLen = arrLitLen if arrLitLen > 0 else this.inferElabArrLen(expr);
    let tyNode = this.inferTypeNodeFromExpr(expr);
    let isSlice = bcIsSliceTypeNode(tyNode);
    let isPtr = bcIsPtrTypeNode(tyNode);
    let leafKind = BC_LEAF_SCALAR;
    let elemKind = BC_ELEM_UNKNOWN;
    if (isSlice) {
      leafKind = BC_LEAF_SLICE;
      elemKind = bcContainerElemFromTypeNode(tyNode);
    } else if (aLen > 0) {
      leafKind = BC_LEAF_ARRAY;
      if (arrLitElem != BC_ELEM_UNKNOWN) {
        elemKind = arrLitElem;
      } else {
        elemKind = bcContainerElemFromTypeNode(tyNode);
      }
    } else if (isPtr) {
      // Raw pointer leaf (e.g. `f64*` or `f32*` paired with a sized array/slice)
      leafKind = BC_LEAF_ARRAY;
      elemKind = bcContainerElemFromTypeNode(tyNode);
    } else {
      leafKind = BC_LEAF_SCALAR;
      if (scalarOrigElem != BC_ELEM_UNKNOWN) {
        elemKind = scalarOrigElem;
      } else {
        elemKind = bcScalarElemFromTypeNode(tyNode);
      }
    }

    let tid = this.freshCompTempId();
    let lName = makeElabTempName('b', 'c', 'l', tid);
    appendChild(hoistBlk, makeLetView(lName, expr, expr.line, expr.col));
    let valName = lName;

    if (leafKind == BC_LEAF_SLICE) {
      st.hasArrayLeaf = true;
      let pName = makeElabTempName('b', 'c', 'p', tid);
      let memData = newNode(NodeKind.Member, expr.line, expr.col);
      memData.left = makeIdentView(lName, expr.line, expr.col);
      memData.setNameView(String.fromCString("data" as usize));
      appendChild(hoistBlk, makeElabLetView(pName, bcTypedPtrNode(elemKind, expr.line, expr.col), memData, expr.line, expr.col));
      valName = pName;
      if (st.staticLen == 0 && st.lenVar.isEmpty()) {
        let nName = makeElabTempName('b', 'c', 'n', tid);
        let memLen = newNode(NodeKind.Member, expr.line, expr.col);
        memLen.left = makeIdentView(lName, expr.line, expr.col);
        memLen.setNameView(String.fromCString("len" as usize));
        appendChild(hoistBlk, makeLetView(nName, makeElabCast(memLen, makeElabI32Type(expr.line, expr.col), expr.line, expr.col), expr.line, expr.col));
        st.lenVar = nName;
      }
      if (elemKind == BC_ELEM_F64) st.sawF64 = true;
      else if (elemKind == BC_ELEM_F32) st.sawF32 = true;
      else st.sawOtherElem = true;
    } else if (leafKind == BC_LEAF_ARRAY) {
      st.hasArrayLeaf = true;
      if (aLen > 0 && st.staticLen == 0) st.staticLen = aLen;
      if (elemKind == BC_ELEM_F64) st.sawF64 = true;
      else if (elemKind == BC_ELEM_F32) st.sawF32 = true;
      else st.sawOtherElem = true;
    } else {
      if (elemKind == BC_ELEM_F64) {
        st.sawF64 = true;
        st.sawAnyFloatLit = true;
        st.sawScalarNonF32 = true;
      } else if (elemKind == BC_ELEM_F32) {
        st.sawF32 = true;
        st.sawAnyFloatLit = true;
        st.sawScalarNonF64 = true;
      } else {
        st.sawScalarNonF64 = true;
        st.sawScalarNonF32 = true;
      }
    }

    let node = new BcTree();
    node.isOp = false;
    node.op = 0;
    node.isPow = false;
    node.left = null;
    node.right = null;
    node.leafKind = leafKind;
    node.elemKind = elemKind;
    node.arrLen = aLen;
    node.valName = valName;
    node.splatName = String.new(0, 0);
    node.line = expr.line;
    node.col = expr.col;
    return node;
  }

  lowerBroadcastLoopFused(n: AstNode, hoistBlk: AstNode?): bool {
    let st = new BcScanState();
    st.staticLen = 0;
    st.lenVar = String.new(0, 0);
    st.hasArrayLeaf = false;
    st.canSimd = true;
    st.sawF64 = false;
    st.sawF32 = false;
    st.sawOtherElem = false;
    st.sawScalarNonF64 = false;
    st.sawScalarNonF32 = false;
    st.sawAnyFloatLit = false;

    let tree = this.buildBcTree(n, hoistBlk, st);
    if (tree == null) return false;
    let useRuntimeLen = st.staticLen <= 0 && !st.lenVar.isEmpty();
    if (st.staticLen <= 0 && !useRuntimeLen) return false;

    let outElemKind = BC_ELEM_I32;
    if (st.sawF64) outElemKind = BC_ELEM_F64;
    else if (st.sawF32) outElemKind = BC_ELEM_F32;

    let simdMode = BC_SIMD_NONE;
    if (getSimdBroadcast() && st.canSimd && !st.sawOtherElem) {
      if (st.sawF64 && !st.sawF32 && !st.sawScalarNonF64) {
        simdMode = BC_SIMD_F64X2;
      } else if (st.sawF32 && !st.sawF64 && !st.sawScalarNonF32) {
        simdMode = BC_SIMD_F32X4;
      }
    }

    let elemSz = 8 if outElemKind == BC_ELEM_F64 else 4;
    let tid = this.freshCompTempId();
    let bName = makeElabTempName('b', 'c', 'b', tid);
    let iName = makeElabTempName('b', 'c', 'i', tid);

    let allocBytesExpr: AstNode? = null;
    if (useRuntimeLen) {
      let safeCnt = newNode(NodeKind.Ternary, n.line, n.col);
      safeCnt.left = makeElabBin(TK_GT, makeIdentView(st.lenVar, n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col);
      safeCnt.right = makeIdentView(st.lenVar, n.line, n.col);
      safeCnt.extra = makeInt(1, n.line, n.col);
      allocBytesExpr = makeElabBin(TK_STAR, safeCnt, makeInt(elemSz, n.line, n.col), n.line, n.col);
    } else {
      allocBytesExpr = makeInt(st.staticLen * elemSz, n.line, n.col);
    }

    let castAlloc = newNode(NodeKind.Cast, n.line, n.col);
    castAlloc.left = makeElabAllocCall(allocBytesExpr, n.line, n.col);
    castAlloc.typeNode = bcTypedPtrNode(outElemKind, n.line, n.col);
    appendChild(hoistBlk, makeElabLetView(bName, bcTypedPtrNode(outElemKind, n.line, n.col), castAlloc, n.line, n.col));

    let lr = ElaborationLocal {
      varPtr: bName.data as usize,
      varLen: bName.len as i32,
      typeKind: 1 if outElemKind == BC_ELEM_F64 else 0,
      arrLen: st.staticLen,
      typeNode: bcTypedPtrNode(outElemKind, n.line, n.col),
      next: this.localHead,
    };
    this.localHead = lr;

    if (simdMode != BC_SIMD_NONE) {
      let lanes = 2 if simdMode == BC_SIMD_F64X2 else 4;
      let laneMask = -lanes;
      this.bcHoistSimdSplats(tree, hoistBlk, simdMode);

      let emitVecLoop = true;
      let emitTailLoop = true;
      let vecEndExpr: AstNode? = null;
      let totalEndExpr: AstNode? = null;
      if (useRuntimeLen) {
        let vnName = makeElabTempName('b', 'c', 'm', tid);
        appendChild(hoistBlk, makeLetView(vnName, makeElabBin(TK_AMP, makeIdentView(st.lenVar, n.line, n.col), makeInt(laneMask, n.line, n.col), n.line, n.col), n.line, n.col));
        vecEndExpr = makeIdentView(vnName, n.line, n.col);
        totalEndExpr = makeIdentView(st.lenVar, n.line, n.col);
      } else {
        let vecEnd = (st.staticLen / lanes) * lanes;
        emitVecLoop = vecEnd > 0;
        emitTailLoop = vecEnd < st.staticLen;
        vecEndExpr = makeInt(vecEnd, n.line, n.col);
        totalEndExpr = makeInt(st.staticLen, n.line, n.col);
      }

      appendChild(hoistBlk, makeElabLetView(iName, makeElabI32Type(n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col));

      if (emitVecLoop) {
        let simdVal = bcEmitSimdExpr(tree, iName, simdMode);
        let stCall = newNode(NodeKind.Call, n.line, n.col);
        stCall.left = makeIdentView(String.fromCString("simdStore128" as usize), n.line, n.col);
        appendChild(stCall, bcAddrOfIdx(bName, makeIdentView(iName, n.line, n.col), n.line, n.col));
        appendChild(stCall, simdVal);
        let vBody = newNode(NodeKind.Block, n.line, n.col);
        appendChild(vBody, makeElabExprStmt(stCall, n.line, n.col));
        appendChild(vBody, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(iName, n.line, n.col), makeInt(lanes, n.line, n.col), n.line, n.col), n.line, n.col));
        let vLoop = newNode(NodeKind.While, n.line, n.col);
        vLoop.left = makeElabBin(TK_LT, makeIdentView(iName, n.line, n.col), vecEndExpr, n.line, n.col);
        vLoop.right = vBody;
        appendChild(hoistBlk, vLoop);
      }

      if (emitTailLoop) {
        let sVal = this.bcEmitScalarExpr(tree, iName, hoistBlk);
        let tBody = newNode(NodeKind.Block, n.line, n.col);
        appendChild(tBody, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bName, makeIdentView(iName, n.line, n.col), n.line, n.col), sVal, n.line, n.col), n.line, n.col));
        appendChild(tBody, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(iName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
        let tLoop = newNode(NodeKind.While, n.line, n.col);
        tLoop.left = makeElabBin(TK_LT, makeIdentView(iName, n.line, n.col), totalEndExpr, n.line, n.col);
        tLoop.right = tBody;
        appendChild(hoistBlk, tLoop);
      }
    } else {
      let sVal = this.bcEmitScalarExpr(tree, iName, hoistBlk);
      let bodyBlk = newNode(NodeKind.Block, n.line, n.col);
      appendChild(bodyBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bName, makeIdentView(iName, n.line, n.col), n.line, n.col), sVal, n.line, n.col), n.line, n.col));
      let endExpr: AstNode? = makeIdentView(st.lenVar, n.line, n.col) if useRuntimeLen else makeInt(st.staticLen, n.line, n.col);
      appendChild(hoistBlk, buildRangeLoop(iName, makeInt(0, n.line, n.col), endExpr, null, bodyBlk, n.line, n.col));
    }

    n.kind = NodeKind.Ident;
    n.namePtr = bName.data as usize;
    n.nameLen = bName.len as i32;
    n.intVal = 0;
    n.left = null;
    n.right = null;
    n.firstChild = null;
    return true;
  }
}
