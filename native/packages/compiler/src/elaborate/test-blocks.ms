// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 13D: Lower first-class `test "name" { ... }` blocks into exported
// `test_<sanitized_name>(): i32` functions with automatic `throws` catching.
// Stage-0 safe: zero generics, no `Class*` pointer arrays, strict `unsafe`.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { diagFilePathForId } from "../diag";
import {
  AstNode,
  BLOCK_FLAG_UNSAFE,
  DECL_FLAG_DECLARE,
  DECL_FLAG_EXPORT,
  NodeKind,
  appendChild,
  makeIdent,
  makeInt,
  makeLet,
  makeParam,
  makeType,
  newNode,
} from "../ir/ast";
import { TK_EQ, TK_LTE } from "../parse/tokens";

// Name registry to prevent collisions with existing `test_*` functions or
// distinct test descriptions that sanitize to the same identifier.
class TestNameEntry {
  ptr: usize;
  len: i32;
  next: TestNameEntry?;
}

function nameExists(head: TestNameEntry?, ptr: usize, len: i32): bool {
  let cur = head;
  while (cur != null) {
    if (cur.len == len && bytesSliceEqual(cur.ptr, len, ptr, len)) return true;
    cur = cur.next;
  }
  return false;
}

function recordName(head: TestNameEntry?, ptr: usize, len: i32): TestNameEntry {
  let entry = TestNameEntry { ptr: ptr, len: len, next: head };
  return entry;
}

function isTestBlockNode(node: AstNode): bool {
  if (node.kind != NodeKind.SymBlock) return false;
  if (node.extLen != 4) return false;
  return bytesSliceEqual(node.extPtr, 4, "test" as usize, 4);
}

function writeDecimalI32(dst: u8*, val: i32): i32 {
  if (val == 0) {
    unsafe { dst[0] = 48u8; }
    return 1;
  }
  let pos = 0;
  let v = val;
  if (v < 0) {
    unsafe { dst[pos] = 45u8; }
    pos += 1;
    v = 0 - v;
  }
  unsafe {
    let tmp = alloc(16) as u8*;
    let n = 0;
    while (v > 0 && n < 15) {
      let d = v % 10;
      tmp[n] = (48 + d) as u8;
      n += 1;
      v = v / 10;
    }
    let i = n - 1;
    while (i >= 0) {
      dst[pos] = tmp[i];
      pos += 1;
      i -= 1;
    }
  }
  return pos;
}

