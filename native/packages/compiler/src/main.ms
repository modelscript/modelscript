// SPDX-License-Identifier: AGPL-3.0-or-later
// Self-hosted ModelScript compiler (`msc`) CLI entrypoint and pipeline driver.
// Supports:
//   msc <input.ms> [-o <out.wasm>]   Compile to WebAssembly
//   msc check <input.ms>             Parse, elaborate, and typecheck without codegen
import { alloc, arenaAllocatedBytes, arenaInit, scratchAllocatedBytes } from "@modelscript/std/mem/arena";
import { writeFile } from "@modelscript/std/fs";
import { printError } from "@modelscript/std/io";
import { argumentCount, getArgument } from "@modelscript/std/sys";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { emitC23 } from "./emit/c23";
import { emitLean, getCapturedLeanOutput, setEmitLeanMode, setLeanEntryPath, setLeanIntBitVec, setLeanUnprovedOnly } from "./emit/lean";
import { emitWasmTier1, setEmitSharedMemory, setEmitWasmNames, setWasmTailCall } from "./emit/wasm";
import { setEmitBoundsCheck, setSanitizeOverflow } from "./emit/exprs";
import { diagError, diagErrorCount, diagReset, diagSetWarningsAsErrors } from "./diag";
import { setPkgTarget } from "./module/package";
import { loadEntryProgram } from "./module/loader";
import { checkErrorCount, DiagnosticLocale, setCheckDiagLocale } from "./check/diag";
import { checkProgram, checkProgramPreOpt, setWarnStrict } from "./check/index";
import { elaborateProgram } from "./elaborate/index";
import { canonicalizeUnionTypesInProgram } from "./ir/visit";
import { expandMacros } from "./passes/macros";
import { deferLowerProgram } from "./passes/defer";
import { monomorphProgram } from "./passes/monomorph";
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
import { setVerifyOpt, snapshotBeforeOpt, verifyAfterOpt } from "./passes/verify-opt";
import { verifyPostOptProgram } from "./passes/verify-post-opt";
import {
  VERIFY_MODE_INFER,
  VERIFY_MODE_OFF,
  VERIFY_MODE_STRICT,
  emitContractsJson,
  getEmitContractsJson,
  setEmitContractsJson,
  setVerifyMode,
} from "./passes/contracts";
import { emitCertsJson, getEmitCertsJson, setEmitCertsJson } from "./verify/cert";
import { emitProofLockJson, getEmitProofLock, setEmitProofLock } from "./verify/proof-lock";
import { emitSafetyAuditReport, getAuditSafety, setAuditSafety } from "./passes/audit-safety";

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

function printAllocStatsSummary(): void {
  let b = new ByteBuffer(128);
  b.writeString("alloc-stats: arena=" as u8*);
  b.writeDecimalI32(arenaAllocatedBytes() as i32);
  b.writeString("B scratch=" as u8*);
  b.writeDecimalI32(scratchAllocatedBytes() as i32);
  b.writeString("B\n" as u8*);
  printError(b.data as usize, b.len);
}

