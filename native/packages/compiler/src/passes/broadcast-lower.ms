// SPDX-License-Identifier: AGPL-3.0-or-later
// Generalized N-D broadcast fusion (`.=`, `.+=`, `.-=`, `.*=`, `./=`), matrix literal
// (`[a, b; c, d]` and block concatenation), transpose (`A'`), and linear-solve (`A \ b`)
// lowering pass.
//
// Stage-0 safe: zero generics, no closures, no `Class*` pointer arrays, explicit
// `break;`/`return;` in every non-empty `switch` case, bounded recursion depth.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  BLOCK_FLAG_UNSAFE,
  NodeKind,
  appendChild,
  astF64ToBits,
  makeIdent,
  makeInt,
  makeLet,
  makeMember,
  makeType,
  newNode,
} from "../ir/ast";
import {
  TK_BACKSLASH,
  TK_DOTEQ,
  TK_DOTMINUSEQ,
  TK_DOTPLUSEQ,
  TK_DOTSLASHEQ,
  TK_DOTSTAREQ,
  TK_EQ,
  TK_LT,
  TK_MINUS,
  TK_MINUSEQ,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SLASH,
  TK_SLASHEQ,
  TK_STAR,
  TK_STAREQ,
} from "../parse/tokens";

const MAX_BC_DEPTH: i32 = 96;

// Local/parameter classification tags.
const BC_SYM_UNKNOWN: i32 = 0;
const BC_SYM_MATRIX: i32 = 1;
const BC_SYM_VIEW2: i32 = 2;
const BC_SYM_VIEW1: i32 = 3;
const BC_SYM_TENSOR: i32 = 4;
const BC_SYM_SLICE: i32 = 5;
const BC_SYM_PTR: i32 = 6;
const BC_SYM_FN: i32 = 7;
const BC_SYM_SYMBLOCK: i32 = 8;
const BC_SYM_SCALAR: i32 = 9;

class BcSymEntry {
  namePtr: usize;
  nameLen: i32;
  kindTag: i32;
  next: BcSymEntry?;
}

const BC_FN_BUCKETS: i32 = 2048;
const BC_FN_MASK: i32 = 2047;

function bcHashBytes(ptr: usize, len: i32): i32 {
  let h: u32 = 2166136261 as u32;
  unsafe {
    let p = ptr as u8*;
    let i = 0;
    while (i < len) {
      h = (h ^ (p[i] as u32)) * (16777619 as u32);
      i += 1;
    }
  }
  return (h as i32) & BC_FN_MASK;
}

class BcLowerState {
  prog: AstNode;
  tempId: i32;
  symHead: BcSymEntry?;
  fnBuckets: i32*;
  fnPtrs: usize*;
  fnLens: i32*;
  fnNext: i32*;
}

function bcNameEq(ptr: usize, len: i32, litPtr: usize, litLen: i32): bool {
  return len == litLen && bytesSliceEqual(ptr, len, litPtr, litLen);
}

function bcFreshName(prefixA: i32, prefixB: i32, id: i32): String {
  unsafe {
    let buf = alloc(24) as u8*;
    buf[0] = '_' as u8;
    buf[1] = '_' as u8;
    buf[2] = 'b' as u8;
    buf[3] = prefixA as u8;
    buf[4] = prefixB as u8;
    buf[5] = '_' as u8;
    let pos = 6;
    if (id == 0) {
      buf[pos] = '0' as u8;
      pos += 1;
    } else {
      let digits = alloc(12) as u8*;
      let dLen = 0;
      let v = id;
      while (v > 0 && dLen < 12) {
        digits[dLen] = ('0' + (v % 10)) as u8;
        v = v / 10;
        dLen += 1;
      }
      while (dLen > 0) {
        dLen -= 1;
        buf[pos] = digits[dLen];
        pos += 1;
      }
    }
    buf[pos] = 0 as u8;
    return String.fromBytes(buf, pos as isize);
  }
}

function bcIsBroadcastAssignOp(op: i32): bool {
  return (
    op == TK_DOTEQ ||
    op == TK_DOTPLUSEQ ||
    op == TK_DOTMINUSEQ ||
    op == TK_DOTSTAREQ ||
    op == TK_DOTSLASHEQ
  );
}

function bcAssignOpToScalarOp(op: i32): i32 {
  switch (op) {
    case TK_DOTEQ:
      return TK_EQ;
    case TK_DOTPLUSEQ:
      return TK_PLUSEQ;
    case TK_DOTMINUSEQ:
      return TK_MINUSEQ;
    case TK_DOTSTAREQ:
      return TK_STAREQ;
    case TK_DOTSLASHEQ:
      return TK_SLASHEQ;
    default:
      return TK_EQ;
  }
}

function bcAssignOpToBinOp(op: i32): i32 {
  switch (op) {
    case TK_DOTPLUSEQ:
      return TK_PLUS;
    case TK_DOTMINUSEQ:
      return TK_MINUS;
    case TK_DOTSTAREQ:
      return TK_STAR;
    case TK_DOTSLASHEQ:
      return TK_SLASH;
    default:
      return 0;
  }
}

function bcMakeExprStmt(expr: AstNode, line: i32, col: i32): AstNode {
  let st = newNode(NodeKind.ExprStmt, line, col);
  st.fileId = expr.fileId;
  st.left = expr;
  return st;
}

function bcMakeFloat(v: f64, line: i32, col: i32, fileId: i32): AstNode {
  let fn = newNode(NodeKind.Float, line, col);
  fn.fileId = fileId;
  fn.op = 0; // f64
  fn.intVal64 = astF64ToBits(v);
  return fn;
}

function bcMakeIsizeType(line: i32, col: i32, fileId: i32): AstNode {
  let tn = makeType("isize" as usize, 5, line, col);
  tn.fileId = fileId;
  return tn;
}

function bcMakeTypedLet(name: String, tyNode: AstNode?, initExpr: AstNode?, line: i32, col: i32, fileId: i32): AstNode {
  let ln = makeLet(name.data as usize, name.len as i32, initExpr, line, col);
  ln.fileId = fileId;
  ln.typeNode = tyNode;
  return ln;
}

function bcMakeBin(op: i32, lhs: AstNode, rhs: AstNode, line: i32, col: i32, fileId: i32): AstNode {
  let bn = newNode(NodeKind.Binary, line, col);
  bn.fileId = fileId;
  bn.op = op;
  bn.left = lhs;
  bn.right = rhs;
  return bn;
}

