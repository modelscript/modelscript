// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone PSCAD CLI compiled to WASM / ELF64 (`msx pscad <case.pscx> [--dt=5e-5] [--steps=200] [--steady-init] [--csv]`).

import { alloc, arenaInit, host_arg_count, host_arg_get, host_eprint, host_print, host_read_file } from "../../stage0/arena";
import { ScratchPool, scratchPoolNew } from "../../std/alloc/scratch-pool";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufReset, stdBufStr } from "../../std/text/buf";
import { EmtSolver } from "../../std/domain/power/power-systems";
import { PscadCircuit, pscadParsePscx, pscadSimulatePscxEx, pscadSimulatePscxTraceNode } from "./pscx-parser";

@unsafe
function strEqLit(ptr: usize, len: i32, lit: ptr<u8>, litLen: i32): bool {
  if (len != litLen) return false;
  for (let i: i32 = 0; i < litLen; i += 1) {
    if (load<u8>(ptr + (i as usize)) != load<u8>((lit as usize) + (i as usize))) return false;
  }
  return true;
}

@unsafe
function startsWithLit(ptr: usize, len: i32, lit: ptr<u8>, litLen: i32): bool {
  if (len < litLen) return false;
  for (let i: i32 = 0; i < litLen; i += 1) {
    if (load<u8>(ptr + (i as usize)) != load<u8>((lit as usize) + (i as usize))) return false;
  }
  return true;
}

@unsafe
function parseArgF64(ptr: usize, start: i32, len: i32): f64 {
  let p: i32 = start;
  let neg: bool = false;
  if (p < len && load<u8>(ptr + (p as usize)) == 45) { neg = true; p += 1; }
  else if (p < len && load<u8>(ptr + (p as usize)) == 43) { p += 1; }
  let val: f64 = 0.0;
  while (p < len) {
    let c: u8 = load<u8>(ptr + (p as usize));
    if (c >= 48 && c <= 57) { val = val * 10.0 + ((c - 48) as f64); p += 1; }
    else break;
  }
  if (p < len && load<u8>(ptr + (p as usize)) == 46) {
    p += 1;
    let sc: f64 = 0.1;
    while (p < len) {
      let c: u8 = load<u8>(ptr + (p as usize));
      if (c >= 48 && c <= 57) { val += ((c - 48) as f64) * sc; sc *= 0.1; p += 1; }
      else break;
    }
  }
  return -val if neg else val;
}

@unsafe
function appendFixed6(out: usize, v: f64): void {
  if (v < 0.0) {
    stdBufByte(out, 45);
    v = -v;
  }
  let scaled: f64 = v * 1.0e6 + 0.5;
  let whole: i32 = (scaled / 1.0e6) as i32;
  let frac: i32 = (scaled - ((whole as f64) * 1.0e6)) as i32;
  if (frac < 0) frac = 0;
  if (frac >= 1000000) { whole += 1; frac -= 1000000; }
  stdBufI32(out, whole);
  stdBufByte(out, 46);
  let div: i32 = 100000;
  while (div >= 1) {
    let d: i32 = (frac / div) % 10;
    stdBufByte(out, 48 + d);
    div = div / 10;
  }
}

