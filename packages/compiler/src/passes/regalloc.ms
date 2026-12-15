// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "../../stage0/arena";
import { colorGraphAddEdge, colorGraphNew, colorGraphSolve } from "../../std/graph/coloring";
import {
  AstNode,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_CALL,
  NK_CAST,
  NK_EXPR_STMT,
  NK_FN,
  NK_FOR,
  NK_IDENT,
  NK_IF,
  NK_INDEX,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_MEMBER,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
  NK_ARRAY_LIT,
} from "../../stage0/ast";

function recordUse(nodePtr: usize, pos: i32, firstUse: usize, lastUse: usize, maxSlot: i32): void {
  if (nodePtr == 0) return;
  let n = changetype<AstNode>(nodePtr);
  let k = n.kind;
  if (k == NK_IDENT) {
    // Local variable reference (resolvedIdx >= 0, not global/fn)
    if (n.resolvedIdx >= 0 && n.resolvedIdx < maxSlot && n.intVal == 0) {
      let f = load<i32>(firstUse + ((n.resolvedIdx * 4) as usize));
      if (f < 0 || pos < f) store<i32>(firstUse + ((n.resolvedIdx * 4) as usize), pos);
      let l = load<i32>(lastUse + ((n.resolvedIdx * 4) as usize));
      if (pos > l) store<i32>(lastUse + ((n.resolvedIdx * 4) as usize), pos);
    }
    return;
  }
  if (k == NK_UNARY || k == NK_CAST || k == NK_MEMBER) {
    recordUse(n.left, pos, firstUse, lastUse, maxSlot);
    return;
  }
  if (k == NK_BINARY || k == NK_ASSIGN || k == NK_INDEX) {
    recordUse(n.left, pos, firstUse, lastUse, maxSlot);
    recordUse(n.right, pos, firstUse, lastUse, maxSlot);
    return;
  }
  if (k == NK_TERNARY) {
    recordUse(n.left, pos, firstUse, lastUse, maxSlot);
    recordUse(n.right, pos, firstUse, lastUse, maxSlot);
    recordUse(n.extra, pos, firstUse, lastUse, maxSlot);
    return;
  }
  if (k == NK_CALL || k == NK_ARRAY_LIT || k == NK_RECORD_LIT) {
    if (k == NK_CALL && n.left != 0 && changetype<AstNode>(n.left).kind != NK_IDENT) {
      recordUse(n.left, pos, firstUse, lastUse, maxSlot);
    }
    let c = n.firstChild;
    while (c != 0) {
      let cn = changetype<AstNode>(c);
      if (cn.kind == NK_PROP) recordUse(cn.right, pos, firstUse, lastUse, maxSlot);
      else recordUse(c, pos, firstUse, lastUse, maxSlot);
      c = cn.next;
    }
  }
}

function extendLoopIntervals(loopStart: i32, loopEnd: i32, firstUse: usize, lastUse: usize, maxSlot: i32): void {
  let s = 0;
  while (s < maxSlot) {
    let off = (s * 4) as usize;
    let f = load<i32>(firstUse + off);
    let l = load<i32>(lastUse + off);
    if (f >= 0 && f <= loopStart && l >= loopStart) {
      if (loopEnd > l) {
        store<i32>(lastUse + off, loopEnd);
      }
    }
    s += 1;
  }
}

