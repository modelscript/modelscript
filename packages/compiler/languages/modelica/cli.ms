// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone Modelica CLI compiled to WASM (`msx mo <flatten|fmu|hil|sim|lint> <file.mo> <ClassName>`).

import {
  alloc,
  arenaInit,
  host_arg_count,
  host_arg_get,
  host_eprint,
  host_list_dir,
  host_print,
  host_read_file,
  host_write_file,
  scratchAlloc,
  scratchMark,
  scratchReset,
  sliceEq,
} from "../../stage0/arena";
import { stdAlloc } from "../../std/alloc/arena";
import { StdBuf, diagBufCode,
  diagBufCount,
  diagBufMsgLen,
  diagBufMsgPtr,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr, } from "../../std/text/buf";
import { daeBuilderToModel, daeFormatCsv, DaeBuilder } from "../../std/dae/dae-builder";
import { daeActiveVarCount, daeSolve, daeStructuralSimplify } from "../../std/dae/dae-model";
import { daePrintFlatMo } from "../../std/dae/dae-printer";
import { daeEmitFmuXml } from "../../std/dae/fmu";
import { daeEmitC99Hil } from "../../std/dae/hil-codegen";
import { dbSimplify } from "../../std/dae/simplify";
import { moLoadMslPackageSource } from "./loader";
import { moFlattenClass } from "./flattener/flattener";
import { MO_ARRAY_PRESERVE, MO_ARRAY_SCALARIZE } from "./flattener/state";

@inline
function strEqLit(p: usize, len: i32, lit: ptr<u8>, litLen: i32): bool {
  return sliceEq(p, len, lit as usize, litLen);
}

function readFileDynamic(pathPtr: usize, pathLen: i32, outLenBox: ptr<i32>): usize {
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

function parseIntOpt(p: usize, start: i32, len: i32, fallback: i32): i32 {
  let v: i32 = 0;
  let any: bool = false;
  for (let i: i32 = start; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c >= 48 && c <= 57) {
      v = v * 10 + (c - 48);
      any = true;
    }
  }
  return v if any else fallback;
}

function parseF64Opt(p: usize, start: i32, len: i32, fallback: f64): f64 {
  let intPart: f64 = 0.0;
  let fracPart: f64 = 0.0;
  let fracDiv: f64 = 1.0;
  let inFrac: bool = false;
  let any: bool = false;
  for (let i: i32 = start; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 46) {
      inFrac = true;
    } else if (c >= 48 && c <= 57) {
      any = true;
      if (!inFrac) {
        intPart = intPart * 10.0 + ((c - 48) as f64);
      } else {
        fracDiv = fracDiv * 10.0;
        fracPart = fracPart + ((c - 48) as f64) / fracDiv;
      }
    }
  }
  return intPart + fracPart if any else fallback;
}

function emitOutput(outPath: usize, outLen: i32, dataPtr: usize, dataLen: i32): i32 {
  if (outLen > 0) {
    return 1 if host_write_file(outPath, outLen, dataPtr, dataLen) < 0 else 0;
  }
  host_print(dataPtr, dataLen);
  return 0;
}

