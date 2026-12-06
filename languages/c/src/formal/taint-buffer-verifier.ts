// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Taint-Flow & Symbolic Buffer Safety Verifier for C Routines.
 *
 * Combines `@modelscript/formal`'s `TaintDomain` / `TaintEnv` / `TaintValue`
 * lattice with `NumericalInterval` symbolic buffer capacity & pointer-slice
 * tracking to detect:
 *   - `C_VERIFY_TAINT_FORMAT`: tainted format string in `printf`/`fprintf`/`sprintf`/`snprintf`
 *   - `C_VERIFY_TAINT_SIZE`: tainted, unvalidated size reaching `malloc`/`calloc`/`realloc`/`memcpy`/`memmove`/`alloca`
 *   - `C_VERIFY_BUFFER_OVERFLOW`: symbolic `memcpy`/`memmove`/`strncpy`/`snprintf`/`strcpy` exceeding destination buffer
 *   - `C_VERIFY_NUL_TERMINATION`: `strncpy(dst, src, n)` without subsequent explicit NUL termination
 *   - `C_VERIFY_MEMCPY_OVERLAP`: `memcpy(dst, src, n)` on aliased or overlapping slices of the same buffer
 */

import { TaintDomain, TaintEnv, TaintValue } from "@modelscript/formal";
import { NumericalInterval } from "@modelscript/runtime";
import { parseCScript, type CExpr, type CStmt } from "../ast.js";

export type CTaintBufferDiagnosticCode =
  | "C_VERIFY_TAINT_FORMAT"
  | "C_VERIFY_TAINT_SIZE"
  | "C_VERIFY_BUFFER_OVERFLOW"
  | "C_VERIFY_NUL_TERMINATION"
  | "C_VERIFY_MEMCPY_OVERLAP";

export interface CTaintBufferDiagnostic {
  code: CTaintBufferDiagnosticCode;
  severity: "error" | "warning";
  message: string;
  line: number;
  col: number;
  column: number;
  functionName?: string | undefined;
}

export interface CTaintFunctionSummary {
  readonly name: string;
  readonly returnsTainted: boolean;
  readonly taintSources: string[];
  readonly paramToReturn: Set<number>;
  readonly paramToFormatSink: Set<number>;
  readonly paramToSizeSink: Set<number>;
  readonly returnsNonNull: boolean;
}

export interface CTaintBufferOptions {
  arraySizes?: Record<string, number> | undefined;
  maxIterations?: number | undefined;
  summaries?: ReadonlyMap<string, CTaintFunctionSummary> | undefined;
  externalSummaries?: ReadonlyMap<string, CTaintFunctionSummary> | undefined;
}

export interface CTaintBufferResult {
  verified: boolean;
  diagnostics: CTaintBufferDiagnostic[];
  summaries?: Map<string, CTaintFunctionSummary> | undefined;
}

interface BufferSliceRef {
  readonly base: string;
  readonly offset: NumericalInterval;
}

interface UnterminatedRecord {
  readonly bufName: string;
  readonly line: number;
  readonly col: number;
}

interface TaintBufferState {
  taint: TaintEnv;
  paramDeps: Map<string, Set<number>>;
  intervals: Map<string, NumericalInterval>;
  bufferSizes: Map<string, NumericalInterval>;
  aliases: Map<string, BufferSliceRef>;
  stringLengths: Map<string, NumericalInterval>;
  unsignedVars: Set<string>;
  unterminated: Map<string, UnterminatedRecord>;
  isBottom: boolean;
}

const taintDomain = new TaintDomain();

const FORMAT_SINKS: Record<string, number> = {
  printf: 0,
  fprintf: 1,
  sprintf: 1,
  snprintf: 2,
};

const SIZE_SINKS: Record<string, number[]> = {
  malloc: [0],
  calloc: [0, 1],
  realloc: [1],
  alloca: [0],
  memcpy: [2],
  memmove: [2],
};

function blankPreprocessorDirectives(source: string): string {
  return source.replace(/^([ \t]*#[^\r\n]*)/gm, (m) => " ".repeat(m.length));
}

function cloneParamDeps(src: ReadonlyMap<string, Set<number>>): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const [k, s] of src) {
    if (s.size > 0) out.set(k, new Set(s));
  }
  return out;
}

function cloneState(s: TaintBufferState): TaintBufferState {
  return {
    taint: s.taint.clone(),
    paramDeps: cloneParamDeps(s.paramDeps),
    intervals: new Map(s.intervals),
    bufferSizes: new Map(s.bufferSizes),
    aliases: new Map(s.aliases),
    stringLengths: new Map(s.stringLengths),
    unsignedVars: new Set(s.unsignedVars),
    unterminated: new Map(s.unterminated),
    isBottom: s.isBottom,
  };
}

function joinStates(a: TaintBufferState, b: TaintBufferState): TaintBufferState {
  if (a.isBottom) return cloneState(b);
  if (b.isBottom) return cloneState(a);

  const paramDeps = cloneParamDeps(a.paramDeps);
  for (const [k, s] of b.paramDeps) {
    if (s.size === 0) continue;
    let dest = paramDeps.get(k);
    if (!dest) {
      dest = new Set();
      paramDeps.set(k, dest);
    }
    for (const idx of s) dest.add(idx);
  }

  const intervals = new Map<string, NumericalInterval>();
  const allVars = new Set([...a.intervals.keys(), ...b.intervals.keys()]);
  for (const k of allVars) {
    const ia = a.intervals.get(k);
    const ib = b.intervals.get(k);
    if (ia && ib) intervals.set(k, ia.join(ib));
    else intervals.set(k, ia ?? ib ?? NumericalInterval.TOP);
  }

  const bufferSizes = new Map<string, NumericalInterval>();
  for (const k of new Set([...a.bufferSizes.keys(), ...b.bufferSizes.keys()])) {
    const ba = a.bufferSizes.get(k);
    const bb = b.bufferSizes.get(k);
    if (ba && bb) bufferSizes.set(k, ba.join(bb));
    else if (ba || bb) bufferSizes.set(k, ba ?? bb!);
  }

  const aliases = new Map<string, BufferSliceRef>();
  for (const [k, ra] of a.aliases) {
    const rb = b.aliases.get(k);
    if (rb && ra.base === rb.base) {
      aliases.set(k, { base: ra.base, offset: ra.offset.join(rb.offset) });
    }
  }

  const stringLengths = new Map<string, NumericalInterval>();
  for (const k of new Set([...a.stringLengths.keys(), ...b.stringLengths.keys()])) {
    const sa = a.stringLengths.get(k);
    const sb = b.stringLengths.get(k);
    if (sa && sb) stringLengths.set(k, sa.join(sb));
  }

  const unterminated = new Map<string, UnterminatedRecord>(a.unterminated);
  for (const [k, rec] of b.unterminated) {
    if (!unterminated.has(k)) unterminated.set(k, rec);
  }

  return {
    taint: taintDomain.join(a.taint, b.taint),
    paramDeps,
    intervals,
    bufferSizes,
    aliases,
    stringLengths,
    unsignedVars: new Set([...a.unsignedVars, ...b.unsignedVars]),
    unterminated,
    isBottom: false,
  };
}

