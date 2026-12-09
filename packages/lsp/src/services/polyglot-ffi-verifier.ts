// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module services/polyglot-ffi-verifier
 *
 * Workspace-wide cross-language FFI contract verification service for `@modelscript/lsp`.
 *
 * Pipeline:
 *   1. Indexes `.c` files via `@modelscript/c`'s `verifyCRoutine` into a shared
 *      `FunctionSummaryRegistry` (with `indexBase: 0`, `language: "c"`), enriching
 *      summaries with array parameter sizes, explicit `requires` bounds, and math
 *      domain preconditions (`sqrt`, `log`, `log10`).
 *   2. Extracts Fortran subroutine/function summaries (`indexBase: 1`, `language: "fortran"`)
 *      from `.f90`/`.f`/`.f95`/`.for` files, including declared array dimensions,
 *      `! requires` bounds, and intrinsic math domain preconditions.
 *   3. Runs `@modelscript/modelica`'s `verifyModelicaEquationDomains(source, { externalSummaries })`
 *      on `.mo` files containing `external "C"` / `external "Fortran"` declarations and
 *      emits structured LSP-compatible diagnostics with `source: "polyglot-ffi"`.
 */

import { type CVerificationOptions, verifyCRoutine } from "@modelscript/c";
import {
  type FfiBoundaryViolation,
  type FunctionSummary,
  FunctionSummaryRegistry,
  type ParamContract,
} from "@modelscript/formal";
import { verifyModelicaEquationDomains } from "@modelscript/modelica";
import { NumericalInterval } from "@modelscript/runtime";

import { inferPolyglotFfiLanguage, type PolyglotFfiLanguage } from "./polyglot-ffi-lang.js";

export { inferPolyglotFfiLanguage };
export type { PolyglotFfiLanguage };

export interface PolyglotWorkspaceFile {
  readonly uri: string;
  readonly source: string;
  readonly language: PolyglotFfiLanguage;
}

export interface PolyglotFfiDiagnostic {
  readonly uri: string;
  readonly line: number;
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly source: "polyglot-ffi";
  readonly ffiCode?: FfiBoundaryViolation["code"] | undefined;
}

const EXTERNAL_DECL_RE = /\bexternal\s+"(?:C|Fortran(?:\s+77)?)"/i;
const NUM_RE_SRC = "-?[0-9]+(?:\\.[0-9]+)?(?:[eEdD][+-]?[0-9]+)?";

function parseNumericLiteral(raw: string): number {
  return parseFloat(raw.replace(/[dD]/g, "e"));
}

function intersectIntervals(a: NumericalInterval | undefined, b: NumericalInterval): NumericalInterval {
  if (!a) return b;
  return new NumericalInterval(Math.max(a.low, b.low), Math.min(a.high, b.high));
}

/**
 * Extract parameter interval preconditions from `requires ...` contract clauses
 * in C (`/*@ requires ... *\/`, `// requires ...`) or Fortran (`! requires ...`) comments.
 */
function parseRequiresIntervals(
  commentLines: readonly string[],
  caseInsensitive: boolean,
): Map<string, NumericalInterval> {
  const result = new Map<string, NumericalInterval>();

  const applyBound = (rawName: string, low: number, high: number): void => {
    const key = caseInsensitive ? rawName.toLowerCase() : rawName;
    result.set(key, intersectIntervals(result.get(key), new NumericalInterval(low, high)));
  };

  for (const raw of commentLines) {
    const reqMatch = /\brequires\b\s+(.+)/i.exec(raw);
    if (!reqMatch) continue;
    const clause = reqMatch[1]!.replace(/\*\/.*$/, "").replace(/;.*$/, "");

    // Pattern 1: ident op num (e.g. `T >= 200`, `x <= 100.0`, `x > 0`)
    const lhsRe = new RegExp(`\\b([A-Za-z_][A-Za-z0-9_]*)\\s*(>=|<=|>|<)\\s*(${NUM_RE_SRC})`, "g");
    for (const m of clause.matchAll(lhsRe)) {
      const name = m[1]!;
      const op = m[2]!;
      const val = parseNumericLiteral(m[3]!);
      if (op === ">=") applyBound(name, val, Infinity);
      else if (op === ">") applyBound(name, val === 0 ? 1e-15 : val + 1e-15, Infinity);
      else if (op === "<=") applyBound(name, -Infinity, val);
      else if (op === "<") applyBound(name, -Infinity, val === 0 ? -1e-15 : val - 1e-15);
    }

    // Pattern 2: num op ident (e.g. `200 <= T`, `0 < x`)
    const rhsRe = new RegExp(`(${NUM_RE_SRC})\\s*(>=|<=|>|<)\\s*([A-Za-z_][A-Za-z0-9_]*)\\b`, "g");
    for (const m of clause.matchAll(rhsRe)) {
      const val = parseNumericLiteral(m[1]!);
      const op = m[2]!;
      const name = m[3]!;
      if (op === "<=") applyBound(name, val, Infinity);
      else if (op === "<") applyBound(name, val === 0 ? 1e-15 : val + 1e-15, Infinity);
      else if (op === ">=") applyBound(name, -Infinity, val);
      else if (op === ">") applyBound(name, -Infinity, val === 0 ? -1e-15 : val - 1e-15);
    }
  }

  return result;
}