function bcMakeIndex(base: AstNode, idx: AstNode, line: i32, col: i32, fileId: i32): AstNode {
  let ix = newNode(NodeKind.Index, line, col);
  ix.fileId = fileId;
  ix.left = base;
  ix.right = idx;
  return ix;
}

function bcMakeMemberView(base: AstNode, namePtr: usize, nameLen: i32, line: i32, col: i32, fileId: i32): AstNode {
  let m = makeMember(base, namePtr, nameLen, line, col);
  m.fileId = fileId;
  return m;
}

function bcMakeAssign(op: i32, lhs: AstNode, rhs: AstNode, line: i32, col: i32, fileId: i32): AstNode {
  let a = newNode(NodeKind.Assign, line, col);
  a.fileId = fileId;
  a.op = op;
  a.left = lhs;
  a.right = rhs;
  return a;
}

function bcCloneAccessBase(src: AstNode): AstNode {
  let k = src.kind;
  if (k == NodeKind.Ident) {
    let id = makeIdent(src.namePtr, src.nameLen, src.line, src.col);
    id.fileId = src.fileId;
    return id;
  }
  if (k == NodeKind.Member) {
    let ml = src.left;
    if (ml != null) {
      let cloned = makeMember(bcCloneAccessBase(ml), src.namePtr, src.nameLen, src.line, src.col);
      cloned.fileId = src.fileId;
      return cloned;
    }
  }
  let id2 = makeIdent(src.namePtr, src.nameLen, src.line, src.col);
  id2.fileId = src.fileId;
  return id2;
}

function bcStripModPrefixOff(ptr: usize, len: i32): i32 {
  unsafe {
    if (ptr == 0 || len < 4) return 0;
    let bp = ptr as u8*;
    if ((bp[0] as i32) == '_' && (bp[1] as i32) == 'm') {
      let i = 2;
      while (i < len && (bp[i] as i32) >= '0' && (bp[i] as i32) <= '9') {
        i += 1;
      }
      if (i > 2 && i < len && (bp[i] as i32) == '_') {
        return i + 1;
      }
    }
    return 0;
  }
}

function bcClassifyTypeNode(ty: AstNode?): i32 {
  if (ty == null) return BC_SYM_UNKNOWN;
  if (ty.kind == NodeKind.TypeNamed || ty.kind == NodeKind.Ident) {
    let off = bcStripModPrefixOff(ty.namePtr, ty.nameLen);
    let p = ty.namePtr + (off as usize);
    let l = ty.nameLen - off;
    if (bcNameEq(p, l, "Matrix" as usize, 6)) return BC_SYM_MATRIX;
    if (bcNameEq(p, l, "TypedMatrix" as usize, 11)) return BC_SYM_MATRIX;
    if (bcNameEq(p, l, "ComplexMatrix" as usize, 13)) return BC_SYM_MATRIX;
    if (bcNameEq(p, l, "MatrixView" as usize, 10)) return BC_SYM_VIEW2;
    if (bcNameEq(p, l, "NdView2" as usize, 7)) return BC_SYM_VIEW2;
    if (bcNameEq(p, l, "NdView1" as usize, 7)) return BC_SYM_VIEW1;
    if (bcNameEq(p, l, "Tensor" as usize, 6)) return BC_SYM_TENSOR;
    if (bcNameEq(p, l, "TensorF32" as usize, 9)) return BC_SYM_TENSOR;
    if (bcNameEq(p, l, "CsrMatrix" as usize, 9)) return BC_SYM_MATRIX;
    if (bcNameEq(p, l, "CscMatrix" as usize, 9)) return BC_SYM_MATRIX;
    if (bcNameEq(p, l, "SymBlock" as usize, 8)) return BC_SYM_SYMBLOCK;
    if (bcNameEq(p, l, "__slice" as usize, 7)) return BC_SYM_SLICE;
    if (bcNameEq(p, l, "__ptr" as usize, 5)) return BC_SYM_PTR;
    if (bcNameEq(p, l, "__fn" as usize, 4)) return BC_SYM_FN;
    if (bcNameEq(p, l, "f64" as usize, 3) || bcNameEq(p, l, "f32" as usize, 3) ||
        bcNameEq(p, l, "i32" as usize, 3) || bcNameEq(p, l, "i64" as usize, 3) ||
        bcNameEq(p, l, "isize" as usize, 5) || bcNameEq(p, l, "usize" as usize, 5) ||
        bcNameEq(p, l, "bool" as usize, 4)) {
      return BC_SYM_SCALAR;
    }
    if (l >= 2) {
      unsafe {
        let bp = p as u8*;
        if ((bp[l - 2] as i32) == '[' && (bp[l - 1] as i32) == ']') {
          return BC_SYM_SLICE;
        }
        if ((bp[l - 1] as i32) == '*') {
          return BC_SYM_PTR;
        }
      }
    }
    if (l >= 10 && bytesSliceEqual(p, 6, "Slice<" as usize, 6)) {
      return BC_SYM_SLICE;
    }
  }
  return BC_SYM_UNKNOWN;
}

function bcPushSym(st: BcLowerState, namePtr: usize, nameLen: i32, kindTag: i32): void {
  if (nameLen <= 0 || kindTag == BC_SYM_UNKNOWN) return;
  let e = BcSymEntry {
    namePtr: namePtr,
    nameLen: nameLen,
    kindTag: kindTag,
    next: st.symHead,
  };
  st.symHead = e;
}

function bcLookupSym(st: BcLowerState, namePtr: usize, nameLen: i32): i32 {
  let cur = st.symHead;
  while (cur != null) {
    if (bcNameEq(cur.namePtr, cur.nameLen, namePtr, nameLen)) {
      return cur.kindTag;
    }
    cur = cur.next;
  }
  return BC_SYM_UNKNOWN;
}

function bcIsTopLevelFnName(st: BcLowerState, namePtr: usize, nameLen: i32): bool {
  if (nameLen <= 0) return false;
  let b = bcHashBytes(namePtr, nameLen);
  unsafe {
    let idx = st.fnBuckets[b];
    while (idx >= 0) {
      if (bcNameEq(st.fnPtrs[idx], st.fnLens[idx], namePtr, nameLen)) return true;
      idx = st.fnNext[idx];
    }
  }
  return false;
}