function isUnsignedType(typeStr: string): boolean {
  const norm = typeStr.toLowerCase();
  return /\b(unsigned|size_t|uint8_t|uint16_t|uint32_t|uint64_t|uintptr_t)\b/.test(norm);
}

function sizeofTypeEstimate(typeStr: string): number {
  const t = typeStr.toLowerCase().trim();
  if (t.includes("*")) return 8;
  if (/\b(char|int8_t|uint8_t|_bool|bool)\b/.test(t)) return 1;
  if (/\b(short|int16_t|uint16_t)\b/.test(t)) return 2;
  if (/\b(long\s+long|double|int64_t|uint64_t|size_t|intptr_t|uintptr_t)\b/.test(t)) return 8;
  if (/\b(int|float|int32_t|uint32_t|long)\b/.test(t)) return 4;
  return 4;
}

function isStringLiteral(expr: CExpr | undefined): boolean {
  if (!expr) return false;
  if (expr.kind === "string") return true;
  if (expr.kind === "cast") return isStringLiteral(expr.expr);
  return false;
}

function extractVarName(expr: CExpr | undefined): string | null {
  if (!expr) return null;
  if (expr.kind === "var") return expr.name;
  if (expr.kind === "cast") return extractVarName(expr.expr);
  if (expr.kind === "addressof") return expr.target ? extractVarName(expr.target) : expr.varName;
  return null;
}

interface SummaryAccumulator {
  returnsTainted: boolean;
  taintSources: Set<string>;
  paramToReturn: Set<number>;
  paramToFormatSink: Set<number>;
  paramToSizeSink: Set<number>;
  sawReturn: boolean;
  mayReturnNull: boolean;
}

interface AnalysisCtx {
  readonly diagnostics: CTaintBufferDiagnostic[];
  readonly emittedKeys: Set<string>;
  readonly functionName?: string | undefined;
  readonly maxIterations: number;
  readonly summaries?: ReadonlyMap<string, CTaintFunctionSummary> | undefined;
  readonly collectingSummary?: boolean | undefined;
  readonly summaryAcc?: SummaryAccumulator | undefined;
}

function emitDiag(
  ctx: AnalysisCtx,
  code: CTaintBufferDiagnosticCode,
  severity: "error" | "warning",
  message: string,
  line: number,
  col: number,
): void {
  if (ctx.collectingSummary) return;
  const key = `${code}:${line}:${message}`;
  if (ctx.emittedKeys.has(key)) return;
  ctx.emittedKeys.add(key);
  ctx.diagnostics.push({
    code,
    severity,
    message,
    line,
    col,
    column: col,
    ...(ctx.functionName ? { functionName: ctx.functionName } : {}),
  });
}

function evalInterval(expr: CExpr | undefined, state: TaintBufferState): NumericalInterval {
  if (!expr) return NumericalInterval.TOP;
  switch (expr.kind) {
    case "number":
      return NumericalInterval.const(expr.value);
    case "boolean":
      return NumericalInterval.const(expr.value ? 1 : 0);
    case "string":
      return NumericalInterval.ZERO;
    case "var":
      return state.intervals.get(expr.name) ?? NumericalInterval.TOP;
    case "cast":
      return evalInterval(expr.expr, state);
    case "sizeof": {
      if (expr.targetExpr?.kind === "var") {
        const cap = state.bufferSizes.get(expr.targetExpr.name);
        if (cap && !cap.isBottom()) return cap;
      }
      if (expr.targetType) {
        return NumericalInterval.const(sizeofTypeEstimate(expr.targetType));
      }
      if (expr.fallbackSize !== undefined) {
        return NumericalInterval.const(expr.fallbackSize);
      }
      return NumericalInterval.TOP;
    }
    case "unary": {
      const inner = evalInterval(expr.expr, state);
      if (expr.op === "-") return new NumericalInterval(-inner.high, -inner.low);
      if (expr.op === "+") return inner;
      if (expr.op === "!") {
        if (inner.isDefiniteZero()) return NumericalInterval.ONE;
        if (inner.low > 0 || inner.high < 0) return NumericalInterval.ZERO;
        return new NumericalInterval(0, 1);
      }
      return NumericalInterval.TOP;
    }
    case "binary": {
      const l = evalInterval(expr.left, state);
      const r = evalInterval(expr.right, state);
      switch (expr.op) {
        case "+":
          return new NumericalInterval(l.low + r.low, l.high + r.high);
        case "-":
          return new NumericalInterval(l.low - r.high, l.high - r.low);
        case "*": {
          const prods = [l.low * r.low, l.low * r.high, l.high * r.low, l.high * r.high].filter(
            (v) => !Number.isNaN(v),
          );
          return prods.length === 0
            ? NumericalInterval.TOP
            : new NumericalInterval(Math.min(...prods), Math.max(...prods));
        }
        case "/":
          if (r.canBeZero()) return NumericalInterval.TOP;
          {
            const quots = [l.low / r.low, l.low / r.high, l.high / r.low, l.high / r.high].filter(
              (v) => !Number.isNaN(v),
            );
            return quots.length === 0
              ? NumericalInterval.TOP
              : new NumericalInterval(Math.min(...quots), Math.max(...quots));
          }
        case "%":
          if (r.canBeZero()) return NumericalInterval.TOP;
          {
            const b = Math.max(Math.abs(r.low), Math.abs(r.high)) - 1;
            return new NumericalInterval(l.low >= 0 ? 0 : -b, b);
          }
        default:
          return NumericalInterval.TOP;
      }
    }
    case "ternary": {
      const c = evalInterval(expr.cond, state);
      if (c.low > 0 || c.high < 0) return evalInterval(expr.thenExpr, state);
      if (c.isDefiniteZero()) return evalInterval(expr.elseExpr, state);
      return evalInterval(expr.thenExpr, state).join(evalInterval(expr.elseExpr, state));
    }
    case "call": {
      const fn = expr.callee.toLowerCase();
      if (fn === "strlen" && expr.args[0]) {
        if (expr.args[0].kind === "string") {
          return NumericalInterval.const(expr.args[0].value.length);
        }
        const v = extractVarName(expr.args[0]);
        if (v && state.stringLengths.has(v)) {
          return state.stringLengths.get(v)!;
        }
      }
      return NumericalInterval.TOP;
    }
    default:
      return NumericalInterval.TOP;
  }
}