export function main(): i32 {
  arenaInit(32);
  diagReset();

  let argc = argumentCount();
  if (argc < 1) {
    diagError("usage: msc [check] <input.ms> [-o <out.wasm>]");
    return 1;
  }

  let arg0 = readArgStr(0, 512);
  if (arg0.len <= 0) {
    diagError("empty input path");
    return 1;
  }

  let checkOnly = arg0 == "check";
  let inPath = arg0;
  let nextArg = 1;

  if (checkOnly) {
    if (argc < 2) {
      diagError("usage: msc check <input.ms>");
      return 1;
    }
    inPath = readArgStr(1, 512);
    nextArg = 2;
  }

  // `--lang=ar` selects Arabic type-checker diagnostics; bounds checks default ON (`--no-bounds-check` opts out).
  let warnEnabled = false;
  let targetPrefix: String = "--target=";
  let stackLimitPrefix: String = "--stack-alloc-limit=";
  let fallbackPrefix: String = "--alloc-fallback=";
  let memoryPrefix: String = "--memory=";
  let profilePrefix: String = "--profile=";
  let emitPrefix: String = "--emit=";
  let verifyPrefix: String = "--verify=";
  let emitC23Mode = false;
  let emitLeanMode = false;
  let outPathExplicit = false;
  let outPath: String = "out.wasm";

  for (let i = nextArg; i < argc; i += 1) {
    let arg = readArgStr(i, 128);
    switch (arg) {
      case "--lang=ar": {
        setCheckDiagLocale(DiagnosticLocale.Ar);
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
        setEmitWasmNames(true);
        break;
      }
      case "--debug": {
        setEmitWasmNames(true);
        setEmitErrorTrace(true);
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
      case "--verify-opt": {
        setVerifyOpt(true);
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
        if (i + 1 < argc) {
          outPath = readArgStr(i + 1, 512);
          outPathExplicit = true;
          i += 1;
        }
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
          } else if (em == "lean") {
            emitLeanMode = true;
            emitC23Mode = false;
            setEmitLeanMode(true);
          } else {
            emitC23Mode = false;
            emitLeanMode = false;
          }
        } else if (arg.startsWith(verifyPrefix)) {
          let vm = arg.slice(verifyPrefix.len, arg.len);
          if (vm == "strict") setVerifyMode(VERIFY_MODE_STRICT);
          else if (vm == "off") setVerifyMode(VERIFY_MODE_OFF);
          else setVerifyMode(VERIFY_MODE_INFER);
        }
        break;
      }
    }
  }
  if (emitC23Mode && !outPathExplicit) {
    outPath = "out.c";
  } else if (emitLeanMode && !outPathExplicit) {
    outPath = "out.lean";
  }
  if (emitLeanMode) {
    setLeanEntryPath(inPath.data as usize, inPath.len);
  }

  let prog = loadEntryProgram(inPath);
  if (prog == null) return 2;
  if (warnEnabled) runLintWarnings(prog);
  expandMacros(prog);
  elaborateProgram(prog);
  // Pre-monomorph union canonicalization: flatten nested `__union`, sort members
  // lexicographically, and deduplicate (keeping node name `"__union"`) so generic
  // containers like `Box<A | B>` / `Box<B | A>` and virtual method overrides over
  // union types unify into a single canonical specialization while `lowerThrows`
  // can still inspect union error types in `throws A | B` clauses.
  canonicalizeUnionTypesInProgram(prog);
  monomorphProgram(prog);
  // Re-canonicalize any union types produced by monomorph substitution (e.g. `T | i32` -> `u32 | i32`).
  canonicalizeUnionTypesInProgram(prog);
  lowerScalarOptionals(prog);
  checkEffects(prog);
  if (diagErrorCount() > 0) return 2;
  analyzeAndLowerAllocations(prog);
  if (diagErrorCount() > 0) return 2;
  verifyAllocPlacement(prog);
  if (diagErrorCount() > 0) return 2;
  checkThreadSafety(prog);
  if (diagErrorCount() > 0) return 2;
  lowerNewExprs(prog);
  // Pass order: `lowerVirtualDispatch` MUST precede `lowerThrows` because `passes/throws.ms`
  // suppresses unhandled-throws diagnostics inside `*__vdispatch_*` wrappers (`isVdispatchName`)
  // and wraps non-throwing subclass overrides into `__ErrRet__<T>__<E>`.
  // `lowerUnions` MUST follow `lowerThrows` because `lowerThrows` checks `isUnionTypeNode` /
  // `isErrorTypeCompatible` on `throws A | B` and synthesizes `__union` error types for
  // multi-error `try { ... } catch` blocks (`scanTryBlockErrType`).
  lowerVirtualDispatch(prog);
  if (diagErrorCount() > 0) return 2;
  lowerThrows(prog);
  lowerUnions(prog);
  lowerInterfaceValues(prog);
  lowerValueStructs(prog);
  lowerRaii(prog);
  deferLowerProgram(prog);
  inlineAnnotatedFunctions(prog);
  if (diagErrorCount() > 0) return 2;
  // Type-check full unoptimized, unpruned AST before opt & DCE so dead branches
  // and uncalled functions are checked without clobbering owner metadata.
  checkProgramPreOpt(prog);
  if (checkErrorCount() > 0 || diagErrorCount() > 0) return 2;
  if (checkOnly) {
    if (getEmitContractsJson()) emitContractsJson();
    if (getEmitCertsJson()) emitCertsJson();
    if (getEmitProofLock()) emitProofLockJson(prog);
    if (getAuditSafety()) emitSafetyAuditReport(prog);
    if (getAllocStats()) printAllocStatsSummary();
    return 0;
  }
  if (emitLeanMode) {
    let leanBuf = getCapturedLeanOutput();
    let finalLean = leanBuf if leanBuf != null else emitLean(prog);
    let wrLean = writeFile(outPath.data as usize, outPath.len, finalLean.data as usize, finalLean.len);
    if (wrLean < 0) {
      diagError("failed to write lean output file");
      return 3;
    }
    if (getEmitCertsJson()) emitCertsJson();
    return 0;
  }
  snapshotBeforeOpt(prog);
  optimizeProgram(prog);
  verifyAfterOpt(prog);
  if (diagErrorCount() > 0) return 2;
  pruneUnusedExterns(prog);
  verifyPostOptProgram(prog);
  if (diagErrorCount() > 0) return 2;
  let checkCtx = checkProgram(prog);
  if (checkErrorCount() > 0 || diagErrorCount() > 0) return 2;

  let outBuf = emitC23(prog, checkCtx) if emitC23Mode else emitWasmTier1(prog, checkCtx);
  let wr = writeFile(outPath.data as usize, outPath.len, outBuf.data as usize, outBuf.len);
  if (wr < 0) {
    diagError("failed to write output file");
    return 3;
  }
  if (getAllocStats()) printAllocStatsSummary();
  return 0;
}
