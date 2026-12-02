// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Witness-Guided Refinement, Interprocedural Function Summaries,
 * Trace Partitioning & Cross-Language FFI Boundary Verification.
 */

import { Interval as WasmInterval } from "../../analysis/wasm_interval.js";
import { DpllTSolver } from "../dpll_t_solver.js";
import type { NonlinearConstraint } from "../hc4_contractor.js";
import type { GenericCFG } from "./cfg.js";
import type { AbstractDomain } from "./domain.js";
import type { RTECheckResult } from "./fixpoint_solver.js";
import { NumericalInterval } from "./interval_domain.js";
import type { AbstractPtrValue } from "./memory_store_domain.js";
import type { ReducedProductState } from "./reduced_product.js";

// =============================================================================
// 1. SMT Witness-Guided Refinement for FixpointSolver
// =============================================================================

export interface WitnessRefinementQuery {
  /** Negated safety constraints (SAT => bug is reachable; UNSAT => false positive). */
  readonly errorConstraints: NonlinearConstraint[];
  /** Optional extra box overrides for variables in `errorConstraints`. */
  readonly extraBounds?: Record<string, NumericalInterval> | undefined;
}

export type WitnessQueryBuilder = (
  check: RTECheckResult,
  blockState: ReducedProductState,
  cfg: GenericCFG,
) => WitnessRefinementQuery | null;

export interface WitnessRefiner {
  refine(check: RTECheckResult, blockState: ReducedProductState, cfg: GenericCFG): RTECheckResult;
}

/**
 * SMT-backed Witness Refiner using ModelScript's in-process `DpllTSolver`.
 * Triggered only on `potential_bug` checks:
 *   - DELTA_SAT -> upgrades verdict to `definite_bug` with concrete `witnessValues`
 *   - UNSAT     -> upgrades verdict to `proven_safe` (dismissing widening false positives)
 *   - UNKNOWN   -> preserves `potential_bug` (sound fallback)
 */
export class SmtWitnessRefiner implements WitnessRefiner {
  constructor(
    private readonly queryBuilder: WitnessQueryBuilder,
    private readonly delta: number = 1e-4,
    private readonly maxSubdivisions: number = 32,
  ) {}

  refine(check: RTECheckResult, blockState: ReducedProductState, cfg: GenericCFG): RTECheckResult {
    if (check.verdict !== "potential_bug") return check;

    const query = this.queryBuilder(check, blockState, cfg);
    if (!query || query.errorConstraints.length === 0) return check;

    const initialBox = new Map<string, WasmInterval>();
    for (const [name, iv] of blockState.intervals.entries()) {
      if (!iv.isBottom()) {
        const lo = Number.isFinite(iv.low) ? iv.low : -1e6;
        const hi = Number.isFinite(iv.high) ? iv.high : 1e6;
        initialBox.set(name, new WasmInterval(lo, hi));
      }
    }
    if (query.extraBounds) {
      for (const [name, iv] of Object.entries(query.extraBounds)) {
        if (!iv.isBottom()) {
          const lo = Number.isFinite(iv.low) ? iv.low : -1e6;
          const hi = Number.isFinite(iv.high) ? iv.high : 1e6;
          initialBox.set(name, new WasmInterval(lo, hi));
        }
      }
    }

    const clauses: number[][] = [];
    const theoryLiterals = new Map<number, NonlinearConstraint>();
    let litId = 1;
    for (const c of query.errorConstraints) {
      theoryLiterals.set(litId, c);
      clauses.push([litId]);
      litId++;
    }

    try {
      const solver = new DpllTSolver({
        clauses,
        theoryLiterals,
        initialBox,
        delta: this.delta,
        maxSubdivisions: this.maxSubdivisions,
      });
      const res = solver.solve();
      if (res.status === "UNSAT") {
        return {
          ...check,
          verdict: "proven_safe",
          description: `${check.description} [SMT-refined: unreachable]`,
        };
      }
      if (res.status === "DELTA_SAT") {
        const witnessValues: Record<string, string> = {};
        if (res.solutionBox) {
          for (const [k, boxIv] of res.solutionBox) {
            const mid = (boxIv.lo + boxIv.hi) / 2;
            witnessValues[k] = Number.isFinite(mid) ? Number(mid.toFixed(6)).toString() : `[${boxIv.lo}, ${boxIv.hi}]`;
          }
        }
        return {
          ...check,
          verdict: "definite_bug",
          description: `${check.description} [SMT witness found]`,
          witnessValues,
        };
      }
    } catch {
      // Sound fallback on solver error
    }
    return check;
  }
}

