// SPDX-License-Identifier: AGPL-3.0-or-later
// Scalar Replacement of Aggregates (SROA) pass for non-escaping local struct allocations.
import { alloc, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_CALL,
  NK_CAST,
  NK_DEFER,
  NK_EXPR_STMT,
  NK_FN,
  NK_FOR,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_INT,
  NK_FLOAT,
  NK_LET,
  NK_MEMBER,
  NK_PARAM,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
  appendChild,
  newNode,
} from "../../stage0/ast";
import { CheckContext, FieldInfo, StructInfo, TY_F32, TY_F64, TY_I32, TY_I64, TY_PTR_TAG, TY_STRUCT_BASE, TY_USIZE } from "../../stage0/checker";
import { TK_EQ, TK_STAR } from "../../stage0/lexer";
import { MEM_TIER_STACK, MEM_TIER_UNIQUE } from "../../std/verify/memory-safety";
import { ownershipGetLocalTier } from "./ownership";

let gSroaPromoted: i32 = 0;
let gSroaStackBufPromoted: i32 = 0;
let gSroaShadowStackLowered: i32 = 0;
let gSroaScratchStackLowered: i32 = 0;
let gArenaMarkFnPtr: usize = 0;
let gArenaResetFnPtr: usize = 0;
let gScratchMarkFnPtr: usize = 0;
let gScratchAllocFnPtr: usize = 0;
let gScratchResetFnPtr: usize = 0;

export function sroaPromotedCount(): i32 {
  return gSroaPromoted;
}

export function sroaStackBufPromotedCount(): i32 {
  return gSroaStackBufPromoted;
}

export function sroaShadowStackLoweredCount(): i32 {
  return gSroaShadowStackLowered;
}

export function sroaScratchStackLoweredCount(): i32 {
  return gSroaScratchStackLowered;
}

@unsafe
function sroaMatchesFnName(namePtr: usize, nameLen: i32, targetPtr: usize, targetLen: i32): bool {
  if (namePtr == 0 || nameLen <= 0) return false;
  if (sliceEq(namePtr, nameLen, targetPtr, targetLen)) return true;
  if (nameLen > targetLen + 3 && load<u8>(namePtr) == 95 && load<u8>(namePtr + 1) == 109) {
    let k: i32 = 2;
    while (k < nameLen) {
      let ch: u8 = load<u8>(namePtr + (k as usize));
      if (ch >= 48 && ch <= 57) k += 1;
      else break;
    }
    if (k > 2 && k + 1 + targetLen == nameLen && load<u8>(namePtr + (k as usize)) == 95) {
      return sliceEq(namePtr + ((k + 1) as usize), targetLen, targetPtr, targetLen);
    }
  }
  return false;
}

struct SroaCand {
  letNodePtr: usize;
  localIdx: i32;
  escaped: i32;
  isRecordLit: i32;
  firstSlot: usize;
  next: usize;
}

function isAllocCall(exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n = exprPtr as AstNode;
  if (n.kind == NK_CALL && n.left != 0) {
    let cal = n.left as AstNode;
    if (cal.kind == NK_IDENT && sliceEq(cal.namePtr, cal.nameLen, "alloc" as usize, 5)) {
      return true;
    }
  }
  return false;
}

function isStructAllocInit(exprPtr: usize): i32 {
  if (exprPtr == 0) return 0;
  let n = exprPtr as AstNode;
  // 1: Record literal `StructName { ... }`
  if (n.kind == NK_RECORD_LIT && n.left != 0) return 1;
  // 2: `alloc(...) as StructName`
  if (n.kind == NK_CALL && n.resolvedIdx == -4 && n.firstChild != 0) {
    if (isAllocCall(n.firstChild)) return 2;
  }
  if (n.kind == NK_CAST && isAllocCall(n.left)) return 2;
  return 0;
}

function findCand(head: usize, localIdx: i32): usize {
  let cur = head;
  while (cur != 0) {
    let c = cur as SroaCand;
    if (c.localIdx == localIdx) return cur;
    cur = c.next;
  }
  return 0;
}

function getOrAddSlot(candPtr: usize, offset: i32, typeId: i32): usize {
  let cand = candPtr as SroaCand;
  let cur = cand.firstSlot;
  while (cur != 0) {
    let s = cur as SroaSlot;
    if (s.offset == offset) return cur;
    cur = s.next;
  }
  let np = alloc(sizeof(SroaSlot));
  let s = np as SroaSlot;
  s.offset = offset;
  s.typeId = typeId;
  s.localIdx = -1;
  s.next = cand.firstSlot;
  cand.firstSlot = np;
  return np;
}

// Alias `SroaFieldSlot` as `SroaSlot` locally using identical layout
struct SroaSlot {
  offset: i32;
  typeId: i32;
  localIdx: i32;
  next: usize;
}

@unsafe
function collectCandsInStmt(stmtPtr: usize, headPtr: usize): void {
  if (stmtPtr == 0) return;
  let n = stmtPtr as AstNode;
  let k = n.kind;
  if (k == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      collectCandsInStmt(c, headPtr);
      c = (c as AstNode).next;
    }
    return;
  }
  if (k == NK_LET && n.resolvedIdx >= 0 && n.right != 0) {
    let kindInit = isStructAllocInit(n.right);
    if (kindInit != 0) {
      let cp = alloc(sizeof(SroaCand));
      let cand = cp as SroaCand;
      cand.letNodePtr = stmtPtr;
      cand.localIdx = n.resolvedIdx;
      cand.escaped = 0;
      cand.isRecordLit = 1 if kindInit == 1 else 0;
      cand.firstSlot = 0;
      cand.next = load<usize>(headPtr);
      store<usize>(headPtr, cp);
    }
    return;
  }
  if (k == NK_IF) {
    collectCandsInStmt(n.right, headPtr);
    collectCandsInStmt(n.extra, headPtr);
    return;
  }
  if (k == NK_WHILE) {
    collectCandsInStmt(n.right, headPtr);
    return;
  }
  if (k == NK_FOR) {
    collectCandsInStmt(n.extra, headPtr);
    collectCandsInStmt(n.firstChild, headPtr);
    return;
  }
  if (k == NK_DEFER) {
    collectCandsInStmt(n.left, headPtr);
  }
}

