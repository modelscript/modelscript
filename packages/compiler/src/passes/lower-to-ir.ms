import { alloc } from "../../stage0/arena";
import {
  AstNode,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CONTINUE,
  NK_DEFER,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_FN,
  NK_FOR,
  NK_IDENT,
  NK_IF,
  NK_INT,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_RETURN,
  NK_STR,
  NK_UNARY,
  NK_WHILE,
  appendChild,
  newNode,
} from "../../stage0/ast";
import { TK_MINUS, TK_NEQ } from "../../stage0/lexer";

struct DeferEntry {
  stmtPtr: usize;
  blockDepth: i32;
  isErrDefer: i32;
  next: usize;
}

struct LowerCtx {
  irBody: usize;
  nextLabelId: i32;
  breakLblPtr: usize;
  continueLblPtr: usize;
  deferHead: usize;
  blockDepth: i32;
  loopDepth: i32;
  fnNodePtr: usize;
  retLocalIdx: i32;
}

@unsafe
function cloneAstSubtree(srcPtr: usize, cloneNext: bool): usize {
  if (srcPtr == 0) return 0;
  let sz: usize = sizeof(AstNode) as usize;
  let dstPtr = alloc(sz as i32);
  let i: usize = 0;
  while (i + 8 <= sz) {
    store<i64>(dstPtr + i, load<i64>(srcPtr + i));
    i += 8;
  }
  while (i < sz) {
    store<u8>(dstPtr + i, load<u8>(srcPtr + i));
    i += 1;
  }
  let src = srcPtr as AstNode;
  let dst = dstPtr as AstNode;
  dst.left = cloneAstSubtree(src.left, false);
  dst.right = cloneAstSubtree(src.right, false);
  dst.extra = cloneAstSubtree(src.extra, false);
  dst.firstChild = cloneAstSubtree(src.firstChild, true);
  dst.next = cloneAstSubtree(src.next, true) if cloneNext else 0;
  return dstPtr;
}

// Returns 1 if statically non-error (void, 0, false), 2 if statically error (non-zero int), 0 if runtime check needed.
function classifyReturnExpr(retExprPtr: usize): i32 {
  if (retExprPtr == 0) return 1;
  let n = retExprPtr as AstNode;
  if (n.kind == NK_INT || n.kind == NK_BOOL) {
    return 1 if n.intVal == 0 else 2;
  }
  if (n.kind == NK_UNARY && n.op == TK_MINUS && n.left != 0) {
    let inner = n.left as AstNode;
    if (inner.kind == NK_INT) return 1 if inner.intVal == 0 else 2;
  }
  return 0;
}

function buildDeferForReturn(d: DeferEntry, retExprPtr: usize): usize {
  if (d.isErrDefer == 0) return cloneAstSubtree(d.stmtPtr, false);
  let cls = classifyReturnExpr(retExprPtr);
  if (cls == 1) return 0;
  if (cls == 2) return cloneAstSubtree(d.stmtPtr, false);

  let s = d.stmtPtr as AstNode;
  let zeroLit = newNode(NK_INT, s.line, s.col);
  (zeroLit as AstNode).intVal = 0;
  let cond = newNode(NK_BINARY, s.line, s.col);
  (cond as AstNode).op = TK_NEQ;
  (cond as AstNode).left = cloneAstSubtree(retExprPtr, false);
  (cond as AstNode).right = zeroLit;

  let body = cloneAstSubtree(d.stmtPtr, false);
  if ((body as AstNode).kind != NK_BLOCK) {
    let blk = newNode(NK_BLOCK, s.line, s.col);
    appendChild(blk, body);
    body = blk;
  }
  let ifNode = newNode(NK_IF, s.line, s.col);
  (ifNode as AstNode).left = cond;
  (ifNode as AstNode).right = body;
  return ifNode;
}