function bcIsCallToMatrixFactory(expr: AstNode): bool {
  if (expr.kind != NodeKind.Call) return false;
  let cal = expr.left;
  if (cal == null) return false;
  if (cal.kind == NodeKind.Member) {
    let recv = cal.left;
    if (recv != null && recv.kind == NodeKind.Ident) {
      let roff = bcStripModPrefixOff(recv.namePtr, recv.nameLen);
      let rp = recv.namePtr + (roff as usize);
      let rl = recv.nameLen - roff;
      if (bcNameEq(rp, rl, "Matrix" as usize, 6) ||
          bcNameEq(rp, rl, "ComplexMatrix" as usize, 13) ||
          bcNameEq(rp, rl, "TypedMatrix" as usize, 11)) {
        return true;
      }
      if (bcNameEq(rp, rl, "NdView2" as usize, 7)) {
        return true;
      }
    }
    if (bcNameEq(cal.namePtr, cal.nameLen, "transpose" as usize, 9) ||
        bcNameEq(cal.namePtr, cal.nameLen, "adjoint" as usize, 7) ||
        bcNameEq(cal.namePtr, cal.nameLen, "_get_T" as usize, 6) ||
        bcNameEq(cal.namePtr, cal.nameLen, "_get_H" as usize, 6) ||
        bcNameEq(cal.namePtr, cal.nameLen, "submatrix" as usize, 9) ||
        bcNameEq(cal.namePtr, cal.nameLen, "add" as usize, 3) ||
        bcNameEq(cal.namePtr, cal.nameLen, "sub" as usize, 3) ||
        bcNameEq(cal.namePtr, cal.nameLen, "mul" as usize, 3) ||
        bcNameEq(cal.namePtr, cal.nameLen, "scale" as usize, 5)) {
      return true;
    }
  } else if (cal.kind == NodeKind.Ident) {
    if (bcNameEq(cal.namePtr, cal.nameLen, "solve" as usize, 5)) return true;
  }
  return false;
}

function bcInferExprTag(st: BcLowerState, expr: AstNode?): i32 {
  if (expr == null) return BC_SYM_UNKNOWN;
  let k = expr.kind;
  if (k == NodeKind.MatrixLit) return BC_SYM_MATRIX;
  if (k == NodeKind.SymBlock) return BC_SYM_SYMBLOCK;
  if (k == NodeKind.Binary && expr.op == TK_BACKSLASH) return BC_SYM_MATRIX;
  if (k == NodeKind.Int || k == NodeKind.Float || k == NodeKind.Bool) return BC_SYM_SCALAR;
  if (k == NodeKind.Ident) {
    let localTag = bcLookupSym(st, expr.namePtr, expr.nameLen);
    if (localTag != BC_SYM_UNKNOWN) return localTag;
    if (bcIsTopLevelFnName(st, expr.namePtr, expr.nameLen)) return BC_SYM_FN;
    return BC_SYM_UNKNOWN;
  }
  if (k == NodeKind.Member) {
    if (bcNameEq(expr.namePtr, expr.nameLen, "T" as usize, 1) ||
        bcNameEq(expr.namePtr, expr.nameLen, "H" as usize, 1)) {
      let baseTag = bcInferExprTag(st, expr.left);
      if (baseTag == BC_SYM_MATRIX || baseTag == BC_SYM_VIEW2 || baseTag == BC_SYM_TENSOR) {
        return baseTag;
      }
    }
    return BC_SYM_UNKNOWN;
  }
  if (k == NodeKind.Prime) {
    return bcInferExprTag(st, expr.left);
  }
  if (k == NodeKind.Call) {
    let cal = expr.left;
    if (cal != null && cal.kind == NodeKind.Ident) {
      let coff = bcStripModPrefixOff(cal.namePtr, cal.nameLen);
      let cp = cal.namePtr + (coff as usize);
      let cl = cal.nameLen - coff;
      if (cl > 6 && bytesSliceEqual(cp, 6, "tensor" as usize, 6)) {
        return BC_SYM_TENSOR;
      }
    }
    if (cal != null && cal.kind == NodeKind.Member) {
      let recv = cal.left;
      if (recv != null && recv.kind == NodeKind.Ident) {
        let roff = bcStripModPrefixOff(recv.namePtr, recv.nameLen);
        let rp = recv.namePtr + (roff as usize);
        let rl = recv.nameLen - roff;
        if (bcNameEq(rp, rl, "NdView1" as usize, 7)) return BC_SYM_VIEW1;
        if (bcNameEq(rp, rl, "NdView2" as usize, 7)) return BC_SYM_VIEW2;
      }
    }
    if (bcIsCallToMatrixFactory(expr)) return BC_SYM_MATRIX;
    return BC_SYM_UNKNOWN;
  }
  if (k == NodeKind.Block) {
    let ch = expr.firstChild;
    let last: AstNode? = null;
    while (ch != null) {
      last = ch;
      ch = ch.next;
    }
    if (last != null) return bcInferExprTag(st, last);
  }
  if (k == NodeKind.Cast) {
    let cTag = bcClassifyTypeNode(expr.typeNode);
    if (cTag != BC_SYM_UNKNOWN) return cTag;
  }
  return BC_SYM_UNKNOWN;
}

function bcCoerceScalarCellToF64(cell: AstNode): AstNode {
  if (cell.kind == NodeKind.Int) {
    let val = cell.intVal as f64;
    if (cell.intVal64 != (0 as i64)) {
      val = cell.intVal64 as f64;
    }
    return bcMakeFloat(val, cell.line, cell.col, cell.fileId);
  }
  if (cell.kind == NodeKind.Unary && cell.op == TK_MINUS) {
    let ul = cell.left;
    if (ul != null && ul.kind == NodeKind.Int) {
      let val = ul.intVal as f64;
      if (ul.intVal64 != (0 as i64)) {
        val = ul.intVal64 as f64;
      }
      return bcMakeFloat(-val, cell.line, cell.col, cell.fileId);
    }
  }
  return cell;
}

function bcMakeMatrixStaticCall(methodPtr: usize, methodLen: i32, argA: AstNode, argB: AstNode, line: i32, col: i32, fileId: i32): AstNode {
  let matId = makeIdent("Matrix" as usize, 6, line, col);
  matId.fileId = fileId;
  let callee = makeMember(matId, methodPtr, methodLen, line, col);
  callee.fileId = fileId;
  let call = newNode(NodeKind.Call, line, col);
  call.fileId = fileId;
  call.left = callee;
  argA.next = null;
  argB.next = null;
  appendChild(call, argA);
  appendChild(call, argB);
  return call;
}

