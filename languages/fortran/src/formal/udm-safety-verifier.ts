// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/fortran — PSS/E & PSCAD User-Defined Model (UDM) Formal Safety Verifier
 * and Cross-Language Contract Exporter.
 *
 * Provides dedicated static verification for power-system & EMT Fortran UDMs:
 *   1. PSS/E (`CON`, `STATE`, `DSTATE`, `VAR`, `ICON` + `STRTIN` pointer bases + `MODE` init)
 *      and PSCAD (`STORF`, `STORI`, `STORL`, `STORD`, `STORC`, `NSTORF`, `NSTORI`, `NEXC`, `NCON`
 *      + `#STORAGE` + `TIMEZERO` / `FIRSTSTEP` init) pointer-offset & storage bounds checking
 *      powered by `ArraySegmentState`.
 *   2. Static-state re-entrancy hazard detection for multi-instance UDM calls:
 *      explicit `SAVE`, implicit `SAVE` (initialized local declarations), `DATA` statements,
 *      and shared mutable `COMMON` blocks.
 *   3. `REAL*4` vs `REAL*8` implicit precision loss & cancellation audit powered by
 *      `@modelscript/runtime`'s `FloatErrorDomain` / `FloatErrorEnv` / `FloatErrorValue`.
 *   4. `ExternalRoutineContract` and `RelationalFunctionSummary` synthesis for consumption by
 *      Modelica (`external "Fortran"`), PSCAD, and PSS/E digital-thread co-verification.
 */

import {
  ArraySegmentState,
  FloatErrorDomain,
  FloatErrorEnv,
  FloatErrorValue,
  ReducedProductState,
  synthesizeRelationalSummaryFromState,
  TvpiState,
  type ExternalRoutineContract,
  type ExternalRoutineInputBound,
  type ExternalRoutineOutputBound,
  type ExternalRoutineRelationalBound,
  type FloatTransferBound,
  type RelationalFunctionSummary,
  type RTECheckResult,
} from "@modelscript/formal";
import { NumericalInterval, ProofManifestGenerator } from "@modelscript/runtime";
import {
  parseFortranModule,
  parseFortranScript,
  type FortranExpr,
  type FortranStmt,
  type FortranUnitAst,
} from "../ast.js";
import { preprocessFortranSegment } from "../preprocessor.js";

export type UdmFramework = "psse" | "pscad" | "generic";

export interface PsseStorageCapacities {
  readonly con?: number | undefined;
  readonly state?: number | undefined;
  readonly var?: number | undefined;
  readonly icon?: number | undefined;
}

export interface PscadStorageCapacities {
  readonly storf?: number | undefined;
  readonly stori?: number | undefined;
  readonly nexc?: number | undefined;
  readonly ncon?: number | undefined;
}

export interface UdmVerificationOptions {
  /** Override UDM framework classification (`"auto"` detects from code). */
  readonly udmKind?: "auto" | UdmFramework | undefined;
  /** Optional custom bounds for scalar inputs / pointer offsets. */
  readonly inputBounds?: Record<string, [number, number]> | undefined;
  /** Optional PSS/E storage array budgets (`CON`, `STATE`, `VAR`, `ICON`). */
  readonly psseCapacities?: PsseStorageCapacities | undefined;
  /** Optional PSCAD storage array budgets (`STORF`, `STORI`, `NEXC`, `NCON`). */
  readonly pscadCapacities?: PscadStorageCapacities | undefined;
  /** Relative error threshold for flagging potential cancellation (default: 1e-4). */
  readonly precisionLossRelThreshold?: number | undefined;
  /** Flag non-PARAMETER initialized declarations even if never reassigned (default: false). */
  readonly strictReentrancy?: boolean | undefined;
  /** Starting RTE check instruction ID (default: 40000). */
  readonly startInstId?: number | undefined;
  /** Optional external interval / relational state from the main verifier. */
  readonly relationalState?: ReducedProductState | undefined;
}

export interface UdmStorageAccessFinding {
  readonly framework: "psse" | "pscad";
  readonly array: string;
  readonly baseVar: string | null;
  readonly offset: number | null;
  readonly budget: number | null;
  readonly mode: "read" | "write";
  readonly verdict: "proven_safe" | "potential_bug" | "definite_bug";
  readonly line: number;
  readonly description: string;
}

export interface UdmReentrancyHazard {
  readonly kind: "explicit_save" | "implicit_save" | "data_statement" | "common_block";
  readonly unitName: string;
  readonly symbol: string;
  readonly isMutated: boolean;
  readonly verdict: "potential_bug" | "definite_bug";
  readonly line: number;
  readonly description: string;
}

export interface FloatPrecisionAuditFinding {
  readonly kind:
    | "double_to_single_narrowing"
    | "single_literal_in_double_context"
    | "single_precision_accumulator"
    | "potential_cancellation";
  readonly targetVar: string;
  readonly targetPrecision: "float32" | "float64";
  readonly sourcePrecision: "float32" | "float64";
  readonly maxAbsError: number;
  readonly maxRelError: number;
  readonly line: number;
  readonly description: string;
}

export interface FloatPrecisionAuditReport {
  readonly variablePrecisions: Record<string, "float32" | "float64" | "integer">;
  readonly variableErrors: Record<
    string,
    { maxAbsError: number; maxRelError: number; precision: "float32" | "float64" }
  >;
  readonly findings: FloatPrecisionAuditFinding[];
  readonly maxAbsError: number;
  readonly maxRelError: number;
  readonly hasPrecisionLoss: boolean;
}

export interface UdmSafetyReport {
  readonly routineName: string;
  readonly framework: UdmFramework;
  readonly pointerAdvances: {
    readonly nstorf: number;
    readonly nstori: number;
    readonly nexc: number;
    readonly ncon: number;
    readonly nstate: number;
    readonly nvar: number;
    readonly nicon: number;
  };
  readonly storageFindings: UdmStorageAccessFinding[];
  readonly reentrancyHazards: UdmReentrancyHazard[];
  readonly precisionAudit: FloatPrecisionAuditReport;
  readonly checks: RTECheckResult[];
  readonly contract: ExternalRoutineContract;
  readonly relationalSummary: RelationalFunctionSummary;
  readonly isCertifiedSafe: boolean;
}

export interface ExportedFortranContractBundle {
  readonly contract: ExternalRoutineContract;
  readonly relationalSummary: RelationalFunctionSummary;
  readonly udmReport: UdmSafetyReport;
}

