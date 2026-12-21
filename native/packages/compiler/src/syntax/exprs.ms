// SPDX-License-Identifier: AGPL-3.0-or-later
// Direct CstNode-tree to AstNode lowering (zero token-stream re-parsing).
import { alloc, scratchAlloc, scratchMark, scratchMarkPool, scratchReset, scratchResetPool } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { AstNode, DECL_FLAG_ASYNC, NodeKind, appendChild, newNode } from "../ir/ast";
import { cloneAstTree } from "../ir/clone";
import { diagErrorAtFileId } from "../diag";
import { CstArena, CstNode } from "../parse/cst";
import { aotGlrLastArena, ensureAotTablesLoaded, parseWithAotPool1, releaseAotGlrArena, setAotGlrLastArena } from "../parse/driver";
import {
  TK_AMP,
  TK_AMPEQ,
  TK_ANDAND,
  TK_ANDANDEQ,
  TK_BANG,
  TK_CARET,
  TK_CARETEQ,
  TK_DOTDOT,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_IN,
  TK_IS,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_OROR,
  TK_OROREQ,
  TK_PERCENT,
  TK_PERCENTEQ,
  TK_PIPE,
  TK_PIPEEQ,
  TK_PLUS,
  TK_PLUSEQ,
  TK_QMARK_QMARK,
  TK_QMARK_QMARKEQ,
  TK_SHL,
  TK_SHLEQ,
  TK_SHR,
  TK_SHREQ,
  TK_SLASH,
  TK_SLASHEQ,
  TK_STAR,
  TK_STAREQ,
  TK_TILDE,
} from "../parse/tokens";
import { LEX_FLOAT, LEX_IDENT, LEX_INT, LEX_STR, LEX_TEMPLATE } from "../parse/lexer";
import {
  CST_R_ARG,
  CST_R_ARG_LIST,
  CST_R_ARRAY_LIT,
  CST_R_ASSIGN_EXPR,
  CST_R_ASSIGN_OP,
  CST_R_AWAIT_EXPR,
  CST_R_BIN_EXPR,
  CST_R_BIN_OP,
  CST_R_BLOCK,
  CST_R_CATCH_EXPR,
  CST_R_COMP_CLAUSE,
  CST_R_COMPTIME_IF_STMT,
  CST_R_COND_EXPR,
  CST_R_DO_EXPR,
  CST_R_EXPR,
  CST_R_EXPR_BLOCK,
  CST_R_INDEX_ARGS,
  CST_R_LAMBDA_EXPR,
  CST_R_LAMBDA_PARAM,
  CST_R_LAMBDA_PARAM_LIST,
  CST_R_MACRO_CALL_EXPR,
  CST_R_MATCH_ARM,
  CST_R_MSX_ELEM,
  CST_R_PATTERN,
  CST_R_PATTERN_ARRAY_ELEM,
  CST_R_PATTERN_ATOM,
  CST_R_PATTERN_FIELD,
  CST_R_POSTFIX_EXPR,
  CST_R_POW_EXPR,
  CST_R_PRIMARY_EXPR,
  CST_R_QNAME,
  CST_R_NEW_EXPR,
  CST_R_QTY_LIT,
  CST_R_QUOTE_EXPR,
  CST_R_RECORD_LIT,
  CST_R_RETURN_STMT,
  CST_R_SIZEOF_TYPE_EXPR,
  CST_R_SLICE_ITEM,
  CST_R_STMT,
  CST_R_STMT_EXPR,
  CST_R_SWITCH_EXPR,
  CST_R_TYPE_ARG,
  CST_R_TYPE_REF,
  CST_R_UNARY_EXPR,
  TOK_KW_AS,
  TOK_KW_FALSE,
  TOK_KW_IN,
  TOK_KW_IS,
  TOK_KW_TRUE,
} from "../../gen/cst-kinds";

import { CstLoweringContext, glrIncLowerError, hexDigitVal } from "./helpers";
import {} from "./queries";
import {} from "./stmts";
import {} from "./types";

function compoundBinOpCst(aOp: i32): i32 {
  if (aOp == TK_STAREQ) return TK_STAR;
  if (aOp == TK_SLASHEQ) return TK_SLASH;
  if (aOp == TK_PERCENTEQ) return TK_PERCENT;
  if (aOp == TK_AMPEQ) return TK_AMP;
  if (aOp == TK_PIPEEQ) return TK_PIPE;
  if (aOp == TK_CARETEQ) return TK_CARET;
  if (aOp == TK_SHLEQ) return TK_SHL;
  if (aOp == TK_SHREQ) return TK_SHR;
  return 0;
}


function findFirstExprCst(arena: CstArena, nodeId: i32, depth: i32): i32 {
  if (nodeId < 0 || depth > 64) return -1;
  let n = arena.nodePtr(nodeId) as CstNode;
  if (n.kind == CST_R_EXPR) return nodeId;
  let ch = n.firstChild;
  while (ch >= 0) {
    let found = findFirstExprCst(arena, ch, depth + 1);
    if (found >= 0) return found;
    ch = (arena.nodePtr(ch) as CstNode).nextSibling;
  }
  return -1;
}

function skipNestedTemplateInExpr(innerPtr: usize, innerLen: i32, start: i32): i32 {
  let b = innerPtr as u8*;
  let i = start + 1;
  while (i < innerLen) {
    let sc = b[i] as i32;
    if (sc == '\\' && i + 1 < innerLen) {
      i += 2;
      continue;
    }
    if (sc == '`') {
      return i + 1;
    }
    if (sc == '$' && i + 1 < innerLen && (b[i + 1] as i32) == '{') {
      i += 2;
      let bd = 1;
      while (i < innerLen && bd > 0) {
        let ic = b[i] as i32;
        if (ic == '/' && i + 1 < innerLen && (b[i + 1] as i32) == '/') {
          i += 2;
          while (i < innerLen && (b[i] as i32) != '\n') i += 1;
          continue;
        }
        if (ic == '/' && i + 1 < innerLen && (b[i + 1] as i32) == '*') {
          i += 2;
          while (i + 1 < innerLen && !((b[i] as i32) == '*' && (b[i + 1] as i32) == '/')) i += 1;
          if (i + 1 < innerLen) i += 2;
          else i = innerLen;
          continue;
        }
        if (ic == '"') {
          i += 1;
          while (i < innerLen && (b[i] as i32) != '"') {
            if ((b[i] as i32) == '\\' && i + 1 < innerLen) i += 2;
            else i += 1;
          }
          if (i < innerLen) i += 1;
          continue;
        }
        if (ic == '\'') {
          i += 1;
          if (i < innerLen && (b[i] as i32) == '\\' && i + 1 < innerLen) i += 2;
          else if (i < innerLen) i += 1;
          if (i < innerLen && (b[i] as i32) == '\'') i += 1;
          continue;
        }
        if (ic == '`') {
          i = skipNestedTemplateInExpr(innerPtr, innerLen, i);
          continue;
        }
        if (ic == '{') bd += 1;
        else if (ic == '}') bd -= 1;
        i += 1;
      }
      continue;
    }
    i += 1;
  }
  return innerLen;
}

