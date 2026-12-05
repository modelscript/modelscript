// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Multi-File Interprocedural Workspace Verifier for Fortran Programs & Modules.
 *
 * Extracts `SUBROUTINE` / `FUNCTION` / `PROGRAM` units and `CALL` / function-call
 * edges across `.f90` / `.f` files, decomposes the workspace call graph with Tarjan's
 * SCCs, runs `InterproceduralFixpointSolver` bottom-up (iterating mutually-recursive
 * SCCs to fixpoint with widening), and performs top-down `inputBounds` propagation
 * from callers to callees alongside `analyzeFortranMemoryAndContracts`.
 */

import {
  FunctionSummaryRegistry,
  InterproceduralFixpointSolver,
  type FunctionSummary,
  type InterproceduralRoutineNode,
  type RTECheckResult,
} from "@modelscript/formal";
import { NumericalInterval } from "@modelscript/runtime";
import { parseFortranModule, type FortranUnitAst } from "../ast.js";
import { preprocessFortranSegment } from "../preprocessor.js";
import { verifyFortranSource, type FortranVerificationOptions, type FortranVerificationReport } from "./verifier.js";

export interface FortranWorkspaceFile {
  readonly uri: string;
  readonly source: string;
}

export interface FortranWorkspaceDiagnostic {
  readonly uri: string;
  readonly routineName: string;
  readonly check: RTECheckResult;
}

export interface FortranWorkspaceVerificationOptions extends FortranVerificationOptions {
  /** Maximum widening iterations per cyclic SCC (default: 8). */
  readonly maxSccIterations?: number | undefined;
  /** Optional widening thresholds passed to `InterproceduralFixpointSolver`. */
  readonly wideningThresholds?: readonly number[] | undefined;
}

export interface FortranWorkspaceVerificationResult {
  readonly verified: boolean;
  readonly definiteBugCount: number;
  readonly potentialBugCount: number;
  readonly provenSafeCount: number;
  readonly diagnostics: FortranWorkspaceDiagnostic[];
  readonly diagnosticsByFile: Map<string, FortranWorkspaceDiagnostic[]>;
  readonly reportsByRoutine: Map<string, FortranVerificationReport>;
  readonly summaries: FunctionSummaryRegistry;
  readonly sccOrder: string[][];
  readonly iterations: number;
  readonly converged: boolean;
}

interface ParsedFortranUnitInfo {
  readonly id: string;
  readonly upperName: string;
  readonly uri: string;
  readonly unit: FortranUnitAst;
  readonly paddedSource: string;
  readonly moduleConstants: Record<string, number>;
  readonly numRealStates?: number | undefined;
  readonly numIntStates?: number | undefined;
}

function getCaseInsensitiveInterval(
  intervals: Record<string, { low: number; high: number }>,
  name: string,
): NumericalInterval | undefined {
  const exact = intervals[name] ?? intervals[name.toLowerCase()] ?? intervals[name.toUpperCase()];
  if (!exact) return undefined;
  return new NumericalInterval(exact.low, exact.high);
}

function isCallSiteBounded(iv: NumericalInterval): boolean {
  return !iv.isBottom() && !iv.isTop() && Number.isFinite(iv.low) && Number.isFinite(iv.high);
}

function boundsMapEqual(
  a: Record<string, [number, number]> | undefined,
  b: Record<string, [number, number]> | undefined,
): boolean {
  const keysA = a ? Object.keys(a) : [];
  const keysB = b ? Object.keys(b) : [];
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    const va = a?.[k];
    const vb = b?.[k];
    if (!va || !vb || va[0] !== vb[0] || va[1] !== vb[1]) return false;
  }
  return true;
}

function filterBugDiagnostics(
  uri: string,
  routineName: string,
  checks: readonly RTECheckResult[],
): FortranWorkspaceDiagnostic[] {
  const out: FortranWorkspaceDiagnostic[] = [];
  for (const check of checks) {
    if (check.verdict === "definite_bug" || check.verdict === "potential_bug") {
      out.push({ uri, routineName, check });
    }
  }
  return out;
}

/**
 * Verifies a workspace of Fortran files interprocedurally across `SUBROUTINE`,
 * `FUNCTION`, and `PROGRAM` units.
 */
