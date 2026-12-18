// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone PSS/E CLI compiled to WASM / ELF64 (`msx psse <case.raw> [case.dyr|case.seq|case.con ...] [--sim] [--modal] [--csv]`).

import { alloc, arenaInit, host_arg_count, host_arg_get, host_eprint, host_print, host_read_file } from "../../stage0/arena";
import { fabs } from "../../std/math/elementary";
import { ScratchPool, scratchPoolNew } from "../../std/alloc/scratch-pool";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../../std/text/buf";
import { PowerFlowResult, PowerFlowSolver } from "../../std/domain/power/power-systems";
import { pfContingencyScreenKernel } from "../../std/domain/power/power-studies";
import { ModalAnalysisResult, ModalMode } from "../../std/domain/power/power-modal";
import {
  rmsDaeAddEvent,
  rmsDaeInitFromPowerFlow,
  rmsDaeRun,
  rmsDaeSetProbeBus,
  RmsDaeSystem,
} from "../../std/domain/power/power-rms-dae";
import { powerLowerTablesToPowerFlow, powerSolveAcCase } from "../../domains/power-lowerer";
import { psseParseRaw, psseSolveRawCase, PsseRawCase } from "./raw-parser";
import { psseParseDyr, PsseDyrCase } from "./dyr-parser";
import { psseParseCon, psseParseSeq, PsseContingencyCase, PsseSeqCase } from "./seq-con-parser";
import { psseBuildRmsDae, psseComputeModalAnalysis, psseFindBusIndex } from "./rms-modal-bridge";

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
export function main(): i32 {
  arenaInit(2048);
  let argc: i32 = host_arg_count();
  if (argc < 1) {
    let usage: ptr<u8> = "Usage: msx psse <case.raw> [case.dyr|case.seq|case.con ...] [--sim] [--modal]\n" as ptr<u8>;
    host_eprint(usage as usize, 77);
    return 1;
  }

  let runSim: bool = false;
  let runModal: bool = false;
  let emitCsv: bool = false;
  let tEnd: f64 = 2.0;
  let dt: f64 = 0.01;
  let faultBus: i32 = -1;
  let probeBus: i32 = -1;
  let tFault: f64 = 0.1;
  let tClear: f64 = 0.2;

  let rawPath: usize = 0;
  let rawPathLen: i32 = 0;
  let auxArgs: ptr<i32> = alloc(64 * 4) as ptr<i32>;
  let nAuxArgs: i32 = 0;

  let tmpArg: usize = alloc(512);
  for (let a: i32 = 0; a < argc; a += 1) {
    let al: i32 = host_arg_get(a, tmpArg, 512);
    if (al <= 0) continue;
    if (strEqLit(tmpArg, al, "--sim" as ptr<u8>, 5)) {
      runSim = true;
    } else if (strEqLit(tmpArg, al, "--modal" as ptr<u8>, 7)) {
      runModal = true;
    } else if (strEqLit(tmpArg, al, "--csv" as ptr<u8>, 5)) {
      emitCsv = true;
    } else if (startsWithLit(tmpArg, al, "--t-end=" as ptr<u8>, 8)) {
      tEnd = parseArgF64(tmpArg, 8, al);
    } else if (startsWithLit(tmpArg, al, "--dt=" as ptr<u8>, 5)) {
      dt = parseArgF64(tmpArg, 5, al);
    } else if (startsWithLit(tmpArg, al, "--fault-bus=" as ptr<u8>, 12)) {
      faultBus = parseArgI32(tmpArg, 12, al);
    } else if (startsWithLit(tmpArg, al, "--bus=" as ptr<u8>, 6)) {
      probeBus = parseArgI32(tmpArg, 6, al);
    } else if (startsWithLit(tmpArg, al, "--probe-bus=" as ptr<u8>, 12)) {
      probeBus = parseArgI32(tmpArg, 12, al);
    } else if (startsWithLit(tmpArg, al, "--t-fault=" as ptr<u8>, 10)) {
      tFault = parseArgF64(tmpArg, 10, al);
    } else if (startsWithLit(tmpArg, al, "--t-clear=" as ptr<u8>, 10)) {
      tClear = parseArgF64(tmpArg, 10, al);
    } else if (rawPathLen == 0) {
      rawPath = alloc(512);
      rawPathLen = host_arg_get(a, rawPath, 512);
    } else if (nAuxArgs < 64) {
      auxArgs[nAuxArgs] = a;
      nAuxArgs += 1;
    }
  }

  if (rawPathLen <= 0) {
    let err0: ptr<u8> = "Error: missing .raw input path\n" as ptr<u8>;
    host_eprint(err0 as usize, 31);
    return 1;
  }

  let rawCap: i32 = 8 * 1024 * 1024;
  let rawBuf: usize = alloc(rawCap);
  let rawLen: i32 = host_read_file(rawPath, rawPathLen, rawBuf, rawCap);
  if (rawLen <= 0) {
    let err: ptr<u8> = "Error: failed to read .raw file\n" as ptr<u8>;
    host_eprint(err as usize, 32);
    return 1;
  }

  let pool: ptr<ScratchPool> = scratchPoolNew(24 * 1024 * 1024);
  let rawCase: ptr<PsseRawCase> = psseParseRaw(pool, rawBuf, rawLen);
  let res: PowerFlowResult = psseSolveRawCase(pool, rawCase);

  let dyrCase: ptr<PsseDyrCase> = 0 as ptr<PsseDyrCase>;
  let seqCount: i32 = -1;
  let conCount: i32 = -1;
  let conViolations: i32 = 0;

  if (nAuxArgs > 0) {
    let auxPath: usize = alloc(512);
    let auxBuf: usize = alloc(rawCap);
    for (let ai: i32 = 0; ai < nAuxArgs; ai += 1) {
      let argIdx: i32 = auxArgs[ai];
      let auxPathLen: i32 = host_arg_get(argIdx, auxPath, 512);
      let auxLen: i32 = host_read_file(auxPath, auxPathLen, auxBuf, rawCap);
      if (auxLen <= 0) continue;
      if (hasExt4(auxPath, auxPathLen, ".dyr" as ptr<u8>)) {
        dyrCase = psseParseDyr(pool, auxBuf, auxLen);
      } else if (hasExt4(auxPath, auxPathLen, ".seq" as ptr<u8>)) {
        let seq: ptr<PsseSeqCase> = psseParseSeq(pool, auxBuf, auxLen);
        seqCount = seq.nBranches;
      } else if (hasExt4(auxPath, auxPathLen, ".con" as ptr<u8>)) {
        let con: ptr<PsseContingencyCase> = psseParseCon(pool, auxBuf, auxLen);
        conCount = con.nOutages;
        let pf: ptr<PowerFlowSolver> = powerLowerTablesToPowerFlow(
          pool,
          rawCase.nBuses,
          rawCase.busTypes,
          rawCase.busVm,
          rawCase.busVaRad,
          rawCase.busPMw,
          rawCase.busQMvar,
          rawCase.nBranches,
          rawCase.brFrom,
          rawCase.brTo,
          rawCase.brR,
          rawCase.brX,
          rawCase.brB,
          rawCase.brTap,
          rawCase.sbase
        );
        for (let i: i32 = 0; i < rawCase.nBuses; i += 1) {
          if (rawCase.busGShuntPu[i] != 0.0 || rawCase.busBShuntPu[i] != 0.0) {
            pf.gShuntPu[i] = rawCase.busGShuntPu[i];
            pf.bShuntPu[i] = rawCase.busBShuntPu[i];
          }
        }
        pf.buildYbus(pool);
        powerSolveAcCase(pool, pf, 1.0e-6, 30);
        let maxDev: ptr<f64> = pool.allocF64(1);
        conViolations = pfContingencyScreenKernel(pf, pool, maxDev);
      }
    }
  }

  let out: StdBuf = stdBufNew(16384);
  if (runSim) {
    let sys: ptr<RmsDaeSystem> = psseBuildRmsDae(pool, rawCase, dyrCase);
    let initRes: f64 = rmsDaeInitFromPowerFlow(sys, pool);
    if (probeBus >= 0) {
      let pbIdx: i32 = psseFindBusIndex(rawCase, probeBus);
      if (pbIdx >= 0) {
        rmsDaeSetProbeBus(sys, pbIdx);
      }
    }
    if (faultBus >= 0) {
      let fbIdx: i32 = psseFindBusIndex(rawCase, faultBus);
      if (fbIdx >= 0) {
        rmsDaeAddEvent(sys, 1, tFault, fbIdx, 1.0e-4, 1.0e-4, 0.0, 0.0);
        if (tClear > tFault) {
          rmsDaeAddEvent(sys, 2, tClear, fbIdx, 1.0e-4, 1.0e-4, 0.0, 0.0);
        }
      }
    }
    let maxPts: i32 = ((tEnd / (dt if dt > 1.0e-5 else 0.01)) as i32) + 32;
    if (maxPts < 64) maxPts = 64;
    let outT: ptr<f64> = pool.allocF64(maxPts);
    let outD0: ptr<f64> = pool.allocF64(maxPts);
    let outV0: ptr<f64> = pool.allocF64(maxPts);
    let nPts: i32 = rmsDaeRun(sys, pool, tEnd, dt, outT, outD0, outV0, maxPts);
    if (emitCsv && nPts > 0) {
      stdBufStr(out, "t,delta0_deg,vm0_pu\n" as ptr<u8>);
      let radToDeg: f64 = 57.29577951308232;
      for (let i: i32 = 0; i < nPts; i += 1) {
        appendFixed6(out, outT[i]);
        stdBufByte(out, 44);
        appendFixed6(out, outD0[i] * radToDeg);
        stdBufByte(out, 44);
        appendFixed6(out, outV0[i]);
        stdBufByte(out, 10);
      }
      host_print(stdBufDataPtr(out), stdBufLen(out));
      return 0;
    }
    let dMaxDeg: f64 = 0.0;
    let vMinMv: f64 = 2000.0;
    let radToDeg2: f64 = 57.29577951308232;
    for (let i: i32 = 0; i < nPts; i += 1) {
      let dd: f64 = fabs((outD0[i] - outD0[0]) * radToDeg2);
      if (dd > dMaxDeg) dMaxDeg = dd;
      let vm: f64 = outV0[i] * 1000.0;
      if (vm < vMinMv) vMinMv = vm;
    }
    stdBufStr(out, "buses=" as ptr<u8>);
    stdBufI32(out, rawCase.nBuses);
    stdBufStr(out, " converged=" as ptr<u8>);
    stdBufI32(out, 1 if res.converged else 0);
    stdBufStr(out, " simPts=" as ptr<u8>);
    stdBufI32(out, nPts);
    stdBufStr(out, " initRes1e9=" as ptr<u8>);
    stdBufI32(out, (initRes * 1.0e9) as i32);
    stdBufStr(out, " deltaSwing_mdeg=" as ptr<u8>);
    stdBufI32(out, (dMaxDeg * 1000.0) as i32);
    stdBufStr(out, " vmMin_mV=" as ptr<u8>);
    stdBufI32(out, vMinMv as i32);
    if (runModal) {
      let sysM: ptr<RmsDaeSystem> = psseBuildRmsDae(pool, rawCase, dyrCase);
      rmsDaeInitFromPowerFlow(sysM, pool);
      let mRes: ptr<ModalAnalysisResult> = psseComputeModalAnalysis(pool, sysM);
      if ((mRes as usize) != 0) {
        stdBufStr(out, " modes=" as ptr<u8>);
        stdBufI32(out, mRes.nModes);
        stdBufStr(out, " unstable=" as ptr<u8>);
        stdBufI32(out, mRes.unstableCount);
        stdBufStr(out, " minDamp_1e4=" as ptr<u8>);
        stdBufI32(out, (mRes.minDampingRatio * 10000.0) as i32);
      }
    }
    stdBufStr(out, "\n" as ptr<u8>);
    host_print(stdBufDataPtr(out), stdBufLen(out));
    return 0;
  }

  if (runModal) {
    let sysM: ptr<RmsDaeSystem> = psseBuildRmsDae(pool, rawCase, dyrCase);
    rmsDaeInitFromPowerFlow(sysM, pool);
    let mRes: ptr<ModalAnalysisResult> = psseComputeModalAnalysis(pool, sysM);
    stdBufStr(out, "buses=" as ptr<u8>);
    stdBufI32(out, rawCase.nBuses);
    stdBufStr(out, " states=" as ptr<u8>);
    stdBufI32(out, sysM.nStates);
    if ((mRes as usize) != 0) {
      stdBufStr(out, " modes=" as ptr<u8>);
      stdBufI32(out, mRes.nModes);
      stdBufStr(out, " unstable=" as ptr<u8>);
      stdBufI32(out, mRes.unstableCount);
      stdBufStr(out, " minDamp_1e4=" as ptr<u8>);
      stdBufI32(out, (mRes.minDampingRatio * 10000.0) as i32);
      let oscFreqHz: f64 = 0.0;
      let oscDamp: f64 = 0.0;
      for (let mi: i32 = 0; mi < mRes.nModes; mi += 1) {
        let mode: ptr<ModalMode> = ((mRes.modes as usize) + ((mi * (sizeof(ModalMode) as i32)) as usize)) as ptr<ModalMode>;
        if (mode.im > 0.05 && (oscFreqHz == 0.0 || mode.freqHz < oscFreqHz)) {
          oscFreqHz = mode.freqHz;
          oscDamp = mode.dampingRatio;
        }
      }
      stdBufStr(out, " domFreq_mHz=" as ptr<u8>);
      stdBufI32(out, (oscFreqHz * 1000.0) as i32);
      stdBufStr(out, " domDamp_1e4=" as ptr<u8>);
      stdBufI32(out, (oscDamp * 10000.0) as i32);
    }
    stdBufStr(out, "\n" as ptr<u8>);
    host_print(stdBufDataPtr(out), stdBufLen(out));
    return 0;
  }

  stdBufStr(out, "buses=" as ptr<u8>);
  stdBufI32(out, rawCase.nBuses);
  stdBufStr(out, " branches=" as ptr<u8>);
  stdBufI32(out, rawCase.nBranches);
  stdBufStr(out, " converged=" as ptr<u8>);
  stdBufI32(out, 1 if res.converged else 0);
  stdBufStr(out, " iters=" as ptr<u8>);
  stdBufI32(out, res.iterations);
  stdBufStr(out, " maxMisU=" as ptr<u8>);
  stdBufI32(out, (res.maxMismatchPu * 1.0e6) as i32);
  if ((dyrCase as usize) != 0) {
    stdBufStr(out, " genrou=" as ptr<u8>);
    stdBufI32(out, dyrCase.nGenrou);
    stdBufStr(out, " esst1a=" as ptr<u8>);
    stdBufI32(out, dyrCase.nEsst1a);
    stdBufStr(out, " tgov1=" as ptr<u8>);
    stdBufI32(out, dyrCase.nTgov1);
    stdBufStr(out, " dyrModels=" as ptr<u8>);
    stdBufI32(out, dyrCase.nTotalModels);
  }
  if (seqCount >= 0) {
    stdBufStr(out, " seqZ=" as ptr<u8>);
    stdBufI32(out, seqCount);
  }
  if (conCount >= 0) {
    stdBufStr(out, " contingencies=" as ptr<u8>);
    stdBufI32(out, conCount);
    stdBufStr(out, " conViolations=" as ptr<u8>);
    stdBufI32(out, conViolations);
  }
  stdBufStr(out, "\n" as ptr<u8>);
  host_print(stdBufDataPtr(out), stdBufLen(out));
  return 0;
}