function analyzeExprEscapes(exprPtr: usize, candHead: usize, allowMemberBase: bool): void {
  if (exprPtr == 0) return;
  let n = exprPtr as AstNode;
  let k = n.kind;
  if (k == NK_IDENT) {
    if (!allowMemberBase && n.resolvedIdx >= 0) {
      let cp = findCand(candHead, n.resolvedIdx);
      if (cp != 0) (cp as SroaCand).escaped = 1;
    }
    return;
  }
  if (k == NK_MEMBER) {
    if (n.left != 0 && (n.left as AstNode).kind == NK_IDENT) {
      let base = n.left as AstNode;
      let cp = findCand(candHead, base.resolvedIdx);
      if (cp != 0) {
        getOrAddSlot(cp, n.resolvedIdx, n.resolvedType);
        return;
      }
    }
    analyzeExprEscapes(n.left, candHead, false);
    return;
  }
  if (k == NK_ASSIGN) {
    // Allow `s.field = rhs` on LHS
    analyzeExprEscapes(n.left, candHead, false);
    analyzeExprEscapes(n.right, candHead, false);
    return;
  }
  if (k == NK_CALL) {
    analyzeExprEscapes(n.left, candHead, false);
    let a = n.firstChild;
    while (a != 0) {
      analyzeExprEscapes(a, candHead, false);
      a = (a as AstNode).next;
    }
    return;
  }
  if (k == NK_BINARY || k == NK_INDEX) {
    analyzeExprEscapes(n.left, candHead, false);
    analyzeExprEscapes(n.right, candHead, false);
    return;
  }
  if (k == NK_UNARY || k == NK_CAST) {
    analyzeExprEscapes(n.left, candHead, false);
    return;
  }
  if (k == NK_TERNARY) {
    analyzeExprEscapes(n.left, candHead, false);
    analyzeExprEscapes(n.right, candHead, false);
    analyzeExprEscapes(n.extra, candHead, false);
    return;
  }
  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let c = n.firstChild;
    while (c != 0) {
      let ch = c as AstNode;
      if (ch.kind == NK_PROP) analyzeExprEscapes(ch.right, candHead, false);
      else analyzeExprEscapes(c, candHead, false);
      c = ch.next;
    }
  }
}

function analyzeStmtEscapes(stmtPtr: usize, candHead: usize): void {
  if (stmtPtr == 0) return;
  let n = stmtPtr as AstNode;
  let k = n.kind;
  if (k == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      analyzeStmtEscapes(c, candHead);
      c = (c as AstNode).next;
    }
    return;
  }
  if (k == NK_LET) {
    let cp = findCand(candHead, n.resolvedIdx);
    if (cp != 0 && (cp as SroaCand).letNodePtr == stmtPtr) {
      // Inspect record literal field initializer values for escapes of OTHER candidates
      if (n.right != 0 && (n.right as AstNode).kind == NK_RECORD_LIT) {
        let p = (n.right as AstNode).firstChild;
        while (p != 0) {
          let pn = p as AstNode;
          if (pn.kind == NK_PROP) {
            getOrAddSlot(cp, pn.resolvedIdx, pn.resolvedType);
            analyzeExprEscapes(pn.right, candHead, false);
          }
          p = pn.next;
        }
      }
      return;
    }
    analyzeExprEscapes(n.right, candHead, false);
    return;
  }
  if (k == NK_EXPR_STMT || k == NK_RETURN) {
    analyzeExprEscapes(n.left, candHead, false);
    return;
  }
  if (k == NK_IF) {
    analyzeExprEscapes(n.left, candHead, false);
    analyzeStmtEscapes(n.right, candHead);
    analyzeStmtEscapes(n.extra, candHead);
    return;
  }
  if (k == NK_WHILE) {
    analyzeExprEscapes(n.left, candHead, false);
    analyzeStmtEscapes(n.right, candHead);
    return;
  }
  if (k == NK_FOR) {
    analyzeStmtEscapes(n.extra, candHead);
    analyzeExprEscapes(n.left, candHead, false);
    analyzeExprEscapes(n.right, candHead, false);
    analyzeStmtEscapes(n.firstChild, candHead);
    return;
  }
  if (k == NK_DEFER) {
    analyzeStmtEscapes(n.left, candHead);
  }
}

function makeZeroExpr(typeId: i32, line: i32, col: i32): usize {
  if (typeId == TY_F64 || typeId == TY_F32) {
    let z = newNode(NK_FLOAT, line, col);
    let zn = z as AstNode;
    zn.floatVal = 0.0;
    zn.resolvedType = typeId;
    return z;
  }
  let zi = newNode(NK_INT, line, col);
  let zin = zi as AstNode;
  zin.intVal = 0;
  zin.resolvedType = TY_I64 if typeId == TY_I64 else TY_I32;
  return zi;
}

function findSlot(candPtr: usize, offset: i32): usize {
  let cur = (candPtr as SroaCand).firstSlot;
  while (cur != 0) {
    let s = cur as SroaSlot;
    if (s.offset == offset) return cur;
    cur = s.next;
  }
  return 0;
}

function rewriteExprSroa(exprPtr: usize, candHead: usize): void {
  if (exprPtr == 0) return;
  let n = exprPtr as AstNode;
  let k = n.kind;
  if (k == NK_MEMBER) {
    if (n.left != 0 && (n.left as AstNode).kind == NK_IDENT) {
      let base = n.left as AstNode;
      let cp = findCand(candHead, base.resolvedIdx);
      if (cp != 0 && (cp as SroaCand).escaped == 0) {
        let sp = findSlot(cp, n.resolvedIdx);
        if (sp != 0) {
          let sl = sp as SroaSlot;
          n.kind = NK_IDENT;
          n.resolvedIdx = sl.localIdx;
          n.resolvedType = sl.typeId;
          n.left = 0;
          return;
        }
      }
    }
    rewriteExprSroa(n.left, candHead);
    return;
  }
  if (k == NK_ASSIGN || k == NK_BINARY || k == NK_INDEX) {
    rewriteExprSroa(n.left, candHead);
    rewriteExprSroa(n.right, candHead);
    return;
  }
  if (k == NK_UNARY || k == NK_CAST) {
    rewriteExprSroa(n.left, candHead);
    return;
  }
  if (k == NK_TERNARY) {
    rewriteExprSroa(n.left, candHead);
    rewriteExprSroa(n.right, candHead);
    rewriteExprSroa(n.extra, candHead);
    return;
  }
  if (k == NK_CALL) {
    rewriteExprSroa(n.left, candHead);
    let a = n.firstChild;
    while (a != 0) {
      rewriteExprSroa(a, candHead);
      a = (a as AstNode).next;
    }
    return;
  }
  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let c = n.firstChild;
    while (c != 0) {
      let ch = c as AstNode;
      if (ch.kind == NK_PROP) rewriteExprSroa(ch.right, candHead);
      else rewriteExprSroa(c, candHead);
      c = ch.next;
    }
  }
}

