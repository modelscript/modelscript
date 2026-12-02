// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Relational Function Summaries & Float-Error Propagation.
 *
 * Extends `FunctionSummary` / `FunctionSummaryRegistry` with affine input->output
 * relational constraints, Octagon DBM / TVPI planar bounds, and floating-point /
 * fixed-point rounding error transfer bounds across interprocedural call chains.
 */

import { Float64OctagonDBM, OCTAGON_INF, OCTAGON_INF_F64, OctagonDBM } from "../../analysis/octagon_dbm.js";
import { IntervalEnvironment, NumericalInterval } from "./interval_domain.js";
import type { ReducedProductState } from "./reduced_product.js";
import { TvpiPlanarPolygon, TvpiState } from "./tvpi_domain.js";
import { FunctionSummaryRegistry, type FunctionSummary, type ParamContract } from "./witness_refiner.js";

/**
 * Linear relational constraint of the form:
 *   sum_v (coeffs[v] * v) <= rhs   (kind === "<=")
 *   sum_v (coeffs[v] * v) == rhs   (kind === "==")
 */
export interface LinearRelationalConstraint {
  readonly coeffs: Record<string, number>;
  readonly rhs: number;
  readonly kind: "<=" | "==";
}

/**
 * Floating-point or fixed-point rounding error transfer bound for a formal parameter:
 *   outputError += |maxInputErrorScale| * inputError(paramName) + additiveRoundingError
 */
export interface FloatTransferBound {
  readonly paramName: string;
  readonly maxInputErrorScale: number;
  readonly additiveRoundingError: number;
  readonly precision: "float64" | "float32" | "fixed";
}

export interface OctagonRelationBound {
  readonly lhs: string;
  readonly rhs: string;
  readonly op: "-" | "+";
  readonly upperBound: number;
}

export interface OctagonInputOutputBounds {
  readonly relations: OctagonRelationBound[];
  readonly varIndices?: Record<string, number> | undefined;
  readonly dbm?: OctagonDBM | Float64OctagonDBM | undefined;
}

export interface TvpiRelationBound {
  readonly var1: string;
  readonly var2: string;
  readonly a: number;
  readonly b: number;
  readonly c: number;
}

export interface RelationalFunctionSummary extends FunctionSummary {
  readonly returnVar?: string | undefined;
  readonly relationalConstraints: LinearRelationalConstraint[];
  readonly floatTransfers?: FloatTransferBound[] | undefined;
  readonly octagonBounds?: OctagonInputOutputBounds | undefined;
  readonly tvpiBounds?: TvpiState | undefined;
  readonly tvpiRelations?: TvpiRelationBound[] | undefined;
}

export type CallerIntervalsInput =
  IntervalEnvironment | ReadonlyMap<string, NumericalInterval> | Readonly<Record<string, NumericalInterval>>;

export type CallerFloatErrorsInput = ReadonlyMap<string, number> | Readonly<Record<string, number>>;

export interface ApplyRelationalSummaryOptions {
  /** Maps callee formal variable names (parameter names or returnVar) to caller variable names. */
  readonly argMapping?: Readonly<Record<string, string>> | undefined;
  /** Caller variable name receiving the callee return value (defaults to `summary.returnVar ?? "return"`). */
  readonly returnVar?: string | undefined;
  /** Maximum contractor propagation rounds (default: 12). */
  readonly maxContractorIterations?: number | undefined;
}

export interface RelationalSummaryApplicationResult {
  readonly found: boolean;
  readonly intervals: IntervalEnvironment;
  readonly returnInterval: NumericalInterval;
  readonly tvpi: TvpiState;
  readonly floatErrors: Map<string, number>;
  readonly returnFloatError: number;
  readonly satisfiedPreconditions: boolean;
  readonly violatedParams: string[];
}

export interface SynthesizeRelationalSummaryOptions {
  readonly returnVar?: string | undefined;
  readonly language?: FunctionSummary["language"] | undefined;
  readonly indexBase?: 0 | 1 | undefined;
  readonly floatTransfers?: readonly FloatTransferBound[] | undefined;
  readonly extraConstraints?: readonly LinearRelationalConstraint[] | undefined;
}

