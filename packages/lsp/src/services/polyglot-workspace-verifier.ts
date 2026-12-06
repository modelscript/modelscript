// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module services/polyglot-workspace-verifier
 *
 * Universal Polyglot Workspace Formal Verifier for `@modelscript/lsp` and CLI (`msx verify`).
 *
 * Unifies C, Fortran, Modelica, Verilog, VHDL, IEC 61131-3 ST (PLCopen), and SysML v2
 * into a single verification entry point:
 *   1. Builds a unified cross-language call graph across C and Fortran translation units,
 *      resolving C <-> Fortran ABI symbol aliases (`BIND(C, name="...")`, trailing `_`,
 *      and case-insensitive linkage).
 *   2. Runs `InterproceduralFixpointSolver` (Tarjan SCC bottom-up + cyclic widening) over a
 *      single shared `FunctionSummaryRegistry`, propagating return intervals and pointer
 *      nullability bidirectionally between C and Fortran.
 *   3. Verifies cross-language C <-> Fortran call sites (`FFI_NULL_VIOLATION`,
 *      `FFI_ALIAS_VIOLATION`, `FFI_INTERVAL_VIOLATION`, `FFI_INDEX_BASE_HAZARD`,
 *      `FFI_ARRAY_SIZE_VIOLATION`).
 *   4. Feeds the populated `FunctionSummaryRegistry` into Modelica `external "C"` /
 *      `"Fortran"` verification (`verifyModelicaEquationDomains`), and runs Verilog, VHDL,
 *      PLCopen ST, and SysML v2 formal verifiers in the same pass.
 */

import { extractArinc429SignalUnits, verifyArinc429Formal } from "@modelscript/arinc429";
import { verifyAsmFormal } from "@modelscript/asm";
import {
  type AcslVerificationResult,
  analyzeCOwnershipAndBorrows,
  type CExpr,
  type CStmt,
  type CVerificationOptions,
  parseCScript,
  preprocessCSegment,
  verifyAcslContracts,
  verifyCRoutine,
} from "@modelscript/c";
import { extractC37118SignalUnits, verifyC37118Formal } from "@modelscript/c37118";
import { extractDbcSignalUnits, verifyDbcFormal } from "@modelscript/can-dbc";
import {
  type CegarRefinementReport,
  type CfgAlarmSpec,
  type FfiCallArgInfo,
  type FunctionSummary,
  FunctionSummaryRegistry,
  InterproceduralFixpointSolver,
  type InterproceduralRoutineNode,
  type ParamContract,
  runCegarRefinement,
  verifyDimensionalConsistency,
  verifyFfiBoundaryContract,
} from "@modelscript/formal";
import {
  analyzeFortranOwnershipAndBorrows,
  parseFortranModule,
  preprocessFortranSegment,
  verifyFortranSource,
} from "@modelscript/fortran";
import { analyzeFortranMemoryAndContracts } from "@modelscript/fortran/formal";
import { verifyGcodeFormal } from "@modelscript/gcode";
import { verifyLustreModule } from "@modelscript/lustre";
import { verifyModelicaEquationDomains } from "@modelscript/modelica";
import { verifyPlcStructuredText } from "@modelscript/plcopen";
import {
  type DigitalThreadProofManifest,
  type NonlinearConstraint,
  NumericalInterval,
  ProofManifestGenerator,
  type ProofManifestItem,
} from "@modelscript/runtime";
import { verifySimulinkFormal } from "@modelscript/simulink";
import { verifySysmlStateMachineGuards } from "@modelscript/sysml2/state-machine-guard-verifier";
import { verifyVerilogModule } from "@modelscript/verilog";
import { verifyVhdlArchitecture } from "@modelscript/vhdl";
import { extractFortranSummaries, WorkspacePolyglotFfiVerifier } from "./polyglot-ffi-verifier.js";

export type PolyglotWorkspaceLanguage =
  | "c"
  | "fortran"
  | "modelica"
  | "verilog"
  | "vhdl"
  | "plcopen"
  | "sysml2"
  | "lustre"
  | "can-dbc"
  | "asm"
  | "arinc429"
  | "c37118"
  | "gcode"
  | "simulink";

export type PolyglotVerificationLevel = 0 | 1 | 2 | 3;

export interface PolyglotWorkspaceInputFile {
  readonly uri: string;
  readonly source: string;
  readonly language?: PolyglotWorkspaceLanguage | undefined;
}

export interface PolyglotWorkspaceDiagnostic {
  readonly uri: string;
  readonly language: PolyglotWorkspaceLanguage;
  readonly code: string;
  readonly severity: "error" | "warning";
  readonly line: number;
  readonly message: string;
  readonly source: string;
  readonly functionName?: string | undefined;
  readonly ffiCode?: string | undefined;
}

export interface PolyglotWorkspaceVerificationOptions {
  /** Progressive Verification Ladder level: 0=fast, 1=ownership+FFI (default), 2=+CEGAR, 3=+ACSL+dimensional+manifest. */
  readonly level?: PolyglotVerificationLevel | undefined;
  /** Enable CFG -> CHC CEGAR refinement (automatically enabled for level >= 2). */
  readonly cegar?: boolean | undefined;
  /** Enable inline ACSL contract verification (automatically enabled for level >= 3). */
  readonly acsl?: boolean | undefined;
  /** Optional physical unit annotations (variable -> SI unit string) checked at level >= 3. */
  readonly dimensionalUnits?: Record<string, string> | undefined;
  /** Emit a tamper-evident SHA-256 `DigitalThreadProofManifest` (automatically enabled for level >= 3). */
  readonly generateProofManifest?: boolean | undefined;
  /** Maximum widening iterations per cyclic SCC (default: 8). */
  readonly maxSccIterations?: number | undefined;
  /** Optional widening thresholds passed to `InterproceduralFixpointSolver`. */
  readonly wideningThresholds?: readonly number[] | undefined;
  /** Optional C verifier options. */
  readonly cOptions?: CVerificationOptions | undefined;
  /** Optional pre-seeded `FunctionSummaryRegistry`. */
  readonly summaries?: FunctionSummaryRegistry | undefined;
}

export interface PolyglotWorkspaceVerificationResult {
  readonly verified: boolean;
  readonly level: PolyglotVerificationLevel;
  readonly totalDiagnostics: number;
  readonly diagnostics: PolyglotWorkspaceDiagnostic[];
  readonly diagnosticsByFile: Map<string, PolyglotWorkspaceDiagnostic[]>;
  readonly summaries: FunctionSummaryRegistry;
  readonly sccOrder: string[][];
  readonly iterations: number;
  readonly converged: boolean;
  readonly cegarReport?: CegarRefinementReport | undefined;
  readonly acslResults?: AcslVerificationResult[] | undefined;
  readonly proofManifest?: DigitalThreadProofManifest | undefined;
}

export function inferPolyglotWorkspaceLanguage(uri: string): PolyglotWorkspaceLanguage | undefined {
  const lower = uri.toLowerCase();
  if (lower.endsWith(".c") || lower.endsWith(".h")) return "c";
  if (
    lower.endsWith(".f90") ||
    lower.endsWith(".f95") ||
    lower.endsWith(".f03") ||
    lower.endsWith(".f08") ||
    lower.endsWith(".f77") ||
    lower.endsWith(".f") ||
    lower.endsWith(".for")
  ) {
    return "fortran";
  }
  if (lower.endsWith(".mo")) return "modelica";
  if (lower.endsWith(".v") || lower.endsWith(".sv")) return "verilog";
  if (lower.endsWith(".vhd") || lower.endsWith(".vhdl")) return "vhdl";
  if (lower.endsWith(".st")) return "plcopen";
  if (lower.endsWith(".sysml")) return "sysml2";
  if (lower.endsWith(".lus")) return "lustre";
  if (lower.endsWith(".dbc")) return "can-dbc";
  if (lower.endsWith(".s") || lower.endsWith(".asm")) return "asm";
  if (lower.endsWith(".a429") || lower.endsWith(".arinc429")) return "arinc429";
  if (lower.endsWith(".c37118")) return "c37118";
  if (lower.endsWith(".gcode") || lower.endsWith(".nc")) return "gcode";
  if (lower.endsWith(".mdl")) return "simulink";
  return undefined;
}

function parseCStatementsPreservingLines(source: string): CStmt[] {
  const preservedLines = source
    .split(/\r?\n/)
    .map((line) => (line.trim().startsWith("#") ? "" : line))
    .join("\n");
  return parseCScript(preservedLines);
}