// =============================================================================
// 2. Interprocedural Function Summaries & Cross-Language FFI Boundary Verification
// =============================================================================

export interface ParamContract {
  readonly name: string;
  readonly index: number;
  readonly requiredInterval?: NumericalInterval | undefined;
  readonly requiresNonNull?: boolean | undefined;
  readonly requiredMinArraySize?: number | undefined;
  readonly isFreedByCallee?: boolean | undefined;
}

export interface FunctionSummary {
  readonly name: string;
  readonly language?: "c" | "fortran" | "modelica" | "other" | undefined;
  readonly params: ParamContract[];
  readonly returnInterval?: NumericalInterval | undefined;
  readonly returnPtr?: AbstractPtrValue | undefined;
  readonly indexBase?: 0 | 1 | undefined;
}

export interface FfiBoundaryViolation {
  readonly code: "FFI_INTERVAL_VIOLATION" | "FFI_NULL_VIOLATION" | "FFI_ARRAY_SIZE_VIOLATION" | "FFI_INDEX_BASE_HAZARD";
  readonly severity: "error" | "warning";
  readonly callee: string;
  readonly paramName: string;
  readonly message: string;
}

export class FunctionSummaryRegistry {
  private summaries = new Map<string, FunctionSummary>();

  register(summary: FunctionSummary): void {
    this.summaries.set(summary.name, summary);
  }

  get(name: string): FunctionSummary | undefined {
    return this.summaries.get(name);
  }

  has(name: string): boolean {
    return this.summaries.has(name);
  }

  all(): FunctionSummary[] {
    return Array.from(this.summaries.values());
  }
}

export interface FfiCallArgInfo {
  readonly interval?: NumericalInterval | undefined;
  readonly canBeNull?: boolean | undefined;
  readonly arraySize?: number | undefined;
}

/**
 * Cross-language FFI contract verifier (e.g., Modelica `external "C"` / `external "Fortran"`
 * or PSCAD calling C/Fortran): verifies that caller abstract intervals, nullability, and
 * array capacities satisfy the callee's verified precondition summary.
 */
export function verifyFfiBoundaryContract(
  callerLanguage: "modelica" | "c" | "fortran" | "other",
  calleeSummary: FunctionSummary,
  callerArgs: readonly FfiCallArgInfo[],
): FfiBoundaryViolation[] {
  const violations: FfiBoundaryViolation[] = [];

  for (const param of calleeSummary.params) {
    const arg = callerArgs[param.index];
    if (!arg) continue;

    if (param.requiredInterval && arg.interval && !arg.interval.isBottom()) {
      if (!arg.interval.isLeq(param.requiredInterval)) {
        violations.push({
          code: "FFI_INTERVAL_VIOLATION",
          severity: "error",
          callee: calleeSummary.name,
          paramName: param.name,
          message: `FFI contract violation calling '${calleeSummary.name}': argument '${param.name}' interval [${arg.interval.low}, ${arg.interval.high}] exceeds callee precondition [${param.requiredInterval.low}, ${param.requiredInterval.high}].`,
        });
      }
    }

    if (param.requiresNonNull && arg.canBeNull) {
      violations.push({
        code: "FFI_NULL_VIOLATION",
        severity: "error",
        callee: calleeSummary.name,
        paramName: param.name,
        message: `FFI contract violation calling '${calleeSummary.name}': argument '${param.name}' may be NULL but callee requires a non-null pointer.`,
      });
    }

    if (param.requiredMinArraySize !== undefined && arg.arraySize !== undefined) {
      if (arg.arraySize < param.requiredMinArraySize) {
        violations.push({
          code: "FFI_ARRAY_SIZE_VIOLATION",
          severity: "error",
          callee: calleeSummary.name,
          paramName: param.name,
          message: `FFI contract violation calling '${calleeSummary.name}': argument '${param.name}' array size ${arg.arraySize} is smaller than callee minimum ${param.requiredMinArraySize}.`,
        });
      }
    }
  }

  // Flag 1-based (Modelica/Fortran) <-> 0-based (C) index passing when an argument is named like an index
  const callerBase =
    callerLanguage === "c" ? 0 : callerLanguage === "modelica" || callerLanguage === "fortran" ? 1 : undefined;
  const calleeBase =
    calleeSummary.indexBase ??
    (calleeSummary.language === "c"
      ? 0
      : calleeSummary.language === "fortran" || calleeSummary.language === "modelica"
        ? 1
        : undefined);
  if (callerBase !== undefined && calleeBase !== undefined && callerBase !== calleeBase) {
    for (const param of calleeSummary.params) {
      const arg = callerArgs[param.index];
      if (!arg?.interval) continue;
      if (/^(?:idx|index|i|j|k)$/i.test(param.name)) {
        if (callerBase === 1 && calleeBase === 0 && arg.interval.low >= 1) {
          violations.push({
            code: "FFI_INDEX_BASE_HAZARD",
            severity: "warning",
            callee: calleeSummary.name,
            paramName: param.name,
            message: `Cross-language index-base hazard calling C routine '${calleeSummary.name}': 1-based index '${param.name}' [${arg.interval.low}, ${arg.interval.high}] passed to 0-based callee.`,
          });
        } else if (callerBase === 0 && calleeBase === 1 && arg.interval.low === 0) {
          violations.push({
            code: "FFI_INDEX_BASE_HAZARD",
            severity: "warning",
            callee: calleeSummary.name,
            paramName: param.name,
            message: `Cross-language index-base hazard calling 1-based routine '${calleeSummary.name}': 0-based index '${param.name}' [${arg.interval.low}, ${arg.interval.high}] may be out of bounds at 0.`,
          });
        }
      }
    }
  }

  return violations;
}

