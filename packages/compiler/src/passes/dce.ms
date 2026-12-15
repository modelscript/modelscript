import { alloc } from "../../stage0/arena";
import {
  AstNode,
  NK_ARRAY_LIT,
  NK_ASSIGN,
  NK_BINARY,
  NK_BLOCK,
  NK_BOOL,
  NK_BREAK,
  NK_CALL,
  NK_CONTINUE,
  NK_EXPR_STMT,
  NK_FN,
  NK_FOR,
  NK_IDENT,
  NK_IF,
  NK_INT,
  NK_JUMP,
  NK_LABEL,
  NK_LET,
  NK_PROP,
  NK_RECORD_LIT,
  NK_RETURN,
  NK_TERNARY,
  NK_UNARY,
  NK_WHILE,
  appendChild,
  newNode,
} from "../../stage0/ast";
import { TK_EQEQ, TK_GT, TK_GTE, TK_LT, TK_LTE, TK_MINUS, TK_MINUSMINUS, TK_PLUSPLUS } from "../../stage0/lexer";

function dceCopyNodeKeepNext(dst: AstNode, src: AstNode): void {
  dst.kind = src.kind;
  dst.op = src.op;
  dst.intVal = src.intVal;
  dst.floatVal = src.floatVal;
  dst.namePtr = src.namePtr;
  dst.nameLen = src.nameLen;
  dst.typeNode = src.typeNode;
  dst.left = src.left;
  dst.right = src.right;
  dst.extra = src.extra;
  dst.firstChild = src.firstChild;
  dst.resolvedType = src.resolvedType;
  dst.resolvedIdx = src.resolvedIdx;
  dst.extPtr = src.extPtr;
  dst.extLen = src.extLen;
}

function dceEvalIntConst(exprPtr: usize, okPtr: ptr<i32>): i32 {
  if (exprPtr == 0) { okPtr[0] = 0; return 0; }
  let n = changetype<AstNode>(exprPtr);
  if (n.kind == NK_INT) { okPtr[0] = 1; return n.intVal; }
  if (n.kind == NK_UNARY && n.op == TK_MINUS && n.left != 0) {
    let inner = changetype<AstNode>(n.left);
    if (inner.kind == NK_INT) { okPtr[0] = 1; return -inner.intVal; }
  }
  okPtr[0] = 0;
  return 0;
}

function dceInvalidateAssigned(nodePtr: usize, known: ptr<i32>, maxLocals: i32): void {
  if (nodePtr == 0) return;
  let n = changetype<AstNode>(nodePtr);
  let k = n.kind;
  if (k == NK_ASSIGN && n.left != 0) {
    let lhs = changetype<AstNode>(n.left);
    if (lhs.kind == NK_IDENT && lhs.intVal == 0 && lhs.resolvedIdx >= 0 && lhs.resolvedIdx < maxLocals) {
      known[lhs.resolvedIdx] = 0;
    }
  }
  if (k == NK_UNARY && (n.op == TK_PLUSPLUS || n.op == TK_MINUSMINUS) && n.left != 0) {
    let opnd = changetype<AstNode>(n.left);
    if (opnd.kind == NK_IDENT && opnd.intVal == 0 && opnd.resolvedIdx >= 0 && opnd.resolvedIdx < maxLocals) {
      known[opnd.resolvedIdx] = 0;
    }
  }
  if (k == NK_BLOCK) {
    let c = n.firstChild;
    while (c != 0) { dceInvalidateAssigned(c, known, maxLocals); c = changetype<AstNode>(c).next; }
    return;
  }
  if (n.left != 0) dceInvalidateAssigned(n.left, known, maxLocals);
  if (n.right != 0) dceInvalidateAssigned(n.right, known, maxLocals);
  if (n.extra != 0) dceInvalidateAssigned(n.extra, known, maxLocals);
  if (k == NK_FOR && n.firstChild != 0) dceInvalidateAssigned(n.firstChild, known, maxLocals);
  if (k == NK_CALL || k == NK_ARRAY_LIT || k == NK_RECORD_LIT || k == NK_PROP) {
    let c = n.firstChild;
    while (c != 0) {
      dceInvalidateAssigned(c, known, maxLocals);
      c = changetype<AstNode>(c).next;
    }
  }
}

