// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Embedded Concurrency (MISRA C:2023 Rules 22.11–22.20) & Control-Loop Stability Verifier.
 *
 * Provides two formal static analysis entry points for embedded and safety-critical C:
 *   1. `verifyEmbeddedConcurrency`:
 *      Detects ISR / concurrent-task entry points (`options.isrFunctions`,
 *      `__attribute__((interrupt))`, `ISR(...)`, `// @isr`), tracks shared global reads/writes,
 *      IRQ-disable / mutex critical sections (`__disable_irq()`/`__enable_irq()`,
 *      `taskENTER_CRITICAL()`/`taskEXIT_CRITICAL()`, `pthread_mutex_lock`/`pthread_mutex_unlock`),
 *      and `_Atomic`/`volatile` qualifiers to flag:
 *        - `MISRA_22_11_DATA_RACE`
 *        - `MISRA_TORN_64BIT_ACCESS`
 *        - `MISRA_MISSING_VOLATILE`
 *
 *   2. `verifyControlLoopStability`:
 *      Parses C control-loop step functions via `parseCScript`, unrolls persistent/static
 *      state recurrences using `NumericalInterval` + `AffineDomain` + `checkCatastrophicCancellation`
 *      from `@modelscript/runtime`, and flags:
 *        - `CONTROL_LOOP_DIVERGENCE`
 *        - `CONTROL_LOOP_NAN_INF`
 *        - `CONTROL_LOOP_CANCELLATION`
 */

import {
  Aff,
  AffineDomain,
  ArraySegmentState,
  createAffineDomain,
  ShapeDomain,
  ShapeState,
  type SymbolicHeap,
} from "@modelscript/formal";
import {
  checkCatastrophicCancellation,
  checkFloatSpecial,
  IC3Engine,
  Interval,
  NumericalInterval,
  type IC3ProofResult,
  type LitId,
  type TransitionSystem,
} from "@modelscript/runtime";
import { parseCScript, type CExpr, type CStmt } from "../ast.js";

// =============================================================================
// Public Types — Embedded Concurrency
// =============================================================================

export type EmbeddedConcurrencyDiagnosticCode =
  | "MISRA_22_11_DATA_RACE"
  | "MISRA_TORN_64BIT_ACCESS"
  | "MISRA_MISSING_VOLATILE"
  | "MISRA_PRIORITY_CEILING_VIOLATION"
  | "ISR_RING_BUFFER_INVARIANT_VIOLATION"
  | "MISRA_MEMCPY_OVERLAP";

export interface EmbeddedConcurrencyDiagnostic {
  code: EmbeddedConcurrencyDiagnosticCode;
  misraRule: string;
  severity: "error" | "warning";
  message: string;
  variable: string;
  functionName: string;
  line: number;
  col: number;
  column: number;
}

export interface EmbeddedConcurrencyOptions {
  isrFunctions?: string[] | undefined;
  pointerBits?: 32 | 64 | undefined;
  /** Optional priority map for tasks, ISRs, and mutex/lock priority ceilings (higher number = higher priority). */
  priorities?: Record<string, number> | undefined;
  /** Enable IC3Engine priority-ceiling / ISR preemption interleaving & ring-buffer invariant verification (default: true). */
  verifyPreemptionIc3?: boolean | undefined;
  /** Enable ShapeDomain + ArraySegmentState buffer-overlap checks for memcpy/memmove (default: true). */
  checkBufferOverlap?: boolean | undefined;
}

export interface IsrIc3CheckResult {
  readonly kind: "priority_ceiling_interleaving" | "ring_buffer_invariant";
  readonly target: string;
  readonly ic3Result: IC3ProofResult;
  readonly safe: boolean;
}

export interface BufferOverlapCheckResult {
  readonly callee: string;
  readonly dst: string;
  readonly src: string;
  readonly lengthBytes?: number | undefined;
  readonly mayOverlap: boolean;
  readonly definiteOverlap: boolean;
  readonly safeViaMemmove: boolean;
  readonly reason: string;
  readonly line: number;
  readonly col: number;
}

export interface SharedVariableInfo {
  name: string;
  baseType: string;
  isVolatile: boolean;
  isAtomic: boolean;
  is64Bit: boolean;
  isConst: boolean;
  line: number;
  col: number;
}

export interface EmbeddedConcurrencyReport {
  verified: boolean;
  pointerBits: 32 | 64;
  isrFunctions: string[];
  sharedVariables: SharedVariableInfo[];
  diagnostics: EmbeddedConcurrencyDiagnostic[];
  ic3Checks?: IsrIc3CheckResult[] | undefined;
  bufferOverlapChecks?: BufferOverlapCheckResult[] | undefined;
}

// =============================================================================
// Public Types — Control-Loop Stability
// =============================================================================

export type ControlLoopDiagnosticCode =
  "CONTROL_LOOP_DIVERGENCE" | "CONTROL_LOOP_NAN_INF" | "CONTROL_LOOP_CANCELLATION";

export interface ControlLoopDiagnostic {
  code: ControlLoopDiagnosticCode;
  severity: "error" | "warning";
  message: string;
  variable?: string | undefined;
  step?: number | undefined;
  line: number;
  col: number;
  column: number;
}

export interface ControlLoopStabilityOptions {
  stepFunction?: string | undefined;
  steps?: number | undefined;
  inputBounds?: Record<string, { min: number; max: number }> | undefined;
  stateBounds?: Record<string, { min: number; max: number }> | undefined;
  divergenceLimit?: number | undefined;
}

export interface ControlLoopStabilityReport {
  verified: boolean;
  stable: boolean;
  stepFunction: string;
  stepsAnalyzed: number;
  finalStateBounds: Record<string, { min: number; max: number }>;
  returnBounds?: { min: number; max: number } | undefined;
  diagnostics: ControlLoopDiagnostic[];
}

// =============================================================================
// Raw C Pre-Scanner & Line-Preserving Sanitizer
// =============================================================================

interface RawToken {
  kind: "IDENT" | "NUMBER" | "STRING" | "CHAR" | "OP" | "PUNCT";
  value: string;
  start: number;
  end: number;
  line: number;
  col: number;
  precedingIsrComment: boolean;
}

interface ScannedCMetadata {
  sanitizedSource: string;
  globals: Map<string, SharedVariableInfo>;
  isrAnnotatedFunctions: Set<string>;
  isrMacroDisplayNames: Map<string, string>;
  staticLocalsByFunction: Map<string, Set<string>>;
}

const C_QUALIFIER_WORDS = new Set([
  "static",
  "volatile",
  "__volatile__",
  "_Atomic",
  "extern",
  "inline",
  "__inline",
  "__inline__",
  "register",
  "restrict",
  "__restrict",
  "__restrict__",
]);

const C_TYPE_KEYWORDS = new Set([
  "void",
  "char",
  "short",
  "int",
  "long",
  "float",
  "double",
  "signed",
  "unsigned",
  "bool",
  "_Bool",
  "size_t",
  "uint8_t",
  "uint16_t",
  "uint32_t",
  "uint64_t",
  "int8_t",
  "int16_t",
  "int32_t",
  "int64_t",
  "int_least64_t",
  "uint_least64_t",
  "int_fast64_t",
  "uint_fast64_t",
  "intptr_t",
  "uintptr_t",
  "real_T",
  "time_T",
  "pthread_mutex_t",
  "SemaphoreHandle_t",
  "osMutexId_t",
  "TickType_t",
  "BaseType_t",
  "UBaseType_t",
  "struct",
  "union",
  "enum",
]);

const ATOMIC_TYPEDEF_MAP: Record<string, { baseType: string; is64Bit: boolean; replacement: string }> = {
  atomic_bool: { baseType: "bool", is64Bit: false, replacement: "bool" },
  atomic_char: { baseType: "char", is64Bit: false, replacement: "char" },
  atomic_schar: { baseType: "signed char", is64Bit: false, replacement: "int" },
  atomic_uchar: { baseType: "unsigned char", is64Bit: false, replacement: "int" },
  atomic_short: { baseType: "short", is64Bit: false, replacement: "short" },
  atomic_ushort: { baseType: "unsigned short", is64Bit: false, replacement: "int" },
  atomic_int: { baseType: "int", is64Bit: false, replacement: "int" },
  atomic_uint: { baseType: "unsigned int", is64Bit: false, replacement: "int" },
  atomic_long: { baseType: "long", is64Bit: false, replacement: "long" },
  atomic_ulong: { baseType: "unsigned long", is64Bit: false, replacement: "long" },
  atomic_llong: { baseType: "long long", is64Bit: true, replacement: "long" },
  atomic_ullong: { baseType: "unsigned long long", is64Bit: true, replacement: "long" },
  atomic_int64_t: { baseType: "int64_t", is64Bit: true, replacement: "long" },
  atomic_uint64_t: { baseType: "uint64_t", is64Bit: true, replacement: "long" },
  atomic_int_least64_t: { baseType: "int_least64_t", is64Bit: true, replacement: "long" },
  atomic_uint_least64_t: { baseType: "uint_least64_t", is64Bit: true, replacement: "long" },
  atomic_size_t: { baseType: "size_t", is64Bit: false, replacement: "size_t" },
  atomic_flag: { baseType: "bool", is64Bit: false, replacement: "bool" },
};

const TYPE_REPLACEMENTS: Record<string, string> = {
  int64_t: "long",
  uint64_t: "long",
  int_least64_t: "long",
  uint_least64_t: "long",
  int_fast64_t: "long",
  uint_fast64_t: "long",
  intptr_t: "long",
  uintptr_t: "long",
  _Bool: "bool",
  pthread_mutex_t: "int",
  SemaphoreHandle_t: "int",
  osMutexId_t: "int",
  TickType_t: "uint32_t",
  BaseType_t: "int",
  UBaseType_t: "uint32_t",
};

function is64BitTypeName(baseType: string): boolean {
  const norm = baseType.replace(/\s+/g, " ").trim();
  if (
    norm === "double" ||
    norm === "long double" ||
    norm === "int64_t" ||
    norm === "uint64_t" ||
    norm === "int_least64_t" ||
    norm === "uint_least64_t" ||
    norm === "int_fast64_t" ||
    norm === "uint_fast64_t"
  ) {
    return true;
  }
  return /\blong\s+long\b/.test(norm);
}

function padReplacement(originalLength: number, replacement: string): string {
  if (replacement.length >= originalLength) return replacement;
  return replacement + " ".repeat(originalLength - replacement.length);
}

function blankSpanPreservingNewlines(chars: string[], start: number, end: number): void {
  for (let idx = start; idx < end && idx < chars.length; idx++) {
    if (chars[idx] !== "\n" && chars[idx] !== "\r") {
      chars[idx] = " ";
    }
  }
}

function writeSpan(chars: string[], start: number, end: number, text: string): void {
  const padded = padReplacement(end - start, text);
  if (padded.length === end - start) {
    for (let k = 0; k < padded.length; k++) {
      chars[start + k] = padded[k] ?? " ";
    }
  } else {
    blankSpanPreservingNewlines(chars, start, end);
    const sliceLen = Math.min(text.length, end - start);
    for (let k = 0; k < sliceLen; k++) {
      chars[start + k] = text[k] ?? " ";
    }
  }
}

function stripPreprocessorDirectivesPreservingLines(source: string): string {
  const lines = source.split(/\r?\n/);
  const out: string[] = [];
  let inContinuation = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (inContinuation || trimmed.startsWith("#")) {
      out.push("");
      inContinuation = trimmed.endsWith("\\");
    } else {
      out.push(line);
    }
  }
  return out.join("\n");
}

function tokenizeRaw(text: string): RawToken[] {
  const tokens: RawToken[] = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  let lineStart = 0;
  let pendingIsrComment = false;

  while (i < n) {
    const ch = text[i] ?? "";
    if (ch === "\n") {
      line++;
      i++;
      lineStart = i;
      continue;
    }
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    // Line comment
    if (ch === "/" && text[i + 1] === "/") {
      const start = i;
      while (i < n && text[i] !== "\n") i++;
      const commentText = text.slice(start, i);
      if (/@isr\b/i.test(commentText)) {
        pendingIsrComment = true;
      }
      continue;
    }
    // Block comment
    if (ch === "/" && text[i + 1] === "*") {
      const start = i;
      i += 2;
      while (i + 1 < n && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") {
          line++;
          lineStart = i + 1;
        }
        i++;
      }
      i = Math.min(n, i + 2);
      const commentText = text.slice(start, i);
      if (/@isr\b/i.test(commentText)) {
        pendingIsrComment = true;
      }
      continue;
    }

    const col = i - lineStart + 1;

    if (ch === '"') {
      const start = i;
      i++;
      while (i < n && text[i] !== '"') {
        if (text[i] === "\\") i++;
        if (text[i] === "\n") {
          line++;
          lineStart = i + 1;
        }
        i++;
      }
      i = Math.min(n, i + 1);
      tokens.push({
        kind: "STRING",
        value: text.slice(start, i),
        start,
        end: i,
        line,
        col,
        precedingIsrComment: pendingIsrComment,
      });
      pendingIsrComment = false;
      continue;
    }

    if (ch === "'") {
      const start = i;
      i++;
      while (i < n && text[i] !== "'") {
        if (text[i] === "\\") i++;
        i++;
      }
      i = Math.min(n, i + 1);
      tokens.push({
        kind: "CHAR",
        value: text.slice(start, i),
        start,
        end: i,
        line,
        col,
        precedingIsrComment: pendingIsrComment,
      });
      pendingIsrComment = false;
      continue;
    }

    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < n && /[0-9]/.test(text[i + 1] ?? ""))) {
      const start = i;
      while (i < n) {
        const cur = text[i] ?? "";
        if (/[0-9.a-fA-FxXpP_uUlL]/.test(cur)) {
          i++;
        } else if ((cur === "e" || cur === "E") && i + 1 < n) {
          i++;
          if (text[i] === "+" || text[i] === "-") i++;
        } else {
          break;
        }
      }
      tokens.push({
        kind: "NUMBER",
        value: text.slice(start, i),
        start,
        end: i,
        line,
        col,
        precedingIsrComment: pendingIsrComment,
      });
      pendingIsrComment = false;
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_]/.test(text[i] ?? "")) i++;
      tokens.push({
        kind: "IDENT",
        value: text.slice(start, i),
        start,
        end: i,
        line,
        col,
        precedingIsrComment: pendingIsrComment,
      });
      pendingIsrComment = false;
      continue;
    }

    if ("(){}[],;".includes(ch)) {
      tokens.push({
        kind: "PUNCT",
        value: ch,
        start: i,
        end: i + 1,
        line,
        col,
        precedingIsrComment: pendingIsrComment,
      });
      pendingIsrComment = false;
      i++;
      continue;
    }

    const two = text.slice(i, i + 2);
    if (
      ["==", "!=", "<=", ">=", "&&", "||", "<<", ">>", "++", "--", "->", "+=", "-=", "*=", "/=", "%="].includes(two)
    ) {
      tokens.push({
        kind: "OP",
        value: two,
        start: i,
        end: i + 2,
        line,
        col,
        precedingIsrComment: pendingIsrComment,
      });
      pendingIsrComment = false;
      i += 2;
      continue;
    }

    tokens.push({
      kind: "OP",
      value: ch,
      start: i,
      end: i + 1,
      line,
      col,
      precedingIsrComment: pendingIsrComment,
    });
    pendingIsrComment = false;
    i++;
  }

  return tokens;
}

