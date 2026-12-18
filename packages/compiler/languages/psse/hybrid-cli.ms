// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone Hybrid RMS–EMT Co-Simulation CLI (`msx hybrid <grid.raw> <grid.dyr> <pocket.pscx> ...`).

import { alloc, arenaInit, host_arg_count, host_arg_get, host_eprint, host_print, host_read_file } from "../../stage0/arena";
import { ScratchPool, scratchPoolNew } from "../../std/alloc/scratch-pool";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../../std/text/buf";
import { EmtNodeId, EmtSolver, EmtSourceKind, emtAddSourceKernel } from "../../std/domain/power/power-systems";
import { rmsDaeAddEvent, RmsDaeSystem } from "../../std/domain/power/power-rms-dae";
import {
  HybridRmsEmtSystem,
  hybridRmsEmtInit,
  hybridRmsEmtNew,
  hybridRmsEmtRun,
} from "../../std/domain/power/power-hybrid-cosim";
import { powerLowerTablesToEmt } from "../../domains/power-lowerer";
import { PscadCircuit, pscadParsePscx } from "../pscad/pscx-parser";
import { psseParseRaw, PsseRawCase } from "./raw-parser";
import { psseParseDyr, PsseDyrCase } from "./dyr-parser";
import { psseBuildRmsDae, psseFindBusIndex } from "./rms-modal-bridge";

@unsafe
function hasExt4(pathPtr: usize, pathLen: i32, ext: ptr<u8>): bool {
  if (pathLen < 4) return false;
  let start: i32 = pathLen - 4;
  for (let i: i32 = 0; i < 4; i += 1) {
    let a: u8 = load<u8>(pathPtr + ((start + i) as usize));
    let b: u8 = load<u8>((ext as usize) + (i as usize));
    if (a >= 65 && a <= 90) a += 32;
    if (b >= 65 && b <= 90) b += 32;
    if (a != b) return false;
  }
  return true;
}

@unsafe
function hasExt5(pathPtr: usize, pathLen: i32, ext: ptr<u8>): bool {
  if (pathLen < 5) return false;
  let start: i32 = pathLen - 5;
  for (let i: i32 = 0; i < 5; i += 1) {
    let a: u8 = load<u8>(pathPtr + ((start + i) as usize));
    let b: u8 = load<u8>((ext as usize) + (i as usize));
    if (a >= 65 && a <= 90) a += 32;
    if (b >= 65 && b <= 90) b += 32;
    if (a != b) return false;
  }
  return true;
}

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
  while (p < len && (load<u8>(ptr + (p as usize)) == 32 || load<u8>(ptr + (p as usize)) == 9)) p += 1;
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
  if (p < len && (load<u8>(ptr + (p as usize)) == 101 || load<u8>(ptr + (p as usize)) == 69)) {
    p += 1;
    let expNeg: bool = false;
    if (p < len && load<u8>(ptr + (p as usize)) == 45) { expNeg = true; p += 1; }
    else if (p < len && load<u8>(ptr + (p as usize)) == 43) { p += 1; }
    let expVal: i32 = 0;
    while (p < len) {
      let c: u8 = load<u8>(ptr + (p as usize));
      if (c >= 48 && c <= 57) { expVal = expVal * 10 + ((c - 48) as i32); p += 1; }
      else break;
    }
    if (expVal > 64) expVal = 64;
    while (expVal > 0) {
      if (expNeg) val *= 0.1;
      else val *= 10.0;
      expVal -= 1;
    }
  }
  return -val if neg else val;
}

