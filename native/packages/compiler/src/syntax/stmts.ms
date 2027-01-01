// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import {
  AstNode,
  BLOCK_FLAG_THREADED,
  BLOCK_FLAG_UNSAFE,
  CONTRACT_DECREASES,
  CONTRACT_ENSURE,
  CONTRACT_INVARIANT,
  CONTRACT_REQUIRE,
  FOR_FLAG_AWAIT,
  NodeKind,
  appendChild,
  makeIdent,
  newNode,
} from "../ir/ast";
import { TK_ANDAND, TK_EQ, TK_EQEQ, TK_OROR } from "../parse/tokens";
import { LEX_IDENT, LEX_INT } from "../parse/lexer";
import { CST_ERROR } from "../parse/cst";
import {
  cstIsNamedRule,
  CST_R_ANNOTATED_SWITCH_STMT,
  CST_R_ANNOTATION,
  CST_R_ARG_LIST,
  CST_R_ASM_OPERAND,
  CST_R_ASM_STMT,
  CST_R_BLOCK,
  CST_R_BREAK_STMT,
  CST_R_CASE_ARM,
  CST_R_COMPTIME_IF_STMT,
  CST_R_CONTINUE_STMT,
  CST_R_CONTRACT_BLOCK,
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
  CST_R_QUOTE_SPLICE_STMT,
  CST_R_REQUIRE_STMT,
  CST_R_RETURN_STMT,
  CST_R_YIELD_STMT,
  CST_R_SIG_CONTRACT_CLAUSE,
  CST_R_THROW_STMT,
  CST_R_TRY_BLOCK_STMT,
  CST_R_UNSAFE_STMT,
  CST_R_SIGNAL_STMT,
  CST_R_STMT,
  CST_R_STMT_EXPR,
  CST_R_SWITCH_STMT,
  CST_R_SYNC_STMT,
  CST_R_TYPE_REF,
  CST_R_WHEN_STMT,
  CST_R_WHILE_STMT,
  CST_F_ARGS,
  CST_F_BODY,
  CST_F_CATCH_BODY,
  CST_F_CONDITION,
  CST_F_ELSE_ARGS,
  CST_F_ELSE_TARGET,
  CST_F_ERR_VAR,
  CST_F_EXPR,
  CST_F_FINALLY_BODY,
  CST_F_GUARD,
  CST_F_IN_EXPR,
  CST_F_INIT,
  CST_F_ITER,
  CST_F_LABEL,
  CST_F_NAME,
  CST_F_OUT_VAR,
  CST_F_PARAMS,
  CST_F_PATTERN,
  CST_F_REG,
  CST_F_SCRUTINEE,
  CST_F_STEP,
  CST_F_TARGET,
  CST_F_TARGETS,
  CST_F_TEMPLATE,
  CST_F_TRY_BODY,
  CST_F_TYPE,
  CST_F_VALUE,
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
    unsafe { if (pav.count == 1 && this.node(pav.items[0]).kind == LEX_INT) return 1;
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
    if (pav.count == 1 && this.node(pav.items[0]).kind == LEX_IDENT) return 4; }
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
        unsafe { if (this.node(pv.items[i]).kind != CST_R_PATTERN_ATOM) continue; }
        seenAny = true;
        unsafe { let ak = this.classifySwitchCaseAtom(pv.items[i]);
        if (ak == 0) return 0;
        if (ak == 3) hasEnum = true; }
      }
      if (!seenAny) return 0;
      if (hasEnum) return 3;
      return 1;
    }
    if (pk == CST_R_EXPR) {
      let ev = this.children(patId);
      unsafe { if (ev.count == 1 && this.node(ev.items[0]).kind == LEX_INT) return 1;
      if (ev.count == 2 && this.litEq(ev.items[0], "-" as usize) && this.node(ev.items[1]).kind == LEX_INT) return 1;
      if (
        ev.count == 3 &&
        this.node(ev.items[0]).kind == LEX_IDENT &&
        this.litEq(ev.items[1], "." as usize) &&
        this.node(ev.items[2]).kind == LEX_IDENT
      ) {
        return 3;
      }
      if (ev.count == 1 && this.node(ev.items[0]).kind == LEX_IDENT) return 4; }
      return 0;
    }
    return 0;
  }

  private tryLowerEnumSwitchAsMatchCst(id: i32, cv: CstNodeList): AstNode? {
    let hasEnumMemberCase = false;
    for (let i = 0; i < cv.count; i++) {
      unsafe { let cid = cv.items[i];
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
        let cPatId = this.childByField(cid, CST_F_PATTERN);
        if (cPatId < 0) return null;
        let patKind = this.classifySwitchCasePattern(cPatId);
        if (patKind == 0) return null;
        if (patKind == 3) hasEnumMemberCase = true;
      } }
    }
    if (!hasEnumMemberCase) return null;

    let mNode = newNode(NodeKind.Match, 1, 1);
    this.setNodeSpan(mNode, id);
    let scrId = this.childByField(id, CST_F_SCRUTINEE);
    if (scrId >= 0) {
      mNode.left = this.lowerExprCst(scrId);
    }
    for (let i = 0; i < cv.count; i++) {
      unsafe { let cid = cv.items[i];
      let ck = this.node(cid).kind;
      if (ck == CST_R_CASE_ARM) {
        let av = this.children(cid);
        let arm = newNode(NodeKind.Prop, 1, 1);
        this.setNodeSpan(arm, cid);
        let cPatId = this.childByField(cid, CST_F_PATTERN);
        if (cPatId >= 0) this.lowerPatternIntoArm(cPatId, arm);
        let guardId = this.childByField(cid, CST_F_GUARD);
        if (guardId >= 0) arm.extra = this.lowerExprCst(guardId);
        let armBlk = newNode(NodeKind.Block, 1, 1);
        this.setNodeSpan(armBlk, cid);
        for (let j = 0; j < av.count; j++) {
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
        for (let j = 0; j < dv.count; j++) {
          if (this.node(dv.items[j]).kind == CST_R_STMT) {
            appendChild(defBlk, this.lowerStmtCst(dv.items[j]));
          }
        }
        arm.right = defBlk;
        appendChild(mNode, arm);
      } }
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
  lowerStmtCst(id: i32): AstNode? {
    if (id < 0) return null;
    let k = this.node(id).kind;
    switch (k) {
      case CST_R_STMT: {
        let cv = this.children(id);
        if (cv.count == 0) return newNode(NodeKind.Block, 1, 1);
        unsafe { let inner = cv.items[0];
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
        return this.lowerStmtCst(inner); }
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
      case CST_R_SYNC_STMT: {
        let sn = newNode(NodeKind.SyncStmt, 1, 1);
        this.setNodeSpan(sn, id);
        let targetsId = this.childByField(id, CST_F_TARGETS);
        if (targetsId >= 0) this.lowerArgListInto(targetsId, sn);
        let bodyId = this.childByField(id, CST_F_BODY);
        if (bodyId >= 0) sn.right = this.lowerBlockCst(bodyId);
        return sn;
      }
      case CST_R_QUOTE_SPLICE_STMT: {
        let sp = newNode(NodeKind.QuoteSplice, 1, 1);
        this.setNodeSpan(sp, id);
        sp.op = 2; // statement list splice `$...expr;`
        let exprId = this.childByField(id, CST_F_EXPR);
        if (exprId >= 0) sp.left = this.lowerExprCst(exprId);
        return sp;
      }
      case CST_R_UNSAFE_STMT: {
        let bodyId = this.childByField(id, CST_F_BODY);
        if (bodyId >= 0) {
          let bodyBlk = this.lowerBlockCst(bodyId);
          bodyBlk.op = bodyBlk.op | BLOCK_FLAG_UNSAFE;
          return bodyBlk;
        }
        let emptyBlk = newNode(NodeKind.Block, 1, 1);
        this.setNodeSpan(emptyBlk, id);
        emptyBlk.op = BLOCK_FLAG_UNSAFE;
        return emptyBlk;
      }
      case CST_R_ASM_STMT: {
        let n = newNode(NodeKind.InlineAsm, 1, 1);
        this.setNodeSpan(n, id);
        let tplId = this.childByField(id, CST_F_TEMPLATE);
        if (tplId >= 0) {
          unsafe {
            let lenOut = (this.lcBuf + 20) as i32*;
            n.extPtr = this.unquote(tplId, lenOut);
            n.extLen = lenOut[0];
          }
        }
        let cv = this.children(id);
        for (let oi = 0; oi < cv.count; oi += 1) {
          unsafe {
            let oid = cv.items[oi];
            if (this.node(oid).kind != CST_R_ASM_OPERAND) continue;
            let op = newNode(NodeKind.AsmOperand, 1, 1);
            this.setNodeSpan(op, oid);
            let regId = this.childByField(oid, CST_F_REG);
            if (regId >= 0) {
              op.namePtr = this.textPtr(regId);
              op.nameLen = this.textLen(regId);
            }
            let inId = this.childByField(oid, CST_F_IN_EXPR);
            if (inId >= 0) op.left = this.lowerExprCst(inId);
            let outId = this.childByField(oid, CST_F_OUT_VAR);
            if (outId >= 0) {
              let outN = makeIdent(this.textPtr(outId), this.textLen(outId), 1, 1);
              this.setNodeSpan(outN, outId);
              op.right = outN;
            }
            if (op.left != null && op.right != null) op.op = 3;
            else if (op.left != null) op.op = 1;
            else if (op.right != null) op.op = 2;
            appendChild(n, op);
          }
        }
        return n;
      }
      case CST_R_ANNOTATED_SWITCH_STMT: {
        let cv = this.children(id);
        let isThreaded = false;
        let swId = -1;
        for (let ai = 0; ai < cv.count; ai += 1) {
          unsafe {
            let cid = cv.items[ai];
            let ck = this.node(cid).kind;
            if (ck == CST_R_ANNOTATION) {
              let an = this.lowerAnnotationCst(cid);
              if (an != null && an.nameLen == 8 && bytesSliceEqual(an.namePtr, 8, "threaded" as usize, 8)) {
                isThreaded = true;
              }
            } else if (ck == CST_R_SWITCH_STMT) {
              swId = cid;
            }
          }
        }
        if (swId >= 0) {
          let sw = this.lowerStmtCst(swId);
          if (isThreaded && sw != null && sw.kind == NodeKind.Block) {
            sw.op = sw.op | BLOCK_FLAG_THREADED;
          }
          return sw;
        }
        return newNode(NodeKind.Block, 1, 1);
      }
      case CST_R_SIGNAL_STMT:
      case CST_R_DERIVED_STMT: {
        let n = newNode(NodeKind.Signal if k == CST_R_SIGNAL_STMT else NodeKind.Derived, 1, 1);
        this.setNodeSpan(n, id);
        let nameId = this.childByField(id, CST_F_NAME);
        if (nameId >= 0) {
          n.namePtr = this.textPtr(nameId);
          n.nameLen = this.textLen(nameId);
        }
        let tyId = this.childByField(id, CST_F_TYPE);
        if (tyId >= 0) n.typeNode = this.lowerTypeRefCst(tyId);
        let valId = this.childByField(id, CST_F_VALUE);
        if (valId >= 0) n.right = this.lowerExprCst(valId);
        return n;
      }
      case CST_R_EFFECT_STMT: {
        let n = newNode(NodeKind.Effect, 1, 1);
        this.setNodeSpan(n, id);
        let bodyId = this.childByField(id, CST_F_BODY);
        if (bodyId >= 0) n.right = this.lowerBlockCst(bodyId);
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
        let annHead: AstNode? = null;
        let isConst = false;
        for (let idx = 0; idx < cv.count; idx++) {
          unsafe { let cid = cv.items[idx];
          if (this.node(cid).kind == CST_R_ANNOTATION) {
            let ap = this.lowerAnnotationCst(cid);
            if (ap != null) {
              ap.next = annHead;
              annHead = ap;
            }
          } else if (this.tokIs(cid, TOK_KW_CONST)) {
            isConst = true;
            break;
          } else {
            break;
          } }
        }
        if (annHead != null) n.extra = annHead;
        let patId = this.childByField(id, CST_F_NAME);
        if (patId >= 0) {
          let pk = this.node(patId).kind;
          if (pk == CST_R_PATTERN || pk == CST_R_PATTERN_DESTRUCTURE) {
            this.lowerPatternDestructureInto(patId, n);
          } else {
            n.namePtr = this.textPtr(patId);
            n.nameLen = this.textLen(patId);
          }
        }
        let tyId = this.childByField(id, CST_F_TYPE);
        if (tyId >= 0) n.typeNode = this.lowerTypeRefCst(tyId);
        let valId = this.childByField(id, CST_F_VALUE);
        if (valId >= 0) n.right = this.lowerExprCst(valId);
        if (isConst && n.right != null) n.intVal = 1;
        return n;
      }
      case CST_R_THROW_STMT: {
        let p = newNode(NodeKind.Throw, 1, 1);
        this.setNodeSpan(p, id);
        let valId = this.childByField(id, CST_F_VALUE);
        if (valId >= 0) p.left = this.lowerExprCst(valId);
        return p;
      }
      case CST_R_TRY_BLOCK_STMT: {
        let tryId = this.childByField(id, CST_F_TRY_BODY);
        let errId = this.childByField(id, CST_F_ERR_VAR);
        let catchId = this.childByField(id, CST_F_CATCH_BODY);
        let finallyId = this.childByField(id, CST_F_FINALLY_BODY);
        let tryBlk: AstNode? = this.lowerBlockCst(tryId) if tryId >= 0 else null;
        let catchBlk: AstNode? = this.lowerBlockCst(catchId) if catchId >= 0 else null;
        let finallyBlk: AstNode? = this.lowerBlockCst(finallyId) if finallyId >= 0 else null;
        let errNamePtr: usize = this.textPtr(errId) if errId >= 0 else 0;
        let errNameLen = this.textLen(errId) if errId >= 0 else 0;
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
      case CST_R_RETURN_STMT: {
        let p = newNode(NodeKind.Return, 1, 1);
        this.setNodeSpan(p, id);
        let valId = this.childByField(id, CST_F_VALUE);
        if (valId >= 0) p.left = this.lowerExprCst(valId);
        return p;
      }
      case CST_R_YIELD_STMT: {
        let p = newNode(NodeKind.Yield, 1, 1);
        this.setNodeSpan(p, id);
        let valId = this.childByField(id, CST_F_VALUE);
        if (valId >= 0) p.left = this.lowerExprCst(valId);
        return p;
      }
      case CST_R_DO_WHILE_STMT: {
        let bodyId = this.childByField(id, CST_F_BODY);
        let condId = this.childByField(id, CST_F_CONDITION);
        let bodyBlk: AstNode? = this.lowerBlockCst(bodyId) if bodyId >= 0 else null;
        let condExpr: AstNode? = this.lowerExprCst(condId) if condId >= 0 else null;
        let tid = nextSwitchTempId();
        unsafe { let nameBuf = alloc(24) as u8*;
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
        return outer; }
      }
      case CST_R_WHILE_STMT: {
        let n = newNode(NodeKind.While, 1, 1);
        this.setNodeSpan(n, id);
        let condId = this.childByField(id, CST_F_CONDITION);
        if (condId >= 0) n.left = this.lowerExprCst(condId);
        let bodyId = this.childByField(id, CST_F_BODY);
        if (bodyId >= 0) n.right = this.lowerStmtCst(bodyId);
        return n;
      }
      case CST_R_FOR_STMT: {
        let patId = this.childByField(id, CST_F_PATTERN);
        let bodyId = this.childByField(id, CST_F_BODY);
        if (patId >= 0) {
          let fn2 = newNode(NodeKind.ForIn, 1, 1);
          this.setNodeSpan(fn2, id);
          let fv = this.children(id);
          let fci = 0;
          unsafe {
            while (fci < fv.count) {
              if (this.litEq(fv.items[fci], "await" as usize)) {
                fn2.op = fn2.op | FOR_FLAG_AWAIT;
                break;
              }
              if (this.litEq(fv.items[fci], "(" as usize)) break;
              fci += 1;
            }
          }
          let pk2 = this.node(patId).kind;
          if (pk2 == CST_R_PATTERN || pk2 == CST_R_PATTERN_DESTRUCTURE) {
            this.lowerPatternDestructureInto(patId, fn2);
          } else {
            fn2.namePtr = this.textPtr(patId);
            fn2.nameLen = this.textLen(patId);
          }
          let iterId = this.childByField(id, CST_F_ITER);
          if (iterId >= 0) fn2.left = this.lowerExprCst(iterId);
          if (bodyId >= 0) fn2.right = this.lowerStmtCst(bodyId);
          return fn2;
        }
        let n = newNode(NodeKind.For, 1, 1);
        this.setNodeSpan(n, id);
        let initId = this.childByField(id, CST_F_INIT);
        if (initId >= 0) {
          if (this.node(initId).kind == CST_R_LET_STMT) {
            n.extra = this.lowerStmtCst(initId);
          } else {
            let es = newNode(NodeKind.ExprStmt, 1, 1);
            es.left = this.lowerExprCst(initId);
            n.extra = es;
          }
        }
        let condId = this.childByField(id, CST_F_CONDITION);
        if (condId >= 0) n.left = this.lowerExprCst(condId);
        let stepId = this.childByField(id, CST_F_STEP);
        if (stepId >= 0) n.right = this.lowerExprCst(stepId);
        if (bodyId >= 0) n.firstChild = this.lowerStmtCst(bodyId);
        return n;
      }
      case CST_R_SWITCH_STMT: {
        let cv = this.children(id);
        for (let mi = 0; mi < cv.count; mi++) {
          unsafe { if (this.node(cv.items[mi]).kind == CST_R_MATCH_ARM) return this.lowerMatchCst(id); }
        }
        let enumMatchNode = this.tryLowerEnumSwitchAsMatchCst(id, cv);
        if (enumMatchNode != null) return enumMatchNode;
        let swBlk = newNode(NodeKind.Block, 1, 1);
        this.setNodeSpan(swBlk, id);
        let scrId = this.childByField(id, CST_F_SCRUTINEE);
        let scrutinee: AstNode? = this.lowerExprCst(scrId) if scrId >= 0 else newNode(NodeKind.Int, 1, 1);
        let swId = nextSwitchTempId();
        unsafe { let swNameBuf = alloc(20) as u8*;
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
        for (let i = 0; i < cv.count; i++) {
          let cid = cv.items[i];
          let ck = this.node(cid).kind;
          if (ck == CST_R_CASE_ARM) {
            let av = this.children(cid);
            let guardId = this.childByField(cid, CST_F_GUARD);
            let guardExpr: AstNode? = this.lowerExprCst(guardId) if guardId >= 0 else null;
            let armBlk = newNode(NodeKind.Block, 1, 1);
            for (let j = 0; j < av.count; j++) {
              if (this.node(av.items[j]).kind == CST_R_STMT) {
                let armSt = this.lowerStmtCst(av.items[j]);
                appendChild(armBlk, armSt);
              }
            }
            let cmp: AstNode? = null;
            let cPatId = this.childByField(cid, CST_F_PATTERN);
            if (cPatId >= 0 && this.node(cPatId).kind == CST_R_PATTERN) {
              let pv = this.children(cPatId);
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
              let caseVal: AstNode? = this.lowerExprCst(cPatId) if cPatId >= 0 else newNode(NodeKind.Int, 1, 1);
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
        appendChild(swBlk, swLoop); }
        return swBlk;
      }
      case CST_R_WHEN_STMT: {
        let n = newNode(NodeKind.If, 1, 1);
        this.setNodeSpan(n, id);
        n.op = 1; // when marker
        let condId = this.childByField(id, CST_F_CONDITION);
        if (condId >= 0) n.left = this.lowerExprCst(condId);
        let bodyId = this.childByField(id, CST_F_BODY);
        if (bodyId >= 0) n.right = this.lowerBlockCst(bodyId);
        return n;
      }
      case CST_R_BREAK_STMT: {
        let p = newNode(NodeKind.Break, 1, 1);
        this.setNodeSpan(p, id);
        let lblId = this.childByField(id, CST_F_LABEL);
        if (lblId >= 0) {
          p.namePtr = this.textPtr(lblId);
          p.nameLen = this.textLen(lblId);
        }
        return p;
      }
      case CST_R_CONTINUE_STMT: {
        let p = newNode(NodeKind.Continue, 1, 1);
        this.setNodeSpan(p, id);
        let lblId = this.childByField(id, CST_F_LABEL);
        if (lblId >= 0) {
          p.namePtr = this.textPtr(lblId);
          p.nameLen = this.textLen(lblId);
        }
        return p;
      }
      case CST_R_LABEL_STMT: {
        let lNode = newNode(NodeKind.Label, 1, 1);
        this.setNodeSpan(lNode, id);
        let nameId = this.childByField(id, CST_F_NAME);
        if (nameId >= 0) {
          lNode.namePtr = this.textPtr(nameId);
          lNode.nameLen = this.textLen(nameId);
        }
        let paramsId = this.childByField(id, CST_F_PARAMS);
        if (paramsId >= 0) this.lowerParamListInto(paramsId, lNode);
        return lNode;
      }
      case CST_R_JUMP_STMT: {
        let jn = newNode(NodeKind.Jump, 1, 1);
        this.setNodeSpan(jn, id);
        let tgtId = this.childByField(id, CST_F_TARGET);
        if (tgtId >= 0) {
          jn.namePtr = this.textPtr(tgtId);
          jn.nameLen = this.textLen(tgtId);
        }
        let argsId = this.childByField(id, CST_F_ARGS);
        if (argsId >= 0) this.lowerArgListInto(argsId, jn);
        let condId = this.childByField(id, CST_F_CONDITION);
        if (condId >= 0) jn.left = this.lowerExprCst(condId);
        let elseTgtId = this.childByField(id, CST_F_ELSE_TARGET);
        if (elseTgtId >= 0) {
          jn.extPtr = this.textPtr(elseTgtId);
          jn.extLen = this.textLen(elseTgtId);
        }
        let elseArgsId = this.childByField(id, CST_F_ELSE_ARGS);
        if (elseArgsId >= 0) {
          let elseBlk = newNode(NodeKind.Block, 1, 1);
          this.lowerArgListInto(elseArgsId, elseBlk);
          jn.right = elseBlk;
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
    let bodyId = this.childByField(id, CST_F_BODY);
    if (bodyId >= 0) {
      cn.left = this.lowerContractBlockCst(bodyId);
      cn.intVal = 1; // block form
    } else {
      let exprId = this.childByField(id, CST_F_EXPR);
      if (exprId >= 0) {
        cn.left = this.lowerExprCst(exprId);
        cn.intVal = 0; // single-expr form
      }
    }
    return cn;
  }

  lowerSigContractClauseCst(id: i32): AstNode? {
    let cv = this.children(id);
    let kindOp = CONTRACT_REQUIRE;
    for (let i = 0; i < cv.count; i++) {
      unsafe { if (this.tokIs(cv.items[i], TOK_KW_ENSURE)) {
        kindOp = CONTRACT_ENSURE;
        break;
      } }
    }
    let bodyId = this.childByField(id, CST_F_BODY);
    if (bodyId < 0) return null;
    let payload = this.lowerContractBlockCst(bodyId);
    let cn = newNode(NodeKind.Contract, 1, 1);
    this.setNodeSpan(cn, id);
    cn.op = kindOp;
    cn.intVal = 1;
    cn.left = payload;
    return cn;
  }
}