export interface SynthesizeRelationalSummaryInput extends SynthesizeRelationalSummaryOptions {
  readonly name: string;
  readonly state: ReducedProductState;
  readonly params: readonly (string | ParamContract)[];
}

interface InternalInequality {
  coeffs: Map<string, number>;
  rhs: number;
}

const EPS = 1e-9;

function normalizeIntervalsInput(input: CallerIntervalsInput): IntervalEnvironment {
  if (input instanceof IntervalEnvironment) {
    return input.clone();
  }
  const entries: Array<[string, NumericalInterval]> =
    input instanceof Map ? Array.from(input.entries()) : Object.entries(input);
  return new IntervalEnvironment(entries);
}

function normalizeFloatErrorsInput(input?: CallerFloatErrorsInput): Map<string, number> {
  if (!input) return new Map();
  if (input instanceof Map) {
    return new Map(input.entries());
  }
  return new Map(Object.entries(input));
}

function isRelationalSummary(summary: FunctionSummary): summary is RelationalFunctionSummary {
  return (
    "relationalConstraints" in summary && Array.isArray((summary as RelationalFunctionSummary).relationalConstraints)
  );
}

function cleanCoeff(val: number): number {
  if (Math.abs(val) <= 1e-12) return 0;
  return Math.round(val * 1e12) / 1e12;
}

function constraintKey(c: LinearRelationalConstraint): string {
  const keys = Object.keys(c.coeffs)
    .filter((k) => Math.abs(c.coeffs[k] ?? 0) > 1e-12)
    .sort();
  const terms = keys.map((k) => `${cleanCoeff(c.coeffs[k]!)}*${k}`).join("+");
  return `${terms}|${c.kind}|${cleanCoeff(c.rhs)}`;
}

function addInequalityToList(target: InternalInequality[], rawCoeffs: Map<string, number>, rhs: number): void {
  const coeffs = new Map<string, number>();
  for (const [k, v] of rawCoeffs.entries()) {
    if (Math.abs(v) > 1e-12) {
      coeffs.set(k, v);
    }
  }
  target.push({ coeffs, rhs });
}

function contractIntervalsWithInequalities(
  intervals: IntervalEnvironment,
  inequalities: readonly InternalInequality[],
  maxIterations: number,
): IntervalEnvironment {
  if (intervals.isBottomState) return IntervalEnvironment.bottom();
  let env = intervals.clone();

  for (let iter = 0; iter < maxIterations; iter++) {
    let changed = false;

    for (const ineq of inequalities) {
      if (ineq.coeffs.size === 0) {
        if (ineq.rhs < -EPS) {
          return IntervalEnvironment.bottom();
        }
        continue;
      }

      const entries = Array.from(ineq.coeffs.entries());
      for (let idx = 0; idx < entries.length; idx++) {
        const [targetVar, targetCoeff] = entries[idx]!;
        if (Math.abs(targetCoeff) <= 1e-12) continue;

        let restMin = 0;
        let restUnbounded = false;

        for (let j = 0; j < entries.length; j++) {
          if (j === idx) continue;
          const [otherVar, otherCoeff] = entries[j]!;
          const otherIv = env.get(otherVar);
          if (otherIv.isBottom()) {
            return IntervalEnvironment.bottom();
          }
          if (otherCoeff > 0) {
            if (otherIv.low === -Infinity) {
              restUnbounded = true;
              break;
            }
            restMin += otherCoeff * otherIv.low;
          } else {
            if (otherIv.high === Infinity) {
              restUnbounded = true;
              break;
            }
            restMin += otherCoeff * otherIv.high;
          }
        }

        if (restUnbounded || !Number.isFinite(restMin)) continue;

        const bound = (ineq.rhs - restMin) / targetCoeff;
        if (!Number.isFinite(bound)) continue;

        const curIv = env.get(targetVar);
        const derivedIv =
          targetCoeff > 0 ? new NumericalInterval(-Infinity, bound) : new NumericalInterval(bound, Infinity);
        const nextIv = curIv.meet(derivedIv);
        if (nextIv.isBottom()) {
          return IntervalEnvironment.bottom();
        }
        if (!nextIv.equals(curIv)) {
          env = env.set(targetVar, nextIv);
          changed = true;
        }
      }
    }

    if (!changed) break;
  }

  return env;
}