function rewriteStmtSroa(stmtPtr: usize, candHead: usize): void {
  if (stmtPtr == 0) return;
  let n = stmtPtr as AstNode;
  let k = n.kind;
  if (k == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      rewriteStmtSroa(c, candHead);
      c = (c as AstNode).next;
    }
    return;
  }
  if (k == NK_LET) {
    let cp = findCand(candHead, n.resolvedIdx);
    if (cp != 0 && (cp as SroaCand).letNodePtr == stmtPtr && (cp as SroaCand).escaped == 0) {
      let cand = cp as SroaCand;
      let line = n.line;
      let col = n.col;
      let recPtr = n.right;
      n.kind = NK_BLOCK;
      n.left = 0;
      n.right = 0;
      n.extra = 0;
      n.firstChild = 0;

      // Initialize scalar locals from record literal props (or zero)
      let slPtr = cand.firstSlot;
      while (slPtr != 0) {
        let sl = slPtr as SroaSlot;
        let initValPtr: usize = 0;
        if (cand.isRecordLit != 0 && recPtr != 0) {
          let p = (recPtr as AstNode).firstChild;
          while (p != 0) {
            let pn = p as AstNode;
            if (pn.kind == NK_PROP && pn.resolvedIdx == sl.offset && pn.right != 0) {
              initValPtr = pn.right;
              rewriteExprSroa(initValPtr, candHead);
              break;
            }
            p = pn.next;
          }
        }
        if (initValPtr == 0) initValPtr = makeZeroExpr(sl.typeId, line, col);

        let lhsPtr = newNode(NK_IDENT, line, col);
        let lhs = lhsPtr as AstNode;
        lhs.resolvedIdx = sl.localIdx;
        lhs.resolvedType = sl.typeId;

        let asgnPtr = newNode(NK_ASSIGN, line, col);
        let asgn = asgnPtr as AstNode;
        asgn.op = TK_EQ;
        asgn.left = lhsPtr;
        asgn.right = initValPtr;
        asgn.resolvedType = sl.typeId;

        let esPtr = newNode(NK_EXPR_STMT, line, col);
        (esPtr as AstNode).left = asgnPtr;
        appendChild(stmtPtr, esPtr);
        slPtr = sl.next;
      }
      return;
    }
    rewriteExprSroa(n.right, candHead);
    return;
  }
  if (k == NK_EXPR_STMT || k == NK_RETURN) {
    rewriteExprSroa(n.left, candHead);
    return;
  }
  if (k == NK_IF) {
    rewriteExprSroa(n.left, candHead);
    rewriteStmtSroa(n.right, candHead);
    rewriteStmtSroa(n.extra, candHead);
    return;
  }
  if (k == NK_WHILE) {
    rewriteExprSroa(n.left, candHead);
    rewriteStmtSroa(n.right, candHead);
    return;
  }
  if (k == NK_FOR) {
    rewriteStmtSroa(n.extra, candHead);
    rewriteExprSroa(n.left, candHead);
    rewriteExprSroa(n.right, candHead);
    rewriteStmtSroa(n.firstChild, candHead);
    return;
  }
  if (k == NK_DEFER) {
    rewriteStmtSroa(n.left, candHead);
  }
}

function isFreeCallSroa(callNode: AstNode): bool {
  if (callNode.left == 0) return false;
  let cal = callNode.left as AstNode;
  if (cal.kind != NK_IDENT) return false;
  return (
    sliceEq(cal.namePtr, cal.nameLen, "free" as usize, 4) ||
    sliceEq(cal.namePtr, cal.nameLen, "__ms_free" as usize, 9)
  );
}

function getConstAllocSize(exprPtr: usize): i32 {
  if (exprPtr == 0) return 0;
  let n = exprPtr as AstNode;
  let callPtr: usize = 0;
  if (isAllocCall(exprPtr)) {
    callPtr = exprPtr;
  } else if (n.kind == NK_CALL && n.resolvedIdx == -4 && n.firstChild != 0 && isAllocCall(n.firstChild)) {
    callPtr = n.firstChild;
  } else if (n.kind == NK_CAST && isAllocCall(n.left)) {
    callPtr = n.left;
  }
  if (callPtr == 0) return 0;
  let callNode = callPtr as AstNode;
  if (callNode.firstChild == 0 || (callNode.firstChild as AstNode).next != 0) return 0;
  let arg = callNode.firstChild as AstNode;
  if (arg.kind == NK_INT && arg.intVal > 0 && arg.intVal <= 4096) {
    return arg.intVal;
  }
  return 0;
}

function doesBufferEscapeExpr(exprPtr: usize, localIdx: i32, inEscapePos: bool): bool {
  if (exprPtr == 0) return false;
  let n = exprPtr as AstNode;
  let k = n.kind;
  if (k == NK_IDENT) {
    return inEscapePos && n.resolvedIdx == localIdx;
  }
  if (k == NK_CAST) {
    return doesBufferEscapeExpr(n.left, localIdx, inEscapePos);
  }
  if (k == NK_UNARY) {
    return doesBufferEscapeExpr(n.left, localIdx, false if n.op == TK_STAR else inEscapePos);
  }
  if (k == NK_INDEX) {
    if (doesBufferEscapeExpr(n.left, localIdx, false)) return true;
    return doesBufferEscapeExpr(n.right, localIdx, false);
  }
  if (k == NK_MEMBER) {
    return doesBufferEscapeExpr(n.left, localIdx, false);
  }
  if (k == NK_BINARY) {
    if (doesBufferEscapeExpr(n.left, localIdx, inEscapePos)) return true;
    return doesBufferEscapeExpr(n.right, localIdx, inEscapePos);
  }
  if (k == NK_ASSIGN) {
    if (doesBufferEscapeExpr(n.left, localIdx, false)) return true;
    return doesBufferEscapeExpr(n.right, localIdx, true);
  }
  if (k == NK_TERNARY) {
    if (doesBufferEscapeExpr(n.left, localIdx, false)) return true;
    if (doesBufferEscapeExpr(n.right, localIdx, inEscapePos)) return true;
    return doesBufferEscapeExpr(n.extra, localIdx, inEscapePos);
  }
  if (k == NK_CALL) {
    if (n.resolvedIdx == -4 && n.firstChild != 0) {
      return doesBufferEscapeExpr(n.firstChild, localIdx, inEscapePos);
    }
    if (n.resolvedIdx == -2) {
      let a = n.firstChild;
      while (a != 0) {
        if (doesBufferEscapeExpr(a, localIdx, false)) return true;
        a = (a as AstNode).next;
      }
      return false;
    }
    if (n.resolvedIdx == -3) {
      let a = n.firstChild;
      if (a != 0) {
        if (doesBufferEscapeExpr(a, localIdx, false)) return true;
        let v = (a as AstNode).next;
        while (v != 0) {
          if (doesBufferEscapeExpr(v, localIdx, true)) return true;
          v = (v as AstNode).next;
        }
      }
      return false;
    }
    if (isFreeCallSroa(n)) {
      let a = n.firstChild;
      while (a != 0) {
        if (doesBufferEscapeExpr(a, localIdx, false)) return true;
        a = (a as AstNode).next;
      }
      return false;
    }
    if (doesBufferEscapeExpr(n.left, localIdx, false)) return true;
    let a = n.firstChild;
    while (a != 0) {
      if (doesBufferEscapeExpr(a, localIdx, true)) return true;
      a = (a as AstNode).next;
    }
    return false;
  }
  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let c = n.firstChild;
    while (c != 0) {
      let ch = c as AstNode;
      if (ch.kind == NK_PROP) {
        if (doesBufferEscapeExpr(ch.right, localIdx, true)) return true;
      } else {
        if (doesBufferEscapeExpr(c, localIdx, true)) return true;
      }
      c = ch.next;
    }
  }
  return false;
}