export function verifyFortranWorkspace(
  files: readonly FortranWorkspaceFile[],
  options: FortranWorkspaceVerificationOptions = {},
): FortranWorkspaceVerificationResult {
  const parsedUnits: ParsedFortranUnitInfo[] = [];
  const externalUnits = new Map<string, FortranUnitAst>();

  let mainScriptCount = 0;
  const parsedModules = files.map((file) => {
    const prep = preprocessFortranSegment(file.source);
    const hasDirectives = /^\s*#/m.test(file.source) || /\$#DIM/i.test(file.source);
    const cleanSource = hasDirectives ? prep.lines.join("\n") : file.source;
    const moduleAst = parseFortranModule(cleanSource);
    const cleanLines = cleanSource.split(/\r?\n/);
    for (const u of moduleAst.units.values()) {
      if (u.kind === "script" && u.name.toUpperCase() === "MAIN") {
        mainScriptCount += 1;
      }
    }
    return {
      uri: file.uri,
      prep,
      cleanLines,
      moduleAst,
    };
  });

  for (const pm of parsedModules) {
    for (const unit of pm.moduleAst.units.values()) {
      const upperName = unit.name.toUpperCase();
      const id = unit.kind === "script" && upperName === "MAIN" && mainScriptCount > 1 ? `${pm.uri}::MAIN` : upperName;
      const paddedSource =
        "\n".repeat(Math.max(0, unit.startLine - 1)) +
        pm.cleanLines.slice(Math.max(0, unit.startLine - 1), unit.endLine).join("\n");

      const info: ParsedFortranUnitInfo = {
        id,
        upperName,
        uri: pm.uri,
        unit,
        paddedSource,
        moduleConstants: pm.moduleAst.moduleConstants,
        numRealStates: options.numRealStates ?? (pm.prep.numRealStates > 0 ? pm.prep.numRealStates : undefined),
        numIntStates: options.numIntStates ?? (pm.prep.numIntStates > 0 ? pm.prep.numIntStates : undefined),
      };
      parsedUnits.push(info);
      externalUnits.set(upperName, unit);
    }
  }

  const unitById = new Map<string, ParsedFortranUnitInfo>();
  for (const u of parsedUnits) {
    unitById.set(u.id, u);
  }

  const subroutineOutputIntervals = new Map<string, Map<number, NumericalInterval>>();
  const reportsByRoutine = new Map<string, FortranVerificationReport>();
  const callSiteBoundsByUnit = new Map<string, Map<number, NumericalInterval>>();

  function recordCallSite(calleeUpper: string, argIntervals: NumericalInterval[]): void {
    let byIndex = callSiteBoundsByUnit.get(calleeUpper);
    if (!byIndex) {
      byIndex = new Map<number, NumericalInterval>();
      callSiteBoundsByUnit.set(calleeUpper, byIndex);
    }
    for (let i = 0; i < argIntervals.length; i++) {
      const iv = argIntervals[i];
      if (!iv || !isCallSiteBounded(iv)) continue;
      const existing = byIndex.get(i);
      byIndex.set(i, existing ? existing.join(iv) : iv);
    }
  }

  function analyzeUnit(
    info: ParsedFortranUnitInfo,
    summaries: FunctionSummaryRegistry,
    inputBoundsOverride?: Record<string, [number, number]>,
  ): { summary: FunctionSummary; report: FortranVerificationReport; diagnostics: FortranWorkspaceDiagnostic[] } {
    const mergedInputBounds: Record<string, [number, number]> | undefined =
      inputBoundsOverride || options.inputBounds
        ? {
            ...(inputBoundsOverride ?? {}),
            ...(options.inputBounds ?? {}),
          }
        : undefined;

    const report = verifyFortranSource(info.paddedSource, {
      ...options,
      ...(mergedInputBounds ? { inputBounds: mergedInputBounds } : {}),
      ...(info.numRealStates !== undefined ? { numRealStates: info.numRealStates } : {}),
      ...(info.numIntStates !== undefined ? { numIntStates: info.numIntStates } : {}),
      summaries,
      externalUnits,
      subroutineOutputIntervals,
      moduleConstants: info.moduleConstants,
      onCallSite: recordCallSite,
    });

    reportsByRoutine.set(info.id, report);

    const outMap = new Map<number, NumericalInterval>();
    info.unit.signature.args.forEach((paramName, idx) => {
      const isOutputOrUnspecified =
        info.unit.signature.outputs.some((o) => o.toLowerCase() === paramName.toLowerCase()) ||
        !info.unit.signature.inputs.some((i) => i.toLowerCase() === paramName.toLowerCase());
      if (!isOutputOrUnspecified) return;
      const iv = getCaseInsensitiveInterval(report.variableIntervals, paramName);
      if (iv) {
        outMap.set(idx, iv);
      }
    });
    if (outMap.size > 0) {
      subroutineOutputIntervals.set(info.upperName, outMap);
    }

    let returnInterval: NumericalInterval | undefined;
    if (info.unit.kind === "function") {
      const retVar = info.unit.returnVar ?? info.unit.name;
      returnInterval = getCaseInsensitiveInterval(report.variableIntervals, retVar) ?? NumericalInterval.ZERO;
    } else {
      returnInterval = NumericalInterval.ZERO;
    }

    const summary: FunctionSummary = {
      name: info.upperName,
      language: "fortran",
      indexBase: 1,
      params: info.unit.signature.args.map((paramName, idx) => ({
        name: paramName,
        index: idx,
      })),
      returnInterval,
    };

    return {
      summary,
      report,
      diagnostics: filterBugDiagnostics(info.uri, info.unit.name, report.checks),
    };
  }

  const nodes: InterproceduralRoutineNode<FortranWorkspaceDiagnostic>[] = parsedUnits.map((info) => ({
    id: info.id,
    summaryName: info.upperName,
    fileUri: info.uri,
    callees: info.unit.calledRoutines,
    analyze: (summaries: FunctionSummaryRegistry) => {
      const { summary, diagnostics } = analyzeUnit(info, summaries);
      return { summary, diagnostics };
    },
  }));

  const solver = new InterproceduralFixpointSolver<FortranWorkspaceDiagnostic>({
    maxSccIterations: options.maxSccIterations,
    wideningThresholds: options.wideningThresholds,
  });

  const fixpointResult = solver.solve(nodes, options.summaries);

  // Top-down caller -> callee inputBounds propagation pass for cross-file call sites
  const appliedInputBounds = new Map<string, Record<string, [number, number]>>();
  const reverseSccs = [...fixpointResult.sccOrder].reverse();

  for (let round = 0; round < 3; round++) {
    let anyUpdated = false;
    for (const scc of reverseSccs) {
      for (const unitId of scc) {
        const info = unitById.get(unitId);
        if (!info) continue;
        const callSiteByIdx = callSiteBoundsByUnit.get(info.upperName);
        if (!callSiteByIdx || callSiteByIdx.size === 0) continue;

        const propagated: Record<string, [number, number]> = {};
        info.unit.signature.args.forEach((paramName, idx) => {
          const isOutputOnly =
            info.unit.signature.outputs.some((o) => o.toLowerCase() === paramName.toLowerCase()) &&
            !info.unit.signature.inputs.some((i) => i.toLowerCase() === paramName.toLowerCase());
          if (isOutputOnly) return;

          const hasUserOverride =
            options.inputBounds?.[paramName] !== undefined ||
            options.inputBounds?.[paramName.toLowerCase()] !== undefined ||
            options.inputBounds?.[paramName.toUpperCase()] !== undefined;
          if (hasUserOverride) return;

          const iv = callSiteByIdx.get(idx);
          if (iv && isCallSiteBounded(iv)) {
            propagated[paramName] = [iv.low, iv.high];
          }
        });

        if (Object.keys(propagated).length === 0) continue;
        const prevApplied = appliedInputBounds.get(info.id);
        if (boundsMapEqual(prevApplied, propagated)) continue;

        appliedInputBounds.set(info.id, propagated);
        const { summary } = analyzeUnit(info, fixpointResult.summaries, propagated);
        fixpointResult.summaries.register(summary);
        anyUpdated = true;
      }
    }
    if (!anyUpdated) break;
  }

  const diagnosticsByFile = new Map<string, FortranWorkspaceDiagnostic[]>();
  for (const file of files) {
    diagnosticsByFile.set(file.uri, []);
  }

  let definiteBugCount = 0;
  let potentialBugCount = 0;
  let provenSafeCount = 0;
  const allDiagnostics: FortranWorkspaceDiagnostic[] = [];

  for (const info of parsedUnits) {
    const report = reportsByRoutine.get(info.id);
    if (!report) continue;
    definiteBugCount += report.definiteBugCount;
    potentialBugCount += report.potentialBugCount;
    provenSafeCount += report.provenSafeCount;

    const unitDiags = filterBugDiagnostics(info.uri, info.unit.name, report.checks);
    allDiagnostics.push(...unitDiags);
    const bucket = diagnosticsByFile.get(info.uri);
    if (bucket) {
      bucket.push(...unitDiags);
    } else {
      diagnosticsByFile.set(info.uri, [...unitDiags]);
    }
  }

  return {
    verified: definiteBugCount === 0 && potentialBugCount === 0,
    definiteBugCount,
    potentialBugCount,
    provenSafeCount,
    diagnostics: allDiagnostics,
    diagnosticsByFile,
    reportsByRoutine,
    summaries: fixpointResult.summaries,
    sccOrder: fixpointResult.sccOrder,
    iterations: fixpointResult.iterations,
    converged: fixpointResult.converged,
  };
}
