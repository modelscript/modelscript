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
import { StringView } from "@modelscript/std/text/string-view";
import { emitWasmTier1, setEmitSharedMemory, setEmitWasmNames, setWasmTailCall } from "./emit/wasm";
import { setEmitBoundsCheck } from "./emit/exprs";
import { diagError, diagErrorCount, diagReset, diagSetWarningsAsErrors } from "./diag";
import { setPkgTarget } from "./module/package";
import { loadEntryProgram } from "./module/loader";
import { checkErrorCount, DiagnosticLocale, setCheckDiagLocale } from "./check/diag";
import { checkProgram, checkProgramPreOpt } from "./check/index";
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
  getAllocStats,
  setAllocFallback,
  setAllocStats,
  setAutoPlacementEnabled,
  setExplainAlloc,
  setStackAllocLimit,
  setWarnPtrLaunder,
  setWarnRcCycle,
  setWarnRedundantStackGuard,
} from "./passes/alloc-config";
import { analyzeAndLowerAllocations } from "./passes/alloc-analysis";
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

function readArgStr(idx: i32, maxLen: i32): StringView {
  let buf = alloc(maxLen);
  let len = getArgument(idx, buf, maxLen);
  return StringView.new(buf, len);
}

function parsePositiveI32(sv: StringView): i32 {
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

  let checkOnly = arg0.equals(StringView.fromCString("check" as usize));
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
  let langAr = StringView.fromCString("--lang=ar" as usize);
  let targetPrefix = StringView.fromCString("--target=" as usize);
  let flagCheckBounds = StringView.fromCString("--check-bounds" as usize);
  let flagNoBoundsCheck = StringView.fromCString("--no-bounds-check" as usize);
  let flagEmitNames = StringView.fromCString("--emit-names" as usize);
  let flagSharedMemory = StringView.fromCString("--shared-memory" as usize);
  let flagWasmTailCall = StringView.fromCString("--wasm-tail-call" as usize);
  let flagWarn = StringView.fromCString("--warn" as usize);
  let flagDebug = StringView.fromCString("--debug" as usize);
  let warnEnabled = false;
  let flagExplainAlloc = StringView.fromCString("--explain-alloc" as usize);
  let flagAllocStats = StringView.fromCString("--alloc-stats" as usize);
  let flagWarnRedundantStack = StringView.fromCString("--warn-redundant-stack-guard" as usize);
  let flagWarnPtrLaunder = StringView.fromCString("--warn-ptr-launder" as usize);
  let flagWarnRcCycle = StringView.fromCString("--warn-rc-cycle" as usize);
  let flagWarningsAsErrors = StringView.fromCString("--warnings-as-errors" as usize);
  let flagNoAutoAlloc = StringView.fromCString("--no-auto-alloc" as usize);
  let stackLimitPrefix = StringView.fromCString("--stack-alloc-limit=" as usize);
  let fallbackPrefix = StringView.fromCString("--alloc-fallback=" as usize);
  let profilePrefix = StringView.fromCString("--profile=" as usize);
  let flagO = StringView.fromCString("-o" as usize);
  let outPath = StringView.fromCString("out.wasm" as usize);

  for (let i = nextArg; i < argc; i += 1) {
    let arg = readArgStr(i, 128);
    if (arg.equals(langAr)) setCheckDiagLocale(DiagnosticLocale.Ar);
    if (arg.equals(flagCheckBounds)) setEmitBoundsCheck(1);
    if (arg.equals(flagNoBoundsCheck)) setEmitBoundsCheck(0);
    if (arg.equals(flagEmitNames) || arg.equals(flagDebug)) setEmitWasmNames(true);
    if (arg.equals(flagDebug)) setEmitErrorTrace(true);
    if (arg.equals(flagSharedMemory)) setEmitSharedMemory(1);
    if (arg.equals(flagWasmTailCall)) setWasmTailCall(true);
    if (arg.equals(flagWarn)) warnEnabled = true;
    if (arg.equals(flagExplainAlloc)) setExplainAlloc(true);
    if (arg.equals(flagAllocStats)) setAllocStats(true);
    if (arg.equals(flagWarnRedundantStack)) setWarnRedundantStackGuard(true);
    if (arg.equals(flagWarnPtrLaunder)) setWarnPtrLaunder(true);
    if (arg.equals(flagWarnRcCycle)) setWarnRcCycle(true);
    if (arg.equals(flagWarningsAsErrors)) diagSetWarningsAsErrors(true);
    if (arg.equals(flagNoAutoAlloc)) setAutoPlacementEnabled(false);
    if (arg.startsWith(targetPrefix)) {
      setPkgTarget(arg.slice(9, arg.len));
    }
    if (arg.startsWith(stackLimitPrefix)) {
      let lim = parsePositiveI32(arg.slice(20, arg.len));
      if (lim >= 0) setStackAllocLimit(lim);
    }
    if (arg.startsWith(fallbackPrefix)) {
      let mode = arg.slice(17, arg.len);
      if (mode.equals(StringView.fromCString("heap" as usize))) setAllocFallback(ALLOC_FALLBACK_HEAP);
      else if (mode.equals(StringView.fromCString("rc" as usize))) setAllocFallback(ALLOC_FALLBACK_RC);
      else setAllocFallback(ALLOC_FALLBACK_ARENA);
    }
    if (arg.startsWith(profilePrefix)) {
      let prof = arg.slice(10, arg.len);
      if (prof.equals(StringView.fromCString("server" as usize))) {
        setAllocFallback(ALLOC_FALLBACK_RC);
      }
    }
    if (arg.equals(flagO) && i + 1 < argc) {
      outPath = readArgStr(i + 1, 512);
      i += 1;
    }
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
    if (getAllocStats()) printAllocStatsSummary();
    return 0;
  }
  optimizeProgram(prog);
  pruneUnusedExterns(prog);
  let checkCtx = checkProgram(prog);
  if (checkErrorCount() > 0 || diagErrorCount() > 0) return 2;

  let wasm = emitWasmTier1(prog, checkCtx);
  let wr = writeFile(outPath.data as usize, outPath.len, wasm.data as usize, wasm.len);
  if (wr < 0) {
    diagError("failed to write output wasm");
    return 3;
  }
  if (getAllocStats()) printAllocStatsSummary();
  return 0;
}