// =============================================================================
// 3. Bounded Trace Partitioning (Correlated-Branch Precision)
// =============================================================================

/**
 * Bounded trace-partitioned abstract state: maintains separate abstract states
 * per boolean partition key (e.g. `"ok=true"`, `"ok=false"`) up to `maxPartitions`
 * so correlated branches (`if (ok) { p = malloc(...); } ... if (ok) { *p = 1; }`)
 * do not lose precision at CFG merge points.
 */
export class TracePartitionedState<S> {
  constructor(
    public readonly partitions: Map<string, S>,
    public readonly maxPartitions: number = 8,
  ) {}

  static single<S>(state: S, key = "__default__", maxPartitions = 8): TracePartitionedState<S> {
    return new TracePartitionedState(new Map([[key, state]]), maxPartitions);
  }

  splitOnFlag(flagName: string, trueState: S, falseState: S, domain: AbstractDomain<S>): TracePartitionedState<S> {
    const next = new Map<string, S>();
    if (!domain.isBottom(trueState)) {
      next.set(`${flagName}=true`, domain.clone(trueState));
    }
    if (!domain.isBottom(falseState)) {
      next.set(`${flagName}=false`, domain.clone(falseState));
    }
    return new TracePartitionedState(next, this.maxPartitions);
  }

  selectForFlag(flagName: string, expected: boolean, domain: AbstractDomain<S>): S {
    const exact = this.partitions.get(`${flagName}=${expected}`);
    if (exact) return domain.clone(exact);
    return this.collapse(domain);
  }

  join(other: TracePartitionedState<S>, domain: AbstractDomain<S>): TracePartitionedState<S> {
    const merged = new Map<string, S>();
    const keys = new Set([...this.partitions.keys(), ...other.partitions.keys()]);
    for (const k of keys) {
      const a = this.partitions.get(k);
      const b = other.partitions.get(k);
      if (a && b) merged.set(k, domain.join(a, b));
      else if (a) merged.set(k, domain.clone(a));
      else if (b) merged.set(k, domain.clone(b));
    }
    if (merged.size > this.maxPartitions) {
      const collapsed = new TracePartitionedState(merged, this.maxPartitions).collapse(domain);
      return TracePartitionedState.single(collapsed, "__collapsed__", this.maxPartitions);
    }
    return new TracePartitionedState(merged, this.maxPartitions);
  }

  collapse(domain: AbstractDomain<S>): S {
    let acc = domain.bottom();
    for (const st of this.partitions.values()) {
      acc = domain.join(acc, st);
    }
    return acc;
  }
}
