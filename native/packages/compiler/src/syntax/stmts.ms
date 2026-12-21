// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { copyBytes } from "@modelscript/std/mem/bytes";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import {
  AstNode,
  CONTRACT_DECREASES,
  CONTRACT_ENSURE,
  CONTRACT_INVARIANT,
  CONTRACT_REQUIRE,
  LET_FLAG_USING,
  NodeKind,
  appendChild,
  makeCall,
  makeIdent,
  makeInt,
  newNode,
} from "../ir/ast";
import { TK_ANDAND, TK_EQ, TK_EQEQ, TK_OROR } from "../parse/tokens";
import { LEX_IDENT, LEX_INT } from "../parse/lexer";
import { CST_ERROR } from "../parse/cst";
import {
  cstIsNamedRule,
  CST_R_ANNOTATION,
  CST_R_ARG_LIST,
  CST_R_BLOCK,
  CST_R_BREAK_STMT,
  CST_R_CASE_ARM,
  CST_R_COMPTIME_IF_STMT,
  CST_R_CONTINUE_STMT,
  CST_R_CONTRACT_BLOCK,
  CST_R_CRITICAL_STMT,
  CST_R_DECREASES_STMT,
  CST_R_DEFAULT_ARM,
  CST_R_DERIVED_STMT,
  CST_R_DO_WHILE_STMT,
  CST_R_EFFECT_STMT,
  CST_R_ENSURE_STMT,
  CST_R_EXPR,
  CST_R_FOR_STMT,
  CST_R_IF_STMT,
  CST_R_INVARIANT_STMT,
  CST_R_JUMP_STMT,
  CST_R_LABEL_STMT,
  CST_R_LET_STMT,
  CST_R_MATCH_ARM,
  CST_R_PARAM_LIST,
  CST_R_PATTERN,
  CST_R_PATTERN_ATOM,
  CST_R_PREFIX_DECL,
  CST_R_REQUIRE_STMT,
  CST_R_RETURN_STMT,
  CST_R_SIG_CONTRACT_CLAUSE,
  CST_R_THROW_STMT,
  CST_R_TRY_BLOCK_STMT,
  CST_R_DELETE_STMT,
  CST_R_SIGNAL_STMT,
  CST_R_STMT,
  CST_R_STMT_EXPR,
  CST_R_SWITCH_STMT,
  CST_R_TYPE_REF,
  CST_R_USING_STMT,
  CST_R_WHEN_STMT,
  CST_R_WHILE_STMT,
  CST_R_WITH_STMT,
  TOK_KW_CONST,
  TOK_KW_ELSE,
  TOK_KW_ENSURE,
  TOK_KW_IF,
  TOK_KW_IN,
} from "../../gen/cst-kinds";

import { CstLoweringContext, CstNodeList, nextSwitchTempId } from "./helpers";
import {} from "./types";
import {} from "./members";
import {} from "./exprs";