const floatErrorDomain = new FloatErrorDomain("float64");

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "!") {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevelCommas(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === "(" || ch === "[") {
      depth++;
      cur += ch;
    } else if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (ch === "," && depth === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function parseDeclaratorName(item: string): { name: string; hasInit: boolean; initText?: string } | null {
  let depth = 0;
  let quote: string | null = null;
  let firstParen = -1;
  let eqIdx = -1;
  for (let i = 0; i < item.length; i++) {
    const ch = item[i] ?? "";
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      if (depth === 0 && firstParen === -1) firstParen = i;
      depth++;
    } else if (ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "=" && depth === 0 && item[i + 1] !== "=" && item[i + 1] !== ">") {
      eqIdx = i;
      break;
    }
  }
  const head = (firstParen !== -1 ? item.slice(0, firstParen) : eqIdx !== -1 ? item.slice(0, eqIdx) : item).trim();
  const m = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(head);
  if (!m) return null;
  const initText = eqIdx !== -1 ? item.slice(eqIdx + 1).trim() : undefined;
  return {
    name: m[1]!,
    hasInit: eqIdx !== -1,
    ...(initText !== undefined ? { initText } : {}),
  };
}

function detectUdmFramework(cleanSource: string, requested?: "auto" | UdmFramework): UdmFramework {
  if (requested && requested !== "auto") return requested;
  const upper = cleanSource.toUpperCase();
  const hasPsse =
    /\b(?:CON|STATE|DSTATE|VAR|ICON)\s*\(/.test(upper) ||
    /\bSTRTIN\s*\(/.test(upper) ||
    /\b(?:NCON|NSTATE|NVAR|NICON)\b/.test(upper);
  const hasPscad =
    /\b(?:STORF|STORI|STORL|STORD|STORC)\s*\(/.test(upper) ||
    /\b(?:NSTORF|NSTORI|NEXC)\b/.test(upper) ||
    /\bTIMEZERO\b|\bFIRSTSTEP\b/.test(upper);
  if (hasPsse && !hasPscad) return "psse";
  if (hasPscad) return "pscad";
  if (hasPsse) return "psse";
  return "generic";
}

function classifyDeclaredPrecision(typePrefix: string): "float32" | "float64" | "integer" | null {
  const up = typePrefix.toUpperCase().replace(/\s+/g, " ").trim();
  if (/^DOUBLE\s+PRECISION\b/.test(up)) return "float64";
  const starM = /^(REAL|INTEGER)\s*\*\s*(\d+)/.exec(up);
  if (starM) {
    if (starM[1] === "INTEGER") return "integer";
    return Number.parseInt(starM[2]!, 10) >= 8 ? "float64" : "float32";
  }
  const kindM = /^(REAL|INTEGER)\s*\(\s*(?:KIND\s*=\s*)?(\d+)\s*\)/.exec(up);
  if (kindM) {
    if (kindM[1] === "INTEGER") return "integer";
    return Number.parseInt(kindM[2]!, 10) >= 8 ? "float64" : "float32";
  }
  if (/^REAL\b/.test(up)) return "float32";
  if (/^INTEGER\b/.test(up)) return "integer";
  return null;
}

function defaultImplicitPrecision(varUpper: string): "float32" | "integer" {
  const ch = varUpper.charCodeAt(0);
  return ch >= 73 && ch <= 78 ? "integer" : "float32";
}

function isExactFloat32Number(val: number): boolean {
  if (!Number.isFinite(val)) return false;
  return Math.fround(val) === val;
}

function hasDoubleLiteralSuffix(rawLiteral: string): boolean {
  return /[dDqQ][+-]?\d+|_(?:8|dp|wp|r8|real64|selected_real_kind)\b/i.test(rawLiteral);
}

function parseAffineOffset(
  idxExpr: string,
  knownBases: ReadonlySet<string>,
  constants: ReadonlyMap<string, number>,
): { baseVar: string | null; offset: number | null; loopVar: string | null } {
  const clean = idxExpr.replace(/\s+/g, "").toUpperCase();
  if (knownBases.has(clean)) {
    return { baseVar: clean, offset: 0, loopVar: null };
  }
  for (const base of knownBases) {
    if (clean.startsWith(`${base}+`)) {
      const rest = clean.slice(base.length + 1);
      if (/^\d+$/.test(rest)) {
        return { baseVar: base, offset: Number.parseInt(rest, 10), loopVar: null };
      }
      if (/^[A-Z_][A-Z0-9_]*$/.test(rest)) {
        const cVal = constants.get(rest);
        if (cVal !== undefined) return { baseVar: base, offset: cVal, loopVar: null };
        return { baseVar: base, offset: null, loopVar: rest };
      }
    }
    if (clean.startsWith(`${base}-`)) {
      const rest = clean.slice(base.length + 1);
      if (/^\d+$/.test(rest)) {
        return { baseVar: base, offset: -Number.parseInt(rest, 10), loopVar: null };
      }
    }
  }
  if (/^-?\d+$/.test(clean)) {
    return { baseVar: null, offset: Number.parseInt(clean, 10), loopVar: null };
  }
  if (/^[A-Z_][A-Z0-9_]*$/.test(clean)) {
    const cVal = constants.get(clean);
    if (cVal !== undefined) return { baseVar: null, offset: cVal, loopVar: null };
    return { baseVar: null, offset: null, loopVar: clean };
  }
  return { baseVar: null, offset: null, loopVar: null };
}

function extractParenArg(text: string, openParenIdx: number): { arg: string; endIdx: number } | null {
  if (text[openParenIdx] !== "(") return null;
  let depth = 1;
  let i = openParenIdx + 1;
  while (i < text.length && depth > 0) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")") depth--;
    i++;
  }
  if (depth !== 0) return null;
  return { arg: text.slice(openParenIdx + 1, i - 1), endIdx: i };
}

function combineFloatPrecision(
  a: FloatErrorValue,
  b: FloatErrorValue,
): { lhs: FloatErrorValue; rhs: FloatErrorValue; resultPrecision: "float32" | "float64" } {
  const precA = a.precision === "float64" ? "float64" : "float32";
  const precB = b.precision === "float64" ? "float64" : "float32";
  if (precA === precB) {
    return { lhs: a, rhs: b, resultPrecision: precA };
  }
  const target = "float64" as const;
  return {
    lhs: precA === "float64" ? a : a.castTo(target),
    rhs: precB === "float64" ? b : b.castTo(target),
    resultPrecision: target,
  };
}

function evalFloatErrorExpr(
  expr: FortranExpr,
  rawExprText: string,
  env: FloatErrorEnv,
  varPrecisions: ReadonlyMap<string, "float32" | "float64" | "integer">,
  rawNumberLiterals: readonly { value: number; hasDoubleSuffix: boolean }[],
): { value: FloatErrorValue; sourcePrecision: "float32" | "float64"; hasSinglePrecisionLiteral: boolean } {
  let hasSinglePrecisionLiteral = false;

  const evalRec = (node: FortranExpr): FloatErrorValue => {
    switch (node.kind) {
      case "number": {
        const matched = rawNumberLiterals.find((lit) => Math.abs(lit.value - node.value) <= 1e-15);
        const isDoubleLit = matched ? matched.hasDoubleSuffix : false;
        const prec: "float32" | "float64" = isDoubleLit ? "float64" : "float32";
        if (prec === "float32" && !isExactFloat32Number(node.value)) {
          hasSinglePrecisionLiteral = true;
        }
        return FloatErrorValue.const(node.value, prec);
      }
      case "boolean":
        return FloatErrorValue.const(node.value ? 1 : 0, "float64");
      case "special":
        return FloatErrorValue.interval(node.name === "DELT" ? 1e-4 : 0, node.name === "DELT" ? 0.05 : 10, "float64");
      case "state":
        return FloatErrorValue.interval(-1e3, 1e3, "float64");
      case "var": {
        const up = node.name.toUpperCase();
        const prec = varPrecisions.get(up);
        const existing = env.get(up);
        if (!existing.isTop()) return existing;
        const resolvedPrec = prec === "float64" ? "float64" : prec === "integer" ? "float64" : "float32";
        return FloatErrorValue.interval(1, 100, resolvedPrec);
      }
      case "port": {
        const existing = env.get(`$${node.portName}`);
        return existing.isTop() ? FloatErrorValue.interval(1, 100, "float64") : existing;
      }
      case "arrayAccess": {
        const up = node.name.toUpperCase();
        if (up === "CON" || up === "STATE" || up === "DSTATE" || up === "VAR" || up === "STORF" || up === "STORD") {
          return FloatErrorValue.interval(-1e3, 1e3, "float64");
        }
        if (up === "DBLE" || up === "REAL") {
          const arg0 = node.subscripts[0];
          const inner = arg0?.kind === "index" ? evalRec(arg0.expr) : FloatErrorValue.interval(1, 100, "float64");
          if (up === "DBLE") return inner.castTo("float64");
          const arg1 = node.subscripts[1];
          const kindIs8 = arg1?.kind === "index" && arg1.expr.kind === "number" && Math.trunc(arg1.expr.value) >= 8;
          return inner.castTo(kindIs8 ? "float64" : "float32");
        }
        if (up === "SNGL") {
          const arg0 = node.subscripts[0];
          const inner = arg0?.kind === "index" ? evalRec(arg0.expr) : FloatErrorValue.interval(1, 100, "float64");
          return inner.castTo("float32");
        }
        const existing = env.get(up);
        if (!existing.isTop()) return existing;
        const prec = varPrecisions.get(up) === "float64" ? "float64" : "float32";
        return FloatErrorValue.interval(-100, 100, prec);
      }
      case "unary": {
        const inner = evalRec(node.expr);
        return node.op === "-" ? inner.neg() : inner;
      }
      case "binary": {
        const lRaw = evalRec(node.left);
        const rRaw = evalRec(node.right);
        const { lhs, rhs } = combineFloatPrecision(lRaw, rRaw);
        switch (node.op) {
          case "+":
            return lhs.add(rhs);
          case "-":
            return lhs.sub(rhs);
          case "*":
            return lhs.mul(rhs);
          case "/":
            return lhs.div(rhs);
          default:
            return FloatErrorValue.interval(0, 1, lhs.precision);
        }
      }
      case "math": {
        const fn = node.func.toLowerCase();
        const a0 = node.args[0] ? evalRec(node.args[0]) : FloatErrorValue.const(1, "float64");
        if (fn === "sqrt" || fn === "dsqrt") {
          const castArg = fn === "dsqrt" ? a0.castTo("float64") : a0;
          return castArg.sqrt();
        }
        if (fn === "abs" || fn === "dabs") {
          return (fn === "dabs" ? a0.castTo("float64") : a0).abs();
        }
        if (fn.startsWith("d")) {
          return a0.castTo("float64");
        }
        return a0;
      }
      default:
        return FloatErrorValue.interval(-100, 100, "float64");
    }
  };

  // Detect raw float literals in expression text to distinguish `0.1` vs `0.1D0` / `0.1_8`
  void rawExprText;
  const val = evalRec(expr);
  const srcPrec: "float32" | "float64" = val.precision === "float64" ? "float64" : "float32";
  return { value: val, sourcePrecision: srcPrec, hasSinglePrecisionLiteral };
}

function collectRawNumberLiterals(exprText: string): Array<{ value: number; hasDoubleSuffix: boolean }> {
  const out: Array<{ value: number; hasDoubleSuffix: boolean }> = [];
  const re =
    /(?<![A-Za-z0-9_])(\d+\.\d*(?:[eEdDqQ][+-]?\d+)?|\.\d+(?:[eEdDqQ][+-]?\d+)?|\d+[eEdDqQ][+-]?\d+)(_[A-Za-z0-9_]+)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(exprText)) !== null) {
    const full = m[0]!;
    const numCore = m[1]!.replace(/[dDqQ]/g, "e");
    const v = Number(numCore);
    if (Number.isFinite(v)) {
      out.push({ value: v, hasDoubleSuffix: hasDoubleLiteralSuffix(full) });
    }
  }
  return out;
}