// Lower `NodeKind.MatrixLit` (`[a, b; c, d]` or nested block concat `[A, B; C, D]`)
// into flat row-major `Matrix.zeros(r, c)` + `.set(...)` block or `Matrix.hcat`/`vcat`.
function bcLowerMatrixLit(st: BcLowerState, node: AstNode, depth: i32): void {
  let line = node.line;
  let col = node.col;
  let fileId = node.fileId;

  // Detect block concatenation BEFORE lowering nested MatrixLit cells.
  let isBlockConcat = false;
  let rowCount = 0;
  let maxCols = 0;
  let rScan = node.firstChild;
  while (rScan != null) {
    if (rScan.kind == NodeKind.ArrayLit) {
      rowCount += 1;
      let colIdx = 0;
      let cScan = rScan.firstChild;
      while (cScan != null) {
        colIdx += 1;
        let cTag = bcInferExprTag(st, cScan);
        if (cScan.kind == NodeKind.MatrixLit || cTag == BC_SYM_MATRIX) {
          isBlockConcat = true;
        }
        cScan = cScan.next;
      }
      if (colIdx > maxCols) maxCols = colIdx;
    }
    rScan = rScan.next;
  }

  // Recursively lower all cell expressions first.
  let rCur = node.firstChild;
  while (rCur != null) {
    if (rCur.kind == NodeKind.ArrayLit) {
      let cCur = rCur.firstChild;
      while (cCur != null) {
        bcLowerNode(st, cCur, depth + 1);
        cCur = cCur.next;
      }
    }
    rCur = rCur.next;
  }

  if (rowCount <= 0 || maxCols <= 0) {
    let matId = makeIdent("Matrix" as usize, 6, line, col);
    matId.fileId = fileId;
    let callee = makeMember(matId, "empty" as usize, 5, line, col);
    callee.fileId = fileId;
    node.kind = NodeKind.Call;
    node.op = 0;
    node.intVal = 0;
    node.left = callee;
    node.right = null;
    node.firstChild = null;
    return;
  }

  if (isBlockConcat) {
    let vAcc: AstNode? = null;
    let rowNode = node.firstChild;
    while (rowNode != null) {
      let nextRow = rowNode.next;
      if (rowNode.kind == NodeKind.ArrayLit) {
        let hAcc: AstNode? = null;
        let cell = rowNode.firstChild;
        while (cell != null) {
          let nextCell = cell.next;
          cell.next = null;
          if (hAcc == null) {
            hAcc = cell;
          } else {
            hAcc = bcMakeMatrixStaticCall("hcat" as usize, 4, hAcc, cell, line, col, fileId);
          }
          cell = nextCell;
        }
        if (hAcc != null) {
          if (vAcc == null) {
            vAcc = hAcc;
          } else {
            vAcc = bcMakeMatrixStaticCall("vcat" as usize, 4, vAcc, hAcc, line, col, fileId);
          }
        }
      }
      rowNode = nextRow;
    }
    if (vAcc != null) {
      node.kind = vAcc.kind;
      node.op = vAcc.op;
      node.intVal = vAcc.intVal;
      node.intVal64 = vAcc.intVal64;
      node.namePtr = vAcc.namePtr;
      node.nameLen = vAcc.nameLen;
      node.left = vAcc.left;
      node.right = vAcc.right;
      node.extra = vAcc.extra;
      node.firstChild = vAcc.firstChild;
      node.typeNode = vAcc.typeNode;
      return;
    }
  }

  // Scalar row-major construction:
  // {
  //   let __bm_N = Matrix.zeros(rows, cols);
  //   __bm_N.set(r, c, val);
  //   ...
  //   __bm_N
  // }
  let tid = st.tempId;
  st.tempId += 1;
  let mName = bcFreshName('m', 't', tid);

  let matZerosInit = bcMakeMatrixStaticCall(
    "zeros" as usize,
    5,
    makeInt(rowCount, line, col),
    makeInt(maxCols, line, col),
    line,
    col,
    fileId
  );
  let letNode = makeLet(mName.data as usize, mName.len as i32, matZerosInit, line, col);
  letNode.fileId = fileId;

  let head: AstNode? = letNode;
  let tail: AstNode = letNode;

  let rIdx = 0;
  let rowItem = node.firstChild;
  while (rowItem != null) {
    if (rowItem.kind == NodeKind.ArrayLit) {
      let cIdx = 0;
      let cell = rowItem.firstChild;
      while (cell != null) {
        let nextCell = cell.next;
        cell.next = null;
        let valExpr = bcCoerceScalarCellToF64(cell);
        let recvId = makeIdent(mName.data as usize, mName.len as i32, line, col);
        recvId.fileId = fileId;
        let setMem = makeMember(recvId, "set" as usize, 3, line, col);
        setMem.fileId = fileId;
        let setCall = newNode(NodeKind.Call, line, col);
        setCall.fileId = fileId;
        setCall.left = setMem;
        appendChild(setCall, makeInt(rIdx, line, col));
        appendChild(setCall, makeInt(cIdx, line, col));
        appendChild(setCall, valExpr);
        let stmt = bcMakeExprStmt(setCall, line, col);
        tail.next = stmt;
        tail = stmt;
        cIdx += 1;
        cell = nextCell;
      }
      rIdx += 1;
    }
    rowItem = rowItem.next;
  }

  let retIdent = makeIdent(mName.data as usize, mName.len as i32, line, col);
  retIdent.fileId = fileId;
  tail.next = retIdent;

  node.kind = NodeKind.Block;
  node.op = 0;
  node.intVal = 0;
  node.namePtr = 0;
  node.nameLen = 0;
  node.left = null;
  node.right = null;
  node.extra = null;
  node.firstChild = head;
}

// Lower `A \ b` (`NodeKind.Binary`, `TK_BACKSLASH`) to `Matrix.solve(A, b)`,
// preserving any unit-type annotation attached to the node.
function bcLowerBackslash(st: BcLowerState, node: AstNode, depth: i32): void {
  let lhs = node.left;
  let rhs = node.right;
  if (lhs != null) bcLowerNode(st, lhs, depth + 1);
  if (rhs != null) bcLowerNode(st, rhs, depth + 1);
  if (lhs == null || rhs == null) return;

  let savedTypeNode = node.typeNode;
  let savedResolvedType = node.resolvedType;
  let call = bcMakeMatrixStaticCall("solve" as usize, 5, lhs, rhs, node.line, node.col, node.fileId);

  node.kind = NodeKind.Call;
  node.op = 0;
  node.intVal = 0;
  node.left = call.left;
  node.right = null;
  node.firstChild = call.firstChild;
  node.typeNode = savedTypeNode;
  node.resolvedType = savedResolvedType;
}