function findMatchingParen(tokens: RawToken[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) break;
    if (tok.kind === "PUNCT" && tok.value === "(") depth++;
    else if (tok.kind === "PUNCT" && tok.value === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return tokens.length - 1;
}

function scanAndSanitizeCSource(source: string): ScannedCMetadata {
  const noPreproc = stripPreprocessorDirectivesPreservingLines(source);
  const tokens = tokenizeRaw(noPreproc);
  const chars = noPreproc.split("");

  const globals = new Map<string, SharedVariableInfo>();
  const isrAnnotatedFunctions = new Set<string>();
  const isrMacroDisplayNames = new Map<string, string>();
  const staticLocalsByFunction = new Map<string, Set<string>>();

  // Pass 1: Sanitize attributes, qualifiers, _Atomic(...), and non-builtin 64-bit types,
  // while collecting top-level metadata and ISR annotations.
  let braceDepth = 0;
  let pendingIsr = false;
  let currentFunction: string | null = null;
  let currentFuncDepth = -1;

  // Buffer of top-level tokens for declaration/function analysis
  let stmtTokens: RawToken[] = [];
  let stmtIsVolatile = false;
  let stmtIsAtomic = false;
  let stmtIsConst = false;
  let stmtIsStatic = false;
  let stmtIsIsrAttr = false;

  const resetTopStmt = (): void => {
    stmtTokens = [];
    stmtIsVolatile = false;
    stmtIsAtomic = false;
    stmtIsConst = false;
    stmtIsStatic = false;
    stmtIsIsrAttr = false;
  };

  // Track inner statements inside functions to spot `static` local declarations
  let innerStmtStart = true;
  let innerSawStatic = false;
  let innerTypeSeen = false;

  // Record ISR(...) header rewrites (applied from back to front on the string)
  const spliceEdits: { start: number; end: number; text: string }[] = [];
  const skipTokenIndices = new Set<number>();

  for (let idx = 0; idx < tokens.length; idx++) {
    if (skipTokenIndices.has(idx)) continue;
    const tok = tokens[idx];
    if (!tok) continue;

    if (tok.precedingIsrComment && braceDepth === 0) {
      pendingIsr = true;
    }

    // Handle __attribute__((...)) anywhere
    if (tok.kind === "IDENT" && tok.value === "__attribute__") {
      const openTok = tokens[idx + 1];
      if (openTok && openTok.kind === "PUNCT" && openTok.value === "(") {
        const closeIdx = findMatchingParen(tokens, idx + 1);
        const closeTok = tokens[closeIdx];
        for (let k = idx + 1; k <= closeIdx; k++) {
          const inner = tokens[k];
          if (
            inner &&
            inner.kind === "IDENT" &&
            (inner.value === "interrupt" ||
              inner.value === "__interrupt__" ||
              inner.value === "signal" ||
              inner.value === "__signal__")
          ) {
            if (braceDepth === 0) {
              stmtIsIsrAttr = true;
              pendingIsr = true;
            }
          }
        }
        if (closeTok) {
          blankSpanPreservingNewlines(chars, tok.start, closeTok.end);
        }
        idx = closeIdx;
        continue;
      }
    }

    // Handle _Atomic(type)
    if (tok.kind === "IDENT" && tok.value === "_Atomic") {
      const nextTok = tokens[idx + 1];
      if (nextTok && nextTok.kind === "PUNCT" && nextTok.value === "(") {
        const closeIdx = findMatchingParen(tokens, idx + 1);
        const closeTok = tokens[closeIdx];
        blankSpanPreservingNewlines(chars, tok.start, nextTok.end);
        skipTokenIndices.add(idx + 1);
        if (closeTok) {
          blankSpanPreservingNewlines(chars, closeTok.start, closeTok.end);
          skipTokenIndices.add(closeIdx);
        }
        if (braceDepth === 0) {
          stmtIsAtomic = true;
        }
        continue;
      }
    }

    // Sanitize C qualifiers
    if (tok.kind === "IDENT" && C_QUALIFIER_WORDS.has(tok.value)) {
      if (tok.value === "volatile" || tok.value === "__volatile__") {
        if (braceDepth === 0) stmtIsVolatile = true;
      } else if (tok.value === "_Atomic") {
        if (braceDepth === 0) stmtIsAtomic = true;
      } else if (tok.value === "static") {
        if (braceDepth === 0) stmtIsStatic = true;
        else if (innerStmtStart) innerSawStatic = true;
      }
      blankSpanPreservingNewlines(chars, tok.start, tok.end);
      continue;
    }

    if (tok.kind === "IDENT" && tok.value === "const") {
      if (braceDepth === 0) stmtIsConst = true;
    }

    // Sanitize atomic_* typedefs
    if (tok.kind === "IDENT") {
      const atomicSpec = ATOMIC_TYPEDEF_MAP[tok.value];
      if (atomicSpec) {
        if (braceDepth === 0) {
          stmtIsAtomic = true;
        }
        writeSpan(chars, tok.start, tok.end, atomicSpec.replacement);
      } else {
        const rep = TYPE_REPLACEMENTS[tok.value];
        if (rep) {
          writeSpan(chars, tok.start, tok.end, rep);
        }
      }
    }

    // Handle ISR(VECTOR) { ... } at top level
    if (braceDepth === 0 && tok.kind === "IDENT" && tok.value === "ISR" && stmtTokens.length === 0) {
      const openTok = tokens[idx + 1];
      const vecTok = tokens[idx + 2];
      const closeTok = tokens[idx + 3];
      const braceTok = tokens[idx + 4];
      if (openTok?.value === "(" && vecTok?.kind === "IDENT" && closeTok?.value === ")" && braceTok?.value === "{") {
        const internalName = `__isr__${vecTok.value}`;
        const displayName = `ISR(${vecTok.value})`;
        isrAnnotatedFunctions.add(displayName);
        isrMacroDisplayNames.set(internalName, displayName);
        spliceEdits.push({
          start: tok.start,
          end: closeTok.end,
          text: `void ${internalName}(void)`,
        });
        currentFunction = displayName;
        currentFuncDepth = 0;
        pendingIsr = false;
        resetTopStmt();
        braceDepth = 1;
        innerStmtStart = true;
        innerSawStatic = false;
        innerTypeSeen = false;
        idx += 4;
        continue;
      }
    }

    if (braceDepth === 0) {
      if (tok.kind === "PUNCT" && tok.value === "{") {
        // Determine if stmtTokens represents a function definition header
        const fnName = extractFunctionNameFromHeader(stmtTokens);
        if (fnName) {
          if (pendingIsr || stmtIsIsrAttr) {
            isrAnnotatedFunctions.add(fnName);
          }
          currentFunction = fnName;
          currentFuncDepth = 0;
          pendingIsr = false;
        }
        resetTopStmt();
        braceDepth = 1;
        innerStmtStart = true;
        innerSawStatic = false;
        innerTypeSeen = false;
        continue;
      }

      if (tok.kind === "PUNCT" && tok.value === ";") {
        // Check if this is a function prototype with pending @isr / __attribute__((interrupt))
        const protoFnName = extractFunctionNameFromHeader(stmtTokens);
        if (protoFnName) {
          if (pendingIsr || stmtIsIsrAttr) {
            isrAnnotatedFunctions.add(protoFnName);
          }
          pendingIsr = false;
          resetTopStmt();
          continue;
        }

        // Otherwise extract top-level global variable declarations
        if (!stmtTokens.some((t) => t.value === "typedef")) {
          const parsedGlobals = extractGlobalDeclsFromTokens(stmtTokens, {
            isVolatile: stmtIsVolatile,
            isAtomic: stmtIsAtomic,
            isConst: stmtIsConst,
            isStatic: stmtIsStatic,
          });
          for (const g of parsedGlobals) {
            globals.set(g.name, g);
          }
        }
        pendingIsr = false;
        resetTopStmt();
        continue;
      }

      stmtTokens.push(tok);
      continue;
    }

    // Inside braceDepth > 0
    if (tok.kind === "PUNCT" && tok.value === "{") {
      braceDepth++;
      innerStmtStart = true;
      innerSawStatic = false;
      innerTypeSeen = false;
      continue;
    }
    if (tok.kind === "PUNCT" && tok.value === "}") {
      braceDepth--;
      if (braceDepth === currentFuncDepth) {
        currentFunction = null;
        currentFuncDepth = -1;
      }
      innerStmtStart = true;
      innerSawStatic = false;
      innerTypeSeen = false;
      continue;
    }
    if (tok.kind === "PUNCT" && tok.value === ";") {
      innerStmtStart = true;
      innerSawStatic = false;
      innerTypeSeen = false;
      continue;
    }

    if (innerSawStatic && currentFunction) {
      if (tok.kind === "IDENT" && C_TYPE_KEYWORDS.has(tok.value)) {
        innerTypeSeen = true;
      } else if (tok.kind === "OP" && tok.value === "*") {
        // pointer star before declarator name
      } else if (innerTypeSeen && tok.kind === "IDENT") {
        let set = staticLocalsByFunction.get(currentFunction);
        if (!set) {
          set = new Set<string>();
          staticLocalsByFunction.set(currentFunction, set);
        }
        set.add(tok.value);
        innerSawStatic = false;
      } else if (tok.kind === "IDENT") {
        // Custom typedef name followed by variable name
        innerTypeSeen = true;
      }
    }
    innerStmtStart = false;
  }

  let sanitizedSource = chars.join("");
  if (spliceEdits.length > 0) {
    spliceEdits.sort((a, b) => b.start - a.start);
    for (const edit of spliceEdits) {
      sanitizedSource = sanitizedSource.slice(0, edit.start) + edit.text + sanitizedSource.slice(edit.end);
    }
  }

  return {
    sanitizedSource,
    globals,
    isrAnnotatedFunctions,
    isrMacroDisplayNames,
    staticLocalsByFunction,
  };
}

function extractFunctionNameFromHeader(tokens: RawToken[]): string | null {
  // Look for pattern `<type...> <name> ( ... )` where `(` is not preceded by `=`
  let eqSeen = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.kind === "OP" && tok.value === "=") {
      eqSeen = true;
      break;
    }
    if (tok.kind === "PUNCT" && tok.value === "(" && !eqSeen) {
      const prev = tokens[i - 1];
      if (prev && prev.kind === "IDENT" && !C_TYPE_KEYWORDS.has(prev.value)) {
        return prev.value;
      }
      return null;
    }
  }
  return null;
}

function extractGlobalDeclsFromTokens(
  tokens: RawToken[],
  flags: { isVolatile: boolean; isAtomic: boolean; isConst: boolean; isStatic: boolean },
): SharedVariableInfo[] {
  if (tokens.length < 2) return [];
  const results: SharedVariableInfo[] = [];

  // Collect base type tokens before the first declarator name
  const typeParts: string[] = [];
  let idx = 0;
  let isAtomicTypedef = false;
  let atomicTypedefIs64 = false;

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (!tok) break;
    if (tok.kind === "IDENT" && tok.value === "const") {
      idx++;
      continue;
    }
    if (tok.kind === "IDENT" && ATOMIC_TYPEDEF_MAP[tok.value]) {
      const spec = ATOMIC_TYPEDEF_MAP[tok.value];
      if (spec) {
        isAtomicTypedef = true;
        atomicTypedefIs64 = spec.is64Bit;
        typeParts.push(spec.baseType);
      }
      idx++;
      break;
    }
    if (tok.kind === "IDENT" && C_TYPE_KEYWORDS.has(tok.value)) {
      typeParts.push(tok.value);
      idx++;
      if ((tok.value === "struct" || tok.value === "union" || tok.value === "enum") && tokens[idx]?.kind === "IDENT") {
        const tag = tokens[idx];
        if (tag) {
          typeParts.push(tag.value);
          idx++;
        }
      }
      continue;
    }
    // Custom typedef at idx 0 if followed by another IDENT (the variable name)
    if (idx === 0 && tok.kind === "IDENT" && tokens[1]?.kind === "IDENT") {
      typeParts.push(tok.value);
      idx++;
    }
    break;
  }

  if (typeParts.length === 0) return [];
  const baseType = typeParts.join(" ");
  const is64Bit = atomicTypedefIs64 || is64BitTypeName(baseType);
  const isAtomic = flags.isAtomic || isAtomicTypedef;

  // Parse comma-separated declarators at depth 0
  let parenDepth = 0;
  let bracketDepth = 0;
  let expectingName = true;

  for (let i = idx; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) continue;
    if (tok.kind === "PUNCT" && tok.value === "(") {
      parenDepth++;
      continue;
    }
    if (tok.kind === "PUNCT" && tok.value === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (tok.kind === "PUNCT" && tok.value === "[") {
      bracketDepth++;
      continue;
    }
    if (tok.kind === "PUNCT" && tok.value === "]") {
      bracketDepth = Math.max(0, bracketDepth - 1);
      continue;
    }

    if (parenDepth === 0 && bracketDepth === 0) {
      if (tok.kind === "PUNCT" && tok.value === ",") {
        expectingName = true;
        continue;
      }
      if (tok.kind === "OP" && tok.value === "=") {
        expectingName = false;
        continue;
      }
      if (expectingName && tok.kind === "OP" && tok.value === "*") {
        continue;
      }
      if (expectingName && tok.kind === "IDENT") {
        results.push({
          name: tok.value,
          baseType,
          isVolatile: flags.isVolatile,
          isAtomic,
          is64Bit,
          isConst: flags.isConst,
          line: tok.line,
          col: tok.col,
        });
        expectingName = false;
      }
    }
  }

  return results;
}

// =============================================================================
// Part 1: Embedded Concurrency Verifier (MISRA C:2023 Rules 22.11–22.20)
// =============================================================================

interface AccessEvent {
  variable: string;
  functionName: string;
  isIsrContext: boolean;
  kind: "read" | "write";
  isRmw: boolean;
  inWhileCond: boolean;
  irqDisabled: boolean;
  mutexes: string[];
  isAtomicOp: boolean;
  line: number;
  col: number;
}

interface CriticalState {
  irqDepth: number;
  mutexCounts: Map<string, number>;
}

const IRQ_DISABLE_FUNCS = new Set([
  "__disable_irq",
  "taskENTER_CRITICAL",
  "taskENTER_CRITICAL_FROM_ISR",
  "portDISABLE_INTERRUPTS",
  "vPortEnterCritical",
  "cli",
  "disable_irq",
  "irq_disable",
  "osKernelLock",
]);

const IRQ_ENABLE_FUNCS = new Set([
  "__enable_irq",
  "taskEXIT_CRITICAL",
  "taskEXIT_CRITICAL_FROM_ISR",
  "portENABLE_INTERRUPTS",
  "vPortExitCritical",
  "sei",
  "enable_irq",
  "irq_enable",
  "osKernelUnlock",
]);

const MUTEX_LOCK_FUNCS = new Set(["pthread_mutex_lock", "mtx_lock", "xSemaphoreTake", "osMutexAcquire", "osMutexWait"]);

const MUTEX_UNLOCK_FUNCS = new Set(["pthread_mutex_unlock", "mtx_unlock", "xSemaphoreGive", "osMutexRelease"]);