/**
 * Infer domain preconditions on parameters passed directly to `sqrt`, `log`, or `log10`.
 */
function inferMathDomainPreconditions(
  body: string,
  paramNames: readonly string[],
  caseInsensitive: boolean,
): Map<string, NumericalInterval> {
  const result = new Map<string, NumericalInterval>();
  const flags = caseInsensitive ? "gi" : "g";

  for (const param of paramNames) {
    const escaped = param.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const key = caseInsensitive ? param.toLowerCase() : param;
    if (new RegExp(`\\b(?:sqrt|dsqrt)\\s*\\(\\s*${escaped}\\s*\\)`, flags).test(body)) {
      result.set(key, intersectIntervals(result.get(key), NumericalInterval.NON_NEGATIVE));
    }
    if (new RegExp(`\\b(?:log|log10|dlog|dlog10)\\s*\\(\\s*${escaped}\\s*\\)`, flags).test(body)) {
      result.set(key, intersectIntervals(result.get(key), NumericalInterval.POSITIVE));
    }
  }

  return result;
}

/**
 * Parse a Fortran dimension specification like `10`, `1:10`, or `2, 5` into a minimum flat element count.
 */
function parseFortranDimSize(dimSpec: string): number | undefined {
  const parts = dimSpec
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return undefined;

  let total = 1;
  for (const part of parts) {
    const rangeMatch = /^(-?[0-9]+)\s*:\s*(-?[0-9]+)$/.exec(part);
    if (rangeMatch) {
      const lo = parseInt(rangeMatch[1]!, 10);
      const hi = parseInt(rangeMatch[2]!, 10);
      const extent = hi - lo + 1;
      if (extent <= 0) return undefined;
      total *= extent;
      continue;
    }
    const singleMatch = /^([0-9]+)$/.exec(part);
    if (singleMatch) {
      const extent = parseInt(singleMatch[1]!, 10);
      if (extent <= 0) return undefined;
      total *= extent;
      continue;
    }
    return undefined;
  }
  return total;
}

/**
 * Extract C function metadata (fixed-size array parameter bounds, `requires` comments,
 * and math domain preconditions) to enrich summaries populated by `verifyCRoutine`.
 */
function extractCFunctionEnrichments(source: string): Map<
  string,
  {
    readonly params: readonly {
      readonly name: string;
      readonly arraySize?: number | undefined;
      readonly isPointer: boolean;
    }[];
    readonly requiredIntervals: Map<string, NumericalInterval>;
  }
