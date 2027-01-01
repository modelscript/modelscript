// SPDX-License-Identifier: AGPL-3.0-or-later
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { exit } from "@modelscript/std/sys/bootstrap/sys";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  CONTRACT_DECREASES,
  CONTRACT_ENSURE,
  CONTRACT_IMPLEMENTS,
  CONTRACT_INVARIANT,
  CONTRACT_REQUIRE,
  LET_FLAG_USING,
  NodeKind,
  appendChild,
  makeBool,
  makeIdent,
  makeIdentView,
  makeInt,
  makeLet,
  makeLetView,
  makeType,
  makeTypeView,
  newNode,
} from "../ir/ast";
import { diagErrorAt, diagErrorAtFileId } from "../diag";
import { getCheckerExitOnError } from "../check/diag";
import { cloneAstTree } from "../ir/clone";
import { TK_AMP, TK_ANDAND, TK_BANG, TK_EQ, TK_EQEQ, TK_GTE, TK_LT, TK_LTE, TK_MINUS, TK_NEQ, TK_OROR, TK_PLUSEQ } from "../parse/tokens";
import {
  EnumVariantInfo,
  beginElabDeclIndex,
  elaborateEntity,
  endElabDeclIndex,
  evalComptimeExpr,
  findCallableTraitDeclByName,
  findDeclByKindAndName,
  findFnByName,
  findMethodFnByName,
  findTypeDeclByName,
  hoistMethods,
  isDeferredImplDecl,
  isEqOrConnectName,
  joinMethodName,
  lowerImplDecl,
  lowerMmioDecl,
  elaborateStructBitfields,
  makeTempName,
  rebuildElabDeclIndex,
  setElabEnumVars,
  synthesizeDefaultInterfaceMethods,
} from "./decls";
import {
  Elaborator,
  buildRangeLoop,
  cloneAstSubstIdent,
  isElabVoidTypeNode,
  makeElabBin,
  makeElabDoubleTempName,
  makeElabExprStmt,
  makeElabF64Type,
  makeElabI32Type,
  makeElabIdx,
  makeElabLetView,
  makeElabTempName,
  makeElabUsizeType,
} from "./util";
import { setLastCellBoxedFn } from "./exprs";
import { lowerReactiveStmt } from "./reactive";
import { lowerAsyncFunctions } from "./async";
import { lowerGeneratorFunctions } from "./gen";
import {
  VERIFY_MODE_OFF,
  getVerifyMode,
  isConstTrueContractExpr,
  validateAndInheritContracts,
} from "../passes/contracts";
import {
  checkResourcesAndLocalAwait,
  findResourceCleanupMethod,
  isClosesMethodOnType,
} from "../passes/resources";
import { captureLeanFromProgram } from "../emit/lean";
import { canonicalizeUnionTypesInProgram } from "../ir/visit";
import { resolveOverloadsPhase1 } from "../passes/overloads";
import { elaborateTestBlocks } from "./test-blocks";
import { rewriteCollLiteralsInProgram } from "./coll-literals";
import { injectDefaultArenaInit, isFreestandingTarget } from "./entry-init";

function isTupleTypeNode(tp: AstNode?): bool {
  if (tp == null) return false;
  return tp.kind == NodeKind.TypeNamed && tp.hasName(String.fromCString("Tuple" as usize));
}

export function isTupStructName(name: String): bool {
  return name.startsWith(String.fromCString("_Tup_" as usize));
}

function isHashMapEntryTypeName(name: String): bool {
  return (
    name.equals(String.fromCString("HashMapEntry" as usize)) ||
    name.startsWith(String.fromCString("HashMapEntry__" as usize))
  );
}

function isFastPathForInTypeName(name: String): bool {
  return (
    name.equals(String.fromCString("HashSet" as usize)) ||
    name.startsWith(String.fromCString("HashSet__" as usize)) ||
    name.equals(String.fromCString("Deque" as usize)) ||
    name.startsWith(String.fromCString("Deque__" as usize)) ||
    name.equals(String.fromCString("Vector" as usize)) ||
    name.startsWith(String.fromCString("Vector__" as usize)) ||
    name.equals(String.fromCString("Slice" as usize)) ||
    name.startsWith(String.fromCString("Slice__" as usize)) ||
    name.equals(String.fromCString("String" as usize)) ||
    name.equals(String.fromCString("ByteBuffer" as usize)) ||
    name.equals(String.fromCString("__array" as usize))
  );
}

function declImplementsEq(decl: AstNode): bool {
  let t = decl.typeNode;
  while (t != null) {
    if (t.kind == NodeKind.TypeNamed) {
      let nm = t.nameView();
      if (nm.equals(String.fromCString("Eq" as usize)) || nm.startsWith(String.fromCString("Eq__" as usize))) {
        return true;
      }
    }
    t = t.next;
  }
  return false;
}

function findMethodOnTypeDecl(prog: AstNode, decl: AstNode, methodName: String): AstNode? {
  let cur: AstNode? = decl;
  let hops = 0;
  while (cur != null && hops < 8) {
    let hoisted = findMethodFnByName(prog, cur.nameView(), methodName);
    if (hoisted != null) return hoisted;
    let ch = cur.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Fn && ch.hasName(methodName)) return ch;
      ch = ch.next;
    }
    let baseRef = cur.right;
    if (cur.kind == NodeKind.Class && baseRef != null && (baseRef.kind == NodeKind.Ident || baseRef.kind == NodeKind.TypeNamed)) {
      cur = findTypeDeclByName(prog, baseRef.nameView());
      hops += 1;
    } else {
      break;
    }
  }
  return null;
}

function substTypeParamsNode(ty: AstNode?, paramHead: AstNode?, argHead: AstNode?, depth: i32): AstNode? {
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
  if (ty.right != null) cp.right = cloneAstSubstIdent(ty.right, 0, 0, 0, 0);
  let ch = ty.firstChild;
  while (ch != null) {
    let sub = substTypeParamsNode(ch, paramHead, argHead, depth + 1);
    if (sub != null) appendChild(cp, sub);
    ch = ch.next;
  }
  return cp;
}

export function makeTupFieldName(idx: i32): String {
  let buf = alloc(16);
  unsafe { (buf as u8*)[0] = '_' as u8; }
  let pos = 1;
  if (idx >= 10) {
    unsafe { (buf as u8*)[pos] = ('0' + (idx / 10)) as u8; }
    pos += 1;
  }
  unsafe { (buf as u8*)[pos] = ('0' + (idx % 10)) as u8; }
  pos += 1;
  unsafe { (buf as u8*)[pos] = 0 as u8;
  return String.fromBytes(buf as u8*, pos as isize); }
}

function appendTupTypeName(buf: usize, pos: i32, ty: AstNode?): i32 {
  if (ty == null) {
    unsafe { (buf as u8*)[pos] = 'i' as u8;
    (buf as u8*)[pos + 1] = '3' as u8;
    (buf as u8*)[pos + 2] = '2' as u8; }
    return pos + 3;
  }
  for (let i = 0; i < ty.nameLen && pos < 200; i++) {
    unsafe { let ch = (ty.namePtr as u8*)[i];
    (buf as u8*)[pos] = ch; }
    pos += 1;
  }
  let chNode = ty.firstChild;
  while (chNode != null && pos < 200) {
    unsafe { (buf as u8*)[pos] = '_' as u8; }
    pos += 1;
    pos = appendTupTypeName(buf, pos, chNode);
    chNode = chNode.next;
  }
  return pos;
}

export function ensureTupleStruct(prog: AstNode, elemTypesHead: AstNode?, line: i32, col: i32): String {
  let buf = alloc(256);
  copyBytes(buf, "_Tup" as usize, 4);
  let pos = 4;
  let cur = elemTypesHead;
  while (cur != null && pos < 220) {
    unsafe { (buf as u8*)[pos] = '_' as u8; }
    pos += 1;
    pos = appendTupTypeName(buf, pos, cur);
    cur = cur.next;
  }
  unsafe { (buf as u8*)[pos] = 0 as u8;
  let tupName = String.fromBytes(buf as u8*, pos as isize);

  // Deduplicate existing struct
  let existingSt = findDeclByKindAndName(prog, NodeKind.Struct, tupName);
  if (existingSt != null) {
    return existingSt.nameView();
  }

  let st = newNode(NodeKind.Struct, line, col);
  st.namePtr = buf;
  st.nameLen = pos;
  let ec = elemTypesHead;
  let idx = 0;
  while (ec != null) {
    let fn2 = newNode(NodeKind.Field, line, col);
    let fName = makeTupFieldName(idx);
    fn2.setNameView(fName);
    fn2.typeNode = cloneAstSubstIdent(ec, 0, 0, 0, 0);
    appendChild(st, fn2);
    idx += 1;
    ec = ec.next;
  }
  appendChild(prog, st);
  return tupName; }
}

function makeContractGuard(cond: AstNode, line: i32, col: i32): AstNode {
  let notNode = newNode(NodeKind.Unary, line, col);
  notNode.op = TK_BANG;
  notNode.left = cond;

  let trapIdent = makeIdent("__trap" as usize, 6, line, col);
  let trapCall = newNode(NodeKind.Call, line, col);
  trapCall.left = trapIdent;
  let trapStmt = newNode(NodeKind.ExprStmt, line, col);
  trapStmt.left = trapCall;
  let trapBlk = newNode(NodeKind.Block, line, col);
  appendChild(trapBlk, trapStmt);

  let ifNode = newNode(NodeKind.If, line, col);
  ifNode.left = notNode;
  ifNode.right = trapBlk;
  return ifNode;
}

function rewriteOldCalls(elab: Elaborator, expr: AstNode?, entryBlk: AstNode): void {
  if (expr == null) return;
  let k = expr.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Call) {
    let cal = expr.left;
    let arg0 = expr.firstChild;
    if (
      cal != null &&
      cal.kind == NodeKind.Ident &&
      arg0 != null &&
      arg0.next == null &&
      bytesSliceEqual(cal.namePtr, cal.nameLen, "old" as usize, 3)
    ) {
      let tid = elab.freshCompTempId();
      let oldName = makeElabDoubleTempName('o', 'l', tid);
      arg0.next = null;
      appendChild(entryBlk, makeLetView(oldName, arg0, expr.line, expr.col));
      expr.kind = NodeKind.Ident;
      expr.setNameView(oldName);
      expr.left = null;
      expr.firstChild = null;
      return;
    }
  }
  rewriteOldCalls(elab, expr.left, entryBlk);
  rewriteOldCalls(elab, expr.right, entryBlk);
  rewriteOldCalls(elab, expr.extra, entryBlk);
  let ch = expr.firstChild;
  while (ch != null) {
    rewriteOldCalls(elab, ch, entryBlk);
    ch = ch.next;
  }
}

class ContractListBox {
  head: AstNode?;
  tail: AstNode?;
  constructor() {
    this.head = null;
    this.tail = null;
  }
  push(n: AstNode): void {
    n.next = null;
    let t = this.tail;
    if (t == null) this.head = n;
    else t.next = n;
    this.tail = n;
  }
}

function findCallableTraitByName(prog: AstNode, name: String): AstNode? {
  return findCallableTraitDeclByName(prog, name);
}

function substTypeArgsInNode(ty: AstNode?, tParams: AstNode?, tArgs: AstNode?): AstNode? {
  if (ty == null) return null;
  let cloned = cloneAstTree(ty, 0);
  if (cloned == null) return null;
  if (tParams == null || tArgs == null) return cloned;
  if (cloned.kind == NodeKind.TypeNamed && cloned.firstChild == null) {
    let tp: AstNode? = tParams;
    let ta: AstNode? = tArgs;
    while (tp != null && ta != null) {
      if (cloned.hasName(tp.nameView())) {
        let rep = cloneAstTree(ta, 0);
        if (rep != null) return rep;
      }
      tp = tp.next;
      ta = ta.next;
    }
  }
  let ch = cloned.firstChild;
  let prev: AstNode? = null;
  while (ch != null) {
    let nxt = ch.next;
    let sub = substTypeArgsInNode(ch, tParams, tArgs);
    if (sub != null) {
      sub.next = nxt;
      if (prev == null) cloned.firstChild = sub;
      else prev.next = sub;
      prev = sub;
    } else {
      prev = ch;
    }
    ch = nxt;
  }
  if (cloned.right != null) {
    cloned.right = substTypeArgsInNode(cloned.right, tParams, tArgs);
  }
  return cloned;
}

function rewriteCallableTypeRef(prog: AstNode, ty: AstNode?): void {
  if (ty == null) return;
  if (ty.kind != NodeKind.TypeNamed) return;
  // Recurse into generic args / return slot first
  let ch = ty.firstChild;
  while (ch != null) {
    rewriteCallableTypeRef(prog, ch);
    ch = ch.next;
  }
  if (ty.right != null) rewriteCallableTypeRef(prog, ty.right);

  let tr = findCallableTraitByName(prog, ty.nameView());
  if (tr == null) return;

  let tArgs = ty.firstChild;
  let tParams = tr.left;
  ty.namePtr = "Fn" as usize;
  ty.nameLen = 2;
  ty.firstChild = null;
  ty.right = null;
  let pCur = tr.firstChild;
  while (pCur != null) {
    let ptn = pCur.typeNode;
    if (ptn != null) {
      let sub = substTypeArgsInNode(ptn, tParams, tArgs);
      if (sub != null) {
        rewriteCallableTypeRef(prog, sub);
        appendChild(ty, sub);
      }
    }
    pCur = pCur.next;
  }
  if (tr.extra != null) {
    let rSub = substTypeArgsInNode(tr.extra, tParams, tArgs);
    if (rSub != null) {
      rewriteCallableTypeRef(prog, rSub);
      ty.right = rSub;
    }
  } else {
    ty.right = makeType("void" as usize, 4, ty.line, ty.col);
  }
}

function lowerContractItemToGuard(item: AstNode): AstNode {
  let k = item.kind;
  if (k == NodeKind.ExprStmt) {
    let ex = item.left;
    if (ex != null) return makeContractGuard(ex, item.line, item.col);
    return newNode(NodeKind.Block, item.line, item.col);
  }
  if (k == NodeKind.Block) {
    let out = newNode(NodeKind.Block, item.line, item.col);
    let c = item.firstChild;
    while (c != null) {
      let nxt = c.next;
      c.next = null;
      appendChild(out, lowerContractItemToGuard(c));
      c = nxt;
    }
    return out;
  }
  if (k == NodeKind.If) {
    if (item.right != null) item.right = lowerContractItemToGuard(item.right);
    if (item.extra != null) item.extra = lowerContractItemToGuard(item.extra);
    return item;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    if (item.right != null) item.right = lowerContractItemToGuard(item.right);
    return item;
  }
  if (k == NodeKind.For) {
    if (item.firstChild != null) item.firstChild = lowerContractItemToGuard(item.firstChild);
    return item;
  }
  return item;
}

let gRuntimeContractGuards: i32 = 0;

export function getRuntimeContractGuardCount(): i32 {
  return gRuntimeContractGuards;
}