function isC11AtomicCall(callee: string): boolean {
  return callee.startsWith("atomic_") || callee.startsWith("__atomic_");
}

function extractMutexName(args: CExpr[]): string {
  const first = args[0];
  if (!first) return "__default_mutex__";
  if (first.kind === "addressof") {
    if (first.varName) return first.varName;
    if (first.target?.kind === "var") return first.target.name;
  }
  if (first.kind === "var") return first.name;
  if (first.kind === "member" && first.object.kind === "var") {
    return `${first.object.name}.${first.field}`;
  }
  return "__default_mutex__";
}

function cloneCriticalState(state: CriticalState): CriticalState {
  return {
    irqDepth: state.irqDepth,
    mutexCounts: new Map(state.mutexCounts),
  };
}

function intersectCriticalStates(a: CriticalState, b: CriticalState): CriticalState {
  const mutexCounts = new Map<string, number>();
  for (const [k, ca] of a.mutexCounts) {
    const cb = b.mutexCounts.get(k);
    if (cb !== undefined) {
      const m = Math.min(ca, cb);
      if (m > 0) mutexCounts.set(k, m);
    }
  }
  return {
    irqDepth: Math.min(a.irqDepth, b.irqDepth),
    mutexCounts,
  };
}

function collectCallsFromExpr(expr: CExpr | undefined, out: Set<string>): void {
  if (!expr) return;
  switch (expr.kind) {
    case "call":
      out.add(expr.callee);
      for (const a of expr.args) collectCallsFromExpr(a, out);
      break;
    case "math":
      for (const a of expr.args) collectCallsFromExpr(a, out);
      break;
    case "binary":
      collectCallsFromExpr(expr.left, out);
      collectCallsFromExpr(expr.right, out);
      break;
    case "unary":
    case "cast":
    case "deref":
      collectCallsFromExpr(expr.expr, out);
      break;
    case "addressof":
      collectCallsFromExpr(expr.target, out);
      break;
    case "member":
      collectCallsFromExpr(expr.object, out);
      break;
    case "subscript":
      collectCallsFromExpr(expr.indexExpr, out);
      break;
    case "ternary":
      collectCallsFromExpr(expr.cond, out);
      collectCallsFromExpr(expr.thenExpr, out);
      collectCallsFromExpr(expr.elseExpr, out);
      break;
    default:
      break;
  }
}

function collectCallsFromStmts(stmts: CStmt[], out: Set<string>): void {
  for (const s of stmts) {
    switch (s.kind) {
      case "call":
        out.add(s.callee);
        for (const a of s.args) collectCallsFromExpr(a, out);
        break;
      case "assign":
        if (s.target.type === "subscript") collectCallsFromExpr(s.target.indexExpr, out);
        collectCallsFromExpr(s.expr, out);
        break;
      case "decl":
        collectCallsFromExpr(s.init, out);
        if (s.initElements) {
          for (const el of s.initElements) collectCallsFromExpr(el, out);
        }
        break;
      case "return":
        collectCallsFromExpr(s.expr, out);
        break;
      case "if":
        collectCallsFromExpr(s.condition, out);
        collectCallsFromStmts(s.thenBody, out);
        if (s.elseBody) collectCallsFromStmts(s.elseBody, out);
        break;
      case "while":
        collectCallsFromExpr(s.condition, out);
        collectCallsFromStmts(s.body, out);
        break;
      case "for":
        if (s.init) collectCallsFromStmts([s.init], out);
        collectCallsFromExpr(s.condition, out);
        if (s.step) collectCallsFromStmts([s.step], out);
        collectCallsFromStmts(s.body, out);
        break;
      case "switch":
        collectCallsFromExpr(s.expr, out);
        for (const c of s.cases) collectCallsFromStmts(c.body, out);
        break;
      case "block":
        collectCallsFromStmts(s.body, out);
        break;
      default:
        break;
    }
  }
}

function applyCriticalCall(callee: string, args: CExpr[], state: CriticalState): void {
  if (IRQ_DISABLE_FUNCS.has(callee)) {
    state.irqDepth++;
    return;
  }
  if (IRQ_ENABLE_FUNCS.has(callee)) {
    state.irqDepth = Math.max(0, state.irqDepth - 1);
    return;
  }
  if (MUTEX_LOCK_FUNCS.has(callee)) {
    const m = extractMutexName(args);
    state.mutexCounts.set(m, (state.mutexCounts.get(m) ?? 0) + 1);
    return;
  }
  if (MUTEX_UNLOCK_FUNCS.has(callee)) {
    const m = extractMutexName(args);
    const prev = state.mutexCounts.get(m) ?? 0;
    if (prev <= 1) state.mutexCounts.delete(m);
    else state.mutexCounts.set(m, prev - 1);
  }
}

function areAccessesSynchronized(a: AccessEvent, b: AccessEvent): boolean {
  if (a.isAtomicOp && b.isAtomicOp) return true;
  if (a.mutexes.some((m) => b.mutexes.includes(m))) return true;
  if (a.isIsrContext && !b.isIsrContext) return b.irqDisabled;
  if (b.isIsrContext && !a.isIsrContext) return a.irqDisabled;
  if (a.isIsrContext && b.isIsrContext) return a.irqDisabled && b.irqDisabled;
  return false;
}

/**
 * Verifies embedded C concurrency against MISRA C:2023 Rules 22.11–22.20:
 *   - Unprotected ISR / task data races (`MISRA_22_11_DATA_RACE`)
 *   - Non-atomic 64-bit torn accesses on 32-bit targets (`MISRA_TORN_64BIT_ACCESS`)
 *   - Missing `volatile` on ISR-mutated flags polled in `while` loops (`MISRA_MISSING_VOLATILE`)
 */