function addTwoVarInequalityWithoutClosing(
  tvpi: TvpiState,
  v1: string,
  v2: string,
  a: number,
  b: number,
  c: number,
): boolean {
  if (tvpi.isBottomState) return false;
  if (v1 === v2) {
    // Collapses to unary; handled by interval propagation
    return true;
  }
  const { key, swapped } = TvpiState.pairKey(v1, v2);
  let poly = tvpi.pairs.get(key);
  if (!poly) {
    poly = TvpiPlanarPolygon.top();
    tvpi.pairs.set(key, poly);
  }
  const ca = swapped ? b : a;
  const cb = swapped ? a : b;
  if (!poly.addConstraint(ca, cb, c)) {
    tvpi.isBottomState = true;
    tvpi.pairs.clear();
    return false;
  }
  return true;
}

function closeTvpiThoroughly(tvpi: TvpiState): boolean {
  if (tvpi.isBottomState) return false;
  if (tvpi.pairs.size === 0) return true;
  const maxRounds = Math.max(2, tvpi.pairs.size);
  for (let i = 0; i < maxRounds; i++) {
    const prevCounts = Array.from(tvpi.pairs.values()).map((p) => p.constraints.length);
    if (!tvpi.close()) return false;
    const nextCounts = Array.from(tvpi.pairs.values()).map((p) => p.constraints.length);
    if (prevCounts.length === nextCounts.length && prevCounts.every((cnt, idx) => cnt === nextCounts[idx])) {
      break;
    }
  }
  return !tvpi.isBottomState;
}

/**
 * Registry storing both standard `FunctionSummary` records and `RelationalFunctionSummary`
 * records with affine/Octagon/TVPI narrowing and floating-point error propagation.
 */
export class RelationalSummaryRegistry extends FunctionSummaryRegistry {
  private readonly relationalSummaries = new Map<string, RelationalFunctionSummary>();

  override register(summary: FunctionSummary): void {
    super.register(summary);
    if (isRelationalSummary(summary)) {
      this.relationalSummaries.set(summary.name, summary);
    }
  }

  registerRelational(summary: RelationalFunctionSummary): void {
    super.register(summary);
    this.relationalSummaries.set(summary.name, summary);
  }

  getRelational(name: string): RelationalFunctionSummary | undefined {
    return this.relationalSummaries.get(name);
  }

  hasRelational(name: string): boolean {
    return this.relationalSummaries.has(name);
  }

  allRelational(): RelationalFunctionSummary[] {
    return Array.from(this.relationalSummaries.values());
  }