// Prune unreachable NK_IF branches over constant-bound locals.
@unsafe
function dcePruneOctagonBlock(blkPtr: usize, maxLocals: i32): void {
  if (blkPtr == 0) return;
  let node = changetype<AstNode>(blkPtr);
  if (node.kind != NK_BLOCK) return;
  if (maxLocals < 64) maxLocals = 64;

  let known: ptr<i32> = alloc(maxLocals * 4) as ptr<i32>;
  let vals: ptr<i32> = alloc(maxLocals * 4) as ptr<i32>;
  let okPtr: ptr<i32> = alloc(8) as ptr<i32>;

  let cur = node.firstChild;
  while (cur != 0) {
    let s = changetype<AstNode>(cur);
    if (s.kind == NK_LET) {
      if (s.right != 0) dceInvalidateAssigned(s.right, known, maxLocals);
      if (s.resolvedIdx >= 0 && s.resolvedIdx < maxLocals && s.right != 0) {
        let c = dceEvalIntConst(s.right, okPtr);
        if (okPtr[0] != 0) {
          known[s.resolvedIdx] = 1;
          vals[s.resolvedIdx] = c;
        } else {
          known[s.resolvedIdx] = 0;
        }
      }
    } else if (s.kind == NK_IF && s.left != 0) {
      let cond = changetype<AstNode>(s.left);
      let decided: i32 = 0; // 1 = always true, -1 = always false
      if (cond.kind == NK_BOOL || cond.kind == NK_INT) {
        decided = cond.intVal != 0 ? 1 : -1;
      } else if (cond.kind == NK_BINARY && cond.left != 0 && cond.right != 0) {
        let op = cond.op;
        if (op == TK_LT || op == TK_LTE || op == TK_GT || op == TK_GTE || op == TK_EQEQ) {
          let lhs = changetype<AstNode>(cond.left);
          let c = dceEvalIntConst(cond.right, okPtr);
          if (okPtr[0] != 0 && lhs.kind == NK_IDENT && lhs.intVal == 0 && lhs.resolvedIdx >= 0 && lhs.resolvedIdx < maxLocals && known[lhs.resolvedIdx] != 0) {
            let kv: i32 = vals[lhs.resolvedIdx];
            let condTrue: bool = false;
            if (op == TK_LT) condTrue = kv < c;
            else if (op == TK_LTE) condTrue = kv <= c;
            else if (op == TK_GT) condTrue = kv > c;
            else if (op == TK_GTE) condTrue = kv >= c;
            else condTrue = kv == c;
            decided = condTrue ? 1 : -1;
          }
        }
      }
      if (decided == -1) {
        if (s.extra != 0) dceCopyNodeKeepNext(s, changetype<AstNode>(s.extra));
        else { s.kind = NK_BLOCK; s.firstChild = 0; s.left = 0; s.right = 0; s.extra = 0; }
      } else if (decided == 1 && s.right != 0) {
        dceCopyNodeKeepNext(s, changetype<AstNode>(s.right));
      }
      dceInvalidateAssigned(cur, known, maxLocals);
    } else if (s.kind == NK_WHILE || s.kind == NK_FOR) {
      for (let i: i32 = 0; i < maxLocals; i++) known[i] = 0;
    } else {
      dceInvalidateAssigned(cur, known, maxLocals);
    }
    cur = s.next;
  }
}

function dceStructuredBlock(blkPtr: usize, maxLocals: i32): void {
  if (blkPtr == 0) return;
  let node = changetype<AstNode>(blkPtr);
  if (node.kind == NK_IF) {
    dceStructuredBlock(node.right, maxLocals);
    dceStructuredBlock(node.extra, maxLocals);
    return;
  }
  if (node.kind == NK_WHILE) {
    dceStructuredBlock(node.right, maxLocals);
    return;
  }
  if (node.kind != NK_BLOCK) return;

  dcePruneOctagonBlock(blkPtr, maxLocals);
  let cur = node.firstChild;
  while (cur != 0) {
    let s = changetype<AstNode>(cur);
    dceStructuredBlock(cur, maxLocals);
    if (s.kind == NK_RETURN || s.kind == NK_BREAK || s.kind == NK_CONTINUE) {
      // Drop unreachable statements after terminator in this block
      s.next = 0;
      break;
    }
    cur = s.next;
  }
}