export function verifyEmbeddedConcurrency(
  source: string,
  options: EmbeddedConcurrencyOptions = {},
): EmbeddedConcurrencyReport {
  const pointerBits: 32 | 64 = options.pointerBits ?? 32;
  const meta = scanAndSanitizeCSource(source);
  const stmts = parseCScript(meta.sanitizedSource);

  const functions = new Map<string, { name: string; params: string[]; body: CStmt[] }>();
  for (const s of stmts) {
    if (s.kind === "func") {
      const displayName = meta.isrMacroDisplayNames.get(s.name) ?? s.name;
      functions.set(displayName, {
        name: displayName,
        params: s.params.map((p) => p.name),
        body: s.body,
      });
    }
  }

  // Determine ISR entry points
  const explicitIsrs = new Set(options.isrFunctions ?? []);
  const isrEntryPoints = new Set<string>();
  for (const fnName of functions.keys()) {
    if (meta.isrAnnotatedFunctions.has(fnName) || explicitIsrs.has(fnName)) {
      isrEntryPoints.add(fnName);
    } else if (fnName.startsWith("ISR(") && fnName.endsWith(")")) {
      const vec = fnName.slice(4, -1);
      if (explicitIsrs.has(vec)) isrEntryPoints.add(fnName);
    }
  }

  // Build call graph & propagate ISR / non-ISR reachability
  const callGraph = new Map<string, Set<string>>();
  for (const [fnName, fn] of functions) {
    const callees = new Set<string>();
    collectCallsFromStmts(fn.body, callees);
    callGraph.set(fnName, callees);
  }

  const isrReachable = new Set<string>();
  const isrQueue = Array.from(isrEntryPoints);
  while (isrQueue.length > 0) {
    const cur = isrQueue.shift();
    if (!cur || isrReachable.has(cur)) continue;
    isrReachable.add(cur);
    const callees = callGraph.get(cur);
    if (callees) {
      for (const c of callees) {
        if (functions.has(c) && !isrReachable.has(c)) {
          isrQueue.push(c);
        }
      }
    }
  }

  const nonIsrReachable = new Set<string>();
  const nonIsrQueue: string[] = [];
  for (const fnName of functions.keys()) {
    if (!isrReachable.has(fnName)) {
      nonIsrQueue.push(fnName);
    }
  }
  while (nonIsrQueue.length > 0) {
    const cur = nonIsrQueue.shift();
    if (!cur || nonIsrReachable.has(cur)) continue;
    nonIsrReachable.add(cur);
    const callees = callGraph.get(cur);
    if (callees) {
      for (const c of callees) {
        if (functions.has(c) && !nonIsrReachable.has(c)) {
          nonIsrQueue.push(c);
        }
      }
    }
  }

  // Collect accesses per global variable across all functions
  const accessesByVar = new Map<string, AccessEvent[]>();

  const recordAccess = (
    varName: string,
    fnName: string,
    isIsrContext: boolean,
    kind: "read" | "write",
    isRmw: boolean,
    inWhileCond: boolean,
    crit: CriticalState,
    isAtomicOp: boolean,
    line: number,
    col: number,
  ): void => {
    if (!meta.globals.has(varName)) return;
    let list = accessesByVar.get(varName);
    if (!list) {
      list = [];
      accessesByVar.set(varName, list);
    }
    list.push({
      variable: varName,
      functionName: fnName,
      isIsrContext,
      kind,
      isRmw,
      inWhileCond,
      irqDisabled: crit.irqDepth > 0,
      mutexes: Array.from(crit.mutexCounts.keys()),
      isAtomicOp,
      line,
      col,
    });
  };

  const analyzeFunctionInContext = (fnName: string, isIsrContext: boolean): void => {
    const fn = functions.get(fnName);
    if (!fn) return;
    const baseScope = new Set<string>(fn.params);

    const visitExpr = (
      expr: CExpr | undefined,
      scope: Set<string>,
      crit: CriticalState,
      inWhileCond: boolean,
    ): void => {
      if (!expr) return;
      switch (expr.kind) {
        case "var":
          if (!scope.has(expr.name)) {
            recordAccess(
              expr.name,
              fnName,
              isIsrContext,
              "read",
              false,
              inWhileCond,
              crit,
              false,
              expr.line ?? 1,
              expr.col ?? 1,
            );
          }
          break;
        case "subscript":
          if (!scope.has(expr.arrayName)) {
            recordAccess(
              expr.arrayName,
              fnName,
              isIsrContext,
              "read",
              false,
              inWhileCond,
              crit,
              false,
              expr.line ?? 1,
              expr.col ?? 1,
            );
          }
          visitExpr(expr.indexExpr, scope, crit, inWhileCond);
          break;
        case "member":
          visitExpr(expr.object, scope, crit, inWhileCond);
          break;
        case "addressof":
          if (expr.varName && !scope.has(expr.varName)) {
            recordAccess(
              expr.varName,
              fnName,
              isIsrContext,
              "read",
              false,
              inWhileCond,
              crit,
              false,
              expr.line ?? 1,
              expr.col ?? 1,
            );
          }
          if (expr.target && expr.target.kind !== "var") {
            visitExpr(expr.target, scope, crit, inWhileCond);
          }
          break;
        case "binary":
          visitExpr(expr.left, scope, crit, inWhileCond);
          visitExpr(expr.right, scope, crit, inWhileCond);
          break;
        case "unary":
        case "cast":
        case "deref":
          visitExpr(expr.expr, scope, crit, inWhileCond);
          break;
        case "ternary":
          visitExpr(expr.cond, scope, crit, inWhileCond);
          visitExpr(expr.thenExpr, scope, crit, inWhileCond);
          visitExpr(expr.elseExpr, scope, crit, inWhileCond);
          break;
        case "call": {
          applyCriticalCall(expr.callee, expr.args, crit);
          if (isC11AtomicCall(expr.callee)) {
            const targetArg = expr.args[0];
            const targetName =
              targetArg?.kind === "addressof"
                ? targetArg.varName
                : targetArg?.kind === "var"
                  ? targetArg.name
                  : undefined;
            const isStore =
              expr.callee.includes("store") || expr.callee.includes("exchange") || expr.callee.includes("fetch_");
            if (targetName && !scope.has(targetName)) {
              recordAccess(
                targetName,
                fnName,
                isIsrContext,
                isStore ? "write" : "read",
                expr.callee.includes("fetch_") || expr.callee.includes("exchange"),
                inWhileCond,
                crit,
                true,
                expr.line ?? 1,
                expr.col ?? 1,
              );
            }
            for (let i = 1; i < expr.args.length; i++) {
              visitExpr(expr.args[i], scope, crit, inWhileCond);
            }
          } else {
            for (const a of expr.args) visitExpr(a, scope, crit, inWhileCond);
          }
          break;
        }
        case "math":
          for (const a of expr.args) visitExpr(a, scope, crit, inWhileCond);
          break;
        default:
          break;
      }
    };

    const visitBlock = (blockStmts: CStmt[], outerScope: Set<string>, crit: CriticalState): void => {
      const localScope = new Set<string>(outerScope);
      for (const s of blockStmts) {
        switch (s.kind) {
          case "decl":
            visitExpr(s.init, localScope, crit, false);
            if (s.initElements) {
              for (const el of s.initElements) visitExpr(el, localScope, crit, false);
            }
            localScope.add(s.name);
            break;
          case "assign": {
            visitExpr(s.expr, localScope, crit, false);
            const isRmw = s.op !== "=";
            if (s.target.type === "var") {
              if (!localScope.has(s.target.name)) {
                recordAccess(
                  s.target.name,
                  fnName,
                  isIsrContext,
                  "write",
                  isRmw,
                  false,
                  crit,
                  false,
                  s.line ?? 1,
                  s.col ?? 1,
                );
              }
            } else if (s.target.type === "subscript") {
              visitExpr(s.target.indexExpr, localScope, crit, false);
              if (!localScope.has(s.target.arrayName)) {
                recordAccess(
                  s.target.arrayName,
                  fnName,
                  isIsrContext,
                  "write",
                  isRmw,
                  false,
                  crit,
                  false,
                  s.line ?? 1,
                  s.col ?? 1,
                );
              }
            } else if (s.target.type === "deref") {
              if (!localScope.has(s.target.pointerName)) {
                recordAccess(
                  s.target.pointerName,
                  fnName,
                  isIsrContext,
                  "write",
                  isRmw,
                  false,
                  crit,
                  false,
                  s.line ?? 1,
                  s.col ?? 1,
                );
              }
            }
            break;
          }
          case "call": {
            applyCriticalCall(s.callee, s.args, crit);
            if (isC11AtomicCall(s.callee)) {
              const targetArg = s.args[0];
              const targetName =
                targetArg?.kind === "addressof"
                  ? targetArg.varName
                  : targetArg?.kind === "var"
                    ? targetArg.name
                    : undefined;
              const isStore =
                s.callee.includes("store") || s.callee.includes("exchange") || s.callee.includes("fetch_");
              if (targetName && !localScope.has(targetName)) {
                recordAccess(
                  targetName,
                  fnName,
                  isIsrContext,
                  isStore ? "write" : "read",
                  s.callee.includes("fetch_") || s.callee.includes("exchange"),
                  false,
                  crit,
                  true,
                  s.line ?? 1,
                  s.col ?? 1,
                );
              }
              for (let i = 1; i < s.args.length; i++) {
                visitExpr(s.args[i], localScope, crit, false);
              }
            } else {
              for (const a of s.args) visitExpr(a, localScope, crit, false);
            }
            break;
          }
          case "return":
            visitExpr(s.expr, localScope, crit, false);
            break;
          case "if": {
            visitExpr(s.condition, localScope, crit, false);
            const thenCrit = cloneCriticalState(crit);
            visitBlock(s.thenBody, localScope, thenCrit);
            if (s.elseBody) {
              const elseCrit = cloneCriticalState(crit);
              visitBlock(s.elseBody, localScope, elseCrit);
              const joined = intersectCriticalStates(thenCrit, elseCrit);
              crit.irqDepth = joined.irqDepth;
              crit.mutexCounts = joined.mutexCounts;
            } else {
              const joined = intersectCriticalStates(thenCrit, crit);
              crit.irqDepth = joined.irqDepth;
              crit.mutexCounts = joined.mutexCounts;
            }
            break;
          }
          case "while":
            visitExpr(s.condition, localScope, crit, true);
            visitBlock(s.body, localScope, cloneCriticalState(crit));
            break;
          case "for": {
            const forScope = new Set<string>(localScope);
            if (s.init) visitBlock([s.init], forScope, crit);
            visitExpr(s.condition, forScope, crit, true);
            if (s.step) visitBlock([s.step], forScope, crit);
            visitBlock(s.body, forScope, cloneCriticalState(crit));
            break;
          }
          case "switch":
            visitExpr(s.expr, localScope, crit, false);
            for (const c of s.cases) {
              visitBlock(c.body, localScope, cloneCriticalState(crit));
            }
            break;
          case "block":
            visitBlock(s.body, localScope, crit);
            break;
          default:
            break;
        }
      }
    };

    visitBlock(fn.body, baseScope, { irqDepth: 0, mutexCounts: new Map() });
  };

  for (const fnName of functions.keys()) {
    if (isrReachable.has(fnName)) {
      analyzeFunctionInContext(fnName, true);
    }
    if (nonIsrReachable.has(fnName)) {
      analyzeFunctionInContext(fnName, false);
    }
  }

  const diagnostics: EmbeddedConcurrencyDiagnostic[] = [];
  const ic3Checks: IsrIc3CheckResult[] = [];
  const spscSynchronizedBuffers = new Set<string>();

  // 0a. IC3Engine lock-free ring-buffer index invariant verification
  if (options.verifyPreemptionIc3 !== false) {
    const rbCandidates = detectRingBufferCandidates(meta.globals, stmts);
    for (const rb of rbCandidates) {
      let headWriters = 0;
      let tailWriters = 0;
      let hasFullGuard = false;
      let hasEmptyGuard = false;
      let hasWrapAround = false;
      let headWriterFn = "<unknown>";
      let tailWriterFn = "<unknown>";
      let headLine = 1;
      let headCol = 1;

      for (const [fnName, fn] of functions) {
        const role = analyzeRingBufferRoleInFn(fn.body, rb.headVar, rb.tailVar);
        if (role.writesHead) {
          headWriters++;
          headWriterFn = fnName;
        }
        if (role.writesTail) {
          tailWriters++;
          tailWriterFn = fnName;
        }
        if (role.hasFullGuard) hasFullGuard = true;
        if (role.hasEmptyGuard) hasEmptyGuard = true;
        if (role.hasWrapAround) hasWrapAround = true;
      }

      const headInfo = meta.globals.get(rb.headVar);
      const tailInfo = meta.globals.get(rb.tailVar);
      if (headInfo) {
        headLine = headInfo.line;
        headCol = headInfo.col;
      }

      const headAccesses = accessesByVar.get(rb.headVar) ?? [];
      const tailAccesses = accessesByVar.get(rb.tailVar) ?? [];
      const indicesSynced =
        (headInfo?.isAtomic && tailInfo?.isAtomic) ||
        (headAccesses.every((a) => a.isAtomicOp || a.irqDisabled) &&
          tailAccesses.every((a) => a.isAtomicOp || a.irqDisabled)) ||
        (headInfo?.isVolatile &&
          tailInfo?.isVolatile &&
          headWriters === 1 &&
          tailWriters === 1 &&
          headWriterFn !== tailWriterFn);

      const singleWriterPerIndex =
        headWriters <= 1 &&
        tailWriters <= 1 &&
        (headWriters === 0 || tailWriters === 0 || headWriterFn !== tailWriterFn) &&
        Boolean(indicesSynced);

      if (headWriters > 0 || tailWriters > 0) {
        const ts = buildRingBufferTransitionSystem({
          singleWriterPerIndex,
          hasFullGuard,
          hasEmptyGuard,
          hasWrapAround,
        });
        const ic3Result = new IC3Engine(ts).verify();
        ic3Checks.push({
          kind: "ring_buffer_invariant",
          target: `${rb.headVar}/${rb.tailVar}${rb.bufferArray ? ` (${rb.bufferArray})` : ""}`,
          ic3Result,
          safe: ic3Result.isProvenInvariant,
        });

        if (ic3Result.isProvenInvariant) {
          if (rb.bufferArray) spscSynchronizedBuffers.add(rb.bufferArray);
          if (headInfo?.isVolatile && headWriters === 1) spscSynchronizedBuffers.add(rb.headVar);
          if (tailInfo?.isVolatile && tailWriters === 1) spscSynchronizedBuffers.add(rb.tailVar);
        } else {
          const missingReasons: string[] = [];
          if (!singleWriterPerIndex) missingReasons.push("single-writer atomic/volatile separation on head/tail");
          if (!hasFullGuard) missingReasons.push("full-buffer check before producer write");
          if (!hasEmptyGuard) missingReasons.push("empty-buffer check before consumer read");
          if (!hasWrapAround) missingReasons.push("modulo/mask index wrap-around");
          diagnostics.push({
            code: "ISR_RING_BUFFER_INVARIANT_VIOLATION",
            misraRule: "MISRA C:2023 Rule 22.11 / Lock-Free SPSC Ring Buffer Invariant",
            severity: "error",
            message: `Lock-free ring buffer (${rb.headVar}, ${rb.tailVar}) failed IC3 invariant proof (missing ${missingReasons.join(", ")}): ${ic3Result.summary}`,
            variable: rb.headVar,
            functionName: headWriterFn !== "<unknown>" ? headWriterFn : tailWriterFn,
            line: headLine,
            col: headCol,
            column: headCol,
          });
        }
      }
    }

    // 0b. IC3Engine Priority-Ceiling & ISR Preemption Interleaving Checks
    const prioMap = options.priorities ?? {};
    const getPriority = (fnName: string, isIsr: boolean): number => {
      if (prioMap[fnName] !== undefined) return prioMap[fnName]!;
      return isIsr ? 1 : 0;
    };

    for (const [varName, info] of meta.globals) {
      if (info.isConst || info.isAtomic || spscSynchronizedBuffers.has(varName)) continue;
      const accesses = accessesByVar.get(varName);
      if (!accesses || accesses.length < 2) continue;

      let checkedPair = false;
      for (let i = 0; i < accesses.length && !checkedPair; i++) {
        const a = accesses[i]!;
        for (let j = i + 1; j < accesses.length && !checkedPair; j++) {
          const b = accesses[j]!;
          if (a.functionName === b.functionName) continue;
          if (a.kind !== "write" && b.kind !== "write") continue;
          if (a.isAtomicOp && b.isAtomicOp) continue;

          const prioA = getPriority(a.functionName, a.isIsrContext);
          const prioB = getPriority(b.functionName, b.isIsrContext);
          if (prioA === prioB) continue;

          const low = prioA < prioB ? a : b;
          const high = prioA < prioB ? b : a;
          const highPrio = Math.max(prioA, prioB);

          // Determine whether low raises priority ceiling >= highPrio
          const lowLockCeiling = low.mutexes.reduce((maxC, m) => Math.max(maxC, prioMap[m] ?? 0), -1);
          const lowRaisesCeiling = low.irqDisabled || (low.mutexes.length > 0 && lowLockCeiling >= highPrio);

          // Only run priority-ceiling IC3 when explicit priorities are supplied OR a mutex/IRQ-protected low task
          // interacts with a higher-priority ISR
          const shouldCheckPriorityCeiling =
            options.priorities !== undefined || (low.mutexes.length > 0 && high.isIsrContext);

          if (shouldCheckPriorityCeiling) {
            checkedPair = true;
            const ts = buildPriorityCeilingTransitionSystem(lowRaisesCeiling);
            const ic3Result = new IC3Engine(ts).verify();
            ic3Checks.push({
              kind: "priority_ceiling_interleaving",
              target: `${varName} (${low.functionName}[p=${Math.min(prioA, prioB)}] vs ${high.functionName}[p=${highPrio}])`,
              ic3Result,
              safe: ic3Result.isProvenInvariant,
            });
            if (!ic3Result.isProvenInvariant) {
              diagnostics.push({
                code: "MISRA_PRIORITY_CEILING_VIOLATION",
                misraRule: "MISRA C:2023 Rule 22.11 / Priority Ceiling Protocol",
                severity: "error",
                message: `Priority-ceiling / ISR preemption interleaving violation on '${varName}': '${high.functionName}' (prio ${highPrio}) can preempt '${low.functionName}' (prio ${Math.min(prioA, prioB)}, lock ceiling ${lowLockCeiling}) — ${ic3Result.summary}`,
                variable: varName,
                functionName: low.functionName,
                line: low.line,
                col: low.col,
                column: low.col,
              });
            }
          }
        }
      }
    }
  }

  // Evaluate rules for each shared global variable
  for (const [varName, info] of meta.globals) {
    if (info.isConst) continue;
    if (spscSynchronizedBuffers.has(varName)) continue;
    const accesses = accessesByVar.get(varName);
    if (!accesses || accesses.length === 0) continue;

    // 1. Check MISRA_MISSING_VOLATILE: ISR writes `v`, another context polls `v` in `while(cond)`
    const isrWrites = accesses.filter((a) => a.isIsrContext && a.kind === "write");
    const whilePolls = accesses.filter((a) => !a.isIsrContext && a.inWhileCond);
    if (isrWrites.length > 0 && whilePolls.length > 0 && !info.isVolatile && !info.isAtomic) {
      const pollSite = whilePolls[0];
      const writerSite = isrWrites[0];
      if (pollSite && writerSite) {
        diagnostics.push({
          code: "MISRA_MISSING_VOLATILE",
          misraRule: "MISRA C:2023 Rule 22.11 / Missing volatile",
          severity: "error",
          message: `Shared flag '${varName}' mutated in '${writerSite.functionName}' is polled in a while-loop in '${pollSite.functionName}' without 'volatile' or '_Atomic' qualifier.`,
          variable: varName,
          functionName: pollSite.functionName,
          line: pollSite.line,
          col: pollSite.col,
          column: pollSite.col,
        });
      }
    }

    // Check unprotected concurrent conflicting pairs
    let firstRacePair: { a: AccessEvent; b: AccessEvent } | null = null;
    let allNonIsrArePureWhilePolls = true;
    let hasWriteWriteOrRmw = false;

    for (let i = 0; i < accesses.length; i++) {
      const a = accesses[i];
      if (!a) continue;
      if (!a.isIsrContext && (a.kind === "write" || !a.inWhileCond)) {
        allNonIsrArePureWhilePolls = false;
      }
      for (let j = i + 1; j < accesses.length; j++) {
        const b = accesses[j];
        if (!b) continue;
        if (a.functionName === b.functionName && a.isIsrContext === b.isIsrContext) continue;
        if (!a.isIsrContext && !b.isIsrContext) continue;
        if (a.kind !== "write" && b.kind !== "write") continue;
        if (info.isAtomic || (a.isAtomicOp && b.isAtomicOp)) continue;
        if (areAccessesSynchronized(a, b)) continue;

        if (a.kind === "write" && b.kind === "write") {
          hasWriteWriteOrRmw = true;
        }
        if ((a.isRmw || b.isRmw) && !(a.isIsrContext && !b.isIsrContext && b.inWhileCond)) {
          hasWriteWriteOrRmw = true;
        }
        if (!firstRacePair) {
          firstRacePair = { a, b };
        }
      }
    }

    if (firstRacePair) {
      const { a, b } = firstRacePair;
      const primary = !a.isIsrContext ? a : !b.isIsrContext ? b : a;
      const other = primary === a ? b : a;

      // 2. Check MISRA_TORN_64BIT_ACCESS on 32-bit targets
      if (pointerBits === 32 && info.is64Bit && !info.isAtomic) {
        diagnostics.push({
          code: "MISRA_TORN_64BIT_ACCESS",
          misraRule: "MISRA C:2023 Rule 22.11 / Torn 64-bit Access",
          severity: "error",
          message: `Non-atomic 64-bit variable '${varName}' (${info.baseType}) accessed concurrently by '${primary.functionName}' and '${other.functionName}' on a 32-bit target risks torn reads/writes.`,
          variable: varName,
          functionName: primary.functionName,
          line: primary.line,
          col: primary.col,
          column: primary.col,
        });
      }

      // 3. Check MISRA_22_11_DATA_RACE
      // A single-writer ISR flag purely read inside a `while` poll (non-64-bit on 32-bit)
      // is satisfied by `volatile` (or reported via `MISRA_MISSING_VOLATILE` if not `volatile`).
      const isPureWhilePollFlag =
        allNonIsrArePureWhilePolls &&
        whilePolls.length > 0 &&
        !hasWriteWriteOrRmw &&
        !(pointerBits === 32 && info.is64Bit);

      if (!isPureWhilePollFlag) {
        const raceKind = a.kind === "write" && b.kind === "write" ? "write-write" : "read-write";
        diagnostics.push({
          code: "MISRA_22_11_DATA_RACE",
          misraRule: "MISRA C:2023 Rule 22.11",
          severity: "error",
          message: `Unprotected ${raceKind} data race on shared variable '${varName}' between '${primary.functionName}' and '${other.functionName}'.`,
          variable: varName,
          functionName: primary.functionName,
          line: primary.line,
          col: primary.col,
          column: primary.col,
        });
      }
    }
  }

  let bufferOverlapChecks: BufferOverlapCheckResult[] | undefined;
  if (options.checkBufferOverlap !== false) {
    const overlapReport = verifyBufferOverlapWithShapeAndSegments(stmts);
    bufferOverlapChecks = overlapReport.checks;
    for (const d of overlapReport.diagnostics) {
      diagnostics.push(d);
    }
  }

  return {
    verified: diagnostics.length === 0,
    pointerBits,
    isrFunctions: Array.from(isrEntryPoints),
    sharedVariables: Array.from(meta.globals.values()),
    diagnostics,
    ...(ic3Checks.length > 0 ? { ic3Checks } : {}),
    ...(bufferOverlapChecks && bufferOverlapChecks.length > 0 ? { bufferOverlapChecks } : {}),
  };
}

function buildPriorityCeilingTransitionSystem(lowRaisesCeiling: boolean): TransitionSystem {
  // State vars: 1 = lowInCrit, 2 = highActive
  // Next vars: 101 = lowInCrit', 102 = highActive'
  // Aux input: 201 = lowStep (false => high preemption step)
  const transClauses: LitId[][] = lowRaisesCeiling
    ? [
        // Low enters/runs critical section with priority ceiling >= highPrio (201 = true):
        [-201, 101],
        [-201, -102],
        // High preemption step (201 = false): preserves lowInCrit; ceiling blocks preemption when lowInCrit (1)
        [201, -1, 101],
        [201, 1, -101],
        [201, -1, -102],
        [201, 1, 102],
      ]
    : [
        // Low enters/runs critical section without raising ceiling >= highPrio (201 = true):
        [-201, 101],
        [-201, -102],
        // High preemption step (201 = false): preserves lowInCrit; high ISR can preempt unconditionally (102)
        [201, -1, 101],
        [201, 1, -101],
        [201, 102],
      ];
  return {
    stateVars: [1, 2],
    nextStateVars: [101, 102],
    initClauses: [[-1], [-2]],
    transClauses,
    propClauses: [[-1, -2]], // !(lowInCrit && highActive)
  };
}

