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
  let src = changetype<AstNode>(srcPtr);
  let dst = changetype<AstNode>(dstPtr);
  dst.left = cloneAstSubtree(src.left, false);
  dst.right = cloneAstSubtree(src.right, false);
  dst.extra = cloneAstSubtree(src.extra, false);
  dst.firstChild = cloneAstSubtree(src.firstChild, true);
  dst.next = cloneNext ? cloneAstSubtree(src.next, true) : 0;
  return dstPtr;
}

// Returns 1 if statically non-error (void, 0, false), 2 if statically error (non-zero int), 0 if runtime check needed.
function classifyReturnExpr(retExprPtr: usize): i32 {
  if (retExprPtr == 0) return 1;
  let n = changetype<AstNode>(retExprPtr);
  if (n.kind == NK_INT || n.kind == NK_BOOL) {
    return n.intVal == 0 ? 1 : 2;
  }
  if (n.kind == NK_UNARY && n.op == TK_MINUS && n.left != 0) {
    let inner = changetype<AstNode>(n.left);
    if (inner.kind == NK_INT) return inner.intVal == 0 ? 1 : 2;
  }
  return 0;
}

function buildDeferForReturn(d: DeferEntry, retExprPtr: usize): usize {
  if (d.isErrDefer == 0) return cloneAstSubtree(d.stmtPtr, false);
  let cls = classifyReturnExpr(retExprPtr);
  if (cls == 1) return 0;
  if (cls == 2) return cloneAstSubtree(d.stmtPtr, false);

  let s = changetype<AstNode>(d.stmtPtr);
  let zeroLit = newNode(NK_INT, s.line, s.col);
  changetype<AstNode>(zeroLit).intVal = 0;
  let cond = newNode(NK_BINARY, s.line, s.col);
  changetype<AstNode>(cond).op = TK_NEQ;
  changetype<AstNode>(cond).left = cloneAstSubtree(retExprPtr, false);
  changetype<AstNode>(cond).right = zeroLit;

  let body = cloneAstSubtree(d.stmtPtr, false);
  if (changetype<AstNode>(body).kind != NK_BLOCK) {
    let blk = newNode(NK_BLOCK, s.line, s.col);
    appendChild(blk, body);
    body = blk;
  }
  let ifNode = newNode(NK_IF, s.line, s.col);
  changetype<AstNode>(ifNode).left = cond;
  changetype<AstNode>(ifNode).right = body;
  return ifNode;
}

function emitDefersAboveDepth(ctx: LowerCtx, minDepth: i32, isReturn: bool, retExprPtr: usize): void {
  let cur = ctx.deferHead;
  while (cur != 0) {
    let d = changetype<DeferEntry>(cur);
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
  let n = changetype<AstNode>(exprPtr);
  let k = n.kind;
  if (k == NK_INT || k == NK_FLOAT || k == NK_BOOL || k == NK_STR) return false;
  if (k == NK_UNARY && n.left != 0 && changetype<AstNode>(n.left).kind == NK_INT) return false;
  return true;
}

@unsafe
function allocRetLocal(ctx: LowerCtx, valType: i32): i32 {
  let fnN = changetype<AstNode>(ctx.fnNodePtr);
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
  let ret = changetype<AstNode>(retNodePtr);
  if (ret.left == 0 || ctx.fnNodePtr == 0 || !needsRetHoist(ret.left)) {
    return ret.left;
  }
  let fnN = changetype<AstNode>(ctx.fnNodePtr);
  let exprTy = changetype<AstNode>(ret.left).resolvedType;
  let ty = fnN.resolvedType != 0 ? fnN.resolvedType : exprTy;
  let retIdx = allocRetLocal(ctx, ty);
  let lenBuf = alloc(4);
  let namePtr = formatIdxName(95, 114, retIdx, lenBuf); // "_r<id>"
  let nameLen = load<i32>(lenBuf);

  let letPtr = newNode(NK_LET, ret.line, ret.col);
  let letN = changetype<AstNode>(letPtr);
  letN.namePtr = namePtr;
  letN.nameLen = nameLen;
  letN.resolvedIdx = retIdx;
  letN.resolvedType = ty;
  letN.right = ret.left;
  appendChild(dstBlkPtr, letPtr);

  let idPtr = newNode(NK_IDENT, ret.line, ret.col);
  let idN = changetype<AstNode>(idPtr);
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
  let l = changetype<AstNode>(lPtr);
  l.resolvedIdx = id;
  // Generate unique label name `_b<id>` for C99 emitter compatibility
  let lenBuf = alloc(4);
  l.namePtr = formatIdxName(95, 98, id, lenBuf);
  l.nameLen = load<i32>(lenBuf);
  return lPtr;
}

function makeJump(targetLblPtr: usize, line: i32, col: i32): usize {
  let tgt = changetype<AstNode>(targetLblPtr);
  let jPtr = newNode(NK_JUMP, line, col);
  let j = changetype<AstNode>(jPtr);
  j.namePtr = tgt.namePtr;
  j.nameLen = tgt.nameLen;
  j.resolvedIdx = tgt.resolvedIdx;
  j.extra = targetLblPtr;
  return jPtr;
}

function makeCondJump(cond: usize, thenLblPtr: usize, elseLblPtr: usize, line: i32, col: i32): usize {
  let tLbl = changetype<AstNode>(thenLblPtr);
  let eLbl = changetype<AstNode>(elseLblPtr);
  let jPtr = newNode(NK_JUMP, line, col);
  let j = changetype<AstNode>(jPtr);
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
  let node = changetype<AstNode>(stmtPtr);
  let k = node.kind;

  if (k == NK_BLOCK) {
    ctx.blockDepth += 1;
    let cur = node.firstChild;
    while (cur != 0) {
      let nxt = changetype<AstNode>(cur).next;
      lowerStmt(ctx, cur);
      cur = nxt;
    }
    while (ctx.deferHead != 0) {
      let d = changetype<DeferEntry>(ctx.deferHead);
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
      let ent = changetype<DeferEntry>(entPtr);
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
      let de = changetype<DeferEntry>(dc);
      if (de.isErrDefer == 0 || classifyReturnExpr(node.left) != 1) {
        hasAny = true;
        break;
      }
      dc = de.next;
    }
    let retExpr = hasAny ? hoistReturnExpr(ctx, ctx.irBody, stmtPtr) : node.left;
    emitDefersAboveDepth(ctx, 0, true, retExpr);
    node.next = 0;
    appendChild(ctx.irBody, stmtPtr);
    return;
  }

  if (k == NK_IF) {
    let thenLbl = makeLabel(ctx, node.line, node.col);
    let endLbl = makeLabel(ctx, node.line, node.col);
    let elseLbl = node.extra != 0 ? makeLabel(ctx, node.line, node.col) : endLbl;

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
      changetype<AstNode>(stepStmt).left = node.right;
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
  let fnNode = changetype<AstNode>(fnNodePtr);
  if (fnNode.kind != NK_FN || (fnNode.op & 2) != 0 || fnNode.extLen > 0 || fnNode.right == 0) return;

  let ctxPtr = alloc(sizeof(LowerCtx));
  let ctx = changetype<LowerCtx>(ctxPtr);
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
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.extLen == 0) {
      lowerFnToIr(cur);
    }
    cur = d.next;
  }
}