@unsafe
export function main(): i32 {
  arenaInit(64);
  let argc: i32 = host_arg_count();
  if (argc < 3) {
    let usage: ptr<u8> = "Usage: msx mo <flatten|fmu|hil|sim|lint> <file.mo> <ClassName> [--preserve-arrays] [--csv] [--lib <dir>] [-o <out>]\n" as ptr<u8>;
    host_eprint(usage as usize, 113);
    return 1;
  }

  let cmdBuf: usize = alloc(64);
  let cmdLen: i32 = host_arg_get(0, cmdBuf, 64);
  let fileBuf: usize = alloc(512);
  let fileLen: i32 = host_arg_get(1, fileBuf, 512);
  let clsBuf: usize = alloc(256);
  let clsLen: i32 = host_arg_get(2, clsBuf, 256);

  let arrMode: i32 = MO_ARRAY_SCALARIZE;
  let csvMode: bool = false;
  let simStop: f64 = 1.0;
  let simSteps: i32 = 200;
  let outBuf: usize = alloc(512);
  let outLen: i32 = 0;
  let libBuf: usize = alloc(512);
  let libLen: i32 = 0;

  {
    let argMark: usize = scratchMark();
    defer scratchReset(argMark);
    let argBuf: usize = scratchAlloc(512);
    let i: i32 = 3;
    while (i < argc) {
      let al: i32 = host_arg_get(i, argBuf, 512);
      if (strEqLit(argBuf, al, "--preserve-arrays" as ptr<u8>, 17)) {
        arrMode = MO_ARRAY_PRESERVE;
      } else if (strEqLit(argBuf, al, "--csv" as ptr<u8>, 5)) {
        csvMode = true;
      } else if (al > 7 && sliceEq(argBuf, 7, "--stop=" as usize, 7)) {
        simStop = parseF64Opt(argBuf, 7, al, 1.0);
      } else if (al > 8 && sliceEq(argBuf, 8, "--steps=" as usize, 8)) {
        simSteps = parseIntOpt(argBuf, 8, al, 200);
        if (simSteps <= 0) simSteps = 200;
      } else if (strEqLit(argBuf, al, "-o" as ptr<u8>, 2) && i + 1 < argc) {
        outLen = host_arg_get(i + 1, outBuf, 512);
        i += 2;
        continue;
      } else if (strEqLit(argBuf, al, "--lib" as ptr<u8>, 5) && i + 1 < argc) {
        libLen = host_arg_get(i + 1, libBuf, 512);
        i += 2;
        continue;
      }
      i += 1;
    }
  }

  let srcPtr: usize = 0;
  let srcLen: i32 = 0;
  let targetPtr: usize = clsBuf;
  let targetLen: i32 = clsLen;

  {
    let loadMark: usize = scratchMark();
    defer scratchReset(loadMark);
    let lenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
    let probeDir: usize = scratchAlloc(256);
    let isDirArg: bool = libLen <= 0 && host_list_dir(fileBuf, fileLen, probeDir, 256) > 0;
    if (libLen > 0 || isDirArg) {
      let dirP: usize = libBuf if libLen > 0 else fileBuf;
      let dirL: i32 = libLen if libLen > 0 else fileLen;
      let leafStartBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let leafLenBox: ptr<i32> = scratchAlloc(4) as ptr<i32>;
      let comb: usize = moLoadMslPackageSource(dirP, dirL, clsBuf, clsLen, leafStartBox, leafLenBox);
      if (libLen > 0) {
        let fileTmp: usize = readFileDynamic(fileBuf, fileLen, lenBox);
        if (lenBox[0] > 0 && fileTmp != 0) {
          stdBufByte(comb, 10);
          stdBufSlice(comb, fileTmp, lenBox[0]);
        }
      }
      srcPtr = stdBufDataPtr(comb);
      srcLen = stdBufLen(comb);
      if (srcLen <= 0) {
        let errMsg: ptr<u8> = "Error: failed to read Modelica package source\n" as ptr<u8>;
        host_eprint(errMsg as usize, 46);
        return 1;
      }
    } else {
      let srcBuf: usize = readFileDynamic(fileBuf, fileLen, lenBox);
      srcLen = lenBox[0];
      if (srcLen < 0 || srcBuf == 0) {
        let errMsg: ptr<u8> = "Error: failed to read Modelica source file\n" as ptr<u8>;
        host_eprint(errMsg as usize, 43);
        return 1;
      }
      srcPtr = srcBuf;
    }
  }

  let bp: usize = moFlattenClass(srcPtr, srcLen, targetPtr, targetLen, arrMode);
  let b: DaeBuilder = bp as DaeBuilder;

  if (strEqLit(cmdBuf, cmdLen, "lint" as ptr<u8>, 4)) {
    let dc: i32 = diagBufCount(b.diagBufPtr);
    if (dc > 0) {
      let dbuf: StdBuf = stdBufNew(256);
      for (let di: i32 = 0; di < dc; di += 1) {
        stdBufStr(dbuf, "M" as ptr<u8>);
        stdBufI32(dbuf, diagBufCode(b.diagBufPtr, di));
        stdBufStr(dbuf, ": " as ptr<u8>);
        stdBufSlice(dbuf, diagBufMsgPtr(b.diagBufPtr, di), diagBufMsgLen(b.diagBufPtr, di));
        stdBufStr(dbuf, "\n" as ptr<u8>);
      }
      emitOutput(outBuf, outLen, stdBufDataPtr(dbuf), stdBufLen(dbuf));
      return 1;
    }
    let okB: StdBuf = stdBufNew(16);
    stdBufStr(okB, "OK 0 diags\n" as ptr<u8>);
    return emitOutput(outBuf, outLen, stdBufDataPtr(okB), stdBufLen(okB));
  }

  dbSimplify(bp);

  if (strEqLit(cmdBuf, cmdLen, "flatten" as ptr<u8>, 7)) {
    let flatBuf: usize = daePrintFlatMo(bp);
    return emitOutput(outBuf, outLen, stdBufDataPtr(flatBuf), stdBufLen(flatBuf));
  }

  if (strEqLit(cmdBuf, cmdLen, "fmu" as ptr<u8>, 3)) {
    let xmlBuf: usize = daeEmitFmuXml(bp, "{msx-mo-guid}" as usize, 13);
    return emitOutput(outBuf, outLen, stdBufDataPtr(xmlBuf), stdBufLen(xmlBuf));
  }

  if (strEqLit(cmdBuf, cmdLen, "hil" as ptr<u8>, 3)) {
    let hilBuf: usize = daeEmitC99Hil(bp);
    return emitOutput(outBuf, outLen, stdBufDataPtr(hilBuf), stdBufLen(hilBuf));
  }

  if (strEqLit(cmdBuf, cmdLen, "sim" as ptr<u8>, 3)) {
    let mPtr: usize = daeBuilderToModel(bp);
    daeStructuralSimplify(mPtr);
    let nVars: i32 = daeActiveVarCount(mPtr);
    let allocVars: i32 = nVars if nVars > 64 else 64;
    let outStates: ptr<f64> = stdAlloc((simSteps + 1) * allocVars * 8) as ptr<f64>;
    let rc: i32 = daeSolve(mPtr, simStop, simSteps, outStates);
    if (rc < 0) return 1;
    if (csvMode) {
      let dt: f64 = simStop / (simSteps as f64);
      let csvB: usize = daeFormatCsv(bp, mPtr, outStates, simSteps, dt);
      return emitOutput(outBuf, outLen, stdBufDataPtr(csvB), stdBufLen(csvB));
    }
    let simB: StdBuf = stdBufNew(32);
    stdBufStr(simB, "OK solved=" as ptr<u8>);
    stdBufI32(simB, rc);
    stdBufStr(simB, "\n" as ptr<u8>);
    return emitOutput(outBuf, outLen, stdBufDataPtr(simB), stdBufLen(simB));
  }

  let unkMsg: ptr<u8> = "Error: unknown command (expected flatten|fmu|hil|sim|lint)\n" as ptr<u8>;
  host_eprint(unkMsg as usize, 59);
  return 1;
}