function doesBufferEscapeStmt(stmtPtr: usize, localIdx: i32): bool {
  if (stmtPtr == 0) return false;
  let n = stmtPtr as AstNode;
  let k = n.kind;
  if (k == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      if (doesBufferEscapeStmt(c, localIdx)) return true;
      c = (c as AstNode).next;
    }
    return false;
  }
  if (k == NK_LET) {
    if (n.resolvedIdx == localIdx) return false;
    return doesBufferEscapeExpr(n.right, localIdx, true);
  }
  if (k == NK_RETURN) {
    return doesBufferEscapeExpr(n.left, localIdx, true);
  }
  if (k == NK_EXPR_STMT) {
    return doesBufferEscapeExpr(n.left, localIdx, false);
  }
  if (k == NK_IF) {
    if (doesBufferEscapeExpr(n.left, localIdx, false)) return true;
    if (doesBufferEscapeStmt(n.right, localIdx)) return true;
    return doesBufferEscapeStmt(n.extra, localIdx);
  }
  if (k == NK_WHILE) {
    if (doesBufferEscapeExpr(n.left, localIdx, false)) return true;
    return doesBufferEscapeStmt(n.right, localIdx);
  }
  if (k == NK_FOR) {
    if (doesBufferEscapeStmt(n.extra, localIdx)) return true;
    if (doesBufferEscapeExpr(n.left, localIdx, false)) return true;
    if (doesBufferEscapeExpr(n.right, localIdx, false)) return true;
    return doesBufferEscapeStmt(n.firstChild, localIdx);
  }
  if (k == NK_DEFER) {
    return doesBufferEscapeStmt(n.left, localIdx);
  }
  return false;
}

function isAllocOrLitExpr(exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  if (getConstAllocSize(exprPtr) > 0 || isAllocCall(exprPtr) || isStructAllocInit(exprPtr) != 0) {
    return true;
  }
  let n = exprPtr as AstNode;
  if (n.kind == NK_RECORD_LIT || n.kind == NK_ARRAY_LIT) return true;
  if (n.kind == NK_CAST) return isAllocOrLitExpr(n.left);
  if (n.kind == NK_CALL && n.resolvedIdx == -4 && n.firstChild != 0) {
    return isAllocOrLitExpr(n.firstChild);
  }
  if (n.kind == NK_TERNARY) {
    return isAllocOrLitExpr(n.right) || isAllocOrLitExpr(n.extra);
  }
  return false;
}

function doesExprHaveEscapingAllocOrCall(exprPtr: usize, targetLocalIdx: i32, fnBodyPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n = exprPtr as AstNode;
  let k = n.kind;
  if (k == NK_CAST || k == NK_UNARY || k == NK_MEMBER) {
    return doesExprHaveEscapingAllocOrCall(n.left, targetLocalIdx, fnBodyPtr);
  }
  if (k == NK_BINARY || k == NK_INDEX) {
    if (doesExprHaveEscapingAllocOrCall(n.left, targetLocalIdx, fnBodyPtr)) return true;
    return doesExprHaveEscapingAllocOrCall(n.right, targetLocalIdx, fnBodyPtr);
  }
  if (k == NK_ASSIGN) {
    if (n.right != 0 && isAllocOrLitExpr(n.right)) {
      if (
        n.left == 0 ||
        (n.left as AstNode).kind != NK_IDENT ||
        (n.left as AstNode).resolvedIdx != targetLocalIdx
      ) {
        return true;
      }
    }
    if (doesExprHaveEscapingAllocOrCall(n.left, targetLocalIdx, fnBodyPtr)) return true;
    return doesExprHaveEscapingAllocOrCall(n.right, targetLocalIdx, fnBodyPtr);
  }
  if (k == NK_TERNARY) {
    if (doesExprHaveEscapingAllocOrCall(n.left, targetLocalIdx, fnBodyPtr)) return true;
    if (doesExprHaveEscapingAllocOrCall(n.right, targetLocalIdx, fnBodyPtr)) return true;
    return doesExprHaveEscapingAllocOrCall(n.extra, targetLocalIdx, fnBodyPtr);
  }
  if (k == NK_CALL) {
    if (n.resolvedIdx >= 0) {
      let allowedCall: bool = false;
      if (isAllocCall(exprPtr) || isFreeCallSroa(n)) {
        allowedCall = true;
      } else if (n.left != 0 && (n.left as AstNode).kind == NK_IDENT) {
        let cal = n.left as AstNode;
        if (
          sroaMatchesFnName(cal.namePtr, cal.nameLen, "alloc" as usize, 5) ||
          sroaMatchesFnName(cal.namePtr, cal.nameLen, "free" as usize, 4) ||
          sroaMatchesFnName(cal.namePtr, cal.nameLen, "arenaMark" as usize, 9) ||
          sroaMatchesFnName(cal.namePtr, cal.nameLen, "arenaReset" as usize, 10) ||
          sroaMatchesFnName(cal.namePtr, cal.nameLen, "arenaInit" as usize, 9) ||
          sroaMatchesFnName(cal.namePtr, cal.nameLen, "scratchMark" as usize, 11) ||
          sroaMatchesFnName(cal.namePtr, cal.nameLen, "scratchAlloc" as usize, 12) ||
          sroaMatchesFnName(cal.namePtr, cal.nameLen, "scratchReset" as usize, 12) ||
          sroaMatchesFnName(cal.namePtr, cal.nameLen, "host_exit" as usize, 9) ||
          sroaMatchesFnName(cal.namePtr, cal.nameLen, "host_print" as usize, 10) ||
          sroaMatchesFnName(cal.namePtr, cal.nameLen, "host_eprint" as usize, 11)
        ) {
          allowedCall = true;
        }
      }
      if (!allowedCall) return true;
    } else if (n.resolvedIdx == -3 && n.firstChild != 0) {
      let v = (n.firstChild as AstNode).next;
      while (v != 0) {
        if (isAllocOrLitExpr(v)) return true;
        v = (v as AstNode).next;
      }
    }
    if (doesExprHaveEscapingAllocOrCall(n.left, targetLocalIdx, fnBodyPtr)) return true;
    let a = n.firstChild;
    while (a != 0) {
      if (doesExprHaveEscapingAllocOrCall(a, targetLocalIdx, fnBodyPtr)) return true;
      a = (a as AstNode).next;
    }
    return false;
  }
  if (k == NK_RECORD_LIT || k == NK_ARRAY_LIT) {
    let c = n.firstChild;
    while (c != 0) {
      let ch = c as AstNode;
      if (ch.kind == NK_PROP) {
        if (doesExprHaveEscapingAllocOrCall(ch.right, targetLocalIdx, fnBodyPtr)) return true;
      } else {
        if (doesExprHaveEscapingAllocOrCall(c, targetLocalIdx, fnBodyPtr)) return true;
      }
      c = ch.next;
    }
    return false;
  }
  return false;
}