function scanIntervals(stmtPtr: usize, posPtr: usize, firstUse: usize, lastUse: usize, maxSlot: i32): void {
  if (stmtPtr == 0) return;
  let n = changetype<AstNode>(stmtPtr);
  let k = n.kind;
  let pos = load<i32>(posPtr);
  store<i32>(posPtr, pos + 1);

  if (k == NK_LET) {
    if (n.resolvedIdx >= 0 && n.resolvedIdx < maxSlot) {
      let f = load<i32>(firstUse + ((n.resolvedIdx * 4) as usize));
      if (f < 0 || pos < f) store<i32>(firstUse + ((n.resolvedIdx * 4) as usize), pos);
      let l = load<i32>(lastUse + ((n.resolvedIdx * 4) as usize));
      if (pos > l) store<i32>(lastUse + ((n.resolvedIdx * 4) as usize), pos);
    }
    recordUse(n.right, pos, firstUse, lastUse, maxSlot);
    return;
  }
  if (k == NK_EXPR_STMT || k == NK_RETURN) {
    recordUse(n.left, pos, firstUse, lastUse, maxSlot);
    return;
  }
  if (k == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      scanIntervals(c, posPtr, firstUse, lastUse, maxSlot);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (k == NK_IF) {
    recordUse(n.left, pos, firstUse, lastUse, maxSlot);
    scanIntervals(n.right, posPtr, firstUse, lastUse, maxSlot);
    scanIntervals(n.extra, posPtr, firstUse, lastUse, maxSlot);
    return;
  }
  if (k == NK_WHILE) {
    // Extend loop-carried lifetimes across the whole loop span
    let loopStart = load<i32>(posPtr);
    recordUse(n.left, loopStart, firstUse, lastUse, maxSlot);
    scanIntervals(n.right, posPtr, firstUse, lastUse, maxSlot);
    let loopEnd = load<i32>(posPtr);
    extendLoopIntervals(loopStart, loopEnd, firstUse, lastUse, maxSlot);
    return;
  }
  if (k == NK_FOR) {
    // Extend loop-carried lifetimes across the whole loop span
    scanIntervals(n.extra, posPtr, firstUse, lastUse, maxSlot);
    let loopStart = load<i32>(posPtr);
    recordUse(n.left, loopStart, firstUse, lastUse, maxSlot);
    scanIntervals(n.firstChild, posPtr, firstUse, lastUse, maxSlot);
    recordUse(n.right, load<i32>(posPtr), firstUse, lastUse, maxSlot);
    let loopEnd = load<i32>(posPtr);
    extendLoopIntervals(loopStart, loopEnd, firstUse, lastUse, maxSlot);
    return;
  }
  if (k == NK_JUMP) {
    recordUse(n.left, pos, firstUse, lastUse, maxSlot);
    let a = n.firstChild;
    while (a != 0) {
      recordUse(a, pos, firstUse, lastUse, maxSlot);
      a = changetype<AstNode>(a).next;
    }
    if (n.right != 0) {
      let b = changetype<AstNode>(n.right).firstChild;
      while (b != 0) {
        recordUse(b, pos, firstUse, lastUse, maxSlot);
        b = changetype<AstNode>(b).next;
      }
    }
  }
}

function rewriteExprSlots(nodePtr: usize, slotMap: usize, maxSlot: i32): void {
  if (nodePtr == 0) return;
  let n = changetype<AstNode>(nodePtr);
  let k = n.kind;
  if (k == NK_IDENT) {
    if (n.resolvedIdx >= 0 && n.resolvedIdx < maxSlot && n.intVal == 0) {
      n.resolvedIdx = load<i32>(slotMap + ((n.resolvedIdx * 4) as usize));
    }
    return;
  }
  if (k == NK_UNARY || k == NK_CAST || k == NK_MEMBER) {
    rewriteExprSlots(n.left, slotMap, maxSlot);
    return;
  }
  if (k == NK_BINARY || k == NK_ASSIGN || k == NK_INDEX) {
    rewriteExprSlots(n.left, slotMap, maxSlot);
    rewriteExprSlots(n.right, slotMap, maxSlot);
    return;
  }
  if (k == NK_TERNARY) {
    rewriteExprSlots(n.left, slotMap, maxSlot);
    rewriteExprSlots(n.right, slotMap, maxSlot);
    rewriteExprSlots(n.extra, slotMap, maxSlot);
    return;
  }
  if (k == NK_CALL || k == NK_ARRAY_LIT || k == NK_RECORD_LIT) {
    if (k == NK_CALL && n.left != 0 && changetype<AstNode>(n.left).kind != NK_IDENT) {
      rewriteExprSlots(n.left, slotMap, maxSlot);
    }
    let c = n.firstChild;
    while (c != 0) {
      let cn = changetype<AstNode>(c);
      if (cn.kind == NK_PROP) rewriteExprSlots(cn.right, slotMap, maxSlot);
      else rewriteExprSlots(c, slotMap, maxSlot);
      c = cn.next;
    }
  }
}

function rewriteStmtSlots(stmtPtr: usize, slotMap: usize, maxSlot: i32): void {
  if (stmtPtr == 0) return;
  let n = changetype<AstNode>(stmtPtr);
  let k = n.kind;
  if (k == NK_LET) {
    if (n.resolvedIdx >= 0 && n.resolvedIdx < maxSlot) {
      n.resolvedIdx = load<i32>(slotMap + ((n.resolvedIdx * 4) as usize));
    }
    rewriteExprSlots(n.right, slotMap, maxSlot);
    return;
  }
  if (k == NK_EXPR_STMT || k == NK_RETURN) {
    rewriteExprSlots(n.left, slotMap, maxSlot);
    return;
  }
  if (k == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      rewriteStmtSlots(c, slotMap, maxSlot);
      c = changetype<AstNode>(c).next;
    }
    return;
  }
  if (k == NK_IF) {
    rewriteExprSlots(n.left, slotMap, maxSlot);
    rewriteStmtSlots(n.right, slotMap, maxSlot);
    rewriteStmtSlots(n.extra, slotMap, maxSlot);
    return;
  }
  if (k == NK_WHILE) {
    rewriteExprSlots(n.left, slotMap, maxSlot);
    rewriteStmtSlots(n.right, slotMap, maxSlot);
    return;
  }
  if (k == NK_FOR) {
    rewriteStmtSlots(n.extra, slotMap, maxSlot);
    rewriteExprSlots(n.left, slotMap, maxSlot);
    rewriteStmtSlots(n.firstChild, slotMap, maxSlot);
    rewriteExprSlots(n.right, slotMap, maxSlot);
    return;
  }
  if (k == NK_JUMP) {
    rewriteExprSlots(n.left, slotMap, maxSlot);
    let a = n.firstChild;
    while (a != 0) {
      rewriteExprSlots(a, slotMap, maxSlot);
      a = changetype<AstNode>(a).next;
    }
    if (n.right != 0) {
      let b = changetype<AstNode>(n.right).firstChild;
      while (b != 0) {
        rewriteExprSlots(b, slotMap, maxSlot);
        b = changetype<AstNode>(b).next;
      }
    }
  }
}