function collectCCallsInExpr(
  expr: CExpr | undefined,
  out: Array<{ callee: string; args: CExpr[]; line: number }>,
): void {
  if (!expr) return;
  switch (expr.kind) {
    case "call":
      out.push({ callee: expr.callee, args: expr.args, line: expr.line ?? 1 });
      for (const a of expr.args) collectCCallsInExpr(a, out);
      break;
    case "math":
      for (const a of expr.args) collectCCallsInExpr(a, out);
      break;
    case "binary":
      collectCCallsInExpr(expr.left, out);
      collectCCallsInExpr(expr.right, out);
      break;
    case "unary":
    case "cast":
    case "deref":
      collectCCallsInExpr(expr.expr, out);
      break;
    case "ternary":
      collectCCallsInExpr(expr.cond, out);
      collectCCallsInExpr(expr.thenExpr, out);
      collectCCallsInExpr(expr.elseExpr, out);
      break;
    case "subscript":
      collectCCallsInExpr(expr.indexExpr, out);
      break;
    case "member":
      collectCCallsInExpr(expr.object, out);
      break;
    case "addressof":
      if (expr.target) collectCCallsInExpr(expr.target, out);
      break;
    default:
      break;
  }
}

function collectCCallsInStmts(
  stmts: readonly CStmt[],
  out: Array<{ callee: string; args: CExpr[]; line: number }>,
): void {
  for (const s of stmts) {
    switch (s.kind) {
      case "decl":
        collectCCallsInExpr(s.init, out);
        if (s.initElements) {
          for (const el of s.initElements) collectCCallsInExpr(el, out);
        }
        break;
      case "assign":
        collectCCallsInExpr(s.expr, out);
        if (s.target.type === "subscript") collectCCallsInExpr(s.target.indexExpr, out);
        break;
      case "call":
        out.push({ callee: s.callee, args: s.args, line: s.line ?? 1 });
        for (const a of s.args) collectCCallsInExpr(a, out);
        break;
      case "if":
        collectCCallsInExpr(s.condition, out);
        collectCCallsInStmts(s.thenBody, out);
        if (s.elseBody) collectCCallsInStmts(s.elseBody, out);
        break;
      case "while":
        collectCCallsInExpr(s.condition, out);
        collectCCallsInStmts(s.body, out);
        break;
      case "for":
        if (s.init) collectCCallsInStmts([s.init], out);
        collectCCallsInExpr(s.condition, out);
        if (s.step) collectCCallsInStmts([s.step], out);
        collectCCallsInStmts(s.body, out);
        break;
      case "switch":
        collectCCallsInExpr(s.expr, out);
        for (const c of s.cases) collectCCallsInStmts(c.body, out);
        break;
      case "return":
        collectCCallsInExpr(s.expr, out);
        break;
      case "block":
      case "func":
        collectCCallsInStmts(s.body, out);
        break;
      default:
        break;
    }
  }
}

function evalCArgInfo(
  expr: CExpr,
  intervals: Map<string, { min: number; max: number }>,
  pointers: Map<string, { status: string; size?: number | undefined }>,
  arrays: Map<string, number>,
): FfiCallArgInfo & { addressTarget?: string | undefined; definitelyNull?: boolean | undefined } {
  if (expr.kind === "boolean" && expr.isNull) {
    return { canBeNull: true, definitelyNull: true };
  }
  if (expr.kind === "var" && expr.name === "NULL") {
    return { canBeNull: true, definitelyNull: true };
  }
  if (expr.kind === "number") {
    return { interval: NumericalInterval.const(expr.value), canBeNull: expr.value === 0 };
  }
  if (expr.kind === "unary" && expr.op === "-" && expr.expr.kind === "number") {
    return { interval: NumericalInterval.const(-expr.expr.value) };
  }
  if (expr.kind === "addressof") {
    const targetName = expr.target?.kind === "var" ? expr.target.name : expr.varName;
    const iv = targetName ? intervals.get(targetName) : undefined;
    return {
      interval: iv ? new NumericalInterval(iv.min, iv.max) : undefined,
      canBeNull: false,
      arraySize: targetName ? arrays.get(targetName) : undefined,
      addressTarget: targetName || undefined,
    };
  }
  if (expr.kind === "var") {
    const pState = pointers.get(expr.name);
    const iv = intervals.get(expr.name);
    const arrSize = pState?.size ?? arrays.get(expr.name);
    const canBeNull = pState ? pState.status === "null" || pState.status === "maybe_null" : false;
    return {
      interval: iv ? new NumericalInterval(iv.min, iv.max) : undefined,
      canBeNull,
      definitelyNull: pState?.status === "null",
      arraySize: arrSize,
      addressTarget: pState ? expr.name : undefined,
    };
  }
  return {};
}

interface FortranBindCInfo {
  readonly unitUpper: string;
  readonly bindCName?: string | undefined;
}

function extractFortranBindCNames(source: string): Map<string, FortranBindCInfo> {
  const result = new Map<string, FortranBindCInfo>();
  const lines = source.split(/\r?\n/);
  const unitBindRe =
    /^(?:(?:pure|elemental|recursive|impure)\s+)*(?:(?:real|double\s+precision|integer|logical|character|complex)(?:\s*\([^)]*\)|\*\d+)?\s+)?(?:subroutine|function)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?(?:\s+result\s*\([^)]*\))?\s+bind\s*\(\s*c(?:\s*,\s*name\s*=\s*["']([^"']+)["'])?\s*\)/i;
  for (const raw of lines) {
    const code = raw.replace(/!.*$/, "").trim();
    const m = unitBindRe.exec(code);
    if (m?.[1]) {
      const unitUpper = m[1].toUpperCase();
      const bindCName = m[2] ? m[2] : m[1].toLowerCase();
      result.set(unitUpper, { unitUpper, bindCName });
    }
  }
  return result;
}

interface FortranCallSiteRecord {
  readonly calleeRaw: string;
  readonly line: number;
  readonly args: readonly string[];
}

function extractFortranCallSites(source: string, knownAliases: ReadonlySet<string>): FortranCallSiteRecord[] {
  const calls: FortranCallSiteRecord[] = [];
  const lines = source.split(/\r?\n/);
  const callStmtRe = /^\s*CALL\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(([^)]*)\))?/i;
  const fnCallRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(([^()]*)\)/g;

  for (let i = 0; i < lines.length; i++) {
    const code = (lines[i] ?? "").replace(/!.*$/, "").trim();
    if (!code) continue;
    if (/^(?:subroutine|function|end|real|integer|double|logical|character|complex|dimension|intent)\b/i.test(code)) {
      continue;
    }

    const cm = callStmtRe.exec(code);
    if (cm?.[1]) {
      const args = (cm[2] ?? "")
        .split(",")
        .map((a) => a.trim())
        .filter(Boolean);
      calls.push({ calleeRaw: cm[1], line: i + 1, args });
      continue;
    }

    for (const fm of code.matchAll(fnCallRe)) {
      const callee = fm[1];
      if (!callee) continue;
      if (
        knownAliases.has(callee) ||
        knownAliases.has(callee.toUpperCase()) ||
        knownAliases.has(callee.toLowerCase())
      ) {
        const args = (fm[2] ?? "")
          .split(",")
          .map((a) => a.trim())
          .filter(Boolean);
        calls.push({ calleeRaw: callee, line: i + 1, args });
      }
    }
  }
  return calls;
}

function splitFortranUnitSources(source: string): Map<string, string> {
  const units = new Map<string, string>();
  const lines = source.split(/\r?\n/);
  const startRe =
    /^(?:(?:pure|elemental|recursive|impure)\s+)*(?:(?:real|double\s+precision|integer|logical|character|complex)(?:\s*\([^)]*\)|\*\d+)?\s+)?(?:subroutine|function)\s+([A-Za-z_][A-Za-z0-9_]*)\b/i;
  const endRe = /^end\s*(?:subroutine|function)\b/i;

  let curName: string | null = null;
  let curLines: string[] = [];

  for (const line of lines) {
    const code = line.replace(/!.*$/, "").trim();
    if (!curName) {
      const sm = startRe.exec(code);
      if (sm?.[1]) {
        curName = sm[1].toUpperCase();
        curLines = [line];
      }
    } else {
      curLines.push(line);
      if (endRe.test(code) || /^end$/i.test(code)) {
        units.set(curName, curLines.join("\n"));
        curName = null;
        curLines = [];
      }
    }
  }
  if (curName && curLines.length > 0) {
    units.set(curName, curLines.join("\n"));
  }
  return units;
}

function normalizeWorkspaceInputs(
  files: readonly PolyglotWorkspaceInputFile[] | ReadonlyMap<string, string>,
): Array<{ uri: string; source: string; language: PolyglotWorkspaceLanguage }> {
  const out: Array<{ uri: string; source: string; language: PolyglotWorkspaceLanguage }> = [];
  if (Array.isArray(files)) {
    for (const f of files) {
      const lang = f.language ?? inferPolyglotWorkspaceLanguage(f.uri);
      if (lang) out.push({ uri: f.uri, source: f.source, language: lang });
    }
    return out;
  }
  for (const [uri, source] of files as ReadonlyMap<string, string>) {
    const lang = inferPolyglotWorkspaceLanguage(uri);
    if (lang) out.push({ uri, source, language: lang });
  }
  return out;
}