@unsafe
function dceCfgFn(fnNode: AstNode): void {
  let n = fnNode.extLen;
  if (n <= 0 || fnNode.right == 0) return;

  let reach = alloc(n * 4);
  store<i32>(reach, 1); // block 0 is always reachable

  // Fixed-point reachability over CFG blocks
  let changed = true;
  while (changed) {
    changed = false;
    let curBlk = 0;
    let terminated = false;
    let cur = changetype<AstNode>(fnNode.right).firstChild;
    while (cur != 0) {
      let s = changetype<AstNode>(cur);
      if (s.kind == NK_LABEL) {
        if (!terminated && s.resolvedIdx > 0 && curBlk < s.resolvedIdx && load<i32>(reach + ((curBlk * 4) as usize)) != 0) {
          let rAddr = reach + ((s.resolvedIdx * 4) as usize);
          if (load<i32>(rAddr) == 0) { store<i32>(rAddr, 1); changed = true; }
        }
        curBlk = s.resolvedIdx;
        terminated = false;
      } else if (load<i32>(reach + ((curBlk * 4) as usize)) != 0 && !terminated) {
        if (s.kind == NK_JUMP) {
          let r1 = reach + ((s.resolvedIdx * 4) as usize);
          if (load<i32>(r1) == 0) { store<i32>(r1, 1); changed = true; }
          if (s.left != 0) {
            let r2 = reach + ((s.intVal * 4) as usize);
            if (load<i32>(r2) == 0) { store<i32>(r2, 1); changed = true; }
          }
          terminated = true;
        } else if (s.kind == NK_RETURN) {
          terminated = true;
        }
      }
      cur = s.next;
    }
  }

  // Build oldId -> newId remap table
  let remap = alloc(n * 4);
  let newCount = 0;
  let bi = 0;
  while (bi < n) {
    if (load<i32>(reach + ((bi * 4) as usize)) != 0) {
      store<i32>(remap + ((bi * 4) as usize), newCount);
      newCount += 1;
    } else {
      store<i32>(remap + ((bi * 4) as usize), -1);
    }
    bi += 1;
  }

  if (newCount == n) return; // Nothing unreachable

  let newBody = newNode(NK_BLOCK, fnNode.line, fnNode.col);
  let curBlk = 0;
  let keep = load<i32>(reach) != 0;
  let term = false;
  let cur = changetype<AstNode>(fnNode.right).firstChild;
  while (cur != 0) {
    let nxt = changetype<AstNode>(cur).next;
    let s = changetype<AstNode>(cur);
    if (s.kind == NK_LABEL) {
      curBlk = s.resolvedIdx;
      let newId = load<i32>(remap + ((curBlk * 4) as usize));
      keep = newId >= 0;
      term = false;
      if (keep) {
        s.resolvedIdx = newId;
        s.next = 0;
        appendChild(newBody, cur);
      }
    } else if (keep && !term) {
      if (s.kind == NK_JUMP) {
        s.resolvedIdx = load<i32>(remap + ((s.resolvedIdx * 4) as usize));
        if (s.left != 0) {
          s.intVal = load<i32>(remap + ((s.intVal * 4) as usize));
        }
        term = true;
      } else if (s.kind == NK_RETURN) {
        term = true;
      }
      s.next = 0;
      appendChild(newBody, cur);
    }
    cur = nxt;
  }

  fnNode.right = newBody;
  fnNode.extLen = newCount;
}

export function dceProgram(progPtr: usize): void {
  let cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d = changetype<AstNode>(cur);
    if (d.kind == NK_FN && (d.op & 2) == 0 && d.right != 0) {
      if (d.extLen > 0) dceCfgFn(d);
      else {
        let maxLocals: i32 = d.intVal > 64 ? d.intVal : 64;
        dceStructuredBlock(d.right, maxLocals);
      }
    }
    cur = d.next;
  }
}
