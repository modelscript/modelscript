// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-hosted ModelScript compiler (`msc`) CLI entrypoint and pipeline driver.
// Supports:
//   msc <input.ms> [-o <out.wasm>]   Compile to WebAssembly
//   msc check <input.ms>             Parse, elaborate, and typecheck without codegen
import { alloc, arenaAllocatedBytes, arenaInit, scratchAllocatedBytes, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { readFileToStringView, writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { argumentCount, getArgument } from "@modelscript/std/sys/bootstrap/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { emitC23Header, getC23EmitDebugLines, getC23StaticMemPages, setC23EmitDebugLines, setC23StaticMemPages } from "./emit/c23-header";
import { emitC23Mir, emitC23MirSplit } from "./emit/c23-mir";
import { emitElfX64, emitElfX64Bytes, emitObjX64 } from "./emit/x64-mir";
import { emitAArch64Mir } from "./emit/aarch64-mir";
import { emitRiscvMir } from "./emit/riscv-mir";
import { emitThumbMir } from "./emit/thumb-mir";
import { emitPe64Mir } from "./emit/pe64";
import { emitAmdgpuMir } from "./emit/amdgpu-mir";
import { emitIntelXeMir } from "./emit/intel-xe-mir";
import { CODEGEN_VAL_MISMATCH, validateX64ElfBytes } from "./emit/x64-validate";
import { validateWasmCodegen } from "./emit/wasm-validate";
import { runDapServer } from "./dap/server";
import { runLspServer } from "./lsp/server";
import { runNativeTests } from "./test-runner";
import { emitLean, getCapturedLeanOutput, setEmitLeanMode, setLeanAllowSorry, setLeanEntryPath, setLeanIntBitVec, setLeanUnprovedOnly } from "./emit/lean";
import {
  getEmitBoundsCheck,
  getEmitSharedMemory,
  getEmitWasmNames,
  getSanitizeOverflow,
  getWasmTailCall,
  getX64CpuLevel,
  isX64CpuExplicit,
  setEmitBoundsCheck,
  setEmitSharedMemory,
  setEmitWasmNames,
  setSanitizeOverflow,
  setWasmTailCall,
  setX64CpuExplicit,
  setX64CpuLevel,
  X64_CPU_V1,
  X64_CPU_V2,
  X64_CPU_V3,
} from "./emit/config";
import {
  clearWasmBodyCache,
  emitWasmMir,
  getWasmBodyCacheMisses,
  getWasmBodyCacheOutputLen,
  getWasmBodyCacheOutputPtr,
  setWasmBodyCacheConfig,
  setWasmRelaxedSimd,
} from "./emit/wasm-mir";
import { emitWgslMir } from "./emit/wgsl-mir";
import { emitSpirvMir, setSpirvEnableF64, setSpirvEnableI64 } from "./emit/spirv-mir";
import {
  DIAG_FORMAT_JSON,
  DIAG_FORMAT_SARIF,
  DIAG_FORMAT_TEXT,
  diagError,
  diagErrorCount,
  diagFlushStructured,
  diagReset,
  diagSetFormat,
  diagSetWarningsAsErrors,
} from "./diag";
import { setPkgTarget } from "./module/package";
import {
  canonicalizeLoaderPath,
  computeModuleGraphHash,
  getLoadedModuleCount,
  getLoadedModuleHashes,
  getLoadedModuleNormHashes,
  getLoadedModulePathLens,
  getLoadedModulePathPtrs,
  loadEntryProgram,
  parseSingleFileAstForDelta,
  setLoaderQueryDb,
} from "./module/loader";
import {
  DEPS_DELTA_ENTRY_CHANGED,
  DEPS_DELTA_WARM_HIT,
  DepsManifestDelta,
  cleanCacheDir,
  compilerDbClassifyDirtyModules,
  compilerDbLoadSnapshot,
  compilerDbNew,
  compilerDbRecordSignature,
  compilerDbSaveSnapshot,
  computeContentHash64,
  computeExportedSignatureHash,
  computeNormalizedContentHash64,
  formatHash64Hex,
  getCompilerCacheFingerprint,
  hashMixBytes,
  hashMixI32,
  hashMixU64,
  isAppendedPrivatePureFnDelta,
  readDepsManifestMirKey,
  saveCachedAst,
  saveCachedMir,
  saveCachedMirIncremental,
  saveCachedMirWithHashes,
  saveCachedWasmBodies,
  saveDepsManifest,
  saveDepsManifestWithNorm,
  setDepsUseNormalized,
  tryLoadCachedAstForAppend,
  tryLoadCachedMir,
  tryLoadCachedMirIndex,
  tryLoadCachedMirIndexScratch,
  tryLoadCachedWasmBodies,
  tryLoadCachedWasmBodiesScratch,
  verifyDepsForEntryDelta,
  verifyDepsManifest,
} from "./module/query-driver";
import { LANG_AR, LANG_EN } from "./parse/lexer";
import { setParserDefaultLangMask, setTablesPathOverride } from "./parse/driver";
import { checkErrorCount, DiagnosticLocale, setCheckDiagLocale, setFailFast } from "./check/diag";
import { checkProgram, checkProgramPreOpt, setWarnStrict } from "./check/index";
import { elaborateProgram } from "./elaborate/index";
import { astPoolAllocatedBytes, astPoolInit, astPoolReset } from "./ir/ast";
import { canonicalizeUnionTypesInProgram } from "./ir/visit";
import { expandMacros } from "./passes/macros";
import { deferLowerProgram } from "./passes/defer";
import { monomorphProgram } from "./passes/monomorph";
import { resolveOverloadsPhase2 } from "./passes/overloads";
import { lowerScalarOptionals } from "./passes/scalar-opt";
import { checkEffects } from "./passes/effects";
import {
  ALLOC_FALLBACK_ARENA,
  ALLOC_FALLBACK_HEAP,
  ALLOC_FALLBACK_RC,
  MEMORY_MODE_AUTO,
  MEMORY_MODE_GC,
  MEMORY_MODE_STATIC,
  getAllocFallback,
  getAllocStats,
  getMemoryMode,
  getWasmGcNative,
  setAllocFallback,
  setAllocStats,
  setAutoPlacementEnabled,
  setCheckThreads,
  setExplainAlloc,
  setMemoryMode,
  setRcCycleCollect,
  setRcReuse,
  setRegionInfer,
  setSimdBroadcast,
  setStackAllocLimit,
  setWarnPtrLaunder,
  setWarnRcCycle,
  setWarnRedundantStackGuard,
  setWasmGcNative,
} from "./passes/alloc-config";
import { analyzeAndLowerAllocations } from "./passes/alloc-analysis";
import { verifyAllocPlacement } from "./passes/verify-alloc";
import { checkThreadSafety } from "./passes/thread-safety";
import { lowerNewExprs } from "./passes/new-expr";
import { lowerVirtualDispatch } from "./passes/virtual-dispatch";
import { pruneUnusedExterns } from "./passes/dce";
import { lowerRaii } from "./passes/raii";
import { lowerThrows, setEmitErrorTrace } from "./passes/throws";
import { lowerUnions } from "./passes/unions";
import { lowerInterfaceValues } from "./passes/interfaces";
import { lowerValueStructs } from "./passes/value-structs";
import { inlineAnnotatedFunctions } from "./passes/inline";
import { runLintWarnings, setLintRuleFilter, setLintStrict } from "./passes/lint";
import { runLintCli } from "./passes/lint-fix";
import { runCliSemanticAudit } from "./verify/audit/semantic-audit";
import { runCliPolyglotCheck } from "./module/polyglot-dispatch";
import { runCliExplain } from "./diag-explain";
import { printGroupedHelp } from "./cli/help";
import { runCliRun } from "./cli/run";
import { runCliFmt } from "./cli/fmt";
import { runCliInit } from "./cli/init";
import { runCliDoc } from "./cli/doc";
import { runCliRepl } from "./cli/repl";
import { runCliOutline } from "./cli/outline";
import { runCliApi } from "./cli/api";
import { runCliGuide } from "./cli/guide";
import { runMcpServer } from "./mcp/server";
import { optimizeProgram } from "./passes/opt";
import { getVerifyOpt, setVerifyOpt, snapshotBeforeOpt, verifyAfterOpt } from "./passes/verify-opt";
import { verifyPostOptProgram } from "./passes/verify-post-opt";
import {
  VERIFY_MODE_INFER,
  VERIFY_MODE_OFF,
  VERIFY_MODE_RUNTIME,
  VERIFY_MODE_STRICT,
  emitContractsJson,
  getEmitContractsJson,
  setEmitContractsJson,
  setVerifyMode,
} from "./passes/contracts";
import { emitCertsJson, getEmitCertsJson, setEmitCertsJson } from "./verify/cert";
import { emitProofLockJson, getEmitProofLock, setEmitProofLock, verifyProofLockFile } from "./verify/proof-lock";
import { auditSafetyStdReport, emitSafetyAuditReport, getAuditSafety, setAuditSafety } from "./passes/audit-safety";
import {
  clearIncrementalMirBase,
  getLoweredFnBodyHashCount,
  getLoweredFnBodyHashes,
  getSplicedMirFuncCount,
  getSplicedMirFuncMask,
  lowerHirToMir,
  setEmitMirLocs,
  setIncrementalMirIndex,
  setIncrementalMirPreOptimized,
} from "./passes/hir-to-mir";
import { MirModuleIndex } from "./ir/mir-codec";
import { MirModule } from "./ir/mir";
import { verifyMir } from "./ir/mir-verify";
import { printMir } from "./ir/mir-print";
import { mirStructuralEqual, parseMir } from "./ir/mir-parse";
import { optimizeMir, setEgraphOpt, setFastMath } from "./passes/mir-opt/mir-opt";
import { setSimdWidth } from "./passes/mir-opt/mir-vectorize";
import { MirOptSnapshot, setVerifyOptCert, snapshotMirBeforeOpt, verifyMirAfterOpt } from "./passes/mir-opt/mir-verify-opt";

function readArgStr(idx: i32, maxLen: i32): String {
  let buf = alloc(maxLen);
  let len = getArgument(idx, buf, maxLen);
  return String.new(buf, len);
}

function parsePositiveI32(sv: String): i32 {
  if (sv.len <= 0) return -1;
  let acc: i32 = 0;
  let i: isize = 0;
  while (i < sv.len) {
    let c = 0;
    unsafe { c = sv.data[i] as i32; }
    if (c < 48 || c > 57) return -1;
    acc = acc * 10 + (c - 48);
    i += 1;
  }
  return acc;
}

let gAllocPhasesEnabled: bool = false;
let gLastPhaseArena: u64 = 0 as u64;
let gLastPhaseScratch: u64 = 0 as u64;

function recordAllocPhase(label: u8*): void {
  if (!gAllocPhasesEnabled) return;
  let curA = (arenaAllocatedBytes() as u32) as u64;
  let curS = (scratchAllocatedBytes() as u32) as u64;
  let dA = (curA - gLastPhaseArena) if curA >= gLastPhaseArena else (0 as u64);
  let dS = (curS - gLastPhaseScratch) if curS >= gLastPhaseScratch else (0 as u64);
  gLastPhaseArena = curA;
  gLastPhaseScratch = curS;
  let b = new ByteBuffer(128);
  b.writeString("phase " as u8*);
  b.writeString(label);
  b.writeString(": +arena=" as u8*);
  b.writeDecimalU64(dA);
  b.writeString("B (tot=" as u8*);
  b.writeDecimalU64(curA);
  b.writeString("B) +scratch=" as u8*);
  b.writeDecimalU64(dS);
  b.writeString("B\n" as u8*);
  printError(b.data as usize, b.len);
}

function printAllocStatsSummary(): void {
  let b = new ByteBuffer(128);
  b.writeString("alloc-stats: arena=" as u8*);
  b.writeDecimalU64((arenaAllocatedBytes() as u32) as u64);
  b.writeString("B astPool=" as u8*);
  b.writeDecimalU64((astPoolAllocatedBytes() as u32) as u64);
  b.writeString("B scratch=" as u8*);
  b.writeDecimalU64((scratchAllocatedBytes() as u32) as u64);
  b.writeString("B\n" as u8*);
  printError(b.data as usize, b.len);
}

function computeCompileFlagHash(
  optMirLevel: i32,
  emitC23Mode: bool,
  emitWgslMode: bool,
  emitSpirvMode: bool,
  emitMirLocs: bool
): u64 {
  let h: u64 = 0xcbf29ce484222325 as u64;
  // Cache format version + embedded grammar/ABI fingerprint (auto-invalidates across compiler rebuilds).
  h = hashMixU64(h, getCompilerCacheFingerprint());
  h = hashMixI32(h, optMirLevel);
  h = hashMixI32(h, 1 if emitC23Mode else 0);
  h = hashMixI32(h, 1 if emitWgslMode else 0);
  h = hashMixI32(h, 1 if emitSpirvMode else 0);
  h = hashMixI32(h, 1 if emitMirLocs else 0);
  h = hashMixI32(h, getEmitBoundsCheck());
  h = hashMixI32(h, getEmitSharedMemory());
  h = hashMixI32(h, 1 if getEmitWasmNames() else 0);
  h = hashMixI32(h, getSanitizeOverflow());
  h = hashMixI32(h, 1 if getWasmTailCall() else 0);
  h = hashMixI32(h, 1 if getWasmGcNative() else 0);
  h = hashMixI32(h, getMemoryMode());
  h = hashMixI32(h, getAllocFallback());
  h = hashMixI32(h, getC23StaticMemPages());
  h = hashMixI32(h, 1 if getC23EmitDebugLines() else 0);
  return h;
}

function writeMirBackendOutput(
  mirMod: MirModule,
  outPath: String,
  emitWgslMode: bool,
  emitSpirvMode: bool,
  emitC23Mode: bool,
  emitC23SplitMode: bool,
  emitElfX64Mode: bool,
  emitObjX64Mode: bool,
  emitExtraTarget: i32,
  verifyCodegenMode: bool,
  cacheDir: String,
  prevWbcKey: String,
  saveWbcKey: String,
  wbcEnabled: bool
): i32 {
  if (emitExtraTarget != 0) {
    let extBuf = emitAArch64Mir(mirMod) if emitExtraTarget == 1 else (
      emitRiscvMir(mirMod) if emitExtraTarget == 2 else (
        emitThumbMir(mirMod) if emitExtraTarget == 3 else (
          emitPe64Mir(mirMod) if emitExtraTarget == 4 else (
            emitAmdgpuMir(mirMod) if emitExtraTarget == 5 else emitIntelXeMir(mirMod)
          )
        )
      )
    );
    recordAllocPhase("emitExtraTarget" as u8*);
    let wrExt = writeFile(outPath.data as usize, outPath.len, extBuf.data as usize, extBuf.len);
    if (wrExt < 0) {
      diagError("failed to write multi-target backend output file");
      diagFlushStructured();
      return 3;
    }
    diagFlushStructured();
    if (getAllocStats()) printAllocStatsSummary();
    return 0;
  }
  if (emitElfX64Mode) {
    if (verifyCodegenMode) {
      let elfBuf = emitElfX64Bytes(mirMod);
      recordAllocPhase("emitElfX64Bytes" as u8*);
      if (elfBuf.len <= 0) {
        diagError("failed to emit x86-64 ELF64 executable");
        diagFlushStructured();
        return 3;
      }
      let cvRes = validateX64ElfBytes(mirMod, elfBuf);
      if (cvRes.status == CODEGEN_VAL_MISMATCH) {
        diagError("post-codegen x86-64 translation validation mismatch");
        diagFlushStructured();
        return 2;
      }
      let wrElf = writeFile(outPath.data as usize, outPath.len, elfBuf.data as usize, elfBuf.len);
      if (wrElf < 0) {
        diagError("failed to write x86-64 ELF64 executable");
        diagFlushStructured();
        return 3;
      }
      diagFlushStructured();
      if (getAllocStats()) printAllocStatsSummary();
      return 0;
    }
    let xRc = emitElfX64(mirMod, outPath);
    recordAllocPhase("emitElfX64" as u8*);
    if (xRc != 0) {
      diagError("failed to emit x86-64 ELF64 executable");
      diagFlushStructured();
      return 3;
    }
    diagFlushStructured();
    if (getAllocStats()) printAllocStatsSummary();
    return 0;
  }
  if (emitObjX64Mode) {
    let oRc = emitObjX64(mirMod, outPath);
    recordAllocPhase("emitObjX64" as u8*);
    if (oRc != 0) {
      diagError("failed to emit x86-64 ELF64 object file");
      diagFlushStructured();
      return 3;
    }
    diagFlushStructured();
    if (getAllocStats()) printAllocStatsSummary();
    return 0;
  }
  if (emitC23SplitMode) {
    let splitRc = emitC23MirSplit(mirMod, outPath);
    recordAllocPhase("emitC23MirSplit" as u8*);
    if (splitRc < 0) {
      diagError("failed to write split C23 output directory");
      diagFlushStructured();
      return 3;
    }
    diagFlushStructured();
    if (getAllocStats()) printAllocStatsSummary();
    return 0;
  }
  let useWbc =
    wbcEnabled &&
    !emitWgslMode &&
    !emitSpirvMode &&
    !emitC23Mode &&
    !getEmitWasmNames() &&
    getEmitSharedMemory() == 0;
  let wbcInPtr: usize = 0;
  let wbcInLen: i32 = 0;
  let wbcForceOut = false;
  let wbcScMark = scratchMark();
  if (useWbc) {
    if (prevWbcKey.len == 16) {
      unsafe { let lenBox = alloc(4) as i32*;
      wbcInPtr = tryLoadCachedWasmBodiesScratch(cacheDir, prevWbcKey, lenBox);
      wbcInLen = lenBox[0]; }
    }
    wbcForceOut = saveWbcKey.len == 16 && (wbcInPtr == 0 || !prevWbcKey.equals(saveWbcKey));
    setWasmBodyCacheConfig(wbcInPtr, wbcInLen, getCompilerCacheFingerprint(), saveWbcKey.len == 16, wbcForceOut);
  }
  let mirOutBuf = emitWgslMir(mirMod) if emitWgslMode else (
    emitSpirvMir(mirMod) if emitSpirvMode else (
      emitC23Mir(mirMod) if emitC23Mode else emitWasmMir(mirMod)
    )
  );
  if (useWbc) {
    let wbcOutPtr = getWasmBodyCacheOutputPtr();
    let wbcOutLen = getWasmBodyCacheOutputLen();
    let wbcMisses = getWasmBodyCacheMisses();
    clearWasmBodyCache();
    if (saveWbcKey.len == 16 && wbcOutPtr != 0 && wbcOutLen > 0 && (wbcMisses > 0 || wbcForceOut)) {
      saveCachedWasmBodies(cacheDir, saveWbcKey, wbcOutPtr, wbcOutLen);
    }
    scratchReset(wbcScMark);
  }
  recordAllocPhase("emitWasmMir" as u8*);
  if (verifyCodegenMode && !emitWgslMode && !emitSpirvMode && !emitC23Mode) {
    let cvRes = validateWasmCodegen(mirMod, mirOutBuf);
    if (cvRes.status == CODEGEN_VAL_MISMATCH) {
      diagError("post-codegen wasm translation validation mismatch");
      diagFlushStructured();
      return 2;
    }
  }
  let wrMirOut = writeFile(outPath.data as usize, outPath.len, mirOutBuf.data as usize, mirOutBuf.len);
  if (wrMirOut < 0) {
    diagError("failed to write MIR backend output file");
    diagFlushStructured();
    return 3;
  }
  diagFlushStructured();
  if (getAllocStats()) printAllocStatsSummary();
  return 0;
}

@alloc(ManualScratch)
function verifyMirSkippingSpliced(
  mirMod: MirModule,
  errBuf: ByteBuffer,
  splicedMask: u8*,
  splicedCount: i32
): i32 {
  let scMark = scratchMark();
  let vLim = mirMod.fnCount if mirMod.fnCount < splicedCount else splicedCount;
  unsafe { let savedBlkCounts = scratchAlloc((vLim as usize) * 4) as i32*;
  let savedCount = 0;
  for (let vi = 0; vi < vLim; vi += 1) {
    if (splicedMask[vi] != 0u8) {
      let sfn = mirMod.getFunc(vi);
      savedBlkCounts[vi] = sfn.blkCount;
      sfn.blkCount = 0;
      savedCount += 1;
    } else {
      savedBlkCounts[vi] = -1;
    }
  }
  let errs = verifyMir(mirMod, errBuf);
  if (savedCount > 0) {
    for (let vi = 0; vi < vLim; vi += 1) {
      let origBc = savedBlkCounts[vi];
      if (origBc >= 0) {
        mirMod.getFunc(vi).blkCount = origBc;
      }
    }
  }
  scratchReset(scMark);
  return errs; }
}

@alloc(ManualScratch)
function tryEntryDeltaFastPath(
  cacheDir: String,
  entryKeyHex: String,
  canonEntryPath: String,
  delta: DepsManifestDelta
): MirModule? {
  if (delta.status != DEPS_DELTA_ENTRY_CHANGED || delta.mirKeyHex.len != 16 || delta.entryIndex < 0) {
    return null;
  }
  let deltaScMark = scratchMark();
  let entrySrc = readFileToStringView(canonEntryPath);
  if (!entrySrc.isValid() || entrySrc.len < 0) {
    scratchReset(deltaScMark);
    return null;
  }
  let curSrcHash = computeContentHash64(entrySrc.data as usize, entrySrc.len as i32);
  let curSrcNormHash = computeNormalizedContentHash64(entrySrc.data as usize, entrySrc.len as i32);
  astPoolInit();
  let result: MirModule? = null;
  unsafe {
    let sigBox = alloc(8) as u64*;
    sigBox[0] = 0 as u64;
    let prevEntryProg = tryLoadCachedAstForAppend(
      cacheDir,
      delta.prevEntryRawHex,
      delta.prevEntryRawHash,
      entrySrc.data as usize,
      entrySrc.len as i32,
      sigBox
    );
    if (prevEntryProg != null) {
      let curEntryProg = parseSingleFileAstForDelta(entrySrc, 0);
      if (curEntryProg != null && isAppendedPrivatePureFnDelta(prevEntryProg, curEntryProg)) {
        let cachedMod = tryLoadCachedMir(cacheDir, delta.mirKeyHex);
        if (cachedMod != null) {
          let curRawHex = formatHash64Hex(curSrcHash);
          saveCachedAst(
            cacheDir,
            curRawHex,
            curSrcHash,
            sigBox[0],
            curEntryProg,
            entrySrc.data as usize,
            entrySrc.len as i32
          );
          delta.modRawHashes[delta.entryIndex] = curSrcHash;
          delta.modNormHashes[delta.entryIndex] = curSrcNormHash;
          saveDepsManifestWithNorm(
            cacheDir,
            entryKeyHex,
            delta.mirKeyHex,
            delta.sigHashHex,
            delta.modCount,
            delta.modPathPtrs,
            delta.modPathLens,
            delta.modRawHashes,
            delta.modNormHashes
          );
          result = cachedMod;
        }
      }
    }
  }
  astPoolReset();
  scratchReset(deltaScMark);
  return result;
}

export function main(): i32 {
  arenaInit(32);
  diagReset();

  let argc = argumentCount();
  if (argc < 1) {
    diagError("usage: msc [check|test|clean] [options] <input.ms> [-o <out.wasm>]");
    return 1;
  }
  let firstArg = readArgStr(0, 64);
  if (firstArg.equals("test")) {
    return runNativeTests(argc, 1);
  }
  if (firstArg.equals("lint")) {
    let lintFix = false;
    let lintDryRun = false;
    let lintStrict = false;
    let lintRule: String = "";
    let lintDisable: String = "";
    let lintInPath: String = "";
    let rulePrefix: String = "--rule=";
    let disablePrefix: String = "--disable-rule=";
    let dashP: String = "-";
    for (let li = 1; li < argc; li += 1) {
      let larg = readArgStr(li, 512);
      if (larg.equals("--fix")) lintFix = true;
      else if (larg.equals("--dry-run")) lintDryRun = true;
      else if (larg.equals("--warn-strict")) lintStrict = true;
      else if (larg.startsWith(rulePrefix)) lintRule = larg.slice(rulePrefix.len, larg.len);
      else if (larg.startsWith(disablePrefix)) lintDisable = larg.slice(disablePrefix.len, larg.len);
      else if (!larg.startsWith(dashP) && lintInPath.len == 0) lintInPath = larg;
    }
    if (lintInPath.len <= 0) {
      diagError("usage: msc lint [--fix] [--dry-run] [--rule=<id>] [--disable-rule=<id>] [--warn-strict] <input.ms>");
      return 1;
    }
    return runLintCli(lintInPath, lintFix, lintDryRun, lintRule, lintDisable, lintStrict);
  }
  if (firstArg.equals("audit")) {
    let auditJson = false;
    let auditInPath: String = "";
    let dashP: String = "-";
    for (let ai = 1; ai < argc; ai += 1) {
      let aarg = readArgStr(ai, 512);
      if (aarg.equals("--json")) auditJson = true;
      else if (!aarg.startsWith(dashP) && auditInPath.len == 0) auditInPath = aarg;
    }
    if (auditInPath.len <= 0) {
      diagError("usage: msc audit [--json] <input.ms>");
      return 1;
    }
    return runCliSemanticAudit(auditInPath, auditJson);
  }
  if (firstArg.equals("clean")) {
    let cleanDir: String = ".msc-cache";
    let cleanDirPrefix: String = "--cache-dir=";
    for (let ci = 1; ci < argc; ci += 1) {
      let carg = readArgStr(ci, 512);
      if (carg.startsWith(cleanDirPrefix)) {
        cleanDir = carg.slice(cleanDirPrefix.len, carg.len);
      }
    }
    let removed = cleanCacheDir(cleanDir);
    if (removed < 0) {
      diagError("failed to clean cache directory");
      return 1;
    }
    let cb = new ByteBuffer(128);
    cb.writeString("cleaned " as u8*);
    cb.writeView(cleanDir);
    cb.writeString(" (" as u8*);
    cb.writeDecimalI32(removed);
    cb.writeString(" entries)\n" as u8*);
    print(cb.data as usize, cb.len as usize);
    return 0;
  }
  if (firstArg.equals("explain")) {
    let code: String = readArgStr(1, 64) if argc >= 2 else "";
    return runCliExplain(code);
  }
  if (firstArg.equals("run")) {
    let runUseWasm = false;
    let runInPath: String = "";
    let runFwdStart = argc;
    let dashP: String = "-";
    for (let ri = 1; ri < argc; ri += 1) {
      let rarg = readArgStr(ri, 512);
      if (rarg.equals("--wasm")) runUseWasm = true;
      else if (rarg.equals("--")) {
        runFwdStart = ri + 1;
        break;
      } else if (!rarg.startsWith(dashP) && runInPath.len == 0) {
        runInPath = rarg;
        runFwdStart = ri + 1;
        break;
      }
    }
    return runCliRun(runInPath, runFwdStart, argc, runUseWasm);
  }
  if (firstArg.equals("fmt")) {
    return runCliFmt(1, argc, false);
  }
  if (firstArg.equals("init")) {
    let initTmpl: String = readArgStr(1, 64) if argc >= 2 else "";
    let initDir: String = readArgStr(2, 512) if argc >= 3 else ".";
    if (initTmpl.len <= 0) {
      diagError("usage: msc init <app|lib|sim|dsl> [dir]");
      return 1;
    }
    return runCliInit(initTmpl, initDir);
  }
  if (firstArg.equals("doc")) {
    let docIn: String = "";
    let docOut: String = "";
    let dashP: String = "-";
    for (let di = 1; di < argc; di += 1) {
      let darg = readArgStr(di, 512);
      if (darg.equals("-o") && di + 1 < argc) {
        docOut = readArgStr(di + 1, 512);
        di += 1;
      } else if (!darg.startsWith(dashP) && docIn.len == 0) {
        docIn = darg;
      }
    }
    return runCliDoc(docIn, docOut);
  }
  if (firstArg.equals("repl")) {
    return runCliRepl();
  }
  if (firstArg.equals("mcp")) {
    return runMcpServer();
  }
  if (firstArg.equals("outline")) {
    let outlineIn: String = "";
    let dashP: String = "-";
    for (let oi = 1; oi < argc; oi += 1) {
      let oarg = readArgStr(oi, 512);
      if (!oarg.startsWith(dashP) && outlineIn.len == 0) {
        outlineIn = oarg;
      }
    }
    return runCliOutline(outlineIn);
  }
  if (firstArg.equals("api")) {
    let apiMod: String = "list";
    if (argc >= 2) apiMod = readArgStr(1, 256);
    return runCliApi(apiMod);
  }
  if (firstArg.equals("guide")) {
    let agentMode = false;
    for (let gi = 1; gi < argc; gi += 1) {
      let garg = readArgStr(gi, 64);
      if (garg.equals("--agent")) agentMode = true;
    }
    return runCliGuide(agentMode);
  }

  let checkOnly = false;
  let hasInPath = false;
  let inPath: String = "";

  // `--lang=ar` selects Arabic type-checker diagnostics; bounds checks default ON (`--no-bounds-check` opts out).
  let warnEnabled = false;
  let targetPrefix: String = "--target=";
  let stackLimitPrefix: String = "--stack-alloc-limit=";
  let fallbackPrefix: String = "--alloc-fallback=";
  let memoryPrefix: String = "--memory=";
  let profilePrefix: String = "--profile=";
  let emitPrefix: String = "--emit=";
  let verifyPrefix: String = "--verify=";
  let diagFormatPrefix: String = "--diag-format=";
  let optMirPrefix: String = "--opt-mir=";
  let staticMemPrefix: String = "--static-mem-pages=";
  let emitHeaderPrefix: String = "--emit-header=";
  let langPrefix: String = "--lang=";
  let polyglotLangFlag: String = "";
  let checkProofLockPrefix: String = "--check-proof-lock=";
  let cacheDirPrefix: String = "--cache-dir=";
  let tablesPrefix: String = "--tables=";
  let simdWidthPrefix: String = "--simd-width=";
  let cpuPrefix: String = "--cpu=";
  let ruleFilterPrefix: String = "--rule=";
  let disableRulePrefix: String = "--disable-rule=";
  let lintRuleFilter: String = "";
  let lintDisableFilter: String = "";
  let auditSafetyStdFlag = false;
  let checkProofLockPath: String = "";
  let cacheDir: String = ".msc-cache";
  let noCacheFlag = false;
  let dashPrefix: String = "-";
  let emitC23Mode = false;
  let emitC23SplitMode = false;
  let emitElfX64Mode = false;
  let emitObjX64Mode = false;
  let emitExtraTarget: i32 = 0;
  let verifyCodegenMode = false;
  let emitLeanMode = false;
  let emitMirMode = false;
  let emitWgslMode = false;
  let emitSpirvMode = false;
  let useMirBackend = false;
  let emitNamesFlag = false;
  let optMirExplicit = false;
  let verifyMirMode = false;
  let verifyMirRoundtripMode = false;
  let verifyMirOptMode = false;
  let optMirLevel = 0;
  let emitHeaderMode = false;
  let emitHeaderPath: String = "";
  let outPathExplicit = false;
  let outPath: String = "out.wasm";

  for (let i = 0; i < argc; i += 1) {
    let arg = readArgStr(i, 512);
    switch (arg) {
      case "--help": {
        printGroupedHelp();
        return 0;
      }
      case "--fail-fast": {
        setFailFast(true);
        break;
      }
      case "--no-cache": {
        noCacheFlag = true;
        break;
      }
      case "--lsp": {
        return runLspServer();
      }
      case "--dap": {
        return runDapServer();
      }
      case "--mcp": {
        return runMcpServer();
      }
      case "-h": {
        let helpMsg: String = "usage: msc [check] [options] <input.ms> [-o <out.wasm>]\n";
        print(helpMsg.data as usize, helpMsg.len as usize);
        return 0;
      }
      case "--version": {
        let verMsg: String = "msc 0.1.0\n";
        print(verMsg.data as usize, verMsg.len as usize);
        return 0;
      }
      case "--lang=ar": {
        setCheckDiagLocale(DiagnosticLocale.Ar);
        setParserDefaultLangMask(LANG_EN | LANG_AR);
        break;
      }
      case "--check-bounds": {
        setEmitBoundsCheck(1);
        break;
      }
      case "--no-bounds-check": {
        setEmitBoundsCheck(0);
        break;
      }
      case "--emit-names": {
        emitNamesFlag = true;
        setEmitWasmNames(true);
        break;
      }
      case "--debug": {
        emitNamesFlag = true;
        setEmitWasmNames(true);
        setEmitErrorTrace(true);
        setC23EmitDebugLines(true);
        break;
      }
      case "--shared-memory": {
        setEmitSharedMemory(1);
        break;
      }
      case "--wasm-tail-call": {
        setWasmTailCall(true);
        break;
      }
      case "--wasm-relaxed-simd": {
        setWasmRelaxedSimd(true);
        break;
      }
      case "--wasm-gc": {
        setWasmGcNative(true);
        setMemoryMode(MEMORY_MODE_GC);
        break;
      }
      case "--warn": {
        warnEnabled = true;
        break;
      }
      case "--explain-alloc": {
        setExplainAlloc(true);
        break;
      }
      case "--alloc-stats": {
        setAllocStats(true);
        break;
      }
      case "--alloc-phases": {
        setAllocStats(true);
        gAllocPhasesEnabled = true;
        break;
      }
      case "--warn-redundant-stack-guard": {
        setWarnRedundantStackGuard(true);
        break;
      }
      case "--warn-ptr-launder": {
        setWarnPtrLaunder(true);
        break;
      }
      case "--warn-rc-cycle": {
        setWarnRcCycle(true);
        break;
      }
      case "--warn-strict": {
        setWarnStrict(true);
        setLintStrict(true);
        break;
      }
      case "--warnings-as-errors": {
        diagSetWarningsAsErrors(true);
        break;
      }
      case "--no-auto-alloc": {
        setAutoPlacementEnabled(false);
        break;
      }
      case "--check-threads": {
        setCheckThreads(true);
        break;
      }
      case "--region-infer": {
        setRegionInfer(true);
        break;
      }
      case "--no-rc-reuse": {
        setRcReuse(false);
        break;
      }
      case "--no-simd-broadcast": {
        setSimdBroadcast(false);
        break;
      }
      case "--emit-contracts-json": {
        setEmitContractsJson(true);
        break;
      }
      case "--emit-certs-json": {
        setEmitCertsJson(true);
        break;
      }
      case "--audit-safety": {
        setAuditSafety(true);
        break;
      }
      case "--audit-safety-std": {
        auditSafetyStdFlag = true;
        break;
      }
      case "--emit-proof-lock": {
        setEmitProofLock(true);
        break;
      }
      case "--lean-allow-sorry": {
        setLeanAllowSorry(true);
        break;
      }
      case "--verify-opt": {
        setVerifyOpt(true);
        break;
      }
      case "--verify-opt=cert": {
        setVerifyOpt(true);
        setVerifyOptCert(true);
        break;
      }
      case "--verify-codegen": {
        verifyCodegenMode = true;
        break;
      }
      case "--verify-mir": {
        verifyMirMode = true;
        break;
      }
      case "--verify-mir-roundtrip": {
        verifyMirMode = true;
        verifyMirRoundtripMode = true;
        break;
      }
      case "--verify-mir-opt": {
        verifyMirMode = true;
        verifyMirRoundtripMode = true;
        verifyMirOptMode = true;
        if (optMirLevel < 2) optMirLevel = 2;
        break;
      }
      case "--opt-mir": {
        optMirLevel = 2;
        optMirExplicit = true;
        break;
      }
      case "--fast-math": {
        setFastMath(true);
        break;
      }
      case "--gpu-f64": {
        setSpirvEnableF64(true);
        break;
      }
      case "--gpu-i64": {
        setSpirvEnableI64(true);
        break;
      }
      case "--egraph-opt": {
        setEgraphOpt(true);
        break;
      }
      case "--no-egraph-opt": {
        setEgraphOpt(false);
        break;
      }
      case "--mir": {
        useMirBackend = true;
        if (!optMirExplicit) optMirLevel = 2;
        break;
      }
      case "--emit-header": {
        emitHeaderMode = true;
        break;
      }
      case "--sanitize=overflow": {
        setSanitizeOverflow(1);
        break;
      }
      case "--sanitize=bounds": {
        setEmitBoundsCheck(1);
        break;
      }
      case "--sanitize=all": {
        setSanitizeOverflow(1);
        setEmitBoundsCheck(1);
        break;
      }
      case "--lean-int=bitvec": {
        setLeanIntBitVec(true);
        break;
      }
      case "--unproved-only": {
        setLeanUnprovedOnly(true);
        break;
      }
      case "-o": {
        if (i + 1 >= argc) {
          diagError("missing argument for -o");
          return 1;
        }
        outPath = readArgStr(i + 1, 512);
        outPathExplicit = true;
        i += 1;
        break;
      }
      default: {
        if (arg.startsWith(targetPrefix)) {
          setPkgTarget(arg.slice(targetPrefix.len, arg.len));
        } else if (arg.startsWith(stackLimitPrefix)) {
          let lim = parsePositiveI32(arg.slice(stackLimitPrefix.len, arg.len));
          if (lim >= 0) setStackAllocLimit(lim);
        } else if (arg.startsWith(fallbackPrefix)) {
          let mode = arg.slice(fallbackPrefix.len, arg.len);
          if (mode == "heap") setAllocFallback(ALLOC_FALLBACK_HEAP);
          else if (mode == "rc") setAllocFallback(ALLOC_FALLBACK_RC);
          else if (mode == "rc-cycle") {
            setAllocFallback(ALLOC_FALLBACK_RC);
            setRcCycleCollect(true);
          } else setAllocFallback(ALLOC_FALLBACK_ARENA);
        } else if (arg.startsWith(memoryPrefix)) {
          let mm = arg.slice(memoryPrefix.len, arg.len);
          if (mm == "gc") {
            setMemoryMode(MEMORY_MODE_GC);
            setAllocFallback(ALLOC_FALLBACK_RC);
          } else if (mm == "static") {
            setMemoryMode(MEMORY_MODE_STATIC);
            setRegionInfer(true);
            setWarnRcCycle(true);
            setWarnPtrLaunder(true);
          } else {
            setMemoryMode(MEMORY_MODE_AUTO);
          }
        } else if (arg.startsWith(profilePrefix)) {
          let prof = arg.slice(profilePrefix.len, arg.len);
          if (prof == "server") {
            setAllocFallback(ALLOC_FALLBACK_RC);
          }
        } else if (arg.startsWith(emitPrefix)) {
          let em = arg.slice(emitPrefix.len, arg.len);
          if (em == "c23" || em == "c") {
            emitC23Mode = true;
            emitC23SplitMode = false;
            emitLeanMode = false;
            emitMirMode = false;
          } else if (em == "lean") {
            emitLeanMode = true;
            emitC23Mode = false;
            emitC23SplitMode = false;
            emitMirMode = false;
            setEmitLeanMode(true);
          } else if (em == "mir") {
            emitMirMode = true;
            emitC23Mode = false;
            emitC23SplitMode = false;
            emitLeanMode = false;
          } else if (em == "wasm-mir") {
            useMirBackend = true;
            emitC23Mode = false;
            emitC23SplitMode = false;
            emitLeanMode = false;
            emitMirMode = false;
            if (!optMirExplicit) optMirLevel = 2;
          } else if (em == "c23-mir") {
            useMirBackend = true;
            emitC23Mode = true;
            emitC23SplitMode = false;
            emitLeanMode = false;
            emitMirMode = false;
            emitWgslMode = false;
            emitSpirvMode = false;
            if (!optMirExplicit) optMirLevel = 2;
          } else if (em == "c23-split") {
            useMirBackend = true;
            emitC23Mode = true;
            emitC23SplitMode = true;
            emitLeanMode = false;
            emitMirMode = false;
            emitWgslMode = false;
            emitSpirvMode = false;
            if (!optMirExplicit) optMirLevel = 2;
          } else if (em == "wgsl-mir" || em == "wgsl") {
            useMirBackend = true;
            emitWgslMode = true;
            emitSpirvMode = false;
            emitC23Mode = false;
            emitC23SplitMode = false;
            emitLeanMode = false;
            emitMirMode = false;
            if (!optMirExplicit) optMirLevel = 2;
          } else if (em == "spirv-mir" || em == "spirv") {
            useMirBackend = true;
            emitSpirvMode = true;
            emitWgslMode = false;
            emitC23Mode = false;
            emitC23SplitMode = false;
            emitElfX64Mode = false;
            emitObjX64Mode = false;
            emitLeanMode = false;
            emitMirMode = false;
            if (!optMirExplicit) optMirLevel = 2;
          } else if (em == "elf-x64") {
            useMirBackend = true;
            emitElfX64Mode = true;
            emitObjX64Mode = false;
            emitC23Mode = false;
            emitC23SplitMode = false;
            emitWgslMode = false;
            emitSpirvMode = false;
            emitLeanMode = false;
            emitMirMode = false;
            if (!optMirExplicit) optMirLevel = 2;
          } else if (em == "x64-obj") {
            useMirBackend = true;
            emitObjX64Mode = true;
            emitElfX64Mode = false;
            emitExtraTarget = 0;
            emitC23Mode = false;
            emitC23SplitMode = false;
            emitWgslMode = false;
            emitSpirvMode = false;
            emitLeanMode = false;
            emitMirMode = false;
            if (!optMirExplicit) optMirLevel = 2;
          } else if (em == "aarch64" || em == "riscv" || em == "thumb" || em == "pe64" || em == "amdgpu" || em == "intel-xe") {
            useMirBackend = true;
            emitExtraTarget = 1 if em == "aarch64" else (
              2 if em == "riscv" else (
                3 if em == "thumb" else (
                  4 if em == "pe64" else (5 if em == "amdgpu" else 6)
                )
              )
            );
            emitObjX64Mode = false;
            emitElfX64Mode = false;
            emitC23Mode = false;
            emitC23SplitMode = false;
            emitWgslMode = false;
            emitSpirvMode = false;
            emitLeanMode = false;
            emitMirMode = false;
            if (!optMirExplicit) optMirLevel = 2;
          } else if (em == "wasm") {
            emitC23Mode = false;
            emitC23SplitMode = false;
            emitElfX64Mode = false;
            emitObjX64Mode = false;
            emitLeanMode = false;
            emitMirMode = false;
            emitWgslMode = false;
            emitSpirvMode = false;
          } else {
            diagError("unknown --emit mode");
            return 1;
          }
        } else if (arg.startsWith(ruleFilterPrefix)) {
          lintRuleFilter = arg.slice(ruleFilterPrefix.len, arg.len);
        } else if (arg.startsWith(disableRulePrefix)) {
          lintDisableFilter = arg.slice(disableRulePrefix.len, arg.len);
        } else if (arg.startsWith(verifyPrefix)) {
          let vm = arg.slice(verifyPrefix.len, arg.len);
          if (vm == "strict") setVerifyMode(VERIFY_MODE_STRICT);
          else if (vm == "off") setVerifyMode(VERIFY_MODE_OFF);
          else if (vm == "runtime") setVerifyMode(VERIFY_MODE_RUNTIME);
          else if (vm == "infer") setVerifyMode(VERIFY_MODE_INFER);
          else {
            diagError("unknown --verify mode (expected infer, strict, runtime, or off)");
            return 1;
          }
        } else if (arg.startsWith(diagFormatPrefix)) {
          let df = arg.slice(diagFormatPrefix.len, arg.len);
          if (df == "text") diagSetFormat(DIAG_FORMAT_TEXT);
          else if (df == "json") diagSetFormat(DIAG_FORMAT_JSON);
          else if (df == "sarif") diagSetFormat(DIAG_FORMAT_SARIF);
          else {
            diagError("unknown --diag-format mode (expected text, json, or sarif)");
            return 1;
          }
        } else if (arg.startsWith(optMirPrefix)) {
          let lv = parsePositiveI32(arg.slice(optMirPrefix.len, arg.len));
          if (lv >= 0 && lv <= 2) {
            optMirLevel = lv;
            optMirExplicit = true;
          } else {
            diagError("unknown --opt-mir level (expected 0, 1, or 2)");
            return 1;
          }
        } else if (arg.startsWith(staticMemPrefix)) {
          let pgs = parsePositiveI32(arg.slice(staticMemPrefix.len, arg.len));
          if (pgs > 0) setC23StaticMemPages(pgs);
          else {
            diagError("invalid --static-mem-pages value (expected positive integer)");
            return 1;
          }
        } else if (arg.startsWith(emitHeaderPrefix)) {
          emitHeaderMode = true;
          emitHeaderPath = arg.slice(emitHeaderPrefix.len, arg.len);
        } else if (arg.startsWith(langPrefix)) {
          polyglotLangFlag = arg.slice(langPrefix.len, arg.len);
        } else if (arg.startsWith(checkProofLockPrefix)) {
          checkProofLockPath = arg.slice(checkProofLockPrefix.len, arg.len);
        } else if (arg.startsWith(cacheDirPrefix)) {
          cacheDir = arg.slice(cacheDirPrefix.len, arg.len);
        } else if (arg.startsWith(tablesPrefix)) {
          setTablesPathOverride(arg.slice(tablesPrefix.len, arg.len));
        } else if (arg.startsWith(simdWidthPrefix)) {
          let sw = parsePositiveI32(arg.slice(simdWidthPrefix.len, arg.len));
          if (sw == 128 || sw == 256) {
            setSimdWidth(sw);
            if (sw == 256 && !isX64CpuExplicit()) {
              setX64CpuLevel(X64_CPU_V3);
            }
          } else {
            diagError("unknown --simd-width value (expected 128 or 256)");
            return 1;
          }
        } else if (arg.startsWith(cpuPrefix)) {
          let cv = arg.slice(cpuPrefix.len, arg.len);
          setX64CpuExplicit(true);
          if (cv == "baseline" || cv == "v1" || cv == "x86-64-v1") {
            setX64CpuLevel(X64_CPU_V1);
          } else if (cv == "v2" || cv == "x86-64-v2") {
            setX64CpuLevel(X64_CPU_V2);
          } else if (cv == "v3" || cv == "x86-64-v3") {
            setX64CpuLevel(X64_CPU_V3);
          } else if (cv == "native") {
            setX64CpuLevel(X64_CPU_V3);
            setSimdWidth(256);
          } else {
            diagError("unknown --cpu value (expected baseline, v1, v2, v3, or native)");
            return 1;
          }
        } else if (arg.startsWith(dashPrefix)) {
          let mb = new ByteBuffer(128);
          mb.writeString("unknown flag '" as u8*);
          mb.writeView(arg);
          mb.writeByte('\'' as u8);
          mb.writeByte(0 as u8);
          diagError(mb.data as u8*);
          return 1;
        } else if (!hasInPath && !checkOnly && arg == "check") {
          checkOnly = true;
        } else if (!hasInPath) {
          inPath = arg;
          hasInPath = true;
        }
        break;
      }
    }
  }
  if (!hasInPath || inPath.len <= 0) {
    diagError("usage: msc [check] [options] <input.ms> [-o <out.wasm>]");
    return 1;
  }
  if (polyglotLangFlag.len > 0) {
    return runCliPolyglotCheck(inPath, polyglotLangFlag);
  }
  if (emitC23SplitMode && !outPathExplicit) {
    outPath = "out_c23_split";
  } else if (emitElfX64Mode && !outPathExplicit) {
    outPath = "out.elf";
  } else if (emitObjX64Mode && !outPathExplicit) {
    outPath = "out.o";
  } else if (emitC23Mode && !outPathExplicit) {
    outPath = "out.c";
  } else if (emitLeanMode && !outPathExplicit) {
    outPath = "out.lean";
  } else if (emitMirMode && !outPathExplicit) {
    outPath = "out.mir";
  } else if (emitWgslMode && !outPathExplicit) {
    outPath = "out.wgsl";
  } else if (emitSpirvMode && !outPathExplicit) {
    outPath = "out.spv";
  }
  if (emitLeanMode) {
    setLeanEntryPath(inPath.data as usize, inPath.len);
  }

  let effectiveUseMir = useMirBackend || (!emitLeanMode && !emitMirMode && !emitWgslMode && !emitSpirvMode);
  let effectiveOptMir = optMirLevel;
  if (effectiveUseMir && !useMirBackend && !optMirExplicit) {
    effectiveOptMir = 2;
  }
  let cacheEnabled = !noCacheFlag && cacheDir.len > 0 && !outPath.equals("__mem__.wasm");
  let cacheReadEligible =
    cacheEnabled &&
    effectiveUseMir &&
    !checkOnly &&
    !emitLeanMode &&
    !emitMirMode &&
    !warnEnabled &&
    !verifyMirMode &&
    !verifyMirRoundtripMode &&
    !verifyMirOptMode &&
    !getVerifyOpt() &&
    !getAuditSafety() &&
    !auditSafetyStdFlag &&
    !getEmitContractsJson() &&
    !getEmitCertsJson() &&
    !getEmitProofLock() &&
    checkProofLockPath.len == 0 &&
    !emitHeaderMode;

  let emitMirLocsPlanned = getEmitWasmNames() || emitMirMode || verifyMirRoundtripMode || emitC23Mode;
  let flagHash = computeCompileFlagHash(
    effectiveOptMir,
    emitC23Mode || emitElfX64Mode || emitObjX64Mode,
    emitWgslMode,
    emitSpirvMode,
    emitMirLocsPlanned
  );
  if (emitElfX64Mode) flagHash = hashMixI32(flagHash, 0x783634);
  if (emitObjX64Mode) flagHash = hashMixI32(flagHash, 0x783635);
  flagHash = hashMixI32(flagHash, getX64CpuLevel() + 0x637075);
  let entryKeyHex = formatHash64Hex(hashMixBytes(flagHash, inPath.data as usize, inPath.len as i32));
  let emptyKey = String.new(0, 0);

  gLastPhaseArena = (arenaAllocatedBytes() as u32) as u64;
  gLastPhaseScratch = (scratchAllocatedBytes() as u32) as u64;

  // Fast path: warm incremental cache hit skips parsing, lowering, checking, and optimization.
  // Entry-only appended pure private function delta also reuses the cached MIR & WBC verbatim.
  if (cacheReadEligible) {
    setDepsUseNormalized(!emitNamesFlag);
    let canTryEntryDelta =
      !emitC23Mode &&
      !emitWgslMode &&
      !emitSpirvMode &&
      !emitElfX64Mode &&
      !emitObjX64Mode &&
      emitExtraTarget == 0 &&
      !getEmitWasmNames() &&
      getEmitSharedMemory() == 0;
    if (canTryEntryDelta) {
      let canonEntryPath = canonicalizeLoaderPath(inPath);
      let delta = verifyDepsForEntryDelta(cacheDir, entryKeyHex, canonEntryPath, !emitNamesFlag);
      if (delta.status == DEPS_DELTA_WARM_HIT && delta.mirKeyHex.len == 16) {
        let cachedMod = tryLoadCachedMir(cacheDir, delta.mirKeyHex);
        if (cachedMod != null) {
          recordAllocPhase("cacheHit" as u8*);
          return writeMirBackendOutput(cachedMod, outPath, emitWgslMode, emitSpirvMode, emitC23Mode, emitC23SplitMode, emitElfX64Mode, emitObjX64Mode, emitExtraTarget, verifyCodegenMode, cacheDir, delta.mirKeyHex, delta.mirKeyHex, cacheEnabled);
        }
      } else if (delta.status == DEPS_DELTA_ENTRY_CHANGED && delta.mirKeyHex.len == 16 && delta.entryIndex >= 0) {
        let deltaMod = tryEntryDeltaFastPath(cacheDir, entryKeyHex, canonEntryPath, delta);
        if (deltaMod != null) {
          recordAllocPhase("entryDeltaHit" as u8*);
          return writeMirBackendOutput(deltaMod, outPath, emitWgslMode, emitSpirvMode, emitC23Mode, emitC23SplitMode, emitElfX64Mode, emitObjX64Mode, emitExtraTarget, verifyCodegenMode, cacheDir, delta.mirKeyHex, delta.mirKeyHex, cacheEnabled);
        }
      }
    } else {
      let hitMirKey = verifyDepsManifest(cacheDir, entryKeyHex);
      if (hitMirKey.len == 16) {
        let cachedMod = tryLoadCachedMir(cacheDir, hitMirKey);
        if (cachedMod != null) {
          recordAllocPhase("cacheHit" as u8*);
          if (emitC23Mode || emitWgslMode || emitSpirvMode || emitElfX64Mode || emitObjX64Mode || emitExtraTarget != 0) {
            setWasmGcNative(false);
          }
          return writeMirBackendOutput(cachedMod, outPath, emitWgslMode, emitSpirvMode, emitC23Mode, emitC23SplitMode, emitElfX64Mode, emitObjX64Mode, emitExtraTarget, verifyCodegenMode, cacheDir, hitMirKey, hitMirKey, cacheEnabled);
        }
      }
    }
    recordAllocPhase("cacheMiss" as u8*);
  }

  let cdb = compilerDbNew(cacheDir);
  let hasPrevCdb = false;
  if (cacheEnabled) {
    hasPrevCdb = compilerDbLoadSnapshot(cdb, cacheDir);
  }

  astPoolInit();
  setLoaderQueryDb(cdb if cacheEnabled else null);
  let prog = loadEntryProgram(inPath);
  setLoaderQueryDb(null);
  recordAllocPhase("loadEntryProgram" as u8*);
  if (prog == null) {
    diagFlushStructured();
    return 2;
  }
  if (auditSafetyStdFlag) {
    auditSafetyStdReport(prog);
    if (checkOnly) return 0;
  }
  if (warnEnabled) {
    setLintRuleFilter(lintRuleFilter, lintDisableFilter);
    runLintWarnings(prog);
  }
  expandMacros(prog);
  recordAllocPhase("expandMacros" as u8*);
  elaborateProgram(prog);
  recordAllocPhase("elaborateProgram" as u8*);
  // Pre-monomorph union canonicalization: flatten nested `__union`, sort members
  // lexicographically, and deduplicate (keeping node name `"__union"`) so generic
  // containers like `Box<A | B>` / `Box<B | A>` and virtual method overrides over
  // union types unify into a single canonical specialization while `lowerThrows`
  // can still inspect union error types in `throws A | B` clauses.
  canonicalizeUnionTypesInProgram(prog);
  monomorphProgram(prog);
  recordAllocPhase("monomorphProgram" as u8*);
  // Re-canonicalize any union types produced by monomorph substitution (e.g. `T | i32` -> `u32 | i32`).
  canonicalizeUnionTypesInProgram(prog);
  // Phase 2 overload resolution: resolve calls inside newly-monomorphized generic functions
  // and validate newly-hoisted methods on monomorphized generic structs/classes.
  resolveOverloadsPhase2(prog);
  recordAllocPhase("resolveOverloads2" as u8*);
  lowerScalarOptionals(prog);
  checkEffects(prog);
  recordAllocPhase("effects" as u8*);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  analyzeAndLowerAllocations(prog);
  recordAllocPhase("allocAnalysis" as u8*);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  verifyAllocPlacement(prog);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  checkThreadSafety(prog);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  lowerNewExprs(prog);
  recordAllocPhase("lowerNewExprs" as u8*);
  // Pass order: `lowerVirtualDispatch` MUST precede `lowerThrows` because `passes/throws.ms`
  // suppresses unhandled-throws diagnostics inside `*__vdispatch_*` wrappers (`isVdispatchName`)
  // and wraps non-throwing subclass overrides into `__ErrRet__<T>__<E>`.
  // `lowerUnions` MUST follow `lowerThrows` because `lowerThrows` checks `isUnionTypeNode` /
  // `isErrorTypeCompatible` on `throws A | B` and synthesizes `__union` error types for
  // multi-error `try { ... } catch` blocks (`scanTryBlockErrType`).
  lowerVirtualDispatch(prog);
  recordAllocPhase("lowerVirtualDispatch" as u8*);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  lowerThrows(prog);
  recordAllocPhase("lowerThrows" as u8*);
  lowerUnions(prog);
  recordAllocPhase("lowerUnions" as u8*);
  lowerInterfaceValues(prog);
  recordAllocPhase("lowerInterfaceValues" as u8*);
  lowerValueStructs(prog);
  recordAllocPhase("lowerValueStructs" as u8*);
  lowerRaii(prog);
  deferLowerProgram(prog);
  inlineAnnotatedFunctions(prog);
  recordAllocPhase("raii+defer+inline" as u8*);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  // Type-check full unoptimized, unpruned AST before opt & DCE so dead branches
  // and uncalled functions are checked without clobbering owner metadata.
  checkProgramPreOpt(prog);
  recordAllocPhase("checkPreOpt" as u8*);
  if (checkErrorCount() > 0 || diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  if (checkOnly) {
    if (checkProofLockPath.len > 0 && !verifyProofLockFile(prog, checkProofLockPath)) {
      diagFlushStructured();
      return 2;
    }
    diagFlushStructured();
    if (getEmitContractsJson()) emitContractsJson();
    if (getEmitCertsJson()) emitCertsJson();
    if (getEmitProofLock()) emitProofLockJson(prog);
    if (getAuditSafety()) {
      verifyPostOptProgram(prog);
      emitSafetyAuditReport(prog);
    }
    if (getAllocStats()) printAllocStatsSummary();
    return 0;
  }
  if (checkProofLockPath.len > 0 && !verifyProofLockFile(prog, checkProofLockPath)) {
    diagFlushStructured();
    return 2;
  }
  if (emitLeanMode) {
    let leanBuf = getCapturedLeanOutput();
    let finalLean = leanBuf if leanBuf != null else emitLean(prog);
    if (diagErrorCount() > 0) {
      diagFlushStructured();
      return 2;
    }
    let wrLean = writeFile(outPath.data as usize, outPath.len, finalLean.data as usize, finalLean.len);
    if (wrLean < 0) {
      diagError("failed to write lean output file");
      diagFlushStructured();
      return 3;
    }
    diagFlushStructured();
    if (getEmitCertsJson()) emitCertsJson();
    return 0;
  }
  snapshotBeforeOpt(prog);
  optimizeProgram(prog);
  recordAllocPhase("optimizeProgram" as u8*);
  verifyAfterOpt(prog);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  pruneUnusedExterns(prog);
  verifyPostOptProgram(prog);
  if (diagErrorCount() > 0) { diagFlushStructured(); return 2; }
  let checkCtx = checkProgram(prog);
  recordAllocPhase("checkProgram" as u8*);
  if (checkErrorCount() > 0 || diagErrorCount() > 0) { diagFlushStructured(); return 2; }

  if (
    !useMirBackend &&
    !emitLeanMode &&
    !emitMirMode &&
    !emitWgslMode &&
    !emitSpirvMode
  ) {
    useMirBackend = true;
    if (!optMirExplicit) optMirLevel = 2;
  }

  if (emitMirMode || verifyMirMode || verifyMirRoundtripMode || optMirLevel > 0 || useMirBackend) {
    // WasmGC `0xfb` struct ops are WASM-only; lower managed classes to linear memory for C23/GPU/x64 backends.
    if (emitC23Mode || emitWgslMode || emitSpirvMode || emitElfX64Mode || emitObjX64Mode) {
      setWasmGcNative(false);
    }
    setEmitMirLocs(getEmitWasmNames() || emitMirMode || verifyMirRoundtripMode || emitC23Mode);
    clearIncrementalMirBase();
    let prevMirKeyHex = emptyKey;
    let prevMirIdx: MirModuleIndex? = null;
    let prevMirScMark = scratchMark();
    if (cacheEnabled && hasPrevCdb) {
      let prevKey = readDepsManifestMirKey(cacheDir, entryKeyHex);
      if (prevKey.len == 16) {
        prevMirKeyHex = prevKey;
        prevMirIdx = tryLoadCachedMirIndexScratch(cacheDir, prevKey);
        if (prevMirIdx != null) {
          setIncrementalMirIndex(prevMirIdx, 0 as u8*, 0, 0 as u64*, 0);
          setIncrementalMirPreOptimized(true);
        }
      }
    }
    let mirMod = lowerHirToMir(prog, checkCtx);
    recordAllocPhase("lowerHirToMir" as u8*);
    let precomputedSigHash: u64 = 0 as u64;
    if (useMirBackend && cacheEnabled) {
      precomputedSigHash = computeExportedSignatureHash(prog);
    }
    if (useMirBackend && !emitHeaderMode) {
      astPoolReset();
      recordAllocPhase("astPoolReset" as u8*);
    }
    // Skip re-verifying unchanged spliced functions (already verified under the same compiler fingerprint).
    // `MIR_OP_CALL` checks only read callee signature/effectMask, never `blkCount`.
    let verifySplicedMask = getSplicedMirFuncMask();
    let verifySplicedCount = getSplicedMirFuncCount();
    let mirErrBuf = new ByteBuffer(256);
    let mirErrs = verifyMirSkippingSpliced(mirMod, mirErrBuf, verifySplicedMask, verifySplicedCount)
      if (!verifyMirMode && prevMirIdx != null && (verifySplicedMask as usize) != 0 && verifySplicedCount > 0)
      else verifyMir(mirMod, mirErrBuf);
    recordAllocPhase("verifyMir" as u8*);
    if (mirErrs > 0) {
      if (mirErrBuf.len > 0) {
        mirErrBuf.writeByte(0);
        diagError(mirErrBuf.data as u8*);
      }
      diagFlushStructured();
      return 2;
    }
    if (optMirLevel > 0) {
      let optErr = new ByteBuffer(256);
      let doMirVerifyOpt = getVerifyOpt();
      let mirSnap = snapshotMirBeforeOpt(mirMod) if doMirVerifyOpt else new MirOptSnapshot(0);
      let optRc = optimizeMir(mirMod, optMirLevel, verifyMirOptMode || verifyMirMode, optErr);
      recordAllocPhase("optimizeMir" as u8*);
      if (optRc != 0) {
        optErr.writeByte(0);
        diagError(optErr.data as u8*);
        diagFlushStructured();
        return 2;
      }
      if (doMirVerifyOpt) {
        let tvErr = new ByteBuffer(256);
        let tvMismatches = verifyMirAfterOpt(mirMod, mirSnap, tvErr);
        if (tvMismatches > 0) {
          tvErr.writeByte(0);
          diagError(tvErr.data as u8*);
          diagFlushStructured();
          return 2;
        }
        if (getEmitCertsJson()) {
          emitCertsJson();
        }
      }
    }
    if (verifyMirRoundtripMode || emitMirMode) {
      let mirText = printMir(mirMod);
      if (verifyMirRoundtripMode) {
        let rtErr = new ByteBuffer(256);
        let parsed = parseMir(mirText.data as usize, mirText.len as i32, rtErr);
        if (parsed == null) {
          rtErr.writeByte(0);
          diagError(rtErr.data as u8*);
          diagFlushStructured();
          return 2;
        }
        let pm = parsed;
        let rtVerifyErrs = verifyMir(pm, rtErr);
        if (rtVerifyErrs > 0) {
          rtErr.writeByte(0);
          diagError(rtErr.data as u8*);
          diagFlushStructured();
          return 2;
        }
        if (!mirStructuralEqual(mirMod, pm, rtErr)) {
          rtErr.writeByte(0);
          diagError(rtErr.data as u8*);
          diagFlushStructured();
          return 2;
        }
      }
      if (emitMirMode) {
        let wrMir = writeFile(outPath.data as usize, outPath.len, mirText.data as usize, mirText.len);
        if (wrMir < 0) {
          diagError("failed to write mir output file");
          diagFlushStructured();
          return 3;
        }
        diagFlushStructured();
        if (getAllocStats()) printAllocStatsSummary();
        return 0;
      }
    }
    if (useMirBackend) {
      let saveMirKeyHex = emptyKey;
      if (cacheEnabled) {
        let sigHash = precomputedSigHash;
        let sigHashHex = formatHash64Hex(sigHash);
        let mirKeyHex = formatHash64Hex(computeModuleGraphHash(flagHash));
        saveMirKeyHex = mirKeyHex;
        compilerDbRecordSignature(cdb, 0, sigHash);
        if (
          saveCachedMirIncremental(
            cacheDir,
            mirKeyHex,
            mirMod,
            getLoweredFnBodyHashes(),
            getLoweredFnBodyHashCount(),
            prevMirIdx,
            getSplicedMirFuncMask(),
            getSplicedMirFuncCount()
          )
        ) {
          scratchReset(prevMirScMark);
          saveDepsManifestWithNorm(
            cacheDir,
            entryKeyHex,
            mirKeyHex,
            sigHashHex,
            getLoadedModuleCount(),
            getLoadedModulePathPtrs(),
            getLoadedModulePathLens(),
            getLoadedModuleHashes(),
            getLoadedModuleNormHashes()
          );
          compilerDbSaveSnapshot(cdb, cacheDir);
        } else {
          scratchReset(prevMirScMark);
        }
      } else {
        scratchReset(prevMirScMark);
      }
      if (emitHeaderMode) {
        let hdrBuf = emitC23Header(prog, checkCtx);
        let hdrPath = emitHeaderPath;
        if (hdrPath.len == 0) {
          let hb = new ByteBuffer(512);
          hb.writeView(outPath);
          hb.writeString(".h" as u8*);
          hdrPath = hb.toView();
        }
        let wrHdr = writeFile(hdrPath.data as usize, hdrPath.len, hdrBuf.data as usize, hdrBuf.len);
        if (wrHdr < 0) {
          diagError("failed to write C header output file");
          diagFlushStructured();
          return 3;
        }
      }
      return writeMirBackendOutput(mirMod, outPath, emitWgslMode, emitSpirvMode, emitC23Mode, emitC23SplitMode, emitElfX64Mode, emitObjX64Mode, emitExtraTarget, verifyCodegenMode, cacheDir, prevMirKeyHex, saveMirKeyHex, cacheEnabled);
    }
  }

  if (emitHeaderMode) {
    let hdrBuf = emitC23Header(prog, checkCtx);
    let hdrPath = emitHeaderPath;
    if (hdrPath.len == 0) {
      let hb = new ByteBuffer(512);
      hb.writeView(outPath);
      hb.writeString(".h" as u8*);
      hdrPath = hb.toView();
    }
    let wrHdr = writeFile(hdrPath.data as usize, hdrPath.len, hdrBuf.data as usize, hdrBuf.len);
    if (wrHdr < 0) {
      diagError("failed to write C header output file");
      diagFlushStructured();
      return 3;
    }
  }

  let outBuf = emitC23Mir(lowerHirToMir(prog, checkCtx)) if emitC23Mode else emitWasmMir(lowerHirToMir(prog, checkCtx));
  let wr = writeFile(outPath.data as usize, outPath.len, outBuf.data as usize, outBuf.len);
  if (wr < 0) {
    diagError("failed to write output file");
    diagFlushStructured();
    return 3;
  }
  diagFlushStructured();
  if (getAllocStats()) printAllocStatsSummary();
  return 0;
}
