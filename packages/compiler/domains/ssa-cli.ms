// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-End Pure-.ms Stochastic SSA CLI (`ms ssa <file.ms> [EntityName]`).
// Parses via loadEntryProgramGlr, extracts rule/rules + @rate(N), and runs std/sci/ssa.ms.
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
  NK_ANNOTATION,
  NK_ASSIGN,
  NK_BINARY,
  NK_ENTITY,
  NK_EXPR_STMT,
  NK_FLOAT,
  NK_IDENT,
  NK_INT,
  NK_PROP,
  NK_SYM_BLOCK,
} from "../stage0/ast";
import { elaborateProgram } from "../stage0/elaborate";
import { TK_EQ, TK_PLUS } from "../stage0/lexer";
import { Buf, bufByte, bufBytes, bufNew, bufStr } from "../src/buf";
import { loadEntryProgramGlr } from "../src/loader";
import { ssaAddReaction, ssaAddSpecies, ssaGetPop, ssaNew, ssaRun } from "../std/sci/ssa";

@unsafe
function findSpeciesIdx(names: ptr<usize>, lens: ptr<i32>, count: i32, p: usize, l: i32): i32 {
  for (let i: i32 = 0; i < count; i++) {
    if (sliceEq(names[i], lens[i], p, l)) return i;
  }
  return -1;
}

@unsafe
function collectTermIds(
  nodePtr: usize,
  names: ptr<usize>,
  lens: ptr<i32>,
  count: i32,
  outIds: ptr<i32>,
  outCnt: ptr<i32>
): void {
  if (nodePtr == 0) return;
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_BINARY && n.op == TK_PLUS) {
    collectTermIds(n.left, names, lens, count, outIds, outCnt);
    collectTermIds(n.right, names, lens, count, outIds, outCnt);
    return;
  }
  if (n.kind == NK_IDENT && outCnt[0] < 2) {
    let idx: i32 = findSpeciesIdx(names, lens, count, n.namePtr, n.nameLen);
    if (idx >= 0) {
      outIds[outCnt[0]] = idx;
      outCnt[0] = outCnt[0] + 1;
    }
  }
}

@unsafe
function getRateAnn(annList: usize): f64 {
  let c: usize = annList;
  while (c != 0) {
    let a: AstNode = changetype<AstNode>(c);
    if (a.kind == NK_ANNOTATION && (sliceEq(a.namePtr, a.nameLen, "rate" as usize, 4) || sliceEq(a.namePtr, a.nameLen, "reaction" as usize, 8))) {
      if (a.intVal > 0) return a.intVal as f64;
    }
    c = a.next;
  }
  return 1.0;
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
    host_eprint("Usage: ms ssa <file.ms> [EntityName]\n" as usize, 35);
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
    host_eprint("ssa-cli: entity not found\n" as usize, 26);
    return 1;
  }

  let ssa: usize = ssaNew(64, 64, 12345);
  let names: ptr<usize> = alloc(64 * 8) as ptr<usize>;
  let lens: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let spCount: i32 = 0;

  let ch: usize = changetype<AstNode>(targetEnt).firstChild;
  while (ch != 0) {
    let mem: AstNode = changetype<AstNode>(ch);
    if (mem.kind == NK_PROP && spCount < 64) {
      let pop: i32 = 0;
      if (mem.right != 0) {
        let rv: AstNode = changetype<AstNode>(mem.right);
        if (rv.kind == NK_INT) pop = rv.intVal;
        else if (rv.kind == NK_FLOAT) pop = rv.floatVal as i32;
      }
      names[spCount] = mem.namePtr;
      lens[spCount] = mem.nameLen;
      ssaAddSpecies(ssa, pop);
      spCount += 1;
    }
    ch = mem.next;
  }

  let rIds: ptr<i32> = alloc(8) as ptr<i32>;
  let pIds: ptr<i32> = alloc(8) as ptr<i32>;
  let cntBox: ptr<i32> = alloc(4) as ptr<i32>;

  ch = changetype<AstNode>(targetEnt).firstChild;
  while (ch != 0) {
    let mem: AstNode = changetype<AstNode>(ch);
    if (mem.kind == NK_SYM_BLOCK && (sliceEq(mem.namePtr, mem.nameLen, "rule" as usize, 4) || sliceEq(mem.namePtr, mem.nameLen, "rules" as usize, 5))) {
      let rate: f64 = getRateAnn(mem.extra);
      let ex: usize = mem.firstChild;
      while (ex != 0) {
        let en: AstNode = changetype<AstNode>(ex);
        let exprPtr: usize = (en.kind == NK_EXPR_STMT && en.left != 0) ? en.left : ex;
        let asn: AstNode = changetype<AstNode>(exprPtr);
        if (asn.kind == NK_ASSIGN && asn.op == TK_EQ) {
          rIds[0] = -1; rIds[1] = -1; cntBox[0] = 0;
          collectTermIds(asn.left, names, lens, spCount, rIds, cntBox);
          pIds[0] = -1; pIds[1] = -1; cntBox[0] = 0;
          collectTermIds(asn.right, names, lens, spCount, pIds, cntBox);
          ssaAddReaction(ssa, rate, rIds[0], rIds[1], pIds[0], pIds[1]);
        }
        ex = en.next;
      }
    }
    ch = mem.next;
  }

  let steps: i32 = ssaRun(ssa, 1.0, 1000);
  let out: usize = bufNew(256);
  bufStr(out, "{\"steps\":");
  bufInt(out, steps);
  for (let k: i32 = 0; k < spCount; k++) {
    bufStr(out, ",\"");
    bufBytes(out, names[k], lens[k]);
    bufStr(out, "\":");
    bufInt(out, ssaGetPop(ssa, k));
  }
  bufStr(out, "}\n");
  let ob: Buf = changetype<Buf>(out);
  host_print(ob.data, ob.len);
  return 0;
}
