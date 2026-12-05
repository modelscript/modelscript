// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module formal/equation-domain-verifier
 *
 * Equation-level abstract interpretation and cross-language FFI contract verification
 * for Modelica models:
 *   - Seeds `NumericalInterval` bounds from declared `min`/`max` variable attributes & parameters
 *   - Checks `sqrt`, `log`, `log10`, and `/` in `equation` sections against seeded intervals
 *   - Verifies `reinit(x, expr)` against `x`'s declared `min`/`max` bounds
 *   - Detects immediate Zeno / chattering `when` + `reinit` threshold loops without hysteresis
 *   - Verifies `external "C"` / `external "Fortran"` calls against `FunctionSummaryRegistry`
 */

import {
  type FfiBoundaryViolation,
  type FfiCallArgInfo,
  type FunctionSummaryRegistry,
  verifyFfiBoundaryContract,
} from "@modelscript/formal";
import { NumericalInterval } from "@modelscript/runtime";

export type ModelicaEquationDomainCode =
  | "MO_EQ_DIV_BY_ZERO"
  | "MO_EQ_MATH_DOMAIN"
  | "MO_REINIT_BOUND_VIOLATION"
  | "MO_EVENT_CHATTERING"
  | "MO_FFI_CONTRACT_VIOLATION";

export interface ModelicaEquationDomainDiagnostic {
  readonly code: ModelicaEquationDomainCode;
  readonly severity: "error" | "warning";
  readonly line: number;
  readonly message: string;
}

export interface ModelicaEquationDomainReport {
  readonly verified: boolean;
  readonly diagnostics: ModelicaEquationDomainDiagnostic[];
  readonly variableBounds: Map<string, NumericalInterval>;
  readonly ffiViolations: FfiBoundaryViolation[];
}

function evalSimpleInterval(expr: string, bounds: Map<string, NumericalInterval>): NumericalInterval {
  const trimmed = expr.trim();
  if (/^-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(trimmed)) {
    const v = parseFloat(trimmed);
    return NumericalInterval.const(v);
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
    return bounds.get(trimmed) ?? NumericalInterval.TOP;
  }
  // Simple binary + / - / *
  const addMatch = /^([A-Za-z0-9_.]+)\s*([+-])\s*([A-Za-z0-9_.]+)$/.exec(trimmed);
  if (addMatch) {
    const l = evalSimpleInterval(addMatch[1]!, bounds);
    const r = evalSimpleInterval(addMatch[3]!, bounds);
    if (l.isTop() || r.isTop()) return NumericalInterval.TOP;
    return addMatch[2] === "+"
      ? new NumericalInterval(l.low + r.low, l.high + r.high)
      : new NumericalInterval(l.low - r.high, l.high - r.low);
  }
  return NumericalInterval.TOP;
}