// Lower `A'` (`NodeKind.Prime`) to zero-copy transpose view access ONLY when the
// operand is a matrix/view/tensor identifier or expression.
// Leaves function identifiers and `SymBlock` variables untouched for Track A.
function bcLowerPrime(st: BcLowerState, node: AstNode, depth: i32): void {
  let inner = node.left;
  if (inner == null) return;

  // Classify before recursing so we preserve MatrixLit/Prime/SymBlock identity.
  let tag = bcInferExprTag(st, inner);
  bcLowerNode(st, inner, depth + 1);

  if (tag == BC_SYM_FN || tag == BC_SYM_SYMBLOCK) {
    return;
  }
  if (tag != BC_SYM_MATRIX && tag != BC_SYM_VIEW2 && tag != BC_SYM_TENSOR) {
    return;
  }

  let line = node.line;
  let col = node.col;
  let fileId = node.fileId;

  if (tag == BC_SYM_TENSOR) {
    let fnId = makeIdent("tensorTranspose2D" as usize, 17, line, col);
    fnId.fileId = fileId;
    inner.next = null;
    node.kind = NodeKind.Call;
    node.op = 0;
    node.intVal = 0;
    node.left = fnId;
    node.right = null;
    node.firstChild = inner;
    return;
  }

  let tMem = makeMember(inner, "transpose" as usize, 9, line, col);
  tMem.fileId = fileId;
  node.kind = NodeKind.Call;
  node.op = 0;
  node.intVal = 0;
  node.left = tMem;
  node.right = null;
  node.firstChild = null;
}

// Index a broadcast RHS expression at 1D index `idxName` or 2D indices `(rName, cName)`.
function bcBuildRhsElem(
  st: BcLowerState,
  expr: AstNode,
  is2D: bool,
  idxName: String,
  cName: String,
  line: i32,
  col: i32,
  fileId: i32
): AstNode {
  let k = expr.kind;

  if (k == NodeKind.Int || k == NodeKind.Float || k == NodeKind.Bool) {
    return expr;
  }

  if (k == NodeKind.Unary) {
    let ul = expr.left;
    if (ul != null) {
      let un = newNode(NodeKind.Unary, expr.line, expr.col);
      un.fileId = fileId;
      un.op = expr.op;
      un.left = bcBuildRhsElem(st, ul, is2D, idxName, cName, line, col, fileId);
      return un;
    }
    return expr;
  }

  if (k == NodeKind.Binary) {
    let bl = expr.left;
    let br = expr.right;
    if (bl != null && br != null) {
      let lhsElem = bcBuildRhsElem(st, bl, is2D, idxName, cName, line, col, fileId);
      let rhsElem = bcBuildRhsElem(st, br, is2D, idxName, cName, line, col, fileId);
      return bcMakeBin(expr.op, lhsElem, rhsElem, expr.line, expr.col, fileId);
    }
    return expr;
  }

  if (k == NodeKind.Call) {
    let cal = expr.left;
    if (cal != null) {
      let cNew = newNode(NodeKind.Call, expr.line, expr.col);
      cNew.fileId = fileId;
      cNew.op = 0; // elementwise call is now scalar inside the fused loop
      cNew.left = cal;
      let arg = expr.firstChild;
      while (arg != null) {
        let nextArg = arg.next;
        arg.next = null;
        let aElem = bcBuildRhsElem(st, arg, is2D, idxName, cName, line, col, fileId);
        appendChild(cNew, aElem);
        arg = nextArg;
      }
      return cNew;
    }
    return expr;
  }

  if (k == NodeKind.Ident || k == NodeKind.Member) {
    let tag = bcInferExprTag(st, expr);
    if (tag == BC_SYM_SCALAR || tag == BC_SYM_UNKNOWN) {
      if (k == NodeKind.Ident && tag == BC_SYM_SCALAR) {
        return expr;
      }
    }
    if (is2D && (tag == BC_SYM_MATRIX || tag == BC_SYM_VIEW2)) {
      let getMem = makeMember(expr, "get" as usize, 3, line, col);
      getMem.fileId = fileId;
      let getCall = newNode(NodeKind.Call, line, col);
      getCall.fileId = fileId;
      getCall.left = getMem;
      let rId = makeIdent(idxName.data as usize, idxName.len as i32, line, col);
      rId.fileId = fileId;
      let cId = makeIdent(cName.data as usize, cName.len as i32, line, col);
      cId.fileId = fileId;
      appendChild(getCall, rId);
      appendChild(getCall, cId);
      return getCall;
    }
    if (!is2D) {
      if (tag == BC_SYM_VIEW1) {
        let getMem = makeMember(expr, "get" as usize, 3, line, col);
        getMem.fileId = fileId;
        let getCall = newNode(NodeKind.Call, line, col);
        getCall.fileId = fileId;
        getCall.left = getMem;
        let iId = makeIdent(idxName.data as usize, idxName.len as i32, line, col);
        iId.fileId = fileId;
        appendChild(getCall, iId);
        return getCall;
      }
      if (tag == BC_SYM_SLICE) {
        let dataMem = bcMakeMemberView(expr, "data" as usize, 4, line, col, fileId);
        let iId = makeIdent(idxName.data as usize, idxName.len as i32, line, col);
        iId.fileId = fileId;
        return bcMakeIndex(dataMem, iId, line, col, fileId);
      }
      if (tag == BC_SYM_PTR) {
        let iId = makeIdent(idxName.data as usize, idxName.len as i32, line, col);
        iId.fileId = fileId;
        return bcMakeIndex(expr, iId, line, col, fileId);
      }
    }
    return expr;
  }

  return expr;
}

