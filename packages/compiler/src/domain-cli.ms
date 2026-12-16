// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Domain Subcommand Runners (`modelscript opt|ssa|hdl <file.ms> [EntityName]`).
import {
  alloc,
  host_eprint,
  host_print,
  sliceEq,
} from "../stage0/arena";
import {
  AstNode,
  NK_ANNOTATION,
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
import { TK_EQ, TK_EQEQ, TK_GTE, TK_LTE, TK_MINUS, TK_PLUS, TK_STAR } from "../stage0/lexer";
import { Buf, bufByte, bufBytes, bufNew, bufStr } from "./buf";
import { loadEntryProgramGlr } from "./loader";
import { simplexNew, simplexSetConstraint, simplexSetObjective, simplexSolve } from "../std/math/simplex";
import { ssaAddReaction, ssaAddSpecies, ssaGetPop, ssaNew, ssaRun } from "../std/sci/ssa";

@unsafe
function findNameIdx(names: ptr<usize>, lens: ptr<i32>, count: i32, p: usize, l: i32): i32 {
  for (let i: i32 = 0; i < count; i++) {
    if (sliceEq(names[i], lens[i], p, l)) return i;
  }
  return -1;
}

@unsafe
function findTargetEntity(progPtr: usize, entBuf: usize, entLen: i32): usize {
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
  return targetEnt;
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
function bufF64(b: usize, v: f64): void {
  let neg: bool = v < 0.0;
  let av: f64 = neg ? -v : v;
  if (neg) bufByte(b, 45);
  let iv: i32 = av as i32;
  let frac: i32 = ((av - (iv as f64)) * 10000.0 + 0.5) as i32;
  if (frac >= 10000) { iv += 1; frac -= 10000; }
  bufInt(b, iv);
  bufByte(b, 46);
  bufByte(b, (48 + ((frac / 1000) % 10)) as u8);
  bufByte(b, (48 + ((frac / 100) % 10)) as u8);
  bufByte(b, (48 + ((frac / 10) % 10)) as u8);
  bufByte(b, (48 + (frac % 10)) as u8);
}

// ============================================================================
// `modelscript opt <file.ms> [EntityName]`
// ============================================================================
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
    let idx: i32 = findNameIdx(names, lens, varCount, n.namePtr, n.nameLen);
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
export function runOptimCli(inBuf: usize, inLen: i32, entBuf: usize, entLen: i32): i32 {
  let progPtr: usize = loadEntryProgramGlr(inBuf, inLen);
  if (progPtr == 0) return 1;
  elaborateProgram(progPtr);
  let targetEnt: usize = findTargetEntity(progPtr, entBuf, entLen);
  if (targetEnt == 0) {
    host_eprint("opt: entity not found\n" as usize, 22);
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
    host_eprint("opt: missing decision variables or constraints\n" as usize, 47);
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

// ============================================================================
// `modelscript ssa <file.ms> [EntityName]`
// ============================================================================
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
    let idx: i32 = findNameIdx(names, lens, count, n.namePtr, n.nameLen);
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
export function runSsaCli(inBuf: usize, inLen: i32, entBuf: usize, entLen: i32): i32 {
  let progPtr: usize = loadEntryProgramGlr(inBuf, inLen);
  if (progPtr == 0) return 1;
  elaborateProgram(progPtr);
  let targetEnt: usize = findTargetEntity(progPtr, entBuf, entLen);
  if (targetEnt == 0) {
    host_eprint("ssa: entity not found\n" as usize, 22);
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

// ============================================================================
// `modelscript hdl <file.ms> [EntityName] [--verilog]`
// ============================================================================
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
    let idx: i32 = findNameIdx(names, lens, count, n.namePtr, n.nameLen);
    return idx >= 0 ? curVals[idx] : 0;
  }
  if (n.kind == NK_CALL && n.left != 0 && n.firstChild != 0) {
    let cal: AstNode = changetype<AstNode>(n.left);
    if (sliceEq(cal.namePtr, cal.nameLen, "pre" as usize, 3)) {
      let arg: AstNode = changetype<AstNode>(n.firstChild);
      if (arg.kind == NK_IDENT) {
        let idx: i32 = findNameIdx(names, lens, count, arg.namePtr, arg.nameLen);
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
function emitVerilogExpr(b: usize, nodePtr: usize): void {
  if (nodePtr == 0) { bufStr(b, "0"); return; }
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_INT) { bufInt(b, n.intVal); return; }
  if (n.kind == NK_IDENT) { bufBytes(b, n.namePtr, n.nameLen); return; }
  if (n.kind == NK_CALL && n.left != 0 && n.firstChild != 0) {
    let cal: AstNode = changetype<AstNode>(n.left);
    if (sliceEq(cal.namePtr, cal.nameLen, "pre" as usize, 3)) {
      emitVerilogExpr(b, n.firstChild);
      return;
    }
  }
  if (n.kind == NK_UNARY && n.op == TK_MINUS) {
    bufStr(b, "(-");
    emitVerilogExpr(b, n.left);
    bufStr(b, ")");
    return;
  }
  if (n.kind == NK_BINARY) {
    bufByte(b, 40);
    emitVerilogExpr(b, n.left);
    if (n.op == TK_PLUS) bufStr(b, " + ");
    else if (n.op == TK_MINUS) bufStr(b, " - ");
    else if (n.op == TK_STAR) bufStr(b, " * ");
    else bufStr(b, " + ");
    emitVerilogExpr(b, n.right);
    bufByte(b, 41);
  }
}

@unsafe
export function runHdlCli(inBuf: usize, inLen: i32, entBuf: usize, entLen: i32, emitVerilog: bool): i32 {
  let progPtr: usize = loadEntryProgramGlr(inBuf, inLen);
  if (progPtr == 0) return 1;
  elaborateProgram(progPtr);
  let targetEnt: usize = findTargetEntity(progPtr, entBuf, entLen);
  if (targetEnt == 0) {
    host_eprint("hdl: entity not found\n" as usize, 22);
    return 1;
  }

  let entNode: AstNode = changetype<AstNode>(targetEnt);
  let names: ptr<usize> = alloc(64 * 8) as ptr<usize>;
  let lens: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let curVals: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let prevVals: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let sigCount: i32 = 0;

  let ch: usize = entNode.firstChild;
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

  if (emitVerilog) {
    let vb: usize = bufNew(512);
    bufStr(vb, "module ");
    bufBytes(vb, entNode.namePtr, entNode.nameLen);
    bufStr(vb, "(input wire clk);\n");
    for (let k: i32 = 0; k < sigCount; k++) {
      bufStr(vb, "  reg [31:0] ");
      bufBytes(vb, names[k], lens[k]);
      bufStr(vb, " = ");
      bufInt(vb, curVals[k]);
      bufStr(vb, ";\n");
    }
    ch = entNode.firstChild;
    while (ch != 0) {
      let mem: AstNode = changetype<AstNode>(ch);
      if (mem.kind == NK_SYM_BLOCK && (sliceEq(mem.namePtr, mem.nameLen, "process" as usize, 7) || sliceEq(mem.namePtr, mem.nameLen, "always" as usize, 6))) {
        let isComb: bool = hasSymAnn(mem.extra, "comb" as usize, 4);
        if (isComb) bufStr(vb, "  always @(*) begin\n");
        else bufStr(vb, "  always @(posedge clk) begin\n");
        let ex: usize = mem.firstChild;
        while (ex != 0) {
          let en: AstNode = changetype<AstNode>(ex);
          let exprPtr: usize = (en.kind == NK_EXPR_STMT && en.left != 0) ? en.left : ex;
          let asn: AstNode = changetype<AstNode>(exprPtr);
          if (asn.kind == NK_ASSIGN && asn.op == TK_EQ && asn.left != 0) {
            let lhs: AstNode = changetype<AstNode>(asn.left);
            if (lhs.kind == NK_IDENT) {
              bufStr(vb, "    ");
              bufBytes(vb, lhs.namePtr, lhs.nameLen);
              bufStr(vb, isComb ? " = " : " <= ");
              emitVerilogExpr(vb, asn.right);
              bufStr(vb, ";\n");
            }
          }
          ex = en.next;
        }
        bufStr(vb, "  end\n");
      }
      ch = mem.next;
    }
    bufStr(vb, "endmodule\n");
    let vob: Buf = changetype<Buf>(vb);
    host_print(vob.data, vob.len);
    return 0;
  }

  for (let cyc: i32 = 0; cyc < 5; cyc++) {
    for (let k: i32 = 0; k < sigCount; k++) prevVals[k] = curVals[k];
    ch = entNode.firstChild;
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
              let idx: i32 = findNameIdx(names, lens, sigCount, lhs.namePtr, lhs.nameLen);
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