/**
 * Verifies a PSS/E or PSCAD Fortran UDM subroutine/module for storage bounds,
 * multi-instance re-entrancy hazards (`SAVE`/`DATA`/`COMMON`), `REAL*4` vs `REAL*8`
 * precision loss via `FloatErrorDomain`, and synthesizes an `ExternalRoutineContract`
 * and `RelationalFunctionSummary`.
 */
export function verifyFortranUdmSafety(source: string, options: UdmVerificationOptions = {}): UdmSafetyReport {
  const prep = preprocessFortranSegment(source);
  const hasDirectives = /^\s*#/m.test(source) || /\$#DIM/i.test(source);
  const cleanSource = hasDirectives ? prep.lines.join("\n") : source;
  const moduleAst = parseFortranModule(cleanSource);
  const entryUnit: FortranUnitAst = moduleAst.entryUnit;
  const sig = entryUnit.signature;
  const framework = detectUdmFramework(cleanSource, options.udmKind);

  let nextInstId = options.startInstId ?? 40000;
  const checks: RTECheckResult[] = [];
  const storageFindings: UdmStorageAccessFinding[] = [];
  const reentrancyHazards: UdmReentrancyHazard[] = [];
  const precisionFindings: FloatPrecisionAuditFinding[] = [];
  const relErrThreshold = options.precisionLossRelThreshold ?? 1e-4;

  const lines = cleanSource.split(/\r?\n/);
  const constants = new Map<string, number>();
  for (const [k, v] of Object.entries(moduleAst.moduleConstants)) constants.set(k.toUpperCase(), v);
  for (const [k, v] of Object.entries(sig.constants)) constants.set(k.toUpperCase(), v);

  // Track variable precisions, SAVE / DATA / COMMON / mutation metadata
  const varPrecisions = new Map<string, "float32" | "float64" | "integer">();
  const explicitSaveVars = new Set<string>();
  let hasBareSave = false;
  const implicitSaveInits: Array<{ name: string; upper: string; line: number }> = [];
  const dataInits: Array<{ name: string; upper: string; line: number }> = [];
  const commonDecls: Array<{ blockName: string; vars: string[]; line: number }> = [];
  const mutatedVars = new Set<string>();
  const arrayDeclCapacities = new Map<string, number>();

  // Scan declarations & static-state constructs per unit
  let currentUnitName = entryUnit.name;
  let insideSubprogram = false;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const stripped = stripComment(lines[idx] ?? "").trim();
    if (!stripped) continue;
    const upper = stripped.toUpperCase();

    const unitStartM =
      /^(?:(?:PURE|ELEMENTAL|RECURSIVE|REAL(?:\s*(?:\*\s*\d+|\([^)]*\)))?|INTEGER(?:\s*(?:\*\s*\d+|\([^)]*\)))?|DOUBLE\s+PRECISION|LOGICAL)\s+)*(SUBROUTINE|FUNCTION)\s+([A-Za-z_][A-Za-z0-9_]*)/i.exec(
        stripped,
      );
    if (unitStartM && !/^END\b/i.test(upper)) {
      currentUnitName = unitStartM[2]!;
      insideSubprogram = true;
      continue;
    }
    if (/^END\s*(?:SUBROUTINE|FUNCTION|PROGRAM|MODULE)\b/i.test(upper)) {
      insideSubprogram = false;
      continue;
    }

    // Track bare SAVE or SAVE :: x, y
    if (/^SAVE\b/i.test(upper)) {
      const rest = stripped.slice(4).replace(/^::/, "").trim();
      if (!rest) {
        hasBareSave = true;
        reentrancyHazards.push({
          kind: "explicit_save",
          unitName: currentUnitName,
          symbol: "<ALL_LOCALS>",
          isMutated: true,
          verdict: "definite_bug",
          line: lineNo,
          description: `Bare SAVE statement in '${currentUnitName}' on line ${lineNo} persists all local variables across UDM instances (non-reentrant).`,
        });
        checks.push({
          instId: nextInstId++,
          category: "alias_violation",
          verdict: "definite_bug",
          description: `Non-reentrant bare SAVE statement in '${currentUnitName}' on line ${lineNo} causes cross-instance state corruption.`,
          astNodeId: lineNo,
        });
      } else {
        for (const item of splitTopLevelCommas(rest)) {
          const nm = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(item);
          if (nm) {
            const up = nm[1]!.toUpperCase();
            explicitSaveVars.add(up);
            reentrancyHazards.push({
              kind: "explicit_save",
              unitName: currentUnitName,
              symbol: nm[1]!,
              isMutated: false,
              verdict: "potential_bug",
              line: lineNo,
              description: `Explicit SAVE variable '${nm[1]!}' in '${currentUnitName}' on line ${lineNo} shares static state across UDM instances.`,
            });
            checks.push({
              instId: nextInstId++,
              category: "alias_violation",
              verdict: "potential_bug",
              description: `Non-reentrant SAVE variable '${nm[1]!}' in '${currentUnitName}' on line ${lineNo} shares state across UDM instances.`,
              astNodeId: lineNo,
            });
          }
        }
      }
      continue;
    }

    // Track DATA x, y / 0.0, 1.0 /
    if (/^DATA\b/i.test(upper)) {
      const dataBody = stripped.slice(4).trim();
      const firstSlash = dataBody.indexOf("/");
      const varSection = firstSlash !== -1 ? dataBody.slice(0, firstSlash) : dataBody;
      for (const item of splitTopLevelCommas(varSection)) {
        const nm = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(item);
        if (nm) {
          dataInits.push({ name: nm[1]!, upper: nm[1]!.toUpperCase(), line: lineNo });
        }
      }
      continue;
    }

    // Track COMMON /BLK/ x, y
    if (/^COMMON\b/i.test(upper) && !/^COMMON\s*=/.test(upper)) {
      const body = stripped.slice(6).trim();
      const slashM = /^\/([^/]*)\/(.*)$/.exec(body);
      const blockName = slashM ? slashM[1]!.trim().toUpperCase() || "BLANK_COMMON" : "BLANK_COMMON";
      const varsPart = slashM ? slashM[2]! : body;
      const vars: string[] = [];
      for (const item of splitTopLevelCommas(varsPart)) {
        const nm = /^([A-Za-z_][A-Za-z0-9_]*)/.exec(item);
        if (nm) vars.push(nm[1]!.toUpperCase());
      }
      commonDecls.push({ blockName, vars, line: lineNo });
      continue;
    }

    // Track type declarations (precision, SAVE attribute, implicit SAVE init, UDM array dims)
    const typeM =
      /^((?:REAL|DOUBLE\s+PRECISION|INTEGER|LOGICAL|COMPLEX)\b(?:\s*(?:\*\s*\d+|\([^)]*\)))?)(?=\s|,|:|$)(.*)$/i.exec(
        stripped,
      );
    if (typeM && !/^[A-Za-z_][A-Za-z0-9_]*\s*(?:\([^)]*\))?\s*=(?!=)/.test(stripped)) {
      const prec = classifyDeclaredPrecision(typeM[1]!);
      const rest = typeM[2]!.trim();
      const dcol = rest.indexOf("::");
      const attrs = dcol !== -1 ? rest.slice(0, dcol) : "";
      const declPart = dcol !== -1 ? rest.slice(dcol + 2) : rest;
      const isParam = /\bPARAMETER\b/i.test(attrs);
      const isSaveAttr = /\bSAVE\b/i.test(attrs);
      const isIntent = /\bINTENT\b/i.test(attrs);

      for (const item of splitTopLevelCommas(declPart)) {
        const parsed = parseDeclaratorName(item);
        if (!parsed) continue;
        const up = parsed.name.toUpperCase();
        if (prec) varPrecisions.set(up, prec);

        // Capture explicit array dimension like DIMENSION CON(10) or REAL CON(10)
        const dimM = /^[A-Za-z_][A-Za-z0-9_]*\s*\(\s*(\d+)\s*\)/.exec(item.trim());
        if (dimM) {
          arrayDeclCapacities.set(up, Number.parseInt(dimM[1]!, 10));
        }

        if (isSaveAttr) {
          explicitSaveVars.add(up);
          reentrancyHazards.push({
            kind: "explicit_save",
            unitName: currentUnitName,
            symbol: parsed.name,
            isMutated: false,
            verdict: "potential_bug",
            line: lineNo,
            description: `SAVE attribute on '${parsed.name}' in '${currentUnitName}' on line ${lineNo} shares state across UDM calls.`,
          });
          checks.push({
            instId: nextInstId++,
            category: "alias_violation",
            verdict: "potential_bug",
            description: `Non-reentrant SAVE attribute on '${parsed.name}' in '${currentUnitName}' on line ${lineNo}.`,
            astNodeId: lineNo,
          });
        } else if (insideSubprogram && parsed.hasInit && !isParam && !isIntent) {
          implicitSaveInits.push({ name: parsed.name, upper: up, line: lineNo });
        }
      }
      continue;
    }

    // Track mutations (assignments and loop variables)
    const assignM = /^([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*=(?!=)/.exec(stripped);
    if (assignM) {
      mutatedVars.add(assignM[1]!.toUpperCase());
    }
    const doM = /^DO\s+(?:\d+\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(upper);
    if (doM) {
      mutatedVars.add(doM[1]!.toUpperCase());
    }
  }

  // Emit reentrancy checks for implicit SAVE initializations, DATA statements, and COMMON blocks
  for (const cand of implicitSaveInits) {
    const isMut = mutatedVars.has(cand.upper);
    if (isMut || options.strictReentrancy) {
      reentrancyHazards.push({
        kind: "implicit_save",
        unitName: currentUnitName,
        symbol: cand.name,
        isMutated: isMut,
        verdict: isMut ? "definite_bug" : "potential_bug",
        line: cand.line,
        description: `Hidden implicit SAVE hazard on line ${cand.line}: local '${cand.name}' initialized in declaration${isMut ? " and mutated" : ""} creates persistent state across UDM instances.`,
      });
      if (isMut || options.strictReentrancy) {
        checks.push({
          instId: nextInstId++,
          category: "alias_violation",
          verdict: isMut ? "definite_bug" : "potential_bug",
          description: `Hidden implicit SAVE re-entrancy hazard on line ${cand.line}: '${cand.name}' persists across multi-instance UDM calls.`,
          astNodeId: cand.line,
        });
      }
    }
  }

  for (const d of dataInits) {
    const isMut = mutatedVars.has(d.upper);
    reentrancyHazards.push({
      kind: "data_statement",
      unitName: currentUnitName,
      symbol: d.name,
      isMutated: isMut,
      verdict: isMut ? "definite_bug" : "potential_bug",
      line: d.line,
      description: `DATA statement on line ${d.line} gives '${d.name}' implicit SAVE persistence${isMut ? " and is mutated" : ""} (non-reentrant across UDM instances).`,
    });
    checks.push({
      instId: nextInstId++,
      category: "alias_violation",
      verdict: isMut ? "definite_bug" : "potential_bug",
      description: `DATA statement re-entrancy hazard on line ${d.line}: '${d.name}' has implicit SAVE persistence across UDM instances.`,
      astNodeId: d.line,
    });
  }

  // Standard framework read-only / runtime-managed COMMON blocks (e.g. EMTDC `S1`/`ND`, PSS/E `COMON4`)
  const FRAMEWORK_COMMONS = new Set(["COMON4", "S1", "S2", "S3", "EMC", "EMTDC", "ND"]);
  for (const cb of commonDecls) {
    const mutMembers = cb.vars.filter((v) => mutatedVars.has(v));
    const isFramework = FRAMEWORK_COMMONS.has(cb.blockName);
    if (!isFramework || mutMembers.length > 0) {
      const hasMut = mutMembers.length > 0;
      reentrancyHazards.push({
        kind: "common_block",
        unitName: currentUnitName,
        symbol: `/${cb.blockName}/ (${cb.vars.join(", ")})`,
        isMutated: hasMut,
        verdict: hasMut ? "definite_bug" : "potential_bug",
        line: cb.line,
        description: `COMMON '/${cb.blockName}/' on line ${cb.line} exposes shared global static storage across multi-instance UDM calls.`,
      });
      if (!isFramework || hasMut) {
        checks.push({
          instId: nextInstId++,
          category: "alias_violation",
          verdict: hasMut ? "definite_bug" : "potential_bug",
          description: `COMMON '/${cb.blockName}/' static-state re-entrancy hazard on line ${cb.line} corrupts state across parallel UDM instances.`,
          astNodeId: cb.line,
        });
      }
    }
  }

  // =========================================================================
  // Stage 2: PSS/E & PSCAD Pointer-Offset and Storage Array Bounds Checking
  // =========================================================================
  let nstorfAdvance = 0;
  let nstoriAdvance = 0;
  let nexcAdvance = 0;
  let nconAdvance = 0;
  let nstateAdvance = 0;
  let nvarAdvance = 0;
  let niconAdvance = 0;

  // First pass to collect total declared advances (NSTORF = NSTORF + M, NCON = ..., STRTIN pointer bases)
  const pscadPointerBases = new Set(["NSTORF", "NSTORI", "NSTORL", "NSTORD", "NSTORC", "NEXC", "NCON"]);
  const pssePointerBases = new Map<string, "CON" | "STATE" | "DSTATE" | "VAR" | "ICON">();
  const activeDoLoops = new Map<string, { lo: number; hi: number }>();

  for (let idx = 0; idx < lines.length; idx++) {
    const stripped = stripComment(lines[idx] ?? "").trim();
    if (!stripped) continue;
    const upper = stripped.toUpperCase().replace(/\s+/g, " ");

    // PSCAD pointer advances: NSTORF = NSTORF + M, NSTORI = NSTORI + M, NEXC = NEXC + M, NCON = NCON + M
    const advM = /^(NSTORF|NSTORI|NEXC|NCON|NSTATE|NVAR|NICON)\s*=\s*\1\s*\+\s*(\d+)/.exec(upper);
    if (advM) {
      const ptr = advM[1]!;
      const delta = Number.parseInt(advM[2]!, 10);
      if (ptr === "NSTORF") nstorfAdvance += delta;
      else if (ptr === "NSTORI") nstoriAdvance += delta;
      else if (ptr === "NEXC") nexcAdvance += delta;
      else if (ptr === "NCON") nconAdvance += delta;
      else if (ptr === "NSTATE") nstateAdvance += delta;
      else if (ptr === "NVAR") nvarAdvance += delta;
      else if (ptr === "NICON") niconAdvance += delta;
      continue;
    }

    // PSS/E capacity constants: NCON = 4, NSTATE = 2, etc.
    const capM = /^(NCON|NSTATE|NVAR|NICON)\s*=\s*(\d+)\s*$/.exec(upper);
    if (capM) {
      const capName = capM[1]!;
      const val = Number.parseInt(capM[2]!, 10);
      if (capName === "NCON") nconAdvance = Math.max(nconAdvance, val);
      else if (capName === "NSTATE") nstateAdvance = Math.max(nstateAdvance, val);
      else if (capName === "NVAR") nvarAdvance = Math.max(nvarAdvance, val);
      else if (capName === "NICON") niconAdvance = Math.max(niconAdvance, val);
      continue;
    }

    // PSS/E STRTIN pointer extraction: J = STRTIN(1, ISLOT) -> CON, K = STRTIN(2, ISLOT) -> STATE, L -> VAR, M -> ICON
    const strtinM = /^([A-Z_][A-Z0-9_]*)\s*=\s*STRTIN\s*\(\s*(\d+)/.exec(upper);
    if (strtinM) {
      const ptrVar = strtinM[1]!;
      const kindIdx = Number.parseInt(strtinM[2]!, 10);
      if (kindIdx === 1) pssePointerBases.set(ptrVar, "CON");
      else if (kindIdx === 2) pssePointerBases.set(ptrVar, "STATE");
      else if (kindIdx === 3) pssePointerBases.set(ptrVar, "VAR");
      else if (kindIdx === 4) pssePointerBases.set(ptrVar, "ICON");
    }
  }

  // Also infer conventional PSS/E pointer variables when CON(J+k), STATE(K+k), VAR(L+k), ICON(M+k) appear
  for (const rawLine of lines) {
    const upper = stripComment(rawLine).toUpperCase();
    for (const arr of ["CON", "STATE", "DSTATE", "VAR", "ICON"] as const) {
      const re = new RegExp(
        `\\b${arr}\\s*\\(\\s*([A-Z_][A-Z0-9_]*)\\s*(?:[+-]\\s*\\d+|\\+\\s*[A-Z_][A-Z0-9_]*)?\\s*\\)`,
        "g",
      );
      let m: RegExpExecArray | null;
      while ((m = re.exec(upper)) !== null) {
        const baseCand = m[1]!;
        if (!constants.has(baseCand) && !pssePointerBases.has(baseCand)) {
          // If the variable is a single-letter/pointer name (J, K, L, M, IB, etc.) used as `BASE + k`
          if (new RegExp(`\\b${arr}\\s*\\(\\s*${baseCand}\\s*[+-]`).test(upper)) {
            pssePointerBases.set(baseCand, arr);
          }
        }
      }
    }
  }

  const pscadBudgets: Record<string, number | null> = {
    STORF:
      options.pscadCapacities?.storf ??
      (nstorfAdvance > 0 ? nstorfAdvance : prep.numRealStates > 0 ? prep.numRealStates : null),
    STORI:
      options.pscadCapacities?.stori ??
      (nstoriAdvance > 0 ? nstoriAdvance : prep.numIntStates > 0 ? prep.numIntStates : null),
    NEXC: options.pscadCapacities?.nexc ?? (nexcAdvance > 0 ? nexcAdvance : (arrayDeclCapacities.get("NEXC") ?? null)),
    NCON: options.pscadCapacities?.ncon ?? (nconAdvance > 0 ? nconAdvance : (arrayDeclCapacities.get("NCON") ?? null)),
  };

  const psseBudgets: Record<string, number | null> = {
    CON: options.psseCapacities?.con ?? (nconAdvance > 0 ? nconAdvance : (arrayDeclCapacities.get("CON") ?? null)),
    STATE:
      options.psseCapacities?.state ?? (nstateAdvance > 0 ? nstateAdvance : (arrayDeclCapacities.get("STATE") ?? null)),
    DSTATE:
      options.psseCapacities?.state ??
      (nstateAdvance > 0 ? nstateAdvance : (arrayDeclCapacities.get("DSTATE") ?? null)),
    VAR: options.psseCapacities?.var ?? (nvarAdvance > 0 ? nvarAdvance : (arrayDeclCapacities.get("VAR") ?? null)),
    ICON: options.psseCapacities?.icon ?? (niconAdvance > 0 ? niconAdvance : (arrayDeclCapacities.get("ICON") ?? null)),
  };

  // Track branch initialization for TIMEZERO (PSCAD) and MODE==1 (PSS/E)
  type BranchMode = "always" | "init" | "steady";
  const branchStack: BranchMode[] = ["always"];
  const initWrittenKeys = new Set<string>();
  const alwaysWrittenKeys = new Set<string>();
  const udmReads: Array<{
    framework: "psse" | "pscad";
    key: string;
    array: string;
    offset: number;
    branch: BranchMode;
    writtenBeforeRead: boolean;
    line: number;
  }> = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const stripped = stripComment(lines[idx] ?? "").trim();
    if (!stripped) continue;
    const upper = stripped.toUpperCase();

    if (/^IF\s*\(.*\b(?:TIMEZERO|TZERO|FIRSTSTEP)\b.*\)\s*THEN\b/.test(upper)) {
      const isNeg = /\.NOT\.\s*(?:TIMEZERO|TZERO|FIRSTSTEP)/.test(upper);
      branchStack.push(isNeg ? "steady" : "init");
      continue;
    }
    if (/^IF\s*\(.*\bMODE\b.*(?:\.EQ\.|==)\s*1\b.*\)\s*THEN\b/.test(upper)) {
      branchStack.push("init");
      continue;
    }
    if (/^IF\s*\(.*\bMODE\b.*(?:\.EQ\.|==)\s*[234]\b.*\)\s*THEN\b/.test(upper)) {
      branchStack.push("steady");
      continue;
    }
    if (/^ELSE\s*IF\b/.test(upper)) {
      if (/\bMODE\b.*(?:\.EQ\.|==)\s*[234]\b/.test(upper)) {
        branchStack[branchStack.length - 1] = "steady";
      } else if (/\bMODE\b.*(?:\.EQ\.|==)\s*1\b/.test(upper)) {
        branchStack[branchStack.length - 1] = "init";
      }
      continue;
    }
    if (/^ELSE\b/.test(upper) && branchStack.length > 1) {
      const top = branchStack[branchStack.length - 1]!;
      branchStack[branchStack.length - 1] = top === "init" ? "steady" : "init";
      continue;
    }
    if (/^END\s*IF\b/.test(upper) && branchStack.length > 1) {
      branchStack.pop();
      continue;
    }

    const doLoopM = /^DO\s+(?:\d+\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(-?\d+)\s*,\s*(-?\d+)/.exec(upper);
    if (doLoopM) {
      activeDoLoops.set(doLoopM[1]!, {
        lo: Number.parseInt(doLoopM[2]!, 10),
        hi: Number.parseInt(doLoopM[3]!, 10),
      });
      continue;
    }
    if (/^END\s*DO\b/.test(upper)) {
      activeDoLoops.clear();
      continue;
    }

    // Skip declarations
    if (
      /^(?:REAL|DOUBLE\s+PRECISION|INTEGER|LOGICAL|COMPLEX|DIMENSION|COMMON|SAVE|DATA|PARAMETER)\b/.test(upper) &&
      !/^[A-Z_][A-Z0-9_]*\s*(?:\([^)]*\))?\s*=(?!=)/.test(upper)
    ) {
      continue;
    }

    const curBranch = branchStack[branchStack.length - 1]!;
    const eqPos = stripped.search(/(?<![<>=!])=(?!=)/);

    const scanUdmArrayRefs = (text: string, isLhsWrite: boolean): void => {
      const re = /\b(STORF|STORI|NEXC|NCON|CON|STATE|DSTATE|VAR|ICON)\s*\(/gi;
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const arrUpper = m[1]!.toUpperCase();
        const parenIdx = m.index + m[0].length - 1;
        const extracted = extractParenArg(text, parenIdx);
        if (!extracted) continue;

        const isPscad = arrUpper === "STORF" || arrUpper === "STORI" || arrUpper === "NEXC" || arrUpper === "NCON";
        const fw: "psse" | "pscad" = isPscad ? "pscad" : "psse";

        const baseSet = new Set<string>();
        if (arrUpper === "STORF") baseSet.add("NSTORF");
        else if (arrUpper === "STORI") baseSet.add("NSTORI");
        else if (arrUpper === "NEXC" || arrUpper === "NCON") {
          for (const b of pscadPointerBases) baseSet.add(b);
        } else {
          for (const [pName, pArr] of pssePointerBases.entries()) {
            if (pArr === arrUpper || (arrUpper === "DSTATE" && pArr === "STATE")) {
              baseSet.add(pName);
            }
          }
        }

        const parsed = parseAffineOffset(extracted.arg, baseSet, constants);
        const budget = isPscad ? (pscadBudgets[arrUpper] ?? null) : (psseBudgets[arrUpper] ?? null);
        const seg = budget !== null ? new ArraySegmentState(NumericalInterval.const(budget)) : null;
        const accessMode: "read" | "write" = isLhsWrite ? "write" : "read";

        // Loop-indexed UDM offset check via ArraySegmentState
        if (parsed.loopVar && activeDoLoops.has(parsed.loopVar)) {
          const lb = activeDoLoops.get(parsed.loopVar)!;
          const idxIv = new NumericalInterval(lb.lo, lb.hi);
          // For base + loopVar (0-based offset) vs direct 1-based PSS/E array(loopVar)
          const isZeroBasedOffset = parsed.baseVar !== null || isPscad;
          const shifted = isZeroBasedOffset ? idxIv.add(NumericalInterval.const(1)) : idxIv;
          if (seg && budget !== null) {
            const chk = seg.checkInBounds(shifted, 0);
            const definiteLoopOob = lb.lo <= lb.hi && (shifted.low < 1 || shifted.high > budget);
            const verdict =
              chk.inBounds === "out_of_bounds" || definiteLoopOob
                ? "definite_bug"
                : chk.inBounds === "potential_out_of_bounds"
                  ? "potential_bug"
                  : "proven_safe";
            const desc =
              verdict === "proven_safe"
                ? `${fw.toUpperCase()} loop access ${arrUpper}(${extracted.arg}) proven within budget ${budget} on line ${lineNo}.`
                : `${fw.toUpperCase()} loop access ${arrUpper}(${extracted.arg}) with ${parsed.loopVar} in [${lb.lo}, ${lb.hi}] exceeds budget ${budget} on line ${lineNo}.`;
            storageFindings.push({
              framework: fw,
              array: arrUpper,
              baseVar: parsed.baseVar,
              offset: null,
              budget,
              mode: accessMode,
              verdict,
              line: lineNo,
              description: desc,
            });
            checks.push({
              instId: nextInstId++,
              category: "array_out_of_bounds",
              verdict,
              description: desc,
              astNodeId: lineNo,
            });
          }
          continue;
        }

        if (parsed.offset !== null) {
          const off = parsed.offset;
          const isZeroBased = parsed.baseVar !== null || arrUpper === "STORF" || arrUpper === "STORI";
          const shiftedOneBased = isZeroBased ? off + 1 : off;

          if (off < (isZeroBased ? 0 : 1)) {
            const desc = `${fw.toUpperCase()} ${accessMode} ${arrUpper}(${extracted.arg}) accesses negative/underflow offset ${off} on line ${lineNo}.`;
            storageFindings.push({
              framework: fw,
              array: arrUpper,
              baseVar: parsed.baseVar,
              offset: off,
              budget,
              mode: accessMode,
              verdict: "definite_bug",
              line: lineNo,
              description: desc,
            });
            checks.push({
              instId: nextInstId++,
              category: "array_out_of_bounds",
              verdict: "definite_bug",
              description: desc,
              astNodeId: lineNo,
            });
          } else if (seg && budget !== null) {
            const chk = seg.checkInBounds(NumericalInterval.const(shiftedOneBased), 0);
            const verdict =
              chk.inBounds === "out_of_bounds"
                ? "definite_bug"
                : chk.inBounds === "potential_out_of_bounds"
                  ? "potential_bug"
                  : "proven_safe";
            const desc =
              verdict === "proven_safe"
                ? `${fw.toUpperCase()} ${accessMode} ${arrUpper}(${extracted.arg}) within allocated budget ${budget} on line ${lineNo}.`
                : `${fw.toUpperCase()} ${accessMode} ${arrUpper}(${extracted.arg}) offset ${off} exceeds allocated budget ${budget} on line ${lineNo}.`;
            storageFindings.push({
              framework: fw,
              array: arrUpper,
              baseVar: parsed.baseVar,
              offset: off,
              budget,
              mode: accessMode,
              verdict,
              line: lineNo,
              description: desc,
            });
            checks.push({
              instId: nextInstId++,
              category: "array_out_of_bounds",
              verdict,
              description: desc,
              astNodeId: lineNo,
            });
          }

          // Track init vs steady read for STORF/STORI and STATE/VAR
          if (arrUpper === "STORF" || arrUpper === "STORI" || arrUpper === "STATE" || arrUpper === "VAR") {
            const key = `${arrUpper}:${parsed.baseVar ?? ""}:${off}`;
            if (isLhsWrite) {
              if (curBranch === "init") initWrittenKeys.add(key);
              else if (curBranch === "always") alwaysWrittenKeys.add(key);
            } else {
              udmReads.push({
                framework: fw,
                key,
                array: arrUpper,
                offset: off,
                branch: curBranch,
                writtenBeforeRead: alwaysWrittenKeys.has(key),
                line: lineNo,
              });
            }
          }
        }
      }
    };

    if (eqPos !== -1) {
      const lhs = stripped.slice(0, eqPos).trim();
      const rhs = stripped.slice(eqPos + 1).trim();
      scanUdmArrayRefs(rhs, false);
      scanUdmArrayRefs(lhs, true);
    } else {
      scanUdmArrayRefs(stripped, false);
    }
  }

  for (const rd of udmReads) {
    if (rd.writtenBeforeRead || rd.branch === "init") continue;
    const prefix = `${rd.array}:`;
    const hasAnyInitInArray = Array.from(initWrittenKeys).some((k) => k.startsWith(prefix));
    if (hasAnyInitInArray && !initWrittenKeys.has(rd.key)) {
      checks.push({
        instId: nextInstId++,
        category: "uninitialized_read",
        verdict: "potential_bug",
        description: `${rd.framework.toUpperCase()} ${rd.array} offset ${rd.offset} read on line ${rd.line} was not initialized in the TIMEZERO/MODE=1 branch.`,
        astNodeId: rd.line,
      });
    }
  }

  // =========================================================================
  // Stage 3: REAL*4 vs REAL*8 Implicit Precision Loss Audit (FloatErrorDomain)
  // =========================================================================
  let floatEnv = FloatErrorEnv.top("float64");
  const varPrecRecord: Record<string, "float32" | "float64" | "integer"> = {};
  const varErrRecord: Record<string, { maxAbsError: number; maxRelError: number; precision: "float32" | "float64" }> =
    {};

  for (const inp of sig.inputs) {
    const up = inp.toUpperCase();
    const prec = varPrecisions.get(up) ?? defaultImplicitPrecision(up);
    if (prec === "integer") continue;
    const b = options.inputBounds?.[inp] ?? options.inputBounds?.[inp.toLowerCase()] ?? options.inputBounds?.[up];
    const [lo, hi] = b ?? [1, 100];
    floatEnv = floatEnv.set(up, FloatErrorValue.interval(lo, hi, prec));
    varPrecRecord[up] = prec;
  }

  for (const [up, prec] of varPrecisions.entries()) {
    varPrecRecord[up] = prec;
    if (prec !== "integer" && !floatEnv.has(up)) {
      floatEnv = floatEnv.set(up, FloatErrorValue.interval(1, 100, prec));
    }
  }

  let maxAuditAbsError = 0;
  let maxAuditRelError = 0;

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const stripped = stripComment(lines[idx] ?? "").trim();
    if (!stripped) continue;
    const upper = stripped.toUpperCase();
    if (
      /^(?:SUBROUTINE|FUNCTION|PROGRAM|MODULE|IMPLICIT|USE|PARAMETER|DIMENSION|COMMON|EQUIVALENCE|SAVE|DATA|REAL|DOUBLE\s+PRECISION|INTEGER|LOGICAL|COMPLEX|IF|ELSE|END|DO|CALL|RETURN)\b/.test(
        upper,
      ) &&
      !/^[A-Z_][A-Z0-9_]*\s*(?:\([^)]*\))?\s*=(?!=)/.test(upper)
    ) {
      continue;
    }

    let stmts: FortranStmt[] = [];
    try {
      stmts = parseFortranScript(stripped);
    } catch {
      stmts = [];
    }
    const eqPos = stripped.search(/(?<![<>=!])=(?!=)/);
    const rhsRaw = eqPos !== -1 ? stripped.slice(eqPos + 1).trim() : stripped;
    const rawLits = collectRawNumberLiterals(rhsRaw);

    for (const st of stmts) {
      if (st.kind !== "assign") continue;
      let targetVar: string;
      let targetPrec: "float32" | "float64" | "integer";
      let isUdmStateTarget = false;

      if (st.target.type === "var") {
        targetVar = st.target.name.toUpperCase();
        targetPrec = varPrecisions.get(targetVar) ?? defaultImplicitPrecision(targetVar);
      } else if (st.target.type === "state") {
        targetVar = st.target.array.toUpperCase();
        targetPrec = targetVar === "STORI" ? "integer" : "float64";
        isUdmStateTarget = true;
      } else if (st.target.type === "array") {
        targetVar = st.target.name.toUpperCase();
        if (
          targetVar === "STATE" ||
          targetVar === "DSTATE" ||
          targetVar === "VAR" ||
          targetVar === "CON" ||
          targetVar === "S" ||
          targetVar === "SD"
        ) {
          targetPrec = "float64";
          isUdmStateTarget = true;
        } else if (targetVar === "ICON") {
          targetPrec = "integer";
        } else {
          targetPrec = varPrecisions.get(targetVar) ?? defaultImplicitPrecision(targetVar);
        }
      } else {
        targetVar = `$${st.target.portName}`;
        targetPrec = "float64";
        isUdmStateTarget = true;
      }

      if (targetPrec === "integer") continue;

      const evaluated = evalFloatErrorExpr(st.expr, rhsRaw, floatEnv, varPrecisions, rawLits);
      floatEnv = floatErrorDomain.assignCast(floatEnv, targetVar, evaluated.value, targetPrec);
      const castVal = floatEnv.get(targetVar);
      varPrecRecord[targetVar] = targetPrec;

      if (Number.isFinite(castVal.maxAbsError)) {
        maxAuditAbsError = Math.max(maxAuditAbsError, castVal.maxAbsError);
      }
      if (Number.isFinite(castVal.maxRelError)) {
        maxAuditRelError = Math.max(maxAuditRelError, castVal.maxRelError);
      }
      varErrRecord[targetVar] = {
        maxAbsError: castVal.maxAbsError,
        maxRelError: castVal.maxRelError,
        precision: targetPrec,
      };

      // 1. REAL*8 -> REAL*4 narrowing
      if (evaluated.sourcePrecision === "float64" && targetPrec === "float32") {
        const desc = `Implicit REAL*8 -> REAL*4 precision narrowing assigning to '${targetVar}' on line ${lineNo} (FloatErrorDomain maxAbsError=${castVal.maxAbsError.toExponential(2)}, maxRelError=${castVal.maxRelError.toExponential(2)}).`;
        precisionFindings.push({
          kind: "double_to_single_narrowing",
          targetVar,
          targetPrecision: "float32",
          sourcePrecision: "float64",
          maxAbsError: castVal.maxAbsError,
          maxRelError: castVal.maxRelError,
          line: lineNo,
          description: desc,
        });
        checks.push({
          instId: nextInstId++,
          category: "nan_propagation",
          verdict: "potential_bug",
          description: desc,
          astNodeId: lineNo,
        });
      }

      // 2. Single-precision float literal (e.g. `0.1` instead of `0.1D0`) in REAL*8 / UDM target
      if (targetPrec === "float64" && evaluated.hasSinglePrecisionLiteral && castVal.maxAbsError > 1e-10) {
        const desc = `Single-precision REAL*4 literal without D0/_8 suffix assigned to REAL*8 target '${targetVar}' on line ${lineNo} (introduces rounding error ${castVal.maxAbsError.toExponential(2)}).`;
        precisionFindings.push({
          kind: "single_literal_in_double_context",
          targetVar,
          targetPrecision: "float64",
          sourcePrecision: "float32",
          maxAbsError: castVal.maxAbsError,
          maxRelError: castVal.maxRelError,
          line: lineNo,
          description: desc,
        });
        checks.push({
          instId: nextInstId++,
          category: "nan_propagation",
          verdict: "potential_bug",
          description: desc,
          astNodeId: lineNo,
        });
      }

      // 3. Single-precision variable feeding a REAL*8 UDM state (STORF / STATE / DSTATE / VAR)
      if (
        isUdmStateTarget &&
        targetPrec === "float64" &&
        evaluated.sourcePrecision === "float32" &&
        castVal.maxAbsError > 1e-10
      ) {
        const desc = `REAL*4 single-precision expression stored into REAL*8 UDM state '${targetVar}' on line ${lineNo} (accumulated error ${castVal.maxAbsError.toExponential(2)}).`;
        precisionFindings.push({
          kind: "single_precision_accumulator",
          targetVar,
          targetPrecision: "float64",
          sourcePrecision: "float32",
          maxAbsError: castVal.maxAbsError,
          maxRelError: castVal.maxRelError,
          line: lineNo,
          description: desc,
        });
        checks.push({
          instId: nextInstId++,
          category: "nan_propagation",
          verdict: "potential_bug",
          description: desc,
          astNodeId: lineNo,
        });
      }

      // 4. Potential catastrophic cancellation
      if (castVal.hasPotentialCancellation(relErrThreshold) && Number.isFinite(castVal.maxRelError)) {
        const desc = `Potential floating-point cancellation in '${targetVar}' on line ${lineNo} (relative error ${castVal.maxRelError.toExponential(2)} > ${relErrThreshold}).`;
        precisionFindings.push({
          kind: "potential_cancellation",
          targetVar,
          targetPrecision: targetPrec,
          sourcePrecision: evaluated.sourcePrecision,
          maxAbsError: castVal.maxAbsError,
          maxRelError: castVal.maxRelError,
          line: lineNo,
          description: desc,
        });
      }
    }
  }

  // =========================================================================
  // Stage 4: ExternalRoutineContract & RelationalFunctionSummary Synthesis
  // =========================================================================
  const relState = options.relationalState ?? buildRelationalStateForUnit(entryUnit, options.inputBounds);
  const floatTransfers: FloatTransferBound[] = sig.inputs.map((inp) => {
    const up = inp.toUpperCase();
    const prec = varPrecRecord[up] === "float32" ? "float32" : "float64";
    const errInfo = varErrRecord[up];
    return {
      paramName: inp,
      maxInputErrorScale: 1,
      additiveRoundingError: errInfo?.maxAbsError ?? (prec === "float32" ? 2 ** -24 : 2 ** -53),
      precision: prec,
    };
  });

  const retVar = entryUnit.returnVar ?? sig.outputs[0] ?? sig.name;
  const relationalSummary = synthesizeRelationalSummaryFromState({
    name: sig.name,
    state: relState,
    params: sig.args,
    returnVar: retVar,
    language: "fortran",
    indexBase: 1,
    floatTransfers,
  });

  const contractInputs: ExternalRoutineInputBound[] = sig.inputs.map((inp) => {
    const iv = relState.intervals.get(inp);
    const custom =
      options.inputBounds?.[inp] ??
      options.inputBounds?.[inp.toLowerCase()] ??
      options.inputBounds?.[inp.toUpperCase()];
    return {
      name: inp,
      low: custom ? custom[0] : iv && !iv.isTop() && !iv.isBottom() ? iv.low : 1,
      high: custom ? custom[1] : iv && !iv.isTop() && !iv.isBottom() ? iv.high : 100,
    };
  });

  const outputNames = sig.outputs.length > 0 ? sig.outputs : entryUnit.returnVar ? [entryUnit.returnVar] : [];
  const contractOutputs: ExternalRoutineOutputBound[] = outputNames.map((outName) => {
    const up = outName.toUpperCase();
    const iv = relState.intervals.get(outName);
    const errVal = varErrRecord[up];
    const floatVal = floatEnv.get(up);
    const low = iv && !iv.isTop() && !iv.isBottom() ? iv.low : floatVal.hasFiniteRealRange() ? floatVal.floatLo : -1e6;
    const high = iv && !iv.isTop() && !iv.isBottom() ? iv.high : floatVal.hasFiniteRealRange() ? floatVal.floatHi : 1e6;
    const maxFloatError = errVal && Number.isFinite(errVal.maxAbsError) ? errVal.maxAbsError : maxAuditAbsError;
    return {
      name: outName,
      low,
      high,
      maxFloatError,
    };
  });

  const relationalBounds: ExternalRoutineRelationalBound[] = relationalSummary.relationalConstraints.map((rc) => {
    const expr = Object.entries(rc.coeffs)
      .filter(([, coeff]) => Math.abs(coeff) > 1e-12)
      .map(([v, coeff]) => `${coeff}*${v}`)
      .join(" + ");
    return {
      expr: expr || "0",
      relation: rc.kind,
      rhs: rc.rhs,
    };
  });

  const hasBugs = checks.some((c) => c.verdict === "definite_bug" || c.verdict === "potential_bug");
  const isCertifiedSafe = !hasBugs && !hasBareSave && reentrancyHazards.filter((h) => h.isMutated).length === 0;

  const assumptions: string[] = [...contractInputs.map((i) => `${i.name} in [${i.low}, ${i.high}]`)];
  if (framework === "pscad") {
    if (pscadBudgets["STORF"] !== null && pscadBudgets["STORF"] !== undefined) {
      assumptions.push(`PSCAD NSTORF advance >= ${pscadBudgets["STORF"]}`);
    }
    if (pscadBudgets["STORI"] !== null && pscadBudgets["STORI"] !== undefined) {
      assumptions.push(`PSCAD NSTORI advance >= ${pscadBudgets["STORI"]}`);
    }
  } else if (framework === "psse") {
    if (psseBudgets["CON"] !== null && psseBudgets["CON"] !== undefined) {
      assumptions.push(`PSS/E CON slice >= ${psseBudgets["CON"]}`);
    }
    if (psseBudgets["STATE"] !== null && psseBudgets["STATE"] !== undefined) {
      assumptions.push(`PSS/E STATE slice >= ${psseBudgets["STATE"]}`);
    }
    if (psseBudgets["VAR"] !== null && psseBudgets["VAR"] !== undefined) {
      assumptions.push(`PSS/E VAR slice >= ${psseBudgets["VAR"]}`);
    }
    if (psseBudgets["ICON"] !== null && psseBudgets["ICON"] !== undefined) {
      assumptions.push(`PSS/E ICON slice >= ${psseBudgets["ICON"]}`);
    }
  }
  if (reentrancyHazards.length === 0) {
    assumptions.push("Reentrant stateless execution (no SAVE/DATA/COMMON mutable state)");
  }

  const guarantees: string[] = [
    ...contractOutputs.map((o) => `${o.name} in [${o.low}, ${o.high}] (maxFloatError <= ${o.maxFloatError ?? 0})`),
    ...(isCertifiedSafe
      ? [`UDM '${sig.name}' certified safe for ${framework.toUpperCase()} multi-instance execution`]
      : []),
  ];

  const contractCore: ExternalRoutineContract = {
    routineName: sig.name,
    sourceLanguage: "fortran",
    inputs: contractInputs,
    outputs: contractOutputs,
    relationalBounds,
    assumptions,
    guarantees,
    isCertifiedSafe,
  };
  const proofDigest = ProofManifestGenerator.hashContent(JSON.stringify(contractCore));
  const contract: ExternalRoutineContract = { ...contractCore, proofDigest };

  return {
    routineName: sig.name,
    framework,
    pointerAdvances: {
      nstorf: nstorfAdvance,
      nstori: nstoriAdvance,
      nexc: nexcAdvance,
      ncon: nconAdvance,
      nstate: nstateAdvance,
      nvar: nvarAdvance,
      nicon: niconAdvance,
    },
    storageFindings,
    reentrancyHazards,
    precisionAudit: {
      variablePrecisions: varPrecRecord,
      variableErrors: varErrRecord,
      findings: precisionFindings,
      maxAbsError: maxAuditAbsError,
      maxRelError: maxAuditRelError,
      hasPrecisionLoss: precisionFindings.length > 0,
    },
    checks,
    contract,
    relationalSummary,
    isCertifiedSafe,
  };
}

