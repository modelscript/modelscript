// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-End Pure-.ms Synchronous / HDL Cycle Simulator CLI (`ms hdl <file.ms> [EntityName]`).
// Parses via loadEntryProgramGlr, evaluates process/always blocks across clock cycles, & prints JSON.
import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_print,
  sliceEq,
} from "../stage0/arena";
import {
  AstNode,
  NK_ASSIGN,
  NK_BINARY,
  NK_CALL,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_IDENT,
  NK_INT,
  NK_PROP,
  NK_SYM_BLOCK,
  NK_UNARY,
} from "../stage0/ast";
import { elaborateProgram } from "../stage0/elaborate";
import { TK_EQ, TK_MINUS, TK_PLUS, TK_STAR } from "../stage0/lexer";
import { Buf, bufByte, bufBytes, bufNew, bufStr } from "../src/buf";
import { loadEntryProgramGlr } from "../src/loader";

@unsafe
function findSigIdx(names: ptr<usize>, lens: ptr<i32>, count: i32, p: usize, l: i32): i32 {
  for (let i: i32 = 0; i < count; i++) {
    if (sliceEq(names[i], lens[i], p, l)) return i;
  }
  return -1;
}

@unsafe
function evalHdlExpr(
  nodePtr: usize,
  names: ptr<usize>,
  lens: ptr<i32>,
  count: i32,
  curVals: ptr<i32>,
  prevVals: ptr<i32>
): i32 {
  if (nodePtr == 0) return 0;
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_INT) return n.intVal;
  if (n.kind == NK_FLOAT) return n.floatVal as i32;
  if (n.kind == NK_IDENT) {
    let idx: i32 = findSigIdx(names, lens, count, n.namePtr, n.nameLen);
    return idx >= 0 ? curVals[idx] : 0;
  }
  if (n.kind == NK_CALL && n.left != 0 && n.firstChild != 0) {
    let cal: AstNode = changetype<AstNode>(n.left);
    if (sliceEq(cal.namePtr, cal.nameLen, "pre" as usize, 3)) {
      let arg: AstNode = changetype<AstNode>(n.firstChild);
      if (arg.kind == NK_IDENT) {
        let idx: i32 = findSigIdx(names, lens, count, arg.namePtr, arg.nameLen);
        return idx >= 0 ? prevVals[idx] : 0;
      }
    }
  }
  if (n.kind == NK_UNARY && n.op == TK_MINUS) {
    return -evalHdlExpr(n.left, names, lens, count, curVals, prevVals);
  }
  if (n.kind == NK_BINARY) {
    let l: i32 = evalHdlExpr(n.left, names, lens, count, curVals, prevVals);
    let r: i32 = evalHdlExpr(n.right, names, lens, count, curVals, prevVals);
    if (n.op == TK_PLUS) return l + r;
    if (n.op == TK_MINUS) return l - r;
    if (n.op == TK_STAR) return l * r;
  }
  return 0;
}

@unsafe
function bufInt(b: usize, v: i32): void {
  let tmp: ptr<u8> = alloc(16) as ptr<u8>;
  let len: i32 = 0;
  let x: i32 = v < 0 ? -v : v;
  if (v < 0) bufByte(b, 45);
  if (x == 0) { tmp[0] = 48; len = 1; }
  else {
    while (x > 0) { tmp[len] = (48 + (x % 10)) as u8; x /= 10; len += 1; }
    for (let k: i32 = 0; k < len / 2; k++) {
      let t: u8 = tmp[k]; tmp[k] = tmp[len - 1 - k]; tmp[len - 1 - k] = t;
    }
  }
  bufBytes(b, tmp as usize, len);
}

@unsafe
export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) {
    host_eprint("Usage: ms hdl <file.ms> [EntityName]\n" as usize, 35);
    return 1;
  }
  let inBuf: usize = alloc(512);
  let inLen: i32 = host_arg_get(0, inBuf, 512);
  let entBuf: usize = alloc(128);
  let entLen: i32 = argc >= 2 ? host_arg_get(1, entBuf, 128) : 0;

  let progPtr: usize = loadEntryProgramGlr(inBuf, inLen);
  if (progPtr == 0) return 1;
  elaborateProgram(progPtr);

  let targetEnt: usize = 0;
  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_ENTITY && (entLen == 0 || sliceEq(d.namePtr, d.nameLen, entBuf, entLen))) {
      targetEnt = cur;
      if (entLen > 0) break;
    }
    cur = d.next;
  }
  if (targetEnt == 0) {
    host_eprint("hdl-cli: entity not found\n" as usize, 26);
    return 1;
  }

  let names: ptr<usize> = alloc(64 * 8) as ptr<usize>;
  let lens: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let curVals: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let prevVals: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let sigCount: i32 = 0;

  let ch: usize = changetype<AstNode>(targetEnt).firstChild;
  while (ch != 0) {
    let mem: AstNode = changetype<AstNode>(ch);
    if (mem.kind == NK_PROP && sigCount < 64) {
      let iv: i32 = 0;
      if (mem.right != 0) {
        let rv: AstNode = changetype<AstNode>(mem.right);
        if (rv.kind == NK_INT) iv = rv.intVal;
        else if (rv.kind == NK_FLOAT) iv = rv.floatVal as i32;
      }
      names[sigCount] = mem.namePtr;
      lens[sigCount] = mem.nameLen;
      curVals[sigCount] = iv;
      prevVals[sigCount] = iv;
      sigCount += 1;
    }
    ch = mem.next;
  }

  for (let cyc: i32 = 0; cyc < 5; cyc++) {
    for (let k: i32 = 0; k < sigCount; k++) prevVals[k] = curVals[k];
    ch = changetype<AstNode>(targetEnt).firstChild;
    while (ch != 0) {
      let mem: AstNode = changetype<AstNode>(ch);
      if (mem.kind == NK_SYM_BLOCK && (sliceEq(mem.namePtr, mem.nameLen, "process" as usize, 7) || sliceEq(mem.namePtr, mem.nameLen, "always" as usize, 6))) {
        let ex: usize = mem.firstChild;
        while (ex != 0) {
          let en: AstNode = changetype<AstNode>(ex);
          let exprPtr: usize = (en.kind == NK_EXPR_STMT && en.left != 0) ? en.left : ex;
          let asn: AstNode = changetype<AstNode>(exprPtr);
          if (asn.kind == NK_ASSIGN && asn.op == TK_EQ && asn.left != 0) {
            let lhs: AstNode = changetype<AstNode>(asn.left);
            if (lhs.kind == NK_IDENT) {
              let idx: i32 = findSigIdx(names, lens, sigCount, lhs.namePtr, lhs.nameLen);
              if (idx >= 0) curVals[idx] = evalHdlExpr(asn.right, names, lens, sigCount, curVals, prevVals);
            }
          }
          ex = en.next;
        }
      }
      ch = mem.next;
    }
  }

  let out: usize = bufNew(256);
  bufStr(out, "{\"cycles\":5");
  for (let k: i32 = 0; k < sigCount; k++) {
    bufStr(out, ",\"");
    bufBytes(out, names[k], lens[k]);
    bufStr(out, "\":");
    bufInt(out, curVals[k]);
  }
  bufStr(out, "}\n");
  let ob: Buf = changetype<Buf>(out);
  host_print(ob.data, ob.len);
  return 0;
}
