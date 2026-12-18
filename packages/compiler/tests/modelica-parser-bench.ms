// SPDX-License-Identifier: AGPL-3.0-or-later
// Benchmark harness comparing raw Modelica GLR (`parseWithAotGlr`) vs GLR+lowered `moParseProgram`.
import {
  alloc,
  arenaCurrentBytes,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_print,
  host_read_file,
  scratchPeakBytes,
  sliceEq,
} from "../stage0/arena";
import { CST_ERROR, CstArena, CstNode, cstNodePtr } from "../dsl/linear-cst";
import { stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../std/text/buf";
import { CstId } from "../languages/modelica/types";
import { moParseProgram } from "../languages/modelica/cst-helpers";
import { aotGlrCountErrors, aotGlrLastArena, parseWithAotGlr } from "../languages/modelica/glr-tables";

function readFileDyn(pathPtr: usize, pathLen: i32, outLenBox: ptr<i32>): usize {
  let cap: i32 = 1048576;
  let buf: usize = alloc(cap);
  while (true) {
    let n: i32 = host_read_file(pathPtr, pathLen, buf, cap);
    if (n != -2) {
      outLenBox[0] = n;
      return buf;
    }
    if (cap >= 16777216) {
      outLenBox[0] = -2;
      return 0;
    }
    cap = cap * 2;
    buf = alloc(cap);
  }
}

function parseIntArg(p: usize, len: i32, fallback: i32): i32 {
  let v: i32 = 0;
  let any: bool = false;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c >= 48 && c <= 57) {
      v = v * 10 + (c - 48);
      any = true;
    }
  }
  return v if any else fallback;
}

function countRdErrors(arena: CstArena, nodeId: CstId, depth: i32): i32 {
  if ((arena as usize) == 0 || nodeId < 0 || depth > 1024) return 0;
  let n: CstNode = (arena.nodesPtr + ((nodeId * 28) as usize)) as CstNode;
  let cnt: i32 = 1 if n.kind == CST_ERROR else 0;
  let ch: CstId = n.firstChild;
  while (ch >= 0) {
    cnt += countRdErrors(arena, ch, depth + 1);
    ch = ((arena.nodesPtr + ((ch * 28) as usize)) as CstNode).nextSibling;
  }
  return cnt;
}

@unsafe
export function main(): i32 {
  arenaInit(64);
  let argc: i32 = host_arg_count();
  if (argc < 3) {
    let u: ptr<u8> = "Usage: modelica-parser-bench <rd|glr> <file.mo> <iters>\n" as ptr<u8>;
    host_eprint(u as usize, 56);
    return 1;
  }

  let modeBuf: usize = alloc(16);
  let modeLen: i32 = host_arg_get(0, modeBuf, 16);
  let fileBuf: usize = alloc(512);
  let fileLen: i32 = host_arg_get(1, fileBuf, 512);
  let itBuf: usize = alloc(32);
  let itLen: i32 = host_arg_get(2, itBuf, 32);
  let iters: i32 = parseIntArg(itBuf, itLen, 1);
  if (iters <= 0) iters = 1;

  let lenBox: ptr<i32> = alloc(4) as ptr<i32>;
  let srcPtr: usize = readFileDyn(fileBuf, fileLen, lenBox);
  let srcLen: i32 = lenBox[0];
  if (srcLen <= 0 || srcPtr == 0) {
    let e: ptr<u8> = "Error: failed to read input file\n" as ptr<u8>;
    host_eprint(e as usize, 33);
    return 1;
  }

  let isGlr: bool = sliceEq(modeBuf, modeLen, "glr" as usize, 3);
  let rootBox: ptr<CstId> = alloc(4) as ptr<CstId>;
  // Warm up 1 parse (populates AOT GLR table cache before delta measurement)
  let warmArena: CstArena = 0 as CstArena;
  let warmRoot: CstId = 0;
  if (isGlr) {
    warmRoot = parseWithAotGlr(srcPtr, srcLen);
    warmArena = aotGlrLastArena() as CstArena;
  } else {
    warmArena = moParseProgram(srcPtr, srcLen, rootBox);
    warmRoot = rootBox[0];
  }

  let beforeArena: usize = arenaCurrentBytes();
  let lastNodes: i32 = 0;
  let lastErrs: i32 = 0;

  for (let i: i32 = 0; i < iters; i += 1) {
    if (isGlr) {
      let r: CstId = parseWithAotGlr(srcPtr, srcLen);
      let a: usize = aotGlrLastArena();
      if (i == iters - 1) {
        lastNodes = (a as CstArena).nodeCount if a != 0 else 0;
        lastErrs = aotGlrCountErrors(r, 0);
      }
    } else {
      let a: CstArena = moParseProgram(srcPtr, srcLen, rootBox);
      if (i == iters - 1) {
        lastNodes = a.nodeCount if (a as usize) != 0 else 0;
        lastErrs = countRdErrors(a, rootBox[0], 0);
      }
    }
  }

  let afterArena: usize = arenaCurrentBytes();
  let deltaArena: i32 = (afterArena - beforeArena) as i32;
  let scratchPeak: i32 = scratchPeakBytes() as i32;

  let out: usize = stdBufNew(256);
  stdBufStr(out, "BENCH mode=" as ptr<u8>);
  stdBufStr(out, ("glr" if isGlr else "rd") as ptr<u8>);
  stdBufStr(out, " bytes=" as ptr<u8>);
  stdBufI32(out, srcLen);
  stdBufStr(out, " iters=" as ptr<u8>);
  stdBufI32(out, iters);
  stdBufStr(out, " nodes=" as ptr<u8>);
  stdBufI32(out, lastNodes);
  stdBufStr(out, " errs=" as ptr<u8>);
  stdBufI32(out, lastErrs);
  stdBufStr(out, " arenaDelta=" as ptr<u8>);
  stdBufI32(out, deltaArena);
  stdBufStr(out, " scratchPeak=" as ptr<u8>);
  stdBufI32(out, scratchPeak);
  stdBufByte(out, 10);
  host_print(stdBufDataPtr(out), stdBufLen(out));
  return 0;
}
