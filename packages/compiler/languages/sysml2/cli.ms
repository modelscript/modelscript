// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone SysML v2 / KerML CLI compiled to WASM:
//   msx sysml <check|verify|info|flatten|sim|fmu|export|import> <file> [args...]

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
import {
  diagBufCode,
  diagBufCount,
  diagBufMsgLen,
  diagBufMsgPtr,
  diagBufNew,
  StdBuf as Buf,
  stdBufByte,
  stdBufDataPtr,
  stdBufI32,
  stdBufLen,
  stdBufNew,
  stdBufSlice,
  stdBufStr,
} from "../../std/text/buf";
import { truncF64 } from "../../std/math/elementary";
import { VerifyLevel } from "../../std/verify/verify-pipeline";
import { daeBuilderToModel, daeFormatCsv } from "../../std/dae/dae-builder";
import { daeActiveVarCount, daeSolve, daeStructuralSimplify } from "../../std/dae/dae-model";
import { daePrintFlatMo } from "../../std/dae/dae-printer";
import { daeEmitFmuXml } from "../../std/dae/fmu";
import { sysmlGlrCountCstErrors, sysmlGlrParseArena } from "./glr-tables";
import { sysmlAppendDirRecursive, sysmlLoadOrBuildStdlib, sysmlReadFileAlloc } from "./loader";
import { CST_ANON_LIST, CstArena } from "../../dsl/linear-cst";
import {
  SYM_USAGE,
  sysmlFinalizeTable,
  sysmlIndexArenaInto,
  sysmlIndexProgram,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymPtr,
  sysmlTableNewSized,
  SysmlSymEntry,
  SysmlTable,
} from "./indexer";
import { sysmlComputeSummary, SysmlPkgSummary } from "./queries";
import { sysmlRunStaticLints } from "./lints";
import { sysmlRunExtendedLints } from "./lints-extended";
import { sysmlEmitCtrfReport, sysmlEmitSarifReport, sysmlVerifyContracts } from "./verify/contracts";
import { sysmlVerifyActivities, sysmlVerifyDecisionTables, sysmlVerifySafetyChc, sysmlVerifyStateMachines } from "./verify/behavior";
import { sysmlAnalyzeFaultTree, sysmlRunDseSweep } from "./verify/hybrid";
import { sysmlExportNuXmv, sysmlExportSmtLib } from "./verify/exporters";
import { sysmlFalsifyRequirements } from "./verify/falsification";
import { sysmlFormalVerify } from "./verify/formal-bridge";
import { sysmlActivityCfa } from "./verify/activity-cfa";
import { sysmlProveRefinement, sysmlVerifyStl } from "./verify/advanced";
import { sysmlResolveVariations, sysmlExploreEventTrace } from "./variations";
import { sysmlSemanticDiff, sysmlTggSync } from "./diff";
import { sysmlExportSvg } from "./layout-svg";
import { sysmlEvalAttr, sysmlEvalFormatUnit, SysmlEvalVal } from "./evaluator";
import { sysmlViewBom, sysmlViewIcd, sysmlViewRtm } from "./views";
import { sysmlSpatialCheck, sysmlSpatialExportGltf, sysmlSpatialExportObj, sysmlSpatialMassProps } from "./spatial";
import { sysmlParseF64Slice } from "./expr-ir";
import { sysmlLowerToDae } from "./lower-dae";
import { sysmlToModelicaSource } from "./polyglot";
import {
  sysmlExportApiV2Commit,
  sysmlExportApiV2Elements,
  sysmlExportKparManifest,
  sysmlExportKparZip,
  sysmlExportSspManifest,
  sysmlExportSysmlx,
  sysmlExportXmi,
  sysmlImportKparZip,
  sysmlImportSysmlx,
} from "./interchange";
import { sysmlFormatSource } from "./formatter";
import { sysmlExportDot, sysmlExportMermaid, sysmlExportPlantUml } from "./diagram";

function strEqLit(p: usize, len: i32, lit: ptr<u8>, litLen: i32): bool {
  return sliceEq(p, len, lit as usize, litLen);
}

function startsWith(p: usize, len: i32, pfx: ptr<u8>, pfxLen: i32): bool {
  if (len < pfxLen) return false;
  return sliceEq(p, pfxLen, pfx as usize, pfxLen);
}

function emitOut(outPath: usize, outLen: i32, dataPtr: usize, dataLen: i32): i32 {
  if (outLen > 0) {
    return 1 if host_write_file(outPath, outLen, dataPtr, dataLen) < 0 else 0;
  }
  host_print(dataPtr, dataLen);
  return 0;
}

function endsWithModelExt(p: usize, len: i32): bool {
  if (len > 6) {
    let b0: i32 = load<u8>(p + ((len - 6) as usize)) as i32;
    let b1: i32 = load<u8>(p + ((len - 5) as usize)) as i32;
    let b2: i32 = load<u8>(p + ((len - 4) as usize)) as i32;
    let b3: i32 = load<u8>(p + ((len - 3) as usize)) as i32;
    let b4: i32 = load<u8>(p + ((len - 2) as usize)) as i32;
    let b5: i32 = load<u8>(p + ((len - 1) as usize)) as i32;
    if (b0 == 46 && b1 == 115 && b2 == 121 && b3 == 115 && b4 == 109 && b5 == 108) return true; // .sysml
    if (b0 == 46 && b1 == 107 && b2 == 101 && b3 == 114 && b4 == 109 && b5 == 108) return true; // .kerml
  }
  return false;
}

