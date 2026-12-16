// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-End Pure-.ms Optimization CLI (`ms opt <file.ms> [EntityName]`).
// Parses via loadEntryProgramGlr, extracts @minimize/@maximize + @subject_to/constraint,
// and solves LP via std/math/simplex.ms, printing JSON solution.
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
  NK_BINARY,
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
import { TK_EQEQ, TK_GTE, TK_LTE, TK_MINUS, TK_PLUS, TK_STAR } from "../stage0/lexer";
import { Buf, bufByte, bufBytes, bufNew, bufStr } from "../src/buf";
import { loadEntryProgramGlr } from "../src/loader";
import { simplexNew, simplexSetConstraint, simplexSetObjective, simplexSolve } from "../std/math/simplex";

@unsafe
function findVarIdx(names: ptr<usize>, lens: ptr<i32>, count: i32, p: usize, l: i32): i32 {
  for (let i: i32 = 0; i < count; i++) {
    if (sliceEq(names[i], lens[i], p, l)) return i;
  }
  return -1;
}

@unsafe
function extractLinear(
  nodePtr: usize,
  names: ptr<usize>,
  lens: ptr<i32>,
  varCount: i32,
  coeffs: ptr<f64>,
  rhsPtr: ptr<f64>,
  scale: f64
): void {
  if (nodePtr == 0) return;
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_INT) { rhsPtr[0] = rhsPtr[0] - scale * (n.intVal as f64); return; }
  if (n.kind == NK_FLOAT) { rhsPtr[0] = rhsPtr[0] - scale * n.floatVal; return; }
  if (n.kind == NK_IDENT) {
    let idx: i32 = findVarIdx(names, lens, varCount, n.namePtr, n.nameLen);
    if (idx >= 0) coeffs[idx] = coeffs[idx] + scale;
    return;
  }
  if (n.kind == NK_UNARY && n.op == TK_MINUS) {
    extractLinear(n.left, names, lens, varCount, coeffs, rhsPtr, -scale);
    return;
  }
  if (n.kind == NK_BINARY) {
    if (n.op == TK_PLUS) {
      extractLinear(n.left, names, lens, varCount, coeffs, rhsPtr, scale);
      extractLinear(n.right, names, lens, varCount, coeffs, rhsPtr, scale);
      return;
    }
    if (n.op == TK_MINUS) {
      extractLinear(n.left, names, lens, varCount, coeffs, rhsPtr, scale);
      extractLinear(n.right, names, lens, varCount, coeffs, rhsPtr, -scale);
      return;
    }
    if (n.op == TK_STAR && n.left != 0 && n.right != 0) {
      let ln: AstNode = changetype<AstNode>(n.left);
      let rn: AstNode = changetype<AstNode>(n.right);
      if (ln.kind == NK_INT) { extractLinear(n.right, names, lens, varCount, coeffs, rhsPtr, scale * (ln.intVal as f64)); return; }
      if (ln.kind == NK_FLOAT) { extractLinear(n.right, names, lens, varCount, coeffs, rhsPtr, scale * ln.floatVal); return; }
      if (rn.kind == NK_INT) { extractLinear(n.left, names, lens, varCount, coeffs, rhsPtr, scale * (rn.intVal as f64)); return; }
      if (rn.kind == NK_FLOAT) { extractLinear(n.left, names, lens, varCount, coeffs, rhsPtr, scale * rn.floatVal); return; }
    }
  }
}

@unsafe
function hasSymAnn(annList: usize, litPtr: usize, litLen: i32): bool {
  let c: usize = annList;
  while (c != 0) {
    let a: AstNode = changetype<AstNode>(c);
    if (a.kind == NK_ANNOTATION && sliceEq(a.namePtr, a.nameLen, litPtr, litLen)) return true;
    c = a.next;
  }
  return false;
}

@unsafe
function bufF64(b: usize, v: f64): void {
  let neg: bool = v < 0.0;
  let av: f64 = neg ? -v : v;
  if (neg) bufByte(b, 45);
  let iv: i32 = av as i32;
  let frac: i32 = ((av - (iv as f64)) * 10000.0 + 0.5) as i32;
  if (frac >= 10000) { iv += 1; frac -= 10000; }
  // print integer part
  let tmp: ptr<u8> = alloc(32) as ptr<u8>;
  let len: i32 = 0;
  if (iv == 0) { tmp[0] = 48; len = 1; }
  else {
    let x: i32 = iv;
    while (x > 0) { tmp[len] = (48 + (x % 10)) as u8; x /= 10; len += 1; }
    for (let k: i32 = 0; k < len / 2; k++) {
      let t: u8 = tmp[k]; tmp[k] = tmp[len - 1 - k]; tmp[len - 1 - k] = t;
    }
  }
  bufBytes(b, tmp as usize, len);
  bufByte(b, 46);
  bufByte(b, (48 + ((frac / 1000) % 10)) as u8);
  bufByte(b, (48 + ((frac / 100) % 10)) as u8);
  bufByte(b, (48 + ((frac / 10) % 10)) as u8);
  bufByte(b, (48 + (frac % 10)) as u8);
}