@unsafe
function parseArgI32(ptr: usize, start: i32, len: i32): i32 {
  return parseArgF64(ptr, start, len) as i32;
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
function extractRawBusBaseKv(rawBuf: usize, rawLen: i32, targetBusId: i32): f64 {
  // Skip first 3 header lines of PSS/E .raw
  let p: i32 = 0;
  for (let line: i32 = 0; line < 3 && p < rawLen; line += 1) {
    while (p < rawLen && load<u8>(rawBuf + (p as usize)) != 10) p += 1;
    if (p < rawLen) p += 1;
  }
  while (p < rawLen) {
    let lineStart: i32 = p;
    while (p < rawLen && load<u8>(rawBuf + (p as usize)) != 10) p += 1;
    let lineEnd: i32 = p;
    if (p < rawLen) p += 1;

    // Trim leading whitespace
    let s: i32 = lineStart;
    while (s < lineEnd && (load<u8>(rawBuf + (s as usize)) == 32 || load<u8>(rawBuf + (s as usize)) == 9)) s += 1;
    if (s >= lineEnd) continue;

    // Check section terminator "0" or "0 /"
    let firstCh: u8 = load<u8>(rawBuf + (s as usize));
    if (firstCh == 48) {
      let nxt: i32 = s + 1;
      while (nxt < lineEnd && (load<u8>(rawBuf + (nxt as usize)) == 32 || load<u8>(rawBuf + (nxt as usize)) == 9)) nxt += 1;
      if (nxt >= lineEnd || load<u8>(rawBuf + (nxt as usize)) == 47) break;
    }

    // Parse col 0 (bus ID)
    let idVal: i32 = parseArgI32(rawBuf, s, lineEnd);
    if (idVal != targetBusId) continue;

    // Advance past col 0 and col 1 ('NAME') to col 2 (BASKV)
    let c: i32 = s;
    let col: i32 = 0;
    let inQuote: bool = false;
    while (c < lineEnd && col < 2) {
      let ch: u8 = load<u8>(rawBuf + (c as usize));
      if (ch == 39 || ch == 34) inQuote = !inQuote;
      else if (!inQuote && ch == 44) col += 1;
      c += 1;
    }
    if (col == 2 && c < lineEnd) {
      let kv: f64 = parseArgF64(rawBuf, c, lineEnd);
      if (kv > 0.0) return kv;
    }
  }
  return 230.0;
}

@unsafe
export function main(): i32 {
  arenaInit(32);
  let argc: i32 = host_arg_count();
  if (argc < 2) {
    let usage: ptr<u8> = "Usage: msx hybrid <grid.raw> <grid.dyr> <pocket.pscx> [--bus=B] [--t-end=0.15] [--dt-rms=0.005] [--dt-emt=0.00005] [--fault-bus=B] [--t-fault=0.04] [--t-clear=0.08] [--csv]\n" as ptr<u8>;
    host_eprint(usage as usize, 165);
    return 1;
  }

  let busNum: i32 = -1;
  let faultBus: i32 = -1;
  let tEnd: f64 = 0.15;
  let dtRms: f64 = 0.005;
  let dtEmt: f64 = 5.0e-5;
  let tFault: f64 = 0.04;
  let tClear: f64 = 0.08;
  let baseKvOverride: f64 = -1.0;
  let emitCsv: bool = false;

  let rawPath: usize = 0;
  let rawPathLen: i32 = 0;
  let dyrPath: usize = 0;
  let dyrPathLen: i32 = 0;
  let pscxPath: usize = 0;
  let pscxPathLen: i32 = 0;

  let tmpArg: usize = alloc(512);
  for (let a: i32 = 0; a < argc; a += 1) {
    let al: i32 = host_arg_get(a, tmpArg, 512);
    if (al <= 0) continue;
    if (strEqLit(tmpArg, al, "--csv" as ptr<u8>, 5)) {
      emitCsv = true;
    } else if (startsWithLit(tmpArg, al, "--bus=" as ptr<u8>, 6)) {
      busNum = parseArgI32(tmpArg, 6, al);
    } else if (startsWithLit(tmpArg, al, "--fault-bus=" as ptr<u8>, 12)) {
      faultBus = parseArgI32(tmpArg, 12, al);
    } else if (startsWithLit(tmpArg, al, "--t-end=" as ptr<u8>, 8)) {
      tEnd = parseArgF64(tmpArg, 8, al);
    } else if (startsWithLit(tmpArg, al, "--dt-rms=" as ptr<u8>, 9)) {
      dtRms = parseArgF64(tmpArg, 9, al);
    } else if (startsWithLit(tmpArg, al, "--dt-emt=" as ptr<u8>, 9)) {
      dtEmt = parseArgF64(tmpArg, 9, al);
    } else if (startsWithLit(tmpArg, al, "--t-fault=" as ptr<u8>, 10)) {
      tFault = parseArgF64(tmpArg, 10, al);
    } else if (startsWithLit(tmpArg, al, "--t-clear=" as ptr<u8>, 10)) {
      tClear = parseArgF64(tmpArg, 10, al);
    } else if (startsWithLit(tmpArg, al, "--base-kv=" as ptr<u8>, 10)) {
      baseKvOverride = parseArgF64(tmpArg, 10, al);
    } else if (hasExt4(tmpArg, al, ".raw" as ptr<u8>) && rawPathLen == 0) {
      rawPath = alloc(512);
      rawPathLen = host_arg_get(a, rawPath, 512);
    } else if (hasExt4(tmpArg, al, ".dyr" as ptr<u8>) && dyrPathLen == 0) {
      dyrPath = alloc(512);
      dyrPathLen = host_arg_get(a, dyrPath, 512);
    } else if (hasExt5(tmpArg, al, ".pscx" as ptr<u8>) && pscxPathLen == 0) {
      pscxPath = alloc(512);
      pscxPathLen = host_arg_get(a, pscxPath, 512);
    } else if (rawPathLen == 0) {
      rawPath = alloc(512);
      rawPathLen = host_arg_get(a, rawPath, 512);
    } else if (dyrPathLen == 0) {
      dyrPath = alloc(512);
      dyrPathLen = host_arg_get(a, dyrPath, 512);
    } else if (pscxPathLen == 0) {
      pscxPath = alloc(512);
      pscxPathLen = host_arg_get(a, pscxPath, 512);
    }
  }

  if (rawPathLen <= 0 || pscxPathLen <= 0) {
    let err0: ptr<u8> = "Error: requires <grid.raw> and <pocket.pscx> inputs\n" as ptr<u8>;
    host_eprint(err0 as usize, 51);
    return 1;
  }

  let fileCap: i32 = 8 * 1024 * 1024;
  let rawBuf: usize = alloc(fileCap);
  let rawLen: i32 = host_read_file(rawPath, rawPathLen, rawBuf, fileCap);
  if (rawLen <= 0) {
    let err1: ptr<u8> = "Error: failed to read .raw file\n" as ptr<u8>;
    host_eprint(err1 as usize, 32);
    return 1;
  }

  let pscxBuf: usize = alloc(fileCap);
  let pscxLen: i32 = host_read_file(pscxPath, pscxPathLen, pscxBuf, fileCap);
  if (pscxLen <= 0) {
    let err2: ptr<u8> = "Error: failed to read .pscx file\n" as ptr<u8>;
    host_eprint(err2 as usize, 33);
    return 1;
  }

  let pool: ptr<ScratchPool> = scratchPoolNew(24 * 1024 * 1024);
  let rawCase: ptr<PsseRawCase> = psseParseRaw(pool, rawBuf, rawLen);
  if (rawCase.nBuses <= 0) {
    let err3: ptr<u8> = "Error: empty .raw case\n" as ptr<u8>;
    host_eprint(err3 as usize, 22);
    return 1;
  }

  let dyrCase: ptr<PsseDyrCase> = 0 as ptr<PsseDyrCase>;
  if (dyrPathLen > 0) {
    let dyrBuf: usize = alloc(fileCap);
    let dyrLen: i32 = host_read_file(dyrPath, dyrPathLen, dyrBuf, fileCap);
    if (dyrLen > 0) {
      dyrCase = psseParseDyr(pool, dyrBuf, dyrLen);
    }
  }

  let rms: ptr<RmsDaeSystem> = psseBuildRmsDae(pool, rawCase, dyrCase);
  let circ: ptr<PscadCircuit> = pscadParsePscx(pool, pscxBuf, pscxLen);
  let emt: ptr<EmtSolver> = powerLowerTablesToEmt(
    pool,
    circ.nNodes,
    circ.nBranches,
    circ.brKind,
    circ.brFrom,
    circ.brTo,
    circ.brR,
    circ.brL,
    circ.brC,
    circ.nSources,
    circ.srcNode,
    circ.srcAmp,
    circ.srcFreqHz,
    circ.srcPhaseRad,
    circ.srcRInt,
    dtEmt
  );

  for (let b: i32 = 0; b < circ.nBranches; b += 1) {
    if (circ.brTOn[b] > 0.0 && emt.brKind[b] == 6 && circ.brROff[b] > 1.0) {
      emt.brROff[b] = circ.brROff[b];
      if (emt.brClosed[b] == 0) {
        emt.brGTotal[b] = 1.0 / emt.brROff[b];
        emt.factored = false;
      }
    }
  }

  let boundarySrcIdx: i32 = 0;
  let boundaryEmtNode: i32 = 0;
  if (circ.nSources > 0) {
    boundarySrcIdx = 0;
    boundaryEmtNode = circ.srcNode[0] if circ.srcNode[0] >= 0 else 0;
  } else {
    boundarySrcIdx = emtAddSourceKernel(emt, EmtSourceKind.Cosine, 0 as EmtNodeId, 100.0, 60.0, 0.0, 0.25);
    boundaryEmtNode = 0;
  }

  // Resolve boundary bus index: --bus=B -> --fault-bus=B -> first PQ load bus -> bus 0
  let boundaryBusIdx: i32 = -1;
  if (busNum >= 0) {
    boundaryBusIdx = psseFindBusIndex(rawCase, busNum);
  }
  if (boundaryBusIdx < 0 && faultBus >= 0) {
    boundaryBusIdx = psseFindBusIndex(rawCase, faultBus);
  }
  if (boundaryBusIdx < 0) {
    for (let i: i32 = 0; i < rawCase.nBuses; i += 1) {
      if (rawCase.busTypes[i] == 2) {
        boundaryBusIdx = i;
        break;
      }
    }
  }
  if (boundaryBusIdx < 0) boundaryBusIdx = 0;

  let baseKv: f64 = baseKvOverride if baseKvOverride > 0.0 else extractRawBusBaseKv(rawBuf, rawLen, rawCase.busIds[boundaryBusIdx]);

  let hSys: ptr<HybridRmsEmtSystem> = hybridRmsEmtNew(
    pool, rms, emt, boundaryBusIdx, boundaryEmtNode, boundarySrcIdx, baseKv, dtRms, dtEmt
  );

  if (faultBus >= 0) {
    let fbIdx: i32 = psseFindBusIndex(rawCase, faultBus);
    if (fbIdx >= 0) {
      rmsDaeAddEvent(rms, 1, tFault, fbIdx, 1.0e-4, 1.0e-4, 0.0, 0.0);
      if (tClear > tFault) {
        rmsDaeAddEvent(rms, 2, tClear, fbIdx, 0.0, 0.0, 0.0, 0.0);
      }
    }
  }

  let initRes: f64 = hybridRmsEmtInit(hSys, pool);

  let maxPts: i32 = ((tEnd / (dtRms if dtRms > 1.0e-6 else 0.005)) as i32) + 32;
  if (maxPts < 64) maxPts = 64;
  let outT: ptr<f64> = pool.allocF64(maxPts);
  let outRmsVm: ptr<f64> = pool.allocF64(maxPts);
  let outEmtPeakV: ptr<f64> = pool.allocF64(maxPts);

  let nPts: i32 = hybridRmsEmtRun(hSys, pool, tEnd, outT, outRmsVm, outEmtPeakV, maxPts);
  if (nPts <= 0) {
    let err4: ptr<u8> = "Error: hybrid co-simulation failed\n" as ptr<u8>;
    host_eprint(err4 as usize, 35);
    return 1;
  }

  let out: StdBuf = stdBufNew(32768);
  if (emitCsv) {
    stdBufStr(out, "t,rms_vm_pu,emt_peak_v\n" as ptr<u8>);
    for (let i: i32 = 0; i < nPts; i += 1) {
      appendFixed6(out, outT[i]);
      stdBufByte(out, 44);
      appendFixed6(out, outRmsVm[i]);
      stdBufByte(out, 44);
      appendFixed6(out, outEmtPeakV[i]);
      stdBufByte(out, 10);
    }
    host_print(stdBufDataPtr(out), stdBufLen(out));
    return 0;
  }

  let rmsVmEndMv: i32 = (outRmsVm[nPts - 1] * 1000.0) as i32;
  let emtPeakEndMv: i32 = (outEmtPeakV[nPts - 1] * 1000.0) as i32;

  stdBufStr(out, "rmsBuses=" as ptr<u8>);
  stdBufI32(out, rawCase.nBuses);
  stdBufStr(out, " emtNodes=" as ptr<u8>);
  stdBufI32(out, emt.nNodes);
  stdBufStr(out, " steps=" as ptr<u8>);
  stdBufI32(out, emt.stepCount);
  stdBufStr(out, " initRes1e9=" as ptr<u8>);
  stdBufI32(out, (initRes * 1.0e9) as i32);
  stdBufStr(out, " rmsVmEnd_mV=" as ptr<u8>);
  stdBufI32(out, rmsVmEndMv);
  stdBufStr(out, " emtPeakEnd_mV=" as ptr<u8>);
  stdBufI32(out, emtPeakEndMv);
  stdBufStr(out, "\n" as ptr<u8>);
  host_print(stdBufDataPtr(out), stdBufLen(out));
  return 0;
}