function hasCfgJump(stmtPtr: usize): bool {
  if (stmtPtr == 0) return false;
  let n = changetype<AstNode>(stmtPtr);
  let k = n.kind;
  if (k == NK_JUMP || k == NK_LABEL) return true;
  if (k == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) {
      if (hasCfgJump(c)) return true;
      c = changetype<AstNode>(c).next;
    }
    return false;
  }
  if (k == NK_IF) {
    if (hasCfgJump(n.right)) return true;
    return hasCfgJump(n.extra);
  }
  if (k == NK_WHILE) {
    return hasCfgJump(n.right);
  }
  if (k == NK_FOR) {
    if (hasCfgJump(n.extra)) return true;
    return hasCfgJump(n.firstChild);
  }
  return false;
}

export function regallocProgram(progPtr: usize): void {
  let prog = changetype<AstNode>(progPtr);
  let cur = prog.firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.intVal > 0 && d.extLen == 0 && !hasCfgJump(d.right)) {
      let maxSlot = d.intVal;
      let paramCount = 0;
      let p = d.firstChild;
      while (p != 0) { paramCount += 1; p = changetype<AstNode>(p).next; }

      let firstUse = alloc(maxSlot * 4);
      let lastUse = alloc(maxSlot * 4);
      let slotMap = alloc(maxSlot * 4);
      let slotEnd = alloc(maxSlot * 4);
      let slotTy = alloc(maxSlot * 4);
      let i = 0;
      while (i < maxSlot) {
        store<i32>(firstUse + ((i * 4) as usize), -1);
        store<i32>(lastUse + ((i * 4) as usize), -1);
        store<i32>(slotMap + ((i * 4) as usize), i);
        store<i32>(slotEnd + ((i * 4) as usize), 2147483647);
        let ty = d.extPtr != 0 ? load<i32>(d.extPtr + ((i * 4) as usize)) : 1;
        store<i32>(slotTy + ((i * 4) as usize), ty);
        i += 1;
      }
      let posPtr = alloc(4);
      store<i32>(posPtr, 0);
      scanIntervals(d.right, posPtr, firstUse, lastUse, maxSlot);

      // Chaitin-Briggs graph-coloring register/slot allocation for non-parameter locals
      let localCount: i32 = maxSlot - paramCount;
      let newCount: i32 = maxSlot;
      if (localCount > 1 && localCount <= 512) {
        let newSlotTy: usize = alloc(maxSlot * 4);
        let gPtr: usize = colorGraphNew(localCount);
        for (let u: i32 = 0; u < localCount; u++) {
          let su: i32 = paramCount + u;
          let fu: i32 = load<i32>(firstUse + ((su * 4) as usize));
          let lu: i32 = load<i32>(lastUse + ((su * 4) as usize));
          if (fu < 0) {
            fu = 0;
            lu = 0;
            store<i32>(firstUse + ((su * 4) as usize), 0);
            store<i32>(lastUse + ((su * 4) as usize), 0);
          }
          let tu: i32 = load<i32>(slotTy + ((su * 4) as usize));
          for (let v: i32 = u + 1; v < localCount; v++) {
            let sv: i32 = paramCount + v;
            let fv: i32 = load<i32>(firstUse + ((sv * 4) as usize));
            let lv: i32 = load<i32>(lastUse + ((sv * 4) as usize));
            if (fv < 0) { fv = 0; lv = 0; }
            let tv: i32 = load<i32>(slotTy + ((sv * 4) as usize));
            if (tu != tv || (fu <= lv && fv <= lu)) {
              colorGraphAddEdge(gPtr, u, v);
            }
          }
        }
        let colorsPtr: ptr<i32> = alloc(localCount * 4) as ptr<i32>;
        let spillsPtr: ptr<i32> = alloc(localCount * 4) as ptr<i32>;
        let spCnt: i32 = colorGraphSolve(gPtr, localCount, colorsPtr, spillsPtr);
        if (spCnt == 0) {
          let maxCol: i32 = -1;
          for (let u: i32 = 0; u < localCount; u++) {
            let col: i32 = colorsPtr[u];
            if (col >= 0) {
              if (col > maxCol) maxCol = col;
              let su: i32 = paramCount + u;
              let assigned: i32 = paramCount + col;
              store<i32>(slotMap + ((su * 4) as usize), assigned);
              store<i32>(newSlotTy + ((assigned * 4) as usize), load<i32>(slotTy + ((su * 4) as usize)));
            }
          }
          if (maxCol >= 0) {
            newCount = paramCount + maxCol + 1;
            for (let s: i32 = paramCount; s < newCount; s++) {
              store<i32>(slotTy + ((s * 4) as usize), load<i32>(newSlotTy + ((s * 4) as usize)));
            }
          }
        }
      }
      if (newCount < maxSlot) {
        rewriteStmtSlots(d.right, slotMap, maxSlot);
        d.intVal = newCount;
        if (d.extPtr != 0) {
          i = paramCount;
          while (i < newCount) {
            store<i32>(d.extPtr + ((i * 4) as usize), load<i32>(slotTy + ((i * 4) as usize)));
            i += 1;
          }
        }
      }
    }
    cur = d.next;
  }
}