export extend CstLoweringContext {
  // Classify a single pattern_atom for enum-switch detection:
  // 0=invalid, 1=int/negInt, 3=Enum.Variant or Variant(...), 4=Ident
  private classifySwitchCaseAtom(atomId: i32): i32 {
    let pav = this.children(atomId);
    if (pav.count == 1 && this.node(pav.items[0]).kind == LEX_INT) return 1;
    if (pav.count == 2 && this.litEq(pav.items[0], "-" as usize) && this.node(pav.items[1]).kind == LEX_INT) return 1;
    if (
      pav.count >= 3 &&
      this.node(pav.items[0]).kind == LEX_IDENT &&
      this.litEq(pav.items[1], "." as usize) &&
      this.node(pav.items[2]).kind == LEX_IDENT
    ) {
      return 3;
    }
    if (pav.count >= 3 && this.node(pav.items[0]).kind == LEX_IDENT && this.litEq(pav.items[1], "(" as usize)) {
      return 3;
    }
    if (pav.count == 1 && this.node(pav.items[0]).kind == LEX_IDENT) return 4;
    return 0;
  }

  // Classify a case_arm pattern/expr: 0=invalid, 1=int/negInt, 3=hasEnumOrCtor, 4=Ident
  private classifySwitchCasePattern(patId: i32): i32 {
    let pk = this.node(patId).kind;
    if (pk == LEX_INT) return 1;
    if (pk == LEX_IDENT) return 4;
    if (pk == CST_R_PATTERN) {
      let pv = this.children(patId);
      let seenAny = false;
      let hasEnum = false;
      for (let i = 0; i < pv.count; i++) {
        if (this.node(pv.items[i]).kind != CST_R_PATTERN_ATOM) continue;
        seenAny = true;
        let ak = this.classifySwitchCaseAtom(pv.items[i]);
        if (ak == 0) return 0;
        if (ak == 3) hasEnum = true;
      }
      if (!seenAny) return 0;
      if (hasEnum) return 3;
      return 1;
    }
    if (pk == CST_R_EXPR) {
      let ev = this.children(patId);
      if (ev.count == 1 && this.node(ev.items[0]).kind == LEX_INT) return 1;
      if (ev.count == 2 && this.litEq(ev.items[0], "-" as usize) && this.node(ev.items[1]).kind == LEX_INT) return 1;
      if (
        ev.count == 3 &&
        this.node(ev.items[0]).kind == LEX_IDENT &&
        this.litEq(ev.items[1], "." as usize) &&
        this.node(ev.items[2]).kind == LEX_IDENT
      ) {
        return 3;
      }
      if (ev.count == 1 && this.node(ev.items[0]).kind == LEX_IDENT) return 4;
      return 0;
    }
    return 0;
  }

  private tryLowerEnumSwitchAsMatchCst(id: i32, cv: CstNodeList): AstNode? {
    let hasEnumMemberCase = false;
    for (let i = 4; i < cv.count; i++) {
      let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (ck == CST_R_CASE_ARM) {
        let av = this.children(cid);
        let colonIdx = -1;
        for (let ci = 2; ci < av.count; ci++) {
          if (this.litEq(av.items[ci], ":" as usize)) {
            colonIdx = ci;
            break;
          }
        }
        if (colonIdx < 0) return null;
        let stmtCount = 0;
        for (let j = colonIdx + 1; j < av.count; j++) {
          if (this.node(av.items[j]).kind == CST_R_STMT) stmtCount += 1;
        }
        if (stmtCount == 0) return null;
        let patKind = this.classifySwitchCasePattern(av.items[1]);
        if (patKind == 0) return null;
        if (patKind == 3) hasEnumMemberCase = true;
      }
    }
    if (!hasEnumMemberCase) return null;

    let mNode = newNode(NodeKind.Match, 1, 1);
    this.setNodeSpan(mNode, id);
    if (cv.count >= 3) {
      mNode.left = this.lowerExprCst(cv.items[2]);
    }
    for (let i = 4; i < cv.count; i++) {
      let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (ck == CST_R_CASE_ARM) {
        let av = this.children(cid);
        let arm = newNode(NodeKind.Prop, 1, 1);
        this.setNodeSpan(arm, cid);
        this.lowerPatternIntoArm(av.items[1], arm);
        let colonIdx = 2;
        while (colonIdx < av.count && !this.litEq(av.items[colonIdx], ":" as usize)) {
          if (!this.litEq(av.items[colonIdx], "if" as usize)) {
            arm.extra = this.lowerExprCst(av.items[colonIdx]);
          }
          colonIdx += 1;
        }
        let armBlk = newNode(NodeKind.Block, 1, 1);
        this.setNodeSpan(armBlk, cid);
        for (let j = colonIdx + 1; j < av.count; j++) {
          if (this.node(av.items[j]).kind == CST_R_STMT) {
            appendChild(armBlk, this.lowerStmtCst(av.items[j]));
          }
        }
        arm.right = armBlk;
        appendChild(mNode, arm);
      } else if (ck == CST_R_DEFAULT_ARM) {
        let dv = this.children(cid);
        let arm = newNode(NodeKind.Prop, 1, 1);
        this.setNodeSpan(arm, cid);
        arm.op = 2;
        let defBlk = newNode(NodeKind.Block, 1, 1);
        this.setNodeSpan(defBlk, cid);
        for (let j = 2; j < dv.count; j++) {
          if (this.node(dv.items[j]).kind == CST_R_STMT) {
            appendChild(defBlk, this.lowerStmtCst(dv.items[j]));
          }
        }
        arm.right = defBlk;
        appendChild(mNode, arm);
      }
    }
    let swLoop = newNode(NodeKind.While, 1, 1);
    this.setNodeSpan(swLoop, id);
    swLoop.op = 1; // synthetic switch break-block (`break` exits switch; `continue` targets enclosing loop)
    let trueCond = newNode(NodeKind.Bool, 1, 1);
    trueCond.intVal = 1;
    swLoop.left = trueCond;
    let swLoopBody = newNode(NodeKind.Block, 1, 1);
    this.setNodeSpan(swLoopBody, id);
    appendChild(swLoopBody, mNode);
    swLoop.right = swLoopBody;
    return swLoop;
  }
  @alloc(ManualScratch)
  lowerStmtCst(id: i32): AstNode? {
    if (id < 0) return null;
    let k = this.node(id).kind;
    switch (k) {
      case CST_R_STMT: {
        let cv = this.children(id);
        if (cv.count == 0) return newNode(NodeKind.Block, 1, 1);
        let inner = cv.items[0];
        let ik = this.node(inner).kind;
        if (ik == CST_R_EXPR || ik == CST_R_STMT_EXPR) {
          let p = newNode(NodeKind.ExprStmt, 1, 1);
          this.setNodeSpan(p, inner);
          p.left = this.lowerExprCst(inner);
          return p;
        }
        if (this.node(inner).firstChild < 0 && this.litEq(inner, ";" as usize)) {
          return newNode(NodeKind.Block, 1, 1);
        }
        return this.lowerStmtCst(inner);
      }
      case CST_R_BLOCK:
        return this.lowerBlockCst(id);
      case CST_R_REQUIRE_STMT:
        return this.lowerContractStmtCst(id, CONTRACT_REQUIRE);
      case CST_R_ENSURE_STMT:
        return this.lowerContractStmtCst(id, CONTRACT_ENSURE);
      case CST_R_INVARIANT_STMT:
        return this.lowerContractStmtCst(id, CONTRACT_INVARIANT);
      case CST_R_DECREASES_STMT:
        return this.lowerContractStmtCst(id, CONTRACT_DECREASES);
      case CST_R_USING_STMT:
        return this.lowerUsingStmtCst(id);
      case CST_R_CRITICAL_STMT: {
        let cv = this.children(id);
        let blk = newNode(NodeKind.Block, 1, 1);
        this.setNodeSpan(blk, id);
        let ln = blk.line;
        let cl = blk.col;
        // Entry memory-ordering barrier: fence(0);
        let enterCall = makeCall(makeIdent("fence" as usize, 5, ln, cl), ln, cl);
        appendChild(enterCall, makeInt(0, ln, cl));
        let enterStmt = newNode(NodeKind.ExprStmt, ln, cl);
        enterStmt.left = enterCall;
        appendChild(blk, enterStmt);
        // Exit memory-ordering barrier on all exits (normal, return, break, continue): defer fence(0);
        let exitCall = makeCall(makeIdent("fence" as usize, 5, ln, cl), ln, cl);
        appendChild(exitCall, makeInt(0, ln, cl));
        let exitStmt = newNode(NodeKind.ExprStmt, ln, cl);
        exitStmt.left = exitCall;
        let defNode = newNode(NodeKind.Defer, ln, cl);
        defNode.left = exitStmt;
        appendChild(blk, defNode);
        // Lower critical block body preserving exact block scope
        for (let i = 1; i < cv.count; i++) {
          if (this.node(cv.items[i]).kind == CST_R_BLOCK) {
            let bodyBlk = this.lowerBlockCst(cv.items[i]);
            if (bodyBlk != null) appendChild(blk, bodyBlk);
            break;
          }
        }
        return blk;
      }
      case CST_R_SIGNAL_STMT:
      case CST_R_DERIVED_STMT: {
        let cv = this.children(id);
        let n = newNode(NodeKind.Signal if k == CST_R_SIGNAL_STMT else NodeKind.Derived, 1, 1);
        this.setNodeSpan(n, id);
        if (cv.count >= 2) {
          n.namePtr = this.textPtr(cv.items[1]);
          n.nameLen = this.textLen(cv.items[1]);
        }
        for (let i = 2; i < cv.count; i++) {
          let ck = this.node(cv.items[i]).kind;
          if (ck == CST_R_TYPE_REF) n.typeNode = this.lowerTypeRefCst(cv.items[i]);
          else if (ck == CST_R_EXPR) n.right = this.lowerExprCst(cv.items[i]);
        }
        return n;
      }
      case CST_R_EFFECT_STMT: {
        let cv = this.children(id);
        let n = newNode(NodeKind.Effect, 1, 1);
        this.setNodeSpan(n, id);
        for (let i = 1; i < cv.count; i++) {
          if (this.node(cv.items[i]).kind == CST_R_BLOCK) {
            n.right = this.lowerBlockCst(cv.items[i]);
            break;
          }
        }
        return n;
      }
      case CST_R_PREFIX_DECL:
        return this.lowerPrefixDeclCst(id);
      case CST_R_IF_STMT:
      case CST_R_COMPTIME_IF_STMT:
        return this.lowerIfStmtCst(id);
      case CST_R_LET_STMT: {
        let cv = this.children(id);
        let n = newNode(NodeKind.Let, 1, 1);
        this.setNodeSpan(n, id);
        let idx = 0;
        let annHead: AstNode? = null;
        while (idx < cv.count && this.node(cv.items[idx]).kind == CST_R_ANNOTATION) {
          let ap = this.lowerAnnotationCst(cv.items[idx]);
          if (ap != null) {
            ap.next = annHead;
            annHead = ap;
          }
          idx += 1;
        }
        if (annHead != null) n.extra = annHead;
        // idx now points to `let` / `const`, idx + 1 to name/pattern
        let isConst = idx < cv.count && this.tokIs(cv.items[idx], TOK_KW_CONST);
        if (idx + 1 < cv.count) {
          let patId = cv.items[idx + 1];
          let pk = this.node(patId).kind;
          if (pk == CST_R_PATTERN || pk == CST_R_PATTERN_DESTRUCTURE) {
            this.lowerPatternDestructureInto(patId, n);
          } else {
            n.namePtr = this.textPtr(patId);
            n.nameLen = this.textLen(patId);
          }
        }
        for (let i = idx + 2; i < cv.count; i++) {
          let ck = this.node(cv.items[i]).kind;
          if (ck == CST_R_TYPE_REF) n.typeNode = this.lowerTypeRefCst(cv.items[i]);
          else if (ck == CST_R_EXPR) n.right = this.lowerExprCst(cv.items[i]);
        }
        if (isConst && n.right != null) n.intVal = 1;
        return n;
      }
      case CST_R_THROW_STMT: {
        let cv = this.children(id);
        let p = newNode(NodeKind.Throw, 1, 1);
        this.setNodeSpan(p, id);
        if (cv.count >= 2 && this.node(cv.items[1]).kind == CST_R_EXPR) {
          p.left = this.lowerExprCst(cv.items[1]);
        }
        return p;
      }
      case CST_R_TRY_BLOCK_STMT: {
        let cv = this.children(id);
        let tryBlk: AstNode? = null;
        let catchBlk: AstNode? = null;
        let finallyBlk: AstNode? = null;
        let errNamePtr: usize = 0;
        let errNameLen = 0;
        let section = 0; // 0 = try, 1 = after try, 2 = catch, 3 = finally
        let i = 0;
        while (i < cv.count) {
          let cid = cv.items[i];
          let ck = this.node(cid).kind;
          if (ck == CST_R_BLOCK) {
            if (section == 0) {
              tryBlk = this.lowerBlockCst(cid);
              section = 1;
            } else if (section == 2) {
              catchBlk = this.lowerBlockCst(cid);
            } else if (section == 3) {
              finallyBlk = this.lowerBlockCst(cid);
            }
          } else if (section >= 1 && this.litEq(cid, "catch" as usize)) {
            section = 2;
          } else if (section >= 1 && this.litEq(cid, "finally" as usize)) {
            section = 3;
          } else if (section == 2 && this.litEq(cid, "(" as usize) && i + 1 < cv.count) {
            let varTok = cv.items[i + 1];
            errNamePtr = this.textPtr(varTok);
            errNameLen = this.textLen(varTok);
            i += 2;
            continue;
          }
          i += 1;
        }
        let inner: AstNode? = null;
        if (catchBlk != null) {
          let tn = newNode(NodeKind.Try, 1, 1);
          this.setNodeSpan(tn, id);
          tn.op = 3; // block `try { ... } catch [(e)] { ... }`
          tn.left = tryBlk;
          tn.right = catchBlk;
          tn.namePtr = errNamePtr;
          tn.nameLen = errNameLen;
          inner = tn;
        } else {
          inner = tryBlk;
        }
        if (finallyBlk != null) {
          let outer = newNode(NodeKind.Block, 1, 1);
          this.setNodeSpan(outer, id);
          let defNode = newNode(NodeKind.Defer, 1, 1);
          this.setNodeSpan(defNode, id);
          defNode.op = 0; // unconditional `defer` runs on normal exit, catch, throw, return, break, continue
          defNode.left = finallyBlk;
          appendChild(outer, defNode);
          if (inner != null) appendChild(outer, inner);
          return outer;
        }
        if (inner != null) return inner;
        return newNode(NodeKind.Block, 1, 1);
      }
      case CST_R_DELETE_STMT: {
        let cv = this.children(id);
        let dn = newNode(NodeKind.DeleteStmt, 1, 1);
        this.setNodeSpan(dn, id);
        for (let i = 1; i < cv.count; i++) {
          let ck = this.node(cv.items[i]).kind;
          if (ck == CST_R_TYPE_REF) dn.extra = this.lowerTypeRefCst(cv.items[i]);
          else if (ck == CST_R_EXPR) dn.left = this.lowerExprCst(cv.items[i]);
        }
        return dn;
      }
      case CST_R_RETURN_STMT: {
        let cv = this.children(id);
        let p = newNode(NodeKind.Return, 1, 1);
        this.setNodeSpan(p, id);
        if (cv.count >= 2 && this.node(cv.items[1]).kind == CST_R_EXPR) {
          p.left = this.lowerExprCst(cv.items[1]);
        }
        return p;
      }
      case CST_R_DO_WHILE_STMT: {
        let cv = this.children(id);
        let bodyBlk: AstNode? = null;
        let condExpr: AstNode? = null;
        for (let i = 0; i < cv.count; i++) {
          let ck = this.node(cv.items[i]).kind;
          if (ck == CST_R_BLOCK && bodyBlk == null) bodyBlk = this.lowerBlockCst(cv.items[i]);
          else if (ck == CST_R_EXPR && condExpr == null) condExpr = this.lowerExprCst(cv.items[i]);
        }
        let tid = nextSwitchTempId();
        let nameBuf = alloc(24) as u8*;
        nameBuf[0] = '_' as u8;
        nameBuf[1] = '_' as u8;
        nameBuf[2] = 'd' as u8;
        nameBuf[3] = 'w' as u8;
        let np = 4;
        let v = tid;
        if (v == 0) {
          nameBuf[np] = '0' as u8;
          np += 1;
        } else {
          let scMark = scratchMark();
          let rev = scratchAlloc(12) as u8*;
          let rc = 0;
          while (v > 0) {
            rev[rc] = (('0' as i32) + (v % 10)) as u8;
            rc += 1;
            v = v / 10;
          }
          while (rc > 0) {
            rc -= 1;
            nameBuf[np] = rev[rc];
            np += 1;
          }
          scratchReset(scMark);
        }
        nameBuf[np] = 0 as u8;
        let ln = 1;
        let cl = 1;
        let outer = newNode(NodeKind.Block, ln, cl);
        this.setNodeSpan(outer, id);
        let initLet = newNode(NodeKind.Let, outer.line, outer.col);
        initLet.fileId = outer.fileId;
        initLet.namePtr = nameBuf as usize;
        initLet.nameLen = np;
        let tNode = newNode(NodeKind.Bool, outer.line, outer.col);
        tNode.intVal = 1;
        initLet.right = tNode;
        appendChild(outer, initLet);

        let wCond = newNode(NodeKind.Binary, outer.line, outer.col);
        wCond.op = TK_OROR;
        let flagCond = makeIdent(nameBuf as usize, np, outer.line, outer.col);
        wCond.left = flagCond;
        let fNodeCond = newNode(NodeKind.Bool, outer.line, outer.col);
        fNodeCond.intVal = 0;
        wCond.right = condExpr if condExpr != null else fNodeCond;

        let clearAsg = newNode(NodeKind.Assign, outer.line, outer.col);
        clearAsg.op = TK_EQ;
        let clearStmt = newNode(NodeKind.ExprStmt, outer.line, outer.col);
        clearAsg.left = makeIdent(nameBuf as usize, np, outer.line, outer.col);
        let fNode = newNode(NodeKind.Bool, outer.line, outer.col);
        fNode.intVal = 0;
        clearAsg.right = fNode;
        clearStmt.left = clearAsg;

        let wBody = newNode(NodeKind.Block, outer.line, outer.col);
        appendChild(wBody, clearStmt);
        if (bodyBlk != null) appendChild(wBody, bodyBlk);

        let wNode = newNode(NodeKind.While, outer.line, outer.col);
        wNode.fileId = outer.fileId;
        wNode.left = wCond;
        wNode.right = wBody;
        appendChild(outer, wNode);
        return outer;
      }
      case CST_R_WHILE_STMT: {
        let cv = this.children(id);
        let n = newNode(NodeKind.While, 1, 1);
        this.setNodeSpan(n, id);
        for (let i = 0; i < cv.count; i++) {
          let ck = this.node(cv.items[i]).kind;
          if (ck == CST_R_EXPR) n.left = this.lowerExprCst(cv.items[i]);
          else if (ck == CST_R_STMT) n.right = this.lowerStmtCst(cv.items[i]);
        }
        return n;
      }
      case CST_R_FOR_STMT: {
        let cv = this.children(id);
        // Check `for ([let] pattern in expr) stmt`
        let inIdx = -1;
        if (cv.count >= 6 && this.tokIs(cv.items[3], TOK_KW_IN)) inIdx = 3;
        else if (cv.count >= 7 && this.tokIs(cv.items[4], TOK_KW_IN)) inIdx = 4;
        if (inIdx > 0) {
          let fn2 = newNode(NodeKind.ForIn, 1, 1);
          this.setNodeSpan(fn2, id);
          let patId = cv.items[inIdx - 1];
          let pk2 = this.node(patId).kind;
          if (pk2 == CST_R_PATTERN || pk2 == CST_R_PATTERN_DESTRUCTURE) {
            this.lowerPatternDestructureInto(patId, fn2);
          } else {
            fn2.namePtr = this.textPtr(patId);
            fn2.nameLen = this.textLen(patId);
          }
          fn2.left = this.lowerExprCst(cv.items[inIdx + 1]);
          fn2.right = this.lowerStmtCst(cv.items[cv.count - 1]);
          return fn2;
        }
        let n = newNode(NodeKind.For, 1, 1);
        this.setNodeSpan(n, id);
        // Walk `for ( init ; cond ; step ) body`
        let i = 2; // skip `for`, `(`
        let bodyId = cv.items[cv.count - 1];
        let limit = cv.count - 2; // before `)`
        if (i < limit) {
          let ck = this.node(cv.items[i]).kind;
          if (ck == CST_R_LET_STMT) {
            n.extra = this.lowerStmtCst(cv.items[i]);
            i += 1;
          } else if (ck == CST_R_EXPR) {
            let es = newNode(NodeKind.ExprStmt, 1, 1);
            es.left = this.lowerExprCst(cv.items[i]);
            n.extra = es;
            i += 1;
            if (i < limit && this.litEq(cv.items[i], ";" as usize)) i += 1;
          } else if (this.litEq(cv.items[i], ";" as usize)) {
            i += 1;
          }
        }
        if (i < limit && this.node(cv.items[i]).kind == CST_R_EXPR) {
          n.left = this.lowerExprCst(cv.items[i]);
          i += 1;
        }
        if (i < limit && this.litEq(cv.items[i], ";" as usize)) i += 1;
        if (i < limit && this.node(cv.items[i]).kind == CST_R_EXPR) {
          n.right = this.lowerExprCst(cv.items[i]);
        }
        n.firstChild = this.lowerStmtCst(bodyId);
        return n;
      }
      case CST_R_SWITCH_STMT: {
        let cv = this.children(id);
        for (let mi = 4; mi < cv.count; mi++) {
          if (this.node(cv.items[mi]).kind == CST_R_MATCH_ARM) return this.lowerMatchCst(id);
        }
        let enumMatchNode = this.tryLowerEnumSwitchAsMatchCst(id, cv);
        if (enumMatchNode != null) return enumMatchNode;
        let swBlk = newNode(NodeKind.Block, 1, 1);
        this.setNodeSpan(swBlk, id);
        let scrutinee: AstNode? = this.lowerExprCst(cv.items[2]) if cv.count >= 3 else newNode(NodeKind.Int, 1, 1);
        let swId = nextSwitchTempId();
        let swNameBuf = alloc(20) as u8*;
        swNameBuf[0] = '_' as u8;
        swNameBuf[1] = 's' as u8;
        swNameBuf[2] = 'w' as u8;
        swNameBuf[3] = '_' as u8;
        let swNameLen = 4;
        if (swId == 0) {
          swNameBuf[swNameLen] = '0' as u8;
          swNameLen += 1;
        } else {
          let scMark = scratchMark();
          let tmpDigits = scratchAlloc(12) as u8*;
          let dc = 0;
          let v = swId;
          while (v > 0) {
            tmpDigits[dc] = ('0' + (v % 10)) as u8;
            v = v / 10;
            dc += 1;
          }
          while (dc > 0) {
            dc -= 1;
            swNameBuf[swNameLen] = tmpDigits[dc];
            swNameLen += 1;
          }
          scratchReset(scMark);
        }
        swNameBuf[swNameLen] = 0u8;
        let swNamePtr = swNameBuf as usize;
        let lsw = newNode(NodeKind.Let, 1, 1);
        lsw.namePtr = swNamePtr;
        lsw.nameLen = swNameLen;
        lsw.right = scrutinee;
        appendChild(swBlk, lsw);

        let rootIf: AstNode? = null;
        let lastIf: AstNode? = null;
        let pendingCmp: AstNode? = null;
        let defaultBlk: AstNode? = null;
        for (let i = 4; i < cv.count; i++) {
          let cid = cv.items[i];
          let ck = this.node(cid).kind;
          if (ck == CST_R_CASE_ARM) {
            let av = this.children(cid);
            let colonIdx = 2;
            let guardExpr: AstNode? = null;
            while (colonIdx < av.count && !this.litEq(av.items[colonIdx], ":" as usize)) {
              if (!this.litEq(av.items[colonIdx], "if" as usize)) {
                guardExpr = this.lowerExprCst(av.items[colonIdx]);
              }
              colonIdx += 1;
            }
            let armBlk = newNode(NodeKind.Block, 1, 1);
            for (let j = colonIdx + 1; j < av.count; j++) {
              if (this.node(av.items[j]).kind == CST_R_STMT) {
                let armSt = this.lowerStmtCst(av.items[j]);
                appendChild(armBlk, armSt);
              }
            }
            let cmp: AstNode? = null;
            if (av.count >= 2 && this.node(av.items[1]).kind == CST_R_PATTERN) {
              let pv = this.children(av.items[1]);
              for (let pi = 0; pi < pv.count; pi++) {
                if (this.node(pv.items[pi]).kind != CST_R_PATTERN_ATOM) continue;
                let atomVal = this.lowerPatternAtomExprCst(pv.items[pi]);
                let idSw = newNode(NodeKind.Ident, 1, 1);
                idSw.namePtr = swNamePtr;
                idSw.nameLen = swNameLen;
                let eqN = newNode(NodeKind.Binary, 1, 1);
                eqN.op = TK_EQEQ;
                eqN.left = idSw;
                eqN.right = atomVal;
                if (cmp == null) cmp = eqN;
                else {
                  let orN = newNode(NodeKind.Binary, 1, 1);
                  orN.op = TK_OROR;
                  orN.left = cmp;
                  orN.right = eqN;
                  cmp = orN;
                }
              }
            } else {
              let caseVal: AstNode? = this.lowerExprCst(av.items[1]) if av.count >= 2 else newNode(NodeKind.Int, 1, 1);
              let idSw = newNode(NodeKind.Ident, 1, 1);
              idSw.namePtr = swNamePtr;
              idSw.nameLen = swNameLen;
              let cmpN = newNode(NodeKind.Binary, 1, 1);
              cmpN.op = TK_EQEQ;
              cmpN.left = idSw;
              cmpN.right = caseVal;
              cmp = cmpN;
            }
            if (cmp == null) cmp = newNode(NodeKind.Int, 1, 1);
            if (guardExpr != null) {
              let andN = newNode(NodeKind.Binary, 1, 1);
              andN.op = TK_ANDAND;
              andN.left = cmp;
              andN.right = guardExpr;
              cmp = andN;
            }
            if (pendingCmp != null) {
              let orN = newNode(NodeKind.Binary, 1, 1);
              orN.op = TK_OROR;
              orN.left = pendingCmp;
              orN.right = cmp;
              cmp = orN;
              pendingCmp = null;
            }
            if (armBlk.firstChild == null) {
              pendingCmp = cmp;
              continue;
            }
            let ifN = newNode(NodeKind.If, 1, 1);
            ifN.left = cmp;
            ifN.right = armBlk;
            if (lastIf == null) rootIf = ifN;
            else lastIf.extra = ifN;
            lastIf = ifN;
          } else if (ck == CST_R_DEFAULT_ARM) {
            pendingCmp = null;
            let dv = this.children(cid);
            let db = newNode(NodeKind.Block, 1, 1);
            for (let j = 2; j < dv.count; j++) {
              if (this.node(dv.items[j]).kind == CST_R_STMT) {
                let defSt = this.lowerStmtCst(dv.items[j]);
                appendChild(db, defSt);
              }
            }
            defaultBlk = db;
          }
        }
        if (lastIf != null) {
          if (defaultBlk != null) lastIf.extra = defaultBlk;
        }
        let swLoop = newNode(NodeKind.While, 1, 1);
        this.setNodeSpan(swLoop, id);
        swLoop.op = 1; // synthetic switch break-block (`break` exits switch; `continue` targets enclosing loop)
        let trueCond = newNode(NodeKind.Bool, 1, 1);
        trueCond.intVal = 1;
        swLoop.left = trueCond;
        let swLoopBody = newNode(NodeKind.Block, 1, 1);
        this.setNodeSpan(swLoopBody, id);
        if (rootIf != null) appendChild(swLoopBody, rootIf);
        else if (defaultBlk != null) appendChild(swLoopBody, defaultBlk);
        swLoop.right = swLoopBody;
        appendChild(swBlk, swLoop);
        return swBlk;
      }
      case CST_R_WHEN_STMT: {
        let cv = this.children(id);
        let n = newNode(NodeKind.If, 1, 1);
        this.setNodeSpan(n, id);
        n.op = 1; // when marker
        for (let i = 0; i < cv.count; i++) {
          let ck = this.node(cv.items[i]).kind;
          if (ck == CST_R_EXPR && n.left == null) n.left = this.lowerExprCst(cv.items[i]);
          else if (ck == CST_R_BLOCK && n.right == null) n.right = this.lowerBlockCst(cv.items[i]);
        }
        return n;
      }
      case CST_R_WITH_STMT: {
        let cv = this.children(id);
        let wNode = newNode(NodeKind.With, 1, 1);
        this.setNodeSpan(wNode, id);
        if (cv.count >= 5) {
          wNode.left = this.lowerExprCst(cv.items[2]);
          wNode.right = this.lowerBlockCst(cv.items[4]);
        }
        return wNode;
      }
      case CST_R_BREAK_STMT: {
        let cv = this.children(id);
        let p = newNode(NodeKind.Break, 1, 1);
        this.setNodeSpan(p, id);
        if (cv.count >= 3 && this.node(cv.items[1]).kind == LEX_IDENT) {
          p.namePtr = this.textPtr(cv.items[1]);
          p.nameLen = this.textLen(cv.items[1]);
        }
        return p;
      }
      case CST_R_CONTINUE_STMT: {
        let cv = this.children(id);
        let p = newNode(NodeKind.Continue, 1, 1);
        this.setNodeSpan(p, id);
        if (cv.count >= 3 && this.node(cv.items[1]).kind == LEX_IDENT) {
          p.namePtr = this.textPtr(cv.items[1]);
          p.nameLen = this.textLen(cv.items[1]);
        }
        return p;
      }
      case CST_R_LABEL_STMT: {
        let cv = this.children(id);
        let lNode = newNode(NodeKind.Label, 1, 1);
        this.setNodeSpan(lNode, id);
        if (cv.count >= 1) {
          lNode.namePtr = this.textPtr(cv.items[0]);
          lNode.nameLen = this.textLen(cv.items[0]);
        }
        for (let i = 1; i < cv.count; i++) {
          if (this.node(cv.items[i]).kind == CST_R_PARAM_LIST) {
            this.lowerParamListInto(cv.items[i], lNode);
          }
        }
        return lNode;
      }
      case CST_R_JUMP_STMT: {
        let cv = this.children(id);
        let jn = newNode(NodeKind.Jump, 1, 1);
        this.setNodeSpan(jn, id);
        let i = 1;
        if (i < cv.count) {
          jn.namePtr = this.textPtr(cv.items[i]);
          jn.nameLen = this.textLen(cv.items[i]);
          i += 1;
        }
        if (i < cv.count && this.litEq(cv.items[i], "(" as usize)) {
          i += 1;
          if (i < cv.count && this.node(cv.items[i]).kind == CST_R_ARG_LIST) {
            this.lowerArgListInto(cv.items[i], jn);
            i += 1;
          }
          if (i < cv.count && this.litEq(cv.items[i], ")" as usize)) i += 1;
        }
        if (i < cv.count && this.tokIs(cv.items[i], TOK_KW_IF)) {
          i += 1;
          if (i < cv.count && !this.tokIs(cv.items[i], TOK_KW_ELSE)) {
            jn.left = this.lowerExprCst(cv.items[i]);
            i += 1;
          }
          if (i < cv.count && this.tokIs(cv.items[i], TOK_KW_ELSE)) i += 1;
          if (i < cv.count) {
            jn.extPtr = this.textPtr(cv.items[i]);
            jn.extLen = this.textLen(cv.items[i]);
            i += 1;
          }
          if (i < cv.count && this.litEq(cv.items[i], "(" as usize)) {
            let elseBlk = newNode(NodeKind.Block, 1, 1);
            i += 1;
            if (i < cv.count && this.node(cv.items[i]).kind == CST_R_ARG_LIST) {
              this.lowerArgListInto(cv.items[i], elseBlk);
            }
            jn.right = elseBlk;
          }
        }
        return jn;
      }
      default:
        return newNode(NodeKind.Block, 1, 1);
    }
  }

  lowerBlockStmtsInto(nodeId: i32, blkNode: AstNode): void {
    let ch = this.node(nodeId).firstChild;
    while (ch >= 0) {
      let cn = this.node(ch);
      if (cn.kind == CST_R_STMT) {
        appendChild(blkNode, this.lowerStmtCst(ch));
      } else if (cn.kind == CST_R_EXPR || cn.kind == CST_R_STMT_EXPR) {
        let es = newNode(NodeKind.ExprStmt, 1, 1);
        this.setNodeSpan(es, ch);
        es.left = this.lowerExprCst(ch);
        appendChild(blkNode, es);
      } else if (cn.kind != CST_ERROR && cn.firstChild >= 0 && !cstIsNamedRule(cn.kind)) {
        this.lowerBlockStmtsInto(ch, blkNode);
      }
      ch = cn.nextSibling;
    }
  }

  lowerBlockCst(blkId: i32): AstNode {
    let blkNode = newNode(NodeKind.Block, 1, 1);
    this.setNodeSpan(blkNode, blkId);
    this.lowerBlockStmtsInto(blkId, blkNode);
    // Attach parameterless `label:` directly onto an immediately following loop node.
    let prev: AstNode? = null;
    let cur = blkNode.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      if (
        cur.kind == NodeKind.Label &&
        cur.firstChild == null &&
        cur.nameLen > 0 &&
        nxt != null &&
        (nxt.kind == NodeKind.For || nxt.kind == NodeKind.ForIn || nxt.kind == NodeKind.While)
      ) {
        nxt.extPtr = cur.namePtr;
        nxt.extLen = cur.nameLen;
        if (prev == null) blkNode.firstChild = nxt;
        else prev.next = nxt;
        prev = nxt;
        cur = nxt.next;
        continue;
      }
      prev = cur;
      cur = nxt;
    }
    return blkNode;
  }

  lowerContractBlockCst(blkId: i32): AstNode {
    let blk = newNode(NodeKind.Block, 1, 1);
    this.setNodeSpan(blk, blkId);
    let ch = this.node(blkId).firstChild;
    while (ch >= 0) {
      let cn = this.node(ch);
      if (cn.kind == CST_R_IF_STMT || cn.kind == CST_R_FOR_STMT || cn.kind == CST_R_LET_STMT) {
        appendChild(blk, this.lowerStmtCst(ch));
      } else if (cn.kind == CST_R_EXPR) {
        let es = newNode(NodeKind.ExprStmt, 1, 1);
        this.setNodeSpan(es, ch);
        es.left = this.lowerExprCst(ch);
        appendChild(blk, es);
      } else if (cn.kind != CST_ERROR && cn.firstChild >= 0 && !cstIsNamedRule(cn.kind)) {
        let inner = this.lowerContractBlockCst(ch);
        let ic = inner.firstChild;
        while (ic != null) {
          let nxt = ic.next;
          ic.next = null;
          appendChild(blk, ic);
          ic = nxt;
        }
      }
      ch = cn.nextSibling;
    }
    return blk;
  }

  lowerContractStmtCst(id: i32, kindOp: i32): AstNode {
    let cn = newNode(NodeKind.Contract, 1, 1);
    this.setNodeSpan(cn, id);
    cn.op = kindOp;
    let cv = this.children(id);
    for (let i = 0; i < cv.count; i++) {
      let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (ck == CST_R_CONTRACT_BLOCK) {
        cn.left = this.lowerContractBlockCst(cid);
        cn.intVal = 1; // block form
        break;
      } else if (ck == CST_R_EXPR) {
        cn.left = this.lowerExprCst(cid);
        cn.intVal = 0; // single-expr form
        break;
      }
    }
    return cn;
  }

  lowerSigContractClauseCst(id: i32): AstNode? {
    let cv = this.children(id);
    let kindOp = CONTRACT_REQUIRE;
    let payload: AstNode? = null;
    for (let i = 0; i < cv.count; i++) {
      let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (this.tokIs(cid, TOK_KW_ENSURE) || this.litEq(cid, "ensure" as usize)) {
        kindOp = CONTRACT_ENSURE;
      } else if (ck == CST_R_CONTRACT_BLOCK) {
        payload = this.lowerContractBlockCst(cid);
      }
    }
    if (payload == null) return null;
    let cn = newNode(NodeKind.Contract, 1, 1);
    this.setNodeSpan(cn, id);
    cn.op = kindOp;
    cn.intVal = 1;
    cn.left = payload;
    return cn;
  }

  lowerUsingStmtCst(id: i32): AstNode {
    let ln = newNode(NodeKind.Let, 1, 1);
    this.setNodeSpan(ln, id);
    ln.op = LET_FLAG_USING;
    let cv = this.children(id);
    // [ "using", ident, (":", type_ref)?, "=", expr, ";" ]
    if (cv.count >= 2) {
      ln.namePtr = this.textPtr(cv.items[1]);
      ln.nameLen = this.textLen(cv.items[1]);
    }
    for (let i = 2; i < cv.count; i++) {
      let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (ck == CST_R_TYPE_REF) ln.typeNode = this.lowerTypeRefCst(cid);
      else if (ck == CST_R_EXPR) ln.right = this.lowerExprCst(cid);
    }
    return ln;
  }
}