function emitDefersAboveDepth(ctx: LowerCtx, minDepth: i32, isReturn: bool, retExprPtr: usize): void {
  let cur = ctx.deferHead;
  while (cur != 0) {
    let d = cur as DeferEntry;
    if (d.blockDepth <= minDepth) break;
    if (isReturn) {
      let stmt = buildDeferForReturn(d, retExprPtr);
      if (stmt != 0) lowerStmt(ctx, stmt);
    } else if (d.isErrDefer == 0) {
      lowerStmt(ctx, cloneAstSubtree(d.stmtPtr, false));
    }
    cur = d.next;
  }
}

@unsafe
function formatIdxName(p0: u8, p1: u8, id: i32, outLenPtr: usize): usize {
  let nameBuf = alloc(20);
  store<u8>(nameBuf, p0);
  store<u8>(nameBuf + 1, p1);
  let pos = 2;
  if (id == 0) {
    store<u8>(nameBuf + 2, 48);
    pos = 3;
  } else {
    let tmp = alloc(12);
    let ti = 0;
    let v = id;
    while (v > 0) {
      store<u8>(tmp + (ti as usize), (48 + (v % 10)) as u8);
      ti += 1;
      v = v / 10;
    }
    while (ti > 0) {
      ti -= 1;
      store<u8>(nameBuf + (pos as usize), load<u8>(tmp + (ti as usize)));
      pos += 1;
    }
  }
  store<u8>(nameBuf + (pos as usize), 0);
  store<i32>(outLenPtr, pos);
  return nameBuf;
}

@unsafe
function needsRetHoist(exprPtr: usize): bool {
  if (exprPtr == 0) return false;
  let n = exprPtr as AstNode;
  let k = n.kind;
  if (k == NK_INT || k == NK_FLOAT || k == NK_BOOL || k == NK_STR) return false;
  if (k == NK_UNARY && n.left != 0 && (n.left as AstNode).kind == NK_INT) return false;
  return true;
}

@unsafe
function allocRetLocal(ctx: LowerCtx, valType: i32): i32 {
  let fnN = ctx.fnNodePtr as AstNode;
  let idx = fnN.intVal;
  let newTypes = alloc((idx + 1) * 4);
  if (fnN.extPtr != 0) {
    for (let i: i32 = 0; i < idx; i += 1) {
      let off = (i * 4) as usize;
      store<i32>(newTypes + off, load<i32>(fnN.extPtr + off));
    }
  }
  store<i32>(newTypes + ((idx * 4) as usize), valType);
  fnN.extPtr = newTypes;
  fnN.intVal = idx + 1;
  ctx.retLocalIdx = idx;
  return idx;
}

@unsafe
function hoistReturnExpr(ctx: LowerCtx, dstBlkPtr: usize, retNodePtr: usize): usize {
  let ret = retNodePtr as AstNode;
  if (ret.left == 0 || ctx.fnNodePtr == 0 || !needsRetHoist(ret.left)) {
    return ret.left;
  }
  let fnN = ctx.fnNodePtr as AstNode;
  let exprTy = (ret.left as AstNode).resolvedType;
  let ty = fnN.resolvedType if fnN.resolvedType != 0 else exprTy;
  let retIdx = allocRetLocal(ctx, ty);
  let lenBuf = alloc(4);
  let namePtr = formatIdxName(95, 114, retIdx, lenBuf); // "_r<id>"
  let nameLen = load<i32>(lenBuf);

  let letPtr = newNode(NK_LET, ret.line, ret.col);
  let letN = letPtr as AstNode;
  letN.namePtr = namePtr;
  letN.nameLen = nameLen;
  letN.resolvedIdx = retIdx;
  letN.resolvedType = ty;
  letN.right = ret.left;
  appendChild(dstBlkPtr, letPtr);

  let idPtr = newNode(NK_IDENT, ret.line, ret.col);
  let idN = idPtr as AstNode;
  idN.namePtr = namePtr;
  idN.nameLen = nameLen;
  idN.resolvedIdx = retIdx;
  idN.resolvedType = ty;

  ret.left = idPtr;
  return idPtr;
}