function buildRingBufferTransitionSystem(spec: {
  singleWriterPerIndex: boolean;
  hasFullGuard: boolean;
  hasEmptyGuard: boolean;
  hasWrapAround: boolean;
}): TransitionSystem {
  // State vars: 1=hasItem, 2=isFull, 3=overflowErr, 4=underflowErr, 5=raceErr
  // Aux input: 201 = producer step (false => consumer step)
  const transClauses: LitId[][] = [spec.singleWriterPerIndex ? [-105] : [105]];

  // Producer step (201 = true)
  if (spec.hasFullGuard && spec.hasWrapAround) {
    transClauses.push([-201, -103]);
    transClauses.push([-201, 101]);
    transClauses.push([-201, -2, 102]);
  } else {
    if (!spec.hasWrapAround) {
      transClauses.push([-201, 103]);
    } else {
      // No full guard: writing when isFull (2) triggers overflowErr (103)
      transClauses.push([-201, -2, 103]);
      transClauses.push([-201, 2, -103]);
    }
    transClauses.push([-201, 101]); // producer sets hasItem'
    transClauses.push([-201, -1, 102]); // if hasItem, can become isFull'
    transClauses.push([-201, 1, -102]); // if !hasItem, not full yet
  }
  // Producer does not directly cause underflow
  transClauses.push([-201, -104]);

  // Consumer step (201 = false)
  transClauses.push([201, -103]); // consumer does not overflow
  if (spec.hasEmptyGuard) {
    transClauses.push([201, -104]);
    transClauses.push([201, 1, -101]);
    transClauses.push([201, 1, -102]);
  } else {
    // No empty guard: reading when !hasItem (-1) triggers underflowErr (104)
    transClauses.push([201, 1, 104]);
    transClauses.push([201, -1, -104]);
    transClauses.push([201, -102]);
  }

  return {
    stateVars: [1, 2, 3, 4, 5],
    nextStateVars: [101, 102, 103, 104, 105],
    initClauses: [[-1], [-2], [-3], [-4], [-5]],
    transClauses,
    propClauses: [[-3], [-4], [-5]],
  };
}

interface RingBufferCandidate {
  headVar: string;
  tailVar: string;
  bufferArray?: string | undefined;
}

function detectRingBufferCandidates(
  globals: ReadonlyMap<string, SharedVariableInfo>,
  stmts: readonly CStmt[],
): RingBufferCandidate[] {
  const globalNames = new Set(globals.keys());
  const arrayNames: string[] = [];
  for (const s of stmts) {
    if (s.kind === "decl" && s.arraySize !== undefined) {
      arrayNames.push(s.name);
    }
  }
  const pairs: Array<[string, string]> = [
    ["head", "tail"],
    ["wr_idx", "rd_idx"],
    ["write_idx", "read_idx"],
    ["prod_idx", "cons_idx"],
    ["rx_head", "rx_tail"],
    ["tx_head", "tx_tail"],
    ["put_idx", "get_idx"],
    ["in_idx", "out_idx"],
  ];
  const found: RingBufferCandidate[] = [];
  const used = new Set<string>();
  for (const [h, t] of pairs) {
    if (globalNames.has(h) && globalNames.has(t)) {
      used.add(h);
      used.add(t);
      const buf = arrayNames.find((a) => /buf|ring|fifo|queue/i.test(a)) ?? arrayNames[0];
      found.push({ headVar: h, tailVar: t, ...(buf ? { bufferArray: buf } : {}) });
    }
  }
  for (const g of globalNames) {
    if (used.has(g)) continue;
    if (g.endsWith("_head")) {
      const prefix = g.slice(0, -5);
      const tailCandidate = `${prefix}_tail`;
      if (globalNames.has(tailCandidate)) {
        const buf = arrayNames.find((a) => a.startsWith(prefix)) ?? arrayNames[0];
        found.push({ headVar: g, tailVar: tailCandidate, ...(buf ? { bufferArray: buf } : {}) });
      }
    }
  }
  return found;
}

function exprMentionsVar(expr: CExpr | undefined, name: string): boolean {
  if (!expr) return false;
  switch (expr.kind) {
    case "var":
      return expr.name === name;
    case "unary":
    case "cast":
    case "deref":
      return exprMentionsVar(expr.expr, name);
    case "binary":
      return exprMentionsVar(expr.left, name) || exprMentionsVar(expr.right, name);
    case "subscript":
      return expr.arrayName === name || exprMentionsVar(expr.indexExpr, name);
    case "ternary":
      return (
        exprMentionsVar(expr.cond, name) || exprMentionsVar(expr.thenExpr, name) || exprMentionsVar(expr.elseExpr, name)
      );
    case "call":
    case "math":
      return expr.args.some((a) => exprMentionsVar(a, name));
    default:
      return false;
  }
}

function exprHasModuloOrMaskWrap(expr: CExpr | undefined): boolean {
  if (!expr) return false;
  if (expr.kind === "binary" && (expr.op === "%" || expr.op === "&")) return true;
  if (expr.kind === "unary" || expr.kind === "cast") return exprHasModuloOrMaskWrap(expr.expr);
  if (expr.kind === "binary") {
    return exprHasModuloOrMaskWrap(expr.left) || exprHasModuloOrMaskWrap(expr.right);
  }
  return false;
}

function analyzeRingBufferRoleInFn(
  body: readonly CStmt[],
  headVar: string,
  tailVar: string,
): {
  writesHead: boolean;
  writesTail: boolean;
  hasFullGuard: boolean;
  hasEmptyGuard: boolean;
  hasWrapAround: boolean;
} {
  let writesHead = false;
  let writesTail = false;
  let hasFullGuard = false;
  let hasEmptyGuard = false;
  let hasWrapAround = false;

  const inspectIfCond = (cond: CExpr): void => {
    const mentionsHead = exprMentionsVar(cond, headVar);
    const mentionsTail = exprMentionsVar(cond, tailVar);
    if (mentionsHead && mentionsTail) {
      if (exprHasModuloOrMaskWrap(cond) || JSON.stringify(cond).includes('"+"')) {
        hasFullGuard = true;
      } else {
        hasEmptyGuard = true;
      }
    }
  };

  const walk = (list: readonly CStmt[]): void => {
    for (const s of list) {
      switch (s.kind) {
        case "decl":
          if (s.init && exprMentionsVar(s.init, headVar) && exprHasModuloOrMaskWrap(s.init)) {
            hasWrapAround = true;
          }
          break;
        case "assign":
          if (s.target.type === "var") {
            if (s.target.name === headVar) {
              writesHead = true;
              if (exprHasModuloOrMaskWrap(s.expr)) hasWrapAround = true;
            }
            if (s.target.name === tailVar) {
              writesTail = true;
              if (exprHasModuloOrMaskWrap(s.expr)) hasWrapAround = true;
            }
          }
          break;
        case "if":
          inspectIfCond(s.condition);
          // Also check `if (head >= N) head = 0;` style wrap-around
          if (
            s.condition.kind === "binary" &&
            (s.condition.op === ">=" || s.condition.op === "==") &&
            (exprMentionsVar(s.condition.left, headVar) || exprMentionsVar(s.condition.left, tailVar))
          ) {
            hasWrapAround = true;
          }
          walk(s.thenBody);
          if (s.elseBody) walk(s.elseBody);
          break;
        case "while":
          inspectIfCond(s.condition);
          walk(s.body);
          break;
        case "for":
          if (s.condition) inspectIfCond(s.condition);
          walk(s.body);
          break;
        case "block":
          walk(s.body);
          break;
        default:
          break;
      }
    }
  };
  walk(body);

  return { writesHead, writesTail, hasFullGuard, hasEmptyGuard, hasWrapAround };
}

// =============================================================================
// Buffer-Overlap Analysis via ShapeDomain + ArraySegmentState
// =============================================================================

interface BufferPtrRef {
  base: string;
  offset: NumericalInterval;
}

interface BufferEnvState {
  shape: ShapeState;
  segments: Map<string, ArraySegmentState>;
  ptrRefs: Map<string, BufferPtrRef>;
  scalars: Map<string, NumericalInterval>;
}

function cloneBufferEnv(env: BufferEnvState): BufferEnvState {
  const segments = new Map<string, ArraySegmentState>();
  for (const [k, v] of env.segments) segments.set(k, v.clone());
  const ptrRefs = new Map<string, BufferPtrRef>();
  for (const [k, v] of env.ptrRefs) ptrRefs.set(k, { base: v.base, offset: v.offset });
  return {
    shape: env.shape.clone(),
    segments,
    ptrRefs,
    scalars: new Map(env.scalars),
  };
}

function joinBufferEnvs(shapeDom: ShapeDomain, a: BufferEnvState, b: BufferEnvState): BufferEnvState {
  const shape = shapeDom.join(a.shape, b.shape);
  const segments = new Map<string, ArraySegmentState>();
  for (const k of new Set([...a.segments.keys(), ...b.segments.keys()])) {
    const sa = a.segments.get(k);
    const sb = b.segments.get(k);
    segments.set(k, sa && sb ? sa.join(sb) : (sa ?? sb)!.clone());
  }
  const ptrRefs = new Map<string, BufferPtrRef>();
  for (const [k, pa] of a.ptrRefs) {
    const pb = b.ptrRefs.get(k);
    if (pb && pa.base === pb.base) {
      ptrRefs.set(k, { base: pa.base, offset: pa.offset.join(pb.offset) });
    } else if (!pb) {
      ptrRefs.set(k, pa);
    }
  }
  for (const [k, pb] of b.ptrRefs) {
    if (!a.ptrRefs.has(k)) ptrRefs.set(k, pb);
  }
  const scalars = new Map<string, NumericalInterval>();
  for (const k of new Set([...a.scalars.keys(), ...b.scalars.keys()])) {
    const ia = a.scalars.get(k);
    const ib = b.scalars.get(k);
    scalars.set(k, ia && ib ? ia.join(ib) : (ia ?? ib)!);
  }
  return { shape, segments, ptrRefs, scalars };
}

function evalScalarIv(expr: CExpr | undefined, env: BufferEnvState): NumericalInterval {
  if (!expr) return NumericalInterval.TOP;
  switch (expr.kind) {
    case "number":
      return NumericalInterval.const(expr.value);
    case "boolean":
      return NumericalInterval.const(expr.value ? 1 : 0);
    case "var":
      return env.scalars.get(expr.name) ?? NumericalInterval.TOP;
    case "cast":
      return evalScalarIv(expr.expr, env);
    case "unary": {
      const inner = evalScalarIv(expr.expr, env);
      if (expr.op === "-") return inner.neg();
      if (expr.op === "+") return inner;
      return NumericalInterval.TOP;
    }
    case "binary": {
      const l = evalScalarIv(expr.left, env);
      const r = evalScalarIv(expr.right, env);
      if (expr.op === "+") return l.add(r);
      if (expr.op === "-") return l.sub(r);
      if (expr.op === "*") return l.mul(r);
      return NumericalInterval.TOP;
    }
    default:
      return NumericalInterval.TOP;
  }
}

function resolveBufferRef(expr: CExpr | undefined, env: BufferEnvState): BufferPtrRef | null {
  if (!expr) return null;
  switch (expr.kind) {
    case "var":
      return env.ptrRefs.get(expr.name) ?? { base: expr.name, offset: NumericalInterval.ZERO };
    case "cast":
      return resolveBufferRef(expr.expr, env);
    case "addressof": {
      if (expr.target?.kind === "subscript") {
        const baseRef = env.ptrRefs.get(expr.target.arrayName) ?? {
          base: expr.target.arrayName,
          offset: NumericalInterval.ZERO,
        };
        const idxIv = evalScalarIv(expr.target.indexExpr, env);
        return { base: baseRef.base, offset: baseRef.offset.add(idxIv) };
      }
      if (expr.target?.kind === "var") {
        return env.ptrRefs.get(expr.target.name) ?? { base: expr.target.name, offset: NumericalInterval.ZERO };
      }
      if (expr.varName) {
        return env.ptrRefs.get(expr.varName) ?? { base: expr.varName, offset: NumericalInterval.ZERO };
      }
      return null;
    }
    case "binary": {
      if (expr.op === "+" || expr.op === "-") {
        const baseRef = resolveBufferRef(expr.left, env);
        if (!baseRef) return null;
        const delta = evalScalarIv(expr.right, env);
        const signed = expr.op === "+" ? delta : delta.neg();
        return { base: baseRef.base, offset: baseRef.offset.add(signed) };
      }
      return null;
    }
    default:
      return null;
  }
}

function areDisjointInShapeState(shape: ShapeState, baseA: string, baseB: string): boolean {
  if (baseA === baseB) return false;
  if (shape.isBottom()) return true;
  if (shape.isTop() || shape.disjuncts.length === 0) return false;
  for (const heap of shape.disjuncts) {
    const hasPtsA = heap.spatial.some((atom) => atom.kind === "pts" && atom.varName === baseA);
    const hasPtsB = heap.spatial.some((atom) => atom.kind === "pts" && atom.varName === baseB);
    const eqLinked = heap.pure.some(
      (p) => p.kind === "eq" && ((p.lhs === baseA && p.rhs === baseB) || (p.lhs === baseB && p.rhs === baseA)),
    );
    if (!hasPtsA || !hasPtsB || eqLinked) {
      return false;
    }
  }
  return true;
}

function addSpatialRegionToShape(shape: ShapeState, regionName: string, sizeLabel: string): ShapeState {
  if (shape.isBottom()) return shape;
  const baseHeaps: SymbolicHeap[] =
    shape.isTop() || shape.disjuncts.length === 0 ? [{ pure: [], spatial: [] }] : shape.disjuncts;
  const nextHeaps: SymbolicHeap[] = baseHeaps.map((h) => ({
    pure: [...h.pure, { kind: "nonNull", varName: regionName }],
    spatial: [
      ...h.spatial.filter((a) => !(a.kind === "pts" && a.varName === regionName)),
      { kind: "pts", varName: regionName, fields: { length: sizeLabel } },
    ],
  }));
  return ShapeState.fromHeaps(nextHeaps);
}

function addAliasEqToShape(shape: ShapeState, ptrName: string, baseName: string): ShapeState {
  if (shape.isBottom()) return shape;
  const baseHeaps: SymbolicHeap[] =
    shape.isTop() || shape.disjuncts.length === 0 ? [{ pure: [], spatial: [] }] : shape.disjuncts;
  const nextHeaps: SymbolicHeap[] = baseHeaps.map((h) => ({
    pure: [
      ...h.pure.filter((c) => !(c.kind === "eq" && c.lhs === ptrName)),
      { kind: "eq", lhs: ptrName, rhs: baseName },
    ],
    spatial: [...h.spatial],
  }));
  return ShapeState.fromHeaps(nextHeaps);
}