function pushDiag(diags: PolyglotWorkspaceDiagnostic[], seen: Set<string>, diag: PolyglotWorkspaceDiagnostic): void {
  const key = `${diag.uri}:${diag.line}:${diag.code}:${diag.message}`;
  if (seen.has(key)) return;
  seen.add(key);
  diags.push(diag);
}

function parseNumOrVarTerm(expr: CExpr): { kind: "num"; v: number } | { kind: "var"; name: string } | undefined {
  if (expr.kind === "number" && Number.isFinite(expr.value)) return { kind: "num", v: expr.value };
  if (expr.kind === "unary" && expr.op === "-" && expr.expr.kind === "number" && Number.isFinite(expr.expr.value)) {
    return { kind: "num", v: -expr.expr.value };
  }
  if (expr.kind === "var") return { kind: "var", name: expr.name };
  return undefined;
}

function buildRelConstraint(
  leftName: string,
  rel: "<=" | "<" | ">=" | ">" | "==",
  rhsNum: number,
): NonlinearConstraint {
  return {
    expr: { kind: "var", name: leftName },
    rel,
    rhs: rhsNum,
  };
}

function extractCAlarmSpecsFromStmts(
  uri: string,
  stmts: readonly CStmt[],
  existingWarnings: readonly PolyglotWorkspaceDiagnostic[],
): {
  alarms: CfgAlarmSpec[];
  matchedDiagByAlarmId: Map<string, PolyglotWorkspaceDiagnostic>;
  uriByAlarmId: Map<string, string>;
} {
  const alarms: CfgAlarmSpec[] = [];
  const matchedDiagByAlarmId = new Map<string, PolyglotWorkspaceDiagnostic>();
  const uriByAlarmId = new Map<string, string>();
  const initValues = new Map<string, number>();
  const arraySizes = new Map<string, number>();

  function collectLoopBodies(
    body: readonly CStmt[],
    loopVars: Set<string>,
    inits: NonlinearConstraint[],
    guards: NonlinearConstraint[],
    transitions: NonlinearConstraint[],
    divisors: Array<{ varName: string; line: number }>,
    subscripts: Array<{ arrayName: string; indexVar: string; size: number; line: number }>,
  ): void {
    for (const s of body) {
      if (s.kind === "decl") {
        if (s.arraySize !== undefined && Number.isFinite(s.arraySize) && s.arraySize > 0) {
          arraySizes.set(s.name, s.arraySize);
        }
        const rhs = s.init ? parseNumOrVarTerm(s.init) : undefined;
        if (rhs?.kind === "num") {
          initValues.set(s.name, rhs.v);
        }
        for (const d of findDivisorVars(s.init)) {
          divisors.push({ varName: d, line: s.line ?? 1 });
        }
        for (const sub of findArraySubscripts(s.init)) {
          const sz = arraySizes.get(sub.arrayName);
          if (sz !== undefined) subscripts.push({ ...sub, size: sz, line: s.line ?? 1 });
        }
      } else if (s.kind === "assign") {
        for (const d of findDivisorVars(s.expr)) {
          divisors.push({ varName: d, line: s.line ?? 1 });
        }
        if (s.target.type === "subscript" && s.target.indexExpr.kind === "var") {
          const sz = arraySizes.get(s.target.arrayName);
          if (sz !== undefined) {
            subscripts.push({
              arrayName: s.target.arrayName,
              indexVar: s.target.indexExpr.name,
              size: sz,
              line: s.line ?? 1,
            });
          }
        }
        for (const sub of findArraySubscripts(s.expr)) {
          const sz = arraySizes.get(sub.arrayName);
          if (sz !== undefined) subscripts.push({ ...sub, size: sz, line: s.line ?? 1 });
        }
        if (s.target.type === "var") {
          const v = s.target.name;
          if (s.op === "+=" || s.op === "-=") {
            const deltaTerm = parseNumOrVarTerm(s.expr);
            if (deltaTerm?.kind === "num") {
              const step = s.op === "+=" ? deltaTerm.v : -deltaTerm.v;
              loopVars.add(v);
              transitions.push({
                expr: {
                  kind: "sub",
                  left: { kind: "var", name: `${v}'` },
                  right: { kind: "var", name: v },
                },
                rel: "==",
                rhs: step,
              });
            }
          } else if (
            s.op === "=" &&
            s.expr.kind === "binary" &&
            (s.expr.op === "+" || s.expr.op === "-") &&
            s.expr.left.kind === "var" &&
            s.expr.left.name === v
          ) {
            const deltaTerm = parseNumOrVarTerm(s.expr.right);
            if (deltaTerm?.kind === "num") {
              const step = s.expr.op === "+" ? deltaTerm.v : -deltaTerm.v;
              loopVars.add(v);
              transitions.push({
                expr: {
                  kind: "sub",
                  left: { kind: "var", name: `${v}'` },
                  right: { kind: "var", name: v },
                },
                rel: "==",
                rhs: step,
              });
            }
          }
        }
      } else if (s.kind === "if") {
        collectLoopBodies(s.thenBody, loopVars, inits, guards, transitions, divisors, subscripts);
        if (s.elseBody) collectLoopBodies(s.elseBody, loopVars, inits, guards, transitions, divisors, subscripts);
      }
    }
  }

  function findArraySubscripts(expr: CExpr | undefined): Array<{ arrayName: string; indexVar: string }> {
    if (!expr) return [];
    const out: Array<{ arrayName: string; indexVar: string }> = [];
    if (expr.kind === "subscript") {
      if (expr.indexExpr.kind === "var") {
        out.push({ arrayName: expr.arrayName, indexVar: expr.indexExpr.name });
      }
      out.push(...findArraySubscripts(expr.indexExpr));
    } else if (expr.kind === "binary") {
      out.push(...findArraySubscripts(expr.left), ...findArraySubscripts(expr.right));
    } else if (expr.kind === "unary" || expr.kind === "cast") {
      out.push(...findArraySubscripts(expr.expr));
    } else if (expr.kind === "call") {
      for (const a of expr.args) out.push(...findArraySubscripts(a));
    }
    return out;
  }

  function findDivisorVars(expr: CExpr | undefined): string[] {
    if (!expr) return [];
    const out: string[] = [];
    if (expr.kind === "binary") {
      if (expr.op === "/" && expr.right.kind === "var") {
        out.push(expr.right.name);
      }
      out.push(...findDivisorVars(expr.left), ...findDivisorVars(expr.right));
    } else if (expr.kind === "unary" || expr.kind === "cast") {
      out.push(...findDivisorVars(expr.expr));
    } else if (expr.kind === "call") {
      for (const a of expr.args) out.push(...findDivisorVars(a));
    }
    return out;
  }

  function walk(list: readonly CStmt[]): void {
    for (const s of list) {
      if (s.kind === "func") {
        walk(s.body);
      } else if (s.kind === "decl") {
        if (s.arraySize !== undefined && Number.isFinite(s.arraySize) && s.arraySize > 0) {
          arraySizes.set(s.name, s.arraySize);
        }
        const rhs = s.init ? parseNumOrVarTerm(s.init) : undefined;
        if (rhs?.kind === "num") {
          initValues.set(s.name, rhs.v);
        }
      } else if (s.kind === "assign" && s.op === "=" && s.target.type === "var") {
        const rhs = parseNumOrVarTerm(s.expr);
        if (rhs?.kind === "num") {
          initValues.set(s.target.name, rhs.v);
        }
      } else if (s.kind === "while" || s.kind === "for") {
        const loopVars = new Set<string>();
        const inits: NonlinearConstraint[] = [];
        const guards: NonlinearConstraint[] = [];
        const transitions: NonlinearConstraint[] = [];
        const divisors: Array<{ varName: string; line: number }> = [];
        const subscripts: Array<{ arrayName: string; indexVar: string; size: number; line: number }> = [];

        if (s.kind === "for" && s.init?.kind === "decl" && s.init.init) {
          const rhs = parseNumOrVarTerm(s.init.init);
          if (rhs?.kind === "num") initValues.set(s.init.name, rhs.v);
        }
        const cond = s.condition;
        if (
          cond?.kind === "binary" &&
          (cond.op === "<" || cond.op === "<=" || cond.op === ">" || cond.op === ">=") &&
          cond.left.kind === "var" &&
          cond.right.kind === "number"
        ) {
          loopVars.add(cond.left.name);
          // Body-entry invariant encoding: normalize strict integer bounds and guard both entry (inits) and next iteration (x')
          let normRel: "<=" | ">=" = cond.op === "<" || cond.op === "<=" ? "<=" : ">=";
          let normRhs = cond.right.value;
          if (cond.op === "<" && Number.isInteger(normRhs)) {
            normRel = "<=";
            normRhs -= 1;
          } else if (cond.op === ">" && Number.isInteger(normRhs)) {
            normRel = ">=";
            normRhs += 1;
          }
          inits.push(buildRelConstraint(cond.left.name, normRel, normRhs));
          guards.push(buildRelConstraint(`${cond.left.name}'`, normRel, normRhs));
        }

        const bodyStmts = s.kind === "for" && s.step ? [...s.body, s.step] : s.body;
        collectLoopBodies(bodyStmts, loopVars, inits, guards, transitions, divisors, subscripts);

        for (const div of divisors) {
          const initV = initValues.get(div.varName);
          if (initV === undefined || !loopVars.has(div.varName)) continue;
          const divInits = [...inits, buildRelConstraint(div.varName, "==", initV)];
          const vars = Array.from(loopVars);
          const safetyRel: ">=" | "<=" = initV > 0 ? ">=" : "<=";
          const safetyRhs = initV > 0 ? 1 : -1;
          const alarmId = `cegar:${uri}:${div.line}:${div.varName}:div`;
          const matchedWarn = existingWarnings.find(
            (w) =>
              w.uri === uri && w.severity === "warning" && (w.line === div.line || w.code === "C_VERIFY_DIV_BY_ZERO"),
          );
          if (matchedWarn) {
            matchedDiagByAlarmId.set(alarmId, matchedWarn);
          }
          uriByAlarmId.set(alarmId, uri);
          alarms.push({
            id: alarmId,
            kind: "div_by_zero",
            nodeId: `line_${div.line}`,
            line: div.line,
            message: matchedWarn?.message ?? `Potential division by zero on '${div.varName}' at line ${div.line}.`,
            safetyCondition: [buildRelConstraint(div.varName, safetyRel, safetyRhs)],
            variables: vars,
            initConstraints: divInits,
            transitionConstraints: [...guards, ...transitions],
          });
        }

        for (const sub of subscripts) {
          const initV = initValues.get(sub.indexVar);
          if (initV === undefined || !loopVars.has(sub.indexVar)) continue;
          const subInits = [...inits, buildRelConstraint(sub.indexVar, "==", initV)];
          const vars = Array.from(loopVars);
          const alarmId = `cegar:${uri}:${sub.line}:${sub.arrayName}[${sub.indexVar}]`;
          const matchedWarn = existingWarnings.find(
            (w) =>
              w.uri === uri &&
              w.severity === "warning" &&
              (w.line === sub.line || w.code === "C_VERIFY_ARRAY_OUT_OF_BOUNDS"),
          );
          if (matchedWarn) {
            matchedDiagByAlarmId.set(alarmId, matchedWarn);
          }
          uriByAlarmId.set(alarmId, uri);
          alarms.push({
            id: alarmId,
            kind: "array_oob",
            nodeId: `line_${sub.line}`,
            line: sub.line,
            message:
              matchedWarn?.message ??
              `Potential out-of-bounds access on '${sub.arrayName}[${sub.indexVar}]' (size ${sub.size}) at line ${sub.line}.`,
            safetyCondition: [
              buildRelConstraint(sub.indexVar, ">=", 0),
              buildRelConstraint(sub.indexVar, "<=", sub.size - 1),
            ],
            variables: vars,
            initConstraints: subInits,
            transitionConstraints: [...guards, ...transitions],
          });
        }

        walk(s.body);
      } else if (s.kind === "if") {
        walk(s.thenBody);
        if (s.elseBody) walk(s.elseBody);
      }
    }
  }

  walk(stmts);
  return { alarms, matchedDiagByAlarmId, uriByAlarmId };
}