function evalTaint(expr: CExpr | undefined, state: TaintBufferState, ctx?: AnalysisCtx): TaintValue {
  if (!expr) return TaintValue.CLEAN;
  switch (expr.kind) {
    case "number":
    case "boolean":
    case "string":
    case "sizeof":
    case "alignof":
      return TaintValue.CLEAN;
    case "var":
      return state.taint.get(expr.name);
    case "subscript":
      return state.taint.get(expr.arrayName).join(evalTaint(expr.indexExpr, state, ctx));
    case "cast":
    case "unary":
    case "deref":
      return evalTaint(expr.expr, state, ctx);
    case "addressof":
      return expr.target ? evalTaint(expr.target, state, ctx) : state.taint.get(expr.varName);
    case "member":
      return evalTaint(expr.object, state, ctx);
    case "binary":
      return evalTaint(expr.left, state, ctx).join(evalTaint(expr.right, state, ctx));
    case "ternary":
      return evalTaint(expr.thenExpr, state, ctx).join(evalTaint(expr.elseExpr, state, ctx));
    case "call":
    case "math": {
      const rawName = expr.kind === "call" ? expr.callee : expr.func;
      const fn = rawName.toLowerCase();
      if (fn === "getenv") return TaintValue.tainted("getenv");
      if (fn === "gets") return TaintValue.tainted("gets");
      if (fn === "fgets") return TaintValue.tainted("fgets");
      if (fn === "recv") return TaintValue.tainted("recv");
      if (fn === "read") return TaintValue.tainted("read");
      if (fn === "scanf") return TaintValue.tainted("scanf");
      if (fn === "fscanf") return TaintValue.tainted("fscanf");
      if (fn === "sscanf") return TaintValue.tainted("sscanf");
      const summary = ctx?.summaries?.get(rawName);
      if (summary) {
        let out = TaintValue.CLEAN;
        if (summary.returnsTainted) {
          if (summary.taintSources.length > 0) {
            for (const src of summary.taintSources) {
              out = out.join(TaintValue.tainted(src));
            }
          } else {
            out = TaintValue.tainted(rawName);
          }
        }
        for (const pIdx of summary.paramToReturn) {
          if (expr.args[pIdx]) {
            out = out.join(evalTaint(expr.args[pIdx], state, ctx));
          }
        }
        return out;
      }
      return taintDomain.propagate(expr.args.map((a) => evalTaint(a, state, ctx)));
    }
    default:
      return TaintValue.CLEAN;
  }
}

function evalParamDeps(expr: CExpr | undefined, state: TaintBufferState, ctx?: AnalysisCtx): Set<number> {
  const out = new Set<number>();
  if (!expr) return out;
  const merge = (s: Set<number>): void => {
    for (const i of s) out.add(i);
  };
  switch (expr.kind) {
    case "var":
      merge(state.paramDeps.get(expr.name) ?? new Set());
      return out;
    case "subscript":
      merge(state.paramDeps.get(expr.arrayName) ?? new Set());
      merge(evalParamDeps(expr.indexExpr, state, ctx));
      return out;
    case "cast":
    case "unary":
    case "deref":
      return evalParamDeps(expr.expr, state, ctx);
    case "addressof":
      return expr.target ? evalParamDeps(expr.target, state, ctx) : new Set(state.paramDeps.get(expr.varName) ?? []);
    case "member":
      return evalParamDeps(expr.object, state, ctx);
    case "binary":
      merge(evalParamDeps(expr.left, state, ctx));
      merge(evalParamDeps(expr.right, state, ctx));
      return out;
    case "ternary":
      merge(evalParamDeps(expr.thenExpr, state, ctx));
      merge(evalParamDeps(expr.elseExpr, state, ctx));
      return out;
    case "call":
    case "math": {
      const rawName = expr.kind === "call" ? expr.callee : expr.func;
      const summary = ctx?.summaries?.get(rawName);
      if (summary) {
        for (const pIdx of summary.paramToReturn) {
          if (expr.args[pIdx]) merge(evalParamDeps(expr.args[pIdx], state, ctx));
        }
        return out;
      }
      for (const a of expr.args) merge(evalParamDeps(a, state, ctx));
      return out;
    }
    default:
      return out;
  }
}

function isNullExprLike(expr: CExpr | undefined, ctx?: AnalysisCtx): boolean {
  if (!expr) return true;
  if (expr.kind === "cast") return isNullExprLike(expr.expr, ctx);
  if (expr.kind === "boolean") return expr.isNull === true || expr.value === false;
  if (expr.kind === "number") return expr.value === 0;
  if (expr.kind === "var") return expr.name === "NULL" || expr.name === "nullptr";
  if (expr.kind === "addressof" || expr.kind === "string") return false;
  if (expr.kind === "call") {
    const summary = ctx?.summaries?.get(expr.callee);
    if (summary) return !summary.returnsNonNull;
    return true;
  }
  return false;
}

function resolveBufferSlice(expr: CExpr | undefined, state: TaintBufferState): BufferSliceRef | null {
  if (!expr) return null;
  switch (expr.kind) {
    case "var": {
      const aliased = state.aliases.get(expr.name);
      if (aliased) return aliased;
      return { base: expr.name, offset: NumericalInterval.ZERO };
    }
    case "cast":
      return resolveBufferSlice(expr.expr, state);
    case "addressof": {
      if (expr.target?.kind === "subscript") {
        const subRef = resolveBufferSlice({ kind: "var", name: expr.target.arrayName }, state);
        const idxIv = evalInterval(expr.target.indexExpr, state);
        if (!subRef) return null;
        return {
          base: subRef.base,
          offset: new NumericalInterval(subRef.offset.low + idxIv.low, subRef.offset.high + idxIv.high),
        };
      }
      if (expr.target?.kind === "var") {
        return { base: expr.target.name, offset: NumericalInterval.ZERO };
      }
      return expr.varName ? { base: expr.varName, offset: NumericalInterval.ZERO } : null;
    }
    case "binary": {
      if (expr.op === "+" || expr.op === "-") {
        const baseRef = resolveBufferSlice(expr.left, state);
        if (!baseRef) return null;
        const offIv = evalInterval(expr.right, state);
        const signed = expr.op === "+" ? offIv : new NumericalInterval(-offIv.high, -offIv.low);
        return {
          base: baseRef.base,
          offset: new NumericalInterval(baseRef.offset.low + signed.low, baseRef.offset.high + signed.high),
        };
      }
      return null;
    }
    default:
      return null;
  }
}