function formatCExprBrief(expr: CExpr | undefined): string {
  if (!expr) return "<expr>";
  switch (expr.kind) {
    case "var":
      return expr.name;
    case "number":
      return expr.raw ?? String(expr.value);
    case "binary":
      return `${formatCExprBrief(expr.left)} ${expr.op} ${formatCExprBrief(expr.right)}`;
    case "addressof":
      return expr.target?.kind === "subscript"
        ? `&${expr.target.arrayName}[${formatCExprBrief(expr.target.indexExpr)}]`
        : `&${expr.target?.kind === "var" ? expr.target.name : expr.varName}`;
    case "cast":
      return formatCExprBrief(expr.expr);
    default:
      return "<expr>";
  }
}

/**
 * Verifies buffer-overlap safety for `memcpy` / `memmove` calls using `ShapeDomain`
 * (separation-logic spatial disjointness & pointer aliasing) and `ArraySegmentState`
 * (symbolic offset-segment intersection).
 */
export function verifyBufferOverlapWithShapeAndSegments(sourceOrStmts: string | readonly CStmt[]): {
  checks: BufferOverlapCheckResult[];
  diagnostics: EmbeddedConcurrencyDiagnostic[];
} {
  const stmts =
    typeof sourceOrStmts === "string"
      ? parseCScript(scanAndSanitizeCSource(sourceOrStmts).sanitizedSource)
      : sourceOrStmts;
  const shapeDom = new ShapeDomain();
  const checks: BufferOverlapCheckResult[] = [];
  const diagnostics: EmbeddedConcurrencyDiagnostic[] = [];

  const rootEnv: BufferEnvState = {
    shape: ShapeState.empty(),
    segments: new Map(),
    ptrRefs: new Map(),
    scalars: new Map(),
  };

  const checkCopyCall = (
    callee: string,
    args: readonly CExpr[],
    env: BufferEnvState,
    fnName: string,
    line: number,
    col: number,
  ): void => {
    const fnLower = callee.toLowerCase();
    if (fnLower !== "memcpy" && fnLower !== "memmove") return;
    if (args.length < 3) return;

    const dstExpr = args[0];
    const srcExpr = args[1];
    const lenExpr = args[2];
    const dstRef = resolveBufferRef(dstExpr, env);
    const srcRef = resolveBufferRef(srcExpr, env);
    if (!dstRef || !srcRef) return;

    const lenIv = evalScalarIv(lenExpr, env);
    const lenBytes = lenIv.isConstant() && Number.isFinite(lenIv.low) ? lenIv.low : undefined;

    if (lenIv.high <= 0) {
      checks.push({
        callee: fnLower,
        dst: formatCExprBrief(dstExpr),
        src: formatCExprBrief(srcExpr),
        ...(lenBytes !== undefined ? { lengthBytes: lenBytes } : {}),
        mayOverlap: false,
        definiteOverlap: false,
        safeViaMemmove: fnLower === "memmove",
        reason: "Zero-length copy cannot overlap.",
        line,
        col,
      });
      return;
    }

    if (areDisjointInShapeState(env.shape, dstRef.base, srcRef.base)) {
      checks.push({
        callee: fnLower,
        dst: formatCExprBrief(dstExpr),
        src: formatCExprBrief(srcExpr),
        ...(lenBytes !== undefined ? { lengthBytes: lenBytes } : {}),
        mayOverlap: false,
        definiteOverlap: false,
        safeViaMemmove: fnLower === "memmove",
        reason: `ShapeDomain separating conjunction proves '${dstRef.base}' * '${srcRef.base}' are disjoint.`,
        line,
        col,
      });
      return;
    }

    if (dstRef.base === srcRef.base) {
      const lenHigh = Number.isFinite(lenIv.high) ? lenIv.high : Infinity;
      const lenLow = Number.isFinite(lenIv.low) && lenIv.low > 0 ? lenIv.low : 1;
      const dstSeg = new NumericalInterval(dstRef.offset.low, dstRef.offset.high + lenHigh - 1);
      const srcSeg = new NumericalInterval(srcRef.offset.low, srcRef.offset.high + lenHigh - 1);
      const overlap = dstSeg.meet(srcSeg);

      const arrSeg = env.segments.get(dstRef.base);
      const maxLenInfo =
        arrSeg && Number.isFinite(arrSeg.length.high) ? ` in '${dstRef.base}[${arrSeg.length.high}]'` : "";

      if (overlap.isBottom()) {
        checks.push({
          callee: fnLower,
          dst: formatCExprBrief(dstExpr),
          src: formatCExprBrief(srcExpr),
          ...(lenBytes !== undefined ? { lengthBytes: lenBytes } : {}),
          mayOverlap: false,
          definiteOverlap: false,
          safeViaMemmove: fnLower === "memmove",
          reason: `ArraySegmentState proves [${dstSeg.low}, ${dstSeg.high}] and [${srcSeg.low}, ${srcSeg.high}]${maxLenInfo} are disjoint.`,
          line,
          col,
        });
        return;
      }

      const definite =
        dstRef.offset.isConstant() &&
        srcRef.offset.isConstant() &&
        lenLow > 0 &&
        dstSeg.low <= srcSeg.high &&
        srcSeg.low <= dstSeg.high;

      const reason = `Buffer segments [${dstSeg.low}, ${dstSeg.high}] and [${srcSeg.low}, ${srcSeg.high}]${maxLenInfo} overlap on [${overlap.low}, ${overlap.high}].`;
      checks.push({
        callee: fnLower,
        dst: formatCExprBrief(dstExpr),
        src: formatCExprBrief(srcExpr),
        ...(lenBytes !== undefined ? { lengthBytes: lenBytes } : {}),
        mayOverlap: true,
        definiteOverlap: definite,
        safeViaMemmove: fnLower === "memmove",
        reason,
        line,
        col,
      });

      if (fnLower === "memcpy") {
        diagnostics.push({
          code: "MISRA_MEMCPY_OVERLAP",
          misraRule: "MISRA C:2023 Rule 19.1 / Overlapping memcpy",
          severity: "error",
          message: `Overlapping buffers passed to 'memcpy(${formatCExprBrief(dstExpr)}, ${formatCExprBrief(srcExpr)}, ${formatCExprBrief(lenExpr)})': ${reason} Use 'memmove' instead.`,
          variable: dstRef.base,
          functionName: fnName,
          line,
          col,
          column: col,
        });
      }
    }
  };

  const walkStmts = (list: readonly CStmt[], env: BufferEnvState, fnName: string): void => {
    for (const s of list) {
      switch (s.kind) {
        case "func": {
          const fnEnv = cloneBufferEnv(env);
          walkStmts(s.body, fnEnv, s.name);
          break;
        }
        case "block":
          walkStmts(s.body, env, fnName);
          break;
        case "decl": {
          if (s.arraySize !== undefined) {
            env.shape = addSpatialRegionToShape(env.shape, s.name, String(s.arraySize));
            env.segments.set(s.name, new ArraySegmentState(NumericalInterval.const(s.arraySize)));
            env.ptrRefs.set(s.name, { base: s.name, offset: NumericalInterval.ZERO });
          } else if (s.isPointer) {
            if (s.init?.kind === "call") {
              const fn = s.init.callee.toLowerCase();
              if (fn === "malloc" || fn === "calloc" || fn === "realloc") {
                const heapId = `heap_${s.line ?? 0}_${s.col ?? 0}_${s.name}`;
                const szIv = evalScalarIv(s.init.args[0], env);
                env.shape = addSpatialRegionToShape(
                  env.shape,
                  heapId,
                  Number.isFinite(szIv.high) ? String(szIv.high) : "?",
                );
                env.segments.set(
                  heapId,
                  new ArraySegmentState(szIv.isBottom() ? new NumericalInterval(0, Infinity) : szIv),
                );
                env.ptrRefs.set(s.name, { base: heapId, offset: NumericalInterval.ZERO });
              } else {
                checkCopyCall(
                  s.init.callee,
                  s.init.args,
                  env,
                  fnName,
                  s.init.line ?? s.line ?? 1,
                  s.init.col ?? s.col ?? 1,
                );
              }
            } else if (s.init) {
              const ref = resolveBufferRef(s.init, env);
              if (ref) {
                env.ptrRefs.set(s.name, ref);
                env.shape = addAliasEqToShape(env.shape, s.name, ref.base);
              }
            }
          } else if (s.init) {
            if (s.init.kind === "call") {
              checkCopyCall(
                s.init.callee,
                s.init.args,
                env,
                fnName,
                s.init.line ?? s.line ?? 1,
                s.init.col ?? s.col ?? 1,
              );
            }
            env.scalars.set(s.name, evalScalarIv(s.init, env));
          } else {
            env.scalars.set(s.name, NumericalInterval.ZERO);
          }
          break;
        }
        case "assign": {
          if (s.expr.kind === "call") {
            checkCopyCall(
              s.expr.callee,
              s.expr.args,
              env,
              fnName,
              s.expr.line ?? s.line ?? 1,
              s.expr.col ?? s.col ?? 1,
            );
          }
          if (s.target.type === "var") {
            const ref = resolveBufferRef(s.expr, env);
            if (ref && (env.ptrRefs.has(s.target.name) || env.segments.has(ref.base) || env.ptrRefs.has(ref.base))) {
              env.ptrRefs.set(s.target.name, ref);
              env.shape = addAliasEqToShape(env.shape, s.target.name, ref.base);
            } else {
              env.scalars.set(s.target.name, evalScalarIv(s.expr, env));
            }
          }
          break;
        }
        case "call":
          checkCopyCall(s.callee, s.args, env, fnName, s.line ?? 1, s.col ?? 1);
          break;
        case "if": {
          const thenEnv = cloneBufferEnv(env);
          const elseEnv = cloneBufferEnv(env);
          walkStmts(s.thenBody, thenEnv, fnName);
          if (s.elseBody) walkStmts(s.elseBody, elseEnv, fnName);
          const joined = joinBufferEnvs(shapeDom, thenEnv, elseEnv);
          env.shape = joined.shape;
          env.segments = joined.segments;
          env.ptrRefs = joined.ptrRefs;
          env.scalars = joined.scalars;
          break;
        }
        case "while":
        case "for":
        case "doWhile":
          walkStmts(s.body, env, fnName);
          break;
        default:
          break;
      }
    }
  };

  // Seed top-level globals first, then walk functions
  for (const s of stmts) {
    if (s.kind !== "func") walkStmts([s], rootEnv, "<toplevel>");
  }
  for (const s of stmts) {
    if (s.kind === "func") walkStmts([s], rootEnv, s.name);
  }

  return { checks, diagnostics };
}

// =============================================================================
// Part 2: Control-Loop Stability Verifier
// =============================================================================

interface AbstractNum {
  iv: NumericalInterval;
  aff: Aff;
}

const DEFAULT_DIVERGENCE_LIMIT = 1e6;
const DEFAULT_CONTROL_STEPS = 50;

function makeConstNum(dom: AffineDomain, val: number): AbstractNum {
  if (Number.isNaN(val)) {
    return {
      iv: new NumericalInterval(NaN, NaN, true, false),
      aff: dom.constant(NaN),
    };
  }
  if (!Number.isFinite(val)) {
    return {
      iv: new NumericalInterval(val, val, false, true),
      aff: dom.constant(val),
    };
  }
  return {
    iv: NumericalInterval.const(val),
    aff: dom.constant(val),
  };
}

function makeFreshNum(dom: AffineDomain, iv: NumericalInterval): AbstractNum {
  if (iv.isBottom() || iv.canBeNaN || iv.canBeInf || !Number.isFinite(iv.low) || !Number.isFinite(iv.high)) {
    return { iv, aff: dom.constant(NaN) };
  }
  return {
    iv,
    aff: dom.fresh(new Interval(iv.low, iv.high)),
  };
}

function combineIntervalAndAff(iv: NumericalInterval, aff: Aff): NumericalInterval {
  if (iv.isBottom() || iv.canBeNaN || iv.canBeInf || !Number.isFinite(iv.low) || !Number.isFinite(iv.high)) {
    return iv;
  }
  if (aff.isTop) return iv;
  const hull = aff.hull();
  if (Number.isNaN(hull.lo) || Number.isNaN(hull.hi) || !Number.isFinite(hull.lo) || !Number.isFinite(hull.hi)) {
    return iv;
  }
  if (hull.lo > hull.hi) return iv;
  const met = iv.meet(new NumericalInterval(hull.lo, hull.hi));
  return met.isBottom() ? iv : met;
}

function joinNums(dom: AffineDomain, a: AbstractNum, b: AbstractNum): AbstractNum {
  const iv = a.iv.join(b.iv);
  if (iv.isBottom() || iv.canBeNaN || iv.canBeInf || !Number.isFinite(iv.low) || !Number.isFinite(iv.high)) {
    return { iv, aff: dom.constant(NaN) };
  }
  const aff = dom.join(a.aff, b.aff);
  return { iv, aff };
}

function cloneNumEnv(env: Map<string, AbstractNum>): Map<string, AbstractNum> {
  return new Map(env);
}

function joinNumEnvs(
  dom: AffineDomain,
  a: Map<string, AbstractNum>,
  b: Map<string, AbstractNum>,
): Map<string, AbstractNum> {
  const out = new Map<string, AbstractNum>();
  const keys = new Set([...a.keys(), ...b.keys()]);
  for (const k of keys) {
    const va = a.get(k);
    const vb = b.get(k);
    if (va && vb) out.set(k, joinNums(dom, va, vb));
    else if (va) out.set(k, va);
    else if (vb) out.set(k, vb);
  }
  return out;
}

function narrowEnvBySimpleCond(
  dom: AffineDomain,
  env: Map<string, AbstractNum>,
  cond: CExpr,
  truth: boolean,
): { env: Map<string, AbstractNum>; feasible: boolean } {
  if (cond.kind === "unary" && cond.op === "!") {
    return narrowEnvBySimpleCond(dom, env, cond.expr, !truth);
  }
  if (cond.kind !== "binary") return { env, feasible: true };

  let varName: string | null = null;
  let boundVal: number | null = null;
  let op = cond.op;

  if (cond.left.kind === "var" && cond.right.kind === "number") {
    varName = cond.left.name;
    boundVal = cond.right.value;
  } else if (
    cond.left.kind === "var" &&
    cond.right.kind === "unary" &&
    cond.right.op === "-" &&
    cond.right.expr.kind === "number"
  ) {
    varName = cond.left.name;
    boundVal = -cond.right.expr.value;
  } else if (cond.right.kind === "var" && cond.left.kind === "number") {
    varName = cond.right.name;
    boundVal = cond.left.value;
    if (op === "<") op = ">";
    else if (op === "<=") op = ">=";
    else if (op === ">") op = "<";
    else if (op === ">=") op = "<=";
  }

  if (!varName || boundVal === null) return { env, feasible: true };
  const cur = env.get(varName);
  if (!cur) return { env, feasible: true };

  let constraint: NumericalInterval | null = null;
  const effectiveOp = truth ? op : invertRelOp(op);
  if (effectiveOp === "<" || effectiveOp === "<=") {
    constraint = new NumericalInterval(-Infinity, boundVal);
  } else if (effectiveOp === ">" || effectiveOp === ">=") {
    constraint = new NumericalInterval(boundVal, Infinity);
  } else if (effectiveOp === "==") {
    constraint = NumericalInterval.const(boundVal);
  }

  if (!constraint) return { env, feasible: true };
  const narrowedIv = cur.iv.meet(constraint);
  if (narrowedIv.isBottom()) {
    return { env, feasible: false };
  }
  const next = cloneNumEnv(env);
  next.set(varName, { iv: narrowedIv, aff: dom.fresh(new Interval(narrowedIv.low, narrowedIv.high)) });
  return { env: next, feasible: true };
}