function makeContractGuardFromNode(c: AstNode): AstNode? {
  if (getVerifyMode() == VERIFY_MODE_OFF) return makeEmptyBlock(c.line, c.col);
  let payload = c.left;
  if (payload == null) return null;
  let cloned = cloneAstTree(payload, 0);
  if (cloned == null) return null;
  if (c.intVal == 1) {
    gRuntimeContractGuards = gRuntimeContractGuards + 1;
    return lowerContractItemToGuard(cloned);
  }
  if (isConstTrueContractExpr(cloned)) {
    return makeEmptyBlock(c.line, c.col);
  }
  gRuntimeContractGuards = gRuntimeContractGuards + 1;
  return makeContractGuard(cloned, c.line, c.col);
}

function makeEmptyBlock(line: i32, col: i32): AstNode {
  return newNode(NodeKind.Block, line, col);
}

function makeAssignBoolStmt(name: String, val: i32, line: i32, col: i32): AstNode {
  let asgn = newNode(NodeKind.Assign, line, col);
  asgn.op = TK_EQ;
  asgn.left = makeIdentView(name, line, col);
  asgn.right = makeBool(val, line, col);
  let es = newNode(NodeKind.ExprStmt, line, col);
  es.left = asgn;
  return es;
}

function elideUsingInStmt(
  prog: AstNode,
  stmt: AstNode?,
  varName: String,
  typeName: String,
  ownName: String,
  depth: i32
): void {
  if (stmt == null || depth > 64) return;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Block) {
    let prev: AstNode? = null;
    let c = stmt.firstChild;
    while (c != null) {
      let nxt = c.next;
      if (c.kind == NodeKind.ExprStmt && c.left != null && c.left.kind == NodeKind.Call) {
        let cal = c.left.left;
        if (cal != null && cal.kind == NodeKind.Member) {
          let cl = cal.left;
          if (cl != null && cl.kind == NodeKind.Ident && cl.hasName(varName) &&
              isClosesMethodOnType(prog, typeName, cal.nameView())) {
            let clearStmt = makeAssignBoolStmt(ownName, 0, c.line, c.col);
            clearStmt.next = c;
            if (prev == null) stmt.firstChild = clearStmt;
            else prev.next = clearStmt;
            prev = c;
            c = nxt;
            continue;
          }
        }
      }
      elideUsingInStmt(prog, c, varName, typeName, ownName, depth + 1);
      prev = c;
      c = nxt;
    }
    return;
  }
  if (k == NodeKind.If) {
    elideUsingInStmt(prog, stmt.right, varName, typeName, ownName, depth + 1);
    elideUsingInStmt(prog, stmt.extra, varName, typeName, ownName, depth + 1);
    return;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    elideUsingInStmt(prog, stmt.right, varName, typeName, ownName, depth + 1);
    return;
  }
  if (k == NodeKind.For) {
    elideUsingInStmt(prog, stmt.firstChild, varName, typeName, ownName, depth + 1);
  }
}

function elideUsingInSiblings(
  prog: AstNode,
  start: AstNode?,
  varName: String,
  typeName: String,
  ownName: String
): void {
  let prev: AstNode? = null;
  let cur = start;
  while (cur != null) {
    let nxt = cur.next;
    if (cur.kind == NodeKind.ExprStmt && cur.left != null && cur.left.kind == NodeKind.Call) {
      let cal = cur.left.left;
      if (cal != null && cal.kind == NodeKind.Member) {
        let cl = cal.left;
        if (cl != null && cl.kind == NodeKind.Ident && cl.hasName(varName) &&
            isClosesMethodOnType(prog, typeName, cal.nameView())) {
          let clearStmt = makeAssignBoolStmt(ownName, 0, cur.line, cur.col);
          // Splice clearStmt right after `prev` (safe because `cur` is preceded by `defer` or another stmt)
          clearStmt.next = cur;
          if (prev != null) prev.next = clearStmt;
          prev = cur;
          cur = nxt;
          continue;
        }
      }
    }
    elideUsingInStmt(prog, cur, varName, typeName, ownName, 0);
    prev = cur;
    cur = nxt;
  }
}

function replaceNodeWithBlock(target: AstNode, replacement: AstNode): void {
  target.kind = NodeKind.Block;
  target.op = 0;
  target.intVal = 0;
  target.left = null;
  target.right = null;
  target.extra = null;
  target.firstChild = null;
  if (replacement.kind == NodeKind.Block) {
    target.firstChild = replacement.firstChild;
  } else {
    appendChild(target, replacement);
  }
}

function extractInBodyContracts(stmt: AstNode?, ensBox: ContractListBox): void {
  if (stmt == null) return;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Contract) {
    let op = stmt.op;
    if (op == CONTRACT_REQUIRE || op == CONTRACT_INVARIANT) {
      let g = makeContractGuardFromNode(stmt);
      if (g != null) replaceNodeWithBlock(stmt, g);
      else replaceNodeWithBlock(stmt, makeEmptyBlock(stmt.line, stmt.col));
      return;
    }
    if (op == CONTRACT_ENSURE) {
      let copy = newNode(NodeKind.Contract, stmt.line, stmt.col);
      copy.op = CONTRACT_ENSURE;
      copy.intVal = stmt.intVal;
      copy.left = stmt.left;
      ensBox.push(copy);
      replaceNodeWithBlock(stmt, makeEmptyBlock(stmt.line, stmt.col));
      return;
    }
    if (op == CONTRACT_DECREASES) {
      // Preserve expression for typechecking with zero runtime cost (`opt.ms` prunes `if (false)`).
      let ex = stmt.left;
      if (ex != null) {
        let deadIf = newNode(NodeKind.If, stmt.line, stmt.col);
        deadIf.left = makeBool(0, stmt.line, stmt.col);
        let deadBlk = newNode(NodeKind.Block, stmt.line, stmt.col);
        let es = newNode(NodeKind.ExprStmt, stmt.line, stmt.col);
        es.left = ex;
        appendChild(deadBlk, es);
        deadIf.right = deadBlk;
        replaceNodeWithBlock(stmt, deadIf);
      } else {
        replaceNodeWithBlock(stmt, makeEmptyBlock(stmt.line, stmt.col));
      }
      return;
    }
    return;
  }
  if (k == NodeKind.Block) {
    let c = stmt.firstChild;
    while (c != null) {
      extractInBodyContracts(c, ensBox);
      c = c.next;
    }
    return;
  }
  if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
    extractInBodyContracts(stmt.right, ensBox);
    extractInBodyContracts(stmt.extra, ensBox);
    return;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn || k == NodeKind.With) {
    extractInBodyContracts(stmt.right, ensBox);
    return;
  }
  if (k == NodeKind.For) {
    extractInBodyContracts(stmt.firstChild, ensBox);
    return;
  }
  if (k == NodeKind.Match) {
    let arm = stmt.firstChild;
    while (arm != null) {
      extractInBodyContracts(arm.right, ensBox);
      arm = arm.next;
    }
    return;
  }
  if (k == NodeKind.Try) {
    extractInBodyContracts(stmt.left, ensBox);
    extractInBodyContracts(stmt.right, ensBox);
    return;
  }
}

function isTypeFieldName(typeDecl: AstNode, name: String): bool {
  let ch = typeDecl.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Field && ch.hasName(name)) return true;
    ch = ch.next;
  }
  return false;
}

function rewriteFieldIdentsToThis(node: AstNode?, typeDecl: AstNode, depth: i32): void {
  if (node == null || depth > 128) return;
  let k = node.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Ident) {
    let nv = node.nameView();
    if (isTypeFieldName(typeDecl, nv)) {
      node.kind = NodeKind.Member;
      node.left = makeIdent("this" as usize, 4, node.line, node.col);
      node.right = null;
      node.op = 0;
    }
    return;
  }
  if (k == NodeKind.Member) {
    rewriteFieldIdentsToThis(node.left, typeDecl, depth + 1);
    return;
  }
  if (k == NodeKind.Call) {
    rewriteFieldIdentsToThis(node.left, typeDecl, depth + 1);
    let arg = node.firstChild;
    while (arg != null) {
      rewriteFieldIdentsToThis(arg, typeDecl, depth + 1);
      arg = arg.next;
    }
    return;
  }
  rewriteFieldIdentsToThis(node.left, typeDecl, depth + 1);
  rewriteFieldIdentsToThis(node.right, typeDecl, depth + 1);
  rewriteFieldIdentsToThis(node.extra, typeDecl, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    rewriteFieldIdentsToThis(ch, typeDecl, depth + 1);
    ch = ch.next;
  }
}

function injectTypeInvariants(typeDecl: AstNode): void {
  let reqBox = new ContractListBox();
  let prev: AstNode? = null;
  let cur = typeDecl.firstChild;
  while (cur != null) {
    let nxt = cur.next;
    if (cur.kind == NodeKind.Contract && cur.op == CONTRACT_REQUIRE) {
      if (prev == null) typeDecl.firstChild = nxt;
      else prev.next = nxt;
      reqBox.push(cur);
    } else {
      prev = cur;
    }
    cur = nxt;
  }
  if (reqBox.head == null) return;
  let ctor: AstNode? = null;
  cur = typeDecl.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.hasName(String.fromCString("constructor" as usize))) {
      ctor = cur;
      break;
    }
    cur = cur.next;
  }
  if (ctor == null || ctor.right == null) return;
  let body = ctor.right;
  if (body == null) return;
  let rc = reqBox.head;
  while (rc != null) {
    let g = makeContractGuardFromNode(rc);
    if (g != null) {
      rewriteFieldIdentsToThis(g, typeDecl, 0);
      appendChild(body, g);
    }
    rc = rc.next;
  }
}

function cloneContractWithParamSubst(c: AstNode, traitParams: AstNode?, fnParams: AstNode?): AstNode? {
  let cloned = cloneAstTree(c.left, 0);
  if (cloned == null) return null;
  let tp = traitParams;
  let fp = fnParams;
  while (tp != null && fp != null) {
    let tName = tp.nameView();
    let fName = fp.nameView();
    if (!tName.equals(fName)) {
      let sub = cloneAstSubstIdent(
        cloned,
        tName.data as usize,
        tName.len as i32,
        fName.data as usize,
        fName.len as i32
      );
      if (sub != null) cloned = sub;
    }
    tp = tp.next;
    fp = fp.next;
  }
  let res = newNode(NodeKind.Contract, c.line, c.col);
  res.op = c.op;
  res.intVal = c.intVal;
  res.left = cloned;
  return res;
}

function countParams(p: AstNode?): i32 {
  let n = 0;
  let cur = p;
  while (cur != null) {
    n += 1;
    cur = cur.next;
  }
  return n;
}

function rewriteReturnsForEnsures(stmt: AstNode?, ensHead: AstNode): void {
  if (stmt == null) return;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Return) {
    let retExpr = stmt.left;
    let ln = stmt.line;
    let cl = stmt.col;
    stmt.kind = NodeKind.Block;
    stmt.left = null;
    stmt.right = null;
    stmt.extra = null;
    stmt.firstChild = null;
    if (retExpr != null) {
      let resLet = makeLet("result" as usize, 6, retExpr, ln, cl);
      appendChild(stmt, resLet);
      let ec: AstNode? = ensHead;
      while (ec != null) {
        let guard = makeContractGuardFromNode(ec);
        if (guard != null) appendChild(stmt, guard);
        ec = ec.next;
      }
      let newRet = newNode(NodeKind.Return, ln, cl);
      newRet.left = makeIdent("result" as usize, 6, ln, cl);
      appendChild(stmt, newRet);
    } else {
      let ec: AstNode? = ensHead;
      while (ec != null) {
        let guard = makeContractGuardFromNode(ec);
        if (guard != null) appendChild(stmt, guard);
        ec = ec.next;
      }
      let newRet = newNode(NodeKind.Return, ln, cl);
      appendChild(stmt, newRet);
    }
    return;
  }
  if (k == NodeKind.Block) {
    let c = stmt.firstChild;
    while (c != null) {
      rewriteReturnsForEnsures(c, ensHead);
      c = c.next;
    }
    return;
  }
  if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
    rewriteReturnsForEnsures(stmt.right, ensHead);
    rewriteReturnsForEnsures(stmt.extra, ensHead);
    return;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn || k == NodeKind.With) {
    rewriteReturnsForEnsures(stmt.right, ensHead);
    return;
  }
  if (k == NodeKind.For) {
    rewriteReturnsForEnsures(stmt.firstChild, ensHead);
    return;
  }
  if (k == NodeKind.Match) {
    let arm = stmt.firstChild;
    while (arm != null) {
      rewriteReturnsForEnsures(arm.right, ensHead);
      arm = arm.next;
    }
    return;
  }
  if (k == NodeKind.Try) {
    rewriteReturnsForEnsures(stmt.left, ensHead);
    rewriteReturnsForEnsures(stmt.right, ensHead);
    return;
  }
  if (k == NodeKind.Defer) {
    rewriteReturnsForEnsures(stmt.left, ensHead);
    rewriteReturnsForEnsures(stmt.right, ensHead);
    return;
  }
}