function extractFortranAlarmSpecsFromSource(
  uri: string,
  source: string,
  existingWarnings: readonly PolyglotWorkspaceDiagnostic[],
): {
  alarms: CfgAlarmSpec[];
  matchedDiagByAlarmId: Map<string, PolyglotWorkspaceDiagnostic>;
  uriByAlarmId: Map<string, string>;
} {
  const alarms: CfgAlarmSpec[] = [];
  const matchedDiagByAlarmId = new Map<string, PolyglotWorkspaceDiagnostic>();
  const uriByAlarmId = new Map<string, string>();
  const lines = source.split(/\r?\n/);

  // Track static 1D Fortran array declarations: e.g. `REAL :: ARR(10)` or `INTEGER, DIMENSION(10) :: A`
  const arraySizes = new Map<string, number>();
  const dimDeclRe = /\bDIMENSION\s*\(\s*(\d+)\s*\)\s*::\s*([A-Za-z_][A-Za-z0-9_]*)/i;
  const typedDeclRe = /^\s*(?:REAL|INTEGER|DOUBLE\s+PRECISION|LOGICAL)\b[^!]*::\s*(.+)$/i;

  for (const raw of lines) {
    const code = raw.replace(/!.*$/, "").trim();
    const dm = dimDeclRe.exec(code);
    if (dm?.[1] && dm[2]) {
      arraySizes.set(dm[2].toUpperCase(), parseInt(dm[1], 10));
      continue;
    }
    const tm = typedDeclRe.exec(code);
    if (tm?.[1]) {
      for (const item of tm[1].split(",")) {
        const arrM = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*(\d+)\s*\)\s*$/i.exec(item.trim());
        if (arrM?.[1] && arrM[2]) {
          arraySizes.set(arrM[1].toUpperCase(), parseInt(arrM[2], 10));
        }
      }
    }
  }

  interface ActiveDoLoop {
    readonly loopVarUpper: string;
    readonly loopVarRaw: string;
    readonly start: number;
    readonly end: number;
    readonly step: number;
  }
  const doStack: ActiveDoLoop[] = [];
  const doHeaderRe = /^\s*DO\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(-?\d+)\s*,\s*(-?\d+)(?:\s*,\s*(-?\d+))?\s*$/i;
  const endDoRe = /^\s*END\s*DO\b/i;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const code = (lines[i] ?? "").replace(/!.*$/, "").trim();
    if (!code) continue;

    const dm = doHeaderRe.exec(code);
    if (dm?.[1] && dm[2] && dm[3]) {
      doStack.push({
        loopVarUpper: dm[1].toUpperCase(),
        loopVarRaw: dm[1],
        start: parseInt(dm[2], 10),
        end: parseInt(dm[3], 10),
        step: dm[4] ? parseInt(dm[4], 10) : 1,
      });
      continue;
    }

    if (endDoRe.test(code)) {
      doStack.pop();
      continue;
    }

    const active = doStack[doStack.length - 1];
    if (!active || active.step === 0) continue;

    const guardRel: "<=" | ">=" = active.step > 0 ? "<=" : ">=";
    const initConstraints: NonlinearConstraint[] = [
      buildRelConstraint(active.loopVarRaw, "==", active.start),
      buildRelConstraint(active.loopVarRaw, guardRel, active.end),
    ];
    const transitionConstraints: NonlinearConstraint[] = [
      buildRelConstraint(`${active.loopVarRaw}'`, guardRel, active.end),
      {
        expr: {
          kind: "sub",
          left: { kind: "var", name: `${active.loopVarRaw}'` },
          right: { kind: "var", name: active.loopVarRaw },
        },
        rel: "==",
        rhs: active.step,
      },
    ];

    // Check 1-based Fortran array accesses `ARR(I)` using the active DO loop variable
    const callOrIndexRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/g;
    for (const m of code.matchAll(callOrIndexRe)) {
      const arrRaw = m[1];
      const idxRaw = m[2];
      if (!arrRaw || !idxRaw) continue;
      if (idxRaw.toUpperCase() !== active.loopVarUpper) continue;
      const arrSize = arraySizes.get(arrRaw.toUpperCase());
      if (arrSize === undefined) continue;

      const alarmId = `cegar:${uri}:${lineNum}:${arrRaw}(${idxRaw})`;
      const matchedWarn = existingWarnings.find((w) => w.uri === uri && w.severity === "warning" && w.line === lineNum);
      if (matchedWarn) matchedDiagByAlarmId.set(alarmId, matchedWarn);
      uriByAlarmId.set(alarmId, uri);
      alarms.push({
        id: alarmId,
        kind: "array_oob",
        nodeId: `line_${lineNum}`,
        line: lineNum,
        message:
          matchedWarn?.message ??
          `Potential out-of-bounds Fortran array access '${arrRaw}(${idxRaw})' (declared size ${arrSize}) at line ${lineNum}.`,
        safetyCondition: [
          buildRelConstraint(active.loopVarRaw, ">=", 1),
          buildRelConstraint(active.loopVarRaw, "<=", arrSize),
        ],
        variables: [active.loopVarRaw],
        initConstraints,
        transitionConstraints,
      });
    }

    // Check divisions `/ I` using the active DO loop variable
    const divRe = /\/\s*([A-Za-z_][A-Za-z0-9_]*)\b/g;
    for (const m of code.matchAll(divRe)) {
      const denomRaw = m[1];
      if (!denomRaw || denomRaw.toUpperCase() !== active.loopVarUpper) continue;
      const safetyRel: ">=" | "<=" = active.start > 0 ? ">=" : "<=";
      const safetyRhs = active.start > 0 ? 1 : -1;
      const alarmId = `cegar:${uri}:${lineNum}:${denomRaw}:fdiv`;
      const matchedWarn = existingWarnings.find(
        (w) =>
          w.uri === uri && w.severity === "warning" && (w.line === lineNum || w.code === "F_VERIFY_DIVISION_BY_ZERO"),
      );
      if (matchedWarn) matchedDiagByAlarmId.set(alarmId, matchedWarn);
      uriByAlarmId.set(alarmId, uri);
      alarms.push({
        id: alarmId,
        kind: "div_by_zero",
        nodeId: `line_${lineNum}`,
        line: lineNum,
        message: matchedWarn?.message ?? `Potential Fortran division by zero on '${denomRaw}' at line ${lineNum}.`,
        safetyCondition: [buildRelConstraint(active.loopVarRaw, safetyRel, safetyRhs)],
        variables: [active.loopVarRaw],
        initConstraints,
        transitionConstraints,
      });
    }
  }

  return { alarms, matchedDiagByAlarmId, uriByAlarmId };
}