function emitCliF64(b: usize, val: f64): void {
  if (val != val || val > 1e15 || val < -1e15) {
    stdBufStr(b, "0" as ptr<u8>);
    return;
  }
  if (val == 0.0) {
    stdBufByte(b, 48);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(b, 45);
    v = -v;
  }
  let intPart: i64 = v as i64;
  let frac: f64 = v - (intPart as f64);
  if (frac < 0.0 && intPart > 0) {
    intPart -= 1;
    frac = v - (intPart as f64);
  }
  let fracPart: i32 = (frac * 1000000.0 + 0.5) as i32;
  if (fracPart >= 1000000) {
    intPart += 1;
    fracPart -= 1000000;
  }
  if (intPart == 0) {
    stdBufByte(b, 48);
  } else {
    let tmp: ptr<u8> = stdAlloc(24) as ptr<u8>;
    let k: i32 = 0;
    let ip: i64 = intPart;
    while (ip > 0) {
      tmp[k] = (48 + ((ip % 10) as i32)) as u8;
      k += 1;
      ip = ip / 10;
    }
    while (k > 0) {
      k -= 1;
      stdBufByte(b, tmp[k] as i32);
    }
  }
  if (fracPart > 0) {
    stdBufByte(b, 46);
    let div: i32 = 100000;
    while (div > 0 && fracPart > 0) {
      let d: i32 = fracPart / div;
      stdBufByte(b, 48 + d);
      fracPart = fracPart % div;
      div = div / 10;
    }
  }
}

@unsafe
function copyBytes(dst: usize, src: usize, len: i32): void {
  if (dst == 0 || src == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
  }
}

struct CliFileList {
  fileBuf: usize;
  fileLen: i32;
  extraPtrs: ptr<usize>;
  extraLens: ptr<i32>;
  extraCount: i32;
  extraCap: i32;
}

@unsafe
function addModelFile(fl: CliFileList, pathPtr: usize, pathLen: i32): void {
  if (pathPtr == 0 || pathLen <= 0) return;
  if (fl.fileLen == 0 && pathLen < 512) {
    copyBytes(fl.fileBuf, pathPtr, pathLen);
    store<u8>(fl.fileBuf + (pathLen as usize), 0u8);
    fl.fileLen = pathLen;
    return;
  }
  if (fl.extraCount >= fl.extraCap) {
    let newCap: i32 = fl.extraCap * 2 if fl.extraCap > 0 else 64;
    let newPtrs: ptr<usize> = stdAlloc(newCap * 8) as ptr<usize>;
    let newLens: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
    for (let k: i32 = 0; k < fl.extraCount; k += 1) {
      newPtrs[k] = fl.extraPtrs[k];
      newLens[k] = fl.extraLens[k];
    }
    fl.extraPtrs = newPtrs;
    fl.extraLens = newLens;
    fl.extraCap = newCap;
  }
  let ep: usize = stdAlloc(pathLen + 1);
  copyBytes(ep, pathPtr, pathLen);
  store<u8>(ep + (pathLen as usize), 0u8);
  fl.extraPtrs[fl.extraCount] = ep;
  fl.extraLens[fl.extraCount] = pathLen;
  fl.extraCount += 1;
}

@unsafe
function collectDirFiles(fl: CliFileList, dirPtr: usize, dirLen: i32): i32 {
  if (dirPtr == 0 || dirLen <= 0) return 0;
  let mark: usize = scratchMark();
  let listCap: i32 = 131072;
  let listBuf: usize = scratchAlloc(listCap);
  let nb: i32 = host_list_dir(dirPtr, dirLen, listBuf, listCap);
  if (nb <= 0) {
    scratchReset(mark);
    return 0;
  }
  let hasTrailSlash: bool = (load<u8>(dirPtr + ((dirLen - 1) as usize)) as i32) == 47;
  let added: i32 = 0;
  let idx: i32 = 0;
  while (idx < nb) {
    let eEnd: i32 = idx;
    while (eEnd < nb && (load<u8>(listBuf + (eEnd as usize)) as i32) != 10) eEnd += 1;
    let eLen: i32 = eEnd - idx;
    if (eLen > 1) {
      let lastCh: i32 = load<u8>(listBuf + ((eEnd - 1) as usize)) as i32;
      let fpB: StdBuf = stdBufNew(dirLen + eLen + 4);
      stdBufSlice(fpB, dirPtr, dirLen);
      if (!hasTrailSlash) stdBufByte(fpB, 47);
      if (lastCh == 47) {
        stdBufSlice(fpB, listBuf + (idx as usize), eLen - 1);
        added += collectDirFiles(fl, stdBufDataPtr(fpB), stdBufLen(fpB));
      } else if (endsWithModelExt(listBuf + (idx as usize), eLen)) {
        stdBufSlice(fpB, listBuf + (idx as usize), eLen);
        addModelFile(fl, stdBufDataPtr(fpB), stdBufLen(fpB));
        added += 1;
      }
    }
    idx = eEnd + 1;
  }
  scratchReset(mark);
  return added;
}