> {
  const enrichments = new Map<
    string,
    {
      readonly params: readonly {
        readonly name: string;
        readonly arraySize?: number | undefined;
        readonly isPointer: boolean;
      }[];
      readonly requiredIntervals: Map<string, NumericalInterval>;
    }
  >();

  const fnHeaderRe =
    /(?:^|\n)[ \t]*(?:(?:static|inline|extern|const)\s+)*(?:unsigned\s+|signed\s+|long\s+|short\s+)*(?:void|double|float|int|long|short|char|size_t)\s*\*?\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)\s*\{/g;

  for (const m of source.matchAll(fnHeaderRe)) {
    const headerStart = m.index ?? 0;
    const prefixLines = source.slice(0, headerStart).split(/\r?\n/);
    const leadingCommentLines: string[] = [];
    let inBlockComment = false;
    for (let li = prefixLines.length - 1; li >= 0; li--) {
      const line = prefixLines[li]!.trim();
      if (!line) {
        if (leadingCommentLines.length > 0 && !inBlockComment) break;
        continue;
      }
      if (inBlockComment) {
        leadingCommentLines.unshift(prefixLines[li]!);
        if (line.includes("/*")) inBlockComment = false;
        continue;
      }
      if (line.startsWith("//")) {
        leadingCommentLines.unshift(prefixLines[li]!);
        continue;
      }
      if (line.endsWith("*/")) {
        leadingCommentLines.unshift(prefixLines[li]!);
        if (!line.includes("/*")) inBlockComment = true;
        continue;
      }
      break;
    }
    const leadingComments = leadingCommentLines.join("\n");
    const fnName = m[1]!;
    const rawParams = m[2]!.trim();
    const bodyStart = headerStart + m[0].length;

    // Extract matching brace-delimited function body
    let depth = 1;
    let pos = bodyStart;
    while (pos < source.length && depth > 0) {
      const ch = source[pos];
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      pos++;
    }
    const body = source.slice(bodyStart, Math.max(bodyStart, pos - 1));

    const parsedParams: { name: string; arraySize?: number | undefined; isPointer: boolean }[] = [];
    if (rawParams && rawParams !== "void") {
      for (const rawParam of rawParams.split(",")) {
        const cleaned = rawParam.trim();
        if (!cleaned || cleaned === "...") continue;
        const arrMatch = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*([0-9]+)?\s*\]\s*$/.exec(cleaned);
        if (arrMatch) {
          parsedParams.push({
            name: arrMatch[1]!,
            arraySize: arrMatch[2] ? parseInt(arrMatch[2], 10) : undefined,
            isPointer: true,
          });
          continue;
        }
        const isPointer = cleaned.includes("*");
        const idMatch = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(cleaned);
        if (idMatch) {
          parsedParams.push({ name: idMatch[1]!, isPointer });
        }
      }
    }

    const commentLines = [
      ...leadingComments.split(/\r?\n/),
      ...body.split(/\r?\n/).filter((l) => l.includes("requires")),
    ];
    const reqIntervals = parseRequiresIntervals(commentLines, false);
    const bodyWithoutComments = body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    const mathIntervals = inferMathDomainPreconditions(
      bodyWithoutComments,
      parsedParams.map((p) => p.name),
      false,
    );
    for (const [k, iv] of mathIntervals) {
      reqIntervals.set(k, intersectIntervals(reqIntervals.get(k), iv));
    }

    enrichments.set(fnName, {
      params: parsedParams,
      requiredIntervals: reqIntervals,
    });
  }

  return enrichments;
}

/**
 * Extract Fortran `SUBROUTINE` and `FUNCTION` summaries (`language: "fortran"`, `indexBase: 1`).
 */