function extractModelicaUnitsMap(
  inputs: readonly { source: string; language: PolyglotWorkspaceLanguage }[],
): Record<string, string> {
  const units: Record<string, string> = {};
  const unitDeclRe =
    /\b(?:parameter\s+|input\s+|output\s+)?Real\s+([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\bunit\s*=\s*"([^"]+)"[^)]*\)/g;
  for (const f of inputs) {
    if (f.language !== "modelica") continue;
    for (const m of f.source.matchAll(unitDeclRe)) {
      if (m[1] && m[2]) {
        units[m[1]] = m[2];
      }
    }
  }
  return units;
}

function extractUnitBearingAssignments(
  source: string,
  knownUnits: Readonly<Record<string, string>>,
): Array<{ target: string; expr: string; line: number }> {
  const eqs: Array<{ target: string; expr: string; line: number }> = [];
  const lines = source.split(/\r?\n/);
  const assignRe =
    /^\s*(?:(?:double|float|int|real(?:\([^)]*\))?)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^;]+?)\s*;?\s*$/i;
  const knownKeys = new Set(Object.keys(knownUnits));
  if (knownKeys.size === 0) return eqs;

  for (let i = 0; i < lines.length; i++) {
    const clean = (lines[i] ?? "")
      .replace(/\/\/.*$/, "")
      .replace(/!.*$/, "")
      .trim();
    if (!clean || clean.includes("==")) continue;
    const m = assignRe.exec(clean);
    if (!m?.[1] || !m[2]) continue;
    const target = m[1];
    const expr = m[2];
    const rhsVars = expr.match(/\b[A-Za-z_][A-Za-z0-9_]*\b/g) ?? [];
    if (knownKeys.has(target) || rhsVars.some((v) => knownKeys.has(v))) {
      eqs.push({ target, expr, line: i + 1 });
    }
  }
  return eqs;
}

/**
 * Universal Polyglot Workspace Formal Verifier across C, Fortran, Modelica,
 * Verilog, VHDL, PLCopen ST, and SysML v2.
 */