@unsafe
function makeLabel(ctx: LowerCtx, line: i32, col: i32): usize {
  let id = ctx.nextLabelId;
  ctx.nextLabelId += 1;
  let lPtr = newNode(NK_LABEL, line, col);
  let l = lPtr as AstNode;
  l.resolvedIdx = id;
  // Generate unique label name `_b<id>` for C99 emitter compatibility
  let lenBuf = alloc(4);
  l.namePtr = formatIdxName(95, 98, id, lenBuf);
  l.nameLen = load<i32>(lenBuf);
  return lPtr;
}

function makeJump(targetLblPtr: usize, line: i32, col: i32): usize {
  let tgt = targetLblPtr as AstNode;
  let jPtr = newNode(NK_JUMP, line, col);
  let j = jPtr as AstNode;
  j.namePtr = tgt.namePtr;
  j.nameLen = tgt.nameLen;
  j.resolvedIdx = tgt.resolvedIdx;
  j.extra = targetLblPtr;
  return jPtr;
}

function makeCondJump(cond: usize, thenLblPtr: usize, elseLblPtr: usize, line: i32, col: i32): usize {
  let tLbl = thenLblPtr as AstNode;
  let eLbl = elseLblPtr as AstNode;
  let jPtr = newNode(NK_JUMP, line, col);
  let j = jPtr as AstNode;
  j.left = cond;
  j.namePtr = tLbl.namePtr;
  j.nameLen = tLbl.nameLen;
  j.resolvedIdx = tLbl.resolvedIdx;
  j.extra = thenLblPtr;
  j.extPtr = eLbl.namePtr;
  j.extLen = eLbl.nameLen;
  j.intVal = eLbl.resolvedIdx;
  j.typeNode = elseLblPtr;
  return jPtr;
}