  /**
   * Narrows caller post-state intervals, TVPI relational polygons, and floating-point
   * rounding error bounds by applying the callee's relational summary.
   */
  applyRelationalSummary(
    name: string,
    callerIntervals: CallerIntervalsInput,
    callerTvpi?: TvpiState,
    callerFloatErrors?: CallerFloatErrorsInput,
    options?: ApplyRelationalSummaryOptions,
  ): RelationalSummaryApplicationResult {
    let intervals = normalizeIntervalsInput(callerIntervals);
    const outFloatErrors = normalizeFloatErrorsInput(callerFloatErrors);
    const outTvpi = callerTvpi ? callerTvpi.clone() : TvpiState.top();

    const relSummary = this.relationalSummaries.get(name);
    const baseSummary = relSummary ?? this.get(name);
    if (!baseSummary) {
      const fallbackRetVar = options?.returnVar ?? "return";
      return {
        found: false,
        intervals,
        returnInterval: intervals.get(fallbackRetVar),
        tvpi: outTvpi,
        floatErrors: outFloatErrors,
        returnFloatError: outFloatErrors.get(fallbackRetVar) ?? 0,
        satisfiedPreconditions: true,
        violatedParams: [],
      };
    }

    const summary: RelationalFunctionSummary = relSummary ?? {
      ...baseSummary,
      relationalConstraints: [],
    };

    const calleeReturnVar = summary.returnVar ?? "return";
    const returnVarKey = options?.returnVar ?? calleeReturnVar;
    const mapping = options?.argMapping;

    const mapVar = (v: string): string => {
      if (mapping && mapping[v] !== undefined) {
        return mapping[v]!;
      }
      if (v === calleeReturnVar || v === "__ret__" || v === "return") {
        return returnVarKey;
      }
      return v;
    };

    // 1. Check parameter precondition intervals
    const violatedParams: string[] = [];
    for (const param of summary.params) {
      const callerVar = mapVar(param.name);
      const argIv = intervals.get(callerVar);
      if (param.requiredInterval && !argIv.isBottom() && !argIv.isLeq(param.requiredInterval)) {
        violatedParams.push(param.name);
      }
    }

    // 2. Meet return variable with summary.returnInterval
    if (summary.returnInterval !== undefined) {
      const prevRet = intervals.get(returnVarKey);
      const metRet = prevRet.meet(summary.returnInterval);
      intervals = intervals.set(returnVarKey, metRet);
    }

    // 3. Gather linear inequalities in caller variable names
    const inequalities: InternalInequality[] = [];
    const registerLinear = (rawCoeffs: Map<string, number>, rhs: number): void => {
      addInequalityToList(inequalities, rawCoeffs, rhs);
      if (rawCoeffs.size === 2) {
        const entries = Array.from(rawCoeffs.entries());
        const [v1, a] = entries[0]!;
        const [v2, b] = entries[1]!;
        addTwoVarInequalityWithoutClosing(outTvpi, v1, v2, a, b, rhs);
      }
    };

    for (const rc of summary.relationalConstraints) {
      const mapped = new Map<string, number>();
      for (const [v, coeff] of Object.entries(rc.coeffs)) {
        if (Math.abs(coeff) <= 1e-12) continue;
        const mv = mapVar(v);
        mapped.set(mv, (mapped.get(mv) ?? 0) + coeff);
      }
      registerLinear(mapped, rc.rhs);
      if (rc.kind === "==") {
        const negated = new Map<string, number>();
        for (const [mv, coeff] of mapped.entries()) {
          negated.set(mv, -coeff);
        }
        registerLinear(negated, -rc.rhs);
      }
    }

    // 4. Incorporate Octagon input->output bounds
    if (summary.octagonBounds) {
      for (const rel of summary.octagonBounds.relations) {
        const lhs = mapVar(rel.lhs);
        const rhsVar = mapVar(rel.rhs);
        const m = new Map<string, number>();
        if (lhs === rhsVar) {
          if (rel.op === "-") {
            // x - x <= upperBound => 0 <= upperBound
            registerLinear(m, rel.upperBound);
          } else {
            m.set(lhs, 2);
            registerLinear(m, rel.upperBound);
          }
        } else {
          m.set(lhs, 1);
          m.set(rhsVar, rel.op === "-" ? -1 : 1);
          registerLinear(m, rel.upperBound);
        }
      }

      if (summary.octagonBounds.dbm && summary.octagonBounds.varIndices) {
        const dbm = summary.octagonBounds.dbm;
        const isF64 = dbm instanceof Float64OctagonDBM;
        const infLimit = isF64 ? OCTAGON_INF_F64 / 2 : OCTAGON_INF / 2;
        const idxEntries = Object.entries(summary.octagonBounds.varIndices);
        for (const [vA, iA] of idxEntries) {
          const mvA = mapVar(vA);
          const lo = dbm.getLowerBound(iA);
          const hi = dbm.getUpperBound(iA);
          if (Number.isFinite(lo) && lo > -infLimit) {
            registerLinear(new Map([[mvA, -1]]), -lo);
          }
          if (Number.isFinite(hi) && hi < infLimit) {
            registerLinear(new Map([[mvA, 1]]), hi);
          }
          for (const [vB, iB] of idxEntries) {
            if (iA === iB) continue;
            const mvB = mapVar(vB);
            const diffBound = dbm.getBound(iA * 2, iB * 2);
            if (diffBound < infLimit) {
              registerLinear(
                new Map([
                  [mvA, 1],
                  [mvB, -1],
                ]),
                diffBound,
              );
            }
            const sumUpper = dbm.getBound(iA * 2, iB * 2 + 1);
            if (sumUpper < infLimit) {
              registerLinear(
                new Map([
                  [mvA, 1],
                  [mvB, 1],
                ]),
                sumUpper,
              );
            }
            const negSumUpper = dbm.getBound(iA * 2 + 1, iB * 2);
            if (negSumUpper < infLimit) {
              registerLinear(
                new Map([
                  [mvA, -1],
                  [mvB, -1],
                ]),
                negSumUpper,
              );
            }
          }
        }
      }
    }

    // 5. Incorporate TVPI input->output bounds
    if (summary.tvpiRelations) {
      for (const rel of summary.tvpiRelations) {
        const v1 = mapVar(rel.var1);
        const v2 = mapVar(rel.var2);
        const m = new Map<string, number>();
        m.set(v1, rel.a);
        m.set(v2, (m.get(v2) ?? 0) + rel.b);
        registerLinear(m, rel.c);
      }
    }

    if (summary.tvpiBounds && !summary.tvpiBounds.isBottomState) {
      for (const [pairKey, poly] of summary.tvpiBounds.pairs.entries()) {
        const [u, v] = pairKey.split("|");
        if (!u || !v) continue;
        const mu = mapVar(u);
        const mv = mapVar(v);
        for (const c of poly.constraints) {
          const m = new Map<string, number>();
          m.set(mu, c.a);
          m.set(mv, (m.get(mv) ?? 0) + c.b);
          registerLinear(m, c.c);
        }
      }
    }

    // Also include existing caller TVPI inequalities in contractor pass
    if (!outTvpi.isBottomState) {
      for (const [pairKey, poly] of outTvpi.pairs.entries()) {
        const [u, v] = pairKey.split("|");
        if (!u || !v) continue;
        for (const c of poly.constraints) {
          addInequalityToList(
            inequalities,
            new Map([
              [u, c.a],
              [v, c.b],
            ]),
            c.c,
          );
        }
      }
    }

    // 6. Contract intervals via linear inequalities
    const maxIters = Math.max(1, options?.maxContractorIterations ?? 12);
    intervals = contractIntervalsWithInequalities(intervals, inequalities, maxIters);

    // 7. Close TVPI network and bidirectionally reduce with intervals
    if (!intervals.isBottomState && !outTvpi.isBottomState && outTvpi.pairs.size > 0) {
      for (const [pairKey, poly] of outTvpi.pairs.entries()) {
        const [u, v] = pairKey.split("|");
        if (!u || !v) continue;
        const uIv = intervals.get(u);
        const vIv = intervals.get(v);
        if (uIv.isBottom() || vIv.isBottom()) {
          intervals = IntervalEnvironment.bottom();
          outTvpi.isBottomState = true;
          outTvpi.pairs.clear();
          break;
        }
        if (Number.isFinite(uIv.high) && !poly.addConstraint(1, 0, uIv.high)) {
          intervals = IntervalEnvironment.bottom();
          outTvpi.isBottomState = true;
          break;
        }
        if (Number.isFinite(uIv.low) && !poly.addConstraint(-1, 0, -uIv.low)) {
          intervals = IntervalEnvironment.bottom();
          outTvpi.isBottomState = true;
          break;
        }
        if (Number.isFinite(vIv.high) && !poly.addConstraint(0, 1, vIv.high)) {
          intervals = IntervalEnvironment.bottom();
          outTvpi.isBottomState = true;
          break;
        }
        if (Number.isFinite(vIv.low) && !poly.addConstraint(0, -1, -vIv.low)) {
          intervals = IntervalEnvironment.bottom();
          outTvpi.isBottomState = true;
          break;
        }
      }

      if (!outTvpi.isBottomState && closeTvpiThoroughly(outTvpi)) {
        for (const [pairKey, poly] of outTvpi.pairs.entries()) {
          const [u, v] = pairKey.split("|");
          if (!u || !v) continue;
          const uHigh = poly.support(1, 0);
          const uLow = -poly.support(-1, 0);
          if (uLow > uHigh + 1e-7) {
            intervals = IntervalEnvironment.bottom();
            outTvpi.isBottomState = true;
            break;
          }
          if (Number.isFinite(uLow) || Number.isFinite(uHigh)) {
            const curU = intervals.get(u);
            const metU = curU.meet(new NumericalInterval(uLow, uHigh));
            if (metU.isBottom()) {
              intervals = IntervalEnvironment.bottom();
              outTvpi.isBottomState = true;
              break;
            }
            intervals = intervals.set(u, metU);
          }

          const vHigh = poly.support(0, 1);
          const vLow = -poly.support(0, -1);
          if (vLow > vHigh + 1e-7) {
            intervals = IntervalEnvironment.bottom();
            outTvpi.isBottomState = true;
            break;
          }
          if (Number.isFinite(vLow) || Number.isFinite(vHigh)) {
            const curV = intervals.get(v);
            const metV = curV.meet(new NumericalInterval(vLow, vHigh));
            if (metV.isBottom()) {
              intervals = IntervalEnvironment.bottom();
              outTvpi.isBottomState = true;
              break;
            }
            intervals = intervals.set(v, metV);
          }
        }
        // Final contraction pass using TVPI-tightened unary bounds
        if (!intervals.isBottomState) {
          intervals = contractIntervalsWithInequalities(intervals, inequalities, maxIters);
        }
      } else {
        intervals = IntervalEnvironment.bottom();
      }
    }

    // 8. Propagate floating-point / fixed-point rounding error bounds
    let returnFloatError = outFloatErrors.get(returnVarKey) ?? 0;
    if (summary.floatTransfers && summary.floatTransfers.length > 0) {
      let totalErr = 0;
      for (const ft of summary.floatTransfers) {
        const callerArg = mapVar(ft.paramName);
        const inErr = Math.max(0, outFloatErrors.get(callerArg) ?? 0);
        totalErr += Math.abs(ft.maxInputErrorScale) * inErr + Math.max(0, ft.additiveRoundingError);
      }
      returnFloatError = totalErr;
      outFloatErrors.set(returnVarKey, totalErr);
    }

    return {
      found: true,
      intervals,
      returnInterval: intervals.get(returnVarKey),
      tvpi: outTvpi,
      floatErrors: outFloatErrors,
      returnFloatError,
      satisfiedPreconditions: violatedParams.length === 0,
      violatedParams,
    };
  }
}