export function verifyModelicaEquationDomains(
  source: string,
  options?: { externalSummaries?: FunctionSummaryRegistry | undefined },
): ModelicaEquationDomainReport {
  const diagnostics: ModelicaEquationDomainDiagnostic[] = [];
  const ffiViolations: FfiBoundaryViolation[] = [];
  const variableBounds = new Map<string, NumericalInterval>();
  const arraySizes = new Map<string, number>();

  const lines = source.split(/\r?\n/);

  // 1. Seed variable intervals from `Real x(min = ..., max = ...)` and `parameter Real p = val`
  for (const rawLine of lines) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (!line) continue;

    // Array declaration: Real a[5]
    const arrMatch = /\b(?:Real|Integer|Boolean)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\[\s*([0-9]+)\s*\]/.exec(line);
    if (arrMatch) {
      arraySizes.set(arrMatch[1]!, parseInt(arrMatch[2]!, 10));
    }

    // Declaration with attributes: Real x(min = -5, max = 10)
    const attrDecl = /\b(?:Real|Integer)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]+)\)/.exec(line);
    if (attrDecl) {
      const name = attrDecl[1]!;
      const attrs = attrDecl[2]!;
      const minMatch = /\bmin\s*=\s*(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(attrs);
      const maxMatch = /\bmax\s*=\s*(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(attrs);
      if (minMatch || maxMatch) {
        const lo = minMatch ? parseFloat(minMatch[1]!) : -Infinity;
        const hi = maxMatch ? parseFloat(maxMatch[1]!) : Infinity;
        variableBounds.set(name, new NumericalInterval(lo, hi));
      }
    }

    // Constant/parameter binding: parameter Real k = 2.5;
    const paramMatch =
      /\b(?:parameter|constant)\s+(?:Real|Integer)\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?:\([^)]*\))?\s*=\s*(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(
        line,
      );
    if (paramMatch) {
      const val = parseFloat(paramMatch[2]!);
      variableBounds.set(paramMatch[1]!, NumericalInterval.const(val));
    }
  }

  // 2. Scan equation & algorithm lines for domain violations, reinit bounds, chattering, and external calls
  let inEquationSection = false;
  let activeWhenGuard: { varName: string; op: string; threshold: number; line: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\/\/.*$/, "").trim();
    if (!line) continue;

    if (/^(?:initial\s+)?equation\b/.test(line)) {
      inEquationSection = true;
      continue;
    }
    if (/^(?:algorithm|protected|public|end\s+)\b/.test(line)) {
      inEquationSection = false;
      activeWhenGuard = null;
      continue;
    }

    // Check external C/Fortran calls against FunctionSummaryRegistry
    if (options?.externalSummaries) {
      const extCall =
        /\bexternal\s+"(C|Fortran(?:\s+77)?)"\s+(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(([^)]*)\)/i.exec(
          line,
        );
      if (extCall) {
        const calleeName = extCall[2]!;
        const summary = options.externalSummaries.get(calleeName);
        if (summary) {
          const argNames = extCall[3]!
            .split(",")
            .map((a) => a.trim())
            .filter(Boolean);
          const callerArgs: FfiCallArgInfo[] = argNames.map((a) => ({
            interval: evalSimpleInterval(a, variableBounds),
            arraySize: arraySizes.get(a),
          }));
          const violations = verifyFfiBoundaryContract("modelica", summary, callerArgs);
          for (const v of violations) {
            ffiViolations.push(v);
            diagnostics.push({
              code: "MO_FFI_CONTRACT_VIOLATION",
              severity: v.severity,
              line: i + 1,
              message: v.message,
            });
          }
        }
      }
    }

    if (!inEquationSection) continue;

    // Track `when x >= c then` / `when x <= c then` for chattering check
    const whenMatch = /\bwhen\s+([A-Za-z_][A-Za-z0-9_]*)\s*(>=|<=|>|<)\s*(-?[0-9]+(?:\.[0-9]+)?)\s+then\b/.exec(line);
    if (whenMatch) {
      activeWhenGuard = {
        varName: whenMatch[1]!,
        op: whenMatch[2]!,
        threshold: parseFloat(whenMatch[3]!),
        line: i + 1,
      };
    }
    if (/\bend\s+when\b/.test(line)) {
      activeWhenGuard = null;
    }

    // Check sqrt(arg)
    for (const m of line.matchAll(/\bsqrt\s*\(([^)]+)\)/g)) {
      const argIv = evalSimpleInterval(m[1]!, variableBounds);
      if (!argIv.isTop() && argIv.low < 0) {
        diagnostics.push({
          code: "MO_EQ_MATH_DOMAIN",
          severity: "error",
          line: i + 1,
          message: `Equation math domain violation: 'sqrt(${m[1]!.trim()})' argument interval [${argIv.low}, ${argIv.high}] includes negative values.`,
        });
      }
    }

    // Check log(arg) / log10(arg)
    for (const m of line.matchAll(/\b(log10|log)\s*\(([^)]+)\)/g)) {
      const argIv = evalSimpleInterval(m[2]!, variableBounds);
      if (!argIv.isTop() && argIv.low <= 0) {
        diagnostics.push({
          code: "MO_EQ_MATH_DOMAIN",
          severity: "error",
          line: i + 1,
          message: `Equation math domain violation: '${m[1]!}(${m[2]!.trim()})' argument interval [${argIv.low}, ${argIv.high}] includes non-positive values (<= 0).`,
        });
      }
    }

    // Check division by variable whose seeded interval contains 0
    for (const m of line.matchAll(/\/\s*([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
      const divName = m[1]!;
      const divIv = variableBounds.get(divName);
      if (divIv && divIv.canBeZero()) {
        diagnostics.push({
          code: "MO_EQ_DIV_BY_ZERO",
          severity: "error",
          line: i + 1,
          message: `Potential equation division by zero: divisor '${divName}' interval [${divIv.low}, ${divIv.high}] contains 0.`,
        });
      }
    }

    // Check reinit(x, expr) against declared min/max bounds & chattering
    const reinitMatch = /\breinit\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*,\s*([^)]+)\)/.exec(line);
    if (reinitMatch) {
      const targetVar = reinitMatch[1]!;
      const newValExpr = reinitMatch[2]!;
      const newIv = evalSimpleInterval(newValExpr, variableBounds);
      const declaredBounds = variableBounds.get(targetVar);
      if (declaredBounds && !newIv.isTop()) {
        if (newIv.low < declaredBounds.low || newIv.high > declaredBounds.high) {
          diagnostics.push({
            code: "MO_REINIT_BOUND_VIOLATION",
            severity: "error",
            line: i + 1,
            message: `reinit(${targetVar}, ${newValExpr.trim()}) produces [${newIv.low}, ${newIv.high}] which violates declared bounds [${declaredBounds.low}, ${declaredBounds.high}].`,
          });
        }
      }
      if (activeWhenGuard && activeWhenGuard.varName === targetVar && !newIv.isTop()) {
        const staysActive =
          (activeWhenGuard.op === ">=" && newIv.high >= activeWhenGuard.threshold) ||
          (activeWhenGuard.op === ">" && newIv.high > activeWhenGuard.threshold) ||
          (activeWhenGuard.op === "<=" && newIv.low <= activeWhenGuard.threshold) ||
          (activeWhenGuard.op === "<" && newIv.low < activeWhenGuard.threshold);
        if (staysActive) {
          diagnostics.push({
            code: "MO_EVENT_CHATTERING",
            severity: "warning",
            line: i + 1,
            message: `Potential Zeno/chattering event loop: 'reinit(${targetVar}, ${newValExpr.trim()})' leaves '${targetVar}' on the active side of guard '${targetVar} ${activeWhenGuard.op} ${activeWhenGuard.threshold}'.`,
          });
        }
      }
    }
  }

  return {
    verified: diagnostics.length === 0,
    diagnostics,
    variableBounds,
    ffiViolations,
  };
}