@unsafe
export function main(): i32 {
  arenaInit(64);
  let argc: i32 = host_arg_count();
  if (argc < 2) {
    let usage: ptr<u8> = "Usage: msx sysml <check|verify|falsify|prove|cfa|eval|table|spatial|kpar|fmt|info|flatten|sim|fmu|export|import> <file> [options] [-o <out>]\n" as ptr<u8>;
    host_eprint(usage as usize, 138);
    return 1;
  }

  let cmdBuf: usize = alloc(64);
  let cmdLen: i32 = host_arg_get(0, cmdBuf, 64);

  let flPtr: usize = stdAlloc(sizeof(CliFileList));
  let fl: CliFileList = (flPtr as CliFileList);
  fl.fileBuf = alloc(512);
  fl.fileLen = 0;
  fl.extraCap = 64;
  fl.extraPtrs = stdAlloc(fl.extraCap * 8) as ptr<usize>;
  fl.extraLens = stdAlloc(fl.extraCap * 4) as ptr<i32>;
  fl.extraCount = 0;

  let targetBuf: usize = alloc(256);
  let targetLen: i32 = 0;
  let outBuf: usize = alloc(512);
  let outLen: i32 = 0;
  let stdlibBuf: usize = alloc(512);
  let stdlibLen: i32 = 0;
  let fmtBuf: usize = alloc(32);
  let fmtLen: i32 = 0;
  let sarifBuf: usize = alloc(512);
  let sarifLen: i32 = 0;
  let ctrfBuf: usize = alloc(512);
  let ctrfLen: i32 = 0;
  let withStdlib: bool = false;
  let extendedLints: bool = false;
  let csvMode: bool = false;
  let tableKind: i32 = 0;   // 0=bom, 1=rtm, 2=icd
  let spatialMode: i32 = 0; // 0=clearance, 1=obj, 2=gltf, 3=mass
  let kparMode: i32 = 0;    // 0=export-zip, 1=import-zip, 2=api-v2-commit, 3=api-v2-elements
  let tggMode: bool = false;
  let traceMode: bool = false;
  let level: VerifyLevel = VerifyLevel.Standard;

  let argBuf: usize = alloc(512);
  let i: i32 = 1;
  while (i < argc) {
    let al: i32 = host_arg_get(i, argBuf, 512);
    if (strEqLit(argBuf, al, "--with-stdlib" as ptr<u8>, 13)) {
      withStdlib = true;
    } else if (strEqLit(argBuf, al, "--extended" as ptr<u8>, 10)) {
      extendedLints = true;
    } else if (strEqLit(argBuf, al, "--csv" as ptr<u8>, 5)) {
      csvMode = true;
    } else if (strEqLit(argBuf, al, "--bom" as ptr<u8>, 5)) {
      tableKind = 0;
    } else if (strEqLit(argBuf, al, "--rtm" as ptr<u8>, 5)) {
      tableKind = 1;
    } else if (strEqLit(argBuf, al, "--icd" as ptr<u8>, 5)) {
      tableKind = 2;
    } else if (strEqLit(argBuf, al, "--clearance" as ptr<u8>, 11)) {
      spatialMode = 0;
    } else if (strEqLit(argBuf, al, "--obj" as ptr<u8>, 5)) {
      spatialMode = 1;
    } else if (strEqLit(argBuf, al, "--gltf" as ptr<u8>, 6)) {
      spatialMode = 2;
    } else if (strEqLit(argBuf, al, "--mass" as ptr<u8>, 6)) {
      spatialMode = 3;
    } else if (strEqLit(argBuf, al, "--export" as ptr<u8>, 8)) {
      kparMode = 0;
    } else if (strEqLit(argBuf, al, "--import" as ptr<u8>, 8)) {
      kparMode = 1;
    } else if (strEqLit(argBuf, al, "--api-v2" as ptr<u8>, 8)) {
      kparMode = 2;
    } else if (strEqLit(argBuf, al, "--elements" as ptr<u8>, 10)) {
      kparMode = 3;
    } else if (strEqLit(argBuf, al, "--tgg" as ptr<u8>, 5)) {
      tggMode = true;
    } else if (strEqLit(argBuf, al, "--traces" as ptr<u8>, 8)) {
      traceMode = true;
    } else if (strEqLit(argBuf, al, "--dir" as ptr<u8>, 5) && i + 1 < argc) {
      let dirLen: i32 = host_arg_get(i + 1, argBuf, 512);
      collectDirFiles(fl, argBuf, dirLen);
      i += 2;
      continue;
    } else if (startsWith(argBuf, al, "--dir=" as ptr<u8>, 6)) {
      let dirLen: i32 = al - 6;
      let dp: usize = stdAlloc(dirLen + 1);
      copyBytes(dp, argBuf + 6, dirLen);
      store<u8>(dp + (dirLen as usize), 0u8);
      collectDirFiles(fl, dp, dirLen);
    } else if (startsWith(argBuf, al, "--stdlib=" as ptr<u8>, 9)) {
      withStdlib = true;
      stdlibLen = al - 9;
      copyBytes(stdlibBuf, argBuf + 9, stdlibLen);
    } else if (startsWith(argBuf, al, "--format=" as ptr<u8>, 9)) {
      fmtLen = al - 9;
      copyBytes(fmtBuf, argBuf + 9, fmtLen);
    } else if (startsWith(argBuf, al, "--sarif=" as ptr<u8>, 8)) {
      sarifLen = al - 8;
      copyBytes(sarifBuf, argBuf + 8, sarifLen);
    } else if (startsWith(argBuf, al, "--ctrf=" as ptr<u8>, 7)) {
      ctrfLen = al - 7;
      copyBytes(ctrfBuf, argBuf + 7, ctrfLen);
    } else if (startsWith(argBuf, al, "--level=" as ptr<u8>, 8)) {
      if (strEqLit(argBuf + 8, al - 8, "fast" as ptr<u8>, 4)) level = VerifyLevel.Fast;
      else if (strEqLit(argBuf + 8, al - 8, "exhaustive" as ptr<u8>, 10)) level = VerifyLevel.Exhaustive;
    } else if (strEqLit(argBuf, al, "-o" as ptr<u8>, 2) && i + 1 < argc) {
      outLen = host_arg_get(i + 1, outBuf, 512);
      i += 2;
      continue;
    } else if (!startsWith(argBuf, al, "-" as ptr<u8>, 1)) {
      if (fl.fileLen == 0) {
        copyBytes(fl.fileBuf, argBuf, al);
        store<u8>(fl.fileBuf + (al as usize), 0u8);
        fl.fileLen = al;
      } else if (endsWithModelExt(argBuf, al)) {
        addModelFile(fl, argBuf, al);
      } else if (targetLen == 0) {
        targetLen = al;
        copyBytes(targetBuf, argBuf, targetLen);
      }
    }
    i += 1;
  }

  let fileBuf: usize = fl.fileBuf;
  let fileLen: i32 = fl.fileLen;
  let lenBox: ptr<i32> = alloc(4) as ptr<i32>;
  let fileSrc: usize = sysmlReadFileAlloc(fileBuf, fileLen, lenBox) if fileLen > 0 else 0;
  let fileSrcLen: i32 = lenBox[0] if fileLen > 0 else 0;
  if (fileSrcLen <= 0 || fileSrc == 0) {
    let errM: ptr<u8> = "Error: failed to read SysML/KerML input file\n" as ptr<u8>;
    host_eprint(errM as usize, 45);
    return 1;
  }

  // Handle `import <file.sysmlx>`, `kpar --import <file.kpar>`, `kpar --export <file.sysml>`, & `fmt <file.sysml>` directly
  if (strEqLit(cmdBuf, cmdLen, "import" as ptr<u8>, 6)) {
    let impB: usize = sysmlImportSysmlx(fileSrc, fileSrcLen);
    return emitOut(outBuf, outLen, stdBufDataPtr(impB), stdBufLen(impB));
  }
  if (strEqLit(cmdBuf, cmdLen, "kpar" as ptr<u8>, 4) && kparMode == 1) {
    let kSrcB: StdBuf = stdBufNew(1024);
    let kMetaB: StdBuf = stdBufNew(512);
    let rc: i32 = sysmlImportKparZip(fileSrc as ptr<u8>, fileSrcLen, kSrcB as ptr<Buf>, kMetaB as ptr<Buf>);
    if (rc < 0) return 1;
    return emitOut(outBuf, outLen, stdBufDataPtr(kSrcB), stdBufLen(kSrcB));
  }
  if (strEqLit(cmdBuf, cmdLen, "kpar" as ptr<u8>, 4) && kparMode == 0) {
    let kzB: StdBuf = stdBufNew(fileSrcLen + 1024);
    let mnPtr: ptr<u8> = (targetBuf if targetLen > 0 else ("SysMLModel" as usize)) as ptr<u8>;
    let mnLen: i32 = targetLen if targetLen > 0 else 10;
    let rc: i32 = sysmlExportKparZip(fileSrc as ptr<u8>, fileSrcLen, mnPtr, mnLen, kzB as ptr<Buf>);
    if (rc < 0) return 1;
    return emitOut(outBuf, outLen, stdBufDataPtr(kzB), stdBufLen(kzB));
  }
  if (strEqLit(cmdBuf, cmdLen, "fmt" as ptr<u8>, 3)) {
    let fmtB: usize = sysmlFormatSource(fileSrc, fileSrcLen, 2);
    return emitOut(outBuf, outLen, stdBufDataPtr(fmtB), stdBufLen(fmtB));
  }

  let arenaPtr: usize = sysmlGlrParseArena(fileSrc, fileSrcLen);

  // Handle `diff <a.sysml> <b.sysml> [--tgg]` directly on two separate tables
  if (strEqLit(cmdBuf, cmdLen, "diff" as ptr<u8>, 4) || strEqLit(cmdBuf, cmdLen, "tgg" as ptr<u8>, 3)) {
    if (fl.extraCount <= 0) {
      let dm: ptr<u8> = "Error: diff requires two model files\n" as ptr<u8>;
      host_eprint(dm as usize, 37);
      return 1;
    }
    let bSrc: usize = sysmlReadFileAlloc(fl.extraPtrs[0], fl.extraLens[0], lenBox);
    if (bSrc == 0 || lenBox[0] <= 0) return 1;
    let bArena: usize = sysmlGlrParseArena(bSrc, lenBox[0]);
    let tpA: usize = sysmlIndexProgram(arenaPtr, 1);
    let tpB: usize = sysmlIndexProgram(bArena, 2);
    let dbuf: StdBuf = stdBufNew(1024);
    let rc: i32 = 0;
    if (tggMode || strEqLit(cmdBuf, cmdLen, "tgg" as ptr<u8>, 3) || strEqLit(fmtBuf, fmtLen, "tgg" as ptr<u8>, 3)) {
      rc = sysmlTggSync(tpA as ptr<SysmlTable>, tpB as ptr<SysmlTable>, dbuf as ptr<Buf>);
    } else {
      rc = sysmlSemanticDiff(tpA as ptr<SysmlTable>, tpB as ptr<SysmlTable>, dbuf as ptr<Buf>);
    }
    stdBufByte(dbuf, 10);
    emitOut(outBuf, outLen, stdBufDataPtr(dbuf), stdBufLen(dbuf));
    return 1 if rc < 0 else 0;
  }
  let parseErrs: i32 = sysmlGlrCountCstErrors(arenaPtr);
  let tp: usize = 0;
  if (withStdlib || fl.extraCount > 0) {
    let stdArena: usize = 0;
    let nodeHint: i32 = (arenaPtr as CstArena).nodeCount if arenaPtr != 0 else 0;
    if (withStdlib) {
      let stdBuf: usize = sysmlLoadOrBuildStdlib(stdlibBuf, stdlibLen);
      if (stdBufLen(stdBuf) > 0) {
        stdArena = sysmlGlrParseArena(stdBufDataPtr(stdBuf), stdBufLen(stdBuf));
        if (stdArena != 0) nodeHint += (stdArena as CstArena).nodeCount;
      }
    }
    let extraArenas: ptr<usize> = (stdAlloc(fl.extraCount * 8) as ptr<usize>) if fl.extraCount > 0 else (0 as ptr<usize>);
    for (let k: i32 = 0; k < fl.extraCount; k += 1) {
      extraArenas[k] = 0;
      let exSrc: usize = sysmlReadFileAlloc(fl.extraPtrs[k], fl.extraLens[k], lenBox);
      if (exSrc != 0 && lenBox[0] > 0) {
        let exArena: usize = sysmlGlrParseArena(exSrc, lenBox[0]);
        extraArenas[k] = exArena;
        parseErrs += sysmlGlrCountCstErrors(exArena);
        if (exArena != 0) nodeHint += (exArena as CstArena).nodeCount;
      }
    }
    tp = sysmlTableNewSized(arenaPtr, nodeHint if nodeHint > 4096 else 16000);
    if (stdArena != 0) sysmlIndexArenaInto(tp, stdArena, 0);
    sysmlIndexArenaInto(tp, arenaPtr, 1);
    for (let k: i32 = 0; k < fl.extraCount; k += 1) {
      if (extraArenas[k] != 0) {
        sysmlIndexArenaInto(tp, extraArenas[k], 2 + k);
      }
    }
    sysmlFinalizeTable(tp);
  } else {
    tp = sysmlIndexProgram(arenaPtr, 1);
  }
  let tbl: SysmlTable = (tp as SysmlTable);

  if (strEqLit(cmdBuf, cmdLen, "info" as ptr<u8>, 4)) {
    let sp: usize = sysmlComputeSummary(tp);
    let sm: SysmlPkgSummary = (sp as SysmlPkgSummary);
    let b: StdBuf = stdBufNew(256);
    stdBufStr(b, "packages=" as ptr<u8>);
    stdBufI32(b, sm.pkgCount);
    stdBufStr(b, " defs=" as ptr<u8>);
    stdBufI32(b, sm.defCount);
    stdBufStr(b, " usages=" as ptr<u8>);
    stdBufI32(b, sm.usageCount);
    stdBufStr(b, " ports=" as ptr<u8>);
    stdBufI32(b, sm.portCount);
    stdBufStr(b, " requirements=" as ptr<u8>);
    stdBufI32(b, sm.reqCount);
    stdBufStr(b, " states=" as ptr<u8>);
    stdBufI32(b, sm.stateCount);
    stdBufStr(b, " constraints=" as ptr<u8>);
    stdBufI32(b, sm.constraintCount);
    stdBufStr(b, " actions=" as ptr<u8>);
    stdBufI32(b, sm.actionCount);
    stdBufStr(b, " rels=" as ptr<u8>);
    stdBufI32(b, tbl.relCount);
    stdBufStr(b, " parseErrs=" as ptr<u8>);
    stdBufI32(b, parseErrs);
    stdBufByte(b, 10);
    return emitOut(outBuf, outLen, stdBufDataPtr(b), stdBufLen(b));
  }

  let isCheck: bool = strEqLit(cmdBuf, cmdLen, "check" as ptr<u8>, 5);
  let isVerify: bool = strEqLit(cmdBuf, cmdLen, "verify" as ptr<u8>, 6);
  let isFalsify: bool = strEqLit(cmdBuf, cmdLen, "falsify" as ptr<u8>, 7);
  if (isCheck || isVerify || isFalsify) {
    let diagBufPtr: usize = diagBufNew(0, 512);
    if (isFalsify) {
      sysmlFalsifyRequirements(tp, diagBufPtr);
    } else {
      sysmlRunStaticLints(tp, diagBufPtr);
      if (extendedLints) sysmlRunExtendedLints(tp, diagBufPtr);
    }
    if (isVerify) {
      sysmlVerifyContracts(tp, diagBufPtr, level);
      sysmlVerifyStateMachines(tp, diagBufPtr);
      sysmlVerifyActivities(tp, diagBufPtr);
      sysmlVerifyDecisionTables(tp, diagBufPtr);
      if (level == VerifyLevel.Exhaustive) {
        sysmlVerifySafetyChc(0.0, 0.0, 100.0, diagBufPtr);
      }
    }

    if (sarifLen > 0) {
      let sBuf: usize = sysmlEmitSarifReport(diagBufPtr, fileBuf, fileLen);
      host_write_file(sarifBuf, sarifLen, stdBufDataPtr(sBuf), stdBufLen(sBuf));
    }
    if (ctrfLen > 0) {
      let cBuf: usize = sysmlEmitCtrfReport(diagBufPtr);
      host_write_file(ctrfBuf, ctrfLen, stdBufDataPtr(cBuf), stdBufLen(cBuf));
    }

    let dc: i32 = diagBufCount(diagBufPtr);
    let out: StdBuf = stdBufNew(512);
    let hasErr: bool = false;
    for (let di: i32 = 0; di < dc; di += 1) {
      let code: i32 = diagBufCode(diagBufPtr, di);
      if (code == 1001 || (code >= 2002 && code <= 3999) || code == 4001 || code >= 5000) {
        hasErr = true;
      }
      stdBufStr(out, "SYSML" as ptr<u8>);
      stdBufI32(out, code);
      stdBufStr(out, ": " as ptr<u8>);
      stdBufSlice(out, diagBufMsgPtr(diagBufPtr, di), diagBufMsgLen(diagBufPtr, di));
      stdBufByte(out, 10);
    }
    if (dc == 0) {
      stdBufStr(out, "OK 0 diagnostics" as ptr<u8>);
      stdBufByte(out, 10);
    }
    emitOut(outBuf, outLen, stdBufDataPtr(out), stdBufLen(out));
    return 1 if hasErr else 0;
  }

  if (strEqLit(cmdBuf, cmdLen, "dse" as ptr<u8>, 3)) {
    let pName: usize = targetBuf if targetLen > 0 else ("mass" as usize);
    let pLen: i32 = targetLen if targetLen > 0 else 4;
    let bestBox: ptr<f64> = alloc(8) as ptr<f64>;
    let feas: i32 = sysmlRunDseSweep(tp, pName, pLen, 0.0, 100.0, 20, bestBox);
    let faults: i32 = sysmlAnalyzeFaultTree(tp);
    let db: StdBuf = stdBufNew(128);
    stdBufStr(db, "feasible=" as ptr<u8>);
    stdBufI32(db, feas);
    stdBufStr(db, " faults=" as ptr<u8>);
    stdBufI32(db, faults);
    stdBufByte(db, 10);
    return emitOut(outBuf, outLen, stdBufDataPtr(db), stdBufLen(db));
  }

  if (strEqLit(cmdBuf, cmdLen, "export" as ptr<u8>, 6)) {
    let eb: usize = 0;
    if (strEqLit(fmtBuf, fmtLen, "ssp" as ptr<u8>, 3)) eb = sysmlExportSspManifest(tp);
    else if (strEqLit(fmtBuf, fmtLen, "mo" as ptr<u8>, 2)) eb = sysmlToModelicaSource(tp);
    else if (strEqLit(fmtBuf, fmtLen, "xmi" as ptr<u8>, 3)) eb = sysmlExportXmi(tp);
    else if (strEqLit(fmtBuf, fmtLen, "kpar" as ptr<u8>, 4)) eb = sysmlExportKparManifest(tp);
    else if (strEqLit(fmtBuf, fmtLen, "smt2" as ptr<u8>, 4)) eb = sysmlExportSmtLib(tp);
    else if (strEqLit(fmtBuf, fmtLen, "nuxmv" as ptr<u8>, 5)) eb = sysmlExportNuXmv(tp);
    else if (strEqLit(fmtBuf, fmtLen, "mermaid" as ptr<u8>, 7)) eb = sysmlExportMermaid(tp);
    else if (strEqLit(fmtBuf, fmtLen, "plantuml" as ptr<u8>, 8)) eb = sysmlExportPlantUml(tp);
    else if (strEqLit(fmtBuf, fmtLen, "dot" as ptr<u8>, 3)) eb = sysmlExportDot(tp);
    else eb = sysmlExportSysmlx(tp);
    return emitOut(outBuf, outLen, stdBufDataPtr(eb), stdBufLen(eb));
  }

  if (strEqLit(cmdBuf, cmdLen, "flatten" as ptr<u8>, 7) || strEqLit(cmdBuf, cmdLen, "fmu" as ptr<u8>, 3) || strEqLit(cmdBuf, cmdLen, "sim" as ptr<u8>, 3)) {
    let bp: usize = sysmlLowerToDae(tp, targetBuf, targetLen);
    if (strEqLit(cmdBuf, cmdLen, "flatten" as ptr<u8>, 7)) {
      let fb: usize = daePrintFlatMo(bp);
      return emitOut(outBuf, outLen, stdBufDataPtr(fb), stdBufLen(fb));
    }
    if (strEqLit(cmdBuf, cmdLen, "fmu" as ptr<u8>, 3)) {
      let xb: usize = daeEmitFmuXml(bp, "{msx-sysml2-guid}" as usize, 17);
      return emitOut(outBuf, outLen, stdBufDataPtr(xb), stdBufLen(xb));
    }
    let mPtr: usize = daeBuilderToModel(bp);
    daeStructuralSimplify(mPtr);
    let nVars: i32 = daeActiveVarCount(mPtr);
    let allocVars: i32 = nVars if nVars > 64 else 64;
    let steps: i32 = 100;
    let stopT: f64 = 1.0;
    let outStates: ptr<f64> = stdAlloc((steps + 1) * allocVars * 8) as ptr<f64>;
    let rc: i32 = daeSolve(mPtr, stopT, steps, outStates);
    if (rc < 0) return 1;
    if (csvMode) {
      let cb: usize = daeFormatCsv(bp, mPtr, outStates, steps, stopT / (steps as f64));
      return emitOut(outBuf, outLen, stdBufDataPtr(cb), stdBufLen(cb));
    }
    let sb: StdBuf = stdBufNew(64);
    stdBufStr(sb, "OK solved=" as ptr<u8>);
    stdBufI32(sb, rc);
    stdBufStr(sb, " vars=" as ptr<u8>);
    stdBufI32(sb, nVars);
    stdBufByte(sb, 10);
    return emitOut(outBuf, outLen, stdBufDataPtr(sb), stdBufLen(sb));
  }

  if (strEqLit(cmdBuf, cmdLen, "eval" as ptr<u8>, 4)) {
    let eb: StdBuf = stdBufNew(512);
    let evBox: usize = stdAlloc(sizeof(SysmlEvalVal));
    let ev: SysmlEvalVal = (evBox as SysmlEvalVal);
    for (let si: i32 = 0; si < tbl.symCount; si += 1) {
      let se: SysmlSymEntry = ((sysmlSymPtr(tp, si)) as SysmlSymEntry);
      if (se.kind != SYM_USAGE || se.valCstId < 0 || se.nameId < 0) continue;
      let np: usize = sysmlStrPtr(tp, se.nameId);
      let nl: i32 = sysmlStrLen(tp, se.nameId);
      if (targetLen > 0 && !sliceEq(np, nl, targetBuf, targetLen)) continue;
      if (sysmlEvalAttr(tp as ptr<SysmlTable>, si, evBox as ptr<SysmlEvalVal>) != 0) {
        stdBufSlice(eb, np, nl);
        stdBufStr(eb, " = " as ptr<u8>);
        if (ev.isBool != 0) {
          stdBufStr(eb, ("true" if ev.val != 0.0 else "false") as ptr<u8>);
        } else {
          emitCliF64(eb, ev.val);
          if (ev.hasUnit != 0 && ev.unitPtr != 0) {
            stdBufStr(eb, " [" as ptr<u8>);
            sysmlEvalFormatUnit(ev.unitPtr, eb);
            stdBufByte(eb, 93);
          }
        }
        stdBufByte(eb, 10);
      }
    }
    return emitOut(outBuf, outLen, stdBufDataPtr(eb), stdBufLen(eb));
  }

  if (strEqLit(cmdBuf, cmdLen, "table" as ptr<u8>, 5)) {
    let tb: StdBuf = stdBufNew(1024);
    let csvFlag: i32 = 1 if csvMode || strEqLit(fmtBuf, fmtLen, "csv" as ptr<u8>, 3) else 0;
    if (tableKind == 1) sysmlViewRtm(tp as ptr<SysmlTable>, csvFlag, tb as ptr<Buf>);
    else if (tableKind == 2) sysmlViewIcd(tp as ptr<SysmlTable>, csvFlag, tb as ptr<Buf>);
    else sysmlViewBom(tp as ptr<SysmlTable>, csvFlag, tb as ptr<Buf>);
    stdBufByte(tb, 10);
    return emitOut(outBuf, outLen, stdBufDataPtr(tb), stdBufLen(tb));
  }

  if (strEqLit(cmdBuf, cmdLen, "prove" as ptr<u8>, 5)) {
    let pb: StdBuf = stdBufNew(1024);
    let rc: i32 = sysmlFormalVerify(tp as ptr<SysmlTable>, pb as ptr<Buf>);
    stdBufByte(pb, 10);
    emitOut(outBuf, outLen, stdBufDataPtr(pb), stdBufLen(pb));
    return 1 if rc < 0 else 0;
  }

  if (strEqLit(cmdBuf, cmdLen, "cfa" as ptr<u8>, 3)) {
    let cb: StdBuf = stdBufNew(1024);
    let rc: i32 = sysmlActivityCfa(tp as ptr<SysmlTable>, cb as ptr<Buf>);
    stdBufByte(cb, 10);
    emitOut(outBuf, outLen, stdBufDataPtr(cb), stdBufLen(cb));
    return 1 if rc < 0 else 0;
  }

  if (strEqLit(cmdBuf, cmdLen, "spatial" as ptr<u8>, 7)) {
    let sbPtr: StdBuf = stdBufNew(2048);
    if (spatialMode == 1) sysmlSpatialExportObj(tp as ptr<SysmlTable>, sbPtr as ptr<Buf>);
    else if (spatialMode == 2) sysmlSpatialExportGltf(tp as ptr<SysmlTable>, sbPtr as ptr<Buf>);
    else if (spatialMode == 3) sysmlSpatialMassProps(tp as ptr<SysmlTable>, sbPtr as ptr<Buf>);
    else sysmlSpatialCheck(tp as ptr<SysmlTable>, sbPtr as ptr<Buf>);
    stdBufByte(sbPtr, 10);
    return emitOut(outBuf, outLen, stdBufDataPtr(sbPtr), stdBufLen(sbPtr));
  }

  if (strEqLit(cmdBuf, cmdLen, "kpar" as ptr<u8>, 4)) {
    let kb: StdBuf = stdBufNew(2048);
    if (kparMode == 3) {
      sysmlExportApiV2Elements(tp as ptr<SysmlTable>, kb as ptr<Buf>);
    } else {
      let pidPtr: ptr<u8> = (targetBuf if targetLen > 0 else ("sysml2-project" as usize)) as ptr<u8>;
      let pidLen: i32 = targetLen if targetLen > 0 else 14;
      sysmlExportApiV2Commit(tp as ptr<SysmlTable>, pidPtr, pidLen, kb as ptr<Buf>);
    }
    stdBufByte(kb, 10);
    return emitOut(outBuf, outLen, stdBufDataPtr(kb), stdBufLen(kb));
  }

  if (strEqLit(cmdBuf, cmdLen, "variations" as ptr<u8>, 10)) {
    let vb: StdBuf = stdBufNew(1024);
    let rc: i32 = sysmlExploreEventTrace(tp as ptr<SysmlTable>, 16, vb as ptr<Buf>) if traceMode else sysmlResolveVariations(tp as ptr<SysmlTable>, vb as ptr<Buf>);
    stdBufByte(vb, 10);
    emitOut(outBuf, outLen, stdBufDataPtr(vb), stdBufLen(vb));
    return 1 if rc < 0 else 0;
  }

  if (strEqLit(cmdBuf, cmdLen, "stl" as ptr<u8>, 3)) {
    let sb: StdBuf = stdBufNew(1024);
    let rc: i32 = sysmlVerifyStl(tp as ptr<SysmlTable>, 2.0, 0.1, sb as ptr<Buf>);
    stdBufByte(sb, 10);
    emitOut(outBuf, outLen, stdBufDataPtr(sb), stdBufLen(sb));
    return 1 if rc < 0 else 0;
  }

  if (strEqLit(cmdBuf, cmdLen, "refine" as ptr<u8>, 6)) {
    let rb: StdBuf = stdBufNew(1024);
    let rc: i32 = sysmlProveRefinement(tp as ptr<SysmlTable>, rb as ptr<Buf>);
    stdBufByte(rb, 10);
    emitOut(outBuf, outLen, stdBufDataPtr(rb), stdBufLen(rb));
    return 1 if rc < 0 else 0;
  }

  if (strEqLit(cmdBuf, cmdLen, "svg" as ptr<u8>, 3)) {
    let gb: StdBuf = stdBufNew(4096);
    let rc: i32 = sysmlExportSvg(tp as ptr<SysmlTable>, gb as ptr<Buf>);
    stdBufByte(gb, 10);
    emitOut(outBuf, outLen, stdBufDataPtr(gb), stdBufLen(gb));
    return 1 if rc < 0 else 0;
  }

  let unk: ptr<u8> = "Error: unknown command (expected check|verify|falsify|prove|cfa|eval|table|spatial|kpar|variations|diff|stl|refine|svg|fmt|info|flatten|sim|fmu|export|import)\n" as ptr<u8>;
  host_eprint(unk as usize, 150);
  return 1;
}