function doesStmtHaveOtherEscapingAllocOrCall(stmtPtr: usize, targetLocalIdx: i32, fnBodyPtr: usize): bool {
  if (stmtPtr == 0) return false;
  let n = stmtPtr as AstNode;
  let k = n.kind;
  if (k == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      if (doesStmtHaveOtherEscapingAllocOrCall(c, targetLocalIdx, fnBodyPtr)) return true;
      c = (c as AstNode).next;
    }
    return false;
  }
  if (k == NK_LET) {
    if (n.resolvedIdx >= 0 && n.resolvedIdx != targetLocalIdx && n.right != 0) {
      if (isAllocOrLitExpr(n.right) && doesBufferEscapeStmt(fnBodyPtr, n.resolvedIdx)) {
        return true;
      }
    }
    return doesExprHaveEscapingAllocOrCall(n.right, targetLocalIdx, fnBodyPtr);
  }
  if (k == NK_RETURN) {
    if (n.left != 0 && isAllocOrLitExpr(n.left)) return true;
    return doesExprHaveEscapingAllocOrCall(n.left, targetLocalIdx, fnBodyPtr);
  }
  if (k == NK_EXPR_STMT) {
    return doesExprHaveEscapingAllocOrCall(n.left, targetLocalIdx, fnBodyPtr);
  }
  if (k == NK_IF) {
    if (doesExprHaveEscapingAllocOrCall(n.left, targetLocalIdx, fnBodyPtr)) return true;
    if (doesStmtHaveOtherEscapingAllocOrCall(n.right, targetLocalIdx, fnBodyPtr)) return true;
    return doesStmtHaveOtherEscapingAllocOrCall(n.extra, targetLocalIdx, fnBodyPtr);
  }
  if (k == NK_WHILE) {
    if (doesExprHaveEscapingAllocOrCall(n.left, targetLocalIdx, fnBodyPtr)) return true;
    return doesStmtHaveOtherEscapingAllocOrCall(n.right, targetLocalIdx, fnBodyPtr);
  }
  if (k == NK_FOR) {
    if (doesStmtHaveOtherEscapingAllocOrCall(n.extra, targetLocalIdx, fnBodyPtr)) return true;
    if (doesExprHaveEscapingAllocOrCall(n.left, targetLocalIdx, fnBodyPtr)) return true;
    if (doesExprHaveEscapingAllocOrCall(n.right, targetLocalIdx, fnBodyPtr)) return true;
    return doesStmtHaveOtherEscapingAllocOrCall(n.firstChild, targetLocalIdx, fnBodyPtr);
  }
  if (k == NK_DEFER) {
    return doesStmtHaveOtherEscapingAllocOrCall(n.left, targetLocalIdx, fnBodyPtr);
  }
  return false;
}

@unsafe
function lowerStackBufShadowMark(letStmtPtr: usize, parentBlockPtr: usize, fnNodePtr: usize): bool {
  if (parentBlockPtr == 0 || gArenaMarkFnPtr == 0 || gArenaResetFnPtr == 0) return false;
  let fnNode = fnNodePtr as AstNode;
  if (fnNode.extPtr == 0 || fnNode.intVal >= 250) return false;
  if (fnNodePtr == gArenaMarkFnPtr || fnNodePtr == gArenaResetFnPtr) return false;

  let letNode = letStmtPtr as AstNode;
  let line: i32 = letNode.line;
  let col: i32 = letNode.col;

  let markFn = gArenaMarkFnPtr as AstNode;
  let resetFn = gArenaResetFnPtr as AstNode;
  if ((markFn.op & 2) != 0 || (resetFn.op & 2) != 0) return false;

  let markIdx: i32 = fnNode.intVal;
  fnNode.intVal += 1;
  store<i32>(fnNode.extPtr + ((markIdx * 4) as usize), TY_USIZE);

  // Build `let __ms_mark = arenaMark();`
  let markCalleePtr: usize = newNode(NK_IDENT, line, col);
  let markCallee = markCalleePtr as AstNode;
  markCallee.namePtr = markFn.namePtr;
  markCallee.nameLen = markFn.nameLen;
  markCallee.resolvedIdx = markFn.resolvedIdx;
  markCallee.resolvedType = markFn.resolvedType;

  let markCallPtr: usize = newNode(NK_CALL, line, col);
  let markCall = markCallPtr as AstNode;
  markCall.left = markCalleePtr;
  markCall.resolvedIdx = markFn.resolvedIdx;
  markCall.resolvedType = TY_USIZE;

  let markLetPtr: usize = newNode(NK_LET, line, col);
  let markLet = markLetPtr as AstNode;
  markLet.namePtr = "__ms_mark" as usize;
  markLet.nameLen = 9;
  markLet.right = markCallPtr;
  markLet.resolvedIdx = markIdx;
  markLet.resolvedType = TY_USIZE;

  // Splice `markLetPtr` immediately before `letStmtPtr` in `parentBlockPtr`
  let pBlk = parentBlockPtr as AstNode;
  let prev: usize = 0;
  let cur: usize = pBlk.firstChild;
  let splicedBefore: bool = false;
  while (cur != 0) {
    if (cur == letStmtPtr) {
      markLet.next = letStmtPtr;
      if (prev == 0) pBlk.firstChild = markLetPtr;
      else (prev as AstNode).next = markLetPtr;
      splicedBefore = true;
      break;
    }
    prev = cur;
    cur = (cur as AstNode).next;
  }
  if (!splicedBefore) return false;

  // Build `defer { arenaReset(__ms_mark); }`
  let resetCalleePtr: usize = newNode(NK_IDENT, line, col);
  let resetCallee = resetCalleePtr as AstNode;
  resetCallee.namePtr = resetFn.namePtr;
  resetCallee.nameLen = resetFn.nameLen;
  resetCallee.resolvedIdx = resetFn.resolvedIdx;
  resetCallee.resolvedType = resetFn.resolvedType;

  let resetArgPtr: usize = newNode(NK_IDENT, line, col);
  let resetArg = resetArgPtr as AstNode;
  resetArg.namePtr = "__ms_mark" as usize;
  resetArg.nameLen = 9;
  resetArg.resolvedIdx = markIdx;
  resetArg.resolvedType = TY_USIZE;

  let resetCallPtr: usize = newNode(NK_CALL, line, col);
  let resetCall = resetCallPtr as AstNode;
  resetCall.left = resetCalleePtr;
  resetCall.firstChild = resetArgPtr;
  resetCall.resolvedIdx = resetFn.resolvedIdx;
  resetCall.resolvedType = resetFn.resolvedType;

  let resetEsPtr: usize = newNode(NK_EXPR_STMT, line, col);
  (resetEsPtr as AstNode).left = resetCallPtr;

  let deferPtr: usize = newNode(NK_DEFER, line, col);
  let deferNode = deferPtr as AstNode;
  deferNode.left = resetEsPtr;

  // Splice `deferPtr` immediately after `letStmtPtr`
  deferNode.next = letNode.next;
  letNode.next = deferPtr;
  return true;
}

function findInnerAllocCallPtr(exprPtr: usize): usize {
  let cur: usize = exprPtr;
  while (cur != 0) {
    if (isAllocCall(cur)) return cur;
    let n = cur as AstNode;
    if (n.kind == NK_CAST) {
      cur = n.left;
    } else if (n.kind == NK_CALL && n.resolvedIdx == -4 && n.firstChild != 0) {
      cur = n.firstChild;
    } else {
      return 0;
    }
  }
  return 0;
}