@unsafe
export function main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 1) {
    let usage: ptr<u8> = "Usage: msx pscad <case.pscx> [--dt=0.00005] [--steps=200] [--steady-init] [--csv] [--node=0|fault]\n" as ptr<u8>;
    host_eprint(usage as usize, 97);
    return 1;
  }

  let dt: f64 = 5.0e-5;
  let steps: i32 = 200;
  let steadyInit: bool = false;
  let emitCsv: bool = false;
  let nodeSpec: i32 = 0;
  let pscxPath: usize = 0;
  let pscxPathLen: i32 = 0;

  let tmpArg: usize = alloc(512);
  for (let a: i32 = 0; a < argc; a += 1) {
    let al: i32 = host_arg_get(a, tmpArg, 512);
    if (al <= 0) continue;
    if (strEqLit(tmpArg, al, "--steady-init" as ptr<u8>, 13)) {
      steadyInit = true;
    } else if (strEqLit(tmpArg, al, "--csv" as ptr<u8>, 5)) {
      emitCsv = true;
    } else if (strEqLit(tmpArg, al, "--node=fault" as ptr<u8>, 12)) {
      nodeSpec = -1;
    } else if (startsWithLit(tmpArg, al, "--node=" as ptr<u8>, 7)) {
      nodeSpec = parseArgF64(tmpArg, 7, al) as i32;
    } else if (startsWithLit(tmpArg, al, "--dt=" as ptr<u8>, 5)) {
      dt = parseArgF64(tmpArg, 5, al);
    } else if (startsWithLit(tmpArg, al, "--steps=" as ptr<u8>, 8)) {
      steps = parseArgF64(tmpArg, 8, al) as i32;
    } else if (pscxPathLen == 0) {
      pscxPath = alloc(512);
      pscxPathLen = host_arg_get(a, pscxPath, 512);
    }
  }

  if (pscxPathLen <= 0) {
    let err0: ptr<u8> = "Error: missing .pscx file path\n" as ptr<u8>;
    host_eprint(err0 as usize, 31);
    return 1;
  }

  let cap: i32 = 1048576;
  let buf: usize = alloc(cap);
  let len: i32 = host_read_file(pscxPath, pscxPathLen, buf, cap);
  if (len <= 0) {
    let err: ptr<u8> = "Error: failed to read .pscx file\n" as ptr<u8>;
    host_eprint(err as usize, 33);
    return 1;
  }

  let pool: ptr<ScratchPool> = scratchPoolNew(4 * 1024 * 1024);
  let circ: ptr<PscadCircuit> = pscadParsePscx(pool, buf, len);
  let nodeIdx: i32 = nodeSpec;
  if (nodeIdx < 0) {
    if (circ.faultBranchIdx >= 0) {
      let fFrom: i32 = circ.brFrom[circ.faultBranchIdx];
      let fTo: i32 = circ.brTo[circ.faultBranchIdx];
      nodeIdx = fFrom if fFrom >= 0 else (fTo if fTo >= 0 else 0);
    } else {
      nodeIdx = 0;
    }
  }

  if (emitCsv) {
    if (steps < 1) steps = 1;
    let outT: ptr<f64> = pool.allocF64(steps);
    let outV: ptr<f64> = pool.allocF64(steps);
    let emt: ptr<EmtSolver> = pscadSimulatePscxTraceNode(pool, circ, dt, steps, steadyInit, nodeIdx, outT, outV, steps);
    let nPts: i32 = emt.stepCount if emt.stepCount < steps else steps;
    let csvOut: StdBuf = stdBufNew(32768);
    if (nodeIdx == 0) {
      stdBufStr(csvOut, "t,v0_kV" as ptr<u8>);
    } else {
      stdBufStr(csvOut, "t,v_kV" as ptr<u8>);
    }
    stdBufByte(csvOut, 10);
    for (let i: i32 = 0; i < nPts; i += 1) {
      appendFixed6(csvOut, outT[i]);
      stdBufByte(csvOut, 44);
      appendFixed6(csvOut, outV[i]);
      stdBufByte(csvOut, 10);
      if (((i + 1) & 255) == 0) {
        host_print(stdBufDataPtr(csvOut), stdBufLen(csvOut));
        stdBufReset(csvOut);
      }
    }
    if (stdBufLen(csvOut) > 0) {
      host_print(stdBufDataPtr(csvOut), stdBufLen(csvOut));
    }
    return 0;
  }

  let emt: ptr<EmtSolver> = pscadSimulatePscxEx(pool, circ, dt, steps, steadyInit);
  let out: StdBuf = stdBufNew(256);
  stdBufStr(out, "nodes=" as ptr<u8>);
  stdBufI32(out, circ.nNodes);
  stdBufStr(out, " branches=" as ptr<u8>);
  stdBufI32(out, circ.nBranches);
  stdBufStr(out, " sources=" as ptr<u8>);
  stdBufI32(out, circ.nSources);
  stdBufStr(out, " steps=" as ptr<u8>);
  stdBufI32(out, emt.stepCount);
  stdBufStr(out, " v0_mV=" as ptr<u8>);
  stdBufI32(out, (emt.vNode[0] * 1000.0) as i32);
  stdBufByte(out, 10);
  host_print(stdBufDataPtr(out), stdBufLen(out));
  return 0;
}
