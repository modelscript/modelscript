// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Multi-File Interprocedural Workspace Verifier for C Translation Units.
 *
 * Parses all `.c` files via `parseCScript`, extracts function definitions and
 * cross-file call edges, runs `InterproceduralFixpointSolver` bottom-up across
 * SCCs (iterating mutually-recursive SCCs to fixpoint with widening), and
 * propagates return intervals and pointer nullability across `.c` files.
 */

import {
  FunctionSummaryRegistry,
  InterproceduralFixpointSolver,
  type InterproceduralRoutineNode,
} from "@modelscript/runtime";
import { parseCScript, type CExpr, type CStmt } from "../ast.js";
import { preprocessCSegment } from "../preprocessor.js";
import { verifyCRoutine, type CVerificationDiagnostic, type CVerificationOptions } from "./verifier.js";

export interface CWorkspaceFile {
  readonly uri: string;
  readonly source: string;
}

export interface CWorkspaceDiagnostic extends CVerificationDiagnostic {
  readonly uri: string;
  readonly functionName?: string | undefined;
}

export interface CWorkspaceVerificationOptions extends CVerificationOptions {
  /** Maximum widening iterations per cyclic SCC (default: 8). */
  readonly maxSccIterations?: number | undefined;
  /** Optional widening thresholds passed to `InterproceduralFixpointSolver`. */
  readonly wideningThresholds?: readonly number[] | undefined;
}

export interface CWorkspaceVerificationResult {
  readonly verified: boolean;
  readonly diagnostics: CWorkspaceDiagnostic[];
  readonly diagnosticsByFile: Map<string, CWorkspaceDiagnostic[]>;
  readonly summaries: FunctionSummaryRegistry;
  readonly sccOrder: string[][];
  readonly iterations: number;
  readonly converged: boolean;
}

function collectCalleesFromExpr(expr: CExpr | undefined, out: Set<string>): void {
  if (!expr) return;
  switch (expr.kind) {
    case "call":
      out.add(expr.callee);
      for (const arg of expr.args) collectCalleesFromExpr(arg, out);
      break;
    case "math":
      for (const arg of expr.args) collectCalleesFromExpr(arg, out);
      break;
    case "binary":
      collectCalleesFromExpr(expr.left, out);
      collectCalleesFromExpr(expr.right, out);
      break;
    case "unary":
    case "cast":
    case "deref":
      collectCalleesFromExpr(expr.expr, out);
      break;
    case "addressof":
      collectCalleesFromExpr(expr.target, out);
      break;
    case "member":
      collectCalleesFromExpr(expr.object, out);
      break;
    case "subscript":
      collectCalleesFromExpr(expr.indexExpr, out);
      break;
    case "ternary":
      collectCalleesFromExpr(expr.cond, out);
      collectCalleesFromExpr(expr.thenExpr, out);
      collectCalleesFromExpr(expr.elseExpr, out);
      break;
    default:
      break;
  }
}

function collectCalleesFromStmts(stmts: readonly CStmt[], out: Set<string>): void {
  for (const stmt of stmts) {
    switch (stmt.kind) {
      case "call":
        out.add(stmt.callee);
        for (const arg of stmt.args) collectCalleesFromExpr(arg, out);
        break;
      case "assign":
        if (stmt.target.type === "subscript") {
          collectCalleesFromExpr(stmt.target.indexExpr, out);
        }
        collectCalleesFromExpr(stmt.expr, out);
        break;
      case "decl":
        collectCalleesFromExpr(stmt.init, out);
        if (stmt.initElements) {
          for (const el of stmt.initElements) collectCalleesFromExpr(el, out);
        }
        break;
      case "return":
        collectCalleesFromExpr(stmt.expr, out);
        break;
      case "if":
        collectCalleesFromExpr(stmt.condition, out);
        collectCalleesFromStmts(stmt.thenBody, out);
        if (stmt.elseBody) collectCalleesFromStmts(stmt.elseBody, out);
        break;
      case "while":
        collectCalleesFromExpr(stmt.condition, out);
        collectCalleesFromStmts(stmt.body, out);
        break;
      case "for":
        if (stmt.init) collectCalleesFromStmts([stmt.init], out);
        collectCalleesFromExpr(stmt.condition, out);
        if (stmt.step) collectCalleesFromStmts([stmt.step], out);
        collectCalleesFromStmts(stmt.body, out);
        break;
      case "switch":
        collectCalleesFromExpr(stmt.expr, out);
        for (const c of stmt.cases) {
          for (const v of c.values) collectCalleesFromExpr(v, out);
          collectCalleesFromStmts(c.body, out);
        }
        break;
      case "block":
      case "func":
        collectCalleesFromStmts(stmt.body, out);
        break;
      case "break":
      case "continue":
        break;
    }
  }
}

interface ParsedCFileInfo {
  readonly uri: string;
  readonly numRealStates?: number | undefined;
  readonly numIntStates?: number | undefined;
  readonly globalDecls: CStmt[];
  readonly topExecStmts: CStmt[];
  readonly functions: Extract<CStmt, { kind: "func" }>[];
}