function lowerStmt(ctx: LowerCtx, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let node = stmtPtr as AstNode;
  let k = node.kind;

  if (k == NK_BLOCK) {
    ctx.blockDepth += 1;
    let cur = node.firstChild;
    while (cur != 0) {
      let nxt = (cur as AstNode).next;
      lowerStmt(ctx, cur);
      cur = nxt;
    }
    while (ctx.deferHead != 0) {
      let d = ctx.deferHead as DeferEntry;
      if (d.blockDepth != ctx.blockDepth) break;
      ctx.deferHead = d.next;
      if (d.isErrDefer == 0) {
        lowerStmt(ctx, cloneAstSubtree(d.stmtPtr, false));
      }
    }
    ctx.blockDepth -= 1;
    return;
  }

  if (k == NK_DEFER) {
    if (node.left != 0) {
      let entPtr = alloc(sizeof(DeferEntry));
      let ent = entPtr as DeferEntry;
      ent.stmtPtr = node.left;
      ent.blockDepth = ctx.blockDepth;
      ent.isErrDefer = node.op;
      ent.next = ctx.deferHead;
      ctx.deferHead = entPtr;
    }
    return;
  }

  if (k == NK_RETURN) {
    let hasAny = false;
    let dc = ctx.deferHead;
    while (dc != 0) {
      let de = dc as DeferEntry;
      if (de.isErrDefer == 0 || classifyReturnExpr(node.left) != 1) {
        hasAny = true;
        break;
      }
      dc = de.next;
    }
    let retExpr = hoistReturnExpr(ctx, ctx.irBody, stmtPtr) if hasAny else node.left;
    emitDefersAboveDepth(ctx, 0, true, retExpr);
    node.next = 0;
    appendChild(ctx.irBody, stmtPtr);
    return;
  }

  if (k == NK_IF) {
    let thenLbl = makeLabel(ctx, node.line, node.col);
    let endLbl = makeLabel(ctx, node.line, node.col);
    let elseLbl = makeLabel(ctx, node.line, node.col) if node.extra != 0 else endLbl;

    appendChild(ctx.irBody, makeCondJump(node.left, thenLbl, elseLbl, node.line, node.col));
    appendChild(ctx.irBody, thenLbl);
    lowerStmt(ctx, node.right);
    appendChild(ctx.irBody, makeJump(endLbl, node.line, node.col));

    if (node.extra != 0) {
      appendChild(ctx.irBody, elseLbl);
      lowerStmt(ctx, node.extra);
      appendChild(ctx.irBody, makeJump(endLbl, node.line, node.col));
    }
    appendChild(ctx.irBody, endLbl);
    return;
  }

  if (k == NK_WHILE) {
    let condLbl = makeLabel(ctx, node.line, node.col);
    let bodyLbl = makeLabel(ctx, node.line, node.col);
    let endLbl = makeLabel(ctx, node.line, node.col);

    let savedBrk = ctx.breakLblPtr;
    let savedCont = ctx.continueLblPtr;
    let savedLoopDepth = ctx.loopDepth;
    ctx.breakLblPtr = endLbl;
    ctx.continueLblPtr = condLbl;
    ctx.loopDepth = ctx.blockDepth;

    appendChild(ctx.irBody, makeJump(condLbl, node.line, node.col));
    appendChild(ctx.irBody, condLbl);
    appendChild(ctx.irBody, makeCondJump(node.left, bodyLbl, endLbl, node.line, node.col));
    appendChild(ctx.irBody, bodyLbl);
    lowerStmt(ctx, node.right);
    appendChild(ctx.irBody, makeJump(condLbl, node.line, node.col));
    appendChild(ctx.irBody, endLbl);

    ctx.breakLblPtr = savedBrk;
    ctx.continueLblPtr = savedCont;
    ctx.loopDepth = savedLoopDepth;
    return;
  }

  if (k == NK_FOR) {
    let condLbl = makeLabel(ctx, node.line, node.col);
    let bodyLbl = makeLabel(ctx, node.line, node.col);
    let stepLbl = makeLabel(ctx, node.line, node.col);
    let endLbl = makeLabel(ctx, node.line, node.col);

    let savedBrk = ctx.breakLblPtr;
    let savedCont = ctx.continueLblPtr;
    let savedLoopDepth = ctx.loopDepth;
    ctx.breakLblPtr = endLbl;
    ctx.continueLblPtr = stepLbl;
    ctx.loopDepth = ctx.blockDepth;

    if (node.extra != 0) lowerStmt(ctx, node.extra);
    appendChild(ctx.irBody, makeJump(condLbl, node.line, node.col));
    appendChild(ctx.irBody, condLbl);
    if (node.left != 0) {
      appendChild(ctx.irBody, makeCondJump(node.left, bodyLbl, endLbl, node.line, node.col));
    } else {
      appendChild(ctx.irBody, makeJump(bodyLbl, node.line, node.col));
    }
    appendChild(ctx.irBody, bodyLbl);
    lowerStmt(ctx, node.firstChild);
    appendChild(ctx.irBody, makeJump(stepLbl, node.line, node.col));
    appendChild(ctx.irBody, stepLbl);
    if (node.right != 0) {
      let stepStmt = newNode(NK_EXPR_STMT, node.line, node.col);
      (stepStmt as AstNode).left = node.right;
      appendChild(ctx.irBody, stepStmt);
    }
    appendChild(ctx.irBody, makeJump(condLbl, node.line, node.col));
    appendChild(ctx.irBody, endLbl);

    ctx.breakLblPtr = savedBrk;
    ctx.continueLblPtr = savedCont;
    ctx.loopDepth = savedLoopDepth;
    return;
  }

  if (k == NK_BREAK && ctx.breakLblPtr != 0) {
    emitDefersAboveDepth(ctx, ctx.loopDepth, false, 0);
    appendChild(ctx.irBody, makeJump(ctx.breakLblPtr, node.line, node.col));
    return;
  }

  if (k == NK_CONTINUE && ctx.continueLblPtr != 0) {
    emitDefersAboveDepth(ctx, ctx.loopDepth, false, 0);
    appendChild(ctx.irBody, makeJump(ctx.continueLblPtr, node.line, node.col));
    return;
  }

  // Leaf statement: detach next and append
  node.next = 0;
  appendChild(ctx.irBody, stmtPtr);
}