function invertRelOp(op: string): string {
  switch (op) {
    case "<":
      return ">=";
    case "<=":
      return ">";
    case ">":
      return "<=";
    case ">=":
      return "<";
    case "==":
      return "!=";
    case "!=":
      return "==";
    default:
      return op;
  }
}

function isExponentiallyDiverging(history: number[]): boolean {
  const n = history.length;
  if (n < 15) return false;
  const windowSize = 10;
  const start = n - windowSize;
  const rStart = history[start];
  const rEnd = history[n - 1];
  if (rStart === undefined || rEnd === undefined) return false;
  if (rEnd <= 10) return false;
  if (rEnd <= rStart * 2) return false;

  // Verify step increments are strictly accelerating (exponential, not linear integrator)
  let increasingSteps = 0;
  for (let i = start + 1; i < n; i++) {
    const prev = history[i - 1];
    const cur = history[i];
    const prev2 = history[i - 2];
    if (prev === undefined || cur === undefined || prev2 === undefined) continue;
    const dCur = cur - prev;
    const dPrev = prev - prev2;
    if (dCur > dPrev * 1.005 && dCur > 0) {
      increasingSteps++;
    }
  }
  return increasingSteps >= windowSize - 2;
}

function selectStepFunction(
  functions: Map<string, { name: string; params: { type: string; name: string }[]; body: CStmt[] }>,
  requestedName: string | undefined,
  staticLocalsByFunction: Map<string, Set<string>>,
): { name: string; params: { type: string; name: string }[]; body: CStmt[] } | null {
  if (requestedName) {
    return functions.get(requestedName) ?? null;
  }
  const preferred = ["step", "control_step", "pid_step", "filter_step", "update", "tick"];
  for (const name of preferred) {
    const fn = functions.get(name);
    if (fn) return fn;
  }
  for (const [name, fn] of functions) {
    const statics = staticLocalsByFunction.get(name);
    if (statics && statics.size > 0) return fn;
  }
  const all = Array.from(functions.values());
  return all[0] ?? null;
}

/**
 * Verifies numerical stability, boundedness, NaN/Inf freedom, and absence of catastrophic
 * cancellation in C control-loop step functions over `steps` unrolled iterations.
 */