/**
 * Extracts a `RelationalFunctionSummary` between formal input parameters and
 * the output/return variable from a converged `ReducedProductState` (Intervals + Octagon + TVPI).
 */
export function synthesizeRelationalSummaryFromState(
  input: SynthesizeRelationalSummaryInput,
): RelationalFunctionSummary;
export function synthesizeRelationalSummaryFromState(
  name: string,
  state: ReducedProductState,
  params: readonly (string | ParamContract)[],
  returnVar?: string,
  options?: SynthesizeRelationalSummaryOptions,
): RelationalFunctionSummary;
export function synthesizeRelationalSummaryFromState(
  nameOrInput: string | SynthesizeRelationalSummaryInput,
  stateArg?: ReducedProductState,
  paramsArg?: readonly (string | ParamContract)[],
  returnVarArg?: string,
  optionsArg?: SynthesizeRelationalSummaryOptions,
): RelationalFunctionSummary {
  const cfg: SynthesizeRelationalSummaryInput =
    typeof nameOrInput === "string"
      ? {
          name: nameOrInput,
          state: stateArg!,
          params: paramsArg ?? [],
          returnVar: returnVarArg ?? optionsArg?.returnVar,
          language: optionsArg?.language,
          indexBase: optionsArg?.indexBase,
          floatTransfers: optionsArg?.floatTransfers,
          extraConstraints: optionsArg?.extraConstraints,
        }
      : nameOrInput;

  const retVar = cfg.returnVar ?? "return";
  const workState = cfg.state.isBottom() ? cfg.state.clone() : cfg.state.clone().reduce();

  const paramContracts: ParamContract[] = cfg.params.map((p, idx) => {
    if (typeof p === "string") {
      const iv = workState.intervals.get(p);
      return {
        name: p,
        index: idx,
        ...(!iv.isTop() && !iv.isBottom() ? { requiredInterval: iv } : {}),
      };
    }
    const iv = p.requiredInterval ?? workState.intervals.get(p.name);
    return {
      ...p,
      ...(iv && !iv.isTop() && !iv.isBottom() ? { requiredInterval: iv } : {}),
    };
  });

  const relevantVars = Array.from(new Set([...paramContracts.map((p) => p.name), retVar]));
  const relevantSet = new Set(relevantVars);

  const rawRetIv = workState.intervals.get(retVar);
  const returnInterval = rawRetIv.isTop() ? undefined : rawRetIv;

  const constraints: LinearRelationalConstraint[] = [];
  const seenKeys = new Set<string>();
  const pushConstraint = (c: LinearRelationalConstraint): void => {
    const k = constraintKey(c);
    if (!seenKeys.has(k)) {
      seenKeys.add(k);
      constraints.push(c);
    }
  };

  if (cfg.extraConstraints) {
    for (const c of cfg.extraConstraints) {
      pushConstraint(c);
    }
  }

  // 1. Extract Octagon DBM relations between formal inputs & return variable
  const octagonRelations: OctagonRelationBound[] = [];
  const octagonVarIndices: Record<string, number> = {};
  const dbm = workState.octagon;
  const isF64 = dbm instanceof Float64OctagonDBM;
  const infLimit = isF64 ? OCTAGON_INF_F64 / 2 : OCTAGON_INF / 2;

  for (const v of relevantVars) {
    const idx = workState.varIndices.get(v);
    if (idx !== undefined) {
      octagonVarIndices[v] = idx;
    }
  }

  for (let i = 0; i < relevantVars.length; i++) {
    const vA = relevantVars[i]!;
    const idxA = octagonVarIndices[vA];
    if (idxA === undefined) continue;

    for (let j = i + 1; j < relevantVars.length; j++) {
      const vB = relevantVars[j]!;
      const idxB = octagonVarIndices[vB];
      if (idxB === undefined) continue;

      // vA - vB <= diffAB and vB - vA <= diffBA
      const diffAB = dbm.getBound(idxA * 2, idxB * 2);
      const diffBA = dbm.getBound(idxB * 2, idxA * 2);
      if (diffAB < infLimit && diffBA < infLimit && Math.abs(diffAB + diffBA) <= 1e-7) {
        octagonRelations.push({ lhs: vA, rhs: vB, op: "-", upperBound: diffAB });
        octagonRelations.push({ lhs: vB, rhs: vA, op: "-", upperBound: diffBA });
        pushConstraint({ coeffs: { [vA]: 1, [vB]: -1 }, rhs: diffAB, kind: "==" });
      } else {
        if (diffAB < infLimit) {
          octagonRelations.push({ lhs: vA, rhs: vB, op: "-", upperBound: diffAB });
          pushConstraint({ coeffs: { [vA]: 1, [vB]: -1 }, rhs: diffAB, kind: "<=" });
        }
        if (diffBA < infLimit) {
          octagonRelations.push({ lhs: vB, rhs: vA, op: "-", upperBound: diffBA });
          pushConstraint({ coeffs: { [vB]: 1, [vA]: -1 }, rhs: diffBA, kind: "<=" });
        }
      }

      // vA + vB <= sumUpper and -vA - vB <= negSumUpper
      const sumUpper = dbm.getBound(idxA * 2, idxB * 2 + 1);
      const negSumUpper = dbm.getBound(idxA * 2 + 1, idxB * 2);
      if (sumUpper < infLimit && negSumUpper < infLimit && Math.abs(sumUpper + negSumUpper) <= 1e-7) {
        octagonRelations.push({ lhs: vA, rhs: vB, op: "+", upperBound: sumUpper });
        pushConstraint({ coeffs: { [vA]: 1, [vB]: 1 }, rhs: sumUpper, kind: "==" });
      } else {
        if (sumUpper < infLimit) {
          octagonRelations.push({ lhs: vA, rhs: vB, op: "+", upperBound: sumUpper });
          pushConstraint({ coeffs: { [vA]: 1, [vB]: 1 }, rhs: sumUpper, kind: "<=" });
        }
        if (negSumUpper < infLimit) {
          pushConstraint({ coeffs: { [vA]: -1, [vB]: -1 }, rhs: negSumUpper, kind: "<=" });
        }
      }
    }
  }

  // 2. Extract TVPI planar relations between relevant variables
  const projectedTvpi = workState.tvpi.isBottomState ? TvpiState.bottom() : TvpiState.top();
  const tvpiRelations: TvpiRelationBound[] = [];

  if (!workState.tvpi.isBottomState) {
    for (const [pairKey, poly] of workState.tvpi.pairs.entries()) {
      const [u, v] = pairKey.split("|");
      if (!u || !v || !relevantSet.has(u) || !relevantSet.has(v)) continue;
      if (poly.constraints.length === 0) continue;

      projectedTvpi.pairs.set(pairKey, poly.clone());

      const used = new Set<number>();
      for (let i = 0; i < poly.constraints.length; i++) {
        const c1 = poly.constraints[i]!;
        tvpiRelations.push({ var1: u, var2: v, a: c1.a, b: c1.b, c: c1.c });

        if (used.has(i)) continue;

        // Check for opposing parallel pair forming an affine equality
        let matchedOpposite = -1;
        for (let j = i + 1; j < poly.constraints.length; j++) {
          if (used.has(j)) continue;
          const c2 = poly.constraints[j]!;
          const dot = c1.a * c2.a + c1.b * c2.b;
          if (dot < -1 + 1e-7 && Math.abs(c1.c + c2.c) <= 1e-7) {
            matchedOpposite = j;
            break;
          }
        }

        if (matchedOpposite >= 0) {
          used.add(i);
          used.add(matchedOpposite);
          pushConstraint({
            coeffs: { [u]: c1.a, [v]: c1.b },
            rhs: c1.c,
            kind: "==",
          });
        } else {
          used.add(i);
          pushConstraint({
            coeffs: { [u]: c1.a, [v]: c1.b },
            rhs: c1.c,
            kind: "<=",
          });
        }
      }
    }
  }

  // 3. Record finite interval bounds on returnVar as unary constraints if not redundant
  if (returnInterval && !returnInterval.isBottom()) {
    if (returnInterval.isConstant()) {
      pushConstraint({ coeffs: { [retVar]: 1 }, rhs: returnInterval.low, kind: "==" });
    } else {
      if (Number.isFinite(returnInterval.high)) {
        pushConstraint({ coeffs: { [retVar]: 1 }, rhs: returnInterval.high, kind: "<=" });
      }
      if (Number.isFinite(returnInterval.low)) {
        pushConstraint({ coeffs: { [retVar]: -1 }, rhs: -returnInterval.low, kind: "<=" });
      }
    }
  }

  const hasOctagonBounds = octagonRelations.length > 0 || Object.keys(octagonVarIndices).length > 0;

  return {
    name: cfg.name,
    ...(cfg.language !== undefined ? { language: cfg.language } : {}),
    ...(cfg.indexBase !== undefined ? { indexBase: cfg.indexBase } : {}),
    params: paramContracts,
    ...(returnInterval !== undefined ? { returnInterval } : {}),
    returnVar: retVar,
    relationalConstraints: constraints,
    ...(cfg.floatTransfers !== undefined ? { floatTransfers: [...cfg.floatTransfers] } : {}),
    ...(hasOctagonBounds
      ? {
          octagonBounds: {
            relations: octagonRelations,
            varIndices: octagonVarIndices,
            dbm: dbm.clone(),
          },
        }
      : {}),
    ...(projectedTvpi.pairs.size > 0 || projectedTvpi.isBottomState ? { tvpiBounds: projectedTvpi } : {}),
    ...(tvpiRelations.length > 0 ? { tvpiRelations } : {}),
  };
}