export function lowerFnToIr(fnNodePtr: usize): void {
  let fnNode = fnNodePtr as AstNode;
  if (fnNode.kind != NK_FN || (fnNode.op & 2) != 0 || fnNode.extLen > 0 || fnNode.right == 0) return;

  let ctxPtr = alloc(sizeof(LowerCtx));
  let ctx = ctxPtr as LowerCtx;
  ctx.irBody = newNode(NK_BLOCK, fnNode.line, fnNode.col);
  ctx.nextLabelId = 0;
  ctx.deferHead = 0;
  ctx.blockDepth = 0;
  ctx.loopDepth = 0;
  ctx.fnNodePtr = fnNodePtr;
  ctx.retLocalIdx = -1;

  let entryLbl = makeLabel(ctx, fnNode.line, fnNode.col);
  appendChild(ctx.irBody, entryLbl);
  lowerStmt(ctx, fnNode.right);

  fnNode.right = ctx.irBody;
  fnNode.extLen = ctx.nextLabelId;
}

export function lowerProgramToIr(progPtr: usize): void {
  let cur = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.extLen == 0) {
      lowerFnToIr(cur);
    }
    cur = d.next;
  }
}

function appendStmtOrUnwrapBlock(dstBlkPtr: usize, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let st = stmtPtr as AstNode;
  if (st.kind == NK_BLOCK) {
    let c = st.firstChild;
    while (c != 0) {
      let nxt = (c as AstNode).next;
      (c as AstNode).next = 0;
      appendChild(dstBlkPtr, c);
      c = nxt;
    }
  } else {
    st.next = 0;
    appendChild(dstBlkPtr, stmtPtr);
  }
}