export function verifyControlLoopStability(
  source: string,
  options: ControlLoopStabilityOptions = {},
): ControlLoopStabilityReport {
  const steps = Math.max(1, Math.trunc(options.steps ?? DEFAULT_CONTROL_STEPS));
  const explicitLimit = options.divergenceLimit;
  const divergenceLimit = explicitLimit ?? DEFAULT_DIVERGENCE_LIMIT;

  const meta = scanAndSanitizeCSource(source);
  const stmts = parseCScript(meta.sanitizedSource);

  const functions = new Map<string, { name: string; params: { type: string; name: string }[]; body: CStmt[] }>();
  const globalDecls = new Map<string, CExpr | undefined>();

  for (const s of stmts) {
    if (s.kind === "func") {
      functions.set(s.name, { name: s.name, params: s.params, body: s.body });
    } else if (s.kind === "decl") {
      globalDecls.set(s.name, s.init);
    }
  }

  const targetFn = selectStepFunction(functions, options.stepFunction, meta.staticLocalsByFunction);
  const stepFunctionName = targetFn?.name ?? options.stepFunction ?? "<toplevel>";
  const bodyStmts = targetFn ? targetFn.body : stmts.filter((s) => s.kind !== "func");

  const dom = createAffineDomain(Math.max(64, steps + 16));
  const diagnostics: ControlLoopDiagnostic[] = [];
  const emittedKeys = new Set<string>();

  const emitDiag = (diag: ControlLoopDiagnostic): void => {
    const key = `${diag.code}:${diag.variable ?? ""}:${diag.line}`;
    if (emittedKeys.has(key)) return;
    emittedKeys.add(key);
    diagnostics.push(diag);
  };

  // Evaluate initial global constants/states
  const persistentVars = new Set<string>();
  const stateEnv = new Map<string, AbstractNum>();
  const staticLocalVars = targetFn
    ? (meta.staticLocalsByFunction.get(targetFn.name) ?? new Set<string>())
    : new Set<string>();

  for (const [gName, gInfo] of meta.globals) {
    if (!gInfo.isConst && !options.inputBounds?.[gName]) {
      persistentVars.add(gName);
    }
  }
  for (const sName of staticLocalVars) {
    persistentVars.add(sName);
  }
  if (options.stateBounds) {
    for (const sName of Object.keys(options.stateBounds)) {
      persistentVars.add(sName);
    }
  }

  const evalPureConst = (expr: CExpr | undefined, env: Map<string, AbstractNum>): AbstractNum => {
    if (!expr) return makeConstNum(dom, 0);
    return evalExpr(expr, env, 0, 0);
  };

  const checkSpecialAndEmit = (
    val: AbstractNum,
    varName: string | undefined,
    stepIdx: number,
    line: number,
    col: number,
  ): void => {
    const special = checkFloatSpecial(val.iv);
    if (special.mayBeNaN || special.mayBeInf) {
      const kindLabel = special.mayBeNaN && special.mayBeInf ? "NaN/Inf" : special.mayBeNaN ? "NaN" : "Inf";
      emitDiag({
        code: "CONTROL_LOOP_NAN_INF",
        severity: "error",
        message: `Potential ${kindLabel} numerical instability in control loop${varName ? ` for '${varName}'` : ""} at step ${stepIdx}.`,
        ...(varName ? { variable: varName } : {}),
        step: stepIdx,
        line,
        col,
        column: col,
      });
    }
  };

  const evalExpr = (
    expr: CExpr | undefined,
    env: Map<string, AbstractNum>,
    stepIdx: number,
    callDepth: number,
  ): AbstractNum => {
    if (!expr) return makeConstNum(dom, 0);
    const line = expr.line ?? 1;
    const col = expr.col ?? 1;

    switch (expr.kind) {
      case "number":
        return makeConstNum(dom, expr.value);
      case "boolean":
        return makeConstNum(dom, expr.value ? 1 : 0);
      case "special":
        if (expr.name === "TIME") return makeFreshNum(dom, new NumericalInterval(0, steps));
        if (expr.name === "DT") return makeConstNum(dom, 0.01);
        return makeFreshNum(dom, new NumericalInterval(0, 1));
      case "var": {
        const hit = env.get(expr.name);
        if (hit) return hit;
        if (expr.name === "NAN") {
          const nanVal = makeConstNum(dom, NaN);
          checkSpecialAndEmit(nanVal, expr.name, stepIdx, line, col);
          return nanVal;
        }
        if (expr.name === "INFINITY" || expr.name === "HUGE_VAL" || expr.name === "HUGE_VALF") {
          const infVal = makeConstNum(dom, Infinity);
          checkSpecialAndEmit(infVal, expr.name, stepIdx, line, col);
          return infVal;
        }
        if (expr.name === "M_PI") return makeConstNum(dom, Math.PI);
        if (expr.name === "M_E") return makeConstNum(dom, Math.E);
        if (expr.name === "M_LN2") return makeConstNum(dom, Math.LN2);
        if (expr.name === "M_SQRT2") return makeConstNum(dom, Math.SQRT2);
        return makeFreshNum(dom, NumericalInterval.TOP);
      }
      case "unary": {
        const inner = evalExpr(expr.expr, env, stepIdx, callDepth);
        if (expr.op === "-") {
          return { iv: inner.iv.neg(), aff: dom.neg(inner.aff) };
        }
        if (expr.op === "+") return inner;
        if (expr.op === "!") {
          if (inner.iv.isDefiniteZero()) return makeConstNum(dom, 1);
          if (!inner.iv.canBeZero()) return makeConstNum(dom, 0);
          return makeFreshNum(dom, new NumericalInterval(0, 1));
        }
        return makeFreshNum(dom, NumericalInterval.TOP);
      }
      case "cast":
        return evalExpr(expr.expr, env, stepIdx, callDepth);
      case "binary": {
        const left = evalExpr(expr.left, env, stepIdx, callDepth);
        const right = evalExpr(expr.right, env, stepIdx, callDepth);
        switch (expr.op) {
          case "+": {
            if (checkCatastrophicCancellation(left.iv, right.iv.neg())) {
              emitDiag({
                code: "CONTROL_LOOP_CANCELLATION",
                severity: "warning",
                message: `Potential catastrophic cancellation in addition of opposing large terms (${left.iv.toString()} + ${right.iv.toString()}) at step ${stepIdx}.`,
                step: stepIdx,
                line,
                col,
                column: col,
              });
            }
            const aff = dom.add(left.aff, right.aff);
            const iv = combineIntervalAndAff(left.iv.add(right.iv), aff);
            checkSpecialAndEmit({ iv, aff }, undefined, stepIdx, line, col);
            return { iv, aff };
          }
          case "-": {
            if (checkCatastrophicCancellation(left.iv, right.iv)) {
              emitDiag({
                code: "CONTROL_LOOP_CANCELLATION",
                severity: "warning",
                message: `Potential catastrophic cancellation in subtraction (${left.iv.toString()} - ${right.iv.toString()}) at step ${stepIdx}.`,
                step: stepIdx,
                line,
                col,
                column: col,
              });
            }
            const aff = dom.sub(left.aff, right.aff);
            const iv = combineIntervalAndAff(left.iv.sub(right.iv), aff);
            checkSpecialAndEmit({ iv, aff }, undefined, stepIdx, line, col);
            return { iv, aff };
          }
          case "*": {
            const aff = dom.mul(left.aff, right.aff);
            const iv = combineIntervalAndAff(left.iv.mul(right.iv), aff);
            checkSpecialAndEmit({ iv, aff }, undefined, stepIdx, line, col);
            return { iv, aff };
          }
          case "/": {
            const divRes = left.iv.div(right.iv);
            if (divRes.divisionByZero !== "never") {
              const maybeNan = left.iv.canBeZero();
              const nanInfIv = new NumericalInterval(divRes.result.low, divRes.result.high, maybeNan, true);
              checkSpecialAndEmit({ iv: nanInfIv, aff: dom.constant(NaN) }, undefined, stepIdx, line, col);
              return { iv: nanInfIv, aff: dom.constant(NaN) };
            }
            const aff = dom.div(left.aff, right.aff);
            const iv = combineIntervalAndAff(divRes.result, aff);
            checkSpecialAndEmit({ iv, aff }, undefined, stepIdx, line, col);
            return { iv, aff };
          }
          case "%": {
            if (right.iv.canBeZero()) {
              const nanIv = new NumericalInterval(-Infinity, Infinity, true, true);
              checkSpecialAndEmit({ iv: nanIv, aff: dom.constant(NaN) }, undefined, stepIdx, line, col);
              return { iv: nanIv, aff: dom.constant(NaN) };
            }
            const bound = Math.max(Math.abs(right.iv.low), Math.abs(right.iv.high));
            return makeFreshNum(dom, new NumericalInterval(-bound, bound));
          }
          case "<":
            if (left.iv.high < right.iv.low) return makeConstNum(dom, 1);
            if (left.iv.low >= right.iv.high) return makeConstNum(dom, 0);
            return makeFreshNum(dom, new NumericalInterval(0, 1));
          case "<=":
            if (left.iv.high <= right.iv.low) return makeConstNum(dom, 1);
            if (left.iv.low > right.iv.high) return makeConstNum(dom, 0);
            return makeFreshNum(dom, new NumericalInterval(0, 1));
          case ">":
            if (left.iv.low > right.iv.high) return makeConstNum(dom, 1);
            if (left.iv.high <= right.iv.low) return makeConstNum(dom, 0);
            return makeFreshNum(dom, new NumericalInterval(0, 1));
          case ">=":
            if (left.iv.low >= right.iv.high) return makeConstNum(dom, 1);
            if (left.iv.high < right.iv.low) return makeConstNum(dom, 0);
            return makeFreshNum(dom, new NumericalInterval(0, 1));
          case "==":
            if (left.iv.isConstant() && right.iv.isConstant() && left.iv.low === right.iv.low) {
              return makeConstNum(dom, 1);
            }
            if (left.iv.meet(right.iv).isBottom()) return makeConstNum(dom, 0);
            return makeFreshNum(dom, new NumericalInterval(0, 1));
          case "!=":
            if (left.iv.meet(right.iv).isBottom()) return makeConstNum(dom, 1);
            if (left.iv.isConstant() && right.iv.isConstant() && left.iv.low === right.iv.low) {
              return makeConstNum(dom, 0);
            }
            return makeFreshNum(dom, new NumericalInterval(0, 1));
          default:
            return makeFreshNum(dom, new NumericalInterval(0, 1));
        }
      }
      case "ternary": {
        const condVal = evalExpr(expr.cond, env, stepIdx, callDepth);
        if (!condVal.iv.canBeZero()) {
          return evalExpr(expr.thenExpr, env, stepIdx, callDepth);
        }
        if (condVal.iv.isDefiniteZero()) {
          return evalExpr(expr.elseExpr, env, stepIdx, callDepth);
        }
        const tVal = evalExpr(expr.thenExpr, env, stepIdx, callDepth);
        const eVal = evalExpr(expr.elseExpr, env, stepIdx, callDepth);
        return joinNums(dom, tVal, eVal);
      }
      case "math": {
        const args = expr.args.map((a) => evalExpr(a, env, stepIdx, callDepth));
        const a0 = args[0] ?? makeConstNum(dom, 0);
        const a1 = args[1] ?? makeConstNum(dom, 0);
        switch (expr.func) {
          case "fabs":
            return { iv: a0.iv.abs(), aff: dom.abs(a0.aff) };
          case "sqrt": {
            const r = a0.iv.sqrt();
            if (r.domainViolation !== "never") {
              const bad = new NumericalInterval(r.result.low, r.result.high, true, r.result.canBeInf);
              checkSpecialAndEmit({ iv: bad, aff: dom.constant(NaN) }, undefined, stepIdx, line, col);
              return { iv: bad, aff: dom.constant(NaN) };
            }
            const aff = dom.sqrt(a0.aff);
            return { iv: combineIntervalAndAff(r.result, aff), aff };
          }
          case "exp": {
            const iv = a0.iv.exp();
            const aff = dom.exp(a0.aff);
            const res = { iv: combineIntervalAndAff(iv, aff), aff };
            checkSpecialAndEmit(res, undefined, stepIdx, line, col);
            return res;
          }
          case "log":
          case "log10": {
            const r = a0.iv.log();
            if (r.domainViolation !== "never") {
              const bad = new NumericalInterval(r.result.low, r.result.high, a0.iv.low < 0, a0.iv.contains(0));
              checkSpecialAndEmit({ iv: bad, aff: dom.constant(NaN) }, undefined, stepIdx, line, col);
              return { iv: bad, aff: dom.constant(NaN) };
            }
            const scale = expr.func === "log10" ? 1 / Math.LN10 : 1;
            const iv = scale === 1 ? r.result : new NumericalInterval(r.result.low * scale, r.result.high * scale);
            return makeFreshNum(dom, iv);
          }
          case "sin":
            return { iv: a0.iv.sin(), aff: dom.sin(a0.aff) };
          case "cos":
            return { iv: a0.iv.cos(), aff: dom.cos(a0.aff) };
          case "tan": {
            const r = a0.iv.tan();
            if (r.domainViolation !== "never") {
              checkSpecialAndEmit({ iv: r.result, aff: dom.constant(NaN) }, undefined, stepIdx, line, col);
            }
            return { iv: r.result, aff: dom.tan(a0.aff) };
          }
          case "asin":
          case "acos": {
            if (a0.iv.low < -1 || a0.iv.high > 1) {
              const bad = new NumericalInterval(-Math.PI, Math.PI, true, false);
              checkSpecialAndEmit({ iv: bad, aff: dom.constant(NaN) }, undefined, stepIdx, line, col);
              return { iv: bad, aff: dom.constant(NaN) };
            }
            const bound =
              expr.func === "asin"
                ? new NumericalInterval(-Math.PI / 2, Math.PI / 2)
                : new NumericalInterval(0, Math.PI);
            return makeFreshNum(dom, bound);
          }
          case "atan":
            return {
              iv: new NumericalInterval(Math.atan(a0.iv.low), Math.atan(a0.iv.high)),
              aff: dom.atan(a0.aff),
            };
          case "fmin":
            return {
              iv: new NumericalInterval(Math.min(a0.iv.low, a1.iv.low), Math.min(a0.iv.high, a1.iv.high)),
              aff: dom.min(a0.aff, a1.aff),
            };
          case "fmax":
            return {
              iv: new NumericalInterval(Math.max(a0.iv.low, a1.iv.low), Math.max(a0.iv.high, a1.iv.high)),
              aff: dom.max(a0.aff, a1.aff),
            };
          case "floor":
            return makeFreshNum(dom, new NumericalInterval(Math.floor(a0.iv.low), Math.floor(a0.iv.high)));
          case "ceil":
            return makeFreshNum(dom, new NumericalInterval(Math.ceil(a0.iv.low), Math.ceil(a0.iv.high)));
          case "pow": {
            if (a1.iv.isConstant()) {
              const p = a0.iv.pow(a1.iv.low);
              if (p.domainViolation !== "never") {
                const bad = new NumericalInterval(p.result.low, p.result.high, true, true);
                checkSpecialAndEmit({ iv: bad, aff: dom.constant(NaN) }, undefined, stepIdx, line, col);
              }
              return makeFreshNum(dom, p.result);
            }
            return makeFreshNum(dom, NumericalInterval.TOP);
          }
          default:
            return makeFreshNum(dom, NumericalInterval.TOP);
        }
      }
      case "call": {
        const helper = functions.get(expr.callee);
        if (helper && callDepth < 4) {
          const helperEnv = new Map<string, AbstractNum>();
          for (const [k, v] of env) {
            if (persistentVars.has(k)) helperEnv.set(k, v);
          }
          for (let i = 0; i < helper.params.length; i++) {
            const p = helper.params[i];
            if (!p) continue;
            const argVal = evalExpr(expr.args[i], env, stepIdx, callDepth + 1);
            helperEnv.set(p.name, argVal);
          }
          const res = execBlock(helper.body, helperEnv, stepIdx, callDepth + 1, false);
          for (const pv of persistentVars) {
            const updated = helperEnv.get(pv);
            if (updated) env.set(pv, updated);
          }
          return res.returnVal ?? makeConstNum(dom, 0);
        }
        return makeFreshNum(dom, NumericalInterval.TOP);
      }
      default:
        return makeFreshNum(dom, NumericalInterval.TOP);
    }
  };

  const execBlock = (
    stmtsList: CStmt[],
    env: Map<string, AbstractNum>,
    stepIdx: number,
    callDepth: number,
    isTopStepBody: boolean,
  ): { returnVal?: AbstractNum | undefined; returned: boolean } => {
    let accumulatedReturn: AbstractNum | undefined;
    let definiteReturn = false;

    for (const s of stmtsList) {
      if (definiteReturn) break;
      switch (s.kind) {
        case "decl": {
          // Static locals inside the step function keep their persisted value after step 0
          if (isTopStepBody && staticLocalVars.has(s.name)) {
            if (stepIdx === 0 && !env.has(s.name)) {
              const initVal = evalPureConst(s.init, env);
              env.set(s.name, initVal);
            }
            break;
          }
          const initVal = s.init ? evalExpr(s.init, env, stepIdx, callDepth) : makeConstNum(dom, 0);
          env.set(s.name, initVal);
          break;
        }
        case "assign": {
          if (s.target.type !== "var") {
            evalExpr(s.expr, env, stepIdx, callDepth);
            break;
          }
          const targetName = s.target.name;
          const rhs = evalExpr(s.expr, env, stepIdx, callDepth);
          let nextVal = rhs;
          if (s.op !== "=") {
            const prev = env.get(targetName) ?? makeConstNum(dom, 0);
            const synthetic: CExpr = {
              kind: "binary",
              op: s.op === "+=" ? "+" : s.op === "-=" ? "-" : s.op === "*=" ? "*" : "/",
              left: { kind: "var", name: "__lhs__", line: s.line, col: s.col },
              right: { kind: "var", name: "__rhs__", line: s.line, col: s.col },
              line: s.line,
              col: s.col,
            };
            const tmpEnv = new Map(env);
            tmpEnv.set("__lhs__", prev);
            tmpEnv.set("__rhs__", rhs);
            nextVal = evalExpr(synthetic, tmpEnv, stepIdx, callDepth);
          }
          checkSpecialAndEmit(nextVal, targetName, stepIdx, s.line ?? 1, s.col ?? 1);
          env.set(targetName, nextVal);
          break;
        }
        case "if": {
          const condVal = evalExpr(s.condition, env, stepIdx, callDepth);
          const canThen = !condVal.iv.isDefiniteZero();
          const canElse = condVal.iv.canBeZero();

          let thenEnv = cloneNumEnv(env);
          let elseEnv = cloneNumEnv(env);
          let thenFeasible = canThen;
          let elseFeasible = canElse;

          if (thenFeasible) {
            const nThen = narrowEnvBySimpleCond(dom, thenEnv, s.condition, true);
            thenEnv = nThen.env;
            thenFeasible = nThen.feasible;
          }
          if (elseFeasible) {
            const nElse = narrowEnvBySimpleCond(dom, elseEnv, s.condition, false);
            elseEnv = nElse.env;
            elseFeasible = nElse.feasible;
          }

          let thenRes: { returnVal?: AbstractNum | undefined; returned: boolean } = { returned: false };
          let elseRes: { returnVal?: AbstractNum | undefined; returned: boolean } = { returned: false };

          if (thenFeasible) {
            thenRes = execBlock(s.thenBody, thenEnv, stepIdx, callDepth, false);
          }
          if (elseFeasible && s.elseBody) {
            elseRes = execBlock(s.elseBody, elseEnv, stepIdx, callDepth, false);
          }

          if (thenRes.returnVal) {
            accumulatedReturn = accumulatedReturn
              ? joinNums(dom, accumulatedReturn, thenRes.returnVal)
              : thenRes.returnVal;
          }
          if (elseRes.returnVal) {
            accumulatedReturn = accumulatedReturn
              ? joinNums(dom, accumulatedReturn, elseRes.returnVal)
              : elseRes.returnVal;
          }

          if (thenFeasible && elseFeasible) {
            const merged = joinNumEnvs(dom, thenEnv, elseEnv);
            env.clear();
            for (const [k, v] of merged) env.set(k, v);
            definiteReturn = thenRes.returned && elseRes.returned;
          } else if (thenFeasible) {
            env.clear();
            for (const [k, v] of thenEnv) env.set(k, v);
            definiteReturn = thenRes.returned;
          } else if (elseFeasible) {
            env.clear();
            for (const [k, v] of elseEnv) env.set(k, v);
            definiteReturn = elseRes.returned;
          }
          break;
        }
        case "block": {
          const bRes = execBlock(s.body, env, stepIdx, callDepth, false);
          if (bRes.returnVal) {
            accumulatedReturn = accumulatedReturn ? joinNums(dom, accumulatedReturn, bRes.returnVal) : bRes.returnVal;
          }
          definiteReturn = bRes.returned;
          break;
        }
        case "for": {
          if (s.init) execBlock([s.init], env, stepIdx, callDepth, false);
          for (let iter = 0; iter < 16; iter++) {
            if (s.condition) {
              const cv = evalExpr(s.condition, env, stepIdx, callDepth);
              if (cv.iv.isDefiniteZero()) break;
            }
            const before = cloneNumEnv(env);
            execBlock(s.body, env, stepIdx, callDepth, false);
            if (s.step) execBlock([s.step], env, stepIdx, callDepth, false);
            if (s.condition && evalExpr(s.condition, env, stepIdx, callDepth).iv.canBeZero()) {
              const joined = joinNumEnvs(dom, before, env);
              env.clear();
              for (const [k, v] of joined) env.set(k, v);
              break;
            }
          }
          break;
        }
        case "while": {
          for (let iter = 0; iter < 8; iter++) {
            const cv = evalExpr(s.condition, env, stepIdx, callDepth);
            if (cv.iv.isDefiniteZero()) break;
            const before = cloneNumEnv(env);
            execBlock(s.body, env, stepIdx, callDepth, false);
            const joined = joinNumEnvs(dom, before, env);
            env.clear();
            for (const [k, v] of joined) env.set(k, v);
            break;
          }
          break;
        }
        case "return": {
          const rv = evalExpr(s.expr, env, stepIdx, callDepth);
          accumulatedReturn = accumulatedReturn ? joinNums(dom, accumulatedReturn, rv) : rv;
          definiteReturn = true;
          break;
        }
        case "call":
          evalExpr({ kind: "call", callee: s.callee, args: s.args, line: s.line, col: s.col }, env, stepIdx, callDepth);
          break;
        default:
          break;
      }
    }

    return { returnVal: accumulatedReturn, returned: definiteReturn };
  };

  // Initialize persistent global variables
  for (const gName of meta.globals.keys()) {
    if (options.inputBounds?.[gName]) continue;
    const gInit = globalDecls.get(gName);
    const val = evalPureConst(gInit, stateEnv);
    stateEnv.set(gName, val);
  }
  // Apply explicit stateBounds overrides
  if (options.stateBounds) {
    for (const [sName, b] of Object.entries(options.stateBounds)) {
      stateEnv.set(sName, makeFreshNum(dom, new NumericalInterval(b.min, b.max)));
    }
  }

  // Track radius history of each persistent state across steps
  const radiusHistory = new Map<string, number[]>();
  const stateDeclLine = new Map<string, { line: number; col: number }>();
  for (const [gName, gInfo] of meta.globals) {
    stateDeclLine.set(gName, { line: gInfo.line, col: gInfo.col });
  }
  const collectDeclLines = (list: CStmt[]): void => {
    for (const s of list) {
      if (s.kind === "decl") {
        stateDeclLine.set(s.name, { line: s.line ?? 1, col: s.col ?? 1 });
      } else if (s.kind === "block") {
        collectDeclLines(s.body);
      }
    }
  };
  collectDeclLines(bodyStmts);

  let lastReturnBounds: { min: number; max: number } | undefined;

  for (let stepIdx = 0; stepIdx < steps; stepIdx++) {
    const stepEnv = cloneNumEnv(stateEnv);

    // Refresh input parameters & input globals with fresh affine noise symbols each step
    if (targetFn) {
      for (const param of targetFn.params) {
        const b = options.inputBounds?.[param.name];
        const iv = b ? new NumericalInterval(b.min, b.max) : new NumericalInterval(-1, 1);
        stepEnv.set(param.name, makeFreshNum(dom, iv));
      }
    }
    if (options.inputBounds) {
      for (const [inName, b] of Object.entries(options.inputBounds)) {
        if (!stepEnv.has(inName) || meta.globals.has(inName)) {
          stepEnv.set(inName, makeFreshNum(dom, new NumericalInterval(b.min, b.max)));
        }
      }
    }

    const res = execBlock(bodyStmts, stepEnv, stepIdx, 0, true);
    if (res.returnVal) {
      lastReturnBounds = { min: res.returnVal.iv.low, max: res.returnVal.iv.high };
      const retRadius = Math.max(Math.abs(res.returnVal.iv.low), Math.abs(res.returnVal.iv.high));
      if (!Number.isFinite(retRadius)) {
        checkSpecialAndEmit(res.returnVal, undefined, stepIdx, targetFn?.body[0]?.line ?? 1, 1);
      }
    }

    // Persist state variables back to stateEnv and record growth
    for (const sName of persistentVars) {
      const updated = stepEnv.get(sName);
      if (!updated) continue;
      stateEnv.set(sName, updated);
      const rad = Math.max(Math.abs(updated.iv.low), Math.abs(updated.iv.high));
      let hist = radiusHistory.get(sName);
      if (!hist) {
        hist = [];
        radiusHistory.set(sName, hist);
      }
      hist.push(rad);

      if (!Number.isFinite(rad) || rad > divergenceLimit) {
        const loc = stateDeclLine.get(sName) ?? { line: 1, col: 1 };
        emitDiag({
          code: "CONTROL_LOOP_DIVERGENCE",
          severity: "error",
          message: `Control loop state '${sName}' diverged to ${updated.iv.toString()} (exceeds limit ${divergenceLimit}) at step ${stepIdx}.`,
          variable: sName,
          step: stepIdx,
          line: loc.line,
          col: loc.col,
          column: loc.col,
        });
      }
    }
  }

  // Secondary check: detect sustained exponential divergence even before hitting divergenceLimit
  if (explicitLimit === undefined) {
    for (const [sName, hist] of radiusHistory) {
      const cur = stateEnv.get(sName);
      if (!cur) continue;
      if (isExponentiallyDiverging(hist)) {
        const loc = stateDeclLine.get(sName) ?? { line: 1, col: 1 };
        emitDiag({
          code: "CONTROL_LOOP_DIVERGENCE",
          severity: "error",
          message: `Control loop state '${sName}' exhibits unstable exponential growth, reaching ${cur.iv.toString()} over ${steps} steps.`,
          variable: sName,
          step: steps - 1,
          line: loc.line,
          col: loc.col,
          column: loc.col,
        });
      }
    }
  }

  const finalStateBounds: Record<string, { min: number; max: number }> = {};
  for (const sName of persistentVars) {
    const val = stateEnv.get(sName);
    if (val) {
      finalStateBounds[sName] = { min: val.iv.low, max: val.iv.high };
    }
  }

  const stable = !diagnostics.some((d) => d.code === "CONTROL_LOOP_DIVERGENCE" || d.code === "CONTROL_LOOP_NAN_INF");

  return {
    verified: diagnostics.length === 0,
    stable,
    stepFunction: stepFunctionName,
    stepsAnalyzed: steps,
    finalStateBounds,
    ...(lastReturnBounds ? { returnBounds: lastReturnBounds } : {}),
    diagnostics,
  };
}