export extend Elaborator {
  lowerFnContracts(fn: AstNode): void {
    let body = fn.right;
    if (body == null) return;
    let keepHead: AstNode? = null;
    let keepTail: AstNode? = null;
    let reqBox = new ContractListBox();
    let ensBox = new ContractListBox();

    let cur: AstNode? = fn.typeNode;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      if (cur.kind == NodeKind.Contract) {
        if (cur.op == CONTRACT_REQUIRE) {
          reqBox.push(cur);
        } else if (cur.op == CONTRACT_ENSURE) {
          ensBox.push(cur);
        }
      } else {
        if (keepTail == null) keepHead = cur;
        else keepTail.next = cur;
        keepTail = cur;
      }
      cur = nxt;
    }
    fn.typeNode = keepHead;

    // Collect in-body `require` / `ensure` / `invariant` / `decreases`
    extractInBodyContracts(body, ensBox);

    if (reqBox.head == null && ensBox.head == null) return;

    let entryBlk = newNode(NodeKind.Block, fn.line, fn.col);
    let rc: AstNode? = reqBox.head;
    while (rc != null) {
      let guard = makeContractGuardFromNode(rc);
      if (guard != null) appendChild(entryBlk, guard);
      rc = rc.next;
    }
    if (ensBox.head != null) {
      let isVoidFn = (fn.extra != null && isElabVoidTypeNode(fn.extra)) || (fn.extra == null && !this.blockHasReturn(body));
      let ec: AstNode? = ensBox.head;
      while (ec != null) {
        rewriteOldCalls(this, ec.left, entryBlk);
        ec = ec.next;
      }
      let ensH = ensBox.head;
      if (ensH != null) {
        rewriteReturnsForEnsures(body, ensH);
      }
      if (isVoidFn) {
        let ec2: AstNode? = ensBox.head;
        while (ec2 != null) {
          let guard = makeContractGuardFromNode(ec2);
          if (guard != null) appendChild(body, guard);
          ec2 = ec2.next;
        }
      }
    }
    let eFirst = entryBlk.firstChild;
    if (eFirst != null) {
      let eLast: AstNode = eFirst;
      while (true) {
        let en = eLast.next;
        if (en == null) break;
        eLast = en;
      }
      eLast.next = body.firstChild;
      body.firstChild = eFirst;
    }
  }

  lowerStmtComptimeIf(node: AstNode): void {
    let condVal = evalComptimeExpr(node.left);
    let chosen = node.right if condVal != 0 else node.extra;
    if (chosen == null) {
      node.kind = NodeKind.ExprStmt;
      node.left = null;
      node.right = null;
      node.extra = null;
      node.firstChild = null;
      return;
    }
    this.lowerStmtNode(chosen);
    node.kind = chosen.kind;
    node.op = chosen.op;
    node.intVal = chosen.intVal;
    node.intVal64 = chosen.intVal64;
    node.namePtr = chosen.namePtr;
    node.nameLen = chosen.nameLen;
    node.typeNode = chosen.typeNode;
    node.left = chosen.left;
    node.right = chosen.right;
    node.extra = chosen.extra;
    node.firstChild = chosen.firstChild;
    node.extPtr = chosen.extPtr;
    node.extLen = chosen.extLen;
  }

  lowerStmtWith(node: AstNode): void {
    let tmpName = makeTempName('w', 'i', this.withTempCounter); // "_wiN"
    this.withTempCounter += 1;

    let ln = makeLetView(tmpName, node.left, node.line, node.col);

    // defer _wiN.exit();
    let idRecv = makeIdentView(tmpName, node.line, node.col);
    let mem = newNode(NodeKind.Member, node.line, node.col);
    mem.left = idRecv;
    mem.namePtr = "exit" as usize; // "exit"
    mem.nameLen = 4;
    let callNode = newNode(NodeKind.Call, node.line, node.col);
    callNode.left = mem;
    let exStmt = newNode(NodeKind.ExprStmt, node.line, node.col);
    exStmt.left = callNode;
    let defNode = newNode(NodeKind.Defer, node.line, node.col);
    defNode.left = exStmt;

    let body = node.right;
    let savedLoc = this.localHead;
    this.recordElabLocal(tmpName, null, ln.right);
    if (body != null) this.lowerStmtNode(body);
    this.releaseElabLocalsTo(savedLoc);

    node.kind = NodeKind.Block;
    node.left = null;
    node.right = null;
    node.firstChild = null;
    let lr = ln.right;
    if (lr != null) this.lowerExprInStmt(lr, node);
    appendChild(node, ln);
    appendChild(node, defNode);
    if (body != null) appendChild(node, body);
  }

  isRegisteredEnumName(name: String): bool {
    let evCur = this.firstEnumVar;
    while (evCur != null) {
      if (evCur.enumNameLen == name.len && bytesSliceEqual(evCur.enumNamePtr, evCur.enumNameLen, name.data as usize, name.len)) {
        return true;
      }
      evCur = evCur.next;
    }
    return false;
  }

  unwrapUnionTypeNode(ty: AstNode?): AstNode? {
    if (ty == null || ty.kind != NodeKind.TypeNamed) return null;
    if (ty.hasName(String.fromCString("__union" as usize))) return ty;
    if (ty.hasName(String.fromCString("opt" as usize))) {
      let fc = ty.firstChild;
      if (fc != null && fc.kind == NodeKind.TypeNamed && fc.hasName(String.fromCString("__union" as usize))) {
        return fc;
      }
    }
    return null;
  }

  isNullableUnionTypeNodeElab(ty: AstNode?): bool {
    if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
    if (!ty.hasName(String.fromCString("opt" as usize))) return false;
    let fc = ty.firstChild;
    return fc != null && fc.kind == NodeKind.TypeNamed && fc.hasName(String.fromCString("__union" as usize));
  }

  findUnionMemberType(scrTy: AstNode?, memName: String): AstNode? {
    let uTy = this.unwrapUnionTypeNode(scrTy);
    if (uTy == null || memName.len == 0) return null;
    let m = uTy.firstChild;
    while (m != null) {
      if (m.kind == NodeKind.TypeNamed && m.hasName(memName)) {
        return m;
      }
      m = m.next;
    }
    return null;
  }

  isRichPatternAtom(pat: AstNode): bool {
    if (pat.op == 4 || pat.op == 5 || pat.op == 6 || pat.op == 7) return true;
    if (pat.extPtr != 0 && pat.extLen > 0) return true;
    return false;
  }

  isPatternIrrefutable(pat: AstNode, scrTy: AstNode?, scrRaw: AstNode?, scrutEnum: String, isTopLevel: bool): bool {
    if (pat.op == 2) return true;
    if (pat.op == 3) {
      let alt = pat.firstChild;
      while (alt != null) {
        if (this.isPatternIrrefutable(alt, scrTy, scrRaw, scrutEnum, isTopLevel)) return true;
        alt = alt.next;
      }
      return false;
    }
    if (pat.op == 6) {
      let ch = pat.firstChild;
      let fixedCount = 0;
      let hasRest = false;
      while (ch != null) {
        if (ch.kind == NodeKind.Ident && (ch.op == 1 || ch.op == 2)) hasRest = true;
        else fixedCount += 1;
        ch = ch.next;
      }
      return fixedCount == 0 && hasRest;
    }
    if (pat.op == 7) {
      let ch = pat.firstChild;
      let idx = 0;
      while (ch != null) {
        let fTy = this.resolveTupleElemType(scrTy, scrRaw, idx);
        if (!this.isPatternIrrefutable(ch, fTy, null, String.new(0, 0), false)) return false;
        idx += 1;
        ch = ch.next;
      }
      return true;
    }
    if (pat.op == 0 && !isTopLevel && pat.typeNode == null) {
      let ev = this.resolvePatternEnumForType(pat, scrTy, scrutEnum, false);
      if (ev == null) return true;
    }
    return false;
  }

  orArmNeedsRichPerAlt(arm: AstNode): bool {
    if (this.orArmHasBindings(arm)) return true;
    let alt = arm.firstChild;
    while (alt != null) {
      if (alt.op == 6 || alt.op == 7 || (alt.extPtr != 0 && alt.extLen > 0)) return true;
      alt = alt.next;
    }
    return false;
  }

  resolveSliceElemType(scrTy: AstNode?): AstNode? {
    if (scrTy == null || scrTy.kind != NodeKind.TypeNamed) return null;
    if (
      scrTy.hasName(String.fromCString("Slice" as usize)) ||
      scrTy.hasName(String.fromCString("Vector" as usize)) ||
      scrTy.hasName(String.fromCString("ptr" as usize)) ||
      scrTy.hasName(String.fromCString("__array" as usize))
    ) {
      return scrTy.firstChild;
    }
    if (scrTy.hasName(String.fromCString("String" as usize))) {
      return makeType("u8" as usize, 2, scrTy.line, scrTy.col);
    }
    return null;
  }

  resolveTupleElemType(scrTy: AstNode?, scrRaw: AstNode?, idx: i32): AstNode? {
    if (scrTy != null && scrTy.kind == NodeKind.TypeNamed && isTupStructName(scrTy.nameView())) {
      let decl = findTypeDeclByName(this.prog, scrTy.nameView());
      if (decl != null) {
        let f = decl.firstChild;
        let fi = 0;
        while (f != null) {
          if (f.kind == NodeKind.Field) {
            if (fi == idx) return f.typeNode;
            fi += 1;
          }
          f = f.next;
        }
      }
    }
    if (scrRaw != null && scrRaw.kind == NodeKind.ArrayLit && scrRaw.op == 1) {
      let c = scrRaw.firstChild;
      let ci = 0;
      while (c != null) {
        if (ci == idx) {
          let inf = this.inferTypeNodeFromExpr(c);
          if (inf != null) return inf;
          return this.inferElabTupleElemType(c, c.line, c.col);
        }
        ci += 1;
        c = c.next;
      }
    }
    return null;
  }

  resolveTupleArity(scrTy: AstNode?, scrRaw: AstNode?): i32 {
    if (scrTy != null && scrTy.kind == NodeKind.TypeNamed && isTupStructName(scrTy.nameView())) {
      let decl = findTypeDeclByName(this.prog, scrTy.nameView());
      if (decl != null) {
        let f = decl.firstChild;
        let fi = 0;
        while (f != null) {
          if (f.kind == NodeKind.Field) fi += 1;
          f = f.next;
        }
        return fi;
      }
    }
    if (scrRaw != null && scrRaw.kind == NodeKind.ArrayLit && scrRaw.op == 1) {
      let c = scrRaw.firstChild;
      let ci = 0;
      while (c != null) {
        ci += 1;
        c = c.next;
      }
      return ci;
    }
    return 0;
  }

  resolvePatternEnumForType(pat: AstNode, elemTy: AstNode?, scrutEnum: String, isTopLevel: bool): EnumVariantInfo? {
    if (pat.op != 0 || pat.nameLen == 0) return null;
    if (pat.typeNode != null) {
      let elemEnum = elemTy.nameView() if (elemTy != null && elemTy.kind == NodeKind.TypeNamed && elemTy.firstChild == null && this.isRegisteredEnumName(elemTy.nameView())) else scrutEnum;
      return this.resolvePatternEnumVar(pat, elemEnum);
    }
    if (elemTy != null && elemTy.kind == NodeKind.TypeNamed && elemTy.firstChild == null) {
      let ev = this.findEnumVarForEnum(elemTy.nameView(), pat.nameView());
      if (ev != null) return ev;
    }
    if (isTopLevel && scrutEnum.len > 0) {
      return this.resolvePatternEnumVar(pat, scrutEnum);
    }
    if (isTopLevel) {
      return this.findEnumVar(pat.nameView());
    }
    return null;
  }

  buildTupleFieldAccess(scrExpr: AstNode, idx: i32, line: i32, col: i32): AstNode {
    let fName = makeTupFieldName(idx);
    let mem = newNode(NodeKind.Member, line, col);
    mem.left = cloneAstTree(scrExpr, 0);
    mem.namePtr = fName.data as usize;
    mem.nameLen = fName.len as i32;
    return mem;
  }

  buildSliceElemAccess(scrExpr: AstNode, idx: i32, line: i32, col: i32): AstNode {
    let idxN = newNode(NodeKind.Index, line, col);
    idxN.left = cloneAstTree(scrExpr, 0);
    idxN.right = makeInt(idx, line, col);
    return idxN;
  }

  buildSliceRestTypeNode(scrTy: AstNode?, line: i32, col: i32): AstNode? {
    if (scrTy != null && scrTy.kind == NodeKind.TypeNamed) {
      if (scrTy.hasName(String.fromCString("String" as usize))) {
        return makeType("String" as usize, 6, line, col);
      }
      if (scrTy.hasName(String.fromCString("Slice" as usize)) || scrTy.hasName(String.fromCString("Vector" as usize))) {
        let fc = scrTy.firstChild;
        let sl = makeType("Slice" as usize, 5, line, col);
        if (fc != null) appendChild(sl, cloneAstTree(fc, 0));
        else appendChild(sl, makeElabI32Type(line, col));
        return sl;
      }
    }
    return null;
  }

  buildSliceRestExpr(scrExpr: AstNode, scrTy: AstNode?, k: i32, line: i32, col: i32): AstNode {
    let isStrView = scrTy != null && scrTy.kind == NodeKind.TypeNamed && scrTy.hasName(String.fromCString("String" as usize));
    let elemTy: AstNode? = null;
    if (!isStrView) {
      let et = this.resolveSliceElemType(scrTy);
      elemTy = cloneAstTree(et, 0) if et != null else makeElabI32Type(line, col);
    }

    let dataMem = newNode(NodeKind.Member, line, col);
    dataMem.left = cloneAstTree(scrExpr, 0);
    dataMem.namePtr = "data" as usize;
    dataMem.nameLen = 4;

    let idxN = newNode(NodeKind.Index, line, col);
    idxN.left = dataMem;
    idxN.right = makeInt(k, line, col);

    let addrN = newNode(NodeKind.Unary, line, col);
    addrN.op = TK_AMP;
    addrN.left = idxN;

    let pData = newNode(NodeKind.Prop, line, col);
    pData.namePtr = "data" as usize;
    pData.nameLen = 4;
    pData.right = addrN;

    let lenMem = newNode(NodeKind.Member, line, col);
    lenMem.left = cloneAstTree(scrExpr, 0);
    lenMem.namePtr = "len" as usize;
    lenMem.nameLen = 3;

    let pLen = newNode(NodeKind.Prop, line, col);
    pLen.namePtr = "len" as usize;
    pLen.nameLen = 3;
    pLen.right = makeElabBin(TK_MINUS, lenMem, makeInt(k, line, col), line, col);

    let rec = newNode(NodeKind.RecordLit, line, col);
    rec.left = makeIdent("String" as usize, 6, line, col) if isStrView else makeIdent("Slice" as usize, 5, line, col);
    rec.extra = null if isStrView else elemTy;
    appendChild(rec, pData);
    appendChild(rec, pLen);
    return rec;
  }

  andPatternCond(cur: AstNode?, next: AstNode?, line: i32, col: i32): AstNode? {
    if (cur == null) return next;
    if (next == null) return cur;
    return makeElabBin(TK_ANDAND, cur, next, line, col);
  }

  buildRichPatternCond(pat: AstNode, scrExpr: AstNode, scrTy: AstNode?, scrRaw: AstNode?, scrutEnum: String, isTopLevel: bool): AstNode? {
    let line = pat.line;
    let col = pat.col;
    if (pat.op == 2) return null;
    if (pat.op == 4 || pat.op == 5) {
      let pl = pat.left;
      let pr = pl.right if pl != null else null;
      let loVal = pl.intVal if pl != null else 0;
      let hiVal = pr.intVal if pr != null else 0;
      let geN = makeElabBin(TK_GTE, cloneAstTree(scrExpr, 0), makeInt(loVal, line, col), line, col);
      let hiOp = TK_LTE if pat.op == 4 else TK_LT;
      let hiN = makeElabBin(hiOp, cloneAstTree(scrExpr, 0), makeInt(hiVal, line, col), line, col);
      return makeElabBin(TK_ANDAND, geN, hiN, line, col);
    }
    if (pat.op == 6) {
      let fixedCount = 0;
      let hasRest = false;
      let ch = pat.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.Ident && (ch.op == 1 || ch.op == 2)) hasRest = true;
        else fixedCount += 1;
        ch = ch.next;
      }
      let lenMem = newNode(NodeKind.Member, line, col);
      lenMem.left = cloneAstTree(scrExpr, 0);
      lenMem.namePtr = "len" as usize;
      lenMem.nameLen = 3;
      let cond: AstNode? = makeElabBin(TK_GTE if hasRest else TK_EQEQ, lenMem, makeInt(fixedCount, line, col), line, col);
      let elemTy = this.resolveSliceElemType(scrTy);
      ch = pat.firstChild;
      let ei = 0;
      while (ch != null) {
        if (!(ch.kind == NodeKind.Ident && (ch.op == 1 || ch.op == 2))) {
          let elemExpr = this.buildSliceElemAccess(scrExpr, ei, ch.line, ch.col);
          let subCond = this.buildRichPatternCond(ch, elemExpr, elemTy, null, String.new(0, 0), false);
          cond = this.andPatternCond(cond, subCond, ch.line, ch.col);
          ei += 1;
        }
        ch = ch.next;
      }
      return cond;
    }
    if (pat.op == 7) {
      let cond: AstNode? = null;
      let ch = pat.firstChild;
      let ti = 0;
      while (ch != null) {
        let fieldExpr = this.buildTupleFieldAccess(scrExpr, ti, ch.line, ch.col);
        let fieldTy = this.resolveTupleElemType(scrTy, scrRaw if isTopLevel else null, ti);
        let subCond = this.buildRichPatternCond(ch, fieldExpr, fieldTy, null, String.new(0, 0), false);
        cond = this.andPatternCond(cond, subCond, ch.line, ch.col);
        ti += 1;
        ch = ch.next;
      }
      return cond;
    }
    if (pat.op == 3) {
      let orCond: AstNode? = null;
      let alt = pat.firstChild;
      while (alt != null) {
        let altCond = this.buildRichPatternCond(alt, scrExpr, scrTy, scrRaw, scrutEnum, isTopLevel);
        if (altCond == null) return null;
        if (orCond == null) orCond = altCond;
        else orCond = makeElabBin(TK_OROR, orCond, altCond, alt.line, alt.col);
        alt = alt.next;
      }
      return orCond;
    }
    if (pat.op == 1) {
      return makeElabBin(TK_EQEQ, cloneAstTree(scrExpr, 0), makeInt(pat.intVal, line, col), line, col);
    }
    if (pat.op == 0) {
      if (isTopLevel && this.unwrapUnionTypeNode(scrTy) != null) {
        if (pat.hasName(String.fromCString("null" as usize))) {
          return makeElabBin(TK_EQEQ, cloneAstTree(scrExpr, 0), newNode(NodeKind.Null, line, col), line, col);
        }
        let memTy = this.findUnionMemberType(scrTy, pat.nameView());
        if (memTy != null) {
          let isN = newNode(NodeKind.Is, line, col);
          isN.left = cloneAstTree(scrExpr, 0);
          isN.typeNode = cloneAstTree(memTy, 0);
          return isN;
        }
      }
      let ev = this.resolvePatternEnumForType(pat, scrTy, scrutEnum, isTopLevel);
      if (ev != null) {
        if (ev.isTaggedEnum != 0) {
          let memTag = newNode(NodeKind.Member, line, col);
          memTag.left = cloneAstTree(scrExpr, 0);
          memTag.namePtr = "tag" as usize;
          memTag.nameLen = 3;
          return makeElabBin(TK_EQEQ, memTag, makeInt(ev.tag, line, col), line, col);
        }
        return makeElabBin(TK_EQEQ, cloneAstTree(scrExpr, 0), makeInt(ev.tag, line, col), line, col);
      }
      if (!isTopLevel) return null;
      return makeElabBin(TK_EQEQ, cloneAstTree(scrExpr, 0), makeIdent(pat.namePtr, pat.nameLen, line, col), line, col);
    }
    return makeElabBin(TK_EQEQ, cloneAstTree(scrExpr, 0), makeIdent(pat.namePtr, pat.nameLen, line, col), line, col);
  }

  emitRichPatternBinds(
    pat: AstNode,
    scrExpr: AstNode,
    scrTy: AstNode?,
    scrRaw: AstNode?,
    scrutEnum: String,
    isTopLevel: bool,
    targetBlk: AstNode?,
    recordOnly: bool
  ): bool {
    let emitted = false;
    let line = pat.line;
    let col = pat.col;

    // `@` sub-pattern binding: `name @ <inner>`
    if (pat.extPtr != 0 && pat.extLen > 0) {
      unsafe { if (!(pat.extLen == 1 && ((pat.extPtr as u8*)[0] as i32) == '_')) {
        let bv = pat.extView();
        if (recordOnly) {
          this.recordElabLocal(bv, scrTy, null);
        } else if (targetBlk != null) {
          let bLet = makeElabLetView(bv, cloneAstTree(scrTy, 0) if scrTy != null else null, cloneAstTree(scrExpr, 0), line, col);
          appendChild(targetBlk, bLet);
        }
        emitted = true;
      } }
    }

    if (pat.op == 6) {
      let elemTy = this.resolveSliceElemType(scrTy);
      let ch = pat.firstChild;
      let fixedIdx = 0;
      while (ch != null) {
        if (ch.kind == NodeKind.Ident && ch.op == 1) {
          unsafe { if (ch.nameLen > 0 && !(ch.nameLen == 1 && ((ch.namePtr as u8*)[0] as i32) == '_')) {
            let restTy = this.buildSliceRestTypeNode(scrTy, ch.line, ch.col);
            if (recordOnly) {
              this.recordElabLocal(ch.nameView(), restTy, null);
            } else if (targetBlk != null) {
              let restExpr = this.buildSliceRestExpr(scrExpr, scrTy, fixedIdx, ch.line, ch.col);
              let rLet = makeElabLetView(ch.nameView(), restTy, restExpr, ch.line, ch.col);
              appendChild(targetBlk, rLet);
            }
            emitted = true;
          } }
        } else if (ch.kind == NodeKind.Ident && ch.op == 2) {
          // anonymous rest `...`
        } else {
          let elemExpr = this.buildSliceElemAccess(scrExpr, fixedIdx, ch.line, ch.col);
          if (this.emitRichPatternBinds(ch, elemExpr, elemTy, null, String.new(0, 0), false, targetBlk, recordOnly)) {
            emitted = true;
          }
          fixedIdx += 1;
        }
        ch = ch.next;
      }
      return emitted;
    }

    if (pat.op == 7) {
      let ch = pat.firstChild;
      let ti = 0;
      while (ch != null) {
        let fieldExpr = this.buildTupleFieldAccess(scrExpr, ti, ch.line, ch.col);
        let fieldTy = this.resolveTupleElemType(scrTy, scrRaw if isTopLevel else null, ti);
        if (this.emitRichPatternBinds(ch, fieldExpr, fieldTy, null, String.new(0, 0), false, targetBlk, recordOnly)) {
          emitted = true;
        }
        ti += 1;
        ch = ch.next;
      }
      return emitted;
    }

    if (pat.op == 0) {
      if (isTopLevel && this.unwrapUnionTypeNode(scrTy) != null) {
        let memTy = this.findUnionMemberType(scrTy, pat.nameView());
        if (memTy != null && pat.firstChild != null) {
          let arg = pat.firstChild;
          unsafe { if (arg != null && arg.kind == NodeKind.Ident && arg.nameLen > 0 && !(arg.nameLen == 1 && ((arg.namePtr as u8*)[0] as i32) == '_')) {
            if (recordOnly) {
              this.recordElabLocal(arg.nameView(), memTy, null);
            } else if (targetBlk != null) {
              let uLet = makeElabLetView(arg.nameView(), cloneAstTree(memTy, 0), cloneAstTree(scrExpr, 0), line, col);
              appendChild(targetBlk, uLet);
            }
            emitted = true;
          } }
        }
        return emitted;
      }
      let ev = this.resolvePatternEnumForType(pat, scrTy, scrutEnum, isTopLevel);
      if (ev != null && ev.isTaggedEnum != 0 && pat.firstChild != null) {
        let b: AstNode? = pat.firstChild;
        let f: AstNode? = ev.payloadFields;
        let idx = 0;
        while (b != null) {
          unsafe { if (b.kind == NodeKind.Ident && !(b.nameLen == 1 && ((b.namePtr as u8*)[0] as i32) == '_')) {
            if (recordOnly) {
              let fTy = f.typeNode if f != null else null;
              this.recordElabLocal(b.nameView(), fTy, null);
            } else if (targetBlk != null) {
              let buf = alloc(16) as u8*;
              buf[0] = '_' as u8;
              buf[1] = 'v' as u8;
              let pos = 2;
              if (ev.tag >= 10) {
                buf[pos] = ('0' + (ev.tag / 10)) as u8;
                pos += 1;
              }
              buf[pos] = ('0' + (ev.tag % 10)) as u8;
              pos += 1;
              buf[pos] = '_' as u8;
              pos += 1;
              if (idx >= 10) {
                buf[pos] = ('0' + (idx / 10)) as u8;
                pos += 1;
              }
              buf[pos] = ('0' + (idx % 10)) as u8;
              pos += 1;
              buf[pos] = 0u8;
              let memVal = newNode(NodeKind.Member, line, col);
              memVal.left = cloneAstTree(scrExpr, 0);
              memVal.namePtr = buf as usize;
              memVal.nameLen = pos;
              appendChild(targetBlk, makeLet(b.namePtr, b.nameLen, memVal, line, col));
            }
            emitted = true;
          } }
          idx += 1;
          b = b.next;
          if (f != null) f = f.next;
        }
        return emitted;
      }
      unsafe { if (ev == null && !isTopLevel && pat.typeNode == null && pat.nameLen > 0 && !(pat.nameLen == 1 && ((pat.namePtr as u8*)[0] as i32) == '_')) {
        if (recordOnly) {
          this.recordElabLocal(pat.nameView(), scrTy, null);
        } else if (targetBlk != null) {
          let iLet = makeElabLetView(pat.nameView(), cloneAstTree(scrTy, 0) if scrTy != null else null, cloneAstTree(scrExpr, 0), line, col);
          appendChild(targetBlk, iLet);
        }
        emitted = true;
      } }
    }
    return emitted;
  }

  patternCoversUnionMember(pat: AstNode, memName: String): bool {
    if (pat.op == 2) return true;
    if (pat.op == 3) {
      let alt = pat.firstChild;
      while (alt != null) {
        if (this.patternCoversUnionMember(alt, memName)) return true;
        alt = alt.next;
      }
      return false;
    }
    if (pat.op == 0 && pat.hasName(memName)) return true;
    return false;
  }

  checkMatchExhaustiveUnion(node: AstNode, scrTy: AstNode?, hasDefault: bool): void {
    if (hasDefault) return;
    let uTy = this.unwrapUnionTypeNode(scrTy);
    if (uTy == null) return;
    let m = uTy.firstChild;
    while (m != null) {
      if (m.kind == NodeKind.TypeNamed) {
        let covered = false;
        let ca = node.firstChild;
        while (ca != null) {
          if (ca.extra == null && this.patternCoversUnionMember(ca, m.nameView())) {
            covered = true;
            break;
          }
          ca = ca.next;
        }
        if (!covered) {
          diagErrorAt(String.new(0, 0), node.line, node.col, String.fromCString("non-exhaustive switch on union: missing variant" as usize));
          if (getCheckerExitOnError()) exit(1);
          return;
        }
      }
      m = m.next;
    }
    if (this.isNullableUnionTypeNodeElab(scrTy)) {
      let nullCovered = false;
      let nullView = String.fromCString("null" as usize);
      let ca = node.firstChild;
      while (ca != null) {
        if (ca.extra == null && this.patternCoversUnionMember(ca, nullView)) {
          nullCovered = true;
          break;
        }
        ca = ca.next;
      }
      if (!nullCovered) {
        diagErrorAt(String.new(0, 0), node.line, node.col, String.fromCString("non-exhaustive switch on union: missing null case" as usize));
        if (getCheckerExitOnError()) exit(1);
        return;
      }
    }
  }

  patternCoversFiniteVal(pat: AstNode, domKind: i32, enumName: String, val: i32): bool {
    if (pat.op == 2) return true;
    if (pat.op == 3) {
      let alt = pat.firstChild;
      while (alt != null) {
        if (this.patternCoversFiniteVal(alt, domKind, enumName, val)) return true;
        alt = alt.next;
      }
      return false;
    }
    if (pat.op == 1) return pat.intVal == val;
    if (pat.op == 4) {
      let pl = pat.left;
      let pr = pl.right if pl != null else null;
      let loVal = pl.intVal if pl != null else 0;
      let hiVal = pr.intVal if pr != null else 0;
      return val >= loVal && val <= hiVal;
    }
    if (pat.op == 5) {
      let pl = pat.left;
      let pr = pl.right if pl != null else null;
      let loVal = pl.intVal if pl != null else 0;
      let hiVal = pr.intVal if pr != null else 0;
      return val >= loVal && val < hiVal;
    }
    if (pat.op == 0) {
      if (domKind == 2) {
        let ev = this.findEnumVarForEnum(enumName, pat.nameView());
        if (ev != null) return ev.tag == val;
        if (pat.typeNode != null) return false;
        return true; // irrefutable binding ident
      }
      if (domKind == 1) {
        if (pat.typeNode != null) return false;
        return true; // irrefutable binding ident
      }
    }
    return false;
  }

  patternCoversTupleCombo(pat: AstNode, arity: i32, domKinds: i32*, enumPtrs: usize*, enumLens: i32*, combo: i32*): bool {
    if (pat.op == 2) return true;
    if (pat.op == 3) {
      let alt = pat.firstChild;
      while (alt != null) {
        if (this.patternCoversTupleCombo(alt, arity, domKinds, enumPtrs, enumLens, combo)) return true;
        alt = alt.next;
      }
      return false;
    }
    if (pat.op != 7) return false;
    let ch = pat.firstChild;
    let i = 0;
    while (ch != null && i < arity) {
      unsafe { let en = String.new(enumPtrs[i], enumLens[i]);
      if (!this.patternCoversFiniteVal(ch, domKinds[i], en, combo[i])) return false; }
      i += 1;
      ch = ch.next;
    }
    return i == arity && ch == null;
  }

  checkMatchExhaustiveTuple(node: AstNode, scrTy: AstNode?, scrRaw: AstNode?, hasDefault: bool): void {
    if (hasDefault) return;
    let arity = this.resolveTupleArity(scrTy, scrRaw);
    if (arity < 2 || arity > 4) return;
    unsafe { let domKinds = alloc((arity * 4) as isize) as i32*;
    let domSizes = alloc((arity * 4) as isize) as i32*;
    let enumPtrs = alloc((arity * 8) as isize) as usize*;
    let enumLens = alloc((arity * 4) as isize) as i32*;
    let domVals = alloc((arity * 8) as isize) as usize*;
    let total = 1;
    for (let i = 0; i < arity; i++) {
      let elemTy = this.resolveTupleElemType(scrTy, scrRaw, i);
      if (elemTy == null || elemTy.kind != NodeKind.TypeNamed || elemTy.firstChild != null) return;
      if (elemTy.hasName(String.fromCString("bool" as usize))) {
        domKinds[i] = 1;
        domSizes[i] = 2;
        enumPtrs[i] = 0;
        enumLens[i] = 0;
        let vb = alloc(8) as i32*;
        vb[0] = 0;
        vb[1] = 1;
        domVals[i] = vb as usize;
        total = total * 2;
      } else if (this.isRegisteredEnumName(elemTy.nameView())) {
        let evName = elemTy.nameView();
        let count = 0;
        let evCur = this.firstEnumVar;
        while (evCur != null) {
          if (evCur.enumNameLen == evName.len && bytesSliceEqual(evCur.enumNamePtr, evCur.enumNameLen, evName.data as usize, evName.len)) {
            count += 1;
          }
          evCur = evCur.next;
        }
        if (count == 0 || count > 64) return;
        let vb = alloc((count * 4) as isize) as i32*;
        let vi = 0;
        evCur = this.firstEnumVar;
        while (evCur != null) {
          if (evCur.enumNameLen == evName.len && bytesSliceEqual(evCur.enumNamePtr, evCur.enumNameLen, evName.data as usize, evName.len)) {
            vb[vi] = evCur.tag;
            vi += 1;
          }
          evCur = evCur.next;
        }
        domKinds[i] = 2;
        domSizes[i] = count;
        enumPtrs[i] = evName.data as usize;
        enumLens[i] = evName.len;
        domVals[i] = vb as usize;
        total = total * count;
      } else {
        return;
      }
      if (total > 256) return;
    }

    let idxs = alloc((arity * 4) as isize) as i32*;
    let combo = alloc((arity * 4) as isize) as i32*;
    for (let i = 0; i < arity; i++) idxs[i] = 0;
    for (let c = 0; c < total; c++) {
      for (let i = 0; i < arity; i++) {
        let vb = domVals[i] as i32*;
        combo[i] = vb[idxs[i]];
      }
      let covered = false;
      let ca = node.firstChild;
      while (ca != null) {
        if (ca.extra == null && this.patternCoversTupleCombo(ca, arity, domKinds, enumPtrs, enumLens, combo)) {
          covered = true;
          break;
        }
        ca = ca.next;
      }
      if (!covered) {
        diagErrorAt(String.new(0, 0), node.line, node.col, String.fromCString("non-exhaustive switch on tuple: missing case" as usize));
        if (getCheckerExitOnError()) exit(1);
        return;
      }
      let pos = arity - 1;
      while (pos >= 0) {
        idxs[pos] = idxs[pos] + 1;
        if (idxs[pos] < domSizes[pos]) break;
        idxs[pos] = 0;
        pos -= 1;
      }
    } }
  }

  lowerStmtMatch(node: AstNode): void {
    let scrutEnum = this.inferScrutineeEnumName(node.left);
    if (this.shouldDeferGenericMatch(node, scrutEnum)) {
      return;
    }

    let scrRaw = node.left;
    let scrTy = this.inferTypeNodeFromExpr(scrRaw);
    let isUnionScrut = this.unwrapUnionTypeNode(scrTy) != null;
    let scrName = makeTempName('m', 'a', this.matchTempCounter); // "_maN"
    this.matchTempCounter += 1;
    let scrIdent = makeIdentView(scrRaw.nameView(), node.line, node.col) if (isUnionScrut && scrRaw != null && scrRaw.kind == NodeKind.Ident) else makeIdentView(scrName, node.line, node.col);

    let ln = makeLetView(scrName, node.left, node.line, node.col);
    if (scrTy != null && (isUnionScrut || scrTy.hasName(String.fromCString("Slice" as usize)) || isTupStructName(scrTy.nameView()))) {
      ln.typeNode = cloneAstTree(scrTy, 0);
    }

    let rootIf: AstNode? = null;
    let lastIf: AstNode? = null;
    let defaultBody: AstNode? = null;
    let hasDefault = false;
    let matchedEnumPtr: usize = 0;
    let matchedEnumLen = 0;
    let arm = node.firstChild;
    while (arm != null) {
      let nextArm = arm.next;
      let ae = arm.extra;
      let ar = arm.right;
      if (arm.op == 3 && this.orArmNeedsRichPerAlt(arm)) {
        let alt = arm.firstChild;
        while (alt != null) {
          let isAltRich = this.isRichPatternAtom(alt) || isUnionScrut;
          let altEv = this.resolvePatternEnumVar(alt, scrutEnum) if (!isUnionScrut && alt.op == 0) else null;
          if (altEv != null) {
            matchedEnumPtr = altEv.enumNamePtr;
            matchedEnumLen = altEv.enumNameLen;
          }
          let altBody = cloneAstTree(ar, 0) if (ar != null && alt.next != null) else ar;
          let altGuard = cloneAstTree(ae, 0) if (ae != null && alt.next != null) else ae;
          let savedLocH = this.localHead;
          if (isAltRich) {
            this.emitRichPatternBinds(alt, scrIdent, scrTy, scrRaw, scrutEnum, true, null, true);
          } else if (alt.op == 0) {
            this.recordPatternBindings(alt, altEv);
          }
          let gHoist = newNode(NodeKind.Block, alt.line, alt.col);
          if (altGuard != null) {
            this.lowerExprInStmt(altGuard, gHoist);
          }
          if (altBody != null) this.lowerStmtNode(altBody);
          this.releaseElabLocalsTo(savedLocH);

          let armBlk = newNode(NodeKind.Block, alt.line, alt.col);
          let cmpNodeOpt: AstNode? = this.buildRichPatternCond(alt, scrIdent, scrTy, scrRaw, scrutEnum, true) if isAltRich else this.buildPatternAtomCond(alt, altEv, scrName);
          if (isAltRich) {
            this.emitRichPatternBinds(alt, scrIdent, scrTy, scrRaw, scrutEnum, true, armBlk, false);
          } else if (alt.op == 0) {
            this.emitPatternBindingLets(alt, altEv, scrName, armBlk, alt.line, alt.col);
          }
          if (altBody != null) {
            altBody.next = null;
            appendChild(armBlk, altBody);
          }
          if (cmpNodeOpt == null && altGuard == null) {
            if (defaultBody == null) {
              defaultBody = armBlk;
              hasDefault = true;
            }
          } else {
            let cmpNode: AstNode = cmpNodeOpt if cmpNodeOpt != null else makeInt(1, alt.line, alt.col);
            if (altGuard != null) {
              let gBlk = newNode(NodeKind.Block, alt.line, alt.col);
              let gHasBind = false;
              if (isAltRich) {
                gHasBind = this.emitRichPatternBinds(alt, scrIdent, scrTy, scrRaw, scrutEnum, true, gBlk, false);
              } else if (alt.op == 0) {
                gHasBind = this.emitPatternBindingLets(alt, altEv, scrName, gBlk, alt.line, alt.col);
              }
              let gExpr: AstNode = altGuard;
              if (gHoist.firstChild != null || gHasBind) {
                let hc = gHoist.firstChild;
                while (hc != null) {
                  let nxtH = hc.next;
                  hc.next = null;
                  appendChild(gBlk, hc);
                  hc = nxtH;
                }
                altGuard.next = null;
                appendChild(gBlk, altGuard);
                gExpr = gBlk;
              }
              cmpNode = makeElabBin(TK_ANDAND, cmpNode, gExpr, alt.line, alt.col);
            }
            let ifN = newNode(NodeKind.If, alt.line, alt.col);
            ifN.left = cmpNode;
            ifN.right = armBlk;
            if (lastIf == null) rootIf = ifN;
            else lastIf.extra = ifN;
            lastIf = ifN;
          }
          alt = alt.next;
        }
        arm = nextArm;
        continue;
      }

      let isRich = this.isRichPatternAtom(arm) || isUnionScrut;
      let ev = this.resolvePatternEnumVar(arm, scrutEnum) if (!isUnionScrut && arm.op == 0) else null;
      let savedLocH = this.localHead;
      if (isRich) {
        this.emitRichPatternBinds(arm, scrIdent, scrTy, scrRaw, scrutEnum, true, null, true);
      } else if (arm.op == 0) {
        this.recordPatternBindings(arm, ev);
      }
      let gHoist = newNode(NodeKind.Block, arm.line, arm.col);
      if (ae != null) {
        this.lowerExprInStmt(ae, gHoist);
      }
      if (ar != null) this.lowerStmtNode(ar);
      this.releaseElabLocalsTo(savedLocH);

      if (arm.op == 2 && ae == null && arm.extLen == 0) {
        defaultBody = ar;
        hasDefault = true;
      } else if (arm.op == 2 && ae != null && arm.extLen == 0) {
        let gExpr: AstNode = ae;
        if (gHoist.firstChild != null) {
          appendChild(gHoist, ae);
          gExpr = gHoist;
        }
        let ifN = newNode(NodeKind.If, arm.line, arm.col);
        ifN.left = gExpr;
        ifN.right = ar;
        if (lastIf == null) rootIf = ifN;
        else lastIf.extra = ifN;
        lastIf = ifN;
      } else {
        let armBlk = newNode(NodeKind.Block, arm.line, arm.col);
        let cmpNodeOpt: AstNode? = null;
        if (arm.op == 3) {
          let alt = arm.firstChild;
          while (alt != null) {
            let altIsRich = this.isRichPatternAtom(alt) || isUnionScrut;
            let altEv = this.resolvePatternEnumVar(alt, scrutEnum) if (!isUnionScrut && alt.op == 0) else null;
            if (altEv != null) {
              matchedEnumPtr = altEv.enumNamePtr;
              matchedEnumLen = altEv.enumNameLen;
            }
            let altCond = this.buildRichPatternCond(alt, scrIdent, scrTy, scrRaw, scrutEnum, true) if altIsRich else this.buildPatternAtomCond(alt, altEv, scrName);
            if (altCond != null) {
              if (cmpNodeOpt == null) cmpNodeOpt = altCond;
              else cmpNodeOpt = makeElabBin(TK_OROR, cmpNodeOpt, altCond, alt.line, alt.col);
            }
            alt = alt.next;
          }
          if (cmpNodeOpt == null) cmpNodeOpt = makeInt(0, arm.line, arm.col);
        } else {
          if (ev != null) {
            matchedEnumPtr = ev.enumNamePtr;
            matchedEnumLen = ev.enumNameLen;
          }
          cmpNodeOpt = this.buildRichPatternCond(arm, scrIdent, scrTy, scrRaw, scrutEnum, true) if isRich else this.buildPatternAtomCond(arm, ev, scrName);
          if (isRich) {
            this.emitRichPatternBinds(arm, scrIdent, scrTy, scrRaw, scrutEnum, true, armBlk, false);
          } else if (arm.op == 0) {
            this.emitPatternBindingLets(arm, ev, scrName, armBlk, arm.line, arm.col);
          }
        }
        if (ar != null) appendChild(armBlk, ar);

        if (cmpNodeOpt == null && ae == null) {
          if (this.isPatternIrrefutable(arm, scrTy, scrRaw, scrutEnum, true)) {
            hasDefault = true;
          }
          if (defaultBody == null) defaultBody = armBlk;
        } else {
          if (ae == null && this.isPatternIrrefutable(arm, scrTy, scrRaw, scrutEnum, true)) {
            hasDefault = true;
          }
          let cmpNode: AstNode = cmpNodeOpt if cmpNodeOpt != null else makeInt(1, arm.line, arm.col);
          if (ae != null) {
            let gBlk = newNode(NodeKind.Block, arm.line, arm.col);
            let gHasBind = false;
            if (isRich) {
              gHasBind = this.emitRichPatternBinds(arm, scrIdent, scrTy, scrRaw, scrutEnum, true, gBlk, false);
            } else if (arm.op == 0) {
              gHasBind = this.emitPatternBindingLets(arm, ev, scrName, gBlk, arm.line, arm.col);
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
            cmpNode = makeElabBin(TK_ANDAND, cmpNode, gExpr, arm.line, arm.col);
          }
          let ifN = newNode(NodeKind.If, arm.line, arm.col);
          ifN.left = cmpNode;
          ifN.right = armBlk;
          if (lastIf == null) rootIf = ifN;
          else lastIf.extra = ifN;
          lastIf = ifN;
        }
      }
      arm = nextArm;
    }

    this.checkMatchExhaustive(node, matchedEnumPtr, matchedEnumLen, hasDefault, scrutEnum);
    this.checkMatchExhaustiveUnion(node, scrTy, hasDefault);
    this.checkMatchExhaustiveTuple(node, scrTy, scrRaw, hasDefault);

    if (lastIf != null && defaultBody != null) {
      lastIf.extra = defaultBody;
    }
    node.kind = NodeKind.Block;
    node.left = null;
    node.firstChild = null;
    if (!(isUnionScrut && scrRaw != null && scrRaw.kind == NodeKind.Ident)) {
      let lnr = ln.right;
      if (lnr != null) this.lowerExprInStmt(lnr, node);
      appendChild(node, ln);
    }
    if (rootIf != null) appendChild(node, rootIf);
    else if (defaultBody != null) appendChild(node, defaultBody);
  }

  emitForInElemBindings(node: AstNode, bodyBlk: AstNode, elemExpr: AstNode?, elemTy: AstNode?, tid: i32): void {
    if ((node.op == 1 || node.op == 2) && node.firstChild != null) {
      let isStructDestr = node.op == 2;
      let isTupElem = elemTy != null && isTupStructName(elemTy.nameView());
      let isMapEntry = elemTy != null && isHashMapEntryTypeName(elemTy.nameView());
      let feName = makeElabTempName('f', 'e', 'l', tid); // _fel_N
      let feTy: AstNode? = cloneAstSubstIdent(elemTy, 0, 0, 0, 0) if isTupElem else null;
      appendChild(bodyBlk, makeElabLetView(feName, feTy, elemExpr, node.line, node.col));
      let bCur: AstNode? = node.firstChild;
      let bIdx = 0;
      while (bCur != null) {
        let bNext = bCur.next;
        unsafe { if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && ((bCur.namePtr as u8*)[0] as i32) == '_')) {
          let extExpr: AstNode? = null;
          if (isStructDestr) {
            let mp = newNode(NodeKind.Member, node.line, node.col);
            mp.left = makeIdentView(feName, node.line, node.col);
            mp.namePtr = bCur.extPtr;
            mp.nameLen = bCur.extLen;
            extExpr = mp;
          } else if (isMapEntry) {
            let mp = newNode(NodeKind.Member, node.line, node.col);
            mp.left = makeIdentView(feName, node.line, node.col);
            if (bIdx == 0) {
              mp.namePtr = "key" as usize;
              mp.nameLen = 3;
            } else {
              mp.namePtr = "value" as usize;
              mp.nameLen = 5;
            }
            extExpr = mp;
          } else if (isTupElem) {
            let mp = newNode(NodeKind.Member, node.line, node.col);
            let fName = makeTupFieldName(bIdx);
            mp.left = makeIdentView(feName, node.line, node.col);
            mp.namePtr = fName.data as usize;
            mp.nameLen = fName.len as i32;
            extExpr = mp;
          } else {
            extExpr = makeElabIdx(feName, makeInt(bIdx, node.line, node.col), node.line, node.col);
          }
          appendChild(bodyBlk, makeLet(bCur.namePtr, bCur.nameLen, extExpr, node.line, node.col));
        } }
        bIdx += 1;
        bCur = bNext;
      }
      node.firstChild = null;
      node.op = 0;
    } else {
      appendChild(bodyBlk, makeLet(node.namePtr, node.nameLen, elemExpr, node.line, node.col));
    }
  }

  inferForInIterType(expr: AstNode?): AstNode? {
    if (expr == null) return null;
    let ty = this.inferTypeNodeFromExpr(expr);
    if (ty != null) return ty;
    if (expr.kind == NodeKind.Call) {
      let cal = expr.left;
      if (cal != null && (cal.kind == NodeKind.Member || cal.kind == NodeKind.OptMember)) {
        if (cal.hasName(String.fromCString("asSlice" as usize))) {
          let recvTy = this.inferForInIterType(cal.left);
          if (recvTy != null && recvTy.kind == NodeKind.TypeNamed) {
            let rfc = recvTy.firstChild;
            if (rfc != null) {
              let slTy = makeType("Slice" as usize, 5, expr.line, expr.col);
              appendChild(slTy, cloneAstSubstIdent(rfc, 0, 0, 0, 0));
              return slTy;
            }
            if (
              recvTy.hasName(String.fromCString("ByteBuffer" as usize)) ||
              recvTy.hasName(String.fromCString("String" as usize))
            ) {
              let slTy = makeType("Slice" as usize, 5, expr.line, expr.col);
              appendChild(slTy, makeType("u8" as usize, 2, expr.line, expr.col));
              return slTy;
            }
          }
          return recvTy;
        }
        let recvTy = this.inferForInIterType(cal.left);
        if (recvTy != null && recvTy.kind == NodeKind.TypeNamed) {
          let recvDecl = findTypeDeclByName(this.prog, recvTy.nameView());
          if (recvDecl != null) {
            let mFn = findMethodOnTypeDecl(this.prog, recvDecl, cal.nameView());
            if (mFn != null && mFn.extra != null) {
              return substTypeParamsNode(mFn.extra, recvDecl.left, recvTy.firstChild, 0);
            }
          }
        }
      }
    }
    return null;
  }

  lowerStmtForIn(node: AstNode): void {
    let hoistBlk = newNode(NodeKind.Block, node.line, node.col);
    this.lowerExprInStmt(node.left, hoistBlk);
    let iterNodePre = node.left;
    let iterElemTy: AstNode? = null;
    let iterTyPre: AstNode? = null;
    let iterProtoMode = 0; // 0 = built-in/fast-path, 1 = Iterator (next(): T?), 2 = Iterable (.iter())
    if (iterNodePre != null) {
      if (iterNodePre.kind == NodeKind.Range) {
        iterElemTy = makeType("i32" as usize, 3, node.line, node.col);
      } else if (iterNodePre.kind != NodeKind.ArrayLit) {
        let preTy = this.inferForInIterType(iterNodePre);
        iterTyPre = preTy;
        if (preTy != null && preTy.kind == NodeKind.TypeNamed) {
          let pfc = preTy.firstChild;
          if (
            pfc != null &&
            (preTy.hasName(String.fromCString("Slice" as usize)) ||
              preTy.hasName(String.fromCString("Vector" as usize)) ||
              preTy.hasName(String.fromCString("Deque" as usize)) ||
              preTy.hasName(String.fromCString("HashSet" as usize)) ||
              preTy.hasName(String.fromCString("__array" as usize)))
          ) {
            iterElemTy = cloneAstSubstIdent(pfc, 0, 0, 0, 0);
          } else if (preTy.hasName(String.fromCString("String" as usize))) {
            iterElemTy = makeType("u8" as usize, 2, node.line, node.col);
          } else if (!isFastPathForInTypeName(preTy.nameView())) {
            let preDecl = findTypeDeclByName(this.prog, preTy.nameView());
            if (preDecl != null) {
              let nxFn = findMethodOnTypeDecl(this.prog, preDecl, String.fromCString("next" as usize));
              if (nxFn != null && nxFn.extra != null) {
                let rawNextRet = substTypeParamsNode(nxFn.extra, preDecl.left, preTy.firstChild, 0);
                if (
                  rawNextRet != null &&
                  rawNextRet.kind == NodeKind.TypeNamed &&
                  rawNextRet.firstChild != null &&
                  rawNextRet.hasName(String.fromCString("opt" as usize))
                ) {
                  iterProtoMode = 1;
                  iterElemTy = cloneAstSubstIdent(rawNextRet.firstChild, 0, 0, 0, 0);
                }
              }
              if (iterProtoMode == 0) {
                let itFn = findMethodOnTypeDecl(this.prog, preDecl, String.fromCString("iter" as usize));
                if (itFn != null) {
                  iterProtoMode = 2;
                  if (itFn.extra != null) {
                    let itRetTy = substTypeParamsNode(itFn.extra, preDecl.left, preTy.firstChild, 0);
                    if (itRetTy != null && itRetTy.kind == NodeKind.TypeNamed) {
                      let itDecl = findTypeDeclByName(this.prog, itRetTy.nameView());
                      if (itDecl != null) {
                        let itNxFn = findMethodOnTypeDecl(this.prog, itDecl, String.fromCString("next" as usize));
                        if (itNxFn != null && itNxFn.extra != null) {
                          let rawItNextRet = substTypeParamsNode(itNxFn.extra, itDecl.left, itRetTy.firstChild, 0);
                          if (
                            rawItNextRet != null &&
                            rawItNextRet.kind == NodeKind.TypeNamed &&
                            rawItNextRet.firstChild != null &&
                            rawItNextRet.hasName(String.fromCString("opt" as usize))
                          ) {
                            iterElemTy = cloneAstSubstIdent(rawItNextRet.firstChild, 0, 0, 0, 0);
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
    let savedLoc = this.localHead;
    if ((node.op == 1 || node.op == 2) && node.firstChild != null) {
      let elemDecl: AstNode? = findTypeDeclByName(this.prog, iterElemTy.nameView()) if (iterElemTy != null && iterElemTy.kind == NodeKind.TypeNamed) else null;
      let isStructDestr = node.op == 2;
      let isTupElemPre = iterElemTy != null && isTupStructName(iterElemTy.nameView());
      let isMapEntryPre = iterElemTy != null && isHashMapEntryTypeName(iterElemTy.nameView());
      let bc: AstNode? = node.firstChild;
      let bIdx = 0;
      while (bc != null) {
        let bTy: AstNode? = null;
        if (elemDecl != null) {
          let targetField = bc.extView() if isStructDestr else (
            (String.fromCString("key" as usize) if bIdx == 0 else String.fromCString("value" as usize)) if isMapEntryPre else (
              makeTupFieldName(bIdx) if isTupElemPre else String.new(0, 0)
            )
          );
          if (!targetField.isEmpty()) {
            let fCur = elemDecl.firstChild;
            while (fCur != null) {
              if ((fCur.kind == NodeKind.Field || fCur.kind == NodeKind.Prop) && fCur.hasName(targetField) && fCur.typeNode != null) {
                if (elemDecl.left != null && iterElemTy != null) {
                  bTy = substTypeParamsNode(fCur.typeNode, elemDecl.left, iterElemTy.firstChild, 0);
                } else {
                  bTy = cloneAstSubstIdent(fCur.typeNode, 0, 0, 0, 0);
                }
                break;
              }
              fCur = fCur.next;
            }
          }
        }
        this.recordElabLocal(bc.nameView(), bTy, null);
        bIdx += 1;
        bc = bc.next;
      }
    } else {
      this.recordElabLocal(node.nameView(), iterElemTy, null);
    }
    this.lowerStmtNode(node.right);
    this.releaseElabLocalsTo(savedLoc);
    let iterNode = node.left;
    if (iterNode == null) return;
    if (iterNode.kind == NodeKind.Range) {
      let loExpr = iterNode.left;
      let hiExpr = iterNode.right;
      let vPtr = node.namePtr;
      let vLen = node.nameLen;
      let bodyStmt = node.right;
      let cmpOp = TK_LTE if iterNode.op == 1 else TK_LT;
      node.kind = NodeKind.For;
      node.extra = makeLet(vPtr, vLen, loExpr, node.line, node.col);
      node.left = makeElabBin(cmpOp, makeIdent(vPtr, vLen, node.line, node.col), hiExpr, node.line, node.col);
      let sn = newNode(NodeKind.Assign, node.line, node.col);
      sn.op = TK_PLUSEQ;
      sn.left = makeIdent(vPtr, vLen, node.line, node.col);
      sn.right = makeInt(1, node.line, node.col);
      node.right = sn;
      node.firstChild = bodyStmt;
      if (hoistBlk.firstChild != null) {
        let fc = newNode(NodeKind.For, node.line, node.col);
        fc.extPtr = node.extPtr;
        fc.extLen = node.extLen;
        fc.extra = node.extra;
        fc.left = node.left;
        fc.right = node.right;
        fc.firstChild = node.firstChild;
        appendChild(hoistBlk, fc);
        node.kind = NodeKind.Block;
        node.extPtr = 0;
        node.extLen = 0;
        node.left = null;
        node.right = null;
        node.extra = null;
        node.firstChild = hoistBlk.firstChild;
      }
      return;
    }
    if (iterNode.kind == NodeKind.ArrayLit) {
      let elemCount = 0;
      let ac = iterNode.firstChild;
      while (ac != null) { elemCount += 1; ac = ac.next; }
      let tid = this.freshCompTempId();
      let aName = makeElabTempName('f', 'a', 'r', tid); // _far_N
      let iName = makeElabTempName('f', 'i', 'x', tid); // _fix_N
      let tupTy: AstNode? = null;
      let fc = iterNode.firstChild;
      if (iterNode.extPtr != 0 && iterNode.extLen > 0 && isTupStructName(iterNode.extView())) {
        tupTy = makeType(iterNode.extPtr, iterNode.extLen, node.line, node.col);
      } else if (fc != null) {
        let fcl = fc.left;
        if (fc.kind == NodeKind.RecordLit && fcl != null && isTupStructName(fcl.nameView())) {
          tupTy = makeType(fcl.namePtr, fcl.nameLen, node.line, node.col);
        }
      }
      appendChild(hoistBlk, makeLetView(aName, iterNode, node.line, node.col));
      let idxNode = makeElabIdx(aName, makeIdentView(iName, node.line, node.col), node.line, node.col);
      let bodyBlk = newNode(NodeKind.Block, node.line, node.col);
      this.emitForInElemBindings(node, bodyBlk, idxNode, tupTy, tid);
      appendChild(bodyBlk, node.right);
      let loopNode = buildRangeLoop(iName, makeInt(0, node.line, node.col), makeInt(elemCount, node.line, node.col), null, bodyBlk, node.line, node.col);
      loopNode.extPtr = node.extPtr;
      loopNode.extLen = node.extLen;
      appendChild(hoistBlk, loopNode);
      node.kind = NodeKind.Block;
      node.extPtr = 0;
      node.extLen = 0;
      node.left = null;
      node.right = null;
      node.extra = null;
      node.firstChild = hoistBlk.firstChild;
      return;
    }
    // Iterator / Iterable protocol (`next(): T?` or `.iter()`, including `HashMap<K, V>`)
    if (iterProtoMode == 1 || iterProtoMode == 2) {
      let tid = this.freshCompTempId();
      let itName = makeElabTempName('f', 'i', 't', tid); // _fit_N
      let nxName = makeElabTempName('n', 'x', 't', tid); // _nxt_N
      let initExpr: AstNode = iterNode;
      if (iterProtoMode == 2) {
        let iterMem = newNode(NodeKind.Member, node.line, node.col);
        iterMem.left = iterNode;
        iterMem.namePtr = "iter" as usize;
        iterMem.nameLen = 4;
        let iterCall = newNode(NodeKind.Call, node.line, node.col);
        iterCall.left = iterMem;
        initExpr = iterCall;
      }
      appendChild(hoistBlk, makeLetView(itName, initExpr, node.line, node.col));

      let nxMem = newNode(NodeKind.Member, node.line, node.col);
      nxMem.left = makeIdentView(itName, node.line, node.col);
      nxMem.namePtr = "next" as usize;
      nxMem.nameLen = 4;
      let nxCall = newNode(NodeKind.Call, node.line, node.col);
      nxCall.left = nxMem;

      let bodyBlk = newNode(NodeKind.Block, node.line, node.col);
      appendChild(bodyBlk, makeLetView(nxName, nxCall, node.line, node.col));

      let nullCmp = makeElabBin(
        TK_EQEQ,
        makeIdentView(nxName, node.line, node.col),
        newNode(NodeKind.Null, node.line, node.col),
        node.line,
        node.col
      );
      let ifBreak = newNode(NodeKind.If, node.line, node.col);
      ifBreak.left = nullCmp;
      ifBreak.right = newNode(NodeKind.Break, node.line, node.col);
      appendChild(bodyBlk, ifBreak);

      this.emitForInElemBindings(node, bodyBlk, makeIdentView(nxName, node.line, node.col), iterElemTy, tid);
      appendChild(bodyBlk, node.right);

      let wNode = newNode(NodeKind.While, node.line, node.col);
      wNode.extPtr = node.extPtr;
      wNode.extLen = node.extLen;
      wNode.left = makeBool(1, node.line, node.col);
      wNode.right = bodyBlk;
      appendChild(hoistBlk, wNode);

      node.kind = NodeKind.Block;
      node.extPtr = 0;
      node.extLen = 0;
      node.left = null;
      node.right = null;
      node.extra = null;
      node.firstChild = hoistBlk.firstChild;
      return;
    }
    // General iterable (`HashSet<K>`, `Deque<T>`, `Vector<T>`, `String`, `ByteBuffer`, `Slice<T>`, or any type with `.data` and `.len`):
    let iterTy = iterTyPre if iterTyPre != null else this.inferTypeNodeFromExpr(iterNode);
    let isHashSetIter = iterTy != null && (
      iterTy.nameView().equals(String.fromCString("HashSet" as usize)) ||
      iterTy.nameView().startsWith(String.fromCString("HashSet__" as usize))
    );
    let isDequeIter = iterTy != null && (
      iterTy.nameView().equals(String.fromCString("Deque" as usize)) ||
      iterTy.nameView().startsWith(String.fromCString("Deque__" as usize))
    );
    let isFixedArrIter = iterTy != null && iterTy.hasName(String.fromCString("__array" as usize)) && iterTy.right != null;
    let tid = this.freshCompTempId();
    let aName = makeElabTempName('f', 'a', 'r', tid); // _far_N
    let iName = makeElabTempName('f', 'i', 'x', tid); // _fix_N
    appendChild(hoistBlk, makeLetView(aName, iterNode, node.line, node.col));

    if (isHashSetIter) {
      let mapMem0 = newNode(NodeKind.Member, node.line, node.col);
      mapMem0.left = makeIdentView(aName, node.line, node.col);
      mapMem0.namePtr = "map" as usize;
      mapMem0.nameLen = 3;
      let scMem = newNode(NodeKind.Member, node.line, node.col);
      scMem.left = mapMem0;
      scMem.namePtr = "slotCount" as usize;
      scMem.nameLen = 9;
      let scCall = newNode(NodeKind.Call, node.line, node.col);
      scCall.left = scMem;

      let mapMem1 = newNode(NodeKind.Member, node.line, node.col);
      mapMem1.left = makeIdentView(aName, node.line, node.col);
      mapMem1.namePtr = "map" as usize;
      mapMem1.nameLen = 3;
      let suMem = newNode(NodeKind.Member, node.line, node.col);
      suMem.left = mapMem1;
      suMem.namePtr = "slotUsed" as usize;
      suMem.nameLen = 8;
      let suCall = newNode(NodeKind.Call, node.line, node.col);
      suCall.left = suMem;
      appendChild(suCall, makeIdentView(iName, node.line, node.col));

      let mapMem2 = newNode(NodeKind.Member, node.line, node.col);
      mapMem2.left = makeIdentView(aName, node.line, node.col);
      mapMem2.namePtr = "map" as usize;
      mapMem2.nameLen = 3;
      let skMem = newNode(NodeKind.Member, node.line, node.col);
      skMem.left = mapMem2;
      skMem.namePtr = "slotKey" as usize;
      skMem.nameLen = 7;
      let skCall = newNode(NodeKind.Call, node.line, node.col);
      skCall.left = skMem;
      appendChild(skCall, makeIdentView(iName, node.line, node.col));

      let bodyBlk = newNode(NodeKind.Block, node.line, node.col);
      this.emitForInElemBindings(node, bodyBlk, skCall, iterElemTy, tid);
      appendChild(bodyBlk, node.right);
      let loopNode = buildRangeLoop(iName, makeInt(0, node.line, node.col), scCall, suCall, bodyBlk, node.line, node.col);
      loopNode.extPtr = node.extPtr;
      loopNode.extLen = node.extLen;
      appendChild(hoistBlk, loopNode);
      node.kind = NodeKind.Block;
      node.extPtr = 0;
      node.extLen = 0;
      node.left = null;
      node.right = null;
      node.extra = null;
      node.firstChild = hoistBlk.firstChild;
      return;
    }

    let lenExpr: AstNode? = null;
    let idxNode: AstNode? = null;
    if (isFixedArrIter && iterTy != null) {
      lenExpr = cloneAstSubstIdent(iterTy.right, 0, 0, 0, 0);
      idxNode = makeElabIdx(aName, makeIdentView(iName, node.line, node.col), node.line, node.col);
    } else {
      let lenMem = newNode(NodeKind.Member, node.line, node.col);
      lenMem.left = makeIdentView(aName, node.line, node.col);
      lenMem.namePtr = "len" as usize;
      lenMem.nameLen = 3;
      lenExpr = lenMem;

      if (isDequeIter) {
        let getMem = newNode(NodeKind.Member, node.line, node.col);
        getMem.left = makeIdentView(aName, node.line, node.col);
        getMem.namePtr = "get" as usize;
        getMem.nameLen = 3;
        let getCall = newNode(NodeKind.Call, node.line, node.col);
        getCall.left = getMem;
        appendChild(getCall, makeIdentView(iName, node.line, node.col));
        idxNode = getCall;
      } else {
        let dataMem = newNode(NodeKind.Member, node.line, node.col);
        dataMem.left = makeIdentView(aName, node.line, node.col);
        dataMem.namePtr = "data" as usize;
        dataMem.nameLen = 4;

        let idxAcc = newNode(NodeKind.Index, node.line, node.col);
        idxAcc.left = dataMem;
        idxAcc.right = makeIdentView(iName, node.line, node.col);
        idxNode = idxAcc;
      }
    }

    let bodyBlk = newNode(NodeKind.Block, node.line, node.col);
    this.emitForInElemBindings(node, bodyBlk, idxNode, iterElemTy, tid);
    appendChild(bodyBlk, node.right);
    let loopNode = buildRangeLoop(iName, makeInt(0, node.line, node.col), lenExpr, null, bodyBlk, node.line, node.col);
    loopNode.extPtr = node.extPtr;
    loopNode.extLen = node.extLen;
    appendChild(hoistBlk, loopNode);
    node.kind = NodeKind.Block;
    node.extPtr = 0;
    node.extLen = 0;
    node.left = null;
    node.right = null;
    node.extra = null;
    node.firstChild = hoistBlk.firstChild;
  }

  inferUsingTypeName(stmt: AstNode): String {
    let tn = stmt.typeNode;
    if (tn != null && tn.kind == NodeKind.TypeNamed) return tn.nameView();
    let rhs = stmt.right;
    if (rhs == null) return String.new(0, 0);
    if (rhs.kind == NodeKind.NewExpr && rhs.typeNode != null && rhs.typeNode.kind == NodeKind.TypeNamed) {
      return rhs.typeNode.nameView();
    }
    if (rhs.kind == NodeKind.RecordLit && rhs.left != null) {
      return rhs.left.nameView();
    }
    if (rhs.kind == NodeKind.Call && rhs.left != null) {
      let cal = rhs.left;
      if (cal.kind == NodeKind.Member && cal.left != null && cal.left.kind == NodeKind.Ident) {
        let joined = joinMethodName(cal.left.nameView(), cal.nameView());
        let fn = findFnByName(this.prog, joined);
        if (fn != null && fn.extra != null && fn.extra.kind == NodeKind.TypeNamed) {
          return fn.extra.nameView();
        }
      } else if (cal.kind == NodeKind.Ident) {
        let fn = findFnByName(this.prog, cal.nameView());
        if (fn != null && fn.extra != null && fn.extra.kind == NodeKind.TypeNamed) {
          return fn.extra.nameView();
        }
      }
    }
    return String.new(0, 0);
  }

  lowerCallableTypesInDecl(node: AstNode?, depth: i32): void {
    let p = node;
    while (p != null && depth < 128) {
      let k = p.kind;
      if (k == NodeKind.Trait || k == NodeKind.Contract) {
        p = p.next;
        continue;
      }
      if (k == NodeKind.TypeNamed) {
        rewriteCallableTypeRef(this.prog, p);
        p = p.next;
        continue;
      }
      if (p.typeNode != null && p.typeNode.kind == NodeKind.TypeNamed) {
        rewriteCallableTypeRef(this.prog, p.typeNode);
      }
      if (p.extra != null && p.extra.kind == NodeKind.TypeNamed) {
        rewriteCallableTypeRef(this.prog, p.extra);
      }
      if (p.throwsType != null && p.throwsType.kind == NodeKind.TypeNamed) {
        rewriteCallableTypeRef(this.prog, p.throwsType);
      }
      if (p.firstChild != null) this.lowerCallableTypesInDecl(p.firstChild, depth + 1);
      if (p.right != null && (k == NodeKind.Fn || k == NodeKind.Block || k == NodeKind.If || k == NodeKind.While || k == NodeKind.ForIn || k == NodeKind.Lambda)) {
        this.lowerCallableTypesInDecl(p.right, depth + 1);
      }
      if (p.left != null && (k == NodeKind.Lambda || k == NodeKind.Cast || k == NodeKind.Call)) {
        this.lowerCallableTypesInDecl(p.left, depth + 1);
      }
      p = p.next;
    }
  }

  lowerStmtBlock(node: AstNode): void {
    let savedLoc = this.localHead;
    let prev: AstNode? = null;
    let ch = node.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      let ck = ch.kind;
      let cLeft = ch.left;
      let isUsing = ck == NodeKind.Let && ch.isLetUsing();
      if (isUsing) {
        ch.op = ch.op & (~LET_FLAG_USING);
      }
      let isOptStmt = ck == NodeKind.ExprStmt && cLeft != null && this.isOptChainExpr(cLeft);
      if (
        !isOptStmt &&
        (ck == NodeKind.Let ||
          ck == NodeKind.Return ||
          ck == NodeKind.ExprStmt ||
          ck == NodeKind.If ||
          ck == NodeKind.Throw ||
          ck == NodeKind.DeleteStmt)
      ) {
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
          if (prev == null) node.firstChild = hFirst;
          else prev.next = hFirst;
          hLast.next = ch;
          prev = hLast;
        }
        this.releaseHoistBlock(hoistBlk);
      }
      this.lowerStmtNode(ch);
      if (isUsing && ch.kind == NodeKind.Let) {
        let uType = this.inferUsingTypeName(ch);
        let cleanup = findResourceCleanupMethod(this.prog, uType) if uType.len > 0 else String.new(0, 0);
        if (cleanup.len > 0) {
          let tid = this.freshCompTempId();
          let ownName = makeElabDoubleTempName('u', 'o', tid);
          let ownLet = makeLetView(ownName, makeBool(1, ch.line, ch.col), ch.line, ch.col);
          // Alias the handle like `raii.ms` (`__raiiN`) so explicit `@closes` calls on the
          // user variable do not trigger a false `Use of consumed value` inside the guarded defer.
          let refName = makeElabDoubleTempName('u', 'r', tid);
          let refLet = makeLetView(refName, makeIdentView(ch.nameView(), ch.line, ch.col), ch.line, ch.col);

          let idRecv = makeIdentView(refName, ch.line, ch.col);
          let mem = newNode(NodeKind.Member, ch.line, ch.col);
          mem.left = idRecv;
          mem.setNameView(cleanup);
          let callNode = newNode(NodeKind.Call, ch.line, ch.col);
          callNode.left = mem;
          let exStmt = newNode(NodeKind.ExprStmt, ch.line, ch.col);
          exStmt.left = callNode;
          let thenBlk = newNode(NodeKind.Block, ch.line, ch.col);
          appendChild(thenBlk, exStmt);
          let guardIf = newNode(NodeKind.If, ch.line, ch.col);
          guardIf.left = makeIdentView(ownName, ch.line, ch.col);
          guardIf.right = thenBlk;
          let defNode = newNode(NodeKind.Defer, ch.line, ch.col);
          defNode.left = guardIf;

          ch.next = ownLet;
          ownLet.next = refLet;
          refLet.next = defNode;
          defNode.next = nxt;
          elideUsingInSiblings(this.prog, defNode, ch.nameView(), uType, ownName);
          prev = defNode;
          ch = nxt;
          continue;
        }
      }
      if (ck == NodeKind.Let && ch.kind == NodeKind.Block) {
        let sFirst = ch.firstChild;
        if (sFirst != null) {
          let sLast: AstNode = sFirst;
          while (true) {
            let sn = sLast.next;
            if (sn == null) break;
            sLast = sn;
          }
          if (prev == null) node.firstChild = sFirst;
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
    this.releaseElabLocalsTo(savedLoc);
  }

  lowerStmtLet(node: AstNode): void {
    let hoistBlk = this.acquireHoistBlock(node.line, node.col);
    this.lowerStmtExprs(node, hoistBlk);
    let bindsHead = node.firstChild;
    let isStructDestr = node.op == 2;
    node.kind = NodeKind.Block;
    node.op = 0;
    node.firstChild = hoistBlk.firstChild;
    this.releaseHoistBlock(hoistBlk);
    let nr = node.right;
    let nrLeft = nr.left if nr != null else null;
    let rhsTup = nr != null && nr.kind == NodeKind.RecordLit && nrLeft != null && isTupStructName(nrLeft.nameView());
    if (isStructDestr && nr != null) {
      let tid = this.freshCompTempId();
      let dName = makeElabTempName('d', 't', 'p', tid); // _dtp_N
      this.recordElabLocal(dName, node.typeNode, nr);
      appendChild(node, makeElabLetView(dName, node.typeNode, nr, node.line, node.col));
      node.typeNode = null;
      let bCur = bindsHead;
      while (bCur != null) {
        let nxtB = bCur.next;
        unsafe { if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && (bCur.namePtr as u8*)[0] == '_')) {
          let mp = newNode(NodeKind.Member, bCur.line, bCur.col);
          mp.left = makeIdentView(dName, bCur.line, bCur.col);
          mp.namePtr = bCur.extPtr;
          mp.nameLen = bCur.extLen;
          let lNode = makeLet(bCur.namePtr, bCur.nameLen, mp, bCur.line, bCur.col);
          this.recordElabLocal(bCur.nameView(), null, mp);
          appendChild(node, lNode);
        } }
        bCur = nxtB;
      }
    } else if (nr != null && rhsTup) {
      let bCur = bindsHead;
      let pCur = nr.firstChild;
      while (bCur != null && pCur != null) {
        let nxtB = bCur.next;
        let nxtP = pCur.next;
        let valE = pCur.right;
        unsafe { if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && (bCur.namePtr as u8*)[0] == '_')) {
          let lNode = makeLet(bCur.namePtr, bCur.nameLen, valE, bCur.line, bCur.col);
          this.recordElabLocal(bCur.nameView(), null, valE);
          appendChild(node, lNode);
        } else if (valE != null) {
          valE.next = null;
          appendChild(node, makeElabExprStmt(valE, bCur.line, bCur.col));
        } }
        bCur = nxtB;
        pCur = nxtP;
      }
    } else if (nr != null && nr.kind == NodeKind.ArrayLit) {
      let bCur = bindsHead;
      let eCur = nr.firstChild;
      while (bCur != null && eCur != null) {
        let nxtB = bCur.next;
        let nxtE = eCur.next;
        eCur.next = null;
        unsafe { if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && (bCur.namePtr as u8*)[0] == '_')) {
          let lNode = makeLet(bCur.namePtr, bCur.nameLen, eCur, bCur.line, bCur.col);
          this.recordElabLocal(bCur.nameView(), null, eCur);
          appendChild(node, lNode);
        } else {
          appendChild(node, makeElabExprStmt(eCur, bCur.line, bCur.col));
        } }
        bCur = nxtB;
        eCur = nxtE;
      }
    } else if (nr != null) {
      let isTupVal = this.inferTypeKindFromAst(null, nr) == 4;
      let tid = this.freshCompTempId();
      let dName = makeElabTempName('d', 't', 'p', tid); // _dtp_N
      this.recordElabLocal(dName, null, nr);
      appendChild(node, makeLetView(dName, nr, node.line, node.col));
      let bCur = bindsHead;
      let bi = 0;
      while (bCur != null) {
        let nxtB = bCur.next;
        unsafe { if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && (bCur.namePtr as u8*)[0] == '_')) {
          let idxE: AstNode? = null;
          if (isTupVal) {
            let mp = newNode(NodeKind.Member, bCur.line, bCur.col);
            let fName = makeTupFieldName(bi);
            mp.left = makeIdentView(dName, bCur.line, bCur.col);
            mp.namePtr = fName.data as usize;
            mp.nameLen = fName.len as i32;
            idxE = mp;
          } else {
            idxE = makeElabIdx(dName, makeInt(bi, bCur.line, bCur.col), bCur.line, bCur.col);
          }
          let lNode = makeLet(bCur.namePtr, bCur.nameLen, idxE, bCur.line, bCur.col);
          this.recordElabLocal(bCur.nameView(), null, idxE);
          appendChild(node, lNode);
        } }
        bCur = nxtB;
        bi += 1;
      }
    }
    node.right = null;
  }

  lowerStmtNode(stmt: AstNode?): void {
    if (stmt == null) return;
    let k = stmt.kind;

    if (k == NodeKind.ComptimeIf) {
      this.lowerStmtComptimeIf(stmt);
      return;
    }

    if (k == NodeKind.With) {
      this.lowerStmtWith(stmt);
      return;
    }

    if (k == NodeKind.Match) {
      this.lowerStmtMatch(stmt);
      return;
    }

    if (k == NodeKind.ForIn) {
      let fiLeft = stmt.left;
      let fiCallee: AstNode? = fiLeft.left if fiLeft != null else null;
      if (
        fiLeft != null &&
        fiLeft.kind == NodeKind.Call &&
        fiCallee != null &&
        fiCallee.kind == NodeKind.Ident &&
        fiCallee.hasName(String.fromCString("fieldsOf" as usize))
      ) {
        if (stmt.right != null) this.lowerStmtNode(stmt.right);
        return;
      }
      this.lowerStmtForIn(stmt);
      return;
    }

    if (k == NodeKind.Prefix) {
      this.recordElabPrefix(stmt.nameView(), stmt.extView());
      stmt.kind = NodeKind.Block;
      stmt.firstChild = null;
      return;
    }
    if (k == NodeKind.Block) {
      this.lowerStmtBlock(stmt);
      return;
    }
    if (k == NodeKind.Let && (stmt.op == 1 || stmt.op == 2) && stmt.firstChild != null) {
      this.lowerStmtLet(stmt);
      return;
    }
    let stn = stmt.typeNode;
    if (k == NodeKind.Let && stn != null) {
      this.lowerTupleTypeNode(stn);
    }
    let sleft = stmt.left;
    if (k == NodeKind.ExprStmt && sleft != null && this.isOptChainExpr(sleft)) {
      this.lowerStmtOptChain(stmt);
      this.lowerStmtBlock(stmt);
      return;
    }
    if (k == NodeKind.Let || k == NodeKind.Return || k == NodeKind.ExprStmt || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
      let hoistBlk = this.acquireHoistBlock(stmt.line, stmt.col);
      this.lowerStmtExprs(stmt, hoistBlk);
      if (hoistBlk.firstChild != null) {
        this.wrapHoistIntoBlock(stmt, hoistBlk);
      }
      this.releaseHoistBlock(hoistBlk);
      return;
    }
    if (k == NodeKind.If) {
      if (sleft != null) {
        let hoistBlk = this.acquireHoistBlock(stmt.line, stmt.col);
        this.lowerExprInStmt(sleft, hoistBlk);
        if (hoistBlk.firstChild != null) {
          this.wrapHoistIntoBlock(stmt, hoistBlk);
          this.releaseHoistBlock(hoistBlk);
          return;
        }
        this.releaseHoistBlock(hoistBlk);
      }
      this.lowerStmtNode(stmt.right);
      let sextra = stmt.extra;
      if (sextra != null) this.lowerStmtNode(sextra);
      return;
    }
    if (k == NodeKind.While) {
      if (sleft != null) {
        let condHoist = this.acquireHoistBlock(stmt.line, stmt.col);
        this.lowerExprInStmt(sleft, condHoist);
        if (condHoist.firstChild != null) {
          sleft.next = null;
          appendChild(condHoist, sleft);
          stmt.left = condHoist;
        } else {
          this.releaseHoistBlock(condHoist);
        }
      }
      this.lowerStmtNode(stmt.right);
      return;
    }
    if (k == NodeKind.Defer) {
      this.lowerStmtNode(stmt.right);
      if (sleft != null) this.lowerStmtNode(sleft);
      return;
    }
    if (k == NodeKind.Try) {
      if (sleft != null) this.lowerStmtNode(sleft);
      if (stmt.right != null) this.lowerStmtNode(stmt.right);
      return;
    }
    if (k == NodeKind.For) {
      let initHoist = this.acquireHoistBlock(stmt.line, stmt.col);
      let sExtra = stmt.extra;
      if (sExtra != null) {
        if (sExtra.kind == NodeKind.Let && sExtra.typeNode != null) {
          this.lowerTupleTypeNode(sExtra.typeNode);
        }
        this.lowerStmtExprs(sExtra, initHoist);
      }
      let sCond = stmt.left;
      if (sCond != null) {
        let condHoist = this.acquireHoistBlock(stmt.line, stmt.col);
        this.lowerExprInStmt(sCond, condHoist);
        if (condHoist.firstChild != null) {
          sCond.next = null;
          appendChild(condHoist, sCond);
          stmt.left = condHoist;
        } else {
          this.releaseHoistBlock(condHoist);
        }
      }
      let sStep = stmt.right;
      if (sStep != null) {
        let stepHoist = this.acquireHoistBlock(stmt.line, stmt.col);
        this.lowerExprInStmt(sStep, stepHoist);
        if (stepHoist.firstChild != null) {
          sStep.next = null;
          appendChild(stepHoist, sStep);
          stmt.right = stepHoist;
        } else {
          this.releaseHoistBlock(stepHoist);
        }
      }
      let sfc = stmt.firstChild;
      if (sfc != null) this.lowerStmtNode(sfc);
      if (initHoist.firstChild != null) {
        let cp = newNode(stmt.kind, stmt.line, stmt.col);
        cp.op = stmt.op;
        cp.intVal = stmt.intVal;
        cp.intVal64 = stmt.intVal64;
        cp.namePtr = stmt.namePtr;
        cp.nameLen = stmt.nameLen;
        cp.typeNode = stmt.typeNode;
        cp.left = stmt.left;
        cp.right = stmt.right;
        cp.extra = stmt.extra;
        cp.firstChild = stmt.firstChild;
        cp.extPtr = stmt.extPtr;
        cp.extLen = stmt.extLen;
        appendChild(initHoist, cp);
        stmt.kind = NodeKind.Block;
        stmt.op = 0;
        stmt.intVal = 0;
        stmt.namePtr = 0;
        stmt.nameLen = 0;
        stmt.typeNode = null;
        stmt.left = null;
        stmt.right = null;
        stmt.extra = null;
        stmt.firstChild = initHoist.firstChild;
        stmt.extPtr = 0;
        stmt.extLen = 0;
      }
      this.releaseHoistBlock(initHoist);
    }
  }

  lowerTupleTypeNode(typeNode: AstNode?): void {
    if (typeNode == null) return;
    let ch = typeNode.firstChild;
    while (ch != null) {
      this.lowerTupleTypeNode(ch);
      ch = ch.next;
    }
    let fc = typeNode.firstChild;
    if (isTupleTypeNode(typeNode) && fc != null) {
      let sName = ensureTupleStruct(this.prog, fc, typeNode.line, typeNode.col);
      typeNode.namePtr = sName.data as usize;
      typeNode.nameLen = sName.len as i32;
      typeNode.firstChild = null;
    }
  }

  lowerTupleTypesInDecl(decl: AstNode?): void {
    if (decl == null) return;
    if (decl.kind == NodeKind.Fn) {
      this.lowerTupleTypeNode(decl.extra);
      let p = decl.firstChild;
      while (p != null) {
        this.lowerTupleTypeNode(p.typeNode);
        p = p.next;
      }
    } else if (decl.kind == NodeKind.GlobalLet) {
      this.lowerTupleTypeNode(decl.typeNode);
    } else if (decl.kind == NodeKind.Struct || decl.kind == NodeKind.Class || decl.kind == NodeKind.Entity || decl.kind == NodeKind.Metaclass) {
      let ch = decl.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.Field || ch.kind == NodeKind.Prop) this.lowerTupleTypeNode(ch.typeNode);
        else if (ch.kind == NodeKind.Fn) this.lowerTupleTypesInDecl(ch);
        ch = ch.next;
      }
    }
  }

  inferElabTupleElemType(expr: AstNode?, line: i32, col: i32): AstNode {
    if (expr == null) return makeElabI32Type(line, col);
    if (expr.kind == NodeKind.Float) return makeElabF64Type(line, col);
    if (expr.kind == NodeKind.Bool) {
      return makeTypeView(String.fromCString("bool" as usize), line, col);
    }
    if (expr.kind == NodeKind.Str || expr.kind == NodeKind.Fstr) return makeElabUsizeType(line, col);
    let etn = expr.typeNode;
    if (expr.kind == NodeKind.Cast && etn != null) {
      this.lowerTupleTypeNode(etn);
      let cloned = cloneAstSubstIdent(etn, 0, 0, 0, 0);
      if (cloned != null) return cloned;
    }
    let rl = expr.left;
    if (expr.kind == NodeKind.RecordLit && rl != null) {
      return makeType(rl.namePtr, rl.nameLen, line, col);
    }
    if (expr.kind == NodeKind.Ident) {
      let infTy = this.inferTypeNodeFromExpr(expr);
      if (infTy != null && infTy.kind == NodeKind.TypeNamed && infTy.firstChild == null) {
        if (infTy.hasName(String.fromCString("bool" as usize)) || this.isRegisteredEnumName(infTy.nameView())) {
          return infTy;
        }
      }
      let lk = this.findElabLocalType(expr.nameView());
      if (lk == 1) return makeElabF64Type(line, col);
      if (lk == 2 || lk == 3) return makeElabUsizeType(line, col);
    }
    if (expr.kind == NodeKind.Binary && this.inferTypeKindFromAst(null, expr) == 1) return makeElabF64Type(line, col);
    return makeElabI32Type(line, col);
  }

  lowerValueStructEqInNode(node: AstNode?, depth: i32): void {
    let p = node;
    while (p != null && depth < 200) {
      let n = p;
      let l = n.left;
      if (l != null) this.lowerValueStructEqInNode(l, depth + 1);
      let r = n.right;
      if (r != null) this.lowerValueStructEqInNode(r, depth + 1);
      let ex = n.extra;
      if (ex != null && (n.kind == NodeKind.If || n.kind == NodeKind.Ternary || n.kind == NodeKind.For)) {
        this.lowerValueStructEqInNode(ex, depth + 1);
      }
      let fc = n.firstChild;
      if (fc != null) this.lowerValueStructEqInNode(fc, depth + 1);
      if (n.kind == NodeKind.Binary && (n.op == TK_EQEQ || n.op == TK_NEQ)) {
        let lhs = n.left;
        let rhs = n.right;
        if (lhs != null && rhs != null && lhs.kind != NodeKind.Null && rhs.kind != NodeKind.Null) {
          let lhsTy = this.inferTypeNodeFromExprRef(lhs);
          if (lhsTy != null && lhsTy.kind == NodeKind.TypeNamed) {
            let decl = findTypeDeclByName(this.prog, lhsTy.nameView());
            if (decl != null && decl.kind == NodeKind.Struct && declImplementsEq(decl)) {
              let mem = newNode(NodeKind.Member, n.line, n.col);
              mem.left = lhs;
              mem.namePtr = "equals" as usize;
              mem.nameLen = 6;
              rhs.next = null;
              if (n.op == TK_EQEQ) {
                n.kind = NodeKind.Call;
                n.op = 0;
                n.left = mem;
                n.right = null;
                n.firstChild = rhs;
              } else {
                let callNode = newNode(NodeKind.Call, n.line, n.col);
                callNode.left = mem;
                callNode.firstChild = rhs;
                n.kind = NodeKind.Unary;
                n.op = TK_BANG;
                n.left = callNode;
                n.right = null;
              }
            }
          }
        }
      }
      p = n.next;
    }
  }

  run(): void {
    let prog = this.prog;
    elaborateTestBlocks(prog);
    beginElabDeclIndex(prog);
    let cur = prog.firstChild;
    while (cur != null) {
      this.lowerTupleTypesInDecl(cur);
      cur = cur.next;
    }

    // Rewrite callable `interface Foo(...)` type references into `Fn` types before method hoisting / monomorphization
    this.lowerCallableTypesInDecl(prog.firstChild, 0);

    let hasEqStruct = false;
    cur = prog.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      if (cur.kind == NodeKind.Prefix) {
        this.recordElabPrefix(cur.nameView(), cur.extView());
      } else if (cur.kind == NodeKind.ComptimeIf) {
        this.lowerStmtNode(cur);
      } else if (cur.kind == NodeKind.Enum) {
        this.lowerEnumDecl(cur);
      } else if (cur.kind == NodeKind.Mmio) {
        lowerMmioDecl(prog, cur);
      } else if (cur.kind == NodeKind.Metaclass || cur.kind == NodeKind.Entity || cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) {
        if (cur.kind == NodeKind.Struct && !hasEqStruct && declImplementsEq(cur)) {
          hasEqStruct = true;
        }
        if (cur.kind == NodeKind.Metaclass || cur.kind == NodeKind.Entity) {
          elaborateEntity(prog, cur, 0);
        }
        if (cur.kind == NodeKind.Struct) {
          elaborateStructBitfields(cur);
        }
        if ((cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) && cur.left != null) {
          // Generic types defer `hoistMethods` until monomorphization; inject constructor invariants here.
          injectTypeInvariants(cur);
        } else {
          hoistMethods(prog, cur);
        }
        if (cur.kind == NodeKind.Entity) {
          let ch = cur.firstChild;
          while (ch != null) {
            if (ch.kind == NodeKind.SymBlock && isEqOrConnectName(ch.nameView())) {
              // Implicitly mark equation-bearing entities as DaeModel
              cur.intVal = cur.intVal | 1;
              break;
            }
            ch = ch.next;
          }
        }
      } else if (cur.kind == NodeKind.Impl) {
        if (!isDeferredImplDecl(cur)) {
          lowerImplDecl(prog, cur);
        }
      } else if (cur.kind == NodeKind.Trait) {
        // Trait declarations are static interface contracts; no runtime emission
      }
      cur = nxt;
    }

    // Synthesize default interface methods for implementing structs/classes before lowering function bodies
    synthesizeDefaultInterfaceMethods(prog);

    // Canonicalize union types and resolve closed-world multi-method overloads / unified multi-dispatch
    // before contract inheritance and Lean 4 capture so all downstream passes see uniquely named callees.
    canonicalizeUnionTypesInProgram(prog);
    this.rewriteTypedMsxComponentsInProgram(prog);
    resolveOverloadsPhase1(prog);
    rebuildElabDeclIndex(prog);

    // Validate object vs. callable interface kind, inherit interface contracts & invariants,
    // enforce Liskov precondition rules, and attach class/struct invariants to constructors & public methods.
    validateAndInheritContracts(prog);

    // Capture opt-in Lean 4 output while `require`/`ensure`/`invariant`/`decreases` AST nodes are intact.
    captureLeanFromProgram(prog);

    // Enforce `@local` across-`await` and `@resource` definite-close before async & statement lowering.
    checkResourcesAndLocalAwait(prog);

    // Lower function contracts (`requires`/`ensures`) BEFORE async lowering so `ensures` checks the user return type rather than `Foo__Future`
    cur = prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.right != null && !(cur.extLen > 0 && cur.left != null)) {
        this.lowerFnContracts(cur);
      }
      cur = cur.next;
    }

    // Lower `function*` / `yield` into zero-heap stackless generator structs + `next()`/`iter()`
    lowerGeneratorFunctions(prog);

    // Lower `async function` / `await` into zero-heap stackless state-machine structs + methods
    lowerAsyncFunctions(prog);

    // Rewrite untargeted `{ "k": v }` map literals, `Vector.of`/`HashSet.of`, and targeted `HashSet<T>` literals.
    rewriteCollLiteralsInProgram(prog);

    // Lower statement-level comptime if, with, and match across all functions (including hoisted methods/impls)
    cur = prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.right != null && !(cur.extLen > 0 && cur.left != null)) {
        this.curFn = cur;
        this.lamHead = null;
        this.releaseElabLocalsTo(null);
        let pCur = cur.firstChild;
        while (pCur != null) {
          this.recordElabLocal(pCur.nameView(), pCur.typeNode, null);
          pCur = pCur.next;
        }
        lowerReactiveStmt(cur.right);
        this.boxMutCapturedInFn(cur);
        setLastCellBoxedFn(cur);
        this.boxOuterMutCapturedInFn(cur, null, null);
        this.lowerStmtNode(cur.right);
        if (hasEqStruct) this.lowerValueStructEqInNode(cur.right, 0);
        this.releaseElabLocalsTo(null);
        this.curFn = null;
      } else if (cur.kind == NodeKind.Metaclass || cur.kind == NodeKind.Entity) {
        cur.resolvedIdx = 0;
      }
      cur = cur.next;
    }
    injectDefaultArenaInit(prog, isFreestandingTarget());
    endElabDeclIndex();
  }
}

export function elaborateProgram(prog: AstNode): void {
  setElabEnumVars(null);
  setLastCellBoxedFn(null);
  let elab = new Elaborator(prog);
  elab.run();
}