function lowerDeferInStmt(ctx: LowerCtx, stmtPtr: usize): usize {
  if (stmtPtr == 0) return 0;
  let n = stmtPtr as AstNode;
  let k = n.kind;
  if (k == NK_BLOCK) {
    ctx.blockDepth += 1;
    let newList = newNode(NK_BLOCK, n.line, n.col);
    let lastKind: i32 = 0;
    let cur = n.firstChild;
    while (cur != 0) {
      let nxt = (cur as AstNode).next;
      let s = cur as AstNode;
      s.next = 0;
      if (s.kind == NK_DEFER) {
        if (s.left != 0) {
          let entPtr = alloc(sizeof(DeferEntry));
          let ent = entPtr as DeferEntry;
          ent.stmtPtr = s.left;
          ent.blockDepth = ctx.blockDepth;
          ent.isErrDefer = s.op;
          ent.next = ctx.deferHead;
          ctx.deferHead = entPtr;
        }
      } else if (s.kind == NK_RETURN) {
        let hasAny = false;
        let dc = ctx.deferHead;
        while (dc != 0) {
          let de = dc as DeferEntry;
          if (de.isErrDefer == 0 || classifyReturnExpr(s.left) != 1) {
            hasAny = true;
            break;
          }
          dc = de.next;
        }
        let retExpr = hoistReturnExpr(ctx, newList, cur) if hasAny else s.left;
        dc = ctx.deferHead;
        while (dc != 0) {
          let de = dc as DeferEntry;
          let st = buildDeferForReturn(de, retExpr);
          if (st != 0) appendStmtOrUnwrapBlock(newList, st);
          dc = de.next;
        }
        appendChild(newList, cur);
        lastKind = NK_RETURN;
      } else if (s.kind == NK_BREAK || s.kind == NK_CONTINUE) {
        let dc = ctx.deferHead;
        while (dc != 0) {
          let de = dc as DeferEntry;
          if (de.blockDepth <= ctx.loopDepth) break;
          if (de.isErrDefer == 0) {
            appendStmtOrUnwrapBlock(newList, cloneAstSubtree(de.stmtPtr, false));
          }
          dc = de.next;
        }
        appendChild(newList, cur);
        lastKind = s.kind;
      } else {
        let res = lowerDeferInStmt(ctx, cur);
        if (res != 0) {
          (res as AstNode).next = 0;
          appendChild(newList, res);
          lastKind = (res as AstNode).kind;
        }
      }
      cur = nxt;
    }
    while (ctx.deferHead != 0) {
      let de = ctx.deferHead as DeferEntry;
      if (de.blockDepth != ctx.blockDepth) break;
      ctx.deferHead = de.next;
      if (de.isErrDefer == 0 && lastKind != NK_RETURN && lastKind != NK_BREAK && lastKind != NK_CONTINUE) {
        appendStmtOrUnwrapBlock(newList, cloneAstSubtree(de.stmtPtr, false));
      }
    }
    n.firstChild = (newList as AstNode).firstChild;
    ctx.blockDepth -= 1;
    return stmtPtr;
  }
  if (k == NK_RETURN || k == NK_BREAK || k == NK_CONTINUE) {
    let minD = 0 if k == NK_RETURN else ctx.loopDepth;
    let hasAny = false;
    let dc = ctx.deferHead;
    while (dc != 0) {
      let de = dc as DeferEntry;
      if (de.blockDepth <= minD) break;
      if (k == NK_RETURN || de.isErrDefer == 0) {
        if (k != NK_RETURN || de.isErrDefer == 0 || classifyReturnExpr(n.left) != 1) {
          hasAny = true;
          break;
        }
      }
      dc = de.next;
    }
    if (!hasAny) return stmtPtr;
    let blk = newNode(NK_BLOCK, n.line, n.col);
    let retExpr = hoistReturnExpr(ctx, blk, stmtPtr) if k == NK_RETURN else n.left;
    dc = ctx.deferHead;
    while (dc != 0) {
      let de = dc as DeferEntry;
      if (de.blockDepth <= minD) break;
      if (k == NK_RETURN) {
        let st = buildDeferForReturn(de, retExpr);
        if (st != 0) appendStmtOrUnwrapBlock(blk, st);
      } else if (de.isErrDefer == 0) {
        appendStmtOrUnwrapBlock(blk, cloneAstSubtree(de.stmtPtr, false));
      }
      dc = de.next;
    }
    n.next = 0;
    appendChild(blk, stmtPtr);
    return blk;
  }
  if (k == NK_IF) {
    n.right = lowerDeferInStmt(ctx, n.right);
    if (n.extra != 0) n.extra = lowerDeferInStmt(ctx, n.extra);
    return stmtPtr;
  }
  if (k == NK_WHILE) {
    let savedLoop = ctx.loopDepth;
    ctx.loopDepth = ctx.blockDepth;
    n.right = lowerDeferInStmt(ctx, n.right);
    ctx.loopDepth = savedLoop;
    return stmtPtr;
  }
  if (k == NK_FOR) {
    let savedLoop = ctx.loopDepth;
    ctx.loopDepth = ctx.blockDepth;
    n.firstChild = lowerDeferInStmt(ctx, n.firstChild);
    ctx.loopDepth = savedLoop;
    return stmtPtr;
  }
  return stmtPtr;
}

export function lowerDeferProgram(progPtr: usize): void {
  let ctxPtr = alloc(sizeof(LowerCtx));
  let ctx = ctxPtr as LowerCtx;
  let cur = (progPtr as AstNode).firstChild;
  while (cur != 0) {
    let d = cur as AstNode;
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.right != 0) {
      ctx.deferHead = 0;
      ctx.blockDepth = 0;
      ctx.loopDepth = 0;
      ctx.fnNodePtr = cur;
      ctx.retLocalIdx = -1;
      d.right = lowerDeferInStmt(ctx, d.right);
    }
    cur = d.next;
  }
}