@unsafe
export fn main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) {
    host_eprint("Usage: ms opt <file.ms> [EntityName]\n" as usize, 35);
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
    if (d.kind == NK_ENTITY) {
      if (entLen == 0 || sliceEq(d.namePtr, d.nameLen, entBuf, entLen)) {
        targetEnt = cur;
        if (entLen > 0) break;
      }
    }
    cur = d.next;
  }
  if (targetEnt == 0) {
    host_eprint("optim-cli: entity not found\n" as usize, 28);
    return 1;
  }

  let names: ptr<usize> = alloc(64 * 8) as ptr<usize>;
  let lens: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let varCount: i32 = 0;
  let conCount: i32 = 0;
  let ch: usize = changetype<AstNode>(targetEnt).firstChild;
  while (ch != 0) {
    let mem: AstNode = changetype<AstNode>(ch);
    if (mem.kind == NK_PROP && varCount < 64) {
      names[varCount] = mem.namePtr;
      lens[varCount] = mem.nameLen;
      varCount += 1;
    } else if (mem.kind == NK_SYM_BLOCK) {
      let isCon: bool = hasSymAnn(mem.extra, "subject_to" as usize, 10) || sliceEq(mem.namePtr, mem.nameLen, "constraint" as usize, 10);
      if (isCon) {
        let ex: usize = mem.firstChild;
        while (ex != 0) { conCount += 1; ex = changetype<AstNode>(ex).next; }
      }
    }
    ch = mem.next;
  }
  if (varCount == 0 || conCount == 0) {
    host_eprint("optim-cli: missing decision variables or constraints\n" as usize, 53);
    return 1;
  }

  let lp: usize = simplexNew(conCount, varCount);
  let cVec: ptr<f64> = alloc(varCount * 8) as ptr<f64>;
  let aRow: ptr<f64> = alloc(varCount * 8) as ptr<f64>;
  let rhsBox: ptr<f64> = alloc(8) as ptr<f64>;
  let rowIdx: i32 = 0;
  ch = changetype<AstNode>(targetEnt).firstChild;
  while (ch != 0) {
    let mem: AstNode = changetype<AstNode>(ch);
    if (mem.kind == NK_SYM_BLOCK) {
      let isMin: bool = hasSymAnn(mem.extra, "minimize" as usize, 8) || sliceEq(mem.namePtr, mem.nameLen, "minimize" as usize, 8);
      let isMax: bool = hasSymAnn(mem.extra, "maximize" as usize, 8) || sliceEq(mem.namePtr, mem.nameLen, "maximize" as usize, 8);
      let isCon: bool = hasSymAnn(mem.extra, "subject_to" as usize, 10) || sliceEq(mem.namePtr, mem.nameLen, "constraint" as usize, 10);
      let ex: usize = mem.firstChild;
      while (ex != 0) {
        let en: AstNode = changetype<AstNode>(ex);
        let exprPtr: usize = (en.kind == NK_EXPR_STMT && en.left != 0) ? en.left : ex;
        if (isMin || isMax) {
          for (let k: i32 = 0; k < varCount; k++) cVec[k] = 0.0;
          rhsBox[0] = 0.0;
          extractLinear(exprPtr, names, lens, varCount, cVec, rhsBox, isMax ? 1.0 : -1.0);
          simplexSetObjective(lp, cVec);
        } else if (isCon) {
          let bn: AstNode = changetype<AstNode>(exprPtr);
          if (bn.kind == NK_BINARY && (bn.op == TK_LTE || bn.op == TK_GTE || bn.op == TK_EQEQ)) {
            for (let k: i32 = 0; k < varCount; k++) aRow[k] = 0.0;
            rhsBox[0] = 0.0;
            let sgn: f64 = bn.op == TK_GTE ? -1.0 : 1.0;
            extractLinear(bn.left, names, lens, varCount, aRow, rhsBox, sgn);
            extractLinear(bn.right, names, lens, varCount, aRow, rhsBox, -sgn);
            simplexSetConstraint(lp, rowIdx, aRow, rhsBox[0]);
            rowIdx += 1;
          }
        }
        ex = en.next;
      }
    }
    ch = mem.next;
  }

  let outX: ptr<f64> = alloc(varCount * 8) as ptr<f64>;
  let outOpt: ptr<f64> = alloc(8) as ptr<f64>;
  let status: i32 = simplexSolve(lp, outX, outOpt);
  let out: usize = bufNew(256);
  bufStr(out, "{\"status\":");
  bufF64(out, status as f64);
  bufStr(out, ",\"opt\":");
  bufF64(out, outOpt[0]);
  for (let k: i32 = 0; k < varCount; k++) {
    bufStr(out, ",\"");
    bufBytes(out, names[k], lens[k]);
    bufStr(out, "\":");
    bufF64(out, outX[k]);
  }
  bufStr(out, "}\n");
  let ob: Buf = changetype<Buf>(out);
  host_print(ob.data, ob.len);
  return 0;
}