@unsafe
function lowerStackBufDedicatedScratch(letStmtPtr: usize, parentBlockPtr: usize, fnNodePtr: usize): bool {
  if (parentBlockPtr == 0 || gScratchMarkFnPtr == 0 || gScratchAllocFnPtr == 0 || gScratchResetFnPtr == 0) {
    return false;
  }
  let fnNode = fnNodePtr as AstNode;
  if (fnNode.extPtr == 0 || fnNode.intVal >= 250) return false;
  if (
    fnNodePtr == gScratchMarkFnPtr ||
    fnNodePtr == gScratchAllocFnPtr ||
    fnNodePtr == gScratchResetFnPtr ||
    fnNodePtr == gArenaMarkFnPtr ||
    fnNodePtr == gArenaResetFnPtr
  ) {
    return false;
  }

  let letNode = letStmtPtr as AstNode;
  let allocCallPtr: usize = findInnerAllocCallPtr(letNode.right);
  if (allocCallPtr == 0) return false;
  let allocCall = allocCallPtr as AstNode;
  if (allocCall.left == 0) return false;
  let allocCallee = allocCall.left as AstNode;
  if (allocCallee.kind != NK_IDENT) return false;

  let markFn = gScratchMarkFnPtr as AstNode;
  let allocFn = gScratchAllocFnPtr as AstNode;
  let resetFn = gScratchResetFnPtr as AstNode;
  if ((markFn.op & 2) != 0 || (allocFn.op & 2) != 0 || (resetFn.op & 2) != 0) return false;

  let line: i32 = letNode.line;
  let col: i32 = letNode.col;

  let markIdx: i32 = fnNode.intVal;
  fnNode.intVal += 1;
  store<i32>(fnNode.extPtr + ((markIdx * 4) as usize), TY_USIZE);

  // Build `let __ms_smark = scratchMark();`
  let markCalleePtr: usize = newNode(NK_IDENT, line, col);
  let markCallee = markCalleePtr as AstNode;
  markCallee.namePtr = markFn.namePtr;
  markCallee.nameLen = markFn.nameLen;
  markCallee.resolvedIdx = markFn.resolvedIdx;
  markCallee.resolvedType = markFn.resolvedType;

  let markCallPtr: usize = newNode(NK_CALL, line, col);
  let markCall = markCallPtr as AstNode;
  markCall.left = markCalleePtr;
  markCall.resolvedIdx = markFn.resolvedIdx;
  markCall.resolvedType = TY_USIZE;

  let markLetPtr: usize = newNode(NK_LET, line, col);
  let markLet = markLetPtr as AstNode;
  markLet.namePtr = "__ms_smark" as usize;
  markLet.nameLen = 10;
  markLet.right = markCallPtr;
  markLet.resolvedIdx = markIdx;
  markLet.resolvedType = TY_USIZE;

  // Splice `markLetPtr` immediately before `letStmtPtr` in `parentBlockPtr`
  let pBlk = parentBlockPtr as AstNode;
  let prev: usize = 0;
  let cur: usize = pBlk.firstChild;
  let splicedBefore: bool = false;
  while (cur != 0) {
    if (cur == letStmtPtr) {
      markLet.next = letStmtPtr;
      if (prev == 0) pBlk.firstChild = markLetPtr;
      else (prev as AstNode).next = markLetPtr;
      splicedBefore = true;
      break;
    }
    prev = cur;
    cur = (cur as AstNode).next;
  }
  if (!splicedBefore) return false;

  // Rewrite `alloc(...)` callee to `scratchAlloc(...)`
  allocCallee.namePtr = allocFn.namePtr;
  allocCallee.nameLen = allocFn.nameLen;
  allocCallee.resolvedIdx = allocFn.resolvedIdx;
  allocCallee.resolvedType = allocFn.resolvedType;
  allocCall.resolvedIdx = allocFn.resolvedIdx;

  // Build `defer { scratchReset(__ms_smark); }`
  let resetCalleePtr: usize = newNode(NK_IDENT, line, col);
  let resetCallee = resetCalleePtr as AstNode;
  resetCallee.namePtr = resetFn.namePtr;
  resetCallee.nameLen = resetFn.nameLen;
  resetCallee.resolvedIdx = resetFn.resolvedIdx;
  resetCallee.resolvedType = resetFn.resolvedType;

  let resetArgPtr: usize = newNode(NK_IDENT, line, col);
  let resetArg = resetArgPtr as AstNode;
  resetArg.namePtr = "__ms_smark" as usize;
  resetArg.nameLen = 10;
  resetArg.resolvedIdx = markIdx;
  resetArg.resolvedType = TY_USIZE;

  let resetCallPtr: usize = newNode(NK_CALL, line, col);
  let resetCall = resetCallPtr as AstNode;
  resetCall.left = resetCalleePtr;
  resetCall.firstChild = resetArgPtr;
  resetCall.resolvedIdx = resetFn.resolvedIdx;
  resetCall.resolvedType = resetFn.resolvedType;

  let resetEsPtr: usize = newNode(NK_EXPR_STMT, line, col);
  (resetEsPtr as AstNode).left = resetCallPtr;

  let deferPtr: usize = newNode(NK_DEFER, line, col);
  let deferNode = deferPtr as AstNode;
  deferNode.left = resetEsPtr;

  // Splice `deferPtr` immediately after `letStmtPtr`
  deferNode.next = letNode.next;
  letNode.next = deferPtr;
  return true;
}

@unsafe
function scanStackBufsInStmt(
  stmtPtr: usize,
  parentBlockPtr: usize,
  fnNodePtr: usize,
  candHead: usize,
  fnBodyPtr: usize
): void {
  if (stmtPtr == 0) return;
  let n = stmtPtr as AstNode;
  let k = n.kind;
  let fnNode = fnNodePtr as AstNode;
  let fnIdx: i32 = fnNode.resolvedIdx;
  if (k == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      let nextC: usize = (c as AstNode).next;
      scanStackBufsInStmt(c, stmtPtr, fnNodePtr, candHead, fnBodyPtr);
      c = nextC;
    }
    return;
  }
  if (k == NK_LET && n.resolvedIdx >= 0 && n.right != 0) {
    let allocSz: i32 = getConstAllocSize(n.right);
    if (allocSz > 0) {
      let cp = findCand(candHead, n.resolvedIdx);
      if (cp == 0 || ((cp as SroaCand).escaped != 0 && (cp as SroaCand).firstSlot == 0)) {
        let tier: i32 = ownershipGetLocalTier(fnIdx, n.resolvedIdx);
        if (tier == MEM_TIER_STACK || tier == MEM_TIER_UNIQUE) {
          if (!doesBufferEscapeStmt(fnBodyPtr, n.resolvedIdx)) {
            gSroaStackBufPromoted += 1;
            if (!doesStmtHaveOtherEscapingAllocOrCall(fnBodyPtr, n.resolvedIdx, fnBodyPtr)) {
              if (lowerStackBufShadowMark(stmtPtr, parentBlockPtr, fnNodePtr)) {
                gSroaShadowStackLowered += 1;
              } else if (lowerStackBufDedicatedScratch(stmtPtr, parentBlockPtr, fnNodePtr)) {
                gSroaShadowStackLowered += 1;
                gSroaScratchStackLowered += 1;
              }
            } else {
              if (lowerStackBufDedicatedScratch(stmtPtr, parentBlockPtr, fnNodePtr)) {
                gSroaShadowStackLowered += 1;
                gSroaScratchStackLowered += 1;
              }
            }
          }
        }
      }
    }
    return;
  }
  if (k == NK_IF) {
    scanStackBufsInStmt(n.right, 0, fnNodePtr, candHead, fnBodyPtr);
    scanStackBufsInStmt(n.extra, 0, fnNodePtr, candHead, fnBodyPtr);
    return;
  }
  if (k == NK_WHILE) {
    scanStackBufsInStmt(n.right, 0, fnNodePtr, candHead, fnBodyPtr);
    return;
  }
  if (k == NK_FOR) {
    scanStackBufsInStmt(n.extra, 0, fnNodePtr, candHead, fnBodyPtr);
    scanStackBufsInStmt(n.firstChild, 0, fnNodePtr, candHead, fnBodyPtr);
    return;
  }
  if (k == NK_DEFER) {
    scanStackBufsInStmt(n.left, 0, fnNodePtr, candHead, fnBodyPtr);
  }
}