export extend CstLoweringContext {
  @alloc(ManualScratch)
  lowerTemplateLitCst(tokId: i32): AstNode {
    let tn = this.node(tokId);
    let rawLen = tn.end - tn.start;
    let rawPtr = this.srcPtr + (tn.start as usize);
    let innerPtr = rawPtr + 1 if rawLen >= 2 else rawPtr;
    let innerLen = rawLen - 2 if rawLen >= 2 else 0;

    let tpl = newNode(NodeKind.Template, 1, 1);
    this.setNodeSpan(tpl, tokId);

    let scMark = scratchMark();
    let chunkBuf = scratchAlloc((innerLen + 1) as usize) as u8*;
    let chunkLen = 0;
    let hasInterp = false;
    let i = 0;
    while (i < innerLen) {
      let ch = (innerPtr as u8*)[i] as i32;
      if (ch == '\\' && i + 1 < innerLen) {
        let nxt = (innerPtr as u8*)[i + 1] as i32;
        if (nxt == 'x' && i + 3 < innerLen) {
          let hi = hexDigitVal((innerPtr as u8*)[i + 2] as i32);
          let lo = hexDigitVal((innerPtr as u8*)[i + 3] as i32);
          if (hi >= 0 && lo >= 0) {
            chunkBuf[chunkLen] = ((hi << 4) | lo) as u8;
            chunkLen += 1;
            i += 4;
            continue;
          }
        }
        if (nxt == 'n') chunkBuf[chunkLen] = 10u8;
        else if (nxt == 'r') chunkBuf[chunkLen] = 13u8;
        else if (nxt == 't') chunkBuf[chunkLen] = 9u8;
        else if (nxt == '0') chunkBuf[chunkLen] = 0u8;
        else chunkBuf[chunkLen] = nxt as u8;
        chunkLen += 1;
        i += 2;
        continue;
      }
      if (ch == '$' && i + 1 < innerLen && ((innerPtr as u8*)[i + 1] as i32) == '{') {
        hasInterp = true;
        if (chunkLen > 0) {
          let litCopy = alloc(chunkLen + 1);
          copyBytes(litCopy, chunkBuf as usize, chunkLen as isize);
          (litCopy as u8*)[chunkLen] = 0u8;
          let litNode = newNode(NodeKind.Str, tpl.line, tpl.col);
          litNode.fileId = tpl.fileId;
          litNode.op = 1;
          litNode.namePtr = litCopy;
          litNode.nameLen = chunkLen;
          appendChild(tpl, litNode);
          chunkLen = 0;
        }
        i += 2;
        let exprStart = i;
        let braceDepth = 1;
        while (i < innerLen && braceDepth > 0) {
          let ic = (innerPtr as u8*)[i] as i32;
          if (ic == '/' && i + 1 < innerLen && ((innerPtr as u8*)[i + 1] as i32) == '/') {
            i += 2;
            while (i < innerLen && ((innerPtr as u8*)[i] as i32) != '\n') i += 1;
            continue;
          }
          if (ic == '/' && i + 1 < innerLen && ((innerPtr as u8*)[i + 1] as i32) == '*') {
            i += 2;
            while (i + 1 < innerLen && !(((innerPtr as u8*)[i] as i32) == '*' && ((innerPtr as u8*)[i + 1] as i32) == '/')) i += 1;
            if (i + 1 < innerLen) i += 2;
            else i = innerLen;
            continue;
          }
          if (ic == '"') {
            i += 1;
            while (i < innerLen && ((innerPtr as u8*)[i] as i32) != '"') {
              if (((innerPtr as u8*)[i] as i32) == '\\' && i + 1 < innerLen) i += 2;
              else i += 1;
            }
            if (i < innerLen) i += 1;
            continue;
          }
          if (ic == '\'') {
            i += 1;
            if (i < innerLen && ((innerPtr as u8*)[i] as i32) == '\\' && i + 1 < innerLen) i += 2;
            else if (i < innerLen) i += 1;
            if (i < innerLen && ((innerPtr as u8*)[i] as i32) == '\'') i += 1;
            continue;
          }
          if (ic == '`') {
            i = skipNestedTemplateInExpr(innerPtr, innerLen, i);
            continue;
          }
          if (ic == '{') braceDepth += 1;
          else if (ic == '}') braceDepth -= 1;
          if (braceDepth > 0) i += 1;
        }
        let exprEnd = i;
        if (i < innerLen && ((innerPtr as u8*)[i] as i32) == '}') i += 1;
        let exprLen = exprEnd - exprStart;
        if (braceDepth > 0 || exprLen <= 0) {
          glrIncLowerError();
          diagErrorAtFileId(
            tpl.fileId,
            tpl.line,
            tpl.col,
            "empty or unterminated template interpolation `${...}`"
          );
          continue;
        }
        let wrapLen = 10 + exprLen + 1;
        let wrapBuf = alloc(wrapLen + 1);
        copyBytes(wrapBuf, "let __t = " as usize, 10);
        copyBytes(wrapBuf + 10, innerPtr + (exprStart as usize), exprLen as isize);
        (wrapBuf as u8*)[10 + exprLen] = ';' as u8;
        (wrapBuf as u8*)[wrapLen] = 0u8;
        let prevArena = aotGlrLastArena();
        ensureAotTablesLoaded();
        let subMark = scratchMarkPool(1);
        let subRoot = parseWithAotPool1(String.new(wrapBuf, wrapLen as isize));
        let subArena = aotGlrLastArena();
        let loweredOk = false;
        if (subRoot >= 0) {
          let exprCstId = findFirstExprCst(subArena, subRoot, 0);
          if (exprCstId >= 0) {
            let subScMark = scratchMark();
            let subCtx = scratchAlloc(sizeof(CstLoweringContext)) as CstLoweringContext;
            subCtx.arena = subArena;
            subCtx.srcPtr = wrapBuf;
            subCtx.lcBuf = scratchAlloc(24);
            subCtx.extPtr = 0;
            subCtx.extLen = 0;
            subCtx.annPtr = null;
            subCtx.modFlags = 0;
            subCtx.scMark = 0;
            subCtx.fileId = this.fileId;
            subCtx.buildLineStarts(wrapLen);
            let subExpr = subCtx.lowerExprCst(exprCstId);
            scratchReset(subScMark);
            if (subExpr != null) {
              subExpr.line = tpl.line;
              subExpr.col = tpl.col;
              subExpr.fileId = tpl.fileId;
              appendChild(tpl, subExpr);
              loweredOk = true;
            }
          }
        }
        releaseAotGlrArena(subArena);
        scratchResetPool(1, subMark);
        setAotGlrLastArena(prevArena);
        if (!loweredOk) {
          glrIncLowerError();
          diagErrorAtFileId(
            tpl.fileId,
            tpl.line,
            tpl.col,
            "malformed expression inside template interpolation `${...}`"
          );
        }
        continue;
      }
      chunkBuf[chunkLen] = ch as u8;
      chunkLen += 1;
      i += 1;
    }

    if (!hasInterp) {
      let litCopy = alloc((chunkLen + 1) as usize);
      copyBytes(litCopy, chunkBuf as usize, chunkLen as isize);
      (litCopy as u8*)[chunkLen] = 0u8;
      scratchReset(scMark);
      tpl.intVal = 0;
      tpl.namePtr = litCopy;
      tpl.nameLen = chunkLen;
      return tpl;
    }
    if (chunkLen > 0) {
      let litCopy = alloc(chunkLen + 1);
      copyBytes(litCopy, chunkBuf as usize, chunkLen as isize);
      (litCopy as u8*)[chunkLen] = 0u8;
      let litNode = newNode(NodeKind.Str, tpl.line, tpl.col);
      litNode.fileId = tpl.fileId;
      litNode.op = 1;
      litNode.namePtr = litCopy;
      litNode.nameLen = chunkLen;
      appendChild(tpl, litNode);
    }
    scratchReset(scMark);
    tpl.intVal = 1;
    return tpl;
  }

  lowerArgListInto(argListId: i32, callNode: AstNode): void {
    let av = this.children(argListId);
    for (let j = 0; j < av.count; j++) {
      let aid = av.items[j];
      let ak = this.node(aid).kind;
      if (ak == CST_R_EXPR) {
        appendChild(callNode, this.lowerExprCst(aid));
      } else if (ak == CST_R_ARG) {
        let gv = this.children(aid);
        if (gv.count == 1 && this.node(gv.items[0]).kind == CST_R_EXPR) {
          appendChild(callNode, this.lowerExprCst(gv.items[0]));
        } else if (gv.count >= 3 && this.node(gv.items[2]).kind == CST_R_EXPR) {
          let pn = newNode(NodeKind.Prop, 1, 1);
          this.setNodeSpan(pn, aid);
          pn.namePtr = this.textPtr(gv.items[0]);
          pn.nameLen = this.textLen(gv.items[0]);
          pn.right = this.lowerExprCst(gv.items[2]);
          appendChild(callNode, pn);
        }
      }
    }
  }

  isPrimTypeSuffix(tokId: i32): bool {
    return (
      this.litEq(tokId, "i8" as usize) || this.litEq(tokId, "i16" as usize) ||
      this.litEq(tokId, "i32" as usize) || this.litEq(tokId, "i64" as usize) ||
      this.litEq(tokId, "u8" as usize) || this.litEq(tokId, "u16" as usize) ||
      this.litEq(tokId, "u32" as usize) || this.litEq(tokId, "u64" as usize) ||
      this.litEq(tokId, "f32" as usize) || this.litEq(tokId, "f64" as usize) ||
      this.litEq(tokId, "usize" as usize) || this.litEq(tokId, "isize" as usize)
    );
  }

  lowerQtyLitCst(spanId: i32, nTok: i32, uTok: i32): AstNode {
    if (this.isPrimTypeSuffix(uTok)) {
      let litNode: AstNode = newNode(NodeKind.Float, 1, 1) if this.node(nTok).kind == LEX_FLOAT else newNode(NodeKind.Int, 1, 1);
      this.setNodeSpan(litNode, nTok);
      if (this.node(nTok).kind == LEX_FLOAT) {
        litNode.setFloatVal(this.parseFloat(nTok));
      } else {
        let v64 = this.parseInt64(nTok);
        litNode.intVal = v64 as i32;
        litNode.intVal64 = v64;
      }
      let tyNode = newNode(NodeKind.Ident, 1, 1);
      this.setNodeSpan(tyNode, uTok);
      tyNode.namePtr = this.textPtr(uTok);
      tyNode.nameLen = this.textLen(uTok);
      let castNode = newNode(NodeKind.Cast, 1, 1);
      this.setNodeSpan(castNode, spanId);
      castNode.left = litNode;
      castNode.typeNode = tyNode;
      return castNode;
    }
    let callNode = newNode(NodeKind.Call, 1, 1);
    this.setNodeSpan(callNode, spanId);
    let fnId = newNode(NodeKind.Ident, 1, 1);
    fnId.namePtr = "__qty" as usize;
    fnId.nameLen = 5;
    callNode.left = fnId;
    let nk = this.node(nTok).kind;
    if (nk == LEX_FLOAT) {
      let fp = newNode(NodeKind.Float, 1, 1);
      this.setNodeSpan(fp, nTok);
      fp.setFloatVal(this.parseFloat(nTok));
      appendChild(callNode, fp);
    } else {
      let ip = newNode(NodeKind.Int, 1, 1);
      this.setNodeSpan(ip, nTok);
      let v64 = this.parseInt64(nTok);
      ip.intVal = v64 as i32;
      ip.intVal64 = v64;
      appendChild(callNode, ip);
    }
    let sp = newNode(NodeKind.Str, 1, 1);
    this.setNodeSpan(sp, uTok);
    sp.namePtr = this.textPtr(uTok);
    sp.nameLen = this.textLen(uTok);
    appendChild(callNode, sp);
    // Flag whitespace-separated `<num> <ident>` so `query { ... }` can split fused `var in lo..hi nextVar in ...` clauses.
    if (this.node(nTok).end < this.node(uTok).start) {
      callNode.intVal = 1;
    }
    return callNode;
  }

  lowerPrimaryCst(priId: i32): AstNode {
    let cv = this.children(priId);
    if (cv.count == 0) return newNode(NodeKind.Int, 1, 1);
    let first = cv.items[0];
    let fk = this.node(first).kind;

    if (fk == CST_R_MSX_ELEM) return this.lowerMsxElemCst(first);
    if (fk == CST_R_ARRAY_LIT) return this.lowerArrayLitCst(first);
    if (fk == CST_R_RECORD_LIT) return this.lowerRecordLitCst(first);
    if (fk == CST_R_DO_EXPR) {
      let dv = this.children(first);
      for (let j = 0; j < dv.count; j++) {
        if (this.node(dv.items[j]).kind == CST_R_EXPR_BLOCK) {
          let arm = this.lowerIfArmCst(dv.items[j]);
          return arm if arm != null else newNode(NodeKind.Int, 1, 1);
        }
      }
      return newNode(NodeKind.Int, 1, 1);
    }
    if (fk == CST_R_SWITCH_EXPR) return this.lowerMatchCst(first);
    if (fk == CST_R_MACRO_CALL_EXPR) {
      let mv = this.children(first);
      let callNode = newNode(NodeKind.Call, 1, 1);
      this.setNodeSpan(callNode, first);
      callNode.op = 2;
      if (mv.count >= 2) {
        let idNode = newNode(NodeKind.Ident, 1, 1);
        this.setNodeSpan(idNode, mv.items[1]);
        idNode.namePtr = this.textPtr(mv.items[1]);
        idNode.nameLen = this.textLen(mv.items[1]);
        callNode.left = idNode;
      }
      for (let j = 2; j < mv.count; j++) {
        if (this.node(mv.items[j]).kind == CST_R_ARG_LIST) this.lowerArgListInto(mv.items[j], callNode);
      }
      return callNode;
    }
    if (fk == CST_R_QUOTE_EXPR) {
      let qv = this.children(first);
      let callNode = newNode(NodeKind.Call, 1, 1);
      this.setNodeSpan(callNode, first);
      let idNode = newNode(NodeKind.Ident, 1, 1);
      idNode.namePtr = "__quote" as usize;
      idNode.nameLen = 7;
      callNode.left = idNode;
      for (let j = 0; j < qv.count; j++) {
        if (this.node(qv.items[j]).kind == CST_R_BLOCK) appendChild(callNode, this.lowerBlockCst(qv.items[j]));
      }
      return callNode;
    }
    if (fk == CST_R_QNAME) {
      let qv = this.children(first);
      let qn = newNode(NodeKind.Qname, 1, 1);
      this.setNodeSpan(qn, first);
      if (qv.count >= 3) {
        qn.extPtr = this.textPtr(qv.items[0]);
        qn.extLen = this.textLen(qv.items[0]);
        qn.namePtr = this.textPtr(qv.items[2]);
        qn.nameLen = this.textLen(qv.items[2]);
      }
      return qn;
    }
    if (fk == CST_R_SIZEOF_TYPE_EXPR) {
      let sv = this.children(first);
      let callNode = newNode(NodeKind.Call, 1, 1);
      this.setNodeSpan(callNode, first);
      let szId = newNode(NodeKind.Ident, 1, 1);
      szId.namePtr = "sizeof" as usize;
      szId.nameLen = 6;
      callNode.left = szId;
      if (sv.count >= 4) {
        let tyNode = newNode(NodeKind.TypeNamed, 1, 1);
        this.setNodeSpan(tyNode, sv.items[2]);
        let nameTok = sv.items[2];
        if (this.node(nameTok).kind == CST_R_QNAME) {
          let qv = this.children(nameTok);
          if (qv.count >= 3) {
            tyNode.extPtr = this.textPtr(qv.items[0]);
            tyNode.extLen = this.textLen(qv.items[0]);
            tyNode.namePtr = this.textPtr(qv.items[2]);
            tyNode.nameLen = this.textLen(qv.items[2]);
            tyNode.op = 2;
          }
        } else {
          tyNode.namePtr = this.textPtr(nameTok);
          tyNode.nameLen = this.textLen(nameTok);
        }
        for (let j = 3; j < sv.count; j++) {
          let ck = this.node(sv.items[j]).kind;
          if (ck == CST_R_TYPE_ARG) appendChild(tyNode, this.lowerTypeArgCst(sv.items[j]));
          else if (ck == CST_R_TYPE_REF) appendChild(tyNode, this.lowerTypeRefCst(sv.items[j]));
        }
        appendChild(callNode, tyNode);
      }
      return callNode;
    }
    if (fk == CST_R_NEW_EXPR) {
      let nv = this.children(first);
      let nn = newNode(NodeKind.NewExpr, 1, 1);
      this.setNodeSpan(nn, first);
      let seenLt = false;
      let seenGt = false;
      for (let i = 0; i < nv.count; i++) {
        let cid = nv.items[i];
        let ck = this.node(cid).kind;
        if (this.litEq(cid, "<" as usize)) {
          seenLt = true;
        } else if (this.litEq(cid, ">" as usize)) {
          seenGt = true;
        } else if (this.litEq(cid, "{" as usize)) {
          nn.intVal = 1;
        } else if (ck == CST_R_TYPE_REF) {
          if (seenLt && !seenGt) nn.extra = this.lowerTypeRefCst(cid);
          else nn.typeNode = this.lowerTypeRefCst(cid);
        } else if (ck == CST_R_ARG_LIST) {
          this.lowerArgListInto(cid, nn);
        } else if (ck == CST_R_RECORD_ITEM) {
          let iv = this.children(cid);
          if (iv.count >= 3) {
            let kId = iv.items[0];
            let pn = newNode(NodeKind.Prop, 1, 1);
            this.setNodeSpan(pn, cid);
            if (this.node(kId).kind == LEX_STR) {
              let lenOut = (this.lcBuf + 20) as i32*;
              pn.namePtr = this.unquote(kId, lenOut);
              pn.nameLen = lenOut[0];
            } else {
              pn.namePtr = this.textPtr(kId);
              pn.nameLen = this.textLen(kId);
            }
            pn.right = this.lowerExprCst(iv.items[2]);
            appendChild(nn, pn);
          }
        }
      }
      return nn;
    }
    if (fk == CST_R_QTY_LIT) {
      let qv = this.children(first);
      if (qv.count >= 2) return this.lowerQtyLitCst(first, qv.items[0], qv.items[1]);
      if (qv.count == 1) {
        let nTok = qv.items[0];
        if (this.node(nTok).kind == LEX_FLOAT) {
          let fp = newNode(NodeKind.Float, 1, 1);
          this.setNodeSpan(fp, nTok);
          fp.setFloatVal(this.parseFloat(nTok));
          return fp;
        }
        let ip = newNode(NodeKind.Int, 1, 1);
        this.setNodeSpan(ip, nTok);
        let v64 = this.parseInt64(nTok);
        ip.intVal = v64 as i32;
        ip.intVal64 = v64;
        return ip;
      }
      return newNode(NodeKind.Int, 1, 1);
    }
    if (cv.count >= 2 && (fk == LEX_FLOAT || fk == LEX_INT) && this.node(cv.items[1]).kind == LEX_IDENT) {
      return this.lowerQtyLitCst(priId, first, cv.items[1]);
    }
    if (fk == LEX_FLOAT) {
      let fp = newNode(NodeKind.Float, 1, 1);
      this.setNodeSpan(fp, first);
      fp.setFloatVal(this.parseFloat(first));
      return fp;
    }
    if (fk == LEX_INT) {
      let ip = newNode(NodeKind.Int, 1, 1);
      this.setNodeSpan(ip, first);
      let v64 = this.parseInt64(first);
      ip.intVal = v64 as i32;
      ip.intVal64 = v64;
      return ip;
    }
    if (cv.count >= 2 && fk == LEX_IDENT && this.node(cv.items[1]).kind == LEX_STR) {
      let tagPtr = this.textPtr(first);
      let tagLen = this.textLen(first);
      let strTok = cv.items[1];
      let tagByte = (tagPtr as u8*)[0] as i32 if tagLen == 1 else 0;
      if (tagLen == 1 && tagByte == 'c') {
        // c"..." -> NUL-terminated u8* pointer (`"..." as u8*`)
        let lenOut = (this.lcBuf + 20) as i32*;
        let sp = newNode(NodeKind.Str, 1, 1);
        this.setNodeSpan(sp, strTok);
        sp.namePtr = this.unquote(strTok, lenOut);
        sp.nameLen = lenOut[0];
        let u8Ty = newNode(NodeKind.TypeNamed, 1, 1);
        this.setNodeSpan(u8Ty, priId);
        u8Ty.namePtr = "u8" as usize;
        u8Ty.nameLen = 2;
        let ptrTy = newNode(NodeKind.TypeNamed, 1, 1);
        this.setNodeSpan(ptrTy, priId);
        ptrTy.namePtr = "ptr" as usize;
        ptrTy.nameLen = 3;
        appendChild(ptrTy, u8Ty);
        let castN = newNode(NodeKind.Cast, 1, 1);
        this.setNodeSpan(castN, priId);
        castN.left = sp;
        castN.typeNode = ptrTy;
        return castN;
      }
      if (tagLen == 1 && tagByte == 'b') {
        // b"..." -> u8[] fat slice `Slice<u8> { data: ("..." as u8*), len: <compile_time_byte_len> }`
        let lenOut = (this.lcBuf + 20) as i32*;
        let sp = newNode(NodeKind.Str, 1, 1);
        this.setNodeSpan(sp, strTok);
        sp.namePtr = this.unquote(strTok, lenOut);
        sp.nameLen = lenOut[0];
        let u8Ty = newNode(NodeKind.TypeNamed, 1, 1);
        this.setNodeSpan(u8Ty, priId);
        u8Ty.namePtr = "u8" as usize;
        u8Ty.nameLen = 2;
        let ptrTy = newNode(NodeKind.TypeNamed, 1, 1);
        this.setNodeSpan(ptrTy, priId);
        ptrTy.namePtr = "ptr" as usize;
        ptrTy.nameLen = 3;
        appendChild(ptrTy, u8Ty);
        let castN = newNode(NodeKind.Cast, 1, 1);
        this.setNodeSpan(castN, priId);
        castN.left = sp;
        castN.typeNode = ptrTy;
        let pData = newNode(NodeKind.Prop, 1, 1);
        this.setNodeSpan(pData, priId);
        pData.namePtr = "data" as usize;
        pData.nameLen = 4;
        pData.right = castN;
        let lenLit = newNode(NodeKind.Int, 1, 1);
        this.setNodeSpan(lenLit, priId);
        lenLit.intVal = sp.nameLen;
        lenLit.intVal64 = sp.nameLen as i64;
        let pLen = newNode(NodeKind.Prop, 1, 1);
        this.setNodeSpan(pLen, priId);
        pLen.namePtr = "len" as usize;
        pLen.nameLen = 3;
        pLen.right = lenLit;
        let slIdent = newNode(NodeKind.Ident, 1, 1);
        this.setNodeSpan(slIdent, priId);
        slIdent.namePtr = "Slice" as usize;
        slIdent.nameLen = 5;
        let elemTy = newNode(NodeKind.TypeNamed, 1, 1);
        this.setNodeSpan(elemTy, priId);
        elemTy.namePtr = "u8" as usize;
        elemTy.nameLen = 2;
        let rec = newNode(NodeKind.RecordLit, 1, 1);
        this.setNodeSpan(rec, priId);
        rec.left = slIdent;
        rec.extra = elemTy;
        appendChild(rec, pData);
        appendChild(rec, pLen);
        return rec;
      }
      if (tagLen == 1 && tagByte == 'r') {
        // r"..." -> raw string literal (strip outer quotes without decoding escapes)
        let sn = this.node(strTok);
        let rawLen = sn.end - sn.start;
        let rawPtr = this.srcPtr + (sn.start as usize);
        let sp = newNode(NodeKind.Str, 1, 1);
        this.setNodeSpan(sp, priId);
        if (rawLen >= 2 && ((rawPtr as u8*)[0] as i32) == '"') {
          sp.namePtr = rawPtr + 1;
          sp.nameLen = rawLen - 2;
        } else {
          sp.namePtr = rawPtr;
          sp.nameLen = rawLen;
        }
        return sp;
      }
      let lenOut = (this.lcBuf + 20) as i32*;
      let sp = newNode(NodeKind.Str, 1, 1);
      this.setNodeSpan(sp, strTok);
      sp.namePtr = this.unquote(strTok, lenOut);
      sp.nameLen = lenOut[0];
      glrIncLowerError();
      diagErrorAtFileId(
        sp.fileId,
        sp.line,
        sp.col,
        "unsupported string literal prefix (use backtick templates `...${x}...` for interpolation)"
      );
      return sp;
    }
    if (fk == LEX_STR) {
      let lenOut = (this.lcBuf + 20) as i32*;
      let sp = newNode(NodeKind.Str, 1, 1);
      this.setNodeSpan(sp, first);
      sp.namePtr = this.unquote(first, lenOut);
      sp.nameLen = lenOut[0];
      return sp;
    }
    if (fk == LEX_TEMPLATE) {
      return this.lowerTemplateLitCst(first);
    }
    if (this.tokIs(first, TOK_KW_TRUE)) {
      let bp = newNode(NodeKind.Bool, 1, 1);
      this.setNodeSpan(bp, first);
      bp.intVal = 1;
      return bp;
    }
    if (this.tokIs(first, TOK_KW_FALSE)) {
      let bp = newNode(NodeKind.Bool, 1, 1);
      this.setNodeSpan(bp, first);
      bp.intVal = 0;
      return bp;
    }
    if (this.litEq(first, "null" as usize)) {
      let np = newNode(NodeKind.Null, 1, 1);
      this.setNodeSpan(np, first);
      return np;
    }
    if (cv.count >= 2 && this.litEq(first, "(" as usize) && this.node(cv.items[1]).kind == CST_R_EXPR) {
      let hasComma = false;
      for (let j = 2; j < cv.count; j++) {
        if (this.litEq(cv.items[j], "," as usize)) { hasComma = true; break; }
      }
      if (!hasComma) {
        let innerExpr = this.lowerExprCst(cv.items[1]);
        return innerExpr if innerExpr != null else newNode(NodeKind.Int, 1, 1);
      }
      let tupNode = newNode(NodeKind.ArrayLit, 1, 1);
      this.setNodeSpan(tupNode, priId);
      tupNode.op = 1;
      for (let j = 1; j < cv.count; j++) {
        if (this.node(cv.items[j]).kind == CST_R_EXPR) appendChild(tupNode, this.lowerExprCst(cv.items[j]));
      }
      return tupNode;
    }
    let idNode = newNode(NodeKind.Ident, 1, 1);
    this.setNodeSpan(idNode, first);
    idNode.namePtr = this.textPtr(first);
    idNode.nameLen = this.textLen(first);
    return idNode;
  }

  lowerPostfixCst(postId: i32): AstNode {
    let cv = this.children(postId);
    if (cv.count == 0) return newNode(NodeKind.Int, 1, 1);
    let expr = this.lowerPrimaryCst(cv.items[0]);
    let i = 1;
    while (i < cv.count) {
      let cid = cv.items[i];
      if (this.litEq(cid, "<" as usize) && i + 2 < cv.count && (this.node(cv.items[i + 1]).kind == CST_R_TYPE_ARG || this.node(cv.items[i + 1]).kind == CST_R_TYPE_REF)) {
        let tArg = this.lowerTypeArgCst(cv.items[i + 1]) if this.node(cv.items[i + 1]).kind == CST_R_TYPE_ARG else this.lowerTypeRefCst(cv.items[i + 1]);
        let tLast: AstNode? = tArg;
        i += 2; // skip `<`, first type_arg
        // Additional type arguments (`, type_arg`) are chained through `next`.
        while (i + 1 < cv.count && this.litEq(cv.items[i], "," as usize) && (this.node(cv.items[i + 1]).kind == CST_R_TYPE_ARG || this.node(cv.items[i + 1]).kind == CST_R_TYPE_REF)) {
          let tNext = this.lowerTypeArgCst(cv.items[i + 1]) if this.node(cv.items[i + 1]).kind == CST_R_TYPE_ARG else this.lowerTypeRefCst(cv.items[i + 1]);
          if (tLast != null) tLast.next = tNext;
          tLast = tNext;
          i += 2;
        }
        i += 1; // skip `>`
        if (i < cv.count && this.litEq(cv.items[i], "(" as usize)) {
          let gc = newNode(NodeKind.Call, 1, 1);
          this.setNodeSpan(gc, postId);
          gc.left = expr;
          gc.extra = tArg;
          i += 1;
          if (i < cv.count && this.node(cv.items[i]).kind == CST_R_ARG_LIST) {
            this.lowerArgListInto(cv.items[i], gc);
            i += 1;
          }
          if (i < cv.count && this.litEq(cv.items[i], ")" as usize)) i += 1;
          expr = gc;
          continue;
        } else if (i + 1 < cv.count && this.litEq(cv.items[i], "." as usize)) {
          let mn = newNode(NodeKind.Member, 1, 1);
          this.setNodeSpan(mn, postId);
          mn.left = expr;
          mn.extra = tArg;
          let mTok = cv.items[i + 1];
          mn.namePtr = this.textPtr(mTok);
          mn.nameLen = this.textLen(mTok);
          i += 2;
          expr = mn;
          continue;
        }
        continue;
      }
      if (this.litEq(cid, ".(" as usize)) {
        let bCall = newNode(NodeKind.Call, 1, 1);
        this.setNodeSpan(bCall, postId);
        bCall.left = expr;
        bCall.op = 1;
        i += 1;
        if (i < cv.count && this.node(cv.items[i]).kind == CST_R_ARG_LIST) {
          this.lowerArgListInto(cv.items[i], bCall);
          i += 1;
        }
        if (i < cv.count && this.litEq(cv.items[i], ")" as usize)) i += 1;
        expr = bCall;
        continue;
      }
      if (this.litEq(cid, "(" as usize)) {
        let callNode = newNode(NodeKind.Call, 1, 1);
        this.setNodeSpan(callNode, postId);
        callNode.left = expr;
        i += 1;
        if (i < cv.count) {
          let ak = this.node(cv.items[i]).kind;
          if (ak == CST_R_COMP_CLAUSE) {
            let cp = this.lowerCompClauseCst(cv.items[i]);
            cp.intVal = 1;
            appendChild(callNode, cp);
            i += 1;
          } else if (ak == CST_R_ARG_LIST) {
            this.lowerArgListInto(cv.items[i], callNode);
            i += 1;
          }
        }
        if (i < cv.count && this.litEq(cv.items[i], ")" as usize)) i += 1;
        expr = callNode;
        continue;
      }
      if (this.litEq(cid, "?." as usize) && i + 1 < cv.count) {
        let mId = cv.items[i + 1];
        if (this.litEq(mId, "[" as usize) && i + 2 < cv.count) {
          let mem = newNode(NodeKind.OptMember, 1, 1);
          this.setNodeSpan(mem, mId);
          mem.left = expr;
          mem.op = 4; // optional index `?.[` idx `]`
          let idxTok = cv.items[i + 2];
          if (this.node(idxTok).kind == CST_R_INDEX_ARGS) {
            let iv = this.children(idxTok);
            if (iv.count > 0) {
              let sv = this.children(iv.items[0]);
              if (sv.count > 0) mem.right = this.lowerExprCst(sv.items[0]);
            }
          } else {
            mem.right = this.lowerExprCst(idxTok);
          }
          expr = mem;
          i += 3;
          if (i < cv.count && this.litEq(cv.items[i], "]" as usize)) i += 1;
          continue;
        }
        if (this.litEq(mId, "(" as usize)) {
          let mem = newNode(NodeKind.OptMember, 1, 1);
          this.setNodeSpan(mem, mId);
          mem.left = expr;
          mem.op = 5; // optional call `?.(` args `)`
          i += 2;
          if (i < cv.count && this.node(cv.items[i]).kind == CST_R_ARG_LIST) {
            this.lowerArgListInto(cv.items[i], mem);
            i += 1;
          }
          if (i < cv.count && this.litEq(cv.items[i], ")" as usize)) i += 1;
          expr = mem;
          continue;
        }
        let mem = newNode(NodeKind.OptMember, 1, 1);
        this.setNodeSpan(mem, mId);
        mem.left = expr;
        if (this.node(mId).kind == CST_R_QNAME) {
          let qv = this.children(mId);
          if (qv.count >= 3) {
            mem.extPtr = this.textPtr(qv.items[0]);
            mem.extLen = this.textLen(qv.items[0]);
            mem.namePtr = this.textPtr(qv.items[2]);
            mem.nameLen = this.textLen(qv.items[2]);
            mem.op = 2;
          }
        } else {
          mem.namePtr = this.textPtr(mId);
          mem.nameLen = this.textLen(mId);
        }
        expr = mem;
        i += 2;
        continue;
      }
      if (this.litEq(cid, "." as usize) && i + 1 < cv.count) {
        if (this.litEq(cv.items[i + 1], "^" as usize) && i + 2 < cv.count) {
          let mId = cv.items[i + 2];
          let inv = newNode(NodeKind.PathInv, 1, 1);
          this.setNodeSpan(inv, mId);
          inv.left = expr;
          if (this.node(mId).kind == CST_R_QNAME) {
            let qv = this.children(mId);
            if (qv.count >= 3) {
              inv.extPtr = this.textPtr(qv.items[0]);
              inv.extLen = this.textLen(qv.items[0]);
              inv.namePtr = this.textPtr(qv.items[2]);
              inv.nameLen = this.textLen(qv.items[2]);
              inv.op = 2;
            }
          } else {
            inv.namePtr = this.textPtr(mId);
            inv.nameLen = this.textLen(mId);
          }
          expr = inv;
          i += 3;
          continue;
        }
        let mId = cv.items[i + 1];
        let mem = newNode(NodeKind.Member, 1, 1);
        this.setNodeSpan(mem, mId);
        mem.left = expr;
        if (this.litEq(mId, "*" as usize)) {
          mem.namePtr = this.textPtr(mId);
          mem.nameLen = 1;
          mem.op = 1;
        } else if (this.node(mId).kind == CST_R_QNAME) {
          let qv = this.children(mId);
          if (qv.count >= 3) {
            mem.extPtr = this.textPtr(qv.items[0]);
            mem.extLen = this.textLen(qv.items[0]);
            mem.namePtr = this.textPtr(qv.items[2]);
            mem.nameLen = this.textLen(qv.items[2]);
            mem.op = 2;
          }
        } else {
          mem.namePtr = this.textPtr(mId);
          mem.nameLen = this.textLen(mId);
        }
        expr = mem;
        i += 2;
        continue;
      }
      if (this.litEq(cid, ".." as usize) && i + 1 < cv.count) {
        let mId = cv.items[i + 1];
        let rec = newNode(NodeKind.PathRec, 1, 1);
        this.setNodeSpan(rec, mId);
        rec.left = expr;
        if (this.node(mId).kind == CST_R_QNAME) {
          let qv = this.children(mId);
          if (qv.count >= 3) {
            rec.extPtr = this.textPtr(qv.items[0]);
            rec.extLen = this.textLen(qv.items[0]);
            rec.namePtr = this.textPtr(qv.items[2]);
            rec.nameLen = this.textLen(qv.items[2]);
            rec.op = 2;
          }
        } else {
          rec.namePtr = this.textPtr(mId);
          rec.nameLen = this.textLen(mId);
        }
        expr = rec;
        i += 2;
        continue;
      }
      if (this.litEq(cid, "[" as usize)) {
        i += 1;
        if (i < cv.count && this.node(cv.items[i]).kind == CST_R_INDEX_ARGS) {
          let iav = this.children(cv.items[i]);
          let sliceCount = 0;
          for (let j = 0; j < iav.count; j++) {
            if (this.node(iav.items[j]).kind == CST_R_SLICE_ITEM) sliceCount += 1;
          }
          let itemCount = 0;
          for (let j = 0; j < iav.count; j++) {
            if (this.node(iav.items[j]).kind == CST_R_SLICE_ITEM) {
              let sv = this.children(iav.items[j]);
              let hasColon = false;
              let loExpr: AstNode? = null;
              let hiExpr: AstNode? = null;
              let stepExpr: AstNode? = null;
              let k = 0;
              if (k < sv.count && this.node(sv.items[k]).kind == CST_R_EXPR) {
                loExpr = this.lowerExprCst(sv.items[k]);
                k += 1;
              }
              if (k < sv.count && this.litEq(sv.items[k], ":" as usize)) {
                hasColon = true;
                k += 1;
                if (k < sv.count && this.node(sv.items[k]).kind == CST_R_EXPR) {
                  hiExpr = this.lowerExprCst(sv.items[k]);
                  k += 1;
                }
                if (k < sv.count && this.litEq(sv.items[k], ":" as usize)) {
                  k += 1;
                  if (k < sv.count && this.node(sv.items[k]).kind == CST_R_EXPR) {
                    stepExpr = this.lowerExprCst(sv.items[k]);
                    k += 1;
                  }
                }
              } else if (k < sv.count && this.litEq(sv.items[k], ".." as usize)) {
                hasColon = true;
                k += 1;
                if (k < sv.count && this.node(sv.items[k]).kind == CST_R_EXPR) {
                  hiExpr = this.lowerExprCst(sv.items[k]);
                  k += 1;
                }
              } else if (!hasColon && loExpr != null && loExpr.kind == NodeKind.Range) {
                hasColon = true;
                let rangeHi = loExpr.right;
                if (loExpr.op == 1 && rangeHi != null) {
                  let addN = newNode(NodeKind.Binary, rangeHi.line, rangeHi.col);
                  addN.op = TK_PLUS;
                  addN.left = rangeHi;
                  let one = newNode(NodeKind.Int, rangeHi.line, rangeHi.col);
                  one.intVal = 1;
                  one.intVal64 = 1;
                  addN.right = one;
                  hiExpr = addN;
                } else {
                  hiExpr = rangeHi;
                }
                loExpr = loExpr.left;
              }
              if (itemCount == 0 && sliceCount == 1) {
                if (hasColon) {
                  let sl = newNode(NodeKind.Slice, 1, 1);
                  this.setNodeSpan(sl, cid);
                  sl.left = expr;
                  sl.right = loExpr;
                  sl.extra = hiExpr;
                  if (stepExpr != null) appendChild(sl, stepExpr);
                  expr = sl;
                } else {
                  let idxN = newNode(NodeKind.Index, 1, 1);
                  this.setNodeSpan(idxN, cid);
                  idxN.left = expr;
                  idxN.right = loExpr;
                  expr = idxN;
                }
              } else {
                if (loExpr != null) {
                  let idxN = newNode(NodeKind.Index, 1, 1);
                  this.setNodeSpan(idxN, cid);
                  idxN.left = expr;
                  idxN.right = loExpr;
                  expr = idxN;
                }
              }
              itemCount += 1;
            }
          }
          i += 1;
        }
        if (i < cv.count && this.litEq(cv.items[i], "]" as usize)) i += 1;
        continue;
      }
      if (this.tokIs(cid, TOK_KW_AS) && i + 1 < cv.count) {
        let isSafe = false;
        let typeIdx = i + 1;
        if (this.litEq(cv.items[i + 1], "?" as usize) && i + 2 < cv.count) {
          isSafe = true;
          typeIdx = i + 2;
        }
        let ty = this.lowerTypeRefCst(cv.items[typeIdx]);
        let castN = newNode(NodeKind.Cast, 1, 1);
        this.setNodeSpan(castN, cid);
        castN.left = expr;
        castN.typeNode = ty;
        castN.op = 1 if isSafe else 0;
        expr = castN;
        i = typeIdx + 1;
        continue;
      }
      if (this.litEq(cid, "++" as usize) || this.litEq(cid, "--" as usize)) {
        let isInc = this.litEq(cid, "++" as usize);
        let oneNode = newNode(NodeKind.Int, 1, 1);
        oneNode.intVal = 1;
        oneNode.intVal64 = 1i64;
        let a = newNode(NodeKind.Assign, 1, 1);
        this.setNodeSpan(a, cid);
        a.op = TK_PLUSEQ if isInc else TK_MINUSEQ;
        a.left = expr;
        a.right = oneNode;
        expr = a;
        i += 1;
        continue;
      }
      if (this.litEq(cid, "!" as usize)) {
        let trapFn = newNode(NodeKind.Ident, 1, 1);
        this.setNodeSpan(trapFn, cid);
        trapFn.namePtr = "__trap" as usize;
        trapFn.nameLen = 6;
        let trapCall = newNode(NodeKind.Call, 1, 1);
        this.setNodeSpan(trapCall, cid);
        trapCall.left = trapFn;
        let cNode = newNode(NodeKind.Coalesce, 1, 1);
        this.setNodeSpan(cNode, cid);
        cNode.op = 2; // checked non-null assertion (`expr!`)
        cNode.left = expr;
        cNode.right = trapCall;
        expr = cNode;
        i += 1;
        continue;
      }
      i += 1;
    }
    return expr;
  }

  lowerPowCst(powId: i32): AstNode {
    let cv = this.children(powId);
    if (cv.count == 0) return newNode(NodeKind.Int, 1, 1);
    let lhs = this.lowerPostfixCst(cv.items[0]);
    if (cv.count >= 3) {
      let callNode = newNode(NodeKind.Call, 1, 1);
      this.setNodeSpan(callNode, powId);
      let idNode = newNode(NodeKind.Ident, 1, 1);
      let isDot = this.litEq(cv.items[1], ".**" as usize);
      idNode.namePtr = ("__bpow" if isDot else "__pow") as usize;
      idNode.nameLen = 6 if isDot else 5;
      callNode.left = idNode;
      appendChild(callNode, lhs);
      appendChild(callNode, this.lowerUnaryCst(cv.items[2]));
      return callNode;
    }
    return lhs;
  }

  lowerAwaitExprCst(awaitId: i32): AstNode {
    let cv = this.children(awaitId);
    let an = newNode(NodeKind.Await, 1, 1);
    this.setNodeSpan(an, awaitId);
    if (cv.count >= 2) {
      let rk = this.node(cv.items[1]).kind;
      if (rk == CST_R_POSTFIX_EXPR) {
        an.left = this.lowerPostfixCst(cv.items[1]);
      } else if (rk == CST_R_UNARY_EXPR) {
        an.left = this.lowerUnaryCst(cv.items[1]);
      }
    }
    return an;
  }

  lowerCatchExprCst(catchId: i32): AstNode {
    let cv = this.children(catchId);
    if (cv.count == 0) return newNode(NodeKind.Int, 1, 1);
    let lhs = this.lowerUnaryCst(cv.items[0]);
    if (cv.count < 2) return lhs;
    let i = 1;
    if (i < cv.count && this.litEq(cv.items[i], "catch" as usize)) {
      i += 1;
      let tn = newNode(NodeKind.Try, 1, 1);
      this.setNodeSpan(tn, catchId);
      tn.left = lhs;
      if (i + 3 < cv.count && this.litEq(cv.items[i], "(" as usize)) {
        let varTok = cv.items[i + 1];
        tn.op = 1;
        tn.namePtr = this.textPtr(varTok);
        tn.nameLen = this.textLen(varTok);
        let bi = i + 3;
        while (bi < cv.count && this.node(cv.items[bi]).kind != CST_R_BLOCK) bi += 1;
        if (bi < cv.count) tn.right = this.lowerBlockCst(cv.items[bi]);
      } else if (i < cv.count && this.node(cv.items[i]).kind == CST_R_CATCH_EXPR) {
        tn.op = 2;
        tn.right = this.lowerCatchExprCst(cv.items[i]);
      } else if (i < cv.count && this.node(cv.items[i]).kind == CST_R_UNARY_EXPR) {
        tn.op = 2;
        tn.right = this.lowerUnaryCst(cv.items[i]);
      }
      return tn;
    }
    return lhs;
  }

  lowerUnaryCst(unId: i32): AstNode {
    let cv = this.children(unId);
    if (cv.count == 0) return newNode(NodeKind.Int, 1, 1);
    if (cv.count == 1 && this.node(cv.items[0]).kind == CST_R_AWAIT_EXPR) {
      return this.lowerAwaitExprCst(cv.items[0]);
    }
    if (cv.count == 1 && this.node(cv.items[0]).kind == CST_R_POW_EXPR) {
      return this.lowerPowCst(cv.items[0]);
    }
    if (cv.count >= 2) {
      let opId = cv.items[0];
      if (this.litEq(opId, "**" as usize)) {
        let inner = newNode(NodeKind.Unary, 1, 1);
        this.setNodeSpan(inner, unId);
        inner.op = TK_STAR;
        inner.left = this.lowerUnaryCst(cv.items[1]);
        let outer = newNode(NodeKind.Unary, 1, 1);
        this.setNodeSpan(outer, unId);
        outer.op = TK_STAR;
        outer.left = inner;
        return outer;
      }
      let op = 0;
      if (this.litEq(opId, "-" as usize)) op = TK_MINUS;
      else if (this.litEq(opId, "!" as usize)) op = TK_BANG;
      else if (this.litEq(opId, "~" as usize)) op = TK_TILDE;
      else if (this.litEq(opId, "*" as usize)) op = TK_STAR;
      else if (this.litEq(opId, "&" as usize)) op = TK_AMP;
      let un = newNode(NodeKind.Unary, 1, 1);
      this.setNodeSpan(un, unId);
      un.op = op;
      un.left = this.lowerUnaryCst(cv.items[1]);
      return un;
    }
    return newNode(NodeKind.Int, 1, 1);
  }

  cstUnwrapBinOp(opId: i32): i32 {
    if (this.node(opId).kind == CST_R_BIN_OP) {
      let ov = this.children(opId);
      if (ov.count >= 1) return ov.items[0];
    }
    return opId;
  }

  cstBinOpIsShr(opId: i32): bool {
    if (this.node(opId).kind == CST_R_BIN_OP) {
      let ov = this.children(opId);
      if (ov.count >= 2) return true;
      if (ov.count == 1) return this.litEq(ov.items[0], ">>" as usize);
    }
    return this.litEq(opId, ">>" as usize);
  }

  cstBinOpCode(opId: i32): i32 {
    if (this.node(opId).kind == CST_R_BIN_OP) {
      let ov = this.children(opId);
      if (ov.count >= 2) return TK_SHR;
      if (ov.count == 1) opId = ov.items[0];
    }
    if (this.litEq(opId, "??" as usize)) return TK_QMARK_QMARK;
    if (this.litEq(opId, "||" as usize)) return TK_OROR;
    if (this.litEq(opId, "&&" as usize)) return TK_ANDAND;
    if (this.litEq(opId, "|" as usize)) return TK_PIPE;
    if (this.litEq(opId, "^" as usize)) return TK_CARET;
    if (this.litEq(opId, "&" as usize)) return TK_AMP;
    if (this.litEq(opId, "==" as usize)) return TK_EQEQ;
    if (this.litEq(opId, "!=" as usize)) return TK_NEQ;
    if (this.litEq(opId, "<=" as usize)) return TK_LTE;
    if (this.litEq(opId, ">=" as usize)) return TK_GTE;
    if (this.litEq(opId, "<" as usize)) return TK_LT;
    if (this.litEq(opId, ">" as usize)) return TK_GT;
    if (this.tokIs(opId, TOK_KW_IN)) return TK_IN;
    if (this.tokIs(opId, TOK_KW_IS)) return TK_IS;
    if (this.litEq(opId, ".." as usize) || this.litEq(opId, "..=" as usize)) return TK_DOTDOT;
    if (this.litEq(opId, "<<" as usize)) return TK_SHL;
    if (this.litEq(opId, ">>" as usize)) return TK_SHR;
    if (this.litEq(opId, "+" as usize) || this.litEq(opId, ".+" as usize)) return TK_PLUS;
    if (this.litEq(opId, "-" as usize) || this.litEq(opId, ".-" as usize)) return TK_MINUS;
    if (this.litEq(opId, "*" as usize) || this.litEq(opId, ".*" as usize)) return TK_STAR;
    if (this.litEq(opId, "/" as usize) || this.litEq(opId, "./" as usize)) return TK_SLASH;
    if (this.litEq(opId, "%" as usize)) return TK_PERCENT;
    return 0;
  }

  cstBinOpPrec(opId: i32): i32 {
    if (this.node(opId).kind == CST_R_BIN_OP) {
      let ov = this.children(opId);
      if (ov.count >= 2) return 13;
      if (ov.count == 1) opId = ov.items[0];
    }
    if (this.litEq(opId, "|>" as usize)) return 3;
    if (this.litEq(opId, "??" as usize)) return 4;
    if (this.litEq(opId, "||" as usize)) return 5;
    if (this.litEq(opId, "&&" as usize)) return 6;
    if (this.litEq(opId, "|" as usize)) return 7;
    if (this.litEq(opId, "^" as usize)) return 8;
    if (this.litEq(opId, "&" as usize)) return 9;
    if (this.litEq(opId, "==" as usize) || this.litEq(opId, "!=" as usize)) return 10;
    if (
      this.litEq(opId, "<=" as usize) || this.litEq(opId, ">=" as usize) ||
      this.litEq(opId, "<" as usize) || this.litEq(opId, ">" as usize) ||
      this.tokIs(opId, TOK_KW_IN) || this.tokIs(opId, TOK_KW_IS)
    ) return 11;
    if (this.litEq(opId, ".." as usize) || this.litEq(opId, "..=" as usize)) return 12;
    if (this.litEq(opId, "<<" as usize) || this.litEq(opId, ">>" as usize)) return 13;
    if (
      this.litEq(opId, "+" as usize) || this.litEq(opId, "-" as usize) ||
      this.litEq(opId, ".+" as usize) || this.litEq(opId, ".-" as usize)
    ) return 14;
    if (
      this.litEq(opId, "*" as usize) || this.litEq(opId, "/" as usize) ||
      this.litEq(opId, "%" as usize) || this.litEq(opId, ".*" as usize) ||
      this.litEq(opId, "./" as usize)
    ) return 15;
    return 0;
  }

  isRelChainOp(opCode: i32): bool {
    return opCode == TK_LT || opCode == TK_LTE || opCode == TK_GT || opCode == TK_GTE;
  }

  leftmostTokenIsLParen(nodeId: i32): bool {
    let rProbe = nodeId;
    while (rProbe >= 0 && this.node(rProbe).firstChild >= 0) {
      rProbe = this.node(rProbe).firstChild;
    }
    return rProbe >= 0 && this.litEq(rProbe, "(" as usize);
  }

  lowerBinPratt(items: i32*, count: i32, pos: i32*, minPrec: i32): AstNode {
    let lhsIdx = pos[0];
    pos[0] = lhsIdx + 1;
    let lhs = this.lowerBinLevelCst(items[lhsIdx]);
    while (pos[0] + 1 < count) {
      let opPos = pos[0];
      let opNodeId = items[opPos];
      let opPrec = this.cstBinOpPrec(opNodeId);
      if (opPrec < minPrec) break;
      let opTok = this.cstUnwrapBinOp(opNodeId);
      let isPipe = opPrec == 3 && this.litEq(opTok, "|>" as usize);
      let opCode = 0 if isPipe else this.cstBinOpCode(opNodeId);
      pos[0] = opPos + 1;

      if (isPipe) {
        let rhs = this.lowerBinPratt(items, count, pos, opPrec + 1);
        if (rhs.kind == NodeKind.Call) {
          lhs.next = rhs.firstChild;
          rhs.firstChild = lhs;
          lhs = rhs;
        } else {
          let cNode = newNode(NodeKind.Call, 1, 1);
          this.setNodeSpan(cNode, opTok);
          cNode.left = rhs;
          appendChild(cNode, lhs);
          lhs = cNode;
        }
        continue;
      }

      if (opCode == TK_QMARK_QMARK) {
        let rhs = this.lowerBinPratt(items, count, pos, opPrec + 1);
        let cNode = newNode(NodeKind.Coalesce, 1, 1);
        this.setNodeSpan(cNode, opTok);
        cNode.left = lhs;
        cNode.right = rhs;
        lhs = cNode;
        continue;
      }

      if (opCode == TK_DOTDOT) {
        let rhs = this.lowerBinPratt(items, count, pos, opPrec + 1);
        let rNode = newNode(NodeKind.Range, 1, 1);
        this.setNodeSpan(rNode, opTok);
        rNode.op = 1 if this.litEq(opTok, "..=" as usize) else 0;
        rNode.left = lhs;
        rNode.right = rhs;
        lhs = rNode;
        continue;
      }

      if (opCode == TK_IS) {
        let rhsExpr = this.lowerBinPratt(items, count, pos, opPrec + 1);
        let isNode = newNode(NodeKind.Is, 1, 1);
        this.setNodeSpan(isNode, opTok);
        isNode.left = lhs;
        if (rhsExpr.kind == NodeKind.Ident) {
          let tNode = newNode(NodeKind.TypeNamed, 1, 1);
          tNode.namePtr = rhsExpr.namePtr;
          tNode.nameLen = rhsExpr.nameLen;
          isNode.typeNode = tNode;
        }
        lhs = isNode;
        continue;
      }

      if (this.isRelChainOp(opCode)) {
        let rhsMidPos = pos[0];
        let rhs = this.lowerBinPratt(items, count, pos, opPrec + 1);
        let hasNextRel = false;
        let nextOpCode = 0;
        if (pos[0] + 1 < count) {
          nextOpCode = this.cstBinOpCode(items[pos[0]]);
          hasNextRel = this.isRelChainOp(nextOpCode);
        }
        if (!hasNextRel) {
          let bn = newNode(NodeKind.Binary, 1, 1);
          this.setNodeSpan(bn, opTok);
          bn.op = opCode;
          bn.left = lhs;
          bn.right = rhs;
          lhs = bn;
          continue;
        }

        // Chained relational comparison (`a < b < c`) or GLR generic-call recovery (`ident < Type > ( args )`)
        let chainAcc: AstNode? = null;
        let prevRhs: AstNode = rhs;
        if (
          opCode == TK_LT &&
          nextOpCode == TK_GT &&
          (lhs.kind == NodeKind.Ident || lhs.kind == NodeKind.Member) &&
          rhs.kind == NodeKind.Ident &&
          this.leftmostTokenIsLParen(items[pos[0] + 1])
        ) {
          let gtOpPos = pos[0];
          pos[0] = gtOpPos + 1;
          let rhs2 = this.lowerBinPratt(items, count, pos, opPrec + 1);
          let tn = newNode(NodeKind.TypeNamed, 1, 1);
          this.setNodeSpan(tn, items[rhsMidPos]);
          tn.namePtr = rhs.namePtr;
          tn.nameLen = rhs.nameLen;
          tn.extPtr = rhs.extPtr;
          tn.extLen = rhs.extLen;
          tn.op = rhs.op;
          let parentOfBase: AstNode? = null;
          let baseNode: AstNode? = rhs2;
          while (baseNode != null) {
            let bk = baseNode.kind;
            if (bk == NodeKind.Member || bk == NodeKind.OptMember || bk == NodeKind.Index || bk == NodeKind.Slice || bk == NodeKind.Cast || bk == NodeKind.PathInv || bk == NodeKind.PathRec) {
              parentOfBase = baseNode;
              baseNode = baseNode.left;
            } else {
              break;
            }
          }
          let gc = newNode(NodeKind.Call, 1, 1);
          this.setNodeSpan(gc, items[lhsIdx]);
          gc.left = lhs;
          gc.extra = tn;
          if (baseNode != null) {
            if (baseNode.kind == NodeKind.ArrayLit && baseNode.op == 1) {
              let chArg = baseNode.firstChild;
              while (chArg != null) {
                let nxtArg = chArg.next;
                chArg.next = null;
                appendChild(gc, chArg);
                chArg = nxtArg;
              }
            } else {
              appendChild(gc, baseNode);
            }
          }
          let resNode = gc;
          if (parentOfBase != null) {
            parentOfBase.left = gc;
            resNode = rhs2;
          }
          prevRhs = resNode;
        } else {
          let firstCmp = newNode(NodeKind.Binary, 1, 1);
          this.setNodeSpan(firstCmp, opTok);
          firstCmp.op = opCode;
          firstCmp.left = lhs;
          firstCmp.right = rhs;
          chainAcc = firstCmp;
        }
        while (pos[0] + 1 < count) {
          let rOpNode = items[pos[0]];
          let rOp = this.cstBinOpCode(rOpNode);
          if (!this.isRelChainOp(rOp)) break;
          let rOpTok = this.cstUnwrapBinOp(rOpNode);
          pos[0] = pos[0] + 1;
          let rRhs = this.lowerBinPratt(items, count, pos, opPrec + 1);
          let cm = newNode(NodeKind.Binary, 1, 1);
          this.setNodeSpan(cm, rOpTok);
          cm.op = rOp;
          cm.left = prevRhs;
          cm.right = rRhs;
          if (chainAcc == null) chainAcc = cm;
          else {
            let an = newNode(NodeKind.Binary, 1, 1);
            an.op = TK_ANDAND;
            an.left = chainAcc;
            an.right = cm;
            chainAcc = an;
          }
          prevRhs = rRhs;
        }
        lhs = chainAcc if chainAcc != null else prevRhs;
        continue;
      }

      let rhs = this.lowerBinPratt(items, count, pos, opPrec + 1);
      let bn = newNode(NodeKind.Binary, 1, 1);
      this.setNodeSpan(bn, opTok);
      bn.op = opCode;
      bn.left = lhs;
      bn.right = rhs;
      if (opCode != TK_SHR && this.textLen(opTok) == 2 && ((this.textPtr(opTok) as u8*)[0] as i32) == '.') {
        bn.intVal = 1;
      }
      lhs = bn;
    }
    return lhs;
  }

  @alloc(ManualScratch)
  lowerBinLevelCst(id: i32): AstNode {
    let k = this.node(id).kind;
    if (k == CST_R_CATCH_EXPR) return this.lowerCatchExprCst(id);
    if (k == CST_R_UNARY_EXPR) return this.lowerUnaryCst(id);
    if (k == CST_R_POSTFIX_EXPR) return this.lowerPostfixCst(id);
    if (k == CST_R_PRIMARY_EXPR) return this.lowerPrimaryCst(id);
    let cv = this.children(id);
    if (cv.count == 0) return newNode(NodeKind.Int, 1, 1);
    if (cv.count == 1) return this.lowerBinLevelCst(cv.items[0]);
    if (k == CST_R_BIN_EXPR) {
      let nOps = 0;
      let cur = id;
      while (cur >= 0 && this.node(cur).kind == CST_R_BIN_EXPR) {
        let scv = this.children(cur);
        if (scv.count == 3) {
          nOps += 1;
          cur = scv.items[0];
        } else {
          break;
        }
      }
      if (nOps == 0) {
        return this.lowerBinLevelCst(cv.items[0]);
      }
      let flatCount = nOps * 2 + 1;
      let scMark = scratchMark();
      let flat = scratchAlloc((flatCount * 4) as usize) as i32*;
      let idx = flatCount - 1;
      cur = id;
      while (idx >= 2 && cur >= 0 && this.node(cur).kind == CST_R_BIN_EXPR) {
        let scv = this.children(cur);
        if (scv.count != 3) break;
        flat[idx] = scv.items[2];
        flat[idx - 1] = scv.items[1];
        idx -= 2;
        cur = scv.items[0];
      }
      flat[0] = cur;
      let posBuf = scratchAlloc(4) as i32*;
      posBuf[0] = 0;
      let res = this.lowerBinPratt(flat, flatCount, posBuf, 1);
      scratchReset(scMark);
      return res;
    }
    return this.lowerBinLevelCst(cv.items[0]);
  }

  lowerTernaryCst(id: i32): AstNode {
    if (this.node(id).kind == CST_R_COND_EXPR) {
      let cv = this.children(id);
      if (cv.count == 0) return newNode(NodeKind.Int, 1, 1);
      let thenExpr = this.lowerBinLevelCst(cv.items[0]);
      if (cv.count >= 5) {
        let tn = newNode(NodeKind.Ternary, 1, 1);
        this.setNodeSpan(tn, id);
        tn.left = this.lowerBinLevelCst(cv.items[2]);
        tn.right = thenExpr;
        tn.extra = this.lowerTernaryCst(cv.items[4]);
        return tn;
      }
      return thenExpr;
    }
    return this.lowerBinLevelCst(id);
  }

  lowerLambdaCst(lamId: i32): AstNode {
    let cv = this.children(lamId);
    let lamNode = newNode(NodeKind.Lambda, 1, 1);
    this.setNodeSpan(lamNode, lamId);
    let i = 0;
    if (i < cv.count && this.litEq(cv.items[i], "async" as usize)) {
      lamNode.op = lamNode.op | DECL_FLAG_ASYNC;
      i += 1;
    }
    if (i < cv.count && this.node(cv.items[i]).kind == LEX_IDENT) {
      let pn = newNode(NodeKind.Param, 1, 1);
      this.setNodeSpan(pn, cv.items[i]);
      pn.namePtr = this.textPtr(cv.items[i]);
      pn.nameLen = this.textLen(cv.items[i]);
      appendChild(lamNode, pn);
      i += 1;
    } else {
      while (i < cv.count && !this.litEq(cv.items[i], "=>" as usize)) {
        if (this.node(cv.items[i]).kind == CST_R_LAMBDA_PARAM_LIST) {
          let pv = this.children(cv.items[i]);
          for (let j = 0; j < pv.count; j++) {
            if (this.node(pv.items[j]).kind == CST_R_LAMBDA_PARAM) {
              let lpv = this.children(pv.items[j]);
              if (lpv.count >= 1) {
                let pn = newNode(NodeKind.Param, 1, 1);
                this.setNodeSpan(pn, pv.items[j]);
                pn.namePtr = this.textPtr(lpv.items[0]);
                pn.nameLen = this.textLen(lpv.items[0]);
                if (lpv.count >= 3) pn.typeNode = this.lowerTypeRefCst(lpv.items[2]);
                appendChild(lamNode, pn);
              }
            }
          }
        } else if (this.node(cv.items[i]).kind == CST_R_TYPE_REF) {
          lamNode.typeNode = this.lowerTypeRefCst(cv.items[i]);
        }
        i += 1;
      }
    }
    while (i < cv.count && !this.litEq(cv.items[i], "=>" as usize)) i += 1;
    if (i + 1 < cv.count) {
      let bodyId = cv.items[i + 1];
      if (this.node(bodyId).kind == CST_R_BLOCK) {
        lamNode.right = this.lowerBlockCst(bodyId);
      } else {
        lamNode.right = this.lowerExprCst(bodyId);
      }
    }
    return lamNode;
  }

  lowerAssignOpCode(opId: i32): i32 {
    if (this.node(opId).kind == CST_R_ASSIGN_OP) {
      let ov = this.children(opId);
      if (ov.count >= 2) return TK_SHREQ;
      if (ov.count >= 1) opId = ov.items[0];
    }
    if (this.litEq(opId, "=" as usize)) return TK_EQ;
    if (this.litEq(opId, "+=" as usize)) return TK_PLUSEQ;
    if (this.litEq(opId, "-=" as usize)) return TK_MINUSEQ;
    if (this.litEq(opId, "*=" as usize)) return TK_STAREQ;
    if (this.litEq(opId, "/=" as usize)) return TK_SLASHEQ;
    if (this.litEq(opId, "%=" as usize)) return TK_PERCENTEQ;
    if (this.litEq(opId, "&=" as usize)) return TK_AMPEQ;
    if (this.litEq(opId, "|=" as usize)) return TK_PIPEEQ;
    if (this.litEq(opId, "^=" as usize)) return TK_CARETEQ;
    if (this.litEq(opId, "<<=" as usize)) return TK_SHLEQ;
    if (this.litEq(opId, "&&=" as usize)) return TK_ANDANDEQ;
    if (this.litEq(opId, "||=" as usize)) return TK_OROREQ;
    if (this.litEq(opId, "??=" as usize)) return TK_QMARK_QMARKEQ;
    return 0;
  }

  lowerIfArmCst(armId: i32): AstNode? {
    let k = this.node(armId).kind;
    if (k == CST_R_EXPR) return this.lowerExprCst(armId);
    if (k == CST_R_EXPR_BLOCK) {
      let bv = this.children(armId);
      let blkNode = newNode(NodeKind.Block, 1, 1);
      this.setNodeSpan(blkNode, armId);
      for (let i = 0; i < bv.count; i++) {
        let ck = this.node(bv.items[i]).kind;
        if (ck == CST_R_STMT) appendChild(blkNode, this.lowerStmtCst(bv.items[i]));
        else if (ck == CST_R_EXPR) appendChild(blkNode, this.lowerExprCst(bv.items[i]));
      }
      return blkNode;
    }
    return newNode(NodeKind.Int, 1, 1);
  }

  lowerExprCst(id: i32): AstNode? {
    if (id < 0) return null;
    let n = this.node(id);
    if (n.kind == CST_R_BIN_EXPR) return this.lowerBinLevelCst(id);
    if (n.kind == CST_R_COND_EXPR) return this.lowerTernaryCst(id);
    if (n.kind == CST_R_EXPR) {
      let cv = this.children(id);
      if (cv.count == 0) return newNode(NodeKind.Int, 1, 1);
      return this.lowerExprCst(cv.items[0]);
    }
    if (n.kind == CST_R_ASSIGN_EXPR || n.kind == CST_R_STMT_EXPR) {
      let cv = this.children(id);
      if (cv.count == 0) return newNode(NodeKind.Int, 1, 1);
      let c0k = this.node(cv.items[0]).kind;
      if (cv.count == 1 && (c0k == CST_R_ASSIGN_EXPR || c0k == CST_R_EXPR)) {
        return this.lowerExprCst(cv.items[0]);
      }
      if (c0k == CST_R_LAMBDA_EXPR) {
        return this.lowerLambdaCst(cv.items[0]);
      }
      let lhs = this.lowerTernaryCst(cv.items[0]);
      if (cv.count >= 3) {
        let aOp = this.lowerAssignOpCode(cv.items[1]);
        if (aOp != 0) {
          let rhs = this.lowerExprCst(cv.items[2]);
          if (aOp == TK_ANDANDEQ || aOp == TK_OROREQ || aOp == TK_QMARK_QMARKEQ) {
            let cond: AstNode? = cloneAstTree(lhs, 0);
            if (aOp == TK_OROREQ) {
              let neg = newNode(NodeKind.Unary, 1, 1);
              this.setNodeSpan(neg, id);
              neg.op = TK_BANG;
              neg.left = cond;
              cond = neg;
            } else if (aOp == TK_QMARK_QMARKEQ) {
              let eqN = newNode(NodeKind.Binary, 1, 1);
              this.setNodeSpan(eqN, id);
              eqN.op = TK_EQEQ;
              eqN.left = cond;
              let nullN = newNode(NodeKind.Null, 1, 1);
              this.setNodeSpan(nullN, id);
              eqN.right = nullN;
              cond = eqN;
            }
            let asgN = newNode(NodeKind.Assign, 1, 1);
            this.setNodeSpan(asgN, id);
            asgN.op = TK_EQ;
            asgN.left = cloneAstTree(lhs, 0);
            asgN.right = rhs;
            let eStmt = newNode(NodeKind.ExprStmt, 1, 1);
            this.setNodeSpan(eStmt, id);
            eStmt.left = asgN;
            let thenBlk = newNode(NodeKind.Block, 1, 1);
            this.setNodeSpan(thenBlk, id);
            appendChild(thenBlk, eStmt);
            let ifN = newNode(NodeKind.If, 1, 1);
            this.setNodeSpan(ifN, id);
            ifN.left = cond;
            ifN.right = thenBlk;
            let resBlk = newNode(NodeKind.Block, 1, 1);
            this.setNodeSpan(resBlk, id);
            appendChild(resBlk, ifN);
            appendChild(resBlk, lhs);
            return resBlk;
          }
          let binOp = compoundBinOpCst(aOp);
          if (binOp != 0) {
            let bn = newNode(NodeKind.Binary, 1, 1);
            this.setNodeSpan(bn, id);
            bn.op = binOp;
            bn.left = cloneAstTree(lhs, 0);
            bn.right = rhs;
            let an = newNode(NodeKind.Assign, 1, 1);
            this.setNodeSpan(an, id);
            an.op = TK_EQ;
            an.left = lhs;
            an.right = bn;
            return an;
          }
          let an = newNode(NodeKind.Assign, 1, 1);
          this.setNodeSpan(an, id);
          an.op = aOp;
          an.left = lhs;
          an.right = rhs;
          return an;
        }
      }
      return lhs;
    }
    return this.lowerBinLevelCst(id);
  }

  lowerIfStmtCst(id: i32): AstNode {
    let cv = this.children(id);
    let isComptime = this.node(id).kind == CST_R_COMPTIME_IF_STMT;
    let n = newNode(NodeKind.ComptimeIf if isComptime else NodeKind.If, 1, 1);
    this.setNodeSpan(n, id);
    let i = 0;
    while (i < cv.count && this.node(cv.items[i]).kind != CST_R_EXPR) i += 1;
    if (i < cv.count) {
      n.left = this.lowerExprCst(cv.items[i]);
      i += 1;
    }
    while (i < cv.count && this.node(cv.items[i]).kind != CST_R_STMT) i += 1;
    if (i < cv.count) {
      n.right = this.lowerStmtCst(cv.items[i]);
      i += 1;
    }
    while (i < cv.count && this.node(cv.items[i]).kind != CST_R_STMT) i += 1;
    if (i < cv.count) {
      n.extra = this.lowerStmtCst(cv.items[i]);
    }
    return n;
  }

  lowerPatternAtomExprCst(atomId: i32): AstNode {
    let av = this.children(atomId);
    if (av.count == 0) return newNode(NodeKind.Int, 1, 1);
    let i = 0;
    let neg = false;
    if (this.litEq(av.items[0], "-" as usize) && av.count >= 2) { neg = true; i = 1; }
    let tokId = av.items[i];
    let tk = this.node(tokId).kind;
    if (tk == LEX_INT) {
      let ip = newNode(NodeKind.Int, 1, 1);
      this.setNodeSpan(ip, atomId);
      let v64 = this.parseInt64(tokId);
      if (neg) v64 = -v64;
      ip.intVal = v64 as i32;
      ip.intVal64 = v64;
      return ip;
    }
    if (tk == LEX_FLOAT) {
      let fp = newNode(NodeKind.Float, 1, 1);
      this.setNodeSpan(fp, atomId);
      let fv = this.parseFloat(tokId);
      if (neg) fv = -fv;
      fp.setFloatVal(fv);
      return fp;
    }
    if (tk == LEX_STR) {
      let sp = newNode(NodeKind.Str, 1, 1);
      this.setNodeSpan(sp, atomId);
      let lenOut = (this.lcBuf + 20) as i32*;
      sp.namePtr = this.unquote(tokId, lenOut);
      sp.nameLen = lenOut[0];
      return sp;
    }
    if (this.tokIs(tokId, TOK_KW_TRUE) || this.tokIs(tokId, TOK_KW_FALSE)) {
      let bp = newNode(NodeKind.Bool, 1, 1);
      this.setNodeSpan(bp, atomId);
      bp.intVal = 1 if this.tokIs(tokId, TOK_KW_TRUE) else 0;
      return bp;
    }
    if (tk == CST_R_QNAME) {
      let qv = this.children(tokId);
      let qn = newNode(NodeKind.Qname, 1, 1);
      this.setNodeSpan(qn, tokId);
      if (qv.count >= 3) {
        qn.extPtr = this.textPtr(qv.items[0]);
        qn.extLen = this.textLen(qv.items[0]);
        qn.namePtr = this.textPtr(qv.items[2]);
        qn.nameLen = this.textLen(qv.items[2]);
      }
      return qn;
    }
    let idNode = newNode(NodeKind.Ident, 1, 1);
    this.setNodeSpan(idNode, tokId);
    idNode.namePtr = this.textPtr(tokId);
    idNode.nameLen = this.textLen(tokId);
    if (i + 2 < av.count && this.litEq(av.items[i + 1], "." as usize)) {
      let memNode = newNode(NodeKind.Member, 1, 1);
      this.setNodeSpan(memNode, atomId);
      memNode.left = idNode;
      memNode.namePtr = this.textPtr(av.items[i + 2]);
      memNode.nameLen = this.textLen(av.items[i + 2]);
      return memNode;
    }
    return idNode;
  }

  extractPatternBindingIdent(patId: i32): AstNode {
    let cur = patId;
    while (cur >= 0) {
      let k = this.node(cur).kind;
      if (k == CST_R_PATTERN || k == CST_R_PATTERN_ATOM) {
        let cv = this.children(cur);
        if (cv.count >= 1) {
          cur = cv.items[0];
          continue;
        }
      }
      break;
    }
    let idNode = newNode(NodeKind.Ident, 1, 1);
    this.setNodeSpan(idNode, cur);
    idNode.namePtr = this.textPtr(cur);
    idNode.nameLen = this.textLen(cur);
    return idNode;
  }

  lowerPatternAtomInto(atomId: i32, target: AstNode): void {
    let pav = this.children(atomId);
    if (pav.count == 0) return;
    let a0 = pav.items[0];
    // `@` sub-pattern binding: `x @ <pattern_atom>`
    if (pav.count >= 3 && this.node(a0).kind == LEX_IDENT && this.litEq(pav.items[1], "@" as usize)) {
      target.extPtr = this.textPtr(a0);
      target.extLen = this.textLen(a0);
      this.lowerPatternAtomInto(pav.items[2], target);
      return;
    }
    // Range pattern: `[-]?int (..=|..) [-]?int` (op=4 inclusive, op=5 exclusive)
    let rangeTokIdx = -1;
    let ri = 0;
    while (ri < pav.count) {
      if (this.litEq(pav.items[ri], "..=" as usize) || this.litEq(pav.items[ri], ".." as usize)) {
        rangeTokIdx = ri;
        break;
      }
      ri += 1;
    }
    if (rangeTokIdx > 0 && rangeTokIdx + 1 < pav.count) {
      let loVal = 0;
      if (this.litEq(pav.items[0], "-" as usize) && rangeTokIdx >= 2) {
        loVal = -this.parseInt(pav.items[1]);
      } else {
        loVal = this.parseInt(pav.items[0]);
      }
      let hiStart = rangeTokIdx + 1;
      let hiVal = 0;
      if (this.litEq(pav.items[hiStart], "-" as usize) && hiStart + 1 < pav.count) {
        hiVal = -this.parseInt(pav.items[hiStart + 1]);
      } else {
        hiVal = this.parseInt(pav.items[hiStart]);
      }
      let loNode = newNode(NodeKind.Int, 1, 1);
      this.setNodeSpan(loNode, pav.items[0]);
      loNode.intVal = loVal;
      loNode.intVal64 = loVal as i64;
      let hiNode = newNode(NodeKind.Int, 1, 1);
      this.setNodeSpan(hiNode, pav.items[hiStart]);
      hiNode.intVal = hiVal;
      hiNode.intVal64 = hiVal as i64;
      loNode.right = hiNode;
      target.op = 4 if this.litEq(pav.items[rangeTokIdx], "..=" as usize) else 5;
      target.left = loNode;
      target.right = null;
      return;
    }
    // Array/slice pattern: `[elem, ..., ...rest]` (op=6)
    if (this.litEq(a0, "[" as usize)) {
      target.op = 6;
      for (let ei = 1; ei < pav.count; ei++) {
        let eid = pav.items[ei];
        if (this.litEq(eid, "]" as usize)) break;
        if (this.litEq(eid, "," as usize)) continue;
        if (this.node(eid).kind == CST_R_PATTERN_ARRAY_ELEM) {
          let ev = this.children(eid);
          if (ev.count >= 1 && this.litEq(ev.items[0], "..." as usize)) {
            let rn = newNode(NodeKind.Ident, 1, 1);
            this.setNodeSpan(rn, eid);
            if (ev.count >= 2 && this.node(ev.items[1]).kind == LEX_IDENT) {
              rn.op = 1; // named rest `...rest`
              rn.namePtr = this.textPtr(ev.items[1]);
              rn.nameLen = this.textLen(ev.items[1]);
            } else {
              rn.op = 2; // anonymous rest `...`
            }
            appendChild(target, rn);
          } else if (ev.count >= 1) {
            let sub = newNode(NodeKind.Prop, 1, 1);
            this.setNodeSpan(sub, eid);
            this.lowerPatternIntoArm(ev.items[0], sub);
            appendChild(target, sub);
          }
        } else {
          let sub = newNode(NodeKind.Prop, 1, 1);
          this.setNodeSpan(sub, eid);
          this.lowerPatternIntoArm(eid, sub);
          appendChild(target, sub);
        }
      }
      return;
    }
    // Tuple pattern: `(p1, p2, ...)` (op=7)
    if (this.litEq(a0, "(" as usize)) {
      target.op = 7;
      for (let ti = 1; ti < pav.count; ti++) {
        let tid = pav.items[ti];
        if (this.litEq(tid, ")" as usize)) break;
        if (this.litEq(tid, "," as usize)) continue;
        let sub = newNode(NodeKind.Prop, 1, 1);
        this.setNodeSpan(sub, tid);
        this.lowerPatternIntoArm(tid, sub);
        appendChild(target, sub);
      }
      return;
    }
    if (this.litEq(a0, "-" as usize) && pav.count >= 2 && this.node(pav.items[1]).kind == LEX_INT) {
      target.intVal = -this.parseInt(pav.items[1]);
      target.op = 1;
      return;
    }
    if (this.node(a0).kind == LEX_INT) {
      target.intVal = this.parseInt(a0);
      target.op = 1;
      return;
    }
    if (this.litEq(a0, "true" as usize) && pav.count == 1) {
      target.intVal = 1;
      target.op = 1;
      return;
    }
    if (this.litEq(a0, "false" as usize) && pav.count == 1) {
      target.intVal = 0;
      target.op = 1;
      return;
    }
    let argStart = -1;
    if (
      pav.count >= 3 &&
      this.node(pav.items[0]).kind == LEX_IDENT &&
      this.litEq(pav.items[1], "." as usize) &&
      this.node(pav.items[2]).kind == LEX_IDENT
    ) {
      let qualTy = newNode(NodeKind.TypeNamed, 1, 1);
      this.setNodeSpan(qualTy, pav.items[0]);
      qualTy.namePtr = this.textPtr(pav.items[0]);
      qualTy.nameLen = this.textLen(pav.items[0]);
      target.typeNode = qualTy;
      target.namePtr = this.textPtr(pav.items[2]);
      target.nameLen = this.textLen(pav.items[2]);
      if (pav.count >= 4 && this.litEq(pav.items[3], "(" as usize)) {
        argStart = 4;
      }
    } else {
      target.namePtr = this.textPtr(a0);
      target.nameLen = this.textLen(a0);
      if (target.nameLen == 1 && ((target.namePtr as u8*)[0] as i32) == '_') {
        target.op = 2;
        return;
      }
      if (pav.count >= 2 && this.litEq(pav.items[1], "(" as usize)) {
        argStart = 2;
      }
    }
    if (argStart >= 0) {
      for (let bi = argStart; bi < pav.count; bi++) {
        let bid = pav.items[bi];
        if (this.litEq(bid, ")" as usize)) break;
        if (this.litEq(bid, "," as usize)) continue;
        appendChild(target, this.extractPatternBindingIdent(bid));
      }
    }
  }

  lowerPatternIntoArm(p0: i32, arm: AstNode): void {
    if (this.node(p0).kind == CST_R_PATTERN) {
      let pv = this.children(p0);
      let atomCount = 0;
      let firstAtom = -1;
      for (let pi = 0; pi < pv.count; pi++) {
        if (this.node(pv.items[pi]).kind == CST_R_PATTERN_ATOM) {
          if (firstAtom < 0) firstAtom = pv.items[pi];
          atomCount += 1;
        }
      }
      if (atomCount == 1 && firstAtom >= 0) {
        this.lowerPatternAtomInto(firstAtom, arm);
      } else if (atomCount > 1) {
        arm.op = 3;
        for (let pi = 0; pi < pv.count; pi++) {
          if (this.node(pv.items[pi]).kind == CST_R_PATTERN_ATOM) {
            let alt = newNode(NodeKind.Prop, 1, 1);
            this.setNodeSpan(alt, pv.items[pi]);
            this.lowerPatternAtomInto(pv.items[pi], alt);
            appendChild(arm, alt);
          }
        }
      }
    } else if (this.node(p0).kind == LEX_INT) {
      arm.intVal = this.parseInt(p0);
      arm.op = 1;
    } else {
      arm.namePtr = this.textPtr(p0);
      arm.nameLen = this.textLen(p0);
      if (arm.nameLen == 1 && ((arm.namePtr as u8*)[0] as i32) == '_') arm.op = 2;
    }
  }

  lowerMatchCst(id: i32): AstNode {
    let cv = this.children(id);
    let mNode = newNode(NodeKind.Match, 1, 1);
    this.setNodeSpan(mNode, id);
    if (cv.count >= 3 && this.node(cv.items[2]).kind == CST_R_EXPR) {
      mNode.left = this.lowerExprCst(cv.items[2]);
    }
    for (let i = 4; i < cv.count; i++) {
      let cid = cv.items[i];
      if (this.node(cid).kind == CST_R_MATCH_ARM) {
        let av = this.children(cid);
        if (av.count == 0) continue;
        let arm = newNode(NodeKind.Prop, 1, 1);
        this.setNodeSpan(arm, cid);
        this.lowerPatternIntoArm(av.items[0], arm);
        let j = 1;
        while (j < av.count && !this.litEq(av.items[j], "=>" as usize)) {
          if (!this.litEq(av.items[j], "if" as usize)) {
            arm.extra = this.lowerExprCst(av.items[j]);
          }
          j += 1;
        }
        if (j + 1 < av.count) {
          let rhsId = av.items[j + 1];
          let rk = this.node(rhsId).kind;
          if (rk == CST_R_BLOCK || rk == CST_R_RETURN_STMT) {
            arm.right = this.lowerStmtCst(rhsId);
          } else if (rk == CST_R_EXPR) {
            let es = newNode(NodeKind.ExprStmt, 1, 1);
            this.setNodeSpan(es, rhsId);
            es.left = this.lowerExprCst(rhsId);
            arm.right = es;
          }
        }
        appendChild(mNode, arm);
      }
    }
    return mNode;
  }

  collectPatternIdentsInto(patNodeId: i32, targetNode: AstNode): void {
    let cv = this.children(patNodeId);
    for (let i = 0; i < cv.count; i++) {
      let cid = cv.items[i];
      let cn = this.node(cid);
      if (cn.firstChild < 0 && cn.kind == LEX_IDENT) {
        let idNode = newNode(NodeKind.Ident, 1, 1);
        this.setNodeSpan(idNode, cid);
        idNode.namePtr = this.textPtr(cid);
        idNode.nameLen = this.textLen(cid);
        appendChild(targetNode, idNode);
      } else if (cn.firstChild >= 0) {
        this.collectPatternIdentsInto(cid, targetNode);
      }
    }
  }

  lowerPatternDestructureInto(patNodeId: i32, targetNode: AstNode): void {
    let cv = this.children(patNodeId);
    let isStructPat = false;
    for (let i = 0; i < cv.count; i++) {
      let cid = cv.items[i];
      if (this.litEq(cid, "{" as usize) || this.node(cid).kind == CST_R_PATTERN_FIELD) {
        isStructPat = true;
        break;
      }
    }
    if (isStructPat) {
      targetNode.op = 2;
      for (let i = 0; i < cv.count; i++) {
        let cid = cv.items[i];
        if (this.node(cid).kind == CST_R_PATTERN_FIELD) {
          let fv = this.children(cid);
          if (fv.count >= 1) {
            let fieldTok = fv.items[0];
            let bNode = newNode(NodeKind.Prop, 1, 1);
            this.setNodeSpan(bNode, cid);
            bNode.extPtr = this.textPtr(fieldTok);
            bNode.extLen = this.textLen(fieldTok);
            if (fv.count >= 3) {
              let bindId = this.extractPatternBindingIdent(fv.items[2]);
              bNode.namePtr = bindId.namePtr;
              bNode.nameLen = bindId.nameLen;
            } else {
              bNode.namePtr = this.textPtr(fieldTok);
              bNode.nameLen = this.textLen(fieldTok);
            }
            appendChild(targetNode, bNode);
          }
        }
      }
      return;
    }
    targetNode.op = 1;
    this.collectPatternIdentsInto(patNodeId, targetNode);
  }
}