// Lower `.=`, `.+=`, `.-=`, `.*=`, `./=` into a single fused zero-allocation loop.
function bcLowerBroadcastAssign(st: BcLowerState, node: AstNode, depth: i32): void {
  let target = node.left;
  let rhs = node.right;
  if (target == null || rhs == null) return;

  bcLowerNode(st, target, depth + 1);
  bcLowerNode(st, rhs, depth + 1);

  let assignOp = node.op;
  let line = node.line;
  let col = node.col;
  let fileId = node.fileId;
  let targetTag = bcInferExprTag(st, target);

  let tid = st.tempId;
  st.tempId += 1;

  // 2D target: `Matrix` / `TypedMatrix` / `NdView2`
  if (targetTag == BC_SYM_MATRIX || targetTag == BC_SYM_VIEW2) {
    let rName = bcFreshName('r', 'i', tid);
    let cName = bcFreshName('c', 'i', tid);
    let rowsName = bcFreshName('r', 'n', tid);
    let colsName = bcFreshName('c', 'n', tid);

    let rowsInit = bcMakeMemberView(bcCloneAccessBase(target), "rows" as usize, 4, line, col, fileId);
    let colsInit = bcMakeMemberView(bcCloneAccessBase(target), "cols" as usize, 4, line, col, fileId);
    let letRows = bcMakeTypedLet(rowsName, bcMakeIsizeType(line, col, fileId), rowsInit, line, col, fileId);
    let letCols = bcMakeTypedLet(colsName, bcMakeIsizeType(line, col, fileId), colsInit, line, col, fileId);
    let letR = bcMakeTypedLet(rName, bcMakeIsizeType(line, col, fileId), makeInt(0, line, col), line, col, fileId);

    let rhsElem = bcBuildRhsElem(st, rhs, true, rName, cName, line, col, fileId);
    let binOp = bcAssignOpToBinOp(assignOp);
    let storeVal = rhsElem;
    if (binOp != 0) {
      let getMem = makeMember(bcCloneAccessBase(target), "get" as usize, 3, line, col);
      getMem.fileId = fileId;
      let getCall = newNode(NodeKind.Call, line, col);
      getCall.fileId = fileId;
      getCall.left = getMem;
      appendChild(getCall, makeIdent(rName.data as usize, rName.len as i32, line, col));
      appendChild(getCall, makeIdent(cName.data as usize, cName.len as i32, line, col));
      storeVal = bcMakeBin(binOp, getCall, rhsElem, line, col, fileId);
    }

    let setMem = makeMember(bcCloneAccessBase(target), "set" as usize, 3, line, col);
    setMem.fileId = fileId;
    let setCall = newNode(NodeKind.Call, line, col);
    setCall.fileId = fileId;
    setCall.left = setMem;
    appendChild(setCall, makeIdent(rName.data as usize, rName.len as i32, line, col));
    appendChild(setCall, makeIdent(cName.data as usize, cName.len as i32, line, col));
    appendChild(setCall, storeVal);

    let incC = bcMakeAssign(
      TK_EQ,
      makeIdent(cName.data as usize, cName.len as i32, line, col),
      bcMakeBin(
        TK_PLUS,
        makeIdent(cName.data as usize, cName.len as i32, line, col),
        makeInt(1, line, col),
        line,
        col,
        fileId
      ),
      line,
      col,
      fileId
    );
    let innerBody = newNode(NodeKind.Block, line, col);
    innerBody.fileId = fileId;
    appendChild(innerBody, bcMakeExprStmt(setCall, line, col));
    appendChild(innerBody, bcMakeExprStmt(incC, line, col));

    let innerWhile = newNode(NodeKind.While, line, col);
    innerWhile.fileId = fileId;
    innerWhile.left = bcMakeBin(
      TK_LT,
      makeIdent(cName.data as usize, cName.len as i32, line, col),
      makeIdent(colsName.data as usize, colsName.len as i32, line, col),
      line,
      col,
      fileId
    );
    innerWhile.right = innerBody;

    let letC = bcMakeTypedLet(cName, bcMakeIsizeType(line, col, fileId), makeInt(0, line, col), line, col, fileId);
    let incR = bcMakeAssign(
      TK_EQ,
      makeIdent(rName.data as usize, rName.len as i32, line, col),
      bcMakeBin(
        TK_PLUS,
        makeIdent(rName.data as usize, rName.len as i32, line, col),
        makeInt(1, line, col),
        line,
        col,
        fileId
      ),
      line,
      col,
      fileId
    );

    let outerBody = newNode(NodeKind.Block, line, col);
    outerBody.fileId = fileId;
    appendChild(outerBody, letC);
    appendChild(outerBody, innerWhile);
    appendChild(outerBody, bcMakeExprStmt(incR, line, col));

    let outerWhile = newNode(NodeKind.While, line, col);
    outerWhile.fileId = fileId;
    outerWhile.left = bcMakeBin(
      TK_LT,
      makeIdent(rName.data as usize, rName.len as i32, line, col),
      makeIdent(rowsName.data as usize, rowsName.len as i32, line, col),
      line,
      col,
      fileId
    );
    outerWhile.right = outerBody;

    node.kind = NodeKind.Block;
    node.op = 0;
    node.left = null;
    node.right = null;
    node.extra = null;
    node.firstChild = null;
    appendChild(node, letRows);
    appendChild(node, letCols);
    appendChild(node, letR);
    appendChild(node, outerWhile);
    return;
  }

  // 1D target: `NdView1` or slice (`T[]`)
  if (targetTag == BC_SYM_VIEW1 || targetTag == BC_SYM_SLICE) {
    let iName = bcFreshName('i', '1', tid);
    let nName = bcFreshName('n', '1', tid);
    let emptyCol = String.new(0, 0);

    let lenInit = bcMakeMemberView(bcCloneAccessBase(target), "len" as usize, 3, line, col, fileId);
    let letN = bcMakeTypedLet(nName, bcMakeIsizeType(line, col, fileId), lenInit, line, col, fileId);
    let letI = bcMakeTypedLet(iName, bcMakeIsizeType(line, col, fileId), makeInt(0, line, col), line, col, fileId);

    let rhsElem = bcBuildRhsElem(st, rhs, false, iName, emptyCol, line, col, fileId);
    let loopBody = newNode(NodeKind.Block, line, col);
    loopBody.fileId = fileId;

    if (targetTag == BC_SYM_VIEW1) {
      let binOp = bcAssignOpToBinOp(assignOp);
      let storeVal = rhsElem;
      if (binOp != 0) {
        let getMem = makeMember(bcCloneAccessBase(target), "get" as usize, 3, line, col);
        getMem.fileId = fileId;
        let getCall = newNode(NodeKind.Call, line, col);
        getCall.fileId = fileId;
        getCall.left = getMem;
        appendChild(getCall, makeIdent(iName.data as usize, iName.len as i32, line, col));
        storeVal = bcMakeBin(binOp, getCall, rhsElem, line, col, fileId);
      }
      let setMem = makeMember(bcCloneAccessBase(target), "set" as usize, 3, line, col);
      setMem.fileId = fileId;
      let setCall = newNode(NodeKind.Call, line, col);
      setCall.fileId = fileId;
      setCall.left = setMem;
      appendChild(setCall, makeIdent(iName.data as usize, iName.len as i32, line, col));
      appendChild(setCall, storeVal);
      appendChild(loopBody, bcMakeExprStmt(setCall, line, col));
    } else {
      let dstData = bcMakeMemberView(bcCloneAccessBase(target), "data" as usize, 4, line, col, fileId);
      let dstElem = bcMakeIndex(
        dstData,
        makeIdent(iName.data as usize, iName.len as i32, line, col),
        line,
        col,
        fileId
      );
      let scalarOp = bcAssignOpToScalarOp(assignOp);
      let storeAssign = bcMakeAssign(scalarOp, dstElem, rhsElem, line, col, fileId);
      appendChild(loopBody, bcMakeExprStmt(storeAssign, line, col));
    }

    let incI = bcMakeAssign(
      TK_EQ,
      makeIdent(iName.data as usize, iName.len as i32, line, col),
      bcMakeBin(
        TK_PLUS,
        makeIdent(iName.data as usize, iName.len as i32, line, col),
        makeInt(1, line, col),
        line,
        col,
        fileId
      ),
      line,
      col,
      fileId
    );
    appendChild(loopBody, bcMakeExprStmt(incI, line, col));

    let wLoop = newNode(NodeKind.While, line, col);
    wLoop.fileId = fileId;
    wLoop.left = bcMakeBin(
      TK_LT,
      makeIdent(iName.data as usize, iName.len as i32, line, col),
      makeIdent(nName.data as usize, nName.len as i32, line, col),
      line,
      col,
      fileId
    );
    wLoop.right = loopBody;

    node.kind = NodeKind.Block;
    node.op = BLOCK_FLAG_UNSAFE if targetTag == BC_SYM_SLICE else 0;
    node.left = null;
    node.right = null;
    node.extra = null;
    node.firstChild = null;
    appendChild(node, letN);
    appendChild(node, letI);
    appendChild(node, wLoop);
    return;
  }

  // Fallback for untyped targets: leave scalar assign op so checker produces a clear error.
  node.op = bcAssignOpToScalarOp(assignOp);
}