function appendStmtOrUnwrapBlock(dstBlkPtr: usize, stmtPtr: usize): void {
  if (stmtPtr == 0) return;
  let st = changetype<AstNode>(stmtPtr);
  if (st.kind == NK_BLOCK) {
    let c = st.firstChild;
    while (c != 0) {
      let nxt = changetype<AstNode>(c).next;
      changetype<AstNode>(c).next = 0;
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
  let n = changetype<AstNode>(stmtPtr);
  let k = n.kind;
  if (k == NK_BLOCK) {
    ctx.blockDepth += 1;
    let newList = newNode(NK_BLOCK, n.line, n.col);
    let lastKind: i32 = 0;
    let cur = n.firstChild;
    while (cur != 0) {
      let nxt = changetype<AstNode>(cur).next;
      let s = changetype<AstNode>(cur);
      s.next = 0;
      if (s.kind == NK_DEFER) {
        if (s.left != 0) {
          let entPtr = alloc(sizeof(DeferEntry));
          let ent = changetype<DeferEntry>(entPtr);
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
          let de = changetype<DeferEntry>(dc);
          if (de.isErrDefer == 0 || classifyReturnExpr(s.left) != 1) {
            hasAny = true;
            break;
          }
          dc = de.next;
        }
        let retExpr = hasAny ? hoistReturnExpr(ctx, newList, cur) : s.left;
        dc = ctx.deferHead;
        while (dc != 0) {
          let de = changetype<DeferEntry>(dc);
          let st = buildDeferForReturn(de, retExpr);
          if (st != 0) appendStmtOrUnwrapBlock(newList, st);
          dc = de.next;
        }
        appendChild(newList, cur);
        lastKind = NK_RETURN;
      } else if (s.kind == NK_BREAK || s.kind == NK_CONTINUE) {
        let dc = ctx.deferHead;
        while (dc != 0) {
          let de = changetype<DeferEntry>(dc);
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
          changetype<AstNode>(res).next = 0;
          appendChild(newList, res);
          lastKind = changetype<AstNode>(res).kind;
        }
      }
      cur = nxt;
    }
    while (ctx.deferHead != 0) {
      let de = changetype<DeferEntry>(ctx.deferHead);
      if (de.blockDepth != ctx.blockDepth) break;
      ctx.deferHead = de.next;
      if (de.isErrDefer == 0 && lastKind != NK_RETURN && lastKind != NK_BREAK && lastKind != NK_CONTINUE) {
        appendStmtOrUnwrapBlock(newList, cloneAstSubtree(de.stmtPtr, false));
      }
    }
    n.firstChild = changetype<AstNode>(newList).firstChild;
    ctx.blockDepth -= 1;
    return stmtPtr;
  }
  if (k == NK_RETURN || k == NK_BREAK || k == NK_CONTINUE) {
    let minD = k == NK_RETURN ? 0 : ctx.loopDepth;
    let hasAny = false;
    let dc = ctx.deferHead;
    while (dc != 0) {
      let de = changetype<DeferEntry>(dc);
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
    let retExpr = k == NK_RETURN ? hoistReturnExpr(ctx, blk, stmtPtr) : n.left;
    dc = ctx.deferHead;
    while (dc != 0) {
      let de = changetype<DeferEntry>(dc);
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
  let ctx = changetype<LowerCtx>(ctxPtr);
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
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
