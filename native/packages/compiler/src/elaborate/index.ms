// SPDX-License-Identifier: AGPL-3.0-or-later
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { exit } from "@modelscript/std/sys";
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
  makeTypeView,
  newNode,
} from "../ir/ast";
import { diagErrorAt } from "../diag";
import { cloneAstTree } from "../ir/clone";
import { TK_ANDAND, TK_BANG, TK_EQEQ, TK_LT, TK_LTE, TK_NEQ, TK_OROR, TK_PLUSEQ } from "../parse/tokens";
import {
  EnumVariantInfo,
  elaborateEntity,
  evalComptimeExpr,
  findFnByName,
  findTypeDeclByName,
  hoistMethods,
  isEqOrConnectName,
  joinMethodName,
  lowerImplDecl,
  lowerMmioDecl,
  makeTempName,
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

function isTupleTypeNode(tp: AstNode?): bool {
  if (tp == null) return false;
  return tp.kind == NodeKind.TypeNamed && tp.hasName(StringView.fromCString("Tuple" as usize));
}

export function isTupStructName(name: StringView): bool {
  return name.startsWith(StringView.fromCString("_Tup_" as usize));
}

function isHashMapEntryTypeName(name: StringView): bool {
  return (
    name.equals(StringView.fromCString("HashMapEntry" as usize)) ||
    name.startsWith(StringView.fromCString("HashMapEntry__" as usize))
  );
}

function isFastPathForInTypeName(name: StringView): bool {
  return (
    name.equals(StringView.fromCString("HashSet" as usize)) ||
    name.startsWith(StringView.fromCString("HashSet__" as usize)) ||
    name.equals(StringView.fromCString("Deque" as usize)) ||
    name.startsWith(StringView.fromCString("Deque__" as usize)) ||
    name.equals(StringView.fromCString("Vector" as usize)) ||
    name.startsWith(StringView.fromCString("Vector__" as usize)) ||
    name.equals(StringView.fromCString("Slice" as usize)) ||
    name.startsWith(StringView.fromCString("Slice__" as usize)) ||
    name.equals(StringView.fromCString("StringView" as usize)) ||
    name.equals(StringView.fromCString("ByteBuffer" as usize)) ||
    name.equals(StringView.fromCString("__array" as usize))
  );
}

function declImplementsEq(decl: AstNode): bool {
  let t = decl.typeNode;
  while (t != null) {
    if (t.kind == NodeKind.TypeNamed) {
      let nm = t.nameView();
      if (nm.equals(StringView.fromCString("Eq" as usize)) || nm.startsWith(StringView.fromCString("Eq__" as usize))) {
        return true;
      }
    }
    t = t.next;
  }
  return false;
}

function findMethodOnTypeDecl(prog: AstNode, decl: AstNode, methodName: StringView): AstNode? {
  let cur: AstNode? = decl;
  let hops = 0;
  while (cur != null && hops < 8) {
    let mFull = joinMethodName(cur.nameView(), methodName);
    let hoisted = findFnByName(prog, mFull);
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

export function makeTupFieldName(idx: i32): StringView {
  let buf = alloc(16);
  (buf as u8*)[0] = '_' as u8;
  let pos = 1;
  if (idx >= 10) {
    (buf as u8*)[pos] = ('0' + (idx / 10)) as u8;
    pos += 1;
  }
  (buf as u8*)[pos] = ('0' + (idx % 10)) as u8;
  pos += 1;
  (buf as u8*)[pos] = 0 as u8;
  return StringView.fromBytes(buf as u8*, pos as isize);
}

function appendTupTypeName(buf: usize, pos: i32, ty: AstNode?): i32 {
  if (ty == null) {
    (buf as u8*)[pos] = 'i' as u8;
    (buf as u8*)[pos + 1] = '3' as u8;
    (buf as u8*)[pos + 2] = '2' as u8;
    return pos + 3;
  }
  for (let i = 0; i < ty.nameLen && pos < 200; i++) {
    let ch = (ty.namePtr as u8*)[i];
    (buf as u8*)[pos] = ch;
    pos += 1;
  }
  let chNode = ty.firstChild;
  while (chNode != null && pos < 200) {
    (buf as u8*)[pos] = '_' as u8;
    pos += 1;
    pos = appendTupTypeName(buf, pos, chNode);
    chNode = chNode.next;
  }
  return pos;
}

export function ensureTupleStruct(prog: AstNode, elemTypesHead: AstNode?, line: i32, col: i32): StringView {
  let buf = alloc(256);
  copyBytes(buf, "_Tup" as usize, 4);
  let pos = 4;
  let cur = elemTypesHead;
  while (cur != null && pos < 220) {
    (buf as u8*)[pos] = '_' as u8;
    pos += 1;
    pos = appendTupTypeName(buf, pos, cur);
    cur = cur.next;
  }
  (buf as u8*)[pos] = 0 as u8;
  let tupName = StringView.fromBytes(buf as u8*, pos as isize);

  // Deduplicate existing struct
  let dc = prog.firstChild;
  while (dc != null) {
    if (dc.kind == NodeKind.Struct && dc.hasName(tupName)) {
      return dc.nameView();
    }
    dc = dc.next;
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
  return tupName;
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
        let clonedCond = cloneAstTree(ec.left, 0);
        if (clonedCond != null) {
          appendChild(stmt, makeContractGuard(clonedCond, ec.line, ec.col));
        }
        ec = ec.next;
      }
      let newRet = newNode(NodeKind.Return, ln, cl);
      newRet.left = makeIdent("result" as usize, 6, ln, cl);
      appendChild(stmt, newRet);
    } else {
      let ec: AstNode? = ensHead;
      while (ec != null) {
        let clonedCond = cloneAstTree(ec.left, 0);
        if (clonedCond != null) {
          appendChild(stmt, makeContractGuard(clonedCond, ec.line, ec.col));
        }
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
    if (body == null || fn.typeNode == null) return;
    let keepHead: AstNode? = null;
    let keepTail: AstNode? = null;
    let reqHead: AstNode? = null;
    let reqTail: AstNode? = null;
    let ensHead: AstNode? = null;
    let ensTail: AstNode? = null;
    let cur: AstNode? = fn.typeNode;
    while (cur != null) {
      let nxt = cur.next;
      cur.next = null;
      if (cur.kind == NodeKind.Contract) {
        if (cur.op == 0) {
          if (reqTail == null) reqHead = cur;
          else reqTail.next = cur;
          reqTail = cur;
        } else {
          if (ensTail == null) ensHead = cur;
          else ensTail.next = cur;
          ensTail = cur;
        }
      } else {
        if (keepTail == null) keepHead = cur;
        else keepTail.next = cur;
        keepTail = cur;
      }
      cur = nxt;
    }
    fn.typeNode = keepHead;
    if (reqHead == null && ensHead == null) return;

    let entryBlk = newNode(NodeKind.Block, fn.line, fn.col);
    let rc: AstNode? = reqHead;
    while (rc != null) {
      let rCond = rc.left;
      if (rCond != null) {
        appendChild(entryBlk, makeContractGuard(rCond, rc.line, rc.col));
      }
      rc = rc.next;
    }
    if (ensHead != null) {
      let isVoidFn = (fn.extra != null && isElabVoidTypeNode(fn.extra)) || (fn.extra == null && !this.blockHasReturn(body));
      let ec: AstNode? = ensHead;
      while (ec != null) {
        rewriteOldCalls(this, ec.left, entryBlk);
        ec = ec.next;
      }
      rewriteReturnsForEnsures(body, ensHead);
      if (isVoidFn) {
        let ec2: AstNode? = ensHead;
        while (ec2 != null) {
          let clonedCond = cloneAstTree(ec2.left, 0);
          if (clonedCond != null) {
            appendChild(body, makeContractGuard(clonedCond, ec2.line, ec2.col));
          }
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
    node.floatVal = chosen.floatVal;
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
    this.localHead = savedLoc;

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

  lowerStmtMatch(node: AstNode): void {
    let scrutEnum = this.inferScrutineeEnumName(node.left);
    if (this.shouldDeferGenericMatch(node, scrutEnum)) {
      return;
    }

    let scrName = makeTempName('m', 'a', this.matchTempCounter); // "_maN"
    this.matchTempCounter += 1;

    let ln = makeLetView(scrName, node.left, node.line, node.col);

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
      if (arm.op == 3 && this.orArmHasBindings(arm)) {
        let alt = arm.firstChild;
        while (alt != null) {
          let altEv = this.resolvePatternEnumVar(alt, scrutEnum) if alt.op == 0 else null;
          if (altEv != null) {
            matchedEnumPtr = altEv.enumNamePtr;
            matchedEnumLen = altEv.enumNameLen;
          }
          let altBody = cloneAstTree(ar, 0) if (ar != null && alt.next != null) else ar;
          let altGuard = cloneAstTree(ae, 0) if (ae != null && alt.next != null) else ae;
          let savedLocH = this.localHead;
          if (alt.op == 0) this.recordPatternBindings(alt, altEv);
          let gHoist = newNode(NodeKind.Block, alt.line, alt.col);
          if (altGuard != null) {
            this.lowerExprInStmt(altGuard, gHoist);
          }
          if (altBody != null) this.lowerStmtNode(altBody);
          this.localHead = savedLocH;

          let armBlk = newNode(NodeKind.Block, alt.line, alt.col);
          let cmpNode: AstNode = this.buildPatternAtomCond(alt, altEv, scrName);
          if (alt.op == 0) {
            this.emitPatternBindingLets(alt, altEv, scrName, armBlk, alt.line, alt.col);
          }
          if (altBody != null) {
            altBody.next = null;
            appendChild(armBlk, altBody);
          }
          if (altGuard != null) {
            let gBlk = newNode(NodeKind.Block, alt.line, alt.col);
            let gHasBind = false;
            if (alt.op == 0) {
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
          alt = alt.next;
        }
        arm = nextArm;
        continue;
      }
      let ev = this.resolvePatternEnumVar(arm, scrutEnum) if arm.op == 0 else null;
      let savedLocH = this.localHead;
      if (arm.op == 0) this.recordPatternBindings(arm, ev);
      let gHoist = newNode(NodeKind.Block, arm.line, arm.col);
      if (ae != null) {
        this.lowerExprInStmt(ae, gHoist);
      }
      if (ar != null) this.lowerStmtNode(ar);
      this.localHead = savedLocH;

      if (arm.op == 2 && ae == null) {
        defaultBody = ar;
        hasDefault = true;
      } else if (arm.op == 2 && ae != null) {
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
        let cmpNode: AstNode? = null;
        if (arm.op == 3) {
          let alt = arm.firstChild;
          while (alt != null) {
            let altEv = this.resolvePatternEnumVar(alt, scrutEnum) if alt.op == 0 else null;
            if (altEv != null) {
              matchedEnumPtr = altEv.enumNamePtr;
              matchedEnumLen = altEv.enumNameLen;
            }
            let altCond = this.buildPatternAtomCond(alt, altEv, scrName);
            if (cmpNode == null) cmpNode = altCond;
            else cmpNode = makeElabBin(TK_OROR, cmpNode, altCond, alt.line, alt.col);
            alt = alt.next;
          }
          if (cmpNode == null) cmpNode = makeInt(0, arm.line, arm.col);
        } else {
          if (ev != null) {
            matchedEnumPtr = ev.enumNamePtr;
            matchedEnumLen = ev.enumNameLen;
          }
          cmpNode = this.buildPatternAtomCond(arm, ev, scrName);
          if (arm.op == 0) {
            this.emitPatternBindingLets(arm, ev, scrName, armBlk, arm.line, arm.col);
          }
        }
        if (ar != null) appendChild(armBlk, ar);

        if (ae != null) {
          let gBlk = newNode(NodeKind.Block, arm.line, arm.col);
          let gHasBind = false;
          if (arm.op == 0) {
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
      arm = nextArm;
    }

    this.checkMatchExhaustive(node, matchedEnumPtr, matchedEnumLen, hasDefault, scrutEnum);

    if (lastIf != null && defaultBody != null) {
      lastIf.extra = defaultBody;
    }
    node.kind = NodeKind.Block;
    node.left = null;
    node.firstChild = null;
    let lnr = ln.right;
    if (lnr != null) this.lowerExprInStmt(lnr, node);
    appendChild(node, ln);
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
        if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && ((bCur.namePtr as u8*)[0] as i32) == '_')) {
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
        }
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
        if (cal.hasName(StringView.fromCString("asSlice" as usize))) {
          let recvTy = this.inferForInIterType(cal.left);
          if (recvTy != null && recvTy.kind == NodeKind.TypeNamed) {
            let rfc = recvTy.firstChild;
            if (rfc != null) {
              let slTy = makeType("Slice" as usize, 5, expr.line, expr.col);
              appendChild(slTy, cloneAstSubstIdent(rfc, 0, 0, 0, 0));
              return slTy;
            }
            if (
              recvTy.hasName(StringView.fromCString("ByteBuffer" as usize)) ||
              recvTy.hasName(StringView.fromCString("StringView" as usize))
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
    let iterProtoMode = 0; // 0 = built-in/fast-path, 1 = Iterator (hasNext/next), 2 = Iterable (.iter())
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
            (preTy.hasName(StringView.fromCString("Slice" as usize)) ||
              preTy.hasName(StringView.fromCString("Vector" as usize)) ||
              preTy.hasName(StringView.fromCString("Deque" as usize)) ||
              preTy.hasName(StringView.fromCString("HashSet" as usize)) ||
              preTy.hasName(StringView.fromCString("__array" as usize)))
          ) {
            iterElemTy = cloneAstSubstIdent(pfc, 0, 0, 0, 0);
          } else if (preTy.hasName(StringView.fromCString("StringView" as usize))) {
            iterElemTy = makeType("u8" as usize, 2, node.line, node.col);
          } else if (!isFastPathForInTypeName(preTy.nameView())) {
            let preDecl = findTypeDeclByName(this.prog, preTy.nameView());
            if (preDecl != null) {
              let hnFn = findMethodOnTypeDecl(this.prog, preDecl, StringView.fromCString("hasNext" as usize));
              let nxFn = findMethodOnTypeDecl(this.prog, preDecl, StringView.fromCString("next" as usize));
              if (hnFn != null && nxFn != null) {
                iterProtoMode = 1;
                if (nxFn.extra != null) {
                  iterElemTy = substTypeParamsNode(nxFn.extra, preDecl.left, preTy.firstChild, 0);
                }
              } else {
                let itFn = findMethodOnTypeDecl(this.prog, preDecl, StringView.fromCString("iter" as usize));
                if (itFn != null) {
                  iterProtoMode = 2;
                  if (itFn.extra != null) {
                    let itRetTy = substTypeParamsNode(itFn.extra, preDecl.left, preTy.firstChild, 0);
                    if (itRetTy != null && itRetTy.kind == NodeKind.TypeNamed) {
                      let itDecl = findTypeDeclByName(this.prog, itRetTy.nameView());
                      if (itDecl != null) {
                        let itNxFn = findMethodOnTypeDecl(this.prog, itDecl, StringView.fromCString("next" as usize));
                        if (itNxFn != null && itNxFn.extra != null) {
                          iterElemTy = substTypeParamsNode(itNxFn.extra, itDecl.left, itRetTy.firstChild, 0);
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
            (StringView.fromCString("key" as usize) if bIdx == 0 else StringView.fromCString("value" as usize)) if isMapEntryPre else (
              makeTupFieldName(bIdx) if isTupElemPre else StringView.new(0, 0)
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
    this.localHead = savedLoc;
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
        fc.extra = node.extra;
        fc.left = node.left;
        fc.right = node.right;
        fc.firstChild = node.firstChild;
        appendChild(hoistBlk, fc);
        node.kind = NodeKind.Block;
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
      appendChild(hoistBlk, loopNode);
      node.kind = NodeKind.Block;
      node.left = null;
      node.right = null;
      node.extra = null;
      node.firstChild = hoistBlk.firstChild;
      return;
    }
    // Iterator / Iterable protocol (`hasNext()`/`next()` or `.iter()`, including `HashMap<K, V>`)
    if (iterProtoMode == 1 || iterProtoMode == 2) {
      let tid = this.freshCompTempId();
      let itName = makeElabTempName('f', 'i', 't', tid); // _fit_N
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

      let hnMem = newNode(NodeKind.Member, node.line, node.col);
      hnMem.left = makeIdentView(itName, node.line, node.col);
      hnMem.namePtr = "hasNext" as usize;
      hnMem.nameLen = 7;
      let hnCall = newNode(NodeKind.Call, node.line, node.col);
      hnCall.left = hnMem;

      let nxMem = newNode(NodeKind.Member, node.line, node.col);
      nxMem.left = makeIdentView(itName, node.line, node.col);
      nxMem.namePtr = "next" as usize;
      nxMem.nameLen = 4;
      let nxCall = newNode(NodeKind.Call, node.line, node.col);
      nxCall.left = nxMem;

      let bodyBlk = newNode(NodeKind.Block, node.line, node.col);
      this.emitForInElemBindings(node, bodyBlk, nxCall, iterElemTy, tid);
      appendChild(bodyBlk, node.right);

      let wNode = newNode(NodeKind.While, node.line, node.col);
      wNode.left = hnCall;
      wNode.right = bodyBlk;
      appendChild(hoistBlk, wNode);

      node.kind = NodeKind.Block;
      node.left = null;
      node.right = null;
      node.extra = null;
      node.firstChild = hoistBlk.firstChild;
      return;
    }
    // General iterable (`HashSet<K>`, `Deque<T>`, `Vector<T>`, `StringView`, `ByteBuffer`, `Slice<T>`, or any type with `.data` and `.len`):
    let iterTy = iterTyPre if iterTyPre != null else this.inferTypeNodeFromExpr(iterNode);
    let isHashSetIter = iterTy != null && (
      iterTy.nameView().equals(StringView.fromCString("HashSet" as usize)) ||
      iterTy.nameView().startsWith(StringView.fromCString("HashSet__" as usize))
    );
    let isDequeIter = iterTy != null && (
      iterTy.nameView().equals(StringView.fromCString("Deque" as usize)) ||
      iterTy.nameView().startsWith(StringView.fromCString("Deque__" as usize))
    );
    let isFixedArrIter = iterTy != null && iterTy.hasName(StringView.fromCString("__array" as usize)) && iterTy.right != null;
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
      appendChild(hoistBlk, loopNode);
      node.kind = NodeKind.Block;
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
    appendChild(hoistBlk, loopNode);
    node.kind = NodeKind.Block;
    node.left = null;
    node.right = null;
    node.extra = null;
    node.firstChild = hoistBlk.firstChild;
  }

  lowerStmtBlock(node: AstNode): void {
    let savedLoc = this.localHead;
    let prev: AstNode? = null;
    let ch = node.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      let ck = ch.kind;
      let cLeft = ch.left;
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
        let hoistBlk = newNode(NodeKind.Block, ch.line, ch.col);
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
    this.localHead = savedLoc;
  }

  lowerStmtLet(node: AstNode): void {
    let hoistBlk = newNode(NodeKind.Block, node.line, node.col);
    this.lowerStmtExprs(node, hoistBlk);
    let bindsHead = node.firstChild;
    let isStructDestr = node.op == 2;
    node.kind = NodeKind.Block;
    node.op = 0;
    node.firstChild = hoistBlk.firstChild;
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
        if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && (bCur.namePtr as u8*)[0] == '_')) {
          let mp = newNode(NodeKind.Member, bCur.line, bCur.col);
          mp.left = makeIdentView(dName, bCur.line, bCur.col);
          mp.namePtr = bCur.extPtr;
          mp.nameLen = bCur.extLen;
          let lNode = makeLet(bCur.namePtr, bCur.nameLen, mp, bCur.line, bCur.col);
          this.recordElabLocal(bCur.nameView(), null, mp);
          appendChild(node, lNode);
        }
        bCur = nxtB;
      }
    } else if (nr != null && rhsTup) {
      let bCur = bindsHead;
      let pCur = nr.firstChild;
      while (bCur != null && pCur != null) {
        let nxtB = bCur.next;
        let nxtP = pCur.next;
        let valE = pCur.right;
        if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && (bCur.namePtr as u8*)[0] == '_')) {
          let lNode = makeLet(bCur.namePtr, bCur.nameLen, valE, bCur.line, bCur.col);
          this.recordElabLocal(bCur.nameView(), null, valE);
          appendChild(node, lNode);
        } else if (valE != null) {
          valE.next = null;
          appendChild(node, makeElabExprStmt(valE, bCur.line, bCur.col));
        }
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
        if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && (bCur.namePtr as u8*)[0] == '_')) {
          let lNode = makeLet(bCur.namePtr, bCur.nameLen, eCur, bCur.line, bCur.col);
          this.recordElabLocal(bCur.nameView(), null, eCur);
          appendChild(node, lNode);
        } else {
          appendChild(node, makeElabExprStmt(eCur, bCur.line, bCur.col));
        }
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
        if (bCur.nameLen > 0 && !(bCur.nameLen == 1 && (bCur.namePtr as u8*)[0] == '_')) {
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
        }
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
      let hoistBlk = newNode(NodeKind.Block, stmt.line, stmt.col);
      this.lowerStmtExprs(stmt, hoistBlk);
      if (hoistBlk.firstChild != null) {
        this.wrapHoistIntoBlock(stmt, hoistBlk);
      }
      return;
    }
    if (k == NodeKind.If) {
      if (sleft != null) {
        let hoistBlk = newNode(NodeKind.Block, stmt.line, stmt.col);
        this.lowerExprInStmt(sleft, hoistBlk);
        if (hoistBlk.firstChild != null) {
          this.wrapHoistIntoBlock(stmt, hoistBlk);
          return;
        }
      }
      this.lowerStmtNode(stmt.right);
      let sextra = stmt.extra;
      if (sextra != null) this.lowerStmtNode(sextra);
      return;
    }
    if (k == NodeKind.While) {
      if (sleft != null) {
        let condHoist = newNode(NodeKind.Block, stmt.line, stmt.col);
        this.lowerExprInStmt(sleft, condHoist);
        if (condHoist.firstChild != null) {
          sleft.next = null;
          appendChild(condHoist, sleft);
          stmt.left = condHoist;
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
      let initHoist = newNode(NodeKind.Block, stmt.line, stmt.col);
      let sExtra = stmt.extra;
      if (sExtra != null) {
        if (sExtra.kind == NodeKind.Let && sExtra.typeNode != null) {
          this.lowerTupleTypeNode(sExtra.typeNode);
        }
        this.lowerStmtExprs(sExtra, initHoist);
      }
      let sCond = stmt.left;
      if (sCond != null) {
        let condHoist = newNode(NodeKind.Block, stmt.line, stmt.col);
        this.lowerExprInStmt(sCond, condHoist);
        if (condHoist.firstChild != null) {
          sCond.next = null;
          appendChild(condHoist, sCond);
          stmt.left = condHoist;
        }
      }
      let sStep = stmt.right;
      if (sStep != null) {
        let stepHoist = newNode(NodeKind.Block, stmt.line, stmt.col);
        this.lowerExprInStmt(sStep, stepHoist);
        if (stepHoist.firstChild != null) {
          sStep.next = null;
          appendChild(stepHoist, sStep);
          stmt.right = stepHoist;
        }
      }
      let sfc = stmt.firstChild;
      if (sfc != null) this.lowerStmtNode(sfc);
      if (initHoist.firstChild != null) {
        let cp = newNode(stmt.kind, stmt.line, stmt.col);
        cp.op = stmt.op;
        cp.intVal = stmt.intVal;
        cp.floatVal = stmt.floatVal;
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
      return makeTypeView(StringView.fromCString("bool" as usize), line, col);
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
          let lhsTy = this.inferTypeNodeFromExpr(lhs);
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
    let cur = prog.firstChild;
    while (cur != null) {
      this.lowerTupleTypesInDecl(cur);
      cur = cur.next;
    }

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
        if (cur.kind == NodeKind.Metaclass || cur.kind == NodeKind.Entity) {
          elaborateEntity(prog, cur, 0);
        }
        if ((cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) && cur.left != null) {
          // Defer hoisting generic struct/class methods until after monomorphization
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
        lowerImplDecl(prog, cur);
      } else if (cur.kind == NodeKind.Trait) {
        // Trait declarations are static interface contracts; no runtime emission
      }
      cur = nxt;
    }

    // Synthesize default interface methods for implementing structs/classes before lowering function bodies
    synthesizeDefaultInterfaceMethods(prog);

    // Lower function contracts (`requires`/`ensures`) BEFORE async lowering so `ensures` checks the user return type rather than `Foo__Future`
    cur = prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.right != null && !(cur.extLen > 0 && cur.left != null)) {
        this.lowerFnContracts(cur);
      }
      cur = cur.next;
    }

    // Lower `async function` / `await` into zero-heap stackless state-machine structs + methods
    lowerAsyncFunctions(prog);

    // Lower statement-level comptime if, with, and match across all functions (including hoisted methods/impls)
    cur = prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.right != null && !(cur.extLen > 0 && cur.left != null)) {
        this.curFn = cur;
        this.lamHead = null;
        this.localHead = null;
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
        this.lowerValueStructEqInNode(cur.right, 0);
        this.curFn = null;
      } else if (cur.kind == NodeKind.Metaclass || cur.kind == NodeKind.Entity) {
        cur.resolvedIdx = 0;
      }
      cur = cur.next;
    }
    let _a = alloc(0);
  }
}

export function elaborateProgram(prog: AstNode): void {
  setElabEnumVars(null);
  setLastCellBoxedFn(null);
  let elab = new Elaborator(prog);
  elab.run();
}