export function extractFortranSummaries(source: string): FunctionSummary[] {
  const lines = source.split(/\r?\n/);
  const summaries: FunctionSummary[] = [];

  const subHeaderRe =
    /^(?:(?:pure|elemental|recursive|impure)\s+)*subroutine\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?/i;
  const fnHeaderRe =
    /^(?:(?:pure|elemental|recursive|impure)\s+)*(?:(?:real|double\s+precision|integer|logical|character|complex)(?:\s*\([^)]*\)|\*\d+)?\s+)?function\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/i;
  const endUnitRe = /^end(?:\s+(?:subroutine|function)(?:\s+[A-Za-z_][A-Za-z0-9_]*)?)?$/i;

  let pendingComments: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const rawLine = lines[i]!;
    const trimmed = rawLine.trim();

    // Collect leading comments (free-form `!` or fixed-form `C`/`c`/`*` in column 1)
    if (trimmed.startsWith("!") || /^[Cc*]/.test(rawLine)) {
      pendingComments.push(trimmed);
      i++;
      continue;
    }

    if (!trimmed) {
      i++;
      continue;
    }

    const codeOnly = trimmed.replace(/!.*$/, "").trim();
    const headerMatch = subHeaderRe.exec(codeOnly) ?? fnHeaderRe.exec(codeOnly);
    if (!headerMatch) {
      pendingComments = [];
      i++;
      continue;
    }

    const unitName = headerMatch[1]!;
    const rawParamList = headerMatch[2] ?? "";
    const paramNames = rawParamList
      .split(",")
      .map((p) => p.trim())
      .filter((p) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(p));

    const bodyCommentLines: string[] = [...pendingComments];
    const bodyCodeLines: string[] = [];
    pendingComments = [];

    i++;
    while (i < lines.length) {
      const bRaw = lines[i]!;
      const bTrimmed = bRaw.trim();
      if (bTrimmed.startsWith("!") || /^[Cc*]/.test(bRaw)) {
        bodyCommentLines.push(bTrimmed);
        i++;
        continue;
      }
      const bangIdx = bTrimmed.indexOf("!");
      if (bangIdx >= 0) {
        bodyCommentLines.push(bTrimmed.slice(bangIdx));
      }
      const bCode = (bangIdx >= 0 ? bTrimmed.slice(0, bangIdx) : bTrimmed).trim();
      if (endUnitRe.test(bCode)) {
        i++;
        break;
      }
      if (bCode) {
        bodyCodeLines.push(bCode);
      }
      i++;
    }

    // Parse parameter array dimensions from Fortran type declarations
    const arraySizes = new Map<string, number>();
    const typeDeclRe =
      /^(?:real|double\s+precision|integer|logical|character|complex)(?:\s*\([^)]*\)|\*\d+)?(?:\s*,[^:]*)?(?:::|\s+)(.+)$/i;
    for (const stmt of bodyCodeLines) {
      const declMatch = typeDeclRe.exec(stmt);
      if (!declMatch) continue;

      const dimAttrMatch = /\bdimension\s*\(([^)]+)\)/i.exec(stmt);
      const sharedDimSize = dimAttrMatch ? parseFortranDimSize(dimAttrMatch[1]!) : undefined;

      const rhs = declMatch[1]!;
      // Split declarators while respecting parentheses (e.g. `a(10), b(2, 5)`)
      const declarators: string[] = [];
      let cur = "";
      let parenDepth = 0;
      for (const ch of rhs) {
        if (ch === "(") parenDepth++;
        else if (ch === ")") parenDepth--;
        if (ch === "," && parenDepth === 0) {
          declarators.push(cur.trim());
          cur = "";
        } else {
          cur += ch;
        }
      }
      if (cur.trim()) declarators.push(cur.trim());

      for (const decl of declarators) {
        const varWithDim = /^([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]+)\)/.exec(decl);
        if (varWithDim) {
          const size = parseFortranDimSize(varWithDim[2]!);
          if (size !== undefined) {
            arraySizes.set(varWithDim[1]!.toLowerCase(), size);
          }
          continue;
        }
        const varOnly = /^([A-Za-z_][A-Za-z0-9_]*)\b/.exec(decl);
        if (varOnly && sharedDimSize !== undefined) {
          arraySizes.set(varOnly[1]!.toLowerCase(), sharedDimSize);
        }
      }
    }

    const reqIntervals = parseRequiresIntervals(bodyCommentLines, true);
    const mathIntervals = inferMathDomainPreconditions(bodyCodeLines.join("\n"), paramNames, true);
    for (const [k, iv] of mathIntervals) {
      reqIntervals.set(k, intersectIntervals(reqIntervals.get(k), iv));
    }

    const params: ParamContract[] = paramNames.map((name, index) => {
      const lower = name.toLowerCase();
      const requiredInterval = reqIntervals.get(lower);
      const requiredMinArraySize = arraySizes.get(lower);
      return {
        name,
        index,
        ...(requiredInterval ? { requiredInterval } : {}),
        ...(requiredMinArraySize !== undefined ? { requiredMinArraySize } : {}),
      };
    });

    summaries.push({
      name: unitName,
      language: "fortran",
      indexBase: 1,
      params,
    });
  }

  return summaries;
}

/**
 * Infer polyglot FFI language from a file URI or path extension.
 */
// inferPolyglotFfiLanguage re-exported from ./polyglot-ffi-lang.js

function normalizeWorkspaceFiles(
  files: readonly PolyglotWorkspaceFile[] | ReadonlyMap<string, string>,
): PolyglotWorkspaceFile[] {
  if (Array.isArray(files)) {
    return [...files];
  }
  const normalized: PolyglotWorkspaceFile[] = [];
  for (const [uri, source] of files as ReadonlyMap<string, string>) {
    const language = inferPolyglotFfiLanguage(uri);
    if (language) {
      normalized.push({ uri, source, language });
    }
  }
  return normalized;
}

/**
 * Workspace-wide polyglot FFI contract verifier.
 *
 * Indexes C and Fortran source files into a shared `FunctionSummaryRegistry` and
 * verifies Modelica `external "C"` / `external "Fortran"` boundary contracts across
 * all workspace files.
 */
export class WorkspacePolyglotFfiVerifier {
  private readonly registry: FunctionSummaryRegistry;

  constructor(registry?: FunctionSummaryRegistry) {
    this.registry = registry ?? new FunctionSummaryRegistry();
  }

  /**
   * Access the underlying cross-language `FunctionSummaryRegistry`.
   */
  getRegistry(): FunctionSummaryRegistry {
    return this.registry;
  }

  /**
   * Manually register an external function summary.
   */
  registerSummary(summary: FunctionSummary): void {
    this.registry.register(summary);
  }

