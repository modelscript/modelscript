// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-hosted ModelScript compiler (`msc`) CLI entrypoint and pipeline driver.
// Supports:
//   msc <input.ms> [-o <out.wasm>]   Compile to WebAssembly
//   msc check <input.ms>             Parse, elaborate, and typecheck without codegen
import { alloc, arenaAllocatedBytes, arenaInit, scratchAllocatedBytes } from "@modelscript/std/mem/arena";
import { writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { argumentCount, getArgument } from "@modelscript/std/sys/bootstrap/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { emitC23Header, setC23EmitDebugLines, setC23StaticMemPages } from "./emit/c23-header";
import { emitC23Mir } from "./emit/c23-mir";
import { runLspServer } from "./lsp/server";
import { runNativeTests } from "./test-runner";
import { emitLean, getCapturedLeanOutput, setEmitLeanMode, setLeanAllowSorry, setLeanEntryPath, setLeanIntBitVec, setLeanUnprovedOnly } from "./emit/lean";
import { setEmitBoundsCheck, setEmitSharedMemory, setEmitWasmNames, setSanitizeOverflow, setWasmTailCall } from "./emit/config";
import { emitWasmMir } from "./emit/wasm-mir";
import { emitWgslMir } from "./emit/wgsl-mir";
import { emitSpirvMir } from "./emit/spirv-mir";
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
import { loadEntryProgram } from "./module/loader";
import { LANG_AR, LANG_EN } from "./parse/lexer";
import { setParserDefaultLangMask } from "./parse/driver";
import { checkErrorCount, DiagnosticLocale, setCheckDiagLocale } from "./check/diag";
import { checkProgram, checkProgramPreOpt, setWarnStrict } from "./check/index";
import { elaborateProgram } from "./elaborate/index";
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
  getAllocStats,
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
import { runLintWarnings } from "./passes/lint";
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
import { emitSafetyAuditReport, getAuditSafety, setAuditSafety } from "./passes/audit-safety";
import { lowerHirToMir, setEmitMirLocs } from "./passes/hir-to-mir";
import { verifyMir } from "./ir/mir-verify";
import { printMir } from "./ir/mir-print";
import { mirStructuralEqual, parseMir } from "./ir/mir-parse";
import { optimizeMir } from "./passes/mir-opt/mir-opt";
import { MirOptSnapshot, snapshotMirBeforeOpt, verifyMirAfterOpt } from "./passes/mir-opt/mir-verify-opt";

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
    let c = sv.data[i] as i32;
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
  b.writeString("B scratch=" as u8*);
  b.writeDecimalU64((scratchAllocatedBytes() as u32) as u64);
  b.writeString("B\n" as u8*);
  printError(b.data as usize, b.len);
}

export function main(): i32 {
  arenaInit(32);
  diagReset();

  let argc = argumentCount();
  if (argc < 1) {
    diagError("usage: msc [check|test] [options] <input.ms> [-o <out.wasm>]");
    return 1;
  }
  let firstArg = readArgStr(0, 64);
  if (firstArg.equals("test")) {
    return runNativeTests(argc, 1);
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
  let checkProofLockPrefix: String = "--check-proof-lock=";
  let checkProofLockPath: String = "";
  let dashPrefix: String = "-";
  let emitC23Mode = false;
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
        let helpMsg: String = "usage: msc [check|test] [options] <input.ms> [-o <out.wasm>]\noptions: --lsp --emit=wasm|c23|lean|mir|wasm-mir|c23-mir|wgsl-mir|spirv-mir --mir --emit-header[=<path.h>] --static-mem-pages=<N> --verify=infer|strict|runtime|off --verify-mir --verify-mir-roundtrip --verify-mir-opt --opt-mir[=0|1|2] --diag-format=text|json|sarif --target=<t> --memory=auto|gc|static --wasm-gc --shared-memory --wasm-tail-call --sanitize=overflow|bounds|all --check-bounds --no-bounds-check --check-threads --warn --warn-strict --warnings-as-errors --debug --emit-names --emit-contracts-json --emit-certs-json --emit-proof-lock --check-proof-lock=<path> --lean-allow-sorry --audit-safety --verify-opt --lang=ar --version\n";
        print(helpMsg.data as usize, helpMsg.len as usize);
        return 0;
      }
      case "--lsp": {
        return runLspServer();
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
            emitLeanMode = false;
            emitMirMode = false;
          } else if (em == "lean") {
            emitLeanMode = true;
            emitC23Mode = false;
            emitMirMode = false;
            setEmitLeanMode(true);
          } else if (em == "mir") {
            emitMirMode = true;
            emitC23Mode = false;
            emitLeanMode = false;
          } else if (em == "wasm-mir") {
            useMirBackend = true;
            emitC23Mode = false;
            emitLeanMode = false;
            emitMirMode = false;
            if (!optMirExplicit) optMirLevel = 2;
          } else if (em == "c23-mir") {
            useMirBackend = true;
            emitC23Mode = true;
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
            emitLeanMode = false;
            emitMirMode = false;
            if (!optMirExplicit) optMirLevel = 2;
          } else if (em == "spirv-mir" || em == "spirv") {
            useMirBackend = true;
            emitSpirvMode = true;
            emitWgslMode = false;
            emitC23Mode = false;
            emitLeanMode = false;
            emitMirMode = false;
            if (!optMirExplicit) optMirLevel = 2;
          } else if (em == "wasm") {
            emitC23Mode = false;
            emitLeanMode = false;
            emitMirMode = false;
            emitWgslMode = false;
            emitSpirvMode = false;
          } else {
            diagError("unknown --emit mode");
            return 1;
          }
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
        } else if (arg.startsWith(checkProofLockPrefix)) {
          checkProofLockPath = arg.slice(checkProofLockPrefix.len, arg.len);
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
  if (emitC23Mode && !outPathExplicit) {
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

  gLastPhaseArena = (arenaAllocatedBytes() as u32) as u64;
  gLastPhaseScratch = (scratchAllocatedBytes() as u32) as u64;
  let prog = loadEntryProgram(inPath);
  recordAllocPhase("loadEntryProgram" as u8*);
  if (prog == null) {
    diagFlushStructured();
    return 2;
  }
  if (warnEnabled) runLintWarnings(prog);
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
    // WasmGC `0xfb` struct ops are WASM-only; lower managed classes to linear memory for C23/GPU backends.
    if (emitC23Mode || emitWgslMode || emitSpirvMode) {
      setWasmGcNative(false);
    }
    setEmitMirLocs(getEmitWasmNames() || emitMirMode || verifyMirRoundtripMode || emitC23Mode);
    let mirMod = lowerHirToMir(prog, checkCtx);
    recordAllocPhase("lowerHirToMir" as u8*);
    let mirErrBuf = new ByteBuffer(256);
    let mirErrs = verifyMir(mirMod, mirErrBuf);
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
      let mirOutBuf = emitWgslMir(mirMod) if emitWgslMode else (
        emitSpirvMir(mirMod) if emitSpirvMode else (
          emitC23Mir(mirMod) if emitC23Mode else emitWasmMir(mirMod)
        )
      );
      recordAllocPhase("emitWasmMir" as u8*);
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