function negateRelOp(op: string): string {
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

function flipRelOp(op: string): string {
  switch (op) {
    case "<":
      return ">";
    case "<=":
      return ">=";
    case ">":
      return "<";
    case ">=":
      return "<=";
    default:
      return op;
  }
}

function refineByCondition(state: TaintBufferState, cond: CExpr, branch: boolean): TaintBufferState {
  if (state.isBottom) return state;

  if (cond.kind === "unary" && cond.op === "!") {
    return refineByCondition(state, cond.expr, !branch);
  }
  if (cond.kind === "binary" && cond.op === "&&" && branch) {
    return refineByCondition(refineByCondition(state, cond.left, true), cond.right, true);
  }
  if (cond.kind === "binary" && cond.op === "||" && !branch) {
    return refineByCondition(refineByCondition(state, cond.left, false), cond.right, false);
  }

  if (cond.kind !== "binary") return state;
  const rawOp = branch ? cond.op : negateRelOp(cond.op);

  let varName: string | null = null;
  let boundIv: NumericalInterval | null = null;
  let op = rawOp;

  if (cond.left.kind === "var") {
    varName = cond.left.name;
    boundIv = evalInterval(cond.right, state);
  } else if (cond.right.kind === "var") {
    varName = cond.right.name;
    boundIv = evalInterval(cond.left, state);
    op = flipRelOp(rawOp);
  }

  if (!varName || !boundIv || boundIv.isBottom()) return state;

  const next = cloneState(state);
  const baseIv =
    next.intervals.get(varName) ??
    (next.unsignedVars.has(varName) ? new NumericalInterval(0, Infinity) : NumericalInterval.TOP);

  let refined = baseIv;
  if (op === "<") {
    const upper = Number.isInteger(boundIv.high) ? boundIv.high - 1 : boundIv.high;
    refined = baseIv.meet(new NumericalInterval(-Infinity, upper));
  } else if (op === "<=") {
    refined = baseIv.meet(new NumericalInterval(-Infinity, boundIv.high));
  } else if (op === ">") {
    const lower = Number.isInteger(boundIv.low) ? boundIv.low + 1 : boundIv.low;
    refined = baseIv.meet(new NumericalInterval(lower, Infinity));
  } else if (op === ">=") {
    refined = baseIv.meet(new NumericalInterval(boundIv.low, Infinity));
  } else if (op === "==") {
    refined = baseIv.meet(boundIv);
  }

  if (refined.isBottom()) {
    next.isBottom = true;
    return next;
  }

  next.intervals.set(varName, refined);

  // Sanitize variable when validated with explicit non-negative & finite upper bound
  if (Number.isFinite(refined.low) && Number.isFinite(refined.high) && refined.low >= 0 && refined.high < Infinity) {
    next.taint = taintDomain.sanitize(next.taint, varName);
    next.paramDeps.delete(varName);
  } else if (op === "==" && Number.isFinite(boundIv.low) && Number.isFinite(boundIv.high)) {
    next.taint = taintDomain.sanitize(next.taint, varName);
    next.paramDeps.delete(varName);
  }

  return next;
}

function handleCallExpr(
  callee: string,
  args: readonly CExpr[],
  state: TaintBufferState,
  ctx: AnalysisCtx,
  line: number,
  col: number,
): TaintBufferState {
  const fn = callee.toLowerCase();
  let next = state;

  // Nested calls inside arguments
  for (const a of args) {
    if (a.kind === "call") {
      next = handleCallExpr(a.callee, a.args, next, ctx, a.line ?? line, a.col ?? col);
    }
  }

  // 1. Taint sources mutating output buffers/pointers
  if (fn === "fgets" || fn === "gets") {
    const bufVar = extractVarName(args[0]);
    if (bufVar) {
      next = cloneState(next);
      next.taint = taintDomain.taint(next.taint, bufVar, fn);
    }
  } else if (fn === "recv" || fn === "read") {
    const bufVar = extractVarName(args[1]);
    if (bufVar) {
      next = cloneState(next);
      next.taint = taintDomain.taint(next.taint, bufVar, fn);
    }
  } else if (fn === "scanf" || fn === "fscanf" || fn === "sscanf") {
    const firstVarArgIdx = fn === "scanf" ? 1 : 2;
    for (let i = firstVarArgIdx; i < args.length; i++) {
      const targetVar = extractVarName(args[i]);
      if (targetVar) {
        next = cloneState(next);
        next.taint = taintDomain.taint(next.taint, targetVar, fn);
      }
    }
  }

  // 2. Format string sink check (`C_VERIFY_TAINT_FORMAT`)
  if (Object.prototype.hasOwnProperty.call(FORMAT_SINKS, fn)) {
    const fmtIdx = FORMAT_SINKS[fn]!;
    const fmtArg = args[fmtIdx];
    if (fmtArg && !isStringLiteral(fmtArg)) {
      if (ctx.summaryAcc) {
        for (const pIdx of evalParamDeps(fmtArg, next, ctx)) {
          ctx.summaryAcc.paramToFormatSink.add(pIdx);
        }
      }
      const tv = evalTaint(fmtArg, next, ctx);
      if (tv.isTainted()) {
        emitDiag(
          ctx,
          "C_VERIFY_TAINT_FORMAT",
          "error",
          `Tainted format string from [${[...tv.sources].join(", ")}] passed to '${callee}()'.`,
          line,
          col,
        );
      }
    }
    if (fn === "sprintf" || fn === "snprintf") {
      const dstVar = extractVarName(args[0]);
      if (dstVar) {
        const argTaint = taintDomain.propagate(args.slice(1).map((a) => evalTaint(a, next, ctx)));
        if (argTaint.isTainted()) {
          next = cloneState(next);
          next.taint = next.taint.set(dstVar, argTaint);
        }
        const mergedDeps = new Set<number>();
        for (const a of args.slice(1)) {
          for (const pIdx of evalParamDeps(a, next, ctx)) mergedDeps.add(pIdx);
        }
        if (mergedDeps.size > 0) {
          next = cloneState(next);
          next.paramDeps.set(dstVar, mergedDeps);
        }
      }
    }
  }

  // 3. Tainted allocation/copy size sink check (`C_VERIFY_TAINT_SIZE`)
  if (Object.prototype.hasOwnProperty.call(SIZE_SINKS, fn)) {
    for (const idx of SIZE_SINKS[fn]!) {
      const szArg = args[idx];
      if (!szArg) continue;
      if (ctx.summaryAcc) {
        for (const pIdx of evalParamDeps(szArg, next, ctx)) {
          ctx.summaryAcc.paramToSizeSink.add(pIdx);
        }
      }
      const tv = evalTaint(szArg, next, ctx);
      if (tv.isTainted()) {
        emitDiag(
          ctx,
          "C_VERIFY_TAINT_SIZE",
          "error",
          `Tainted, unvalidated size from [${[...tv.sources].join(", ")}] passed to '${callee}()'.`,
          line,
          col,
        );
      }
    }
  }

  // 3b. Interprocedural user-function sink propagation
  const calleeSummary = ctx.summaries?.get(callee);
  if (calleeSummary) {
    for (const pIdx of calleeSummary.paramToFormatSink) {
      const fmtArg = args[pIdx];
      if (!fmtArg || isStringLiteral(fmtArg)) continue;
      if (ctx.summaryAcc) {
        for (const callerPIdx of evalParamDeps(fmtArg, next, ctx)) {
          ctx.summaryAcc.paramToFormatSink.add(callerPIdx);
        }
      }
      const tv = evalTaint(fmtArg, next, ctx);
      if (tv.isTainted()) {
        emitDiag(
          ctx,
          "C_VERIFY_TAINT_FORMAT",
          "error",
          `Tainted format string from [${[...tv.sources].join(", ")}] passed to '${callee}()' (flows into format sink).`,
          line,
          col,
        );
      }
    }
    for (const pIdx of calleeSummary.paramToSizeSink) {
      const szArg = args[pIdx];
      if (!szArg) continue;
      if (ctx.summaryAcc) {
        for (const callerPIdx of evalParamDeps(szArg, next, ctx)) {
          ctx.summaryAcc.paramToSizeSink.add(callerPIdx);
        }
      }
      const tv = evalTaint(szArg, next, ctx);
      if (tv.isTainted()) {
        emitDiag(
          ctx,
          "C_VERIFY_TAINT_SIZE",
          "error",
          `Tainted, unvalidated size from [${[...tv.sources].join(", ")}] passed to '${callee}()' (flows into size sink).`,
          line,
          col,
        );
      }
    }
  }

  // 4. Symbolic buffer overflow, overlap, and NUL-termination checks
  if (fn === "memcpy" || fn === "memmove") {
    const dstArg = args[0];
    const srcArg = args[1];
    const lenArg = args[2];
    const dstRef = resolveBufferSlice(dstArg, next);
    const srcRef = resolveBufferSlice(srcArg, next);
    const lenIv = evalInterval(lenArg, next);

    if (dstRef) {
      const dstCap = next.bufferSizes.get(dstRef.base);
      if (dstCap && Number.isFinite(dstCap.low)) {
        const remCap = dstCap.low - Math.max(0, dstRef.offset.low);
        if (Number.isFinite(lenIv.high) && lenIv.high > remCap) {
          emitDiag(
            ctx,
            "C_VERIFY_BUFFER_OVERFLOW",
            "error",
            `Symbolic '${callee}()' write of up to ${lenIv.high} byte(s) exceeds destination '${dstRef.base}' capacity (${remCap} byte(s) available).`,
            line,
            col,
          );
        }
      }
    }

    if (fn === "memcpy" && dstRef && srcRef && dstRef.base === srcRef.base) {
      if (!(lenIv.isConstant() && lenIv.low === 0)) {
        const copyLen = Number.isFinite(lenIv.high) ? lenIv.high : Infinity;
        const dLo = dstRef.offset.low;
        const dHi = Number.isFinite(copyLen) ? dstRef.offset.high + Math.max(0, copyLen - 1) : Infinity;
        const sLo = srcRef.offset.low;
        const sHi = Number.isFinite(copyLen) ? srcRef.offset.high + Math.max(0, copyLen - 1) : Infinity;
        const disjoint = dHi < sLo || sHi < dLo;
        if (!disjoint) {
          emitDiag(
            ctx,
            "C_VERIFY_MEMCPY_OVERLAP",
            "error",
            `Undefined behavior in 'memcpy()': destination and source overlap on buffer '${dstRef.base}'.`,
            line,
            col,
          );
        }
      }
    }

    if (dstRef) {
      const srcTaint = evalTaint(srcArg, next, ctx);
      if (srcTaint.isTainted()) {
        next = cloneState(next);
        next.taint = next.taint.set(dstRef.base, srcTaint);
      }
      const srcDeps = evalParamDeps(srcArg, next, ctx);
      if (srcDeps.size > 0) {
        next = cloneState(next);
        next.paramDeps.set(dstRef.base, srcDeps);
      }
    }
  } else if (fn === "strncpy") {
    const dstArg = args[0];
    const srcArg = args[1];
    const nArg = args[2];
    const dstRef = resolveBufferSlice(dstArg, next);
    const nIv = evalInterval(nArg, next);

    if (dstRef) {
      const dstCap = next.bufferSizes.get(dstRef.base);
      if (dstCap && Number.isFinite(dstCap.low)) {
        const remCap = dstCap.low - Math.max(0, dstRef.offset.low);
        if (Number.isFinite(nIv.high) && nIv.high > remCap) {
          emitDiag(
            ctx,
            "C_VERIFY_BUFFER_OVERFLOW",
            "error",
            `Symbolic 'strncpy()' write of up to ${nIv.high} byte(s) exceeds destination '${dstRef.base}' capacity (${remCap} byte(s) available).`,
            line,
            col,
          );
        }
      }

      // Check NUL termination guarantee: only guaranteed if src is literal shorter than n.low
      const srcLiteralShort =
        srcArg?.kind === "string" && Number.isFinite(nIv.low) && srcArg.value.length + 1 <= nIv.low;
      if (!srcLiteralShort) {
        next = cloneState(next);
        next.unterminated.set(dstRef.base, { bufName: dstRef.base, line, col });
      }
    }
  } else if (fn === "snprintf") {
    const dstArg = args[0];
    const nArg = args[1];
    const dstRef = resolveBufferSlice(dstArg, next);
    const nIv = evalInterval(nArg, next);
    if (dstRef) {
      const dstCap = next.bufferSizes.get(dstRef.base);
      if (dstCap && Number.isFinite(dstCap.low)) {
        const remCap = dstCap.low - Math.max(0, dstRef.offset.low);
        if (Number.isFinite(nIv.high) && nIv.high > remCap) {
          emitDiag(
            ctx,
            "C_VERIFY_BUFFER_OVERFLOW",
            "error",
            `Symbolic 'snprintf()' bound ${nIv.high} exceeds destination '${dstRef.base}' capacity (${remCap} byte(s) available).`,
            line,
            col,
          );
        }
      }
      if (next.unterminated.has(dstRef.base)) {
        next = cloneState(next);
        next.unterminated.delete(dstRef.base);
      }
    }
  } else if (fn === "strcpy") {
    const dstArg = args[0];
    const srcArg = args[1];
    const dstRef = resolveBufferSlice(dstArg, next);
    if (dstRef) {
      const dstCap = next.bufferSizes.get(dstRef.base);
      let srcBytes = NumericalInterval.TOP;
      if (srcArg?.kind === "string") {
        srcBytes = NumericalInterval.const(srcArg.value.length + 1);
      } else {
        const srcVar = extractVarName(srcArg);
        if (srcVar && next.stringLengths.has(srcVar)) {
          const sl = next.stringLengths.get(srcVar)!;
          srcBytes = new NumericalInterval(sl.low + 1, sl.high + 1);
        }
      }
      if (dstCap && Number.isFinite(dstCap.low) && Number.isFinite(srcBytes.high)) {
        const remCap = dstCap.low - Math.max(0, dstRef.offset.low);
        if (srcBytes.high > remCap) {
          emitDiag(
            ctx,
            "C_VERIFY_BUFFER_OVERFLOW",
            "error",
            `'strcpy()' writes ${srcBytes.high} byte(s) into '${dstRef.base}' of capacity ${remCap} byte(s).`,
            line,
            col,
          );
        }
      }
      const srcTaint = evalTaint(srcArg, next, ctx);
      if (srcTaint.isTainted()) {
        next = cloneState(next);
        next.taint = next.taint.set(dstRef.base, srcTaint);
      }
      const srcDeps = evalParamDeps(srcArg, next, ctx);
      if (srcDeps.size > 0) {
        next = cloneState(next);
        next.paramDeps.set(dstRef.base, srcDeps);
      }
    }
  } else if (fn === "memset") {
    const dstRef = resolveBufferSlice(args[0], next);
    const valIv = evalInterval(args[1], next);
    if (dstRef && valIv.isDefiniteZero() && next.unterminated.has(dstRef.base)) {
      next = cloneState(next);
      next.unterminated.delete(dstRef.base);
    }
  }

  return next;
}

function scanExprCalls(
  expr: CExpr | undefined,
  state: TaintBufferState,
  ctx: AnalysisCtx,
  line: number,
  col: number,
): TaintBufferState {
  if (!expr) return state;
  let next = state;
  switch (expr.kind) {
    case "call":
      next = handleCallExpr(expr.callee, expr.args, next, ctx, expr.line ?? line, expr.col ?? col);
      break;
    case "binary":
      next = scanExprCalls(expr.left, next, ctx, line, col);
      next = scanExprCalls(expr.right, next, ctx, line, col);
      break;
    case "unary":
    case "cast":
    case "deref":
      next = scanExprCalls(expr.expr, next, ctx, line, col);
      break;
    case "ternary":
      next = scanExprCalls(expr.cond, next, ctx, line, col);
      next = scanExprCalls(expr.thenExpr, next, ctx, line, col);
      next = scanExprCalls(expr.elseExpr, next, ctx, line, col);
      break;
    default:
      break;
  }
  return next;
}

function flushUnterminated(state: TaintBufferState, ctx: AnalysisCtx): void {
  for (const rec of state.unterminated.values()) {
    emitDiag(
      ctx,
      "C_VERIFY_NUL_TERMINATION",
      "warning",
      `'strncpy()' into '${rec.bufName}' may leave buffer without NUL terminator (missing '${rec.bufName}[n - 1] = \\'\\0\\'').`,
      rec.line,
      rec.col,
    );
  }
}

interface ExecOut {
  state: TaintBufferState;
  terminated: boolean;
}

function execStmtList(stmts: readonly CStmt[], initState: TaintBufferState, ctx: AnalysisCtx): ExecOut {
  let state = initState;
  for (const s of stmts) {
    if (state.isBottom) return { state, terminated: true };
    const res = execStmt(s, state, ctx);
    state = res.state;
    if (res.terminated) return { state, terminated: true };
  }
  return { state, terminated: false };
}

function execStmt(stmt: CStmt, state: TaintBufferState, ctx: AnalysisCtx): ExecOut {
  const line = stmt.line ?? 1;
  const col = stmt.col ?? 1;

  switch (stmt.kind) {
    case "block":
      return execStmtList(stmt.body, state, ctx);

    case "decl": {
      let next = scanExprCalls(stmt.init, state, ctx, line, col);
      next = cloneState(next);
      if (isUnsignedType(stmt.varType)) {
        next.unsignedVars.add(stmt.name);
      }

      if (stmt.arraySize !== undefined) {
        next.bufferSizes.set(stmt.name, NumericalInterval.const(stmt.arraySize));
      } else if (stmt.init?.kind === "call") {
        const fn = stmt.init.callee.toLowerCase();
        if (fn === "malloc" || fn === "alloca") {
          const sz = evalInterval(stmt.init.args[0], next);
          if (!sz.isBottom() && Number.isFinite(sz.low)) {
            next.bufferSizes.set(stmt.name, sz);
          }
        } else if (fn === "calloc") {
          const cnt = evalInterval(stmt.init.args[0], next);
          const elem = evalInterval(stmt.init.args[1], next);
          const prod = new NumericalInterval(cnt.low * elem.low, cnt.high * elem.high);
          if (!prod.isBottom() && Number.isFinite(prod.low)) {
            next.bufferSizes.set(stmt.name, prod);
          }
        }
      } else if (stmt.isPointer && stmt.init) {
        const slice = resolveBufferSlice(stmt.init, next);
        if (slice) {
          next.aliases.set(stmt.name, slice);
        }
      }

      if (stmt.init) {
        const initTaint = evalTaint(stmt.init, next, ctx);
        next.taint = next.taint.set(stmt.name, initTaint);
        const initDeps = evalParamDeps(stmt.init, next, ctx);
        if (initDeps.size > 0) next.paramDeps.set(stmt.name, initDeps);
        else next.paramDeps.delete(stmt.name);
        const initIv = evalInterval(stmt.init, next);
        next.intervals.set(stmt.name, initIv);
        if (stmt.init.kind === "string") {
          next.stringLengths.set(stmt.name, NumericalInterval.const(stmt.init.value.length));
          if (stmt.arraySize === undefined) {
            next.bufferSizes.set(stmt.name, NumericalInterval.const(stmt.init.value.length + 1));
          }
        }
      } else if (isUnsignedType(stmt.varType)) {
        next.intervals.set(stmt.name, new NumericalInterval(0, Infinity));
      }
      return { state: next, terminated: false };
    }

    case "assign": {
      let next = scanExprCalls(stmt.expr, state, ctx, line, col);
      next = cloneState(next);

      if (stmt.target.type === "var") {
        const rhsTaint = evalTaint(stmt.expr, next, ctx);
        const rhsDeps = evalParamDeps(stmt.expr, next, ctx);
        const rhsIv = evalInterval(stmt.expr, next);
        next.taint = next.taint.set(stmt.target.name, rhsTaint);
        if (rhsDeps.size > 0) next.paramDeps.set(stmt.target.name, rhsDeps);
        else next.paramDeps.delete(stmt.target.name);
        if (stmt.op === "=") {
          next.intervals.set(stmt.target.name, rhsIv);
          const slice = resolveBufferSlice(stmt.expr, next);
          if (slice) next.aliases.set(stmt.target.name, slice);
        } else {
          const prevIv = next.intervals.get(stmt.target.name) ?? NumericalInterval.TOP;
          if (stmt.op === "+=")
            next.intervals.set(
              stmt.target.name,
              new NumericalInterval(prevIv.low + rhsIv.low, prevIv.high + rhsIv.high),
            );
          else if (stmt.op === "-=")
            next.intervals.set(
              stmt.target.name,
              new NumericalInterval(prevIv.low - rhsIv.high, prevIv.high - rhsIv.low),
            );
          else next.intervals.set(stmt.target.name, NumericalInterval.TOP);
        }
        if (stmt.expr.kind === "call") {
          const fn = stmt.expr.callee.toLowerCase();
          if (fn === "malloc" || fn === "alloca") {
            const sz = evalInterval(stmt.expr.args[0], next);
            if (!sz.isBottom() && Number.isFinite(sz.low)) {
              next.bufferSizes.set(stmt.target.name, sz);
            }
          }
        }
      } else if (stmt.target.type === "subscript") {
        const rhsVal = evalInterval(stmt.expr, next);
        if (rhsVal.isDefiniteZero() && next.unterminated.has(stmt.target.arrayName)) {
          next.unterminated.delete(stmt.target.arrayName);
        }
        const rhsTaint = evalTaint(stmt.expr, next, ctx);
        if (rhsTaint.isTainted()) {
          next.taint = next.taint.set(stmt.target.arrayName, next.taint.get(stmt.target.arrayName).join(rhsTaint));
        }
        const rhsDeps = evalParamDeps(stmt.expr, next, ctx);
        if (rhsDeps.size > 0) {
          const prevDeps = next.paramDeps.get(stmt.target.arrayName) ?? new Set<number>();
          for (const d of rhsDeps) prevDeps.add(d);
          next.paramDeps.set(stmt.target.arrayName, prevDeps);
        }
      } else if (stmt.target.type === "derefExpr") {
        const rhsVal = evalInterval(stmt.expr, next);
        const baseRef = resolveBufferSlice(stmt.target.expr, next);
        if (baseRef && rhsVal.isDefiniteZero() && next.unterminated.has(baseRef.base)) {
          next.unterminated.delete(baseRef.base);
        }
      }
      return { state: next, terminated: false };
    }

    case "call": {
      const next = handleCallExpr(stmt.callee, stmt.args, state, ctx, line, col);
      return { state: next, terminated: false };
    }

    case "expr": {
      const next = scanExprCalls(stmt.expr, state, ctx, line, col);
      return { state: next, terminated: false };
    }

    case "if": {
      const base = scanExprCalls(stmt.condition, state, ctx, line, col);
      const thenInit = refineByCondition(base, stmt.condition, true);
      const elseInit = refineByCondition(base, stmt.condition, false);

      const thenRes = !thenInit.isBottom
        ? execStmtList(stmt.thenBody, thenInit, ctx)
        : { state: thenInit, terminated: true };
      const elseRes = stmt.elseBody
        ? !elseInit.isBottom
          ? execStmtList(stmt.elseBody, elseInit, ctx)
          : { state: elseInit, terminated: true }
        : { state: elseInit, terminated: elseInit.isBottom };

      if (thenRes.terminated && elseRes.terminated) {
        return { state: { ...base, isBottom: true }, terminated: true };
      }
      if (thenRes.terminated) return { state: elseRes.state, terminated: false };
      if (elseRes.terminated) return { state: thenRes.state, terminated: false };
      return { state: joinStates(thenRes.state, elseRes.state), terminated: false };
    }

    case "while": {
      let cur = state;
      for (let i = 0; i < ctx.maxIterations; i++) {
        const bodyInit = refineByCondition(cur, stmt.condition, true);
        if (bodyInit.isBottom) break;
        const bodyRes = execStmtList(stmt.body, bodyInit, ctx);
        const joined = joinStates(cur, bodyRes.state);
        if (taintDomain.equals(cur.taint, joined.taint)) {
          cur = joined;
          break;
        }
        cur = joined;
      }
      const exitState = refineByCondition(cur, stmt.condition, false);
      return { state: exitState.isBottom ? cur : exitState, terminated: false };
    }

    case "for": {
      let cur = stmt.init ? execStmt(stmt.init, state, ctx).state : state;
      for (let i = 0; i < ctx.maxIterations; i++) {
        const bodyInit = stmt.condition ? refineByCondition(cur, stmt.condition, true) : cur;
        if (bodyInit.isBottom) break;
        let bodyRes = execStmtList(stmt.body, bodyInit, ctx);
        if (!bodyRes.terminated && stmt.step) {
          bodyRes = execStmt(stmt.step, bodyRes.state, ctx);
        }
        const joined = joinStates(cur, bodyRes.state);
        if (taintDomain.equals(cur.taint, joined.taint)) {
          cur = joined;
          break;
        }
        cur = joined;
      }
      const exitState = stmt.condition ? refineByCondition(cur, stmt.condition, false) : cur;
      return { state: exitState.isBottom ? cur : exitState, terminated: false };
    }

    case "return": {
      const next = scanExprCalls(stmt.expr, state, ctx, line, col);
      if (ctx.summaryAcc && stmt.expr) {
        ctx.summaryAcc.sawReturn = true;
        const retTaint = evalTaint(stmt.expr, next, ctx);
        if (retTaint.isTainted()) {
          ctx.summaryAcc.returnsTainted = true;
          for (const src of retTaint.sources) ctx.summaryAcc.taintSources.add(src);
        }
        for (const pIdx of evalParamDeps(stmt.expr, next, ctx)) {
          ctx.summaryAcc.paramToReturn.add(pIdx);
        }
        if (isNullExprLike(stmt.expr, ctx)) {
          ctx.summaryAcc.mayReturnNull = true;
        }
      }
      flushUnterminated(next, ctx);
      return { state: next, terminated: true };
    }

    default:
      return { state, terminated: false };
  }
}

function analyzeFunction(
  stmts: readonly CStmt[],
  funcName: string | undefined,
  params: readonly { type: string; name: string; isPointer?: boolean | undefined }[],
  options: CTaintBufferOptions,
  summaries?: ReadonlyMap<string, CTaintFunctionSummary>,
  collectingSummary = false,
): { diagnostics: CTaintBufferDiagnostic[]; summary?: CTaintFunctionSummary } {
  const summaryAcc: SummaryAccumulator | undefined = collectingSummary
    ? {
        returnsTainted: false,
        taintSources: new Set<string>(),
        paramToReturn: new Set<number>(),
        paramToFormatSink: new Set<number>(),
        paramToSizeSink: new Set<number>(),
        sawReturn: false,
        mayReturnNull: false,
      }
    : undefined;

  const ctx: AnalysisCtx = {
    diagnostics: [],
    emittedKeys: new Set(),
    functionName: funcName,
    maxIterations: options.maxIterations ?? 8,
    summaries,
    collectingSummary,
    summaryAcc,
  };

  let taint = TaintEnv.empty();
  const paramDeps = new Map<string, Set<number>>();
  const intervals = new Map<string, NumericalInterval>();
  const bufferSizes = new Map<string, NumericalInterval>();
  const unsignedVars = new Set<string>();

  if (options.arraySizes) {
    for (const [k, v] of Object.entries(options.arraySizes)) {
      bufferSizes.set(k, NumericalInterval.const(v));
    }
  }

  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    if (isUnsignedType(p.type)) {
      unsignedVars.add(p.name);
      intervals.set(p.name, new NumericalInterval(0, Infinity));
    }
    if (p.name === "argv" || p.name === "envp") {
      taint = taintDomain.taint(taint, p.name, p.name);
    }
    if (collectingSummary) {
      paramDeps.set(p.name, new Set([i]));
    }
  }

  const initState: TaintBufferState = {
    taint,
    paramDeps,
    intervals,
    bufferSizes,
    aliases: new Map(),
    stringLengths: new Map(),
    unsignedVars,
    unterminated: new Map(),
    isBottom: false,
  };

  const res = execStmtList(stmts, initState, ctx);
  if (!res.terminated) {
    flushUnterminated(res.state, ctx);
  }

  const summary: CTaintFunctionSummary | undefined =
    summaryAcc && funcName
      ? {
          name: funcName,
          returnsTainted: summaryAcc.returnsTainted,
          taintSources: Array.from(summaryAcc.taintSources).sort(),
          paramToReturn: summaryAcc.paramToReturn,
          paramToFormatSink: summaryAcc.paramToFormatSink,
          paramToSizeSink: summaryAcc.paramToSizeSink,
          returnsNonNull: summaryAcc.sawReturn && !summaryAcc.mayReturnNull,
        }
      : undefined;

  return { diagnostics: ctx.diagnostics, ...(summary ? { summary } : {}) };
}