function parseCWorkspaceFile(file: CWorkspaceFile, options: CWorkspaceVerificationOptions): ParsedCFileInfo {
  const prep = preprocessCSegment(file.source);
  const numRealStates = options.numRealStates ?? (prep.numRealStates > 0 ? prep.numRealStates : undefined);
  const numIntStates = options.numIntStates ?? (prep.numIntStates > 0 ? prep.numIntStates : undefined);

  const preservedLines = file.source
    .split(/\r?\n/)
    .map((line) => (line.trim().startsWith("#") ? "" : line))
    .join("\n");
  const stmts = parseCScript(preservedLines);

  const globalDecls: CStmt[] = [];
  const topExecStmts: CStmt[] = [];
  const functions: Extract<CStmt, { kind: "func" }>[] = [];

  for (const stmt of stmts) {
    if (stmt.kind === "func") {
      functions.push(stmt);
    } else if (stmt.kind === "decl") {
      globalDecls.push(stmt);
    } else {
      topExecStmts.push(stmt);
    }
  }

  return {
    uri: file.uri,
    numRealStates,
    numIntStates,
    globalDecls,
    topExecStmts,
    functions,
  };
}

function deduplicateDiagnostics(diags: readonly CWorkspaceDiagnostic[]): CWorkspaceDiagnostic[] {
  const seen = new Set<string>();
  const out: CWorkspaceDiagnostic[] = [];
  for (const d of diags) {
    const key = `${d.uri}:${d.code}:${d.line}:${d.col}:${d.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(d);
  }
  return out;
}

/**
 * Verifies a workspace of C translation units interprocedurally.
 */
export function verifyCWorkspace(
  files: readonly CWorkspaceFile[],
  options: CWorkspaceVerificationOptions = {},
): CWorkspaceVerificationResult {
  const parsedFiles = files.map((file) => parseCWorkspaceFile(file, options));

  const nameCounts = new Map<string, number>();
  for (const pf of parsedFiles) {
    for (const fn of pf.functions) {
      nameCounts.set(fn.name, (nameCounts.get(fn.name) ?? 0) + 1);
    }
  }

  const nodes: InterproceduralRoutineNode<CWorkspaceDiagnostic>[] = [];

  for (const pf of parsedFiles) {
    for (const fn of pf.functions) {
      const callees = new Set<string>();
      collectCalleesFromStmts(fn.body, callees);
      const isUnique = (nameCounts.get(fn.name) ?? 0) === 1;
      const nodeId = isUnique ? fn.name : `${pf.uri}::${fn.name}`;

      nodes.push({
        id: nodeId,
        summaryName: fn.name,
        fileUri: pf.uri,
        callees: Array.from(callees),
        analyze: (summaries: FunctionSummaryRegistry) => {
          const astForFn = [...pf.globalDecls, fn];
          const res = verifyCRoutine(astForFn, {
            ...options,
            ...(pf.numRealStates !== undefined ? { numRealStates: pf.numRealStates } : {}),
            ...(pf.numIntStates !== undefined ? { numIntStates: pf.numIntStates } : {}),
            summaries,
          });
          const diagnostics: CWorkspaceDiagnostic[] = res.diagnostics.map((d) => ({
            ...d,
            uri: pf.uri,
            functionName: fn.name,
          }));
          return {
            summary: res.summaries.get(fn.name),
            diagnostics,
          };
        },
      });
    }

    if (pf.topExecStmts.length > 0 || (pf.functions.length === 0 && pf.globalDecls.length > 0)) {
      const callees = new Set<string>();
      collectCalleesFromStmts(pf.topExecStmts, callees);
      collectCalleesFromStmts(pf.globalDecls, callees);
      nodes.push({
        id: `${pf.uri}::__top__`,
        fileUri: pf.uri,
        callees: Array.from(callees),
        analyze: (summaries: FunctionSummaryRegistry) => {
          const res = verifyCRoutine([...pf.globalDecls, ...pf.topExecStmts], {
            ...options,
            ...(pf.numRealStates !== undefined ? { numRealStates: pf.numRealStates } : {}),
            ...(pf.numIntStates !== undefined ? { numIntStates: pf.numIntStates } : {}),
            summaries,
          });
          const diagnostics: CWorkspaceDiagnostic[] = res.diagnostics.map((d) => ({
            ...d,
            uri: pf.uri,
          }));
          return { diagnostics };
        },
      });
    }
  }

  const solver = new InterproceduralFixpointSolver<CWorkspaceDiagnostic>({
    maxSccIterations: options.maxSccIterations,
    wideningThresholds: options.wideningThresholds,
  });

  const fixpointResult = solver.solve(nodes, options.summaries);

  const diagnosticsByFile = new Map<string, CWorkspaceDiagnostic[]>();
  for (const file of files) {
    const raw = fixpointResult.diagnosticsByFile.get(file.uri) ?? [];
    diagnosticsByFile.set(file.uri, deduplicateDiagnostics(raw));
  }

  const allDiagnostics: CWorkspaceDiagnostic[] = [];
  for (const fileDiags of diagnosticsByFile.values()) {
    allDiagnostics.push(...fileDiags);
  }

  return {
    verified: allDiagnostics.length === 0,
    diagnostics: allDiagnostics,
    diagnosticsByFile,
    summaries: fixpointResult.summaries,
    sccOrder: fixpointResult.sccOrder,
    iterations: fixpointResult.iterations,
    converged: fixpointResult.converged,
  };
}