@unsafe
export function sroaFn(fnNodePtr: usize): i32 {
  let fnNode = fnNodePtr as AstNode;
  if (fnNode.kind != NK_FN || (fnNode.op & 2) != 0 || fnNode.right == 0 || fnNode.extPtr == 0) return 0;

  let headPtr = alloc(8);
  store<usize>(headPtr, 0);
  collectCandsInStmt(fnNode.right, headPtr);
  let candHead = load<usize>(headPtr);

  let promoted: i32 = 0;
  if (candHead != 0) {
    analyzeStmtEscapes(fnNode.right, candHead);

    // Allocate scalar locals for non-escaping candidates
    let cp = candHead;
    while (cp != 0) {
      let cand = cp as SroaCand;
      if (cand.escaped == 0) {
        let slotCount: i32 = 0;
        let sp = cand.firstSlot;
        while (sp != 0) { slotCount += 1; sp = (sp as SroaSlot).next; }
        if (slotCount > 0 && fnNode.intVal + slotCount < 250) {
          sp = cand.firstSlot;
          while (sp != 0) {
            let sl = sp as SroaSlot;
            let newIdx = fnNode.intVal;
            fnNode.intVal += 1;
            store<i32>(fnNode.extPtr + ((newIdx * 4) as usize), sl.typeId);
            sl.localIdx = newIdx;
            sp = sl.next;
          }
          let tier: i32 = ownershipGetLocalTier(fnNode.resolvedIdx, cand.localIdx);
          if (tier == MEM_TIER_STACK || tier == MEM_TIER_UNIQUE) {
            gSroaPromoted += 1;
          }
          promoted += 1;
        } else {
          cand.escaped = 1;
        }
      }
      cp = cand.next;
    }
    if (promoted > 0) {
      rewriteStmtSroa(fnNode.right, candHead);
    }
  }

  scanStackBufsInStmt(fnNode.right, 0, fnNodePtr, candHead, fnNode.right);
  return promoted;
}

const MAX_VALUE_STRUCTS: i32 = 1024;

@unsafe
function vsPureStruct(ctxPtr: usize, ty: i32, flags: usize): usize {
  if (ctxPtr == 0 || ty < TY_STRUCT_BASE || ty >= TY_PTR_TAG) return 0;
  let sid = ty - TY_STRUCT_BASE;
  if (sid < 0 || sid >= MAX_VALUE_STRUCTS || load<u8>(flags + (sid as usize)) != 0) return 0;
  let cur: usize = (ctxPtr as CheckContext).firstStruct;
  while (cur != 0) {
    let st = cur as StructInfo;
    if (st.id == sid) return cur if (st.isManaged == 0 && st.firstField != 0) else 0;
    cur = st.next;
  }
  return 0;
}

@unsafe
function vsMarkOverlay(nodePtr: usize, flags: usize): void {
  if (nodePtr == 0) return;
  let n = nodePtr as AstNode;
  let k = n.kind;
  let ty = n.resolvedType;
  if (((k == NK_CALL && n.resolvedIdx == -4) || k == NK_CAST) && ty >= TY_STRUCT_BASE && ty < TY_PTR_TAG) {
    let sid = ty - TY_STRUCT_BASE;
    if (sid >= 0 && sid < MAX_VALUE_STRUCTS) store<u8>(flags + (sid as usize), 1);
  }
  if (k == NK_CAST && ty == TY_USIZE && n.left != 0) {
    let lty = (n.left as AstNode).resolvedType;
    if (lty >= TY_STRUCT_BASE && lty < TY_PTR_TAG) {
      let sid = lty - TY_STRUCT_BASE;
      if (sid >= 0 && sid < MAX_VALUE_STRUCTS) store<u8>(flags + (sid as usize), 1);
    }
  }
  if ((k == NK_LET || k == NK_ASSIGN) && n.right != 0) {
    let lty = ty if k == NK_LET else ((n.left as AstNode).resolvedType if n.left != 0 else 0);
    let rn = n.right as AstNode;
    if (lty >= TY_STRUCT_BASE && lty < TY_PTR_TAG && rn.kind == NK_INT && rn.intVal == 0) {
      let sid = lty - TY_STRUCT_BASE;
      if (sid >= 0 && sid < MAX_VALUE_STRUCTS) store<u8>(flags + (sid as usize), 1);
    }
  }
  vsMarkOverlay(n.left, flags);
  vsMarkOverlay(n.right, flags);
  if (k == NK_IF || k == NK_WHILE || k == NK_FOR) vsMarkOverlay(n.extra, flags);
  let ch = n.firstChild;
  while (ch != 0) { vsMarkOverlay(ch, flags); ch = (ch as AstNode).next; }
}

@unsafe
function vsBuildCopyLit(stPtr: usize, srcIdentPtr: usize, line: i32, col: i32): usize {
  let st = stPtr as StructInfo;
  let src = srcIdentPtr as AstNode;
  let recPtr = newNode(NK_RECORD_LIT, line, col);
  let rec = recPtr as AstNode;
  let typeIdPtr = newNode(NK_IDENT, line, col);
  (typeIdPtr as AstNode).namePtr = st.namePtr;
  (typeIdPtr as AstNode).nameLen = st.nameLen;
  rec.left = typeIdPtr;
  rec.resolvedIdx = (st.size + 7) & ~7;
  rec.resolvedType = TY_STRUCT_BASE + st.id;
  let fPtr = st.firstField;
  while (fPtr != 0) {
    let f = fPtr as FieldInfo;
    let propPtr = newNode(NK_PROP, line, col);
    let prop = propPtr as AstNode;
    prop.namePtr = f.namePtr; prop.nameLen = f.nameLen;
    prop.resolvedIdx = f.offset; prop.resolvedType = f.typeId;
    let idPtr = newNode(NK_IDENT, src.line, src.col);
    let idN = idPtr as AstNode;
    idN.namePtr = src.namePtr; idN.nameLen = src.nameLen;
    idN.resolvedIdx = src.resolvedIdx; idN.resolvedType = src.resolvedType; idN.intVal = src.intVal;
    let memPtr = newNode(NK_MEMBER, line, col);
    let mem = memPtr as AstNode;
    mem.left = idPtr; mem.namePtr = f.namePtr; mem.nameLen = f.nameLen;
    mem.resolvedIdx = f.offset; mem.resolvedType = f.typeId;
    prop.right = memPtr;
    appendChild(recPtr, propPtr);
    fPtr = f.next;
  }
  return recPtr;
}