export function verifyPolyglotWorkspace(
  files: readonly PolyglotWorkspaceInputFile[] | ReadonlyMap<string, string>,
  options: PolyglotWorkspaceVerificationOptions = {},
): PolyglotWorkspaceVerificationResult {
  const effectiveLevel: PolyglotVerificationLevel =
    options.level ??
    (options.acsl || options.generateProofManifest || options.dimensionalUnits ? 3 : options.cegar ? 2 : 1);
  const enableInterprocedural = effectiveLevel >= 1;
  const enableOwnership = effectiveLevel >= 1;
  const enableCegar = effectiveLevel >= 2 || Boolean(options.cegar);
  const enableAcsl = effectiveLevel >= 3 || Boolean(options.acsl);
  const enableDimensional = effectiveLevel >= 3 || options.dimensionalUnits !== undefined;
  const enableManifest = effectiveLevel >= 3 || Boolean(options.generateProofManifest);

  const inputs = normalizeWorkspaceInputs(files);
  let summaries = options.summaries ?? new FunctionSummaryRegistry();
  const diagnostics: PolyglotWorkspaceDiagnostic[] = [];
  const diagnosticsByFile = new Map<string, PolyglotWorkspaceDiagnostic[]>();
  const seenDiagKeys = new Set<string>();

  for (const f of inputs) {
    diagnosticsByFile.set(f.uri, []);
  }

  const recordDiag = (diag: PolyglotWorkspaceDiagnostic): void => {
    pushDiag(diagnostics, seenDiagKeys, diag);
    const list = diagnosticsByFile.get(diag.uri);
    if (list) {
      const key = `${diag.uri}:${diag.line}:${diag.code}:${diag.message}`;
      if (!list.some((d) => `${d.uri}:${d.line}:${d.code}:${d.message}` === key)) {
        list.push(diag);
      }
    }
  };

  // ---------------------------------------------------------------------------
  // Phase 1: Index C & Fortran units + C <-> Fortran ABI symbol alias table
  // ---------------------------------------------------------------------------
  const aliasToCanonicalId = new Map<string, string>();
  const canonicalLang = new Map<string, "c" | "fortran">();
  const canonicalAliases = new Map<string, string[]>();

  interface ParsedCUnit {
    readonly canonicalId: string;
    readonly uri: string;
    readonly fnStmt: Extract<CStmt, { kind: "func" }>;
    readonly rawCallees: Array<{ callee: string; args: CExpr[]; line: number }>;
    readonly source: string;
  }

  interface ParsedFortranUnit {
    readonly canonicalId: string;
    readonly uri: string;
    readonly unitNameUpper: string;
    readonly source: string;
    readonly bindCName?: string | undefined;
    readonly baseSummary?: FunctionSummary | undefined;
    readonly resultVar?: string | undefined;
  }

  const cUnits: ParsedCUnit[] = [];
  const bareCFiles: Array<{ uri: string; source: string; stmts: CStmt[] }> = [];
  const fortranUnits: ParsedFortranUnit[] = [];
  const bareFortranFiles: Array<{ uri: string; source: string }> = [];

  for (const file of inputs) {
    if (file.language === "c") {
      try {
        preprocessCSegment(file.source);
        const stmts = parseCStatementsPreservingLines(file.source);
        const fnStmts = stmts.filter((s): s is Extract<CStmt, { kind: "func" }> => s.kind === "func");
        if (fnStmts.length === 0) {
          bareCFiles.push({ uri: file.uri, source: file.source, stmts });
        } else {
          for (const fnStmt of fnStmts) {
            const canonicalId = `c:${fnStmt.name}`;
            const rawCallees: Array<{ callee: string; args: CExpr[]; line: number }> = [];
            collectCCallsInStmts(fnStmt.body, rawCallees);
            const aliases = [fnStmt.name, fnStmt.name.toUpperCase(), fnStmt.name.toLowerCase()];
            canonicalLang.set(canonicalId, "c");
            canonicalAliases.set(canonicalId, aliases);
            for (const al of aliases) aliasToCanonicalId.set(al, canonicalId);
            cUnits.push({ canonicalId, uri: file.uri, fnStmt, rawCallees, source: file.source });
          }
        }
      } catch {
        bareCFiles.push({ uri: file.uri, source: file.source, stmts: [] });
      }
    } else if (file.language === "fortran") {
      const bindInfo = extractFortranBindCNames(file.source);
      const extractedSummaries = extractFortranSummaries(file.source);
      const summaryByUpper = new Map<string, FunctionSummary>();
      for (const es of extractedSummaries) {
        summaryByUpper.set(es.name.toUpperCase(), es);
      }

      const unitSources = splitFortranUnitSources(file.source);
      let parsedModUnitsCount = 0;
      let modUnitResultVars = new Map<string, string | undefined>();
      try {
        const prep = preprocessFortranSegment(file.source);
        const mod = parseFortranModule(prep.lines.join("\n"));
        parsedModUnitsCount = mod.units.size;
        for (const [uName, uAst] of mod.units) {
          modUnitResultVars.set(uName.toUpperCase(), uAst.signature.returnVar);
        }
      } catch {
        modUnitResultVars = new Map();
      }

      const unitNames = new Set<string>([...unitSources.keys(), ...summaryByUpper.keys()]);
      if (unitNames.size === 0 && parsedModUnitsCount === 0) {
        bareFortranFiles.push({ uri: file.uri, source: file.source });
      } else {
        for (const unitUpper of unitNames) {
          const canonicalId = `fortran:${unitUpper}`;
          const unitLower = unitUpper.toLowerCase();
          const bInfo = bindInfo.get(unitUpper);
          const unitSrc = unitSources.get(unitUpper) ?? file.source;
          const aliases = [unitUpper, unitLower, `${unitLower}_`];
          if (bInfo?.bindCName) {
            aliases.push(bInfo.bindCName, bInfo.bindCName.toUpperCase(), bInfo.bindCName.toLowerCase());
          }
          canonicalLang.set(canonicalId, "fortran");
          canonicalAliases.set(canonicalId, aliases);
          for (const al of aliases) {
            if (!aliasToCanonicalId.has(al)) aliasToCanonicalId.set(al, canonicalId);
          }
          fortranUnits.push({
            canonicalId,
            uri: file.uri,
            unitNameUpper: unitUpper,
            source: unitSrc,
            bindCName: bInfo?.bindCName,
            baseSummary: summaryByUpper.get(unitUpper),
            resultVar: modUnitResultVars.get(unitUpper),
          });
        }
      }
    }
  }

  const allKnownAliases = new Set<string>(aliasToCanonicalId.keys());

  // Pre-seed Fortran summaries before the C <-> Fortran fixpoint so C callers see Fortran param contracts immediately
  for (const fu of fortranUnits) {
    const base = fu.baseSummary ?? {
      name: fu.unitNameUpper,
      language: "fortran" as const,
      indexBase: 1 as const,
      params: [],
    };
    const enrichedParams: ParamContract[] = base.params.map((p) => ({
      ...p,
      requiresNonNull: p.requiresNonNull ?? true,
    }));
    const seeded: FunctionSummary = {
      ...base,
      language: "fortran",
      indexBase: 1,
      params: enrichedParams,
    };
    const aliases = canonicalAliases.get(fu.canonicalId) ?? [fu.unitNameUpper];
    for (const al of aliases) {
      summaries.register({ ...seeded, name: al });
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 2: Unified C <-> Fortran InterproceduralFixpointSolver
  // ---------------------------------------------------------------------------
  const nodes: InterproceduralRoutineNode<PolyglotWorkspaceDiagnostic>[] = [];

  for (const cu of cUnits) {
    const callees: string[] = [];
    for (const c of cu.rawCallees) {
      const targetId = aliasToCanonicalId.get(c.callee);
      if (targetId && !callees.includes(targetId)) callees.push(targetId);
    }

    nodes.push({
      id: cu.canonicalId,
      fileUri: cu.uri,
      callees,
      analyze: (reg) => {
        const res = verifyCRoutine([cu.fnStmt], { ...options.cOptions, summaries: reg });
        // Enrich C summaries with `/*@ requires ... */`, math-domain, and array-size preconditions
        new WorkspacePolyglotFfiVerifier(reg).indexCFile(cu.source);
        const fnSummary = reg.get(cu.fnStmt.name) ?? res.summaries.get(cu.fnStmt.name);
        if (fnSummary) {
          const aliases = canonicalAliases.get(cu.canonicalId) ?? [cu.fnStmt.name];
          for (const al of aliases) {
            reg.register({ ...fnSummary, name: al, language: "c", indexBase: 0 });
          }
        }

        const diags: PolyglotWorkspaceDiagnostic[] = res.diagnostics.map((d) => ({
          uri: cu.uri,
          language: "c",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "c-verifier",
          functionName: cu.fnStmt.name,
        }));

        // Cross-language C -> Fortran call-site contract & ABI checks
        const hasFortranCalls = cu.rawCallees.some((c) => {
          const tId = aliasToCanonicalId.get(c.callee);
          return tId !== undefined && canonicalLang.get(tId) === "fortran";
        });
        const bodyRes = hasFortranCalls ? verifyCRoutine(cu.fnStmt.body, { ...options.cOptions, summaries: reg }) : res;

        for (const call of cu.rawCallees) {
          const targetId = aliasToCanonicalId.get(call.callee);
          if (!targetId || canonicalLang.get(targetId) !== "fortran") continue;
          const fortranSummary = reg.get(call.callee) ?? reg.get(call.callee.toUpperCase());
          if (!fortranSummary) continue;

          const argInfos = call.args.map((arg) =>
            evalCArgInfo(arg, bodyRes.intervals, bodyRes.pointers, bodyRes.arrays),
          );

          // 1. Check NULL passed to Fortran reference parameters
          for (let idx = 0; idx < argInfos.length; idx++) {
            const argInfo = argInfos[idx];
            const param = fortranSummary.params[idx];
            if (argInfo?.definitelyNull) {
              diags.push({
                uri: cu.uri,
                language: "c",
                code: "FFI_NULL_VIOLATION",
                severity: "error",
                line: call.line,
                message: `C -> Fortran FFI violation calling '${call.callee}': argument '${param?.name ?? `arg${idx}`}' is NULL, which causes undefined dereference in Fortran.`,
                source: "polyglot-ffi",
                functionName: cu.fnStmt.name,
                ffiCode: "FFI_NULL_VIOLATION",
              });
            }
          }

          // 2. Check &x, &x pointer aliasing across Fortran dummy arguments
          const seenTargets = new Map<string, number>();
          for (let idx = 0; idx < argInfos.length; idx++) {
            const target = argInfos[idx]?.addressTarget;
            if (!target) continue;
            const prevIdx = seenTargets.get(target);
            if (prevIdx !== undefined) {
              diags.push({
                uri: cu.uri,
                language: "c",
                code: "FFI_ALIAS_VIOLATION",
                severity: "warning",
                line: call.line,
                message: `C -> Fortran FFI aliasing hazard calling '${call.callee}': '${target}' passed to both argument ${prevIdx + 1} and argument ${idx + 1}.`,
                source: "polyglot-ffi",
                functionName: cu.fnStmt.name,
                ffiCode: "FFI_ALIAS_VIOLATION",
              });
            } else {
              seenTargets.set(target, idx);
            }
          }

          // 3. Interval, array-size, and 0-based vs 1-based index hazard via verifyFfiBoundaryContract
          const boundaryViolations = verifyFfiBoundaryContract("c", fortranSummary, argInfos);
          for (const v of boundaryViolations) {
            if (v.code === "FFI_NULL_VIOLATION" && argInfos.some((a) => a.definitelyNull)) {
              continue;
            }
            diags.push({
              uri: cu.uri,
              language: "c",
              code: v.code,
              severity: v.severity,
              line: call.line,
              message: v.message,
              source: "polyglot-ffi",
              functionName: cu.fnStmt.name,
              ffiCode: v.code,
            });
          }
        }

        return { summary: fnSummary, diagnostics: diags };
      },
    });
  }

  for (const fu of fortranUnits) {
    const callSites = extractFortranCallSites(fu.source, allKnownAliases);
    const callees: string[] = [];
    for (const cs of callSites) {
      const targetId = aliasToCanonicalId.get(cs.calleeRaw) ?? aliasToCanonicalId.get(cs.calleeRaw.toUpperCase());
      if (targetId && targetId !== fu.canonicalId && !callees.includes(targetId)) {
        callees.push(targetId);
      }
    }

    nodes.push({
      id: fu.canonicalId,
      fileUri: fu.uri,
      callees,
      analyze: (reg) => {
        const diags: PolyglotWorkspaceDiagnostic[] = [];
        const callSiteArgIntervals: Array<{ call: FortranCallSiteRecord; argIvs: NumericalInterval[] }> = [];

        let reportRetIv: NumericalInterval | undefined;
        let reportVarIntervals: Record<string, { low: number; high: number }> = {};

        try {
          const report = verifyFortranSource(fu.source, {
            summaries: reg,
            onCallSite: (calleeUpper, argIvs) => {
              const matched = callSites.find((cs) => cs.calleeRaw.toUpperCase() === calleeUpper);
              if (matched) {
                callSiteArgIntervals.push({ call: matched, argIvs });
              }
            },
          });
          reportVarIntervals = report.variableIntervals;
          const retKey = fu.resultVar ?? fu.unitNameUpper;
          const retBounds =
            report.variableIntervals[retKey] ??
            report.variableIntervals[retKey.toLowerCase()] ??
            report.variableIntervals[retKey.toUpperCase()];
          if (retBounds) {
            reportRetIv = new NumericalInterval(retBounds.low, retBounds.high);
          }

          for (const check of report.checks) {
            if (check.verdict !== "definite_bug" && check.verdict !== "potential_bug") continue;
            diags.push({
              uri: fu.uri,
              language: "fortran",
              code: `F_VERIFY_${String(check.category).toUpperCase()}`,
              severity: check.verdict === "definite_bug" ? "error" : "warning",
              line: check.astNodeId ?? 1,
              message: check.description,
              source: "fortran-verifier",
              functionName: fu.unitNameUpper,
            });
          }
        } catch {
          // Best-effort if Fortran unit contains unsupported constructs
        }

        const contractChecks = analyzeFortranMemoryAndContracts(fu.source);
        for (const check of contractChecks) {
          if (check.verdict !== "definite_bug" && check.verdict !== "potential_bug") continue;
          const lineMatch = /\bon line (\d+)\b/i.exec(check.description);
          const line = check.astNodeId ?? (lineMatch?.[1] ? parseInt(lineMatch[1], 10) : 1);
          diags.push({
            uri: fu.uri,
            language: "fortran",
            code: `F_VERIFY_${String(check.category).toUpperCase()}`,
            severity: check.verdict === "definite_bug" ? "error" : "warning",
            line,
            message: check.description,
            source: "fortran-verifier",
            functionName: fu.unitNameUpper,
          });
        }

        // Cross-language Fortran -> C call-site checks
        for (const cs of callSites) {
          const targetId = aliasToCanonicalId.get(cs.calleeRaw) ?? aliasToCanonicalId.get(cs.calleeRaw.toUpperCase());
          if (!targetId || canonicalLang.get(targetId) !== "c") continue;
          const cSummary =
            reg.get(cs.calleeRaw) ?? reg.get(cs.calleeRaw.toLowerCase()) ?? reg.get(cs.calleeRaw.toUpperCase());
          if (!cSummary) continue;

          const observed = callSiteArgIntervals.find((entry) => entry.call === cs);
          const callerArgs: FfiCallArgInfo[] = cs.args.map((argRaw, idx) => {
            const obsIv = observed?.argIvs[idx];
            if (obsIv && !obsIv.isBottom() && !obsIv.isTop()) {
              return { interval: obsIv };
            }
            if (/^-?[0-9]+(?:\.[0-9]+)?$/.test(argRaw)) {
              return { interval: NumericalInterval.const(parseFloat(argRaw)) };
            }
            const known = reportVarIntervals[argRaw] ?? reportVarIntervals[argRaw.toLowerCase()];
            return known ? { interval: new NumericalInterval(known.low, known.high) } : {};
          });

          const violations = verifyFfiBoundaryContract("fortran", cSummary, callerArgs);
          for (const v of violations) {
            diags.push({
              uri: fu.uri,
              language: "fortran",
              code: v.code,
              severity: v.severity,
              line: cs.line,
              message: v.message,
              source: "polyglot-ffi",
              functionName: fu.unitNameUpper,
              ffiCode: v.code,
            });
          }
        }

        const existingSeed = reg.get(fu.unitNameUpper);
        const updatedSummary: FunctionSummary = {
          name: fu.unitNameUpper,
          language: "fortran",
          indexBase: 1,
          params: existingSeed?.params ?? fu.baseSummary?.params ?? [],
          ...(reportRetIv ? { returnInterval: reportRetIv } : {}),
        };
        const aliases = canonicalAliases.get(fu.canonicalId) ?? [fu.unitNameUpper];
        for (const al of aliases) {
          reg.register({ ...updatedSummary, name: al });
        }

        return { summary: updatedSummary, diagnostics: diags };
      },
    });
  }

  let sccOrder: string[][] = [];
  let iterations = 0;
  let converged = true;

  if (enableInterprocedural) {
    if (nodes.length > 0) {
      const solver = new InterproceduralFixpointSolver<PolyglotWorkspaceDiagnostic>({
        maxSccIterations: options.maxSccIterations,
        wideningThresholds: options.wideningThresholds,
      });
      const solverResult = solver.solve(nodes, summaries);
      summaries = solverResult.summaries;
      sccOrder = solverResult.sccOrder;
      iterations = solverResult.iterations;
      converged = solverResult.converged;

      for (const fileDiags of solverResult.diagnosticsByFile.values()) {
        for (const d of fileDiags) {
          recordDiag(d);
        }
      }
    }
  } else {
    // Level 0: Fast single-file verification without interprocedural SCC solving or FFI summary propagation
    for (const cu of cUnits) {
      const res = verifyCRoutine([cu.fnStmt], options.cOptions);
      for (const d of res.diagnostics) {
        recordDiag({
          uri: cu.uri,
          language: "c",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "c-verifier",
          functionName: cu.fnStmt.name,
        });
      }
    }
    for (const fu of fortranUnits) {
      try {
        const rep = verifyFortranSource(fu.source);
        for (const check of rep.checks) {
          if (check.verdict !== "definite_bug" && check.verdict !== "potential_bug") continue;
          recordDiag({
            uri: fu.uri,
            language: "fortran",
            code: `F_VERIFY_${String(check.category).toUpperCase()}`,
            severity: check.verdict === "definite_bug" ? "error" : "warning",
            line: check.astNodeId ?? 1,
            message: check.description,
            source: "fortran-verifier",
            functionName: fu.unitNameUpper,
          });
        }
      } catch {
        // Ignore unsupported syntax on fast level-0 pass
      }
      const contractChecks = analyzeFortranMemoryAndContracts(fu.source);
      for (const check of contractChecks) {
        if (check.verdict !== "definite_bug" && check.verdict !== "potential_bug") continue;
        const lineMatch = /\bon line (\d+)\b/i.exec(check.description);
        const line = check.astNodeId ?? (lineMatch?.[1] ? parseInt(lineMatch[1], 10) : 1);
        recordDiag({
          uri: fu.uri,
          language: "fortran",
          code: `F_VERIFY_${String(check.category).toUpperCase()}`,
          severity: check.verdict === "definite_bug" ? "error" : "warning",
          line,
          message: check.description,
          source: "fortran-verifier",
          functionName: fu.unitNameUpper,
        });
      }
    }
  }

  // Handle bare C & Fortran snippets without routine headers
  for (const bc of bareCFiles) {
    const res = verifyCRoutine(bc.stmts.length > 0 ? bc.stmts : bc.source, {
      ...options.cOptions,
      summaries: enableInterprocedural ? summaries : undefined,
    });
    for (const d of res.diagnostics) {
      recordDiag({
        uri: bc.uri,
        language: "c",
        code: d.code,
        severity: d.severity,
        line: d.line,
        message: d.message,
        source: "c-verifier",
      });
    }
  }
  for (const bf of bareFortranFiles) {
    const checks = analyzeFortranMemoryAndContracts(bf.source);
    for (const check of checks) {
      if (check.verdict !== "definite_bug" && check.verdict !== "potential_bug") continue;
      const lineMatch = /\bon line (\d+)\b/i.exec(check.description);
      const line = check.astNodeId ?? (lineMatch?.[1] ? parseInt(lineMatch[1], 10) : 1);
      recordDiag({
        uri: bf.uri,
        language: "fortran",
        code: `F_VERIFY_${String(check.category).toUpperCase()}`,
        severity: check.verdict === "definite_bug" ? "error" : "warning",
        line,
        message: check.description,
        source: "fortran-verifier",
      });
    }
  }

  // Level 1+: Rust-like Ownership & Borrow checking for C & Fortran
  if (enableOwnership) {
    for (const cu of cUnits) {
      try {
        const own = analyzeCOwnershipAndBorrows([cu.fnStmt], cu.fnStmt.name);
        for (const v of own.violations) {
          recordDiag({
            uri: cu.uri,
            language: "c",
            code: v.code,
            severity: v.severity,
            line: v.line,
            message: v.message,
            source: "c-ownership",
            functionName: cu.fnStmt.name,
          });
        }
      } catch {
        // Best-effort ownership check
      }
    }
    for (const bc of bareCFiles) {
      if (bc.stmts.length === 0) continue;
      try {
        const own = analyzeCOwnershipAndBorrows(bc.stmts);
        for (const v of own.violations) {
          recordDiag({
            uri: bc.uri,
            language: "c",
            code: v.code,
            severity: v.severity,
            line: v.line,
            message: v.message,
            source: "c-ownership",
          });
        }
      } catch {
        // Best-effort ownership check
      }
    }
    for (const fu of fortranUnits) {
      try {
        const own = analyzeFortranOwnershipAndBorrows(fu.source, fu.unitNameUpper);
        for (const v of own.violations) {
          recordDiag({
            uri: fu.uri,
            language: "fortran",
            code: v.code,
            severity: v.severity,
            line: v.line,
            message: v.message,
            source: "fortran-ownership",
            functionName: fu.unitNameUpper,
          });
        }
      } catch {
        // Best-effort ownership check
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Phase 3: Modelica (with shared C/Fortran summaries), Verilog, VHDL, PLC, SysML2
  // ---------------------------------------------------------------------------
  for (const file of inputs) {
    if (file.language === "modelica") {
      const rep = verifyModelicaEquationDomains(file.source, { externalSummaries: summaries });
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "modelica",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: d.code === "MO_FFI_CONTRACT_VIOLATION" ? "polyglot-ffi" : "modelica-verifier",
        });
      }
    } else if (file.language === "verilog") {
      const rep = verifyVerilogModule(file.source);
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "verilog",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "verilog-verifier",
        });
      }
    } else if (file.language === "vhdl") {
      const rep = verifyVhdlArchitecture(file.source);
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "vhdl",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "vhdl-verifier",
        });
      }
    } else if (file.language === "plcopen") {
      const rep = verifyPlcStructuredText(file.source);
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "plcopen",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "plcopen-verifier",
        });
      }
    } else if (file.language === "sysml2") {
      const rep = verifySysmlStateMachineGuards(file.source);
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "sysml2",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "sysml2-guard-verifier",
        });
      }
    } else if (file.language === "lustre") {
      const rep = verifyLustreModule(file.source);
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "lustre",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "lustre-verifier",
        });
      }
    } else if (file.language === "can-dbc") {
      const rep = verifyDbcFormal(file.source);
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "can-dbc",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "can-dbc-verifier",
        });
      }
    } else if (file.language === "asm") {
      const rep = verifyAsmFormal(file.source);
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "asm",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "asm-formal",
        });
      }
    } else if (file.language === "arinc429") {
      const rep = verifyArinc429Formal(file.source);
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "arinc429",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "arinc429-formal",
        });
      }
    } else if (file.language === "c37118") {
      const rep = verifyC37118Formal(file.source);
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "c37118",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "c37118-formal",
        });
      }
    } else if (file.language === "gcode") {
      const rep = verifyGcodeFormal(file.source);
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "gcode",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "gcode-formal",
        });
      }
    } else if (file.language === "simulink") {
      const rep = verifySimulinkFormal(file.source);
      for (const d of rep.diagnostics) {
        recordDiag({
          uri: file.uri,
          language: "simulink",
          code: d.code,
          severity: d.severity,
          line: d.line,
          message: d.message,
          source: "simulink-formal",
        });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Level 2+: Generic CFG -> CHC CEGAR Refinement (Orange -> Green / Red)
  // ---------------------------------------------------------------------------
  let cegarReport: CegarRefinementReport | undefined;
  if (enableCegar) {
    const alarms: CfgAlarmSpec[] = [];
    const matchedDiagByAlarmId = new Map<string, PolyglotWorkspaceDiagnostic>();
    const uriByAlarmId = new Map<string, string>();
    const warningsSnapshot = diagnostics.filter((d) => d.severity === "warning");

    const uriLangMap = new Map(inputs.map((f) => [f.uri, f.language] as const));

    for (const file of inputs) {
      if (file.language === "c") {
        let stmts: CStmt[] = [];
        try {
          stmts = parseCStatementsPreservingLines(file.source);
        } catch {
          continue;
        }
        const extracted = extractCAlarmSpecsFromStmts(file.uri, stmts, warningsSnapshot);
        for (const a of extracted.alarms) alarms.push(a);
        for (const [k, v] of extracted.matchedDiagByAlarmId) matchedDiagByAlarmId.set(k, v);
        for (const [k, v] of extracted.uriByAlarmId) uriByAlarmId.set(k, v);
      } else if (file.language === "fortran") {
        const extracted = extractFortranAlarmSpecsFromSource(file.uri, file.source, warningsSnapshot);
        for (const a of extracted.alarms) alarms.push(a);
        for (const [k, v] of extracted.matchedDiagByAlarmId) matchedDiagByAlarmId.set(k, v);
        for (const [k, v] of extracted.uriByAlarmId) uriByAlarmId.set(k, v);
      }
    }

    cegarReport = runCegarRefinement(alarms);

    const dischargedDiags = new Set<PolyglotWorkspaceDiagnostic>();
    const upgradedMessages = new Map<PolyglotWorkspaceDiagnostic, string>();

    for (const outcome of cegarReport.outcomes) {
      const matched = matchedDiagByAlarmId.get(outcome.alarmId);
      if (outcome.status === "discharged" && matched) {
        dischargedDiags.add(matched);
      } else if (outcome.status === "witnessed") {
        const witnessSuffix = outcome.counterexample ? ` [CHC witness: ${JSON.stringify(outcome.counterexample)}]` : "";
        if (matched) {
          upgradedMessages.set(matched, `${matched.message}${witnessSuffix}`);
        } else {
          const alarm = alarms.find((a) => a.id === outcome.alarmId);
          const uri = uriByAlarmId.get(outcome.alarmId);
          if (alarm && uri) {
            const lang = uriLangMap.get(uri) ?? "c";
            const code =
              alarm.kind === "array_oob"
                ? lang === "fortran"
                  ? "F_VERIFY_ARRAY_BOUNDS"
                  : "C_VERIFY_ARRAY_OUT_OF_BOUNDS"
                : lang === "fortran"
                  ? "F_VERIFY_DIVISION_BY_ZERO"
                  : "C_VERIFY_DIV_BY_ZERO";
            recordDiag({
              uri,
              language: lang,
              code,
              severity: "error",
              line: alarm.line,
              message: `${alarm.message}${witnessSuffix}`,
              source: "chc-cegar",
            });
          }
        }
      }
    }

    if (dischargedDiags.size > 0 || upgradedMessages.size > 0) {
      const transform = (list: PolyglotWorkspaceDiagnostic[]): PolyglotWorkspaceDiagnostic[] =>
        list
          .filter((d) => !dischargedDiags.has(d))
          .map((d) => {
            const nextMsg = upgradedMessages.get(d);
            return nextMsg !== undefined ? { ...d, severity: "error" as const, message: nextMsg } : d;
          });
      const updatedAll = transform(diagnostics);
      diagnostics.length = 0;
      diagnostics.push(...updatedAll);
      for (const [fUri, list] of diagnosticsByFile.entries()) {
        diagnosticsByFile.set(fUri, transform(list));
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Level 3+: Inline ACSL Contracts + Dimensional Consistency + Proof Manifest
  // ---------------------------------------------------------------------------
  let acslResults: AcslVerificationResult[] | undefined;
  if (enableAcsl) {
    acslResults = [];
    for (const file of inputs) {
      if (file.language !== "c" && file.language !== "fortran") continue;
      try {
        const acslRes = verifyAcslContracts(file.source, file.language);
        if (acslRes.contractsChecked > 0 || acslRes.diagnostics.length > 0) {
          acslResults.push(acslRes);
        }
        for (const ad of acslRes.diagnostics) {
          recordDiag({
            uri: file.uri,
            language: file.language,
            code: ad.code,
            severity: ad.severity === "error" ? "error" : "warning",
            line: ad.line,
            message: ad.message,
            source: "acsl-verifier",
          });
        }
      } catch {
        // Best-effort ACSL checking
      }
    }
  }

  if (enableDimensional) {
    const busUnits: Record<string, string> = {};
    for (const file of inputs) {
      if (file.language === "can-dbc") {
        Object.assign(busUnits, extractDbcSignalUnits(file.source));
      } else if (file.language === "arinc429") {
        Object.assign(busUnits, extractArinc429SignalUnits(file.source));
      } else if (file.language === "c37118") {
        Object.assign(busUnits, extractC37118SignalUnits(file.source));
      }
    }
    const unitsMap: Record<string, string> = {
      ...extractModelicaUnitsMap(inputs),
      ...busUnits,
      ...(options.dimensionalUnits ?? {}),
    };
    if (Object.keys(unitsMap).length > 0) {
      for (const file of inputs) {
        if (file.language !== "c" && file.language !== "fortran") continue;
        const eqs = extractUnitBearingAssignments(file.source, unitsMap);
        if (eqs.length === 0) continue;
        const dimRes = verifyDimensionalConsistency(unitsMap, eqs);
        for (const dd of dimRes.mismatches) {
          recordDiag({
            uri: file.uri,
            language: file.language,
            code: dd.code,
            severity: "error",
            line: dd.line,
            message: dd.message,
            source: "dimensional-verifier",
          });
        }
      }
    }
  }

  let proofManifest: DigitalThreadProofManifest | undefined;
  if (enableManifest) {
    const items: ProofManifestItem[] = inputs.map((file) => {
      const fileDiags = diagnosticsByFile.get(file.uri) ?? [];
      const hasError = fileDiags.some((d) => d.severity === "error");
      const domain: ProofManifestItem["domain"] =
        file.language === "modelica" ? "modelica" : file.language === "sysml2" ? "sysml" : "formal_proof";
      return {
        domain,
        identifier: file.uri,
        sha256: ProofManifestGenerator.hashContent(file.source),
        verificationStatus: hasError ? "FALSIFIED" : "CERTIFIED_SAFE",
        engine: `polyglot-level-${effectiveLevel}`,
        rigor: "rigorous",
      };
    });
    proofManifest = ProofManifestGenerator.generateManifest(items);
  }

  return {
    verified: diagnostics.length === 0,
    level: effectiveLevel,
    totalDiagnostics: diagnostics.length,
    diagnostics,
    diagnosticsByFile,
    summaries,
    sccOrder,
    iterations,
    converged,
    ...(cegarReport !== undefined ? { cegarReport } : {}),
    ...(acslResults !== undefined ? { acslResults } : {}),
    ...(proofManifest !== undefined ? { proofManifest } : {}),
  };
}