  /**
   * Index a C source file using `verifyCRoutine` and enrich its registered summaries
   * with array parameter sizes, `requires` interval contracts, and math domain preconditions.
   */
  indexCFile(source: string): FunctionSummary[] {
    const cOptions: CVerificationOptions & { summaries?: FunctionSummaryRegistry } = {
      summaries: this.registry,
    };
    const verifyRes = verifyCRoutine(source, cOptions) as {
      summaries?: FunctionSummaryRegistry | undefined;
    };
    if (verifyRes.summaries && verifyRes.summaries !== this.registry) {
      for (const s of verifyRes.summaries.all()) {
        this.registry.register(s);
      }
    }
    const enrichments = extractCFunctionEnrichments(source);
    const indexed: FunctionSummary[] = [];

    for (const [fnName, info] of enrichments) {
      const existing = this.registry.get(fnName);
      const baseParams: ParamContract[] =
        existing?.params ??
        info.params.map((p, index) => ({
          name: p.name,
          index,
          ...(p.isPointer ? { requiresNonNull: true } : {}),
        }));

      const enrichedParams: ParamContract[] = baseParams.map((param, idx) => {
        const meta = info.params[idx];
        const reqIv = info.requiredIntervals.get(param.name);
        const minArrSize = meta?.arraySize ?? param.requiredMinArraySize;
        const mergedInterval =
          reqIv && param.requiredInterval
            ? intersectIntervals(param.requiredInterval, reqIv)
            : (reqIv ?? param.requiredInterval);
        return {
          ...param,
          ...(mergedInterval ? { requiredInterval: mergedInterval } : {}),
          ...(minArrSize !== undefined ? { requiredMinArraySize: minArrSize } : {}),
        };
      });

      const summary: FunctionSummary = {
        name: fnName,
        language: "c",
        indexBase: 0,
        params: enrichedParams,
        ...(existing?.returnInterval ? { returnInterval: existing.returnInterval } : {}),
        ...(existing?.returnPtr ? { returnPtr: existing.returnPtr } : {}),
      };
      this.registry.register(summary);
      indexed.push(summary);
    }

    return indexed;
  }

  /**
   * Index a Fortran (`.f90`/`.f`) source file and register extracted subroutine/function
   * summaries (`language: "fortran"`, `indexBase: 1`).
   */
  indexFortranFile(source: string): FunctionSummary[] {
    const summaries = extractFortranSummaries(source);
    for (const summary of summaries) {
      this.registry.register(summary);
      const lowerName = summary.name.toLowerCase();
      if (lowerName !== summary.name) {
        this.registry.register({ ...summary, name: lowerName });
      }
    }
    return summaries;
  }

  /**
   * Index all C and Fortran files in a workspace file list or URI->source map.
   */
  indexWorkspace(files: readonly PolyglotWorkspaceFile[] | ReadonlyMap<string, string>): FunctionSummaryRegistry {
    const normalized = normalizeWorkspaceFiles(files);
    for (const file of normalized) {
      if (file.language === "c") {
        this.indexCFile(file.source);
      } else if (file.language === "fortran") {
        this.indexFortranFile(file.source);
      }
    }
    return this.registry;
  }

  /**
   * Verify a single Modelica file's `external "C"` / `external "Fortran"` declarations
   * against the currently indexed `FunctionSummaryRegistry`.
   */
  verifyModelicaFile(uri: string, source: string): PolyglotFfiDiagnostic[] {
    if (!EXTERNAL_DECL_RE.test(source)) {
      return [];
    }

    const report = verifyModelicaEquationDomains(source, {
      externalSummaries: this.registry,
    });

    const diagnostics: PolyglotFfiDiagnostic[] = [];
    let violationIdx = 0;

    for (const diag of report.diagnostics) {
      if (diag.code !== "MO_FFI_CONTRACT_VIOLATION") continue;
      const violation = report.ffiViolations[violationIdx++];
      diagnostics.push({
        uri,
        line: diag.line,
        code: diag.code,
        severity: diag.severity,
        message: diag.message,
        source: "polyglot-ffi",
        ...(violation ? { ffiCode: violation.code } : {}),
      });
    }

    return diagnostics;
  }

  /**
   * Index all C/Fortran files in the workspace and verify all Modelica files'
   * external FFI boundary contracts, returning LSP-compatible diagnostics.
   */
  verifyWorkspace(files: readonly PolyglotWorkspaceFile[] | ReadonlyMap<string, string>): PolyglotFfiDiagnostic[] {
    const normalized = normalizeWorkspaceFiles(files);
    this.indexWorkspace(normalized);

    const diagnostics: PolyglotFfiDiagnostic[] = [];
    for (const file of normalized) {
      if (file.language === "modelica") {
        diagnostics.push(...this.verifyModelicaFile(file.uri, file.source));
      }
    }
    return diagnostics;
  }
}