function bcLowerNode(st: BcLowerState, node: AstNode?, depth: i32): void {
  if (node == null || depth > MAX_BC_DEPTH) return;
  let k = node.kind;
  if (
    k == NodeKind.Int ||
    k == NodeKind.Float ||
    k == NodeKind.Bool ||
    k == NodeKind.Str ||
    k == NodeKind.Ident ||
    k == NodeKind.Null ||
    k == NodeKind.Break ||
    k == NodeKind.Continue ||
    k == NodeKind.TypeNamed
  ) {
    return;
  }

  if (k == NodeKind.Fn) {
    let savedSyms = st.symHead;
    let ch = node.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Param) {
        let pTag = bcClassifyTypeNode(ch.typeNode);
        if (pTag != BC_SYM_UNKNOWN) {
          bcPushSym(st, ch.namePtr, ch.nameLen, pTag);
        }
      }
      ch = ch.next;
    }
    if (node.right != null) {
      bcLowerNode(st, node.right, depth + 1);
    }
    st.symHead = savedSyms;
    return;
  }

  if (k == NodeKind.Struct || k == NodeKind.Class || k == NodeKind.Trait || k == NodeKind.Impl) {
    let ch = node.firstChild;
    while (ch != null) {
      bcLowerNode(st, ch, depth + 1);
      ch = ch.next;
    }
    return;
  }

  if (k == NodeKind.Block) {
    let savedSyms = st.symHead;
    let ch = node.firstChild;
    while (ch != null) {
      bcLowerNode(st, ch, depth + 1);
      ch = ch.next;
    }
    st.symHead = savedSyms;
    return;
  }

  if (k == NodeKind.Let || k == NodeKind.GlobalLet) {
    let tyTag = bcClassifyTypeNode(node.typeNode);
    let initTag = BC_SYM_UNKNOWN if tyTag != BC_SYM_UNKNOWN else bcInferExprTag(st, node.right);
    if (node.right != null) {
      bcLowerNode(st, node.right, depth + 1);
    }
    let finalTag = tyTag if tyTag != BC_SYM_UNKNOWN else initTag;
    if (finalTag != BC_SYM_UNKNOWN) {
      bcPushSym(st, node.namePtr, node.nameLen, finalTag);
    }
    return;
  }

  if (k == NodeKind.SymBlock) {
    if (node.nameLen > 0) {
      bcPushSym(st, node.namePtr, node.nameLen, BC_SYM_SYMBLOCK);
    }
    return;
  }

  if (k == NodeKind.MatrixLit) {
    bcLowerMatrixLit(st, node, depth);
    return;
  }

  if (k == NodeKind.Prime) {
    bcLowerPrime(st, node, depth);
    return;
  }

  if (k == NodeKind.Binary && node.op == TK_BACKSLASH) {
    bcLowerBackslash(st, node, depth);
    return;
  }

  if (k == NodeKind.Assign && bcIsBroadcastAssignOp(node.op)) {
    bcLowerBroadcastAssign(st, node, depth);
    return;
  }

  if (k == NodeKind.ExprStmt) {
    let inner = node.left;
    if (inner != null && inner.kind == NodeKind.Assign && bcIsBroadcastAssignOp(inner.op)) {
      bcLowerBroadcastAssign(st, inner, depth);
      if (inner.kind == NodeKind.Block) {
        node.kind = NodeKind.Block;
        node.op = 0;
        node.left = null;
        node.right = null;
        node.extra = null;
        node.firstChild = inner.firstChild;
      }
      return;
    }
    if (inner != null) bcLowerNode(st, inner, depth + 1);
    return;
  }

  if (k == NodeKind.Return || k == NodeKind.Throw || k == NodeKind.Defer || k == NodeKind.Unary || k == NodeKind.Spread || k == NodeKind.Cast || k == NodeKind.Is) {
    if (node.left != null) bcLowerNode(st, node.left, depth + 1);
    return;
  }

  if (k == NodeKind.Binary || k == NodeKind.Assign || k == NodeKind.Index || k == NodeKind.Coalesce || k == NodeKind.Range) {
    if (node.left != null) bcLowerNode(st, node.left, depth + 1);
    if (node.right != null) bcLowerNode(st, node.right, depth + 1);
    return;
  }

  if (k == NodeKind.Member || k == NodeKind.OptMember) {
    if (node.left != null) {
      let isT = k == NodeKind.Member && node.nameLen == 1 && bcNameEq(node.namePtr, 1, "T" as usize, 1);
      let isH = k == NodeKind.Member && !isT && node.nameLen == 1 && bcNameEq(node.namePtr, 1, "H" as usize, 1);
      let baseTag = bcInferExprTag(st, node.left) if (isT || isH) else BC_SYM_UNKNOWN;
      bcLowerNode(st, node.left, depth + 1);
      if (baseTag == BC_SYM_MATRIX) {
        if (isT) {
          let gMem = makeMember(node.left, "_get_T" as usize, 6, node.line, node.col);
          gMem.fileId = node.fileId;
          node.kind = NodeKind.Call;
          node.op = 0;
          node.namePtr = 0;
          node.nameLen = 0;
          node.left = gMem;
          node.right = null;
          node.firstChild = null;
          return;
        }
        if (isH) {
          let gMem = makeMember(node.left, "_get_H" as usize, 6, node.line, node.col);
          gMem.fileId = node.fileId;
          node.kind = NodeKind.Call;
          node.op = 0;
          node.namePtr = 0;
          node.nameLen = 0;
          node.left = gMem;
          node.right = null;
          node.firstChild = null;
          return;
        }
      }
      if (isT && baseTag == BC_SYM_VIEW2) {
        let tMem = makeMember(node.left, "transpose" as usize, 9, node.line, node.col);
        tMem.fileId = node.fileId;
        node.kind = NodeKind.Call;
        node.op = 0;
        node.namePtr = 0;
        node.nameLen = 0;
        node.left = tMem;
        node.right = null;
        node.firstChild = null;
        return;
      }
    }
    return;
  }

  if (k == NodeKind.If || k == NodeKind.ComptimeIf || k == NodeKind.Ternary) {
    if (node.left != null) bcLowerNode(st, node.left, depth + 1);
    if (node.right != null) bcLowerNode(st, node.right, depth + 1);
    if (node.extra != null) bcLowerNode(st, node.extra, depth + 1);
    return;
  }

  if (k == NodeKind.While) {
    if (node.left != null) bcLowerNode(st, node.left, depth + 1);
    if (node.right != null) bcLowerNode(st, node.right, depth + 1);
    return;
  }

  if (k == NodeKind.For) {
    let savedSyms = st.symHead;
    if (node.extra != null) bcLowerNode(st, node.extra, depth + 1);
    if (node.left != null) bcLowerNode(st, node.left, depth + 1);
    if (node.right != null) bcLowerNode(st, node.right, depth + 1);
    if (node.firstChild != null) bcLowerNode(st, node.firstChild, depth + 1);
    st.symHead = savedSyms;
    return;
  }

  if (k == NodeKind.ForIn) {
    let savedSyms = st.symHead;
    if (node.left != null) bcLowerNode(st, node.left, depth + 1);
    if (node.right != null) bcLowerNode(st, node.right, depth + 1);
    st.symHead = savedSyms;
    return;
  }

  if (k == NodeKind.Call || k == NodeKind.NewExpr || k == NodeKind.ArrayLit || k == NodeKind.RecordLit || k == NodeKind.Program) {
    if (node.left != null && k == NodeKind.Call) {
      let calNode = node.left;
      if (calNode.kind == NodeKind.Member && calNode.left != null) {
        bcLowerNode(st, calNode.left, depth + 1);
      } else {
        bcLowerNode(st, calNode, depth + 1);
      }
    }
    let ch = node.firstChild;
    while (ch != null) {
      bcLowerNode(st, ch, depth + 1);
      ch = ch.next;
    }
    return;
  }

  if (k == NodeKind.Match) {
    if (node.left != null) bcLowerNode(st, node.left, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      bcLowerNode(st, ch, depth + 1);
      ch = ch.next;
    }
    return;
  }

  if (k == NodeKind.Try) {
    if (node.left != null) bcLowerNode(st, node.left, depth + 1);
    if (node.right != null) bcLowerNode(st, node.right, depth + 1);
    return;
  }

  if (k == NodeKind.Lambda) {
    let savedSyms = st.symHead;
    let ch = node.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Param) {
        let pTag = bcClassifyTypeNode(ch.typeNode);
        if (pTag != BC_SYM_UNKNOWN) {
          bcPushSym(st, ch.namePtr, ch.nameLen, pTag);
        }
      }
      ch = ch.next;
    }
    if (node.right != null) bcLowerNode(st, node.right, depth + 1);
    st.symHead = savedSyms;
    return;
  }
}