function taintSummariesEqual(a: CTaintFunctionSummary | undefined, b: CTaintFunctionSummary): boolean {
  if (!a) return false;
  if (
    a.returnsTainted !== b.returnsTainted ||
    a.returnsNonNull !== b.returnsNonNull ||
    a.taintSources.length !== b.taintSources.length ||
    a.paramToReturn.size !== b.paramToReturn.size ||
    a.paramToFormatSink.size !== b.paramToFormatSink.size ||
    a.paramToSizeSink.size !== b.paramToSizeSink.size
  ) {
    return false;
  }
  for (let i = 0; i < a.taintSources.length; i++) {
    if (a.taintSources[i] !== b.taintSources[i]) return false;
  }
  for (const p of a.paramToReturn) if (!b.paramToReturn.has(p)) return false;
  for (const p of a.paramToFormatSink) if (!b.paramToFormatSink.has(p)) return false;
  for (const p of a.paramToSizeSink) if (!b.paramToSizeSink.has(p)) return false;
  return true;
}

/**
 * Verifies taint propagation and symbolic buffer safety in C source/AST
 * using `@modelscript/formal`'s `TaintDomain` and `NumericalInterval`.
 */
export function verifyCTaintAndBuffers(
  sourceOrStmts: string | CStmt[],
  options: CTaintBufferOptions = {},
): CTaintBufferResult {
  const stmts =
    typeof sourceOrStmts === "string" ? parseCScript(blankPreprocessorDirectives(sourceOrStmts)) : sourceOrStmts;

  const funcs: Extract<CStmt, { kind: "func" }>[] = [];
  const topStmts: CStmt[] = [];

  for (const s of stmts) {
    if (s.kind === "func") funcs.push(s);
    else topStmts.push(s);
  }

  const summaries = new Map<string, CTaintFunctionSummary>(options.externalSummaries ?? []);
  if (options.summaries) {
    for (const [k, v] of options.summaries) {
      summaries.set(k, v);
    }
  }
  if (funcs.length > 0) {
    const maxSummaryIters = funcs.length + 2;
    for (let iter = 0; iter < maxSummaryIters; iter++) {
      let changed = false;
      for (const fn of funcs) {
        const { summary } = analyzeFunction(fn.body, fn.name, fn.params, options, summaries, true);
        if (summary && !taintSummariesEqual(summaries.get(fn.name), summary)) {
          summaries.set(fn.name, summary);
          changed = true;
        }
      }
      if (!changed) break;
    }
  }

  const diagnostics: CTaintBufferDiagnostic[] = [];
  if (funcs.length > 0) {
    for (const fn of funcs) {
      diagnostics.push(...analyzeFunction(fn.body, fn.name, fn.params, options, summaries, false).diagnostics);
    }
  } else if (topStmts.length > 0) {
    diagnostics.push(...analyzeFunction(topStmts, undefined, [], options, summaries, false).diagnostics);
  }

  return {
    verified: diagnostics.length === 0,
    diagnostics,
    summaries,
  };
}