@unsafe
function vsMutateOrRewrite(nodePtr: usize, oldIdx: i32, newIdx: i32): bool {
  if (nodePtr == 0) return false;
  let n = nodePtr as AstNode;
  if (newIdx < 0) {
    if (n.kind == NK_ASSIGN && n.left != 0) {
      let lhs = n.left as AstNode;
      if (lhs.kind == NK_IDENT && lhs.resolvedIdx == oldIdx) return true;
      if (lhs.kind == NK_MEMBER && lhs.left != 0 && (lhs.left as AstNode).kind == NK_IDENT && (lhs.left as AstNode).resolvedIdx == oldIdx) return true;
    }
  } else {
    if (n.kind == NK_LET && n.resolvedIdx == oldIdx) return false;
    if (n.kind == NK_IDENT && n.resolvedIdx == oldIdx) n.resolvedIdx = newIdx;
  }
  if (vsMutateOrRewrite(n.left, oldIdx, newIdx) && newIdx < 0) return true;
  if (vsMutateOrRewrite(n.right, oldIdx, newIdx) && newIdx < 0) return true;
  if ((n.kind == NK_IF || n.kind == NK_WHILE || n.kind == NK_FOR) && vsMutateOrRewrite(n.extra, oldIdx, newIdx) && newIdx < 0) return true;
  let ch = n.firstChild;
  while (ch != 0) {
    if (vsMutateOrRewrite(ch, oldIdx, newIdx) && newIdx < 0) return true;
    ch = (ch as AstNode).next;
  }
  return false;
}

@unsafe
function vsLowerCopies(ctxPtr: usize, nodePtr: usize, flags: usize): void {
  if (nodePtr == 0) return;
  let n = nodePtr as AstNode;
  let k = n.kind;
  if ((k == NK_LET || (k == NK_ASSIGN && n.op == TK_EQ)) && n.right != 0) {
    let lty = n.resolvedType if k == NK_LET else ((n.left as AstNode).resolvedType if n.left != 0 else 0);
    let rn = n.right as AstNode;
    if (rn.kind == NK_IDENT && rn.resolvedIdx >= 0) {
      let stPtr = vsPureStruct(ctxPtr, lty, flags);
      if (stPtr != 0) { n.right = vsBuildCopyLit(stPtr, n.right, rn.line, rn.col); return; }
    }
  }
  vsLowerCopies(ctxPtr, n.left, flags);
  vsLowerCopies(ctxPtr, n.right, flags);
  if (k == NK_IF || k == NK_WHILE || k == NK_FOR) vsLowerCopies(ctxPtr, n.extra, flags);
  let ch = n.firstChild;
  while (ch != 0) { vsLowerCopies(ctxPtr, ch, flags); ch = (ch as AstNode).next; }
}

@unsafe
function vsProcessProgram(progPtr: usize): void {
  let prog = progPtr as AstNode;
  let ctxPtr = prog.extra;
  if (ctxPtr == 0) return;
  let flags = alloc(MAX_VALUE_STRUCTS);
  let cur = prog.firstChild;
  while (cur != 0) { vsMarkOverlay(cur, flags); cur = (cur as AstNode).next; }
  cur = prog.firstChild;
  while (cur != 0) {
    let fnNode = cur as AstNode;
    if (fnNode.kind == NK_FN && (fnNode.op & 2) == 0 && fnNode.right != 0 && fnNode.extPtr != 0) {
      let body = fnNode.right as AstNode;
      if (body.kind == NK_BLOCK) {
        let pch = fnNode.firstChild;
        while (pch != 0) {
          let param = pch as AstNode;
          if (param.kind == NK_PARAM && param.resolvedIdx >= 0 && fnNode.intVal < 250) {
            let stPtr = vsPureStruct(ctxPtr, param.resolvedType, flags);
            if (stPtr != 0 && vsMutateOrRewrite(fnNode.right, param.resolvedIdx, -1)) {
              let oldIdx = param.resolvedIdx;
              let newIdx = fnNode.intVal;
              fnNode.intVal += 1;
              store<i32>(fnNode.extPtr + ((newIdx * 4) as usize), param.resolvedType);
              vsMutateOrRewrite(fnNode.right, oldIdx, newIdx);
              let srcIdPtr = newNode(NK_IDENT, param.line, param.col);
              let srcId = srcIdPtr as AstNode;
              srcId.namePtr = param.namePtr; srcId.nameLen = param.nameLen;
              srcId.resolvedIdx = oldIdx; srcId.resolvedType = param.resolvedType;
              let copyLetPtr = newNode(NK_LET, param.line, param.col);
              let copyLet = copyLetPtr as AstNode;
              copyLet.namePtr = param.namePtr; copyLet.nameLen = param.nameLen;
              copyLet.resolvedIdx = newIdx; copyLet.resolvedType = param.resolvedType;
              copyLet.right = vsBuildCopyLit(stPtr, srcIdPtr, param.line, param.col);
              copyLet.next = body.firstChild;
              body.firstChild = copyLetPtr;
            }
          }
          pch = param.next;
        }
      }
      vsLowerCopies(ctxPtr, fnNode.right, flags);
    }
    cur = fnNode.next;
  }
}

@unsafe
export function sroaProgram(progPtr: usize): i32 {
  vsProcessProgram(progPtr);
  gSroaPromoted = 0;
  gSroaStackBufPromoted = 0;
  gSroaShadowStackLowered = 0;
  gSroaScratchStackLowered = 0;
  gArenaMarkFnPtr = 0;
  gArenaResetFnPtr = 0;
  gScratchMarkFnPtr = 0;
  gScratchAllocFnPtr = 0;
  gScratchResetFnPtr = 0;
  let scanCur = (progPtr as AstNode).firstChild;
  while (scanCur != 0) {
    let sd = scanCur as AstNode;
    if (sd.kind == NK_FN && (sd.op & 2) == 0) {
      if (gArenaMarkFnPtr == 0 && sroaMatchesFnName(sd.namePtr, sd.nameLen, "arenaMark" as usize, 9)) {
        gArenaMarkFnPtr = scanCur;
      } else if (gArenaResetFnPtr == 0 && sroaMatchesFnName(sd.namePtr, sd.nameLen, "arenaReset" as usize, 10)) {
        gArenaResetFnPtr = scanCur;
      } else if (gScratchMarkFnPtr == 0 && sroaMatchesFnName(sd.namePtr, sd.nameLen, "scratchMark" as usize, 11)) {
        gScratchMarkFnPtr = scanCur;
      } else if (gScratchAllocFnPtr == 0 && sroaMatchesFnName(sd.namePtr, sd.nameLen, "scratchAlloc" as usize, 12)) {
        gScratchAllocFnPtr = scanCur;
      } else if (gScratchResetFnPtr == 0 && sroaMatchesFnName(sd.namePtr, sd.nameLen, "scratchReset" as usize, 12)) {
        gScratchResetFnPtr = scanCur;
      }
    }
    scanCur = sd.next;
  }
  let total: i32 = 0;
  let cur = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0) {
      total += sroaFn(cur);
    }
    cur = d.next;
  }
  return total;
}