export function lowerBroadcastAndMatrix(prog: AstNode): void {
  if ((prog as usize) == 0) return;
  let mark = scratchMark();
  let fnCount = 0;
  let scan = prog.firstChild;
  while (scan != null) {
    if (scan.kind == NodeKind.Fn && scan.nameLen > 0) fnCount += 1;
    scan = scan.next;
  }
  let cap = fnCount if fnCount > 1 else 1;
  unsafe {
    let fnBuckets = scratchAlloc((BC_FN_BUCKETS as usize) * 4) as i32*;
    for (let i = 0; i < BC_FN_BUCKETS; i += 1) fnBuckets[i] = -1;
    let fnPtrs = scratchAlloc((cap as usize) * 8) as usize*;
    let fnLens = scratchAlloc((cap as usize) * 4) as i32*;
    let fnNext = scratchAlloc((cap as usize) * 4) as i32*;
    let idx = 0;
    scan = prog.firstChild;
    while (scan != null) {
      if (scan.kind == NodeKind.Fn && scan.nameLen > 0) {
        let b = bcHashBytes(scan.namePtr, scan.nameLen);
        fnPtrs[idx] = scan.namePtr;
        fnLens[idx] = scan.nameLen;
        fnNext[idx] = fnBuckets[b];
        fnBuckets[b] = idx;
        idx += 1;
      }
      scan = scan.next;
    }
    let st = BcLowerState {
      prog: prog,
      tempId: 0,
      symHead: null,
      fnBuckets: fnBuckets,
      fnPtrs: fnPtrs,
      fnLens: fnLens,
      fnNext: fnNext,
    };
    let ch = prog.firstChild;
    while (ch != null) {
      bcLowerNode(st, ch, 0);
      ch = ch.next;
    }
  }
  scratchReset(mark);
}