function sanitizeBaseName(raw: String): String {
  let cap = (raw.len as i32) + 16;
  if (cap < 32) cap = 32;
  let bufAddr = alloc(cap as usize);
  let p = 0;
  unsafe {
    let buf = bufAddr as u8*;
    // Prefix: "test_"
    buf[0] = 116u8; // 't'
    buf[1] = 101u8; // 'e'
    buf[2] = 115u8; // 's'
    buf[3] = 116u8; // 't'
    buf[4] = 95u8;  // '_'
    p = 5;

    let wroteAny = false;
    let pendingUnderscore = false;
    let rawLen = raw.len as i32;
    for (let i = 0; i < rawLen; i++) {
      let c = raw.data[i] as i32;
      if (c >= 65 && c <= 90) c = c + 32; // A..Z -> a..z
      let isAlphaNum = (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
      if (isAlphaNum) {
        if (pendingUnderscore && wroteAny) {
          buf[p] = 95u8;
          p += 1;
        }
        buf[p] = c as u8;
        p += 1;
        wroteAny = true;
        pendingUnderscore = false;
      } else {
        if (wroteAny) pendingUnderscore = true;
      }
    }

    if (!wroteAny) {
      let fallback = "unnamed" as u8*;
      copyBytes(bufAddr + (p as usize), fallback as usize, 7);
      p += 7;
    }
    buf[p] = 0u8;
  }
  return String.new(bufAddr, p as isize);
}

function makeUniqueTestName(base: String, usedHead: TestNameEntry?): String {
  let baseLen = base.len as i32;
  if (!nameExists(usedHead, base.data as usize, baseLen)) return base;
  let suffix = 2;
  while (suffix < 100000) {
    let numAddr = alloc(16);
    let numLen = 0;
    unsafe { numLen = writeDecimalI32(numAddr as u8*, suffix); }
    let total = baseLen + 1 + numLen;
    let bufAddr = alloc((total + 1) as usize);
    copyBytes(bufAddr, base.data as usize, baseLen as usize);
    unsafe { (bufAddr as u8*)[baseLen] = 95u8; }
    copyBytes(bufAddr + ((baseLen + 1) as usize), numAddr, numLen as usize);
    unsafe { (bufAddr as u8*)[total] = 0u8; }
    if (!nameExists(usedHead, bufAddr, total)) {
      return String.new(bufAddr, total as isize);
    }
    suffix += 1;
  }
  return base;
}

function buildFailMessage(fileId: i32, line: i32, rawName: String): String {
  let filePath = diagFilePathForId(fileId);
  let hasFile = filePath.len > 0;
  let fPtr = filePath.data as usize if hasFile else ("<unknown>" as usize);
  let fLen = (filePath.len as i32) if hasFile else 9;
  let lineAddr = alloc(16);
  let lineLen = 0;
  unsafe { lineLen = writeDecimalI32(lineAddr as u8*, line); }
  let nLen = rawName.len as i32;

  // Format: "<file>:<line>: test \"<name>\" failed: uncaught throw\n"
  let mid1 = ": test \"" as usize;
  let mid1Len = 8;
  let mid2 = "\" failed: uncaught throw\n" as usize;
  let mid2Len = 25;

  let total = fLen + 1 + lineLen + mid1Len + nLen + mid2Len;
  let bufAddr = alloc((total + 1) as usize);
  let p = 0;
  copyBytes(bufAddr + (p as usize), fPtr, fLen as usize);
  p += fLen;
  unsafe { (bufAddr as u8*)[p] = 58u8; } // ':'
  p += 1;
  copyBytes(bufAddr + (p as usize), lineAddr, lineLen as usize);
  p += lineLen;
  copyBytes(bufAddr + (p as usize), mid1, mid1Len as usize);
  p += mid1Len;
  if (nLen > 0) {
    copyBytes(bufAddr + (p as usize), rawName.data as usize, nLen as usize);
    p += nLen;
  }
  copyBytes(bufAddr + (p as usize), mid2, mid2Len as usize);
  p += mid2Len;
  unsafe { (bufAddr as u8*)[p] = 0u8; }
  return String.new(bufAddr, p as isize);
}

// Rewrites bare `return;` statements inside a test body to `return 0;`,
// preserving explicit `return <expr>;` and skipping nested function/lambda bodies.
function rewriteBareReturns(node: AstNode?): void {
  if (node == null) return;
  let k = node.kind;
  if (
    k == NodeKind.Fn ||
    k == NodeKind.MacroFn ||
    k == NodeKind.Lambda ||
    k == NodeKind.Struct ||
    k == NodeKind.Class ||
    k == NodeKind.Trait ||
    k == NodeKind.Impl ||
    k == NodeKind.Enum
  ) {
    return;
  }
  if (k == NodeKind.Return && node.left == null) {
    node.left = makeInt(0, node.line, node.col);
    return;
  }
  rewriteBareReturns(node.left);
  rewriteBareReturns(node.right);
  rewriteBareReturns(node.extra);
  let ch = node.firstChild;
  while (ch != null) {
    rewriteBareReturns(ch);
    ch = ch.next;
  }
}

function makeStrLit(msg: String, line: i32, col: i32): AstNode {
  let sn = newNode(NodeKind.Str, line, col);
  sn.namePtr = msg.data as usize;
  sn.nameLen = msg.len as i32;
  return sn;
}

function makeCastExpr(expr: AstNode, tyName: usize, tyLen: i32, line: i32, col: i32): AstNode {
  let cn = newNode(NodeKind.Cast, line, col);
  cn.left = expr;
  cn.typeNode = makeType(tyName, tyLen, line, col);
  return cn;
}

function makePtrType(baseName: usize, baseLen: i32, line: i32, col: i32): AstNode {
  let pt = newNode(NodeKind.TypeNamed, line, col);
  pt.namePtr = "ptr" as usize;
  pt.nameLen = 3;
  pt.firstChild = makeType(baseName, baseLen, line, col);
  return pt;
}

function makeIndexAssign(base: AstNode, idxVal: i32, rhs: AstNode, line: i32, col: i32): AstNode {
  let ix = newNode(NodeKind.Index, line, col);
  ix.left = base;
  ix.right = makeInt(idxVal, line, col);
  let asgn = newNode(NodeKind.Assign, line, col);
  asgn.op = TK_EQ;
  asgn.left = ix;
  asgn.right = rhs;
  let es = newNode(NodeKind.ExprStmt, line, col);
  es.left = asgn;
  return es;
}

function makeFdWriteDeclare(line: i32, col: i32): AstNode {
  let fnNode = newNode(NodeKind.Fn, line, col);
  fnNode.namePtr = "__ms_test_fd_write" as usize;
  fnNode.nameLen = 18;
  fnNode.op = DECL_FLAG_DECLARE;
  fnNode.extPtr = "fd_write" as usize;
  fnNode.extLen = 8;

  let extAnn = newNode(NodeKind.Annotation, line, col);
  extAnn.namePtr = "external" as usize;
  extAnn.nameLen = 8;
  extAnn.extPtr = "wasi_snapshot_preview1" as usize;
  extAnn.extLen = 22;

  let allocAnn = newNode(NodeKind.Annotation, line, col);
  allocAnn.namePtr = "alloc" as usize;
  allocAnn.nameLen = 5;
  appendChild(allocAnn, makeIdent("NoRetain" as usize, 8, line, col));
  extAnn.next = allocAnn;
  fnNode.typeNode = extAnn;

  appendChild(fnNode, makeParam("fd" as usize, 2, makeType("i32" as usize, 3, line, col), line, col));
  appendChild(fnNode, makeParam("iovs" as usize, 4, makeType("usize" as usize, 5, line, col), line, col));
  appendChild(fnNode, makeParam("iovsLen" as usize, 7, makeType("i32" as usize, 3, line, col), line, col));
  appendChild(fnNode, makeParam("nwritten" as usize, 8, makeType("usize" as usize, 5, line, col), line, col));
  fnNode.extra = makeType("i32" as usize, 3, line, col);
  return fnNode;
}

function makeEprintHelper(line: i32, col: i32): AstNode {
  let fnNode = newNode(NodeKind.Fn, line, col);
  fnNode.namePtr = "__ms_test_eprint" as usize;
  fnNode.nameLen = 16;
  fnNode.extra = makeType("void" as usize, 4, line, col);
  appendChild(fnNode, makeParam("ptr" as usize, 3, makeType("usize" as usize, 5, line, col), line, col));
  appendChild(fnNode, makeParam("len" as usize, 3, makeType("i32" as usize, 3, line, col), line, col));

  let body = newNode(NodeKind.Block, line, col);

  // if (len <= 0) return;
  let cond = newNode(NodeKind.Binary, line, col);
  cond.op = TK_LTE;
  cond.left = makeIdent("len" as usize, 3, line, col);
  cond.right = makeInt(0, line, col);
  let ifNode = newNode(NodeKind.If, line, col);
  ifNode.left = cond;
  ifNode.right = newNode(NodeKind.Return, line, col);
  appendChild(body, ifNode);

  // unsafe { let iov = 16 as i32*; iov[0] = ptr as i32; iov[1] = len; let _ = __ms_test_fd_write(2, 16 as usize, 1, 24 as usize); }
  let uBlk = newNode(NodeKind.Block, line, col);
  uBlk.op = BLOCK_FLAG_UNSAFE;

  let iovCast = newNode(NodeKind.Cast, line, col);
  iovCast.left = makeInt(16, line, col);
  iovCast.typeNode = makePtrType("i32" as usize, 3, line, col);
  let iovLet = makeLet("iov" as usize, 3, iovCast, line, col);
  iovLet.typeNode = makePtrType("i32" as usize, 3, line, col);
  appendChild(uBlk, iovLet);

  appendChild(
    uBlk,
    makeIndexAssign(
      makeIdent("iov" as usize, 3, line, col),
      0,
      makeCastExpr(makeIdent("ptr" as usize, 3, line, col), "i32" as usize, 3, line, col),
      line,
      col
    )
  );
  appendChild(
    uBlk,
    makeIndexAssign(
      makeIdent("iov" as usize, 3, line, col),
      1,
      makeIdent("len" as usize, 3, line, col),
      line,
      col
    )
  );

  let call = newNode(NodeKind.Call, line, col);
  call.left = makeIdent("__ms_test_fd_write" as usize, 18, line, col);
  appendChild(call, makeInt(2, line, col));
  appendChild(call, makeCastExpr(makeInt(16, line, col), "usize" as usize, 5, line, col));
  appendChild(call, makeInt(1, line, col));
  appendChild(call, makeCastExpr(makeInt(24, line, col), "usize" as usize, 5, line, col));
  appendChild(uBlk, makeLet("_" as usize, 1, call, line, col));

  appendChild(body, uBlk);
  fnNode.right = body;
  return fnNode;
}

function makeEprintCallStmt(msg: String, line: i32, col: i32): AstNode {
  let call = newNode(NodeKind.Call, line, col);
  call.left = makeIdent("__ms_test_eprint" as usize, 16, line, col);
  appendChild(call, makeCastExpr(makeStrLit(msg, line, col), "usize" as usize, 5, line, col));
  appendChild(call, makeInt(msg.len as i32, line, col));
  let es = newNode(NodeKind.ExprStmt, line, col);
  es.left = call;
  return es;
}

function extractTestBody(node: AstNode): AstNode {
  let fc = node.firstChild;
  if (fc != null && fc.kind == NodeKind.Block && fc.next == null) {
    node.firstChild = null;
    return fc;
  }
  let blk = newNode(NodeKind.Block, node.line, node.col);
  blk.firstChild = fc;
  node.firstChild = null;
  return blk;
}

// Lowers every top-level `test "name" { ... }` block (`NodeKind.SymBlock` with
// `ext == "test"`) into `export function test_<sanitized_name>(): i32` wrapped
// in a `try { ... } catch { __ms_test_eprint(...); return 1; }` handler.
export function elaborateTestBlocks(prog: AstNode): void {
  let usedNames: TestNameEntry? = null;
  let hasTestBlocks = false;
  let hasFdWriteHelper = false;
  let hasEprintHelper = false;
  let helperLine = 1;
  let helperCol = 1;

  // First pass: collect existing function names to avoid collisions.
  let scan = prog.firstChild;
  while (scan != null) {
    if (scan.kind == NodeKind.Fn && scan.nameLen > 0) {
      usedNames = recordName(usedNames, scan.namePtr, scan.nameLen);
      if (scan.nameLen == 18 && bytesSliceEqual(scan.namePtr, 18, "__ms_test_fd_write" as usize, 18)) {
        hasFdWriteHelper = true;
      } else if (scan.nameLen == 16 && bytesSliceEqual(scan.namePtr, 16, "__ms_test_eprint" as usize, 16)) {
        hasEprintHelper = true;
      }
    } else if (isTestBlockNode(scan)) {
      if (!hasTestBlocks) {
        helperLine = scan.line;
        helperCol = scan.col;
      }
      hasTestBlocks = true;
    }
    scan = scan.next;
  }

  if (!hasTestBlocks) return;

  // Inject stderr diagnostic helpers once per module that defines `test "..." { ... }`.
  if (!hasFdWriteHelper) appendChild(prog, makeFdWriteDeclare(helperLine, helperCol));
  if (!hasEprintHelper) appendChild(prog, makeEprintHelper(helperLine, helperCol));

  // Second pass: lower each test block in-place into `export function test_<sanitized>(): i32`.
  let cur = prog.firstChild;
  while (cur != null) {
    if (isTestBlockNode(cur)) {
      let line = cur.line;
      let col = cur.col;
      let fileId = cur.fileId;
      let rawName = cur.nameView();
      let baseName = sanitizeBaseName(rawName);
      let fnName = makeUniqueTestName(baseName, usedNames);
      usedNames = recordName(usedNames, fnName.data as usize, fnName.len as i32);

      let userBody = extractTestBody(cur);
      rewriteBareReturns(userBody);

      let failMsg = buildFailMessage(fileId, line, rawName);
      let catchBlk = newNode(NodeKind.Block, line, col);
      appendChild(catchBlk, makeEprintCallStmt(failMsg, line, col));
      let retFail = newNode(NodeKind.Return, line, col);
      retFail.left = makeInt(1, line, col);
      appendChild(catchBlk, retFail);

      let tryNode = newNode(NodeKind.Try, line, col);
      tryNode.op = 3; // block `try { ... } catch { ... }`
      tryNode.left = userBody;
      tryNode.right = catchBlk;
      tryNode.namePtr = 0;
      tryNode.nameLen = 0;

      let fnBody = newNode(NodeKind.Block, line, col);
      appendChild(fnBody, tryNode);
      let retOk = newNode(NodeKind.Return, line, col);
      retOk.left = makeInt(0, line, col);
      appendChild(fnBody, retOk);

      // Rewrite node in-place preserving `cur.next` and `cur.fileId`.
      let savedNext = cur.next;
      cur.kind = NodeKind.Fn;
      cur.op = DECL_FLAG_EXPORT;
      cur.intVal = 0;
      cur.intVal64 = 0 as i64;
      cur.namePtr = fnName.data as usize;
      cur.nameLen = fnName.len as i32;
      cur.extPtr = 0;
      cur.extLen = 0;
      cur.typeNode = null;
      cur.left = null;
      cur.right = fnBody;
      cur.extra = makeType("i32" as usize, 3, line, col);
      cur.firstChild = null;
      cur.throwsType = null;
      cur.next = savedNext;
    }
    cur = cur.next;
  }
}