function buildRelationalStateForUnit(
  unit: FortranUnitAst,
  inputBounds?: Record<string, [number, number]>,
): ReducedProductState {
  let state = ReducedProductState.top(32);
  let intervals = state.intervals;
  const tvpi = TvpiState.top();

  for (const [k, v] of Object.entries(unit.signature.constants)) {
    intervals = intervals.set(k, NumericalInterval.const(v));
  }
  for (const inp of unit.signature.inputs) {
    const custom = inputBounds?.[inp] ?? inputBounds?.[inp.toLowerCase()] ?? inputBounds?.[inp.toUpperCase()];
    intervals = intervals.set(
      inp,
      custom ? new NumericalInterval(custom[0], custom[1]) : new NumericalInterval(1, 100),
    );
  }

  // Extract simple linear assignments into intervals + TVPI relations
  for (const stmt of unit.stmts) {
    if (stmt.kind === "assign" && stmt.target.type === "var") {
      const target = stmt.target.name;
      if (
        stmt.expr.kind === "binary" &&
        stmt.expr.op === "*" &&
        stmt.expr.left.kind === "number" &&
        stmt.expr.right.kind === "var"
      ) {
        const k = stmt.expr.left.value;
        const x = stmt.expr.right.name;
        tvpi.addInequality(target, x, 1, -k, 0);
        tvpi.addInequality(target, x, -1, k, 0);
        const xIv = intervals.get(x);
        if (!xIv.isTop() && !xIv.isBottom()) {
          intervals = intervals.set(target, xIv.mul(NumericalInterval.const(k)));
        }
      } else if (
        stmt.expr.kind === "binary" &&
        stmt.expr.op === "*" &&
        stmt.expr.right.kind === "number" &&
        stmt.expr.left.kind === "var"
      ) {
        const k = stmt.expr.right.value;
        const x = stmt.expr.left.name;
        tvpi.addInequality(target, x, 1, -k, 0);
        tvpi.addInequality(target, x, -1, k, 0);
        const xIv = intervals.get(x);
        if (!xIv.isTop() && !xIv.isBottom()) {
          intervals = intervals.set(target, xIv.mul(NumericalInterval.const(k)));
        }
      } else if (stmt.expr.kind === "number") {
        intervals = intervals.set(target, NumericalInterval.const(stmt.expr.value));
      }
    }
  }

  return new ReducedProductState(
    intervals,
    state.octagon,
    state.varIndices,
    state.arraySegments,
    false,
    tvpi,
    state.memory,
    state.knownBits,
    state.typestate,
    state.floatErrors,
    state.congruence,
  );
}

/**
 * Convenience wrapper exporting a serializable `ExternalRoutineContract` for
 * Modelica, PSCAD, and PSS/E digital-thread co-verification.
 */
export function exportFortranExternalContract(
  source: string,
  options: UdmVerificationOptions = {},
): ExternalRoutineContract {
  return verifyFortranUdmSafety(source, options).contract;
}

/**
 * Convenience wrapper exporting a `RelationalFunctionSummary` for interprocedural
 * Fortran / Modelica / PSCAD / PSS/E verification.
 */
export function exportFortranRelationalSummary(
  source: string,
  options: UdmVerificationOptions = {},
): RelationalFunctionSummary {
  return verifyFortranUdmSafety(source, options).relationalSummary;
}

/**
 * Exports both `ExternalRoutineContract` and `RelationalFunctionSummary` together
 * with the full `UdmSafetyReport`.
 */
export function exportFortranContractBundle(
  source: string,
  options: UdmVerificationOptions = {},
): ExportedFortranContractBundle {
  const udmReport = verifyFortranUdmSafety(source, options);
  return {
    contract: udmReport.contract,
    relationalSummary: udmReport.relationalSummary,
    udmReport,
  };
}
