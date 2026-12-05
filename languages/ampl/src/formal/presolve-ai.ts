// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ampl — Abstract-Interpretation Presolve Engine (Pre-Solve AI).
 *
 * Runs `NumericalInterval`, `Hc4Contractor`, `OctagonDBMF64` / `OctagonDBM`, and `TvpiState`
 * on `InstantiatedProblem` / `AmplModel` prior to solver invocation to:
 *   1. Prove early infeasibility and extract a minimal Irreducible Inconsistent Subsystem (IIS)
 *      mapped to `SourceRange` (`M9520`).
 *   2. Detect unbounded variables and unbounded objectives (`M9521`).
 *   3. Synthesize tight, mathematically sound Big-M constants via Interval / Optimization-Based
 *      Bound Tightening (OBBT) (`M9522`).
 */

import { TvpiState } from "@modelscript/formal";
import {
  Hc4Contractor,
  Interval,
  NumericalInterval,
  OCTAGON_INF,
  OCTAGON_INF_F64,
  OctagonDBM,
  OctagonDBMF64,
} from "@modelscript/runtime";
import { AmplErrorCode, type DiagnosticItem } from "../errors.js";
import type {
  AmplModel,
  FlatExpression,
  InstantiatedConstraint,
  InstantiatedProblem,
  InstantiatedVar,
  SourceRange,
} from "../types.js";
import {
  evalFlatExprInterval,
  findConstraintSourceRange,
  findObjectiveSourceRange,
  findVarSourceRange,
  flatExprToHc4Node,
  formatFlatExprSummary,
  rangeToRelatedInfo,
  toHc4Box,
} from "./expr-bridge.js";

export interface PresolveAIOptions {
  /** Maximum fixpoint iterations across abstract domains (default: 25). */
  maxIterations?: number | undefined;
  /** Minimum absolute coefficient on a binary variable to treat as a Big-M candidate (default: 100). */
  minBigMCandidate?: number | undefined;
  /** Ratio `currentM / tightM` above which a Big-M is flagged as weak (default: 2). */
  weakBigMFactor?: number | undefined;
  /** Tolerance for bound feasibility checks (default: 1e-8). */
  tolerance?: number | undefined;
  /** Enable OBBT linear relaxation bound tightening for tight Big-M synthesis (default: true). */
  enableObbt?: boolean | undefined;
}

export interface IisMember {
  kind: "constraint" | "var_bound";
  name: string;
  detail: string;
  range?: SourceRange | undefined;
}

export interface BigMSynthesisItem {
  constraintName: string;
  binaryVarName: string;
  currentBigM: number;
  synthesizedTightBigM: number;
  isWeak: boolean;
  range?: SourceRange | undefined;
}

export interface PresolveAIResult {
  feasible: boolean;
  unbounded: boolean;
  tightenedBounds: Record<string, { low: number; high: number }>;
  objectiveBounds: { low: number; high: number };
  minimalIis: IisMember[];
  unboundedVariables: Array<{ name: string; direction: "below" | "above" | "both"; range?: SourceRange | undefined }>;
  bigMAnalysis: BigMSynthesisItem[];
  diagnostics: DiagnosticItem[];
  domainsUsed: string[];
}

interface PropagationOutcome {
  feasible: boolean;
  box: Map<string, NumericalInterval>;
  conflictReason?: string | undefined;
  conflictVarName?: string | undefined;
  conflictConName?: string | undefined;
}

function isBinaryVar(v: InstantiatedVar): boolean {
  if (v.type === "binary") return true;
  if (v.type === "integer" && Number.isFinite(v.lb) && Number.isFinite(v.ub) && v.lb >= 0 && v.ub <= 1) {
    return true;
  }
  return false;
}

function isIntegerVar(v: InstantiatedVar): boolean {
  return v.type === "integer" || v.type === "binary" || v.type === "semiint";
}

/**
 * Runs combined `NumericalInterval` + `OctagonDBMF64` (and `OctagonDBM`) + `TvpiState` + `Hc4Contractor`
 * propagation over a given subset of constraints and variable bounds.
 */
function propagateAbstractDomains(
  variables: InstantiatedVar[],
  constraints: InstantiatedConstraint[],
  varBoundsOverride?: Map<number, { lb: number; ub: number }>,
  maxIterations = 25,
  tol = 1e-8,
): PropagationOutcome {
  const nVars = variables.length;
  const box = new Map<string, NumericalInterval>();

  // 1. Seed NumericalInterval box from variable bounds
  for (const v of variables) {
    const ov = varBoundsOverride?.get(v.id);
    let lb = ov ? ov.lb : v.lb;
    let ub = ov ? ov.ub : v.ub;

    if (isIntegerVar(v)) {
      if (Number.isFinite(lb)) lb = Math.ceil(lb - tol);
      if (Number.isFinite(ub)) ub = Math.floor(ub + tol);
    }

    if (lb > ub + tol) {
      return {
        feasible: false,
        box,
        conflictVarName: v.name,
        conflictReason: `variable '${v.name}' has conflicting bounds [${lb}, ${ub}]`,
      };
    }

    // Clamp tiny numerical noise when lb slightly exceeds ub within tol
    if (lb > ub) {
      const mid = 0.5 * (lb + ub);
      lb = mid;
      ub = mid;
    }

    box.set(v.name, new NumericalInterval(lb, ub));
  }

  // 2. Initialize OctagonDBMF64 (continuous/mixed) and integer OctagonDBM (if applicable)
  const useOctagon = nVars > 0 && nVars <= 128;
  const octF64 = useOctagon ? new OctagonDBMF64(nVars) : null;
  const allInts = useOctagon && variables.every(isIntegerVar);
  const octI32 = allInts ? new OctagonDBM(nVars) : null;

  if (octF64) {
    for (const v of variables) {
      const iv = box.get(v.name)!;
      const p = v.id * 2;
      if (Number.isFinite(iv.high) && iv.high < OCTAGON_INF_F64 / 4) {
        octF64.setBound(p, p + 1, iv.high * 2);
      }
      if (Number.isFinite(iv.low) && iv.low > -OCTAGON_INF_F64 / 4) {
        octF64.setBound(p + 1, p, -iv.low * 2);
      }
      if (octI32) {
        if (Number.isFinite(iv.high) && Math.abs(iv.high) < OCTAGON_INF / 4) {
          octI32.setBound(p, p + 1, Math.floor(iv.high) * 2);
        }
        if (Number.isFinite(iv.low) && Math.abs(iv.low) < OCTAGON_INF / 4) {
          octI32.setBound(p + 1, p, -Math.ceil(iv.low) * 2);
        }
      }
    }
  }

  // 3. Initialize TvpiState for general 2-variable linear inequalities
  const tvpi = new TvpiState();
  const addLinearToRelationalDomains = (con: InstantiatedConstraint): string | null => {
    if (con.expr.nonlinearTree || (con.expr.quadraticTerms && con.expr.quadraticTerms.length > 0)) {
      return null;
    }
    const nz = con.expr.linearTerms.filter((t) => Math.abs(t.coeff) > 1e-12);
    if (nz.length === 0) {
      const cVal = con.expr.constant;
      if ((Number.isFinite(con.lb) && cVal < con.lb - tol) || (Number.isFinite(con.ub) && cVal > con.ub + tol)) {
        return `constant constraint '${con.name}' evaluates to ${cVal}, outside [${con.lb}, ${con.ub}]`;
      }
      return null;
    }

    if (nz.length === 1) {
      const t = nz[0]!;
      const v = variables[t.varId];
      if (!v) return null;
      const a = t.coeff;
      let impLo = -Infinity;
      let impHi = Infinity;
      if (a > 0) {
        if (Number.isFinite(con.lb)) impLo = (con.lb - con.expr.constant) / a;
        if (Number.isFinite(con.ub)) impHi = (con.ub - con.expr.constant) / a;
      } else {
        if (Number.isFinite(con.ub)) impLo = (con.ub - con.expr.constant) / a;
        if (Number.isFinite(con.lb)) impHi = (con.lb - con.expr.constant) / a;
      }
      const cur = box.get(v.name)!;
      const nextLo = Math.max(cur.low, impLo);
      const nextHi = Math.min(cur.high, impHi);
      if (nextLo > nextHi + tol) {
        return `constraint '${con.name}' implies '${v.name}' in [${impLo}, ${impHi}], conflicting with [${cur.low}, ${cur.high}]`;
      }
      box.set(v.name, new NumericalInterval(Math.min(nextLo, nextHi), Math.max(nextLo, nextHi)));
      if (octF64) {
        const p = v.id * 2;
        if (Number.isFinite(nextHi) && nextHi < OCTAGON_INF_F64 / 4) octF64.setBound(p, p + 1, nextHi * 2);
        if (Number.isFinite(nextLo) && nextLo > -OCTAGON_INF_F64 / 4) octF64.setBound(p + 1, p, -nextLo * 2);
      }
      if (octI32) {
        const p = v.id * 2;
        if (Number.isFinite(nextHi) && Math.abs(nextHi) < OCTAGON_INF / 4) {
          octI32.setBound(p, p + 1, Math.floor(nextHi + tol) * 2);
        }
        if (Number.isFinite(nextLo) && Math.abs(nextLo) < OCTAGON_INF / 4) {
          octI32.setBound(p + 1, p, -Math.ceil(nextLo - tol) * 2);
        }
      }
      return null;
    }

    if (nz.length === 2) {
      const t1 = nz[0]!;
      const t2 = nz[1]!;
      const v1 = variables[t1.varId];
      const v2 = variables[t2.varId];
      if (!v1 || !v2 || v1.id === v2.id) return null;

      // Feed into TVPI: a*v1 + b*v2 <= rhs and -a*v1 - b*v2 <= -lhs
      if (Number.isFinite(con.ub)) {
        const rhs = con.ub - con.expr.constant;
        if (!tvpi.addInequality(v1.name, v2.name, t1.coeff, t2.coeff, rhs)) {
          return `2-variable linear system including '${con.name}' is infeasible (TVPI Fourier-Motzkin conflict)`;
        }
      }
      if (Number.isFinite(con.lb)) {
        const rhs = -(con.lb - con.expr.constant);
        if (!tvpi.addInequality(v1.name, v2.name, -t1.coeff, -t2.coeff, rhs)) {
          return `2-variable linear system including '${con.name}' is infeasible (TVPI Fourier-Motzkin conflict)`;
        }
      }

      // Feed octagonal form ±v1 ± v2 <= rhs into OctagonDBMF64 / OctagonDBM
      if (octF64 && Math.abs(Math.abs(t1.coeff) - Math.abs(t2.coeff)) <= 1e-12 && Math.abs(t1.coeff) > 1e-12) {
        const scale = Math.abs(t1.coeff);
        const s1 = t1.coeff > 0 ? 1 : -1;
        const s2 = t2.coeff > 0 ? 1 : -1;
        const p1 = v1.id * 2;
        const p2 = v2.id * 2;

        const addOctHalf = (sign1: number, sign2: number, bound: number): void => {
          // sign1 * v1 + sign2 * v2 <= bound
          // Index convention: 2*k is +x_k, 2*k+1 is -x_k, M[r, c] is var(r) - var(c) <= M[r, c]
          const r1 = sign1 > 0 ? p1 : p1 + 1;
          const c2 = sign2 > 0 ? p2 + 1 : p2;
          const r2 = sign2 > 0 ? p2 : p2 + 1;
          const c1 = sign1 > 0 ? p1 + 1 : p1;
          octF64.setBound(r1, c2, bound);
          octF64.setBound(r2, c1, bound);
          if (octI32 && Number.isInteger(bound)) {
            octI32.setBound(r1, c2, bound);
            octI32.setBound(r2, c1, bound);
          }
        };

        if (Number.isFinite(con.ub)) {
          addOctHalf(s1, s2, (con.ub - con.expr.constant) / scale);
        }
        if (Number.isFinite(con.lb)) {
          addOctHalf(-s1, -s2, -(con.lb - con.expr.constant) / scale);
        }
      }
    }
    return null;
  };

  for (const con of constraints) {
    if (con.dropped) continue;
    const conflict = addLinearToRelationalDomains(con);
    if (conflict) {
      return { feasible: false, box, conflictConName: con.name, conflictReason: conflict };
    }
  }

  // Feed unary box bounds into TVPI via paired variables so TVPI can close unary+binary constraints
  if (tvpi.pairs.size > 0) {
    for (const key of tvpi.pairs.keys()) {
      const [uName, vName] = key.split("|");
      if (!uName || !vName) continue;
      const uIv = box.get(uName);
      const vIv = box.get(vName);
      if (uIv) {
        if (Number.isFinite(uIv.high) && !tvpi.addInequality(uName, vName, 1, 0, uIv.high)) {
          return {
            feasible: false,
            box,
            conflictReason: `variable '${uName}' upper bound (${uIv.high}) conflicts with 2-variable linear constraints (TVPI)`,
          };
        }
        if (Number.isFinite(uIv.low) && !tvpi.addInequality(uName, vName, -1, 0, -uIv.low)) {
          return {
            feasible: false,
            box,
            conflictReason: `variable '${uName}' lower bound (${uIv.low}) conflicts with 2-variable linear constraints (TVPI)`,
          };
        }
      }
      if (vIv) {
        if (Number.isFinite(vIv.high) && !tvpi.addInequality(uName, vName, 0, 1, vIv.high)) {
          return {
            feasible: false,
            box,
            conflictReason: `variable '${vName}' upper bound (${vIv.high}) conflicts with 2-variable linear constraints (TVPI)`,
          };
        }
        if (Number.isFinite(vIv.low) && !tvpi.addInequality(uName, vName, 0, -1, -vIv.low)) {
          return {
            feasible: false,
            box,
            conflictReason: `variable '${vName}' lower bound (${vIv.low}) conflicts with 2-variable linear constraints (TVPI)`,
          };
        }
      }
    }
    if (!tvpi.close()) {
      return {
        feasible: false,
        box,
        conflictReason: "relational TVPI closure proved constraint + bound system infeasible",
      };
    }
  }

  // Close Octagon domains and extract tightened intervals
  if (octF64) {
    octF64.close();
    if (octF64.hasNegativeCycle()) {
      return {
        feasible: false,
        box,
        conflictReason: "Octagon DBM closure detected a negative cycle (infeasible difference/bounds system)",
      };
    }
    for (const v of variables) {
      const [oLo, oHi] = octF64.getInterval(v.id);
      const cur = box.get(v.name)!;
      const merged = cur.meet(new NumericalInterval(oLo, oHi));
      if (merged.isBottom()) {
        return {
          feasible: false,
          box,
          conflictVarName: v.name,
          conflictReason: `Octagon DBM derived empty interval for '${v.name}'`,
        };
      }
      box.set(v.name, merged);
    }
  }
  if (octI32) {
    octI32.close();
    if (octI32.hasNegativeCycle()) {
      return {
        feasible: false,
        box,
        conflictReason: "Integer Octagon DBM detected a negative cycle (infeasible integer system)",
      };
    }
    for (const v of variables) {
      const iLo = octI32.getLowerBound(v.id);
      const iHi = octI32.getUpperBound(v.id);
      const cur = box.get(v.name)!;
      const merged = cur.meet(
        new NumericalInterval(iLo <= -OCTAGON_INF / 2 ? -Infinity : iLo, iHi >= OCTAGON_INF / 2 ? Infinity : iHi),
      );
      if (merged.isBottom()) {
        return {
          feasible: false,
          box,
          conflictVarName: v.name,
          conflictReason: `Integer Octagon DBM derived empty domain for '${v.name}'`,
        };
      }
      box.set(v.name, merged);
    }
  }

  // 4. Pre-compile HC4 ExprNodes for all active constraints and run HC4 + NumericalInterval fixpoint
  const compiledCons = constraints
    .filter((c) => !c.dropped)
    .map((con) => ({
      con,
      node: flatExprToHc4Node(con.expr, variables),
    }));

  const hc4Box = toHc4Box(box);

  for (let iter = 0; iter < maxIterations; iter++) {
    let changed = false;

    for (const { con, node } of compiledCons) {
      // Forward outward-rounded interval evaluation first (soundness check even if node == null)
      const fwdIv = evalFlatExprInterval(con.expr, hc4Box, variables);
      if (Number.isNaN(fwdIv.lo) || Number.isNaN(fwdIv.hi) || fwdIv.lo > fwdIv.hi) {
        return {
          feasible: false,
          box,
          conflictConName: con.name,
          conflictReason: `expression domain became empty in constraint '${con.name}'`,
        };
      }
      if (Number.isFinite(con.ub) && fwdIv.lo > con.ub + tol) {
        return {
          feasible: false,
          box,
          conflictConName: con.name,
          conflictReason: `constraint '${con.name}' lower enclosure (${fwdIv.lo}) exceeds upper bound (${con.ub})`,
        };
      }
      if (Number.isFinite(con.lb) && fwdIv.hi < con.lb - tol) {
        return {
          feasible: false,
          box,
          conflictConName: con.name,
          conflictReason: `constraint '${con.name}' upper enclosure (${fwdIv.hi}) falls below lower bound (${con.lb})`,
        };
      }

      if (!node) continue;

      const beforeSnapshot = new Map<string, [number, number]>();
      for (const [k, iv] of hc4Box.entries()) {
        beforeSnapshot.set(k, [iv.lo, iv.hi]);
      }

      if (Number.isFinite(con.lb) && Number.isFinite(con.ub) && Math.abs(con.ub - con.lb) <= tol) {
        const mid = 0.5 * (con.lb + con.ub);
        if (!Hc4Contractor.revise({ expr: node, rel: "==", rhs: mid }, hc4Box)) {
          return {
            feasible: false,
            box,
            conflictConName: con.name,
            conflictReason: `HC4 contractor proved equality constraint '${con.name}' infeasible`,
          };
        }
      } else {
        if (Number.isFinite(con.ub)) {
          if (!Hc4Contractor.revise({ expr: node, rel: "<=", rhs: con.ub + tol }, hc4Box)) {
            return {
              feasible: false,
              box,
              conflictConName: con.name,
              conflictReason: `HC4 contractor proved upper bound of '${con.name}' infeasible`,
            };
          }
        }
        if (Number.isFinite(con.lb)) {
          if (!Hc4Contractor.revise({ expr: node, rel: ">=", rhs: con.lb - tol }, hc4Box)) {
            return {
              feasible: false,
              box,
              conflictConName: con.name,
              conflictReason: `HC4 contractor proved lower bound of '${con.name}' infeasible`,
            };
          }
        }
      }

      // Sync integer rounding and check if anything changed
      for (const v of variables) {
        const hIv = hc4Box.get(v.name);
        if (!hIv) continue;
        let lo = hIv.lo;
        let hi = hIv.hi;
        if (isIntegerVar(v)) {
          if (Number.isFinite(lo)) lo = Math.ceil(lo - tol);
          if (Number.isFinite(hi)) hi = Math.floor(hi + tol);
        }
        if (lo > hi + tol) {
          return {
            feasible: false,
            box,
            conflictConName: con.name,
            conflictVarName: v.name,
            conflictReason: `HC4 + integrality narrowed '${v.name}' to empty interval [${lo}, ${hi}] via '${con.name}'`,
          };
        }
        if (lo > hi) {
          const mid = 0.5 * (lo + hi);
          lo = mid;
          hi = mid;
        }
        hc4Box.set(v.name, new Interval(lo, hi));
        const prev = beforeSnapshot.get(v.name);
        if (!prev || Math.abs(prev[0] - lo) > 1e-11 || Math.abs(prev[1] - hi) > 1e-11) {
          changed = true;
        }
      }
    }

    if (!changed) break;
  }

  for (const v of variables) {
    const hIv = hc4Box.get(v.name);
    if (hIv) {
      box.set(v.name, new NumericalInterval(hIv.lo, hIv.hi));
    }
  }

  return { feasible: true, box };
}

/**
 * Extracts a minimal Irreducible Inconsistent Subsystem (IIS) using Deletion Filtering
 * over constraints and variable bounds.
 */
function extractMinimalIis(
  variables: InstantiatedVar[],
  activeConstraints: InstantiatedConstraint[],
  model: AmplModel | undefined,
  maxIterations: number,
  tol: number,
): IisMember[] {
  // Check if variable bounds alone are already infeasible
  const emptyConResult = propagateAbstractDomains(variables, [], undefined, maxIterations, tol);
  if (!emptyConResult.feasible) {
    const varMembers: IisMember[] = [];
    for (const v of variables) {
      if (v.lb > v.ub + tol) {
        varMembers.push({
          kind: "var_bound",
          name: v.name,
          detail: `lb (${v.lb}) > ub (${v.ub})`,
          range: findVarSourceRange(v, model),
        });
      }
    }
    if (varMembers.length > 0) return varMembers;
  }

  // Deletion filter over constraints
  const currentCons = [...activeConstraints];
  for (let i = activeConstraints.length - 1; i >= 0; i--) {
    const candidate = activeConstraints[i]!;
    const idx = currentCons.indexOf(candidate);
    if (idx < 0) continue;
    const without = currentCons.filter((c) => c !== candidate);
    const res = propagateAbstractDomains(variables, without, undefined, maxIterations, tol);
    if (!res.feasible) {
      currentCons.splice(idx, 1);
    }
  }

  // Deletion filter over finite variable bounds involved in the IIS
  const varOverrides = new Map<number, { lb: number; ub: number }>();
  for (const v of variables) {
    varOverrides.set(v.id, { lb: v.lb, ub: v.ub });
  }
  const essentialVarBounds: IisMember[] = [];

  // Identify variables referenced in currentCons
  const referencedVarIds = new Set<number>();
  for (const c of currentCons) {
    for (const t of c.expr.linearTerms) referencedVarIds.add(t.varId);
    if (c.expr.quadraticTerms) {
      for (const qt of c.expr.quadraticTerms) {
        referencedVarIds.add(qt.var1Id);
        referencedVarIds.add(qt.var2Id);
      }
    }
  }

  for (const v of variables) {
    if (!referencedVarIds.has(v.id) && currentCons.length > 0) continue;
    const cur = varOverrides.get(v.id)!;

    if (Number.isFinite(cur.lb)) {
      const savedLb = cur.lb;
      cur.lb = -Infinity;
      const test = propagateAbstractDomains(variables, currentCons, varOverrides, maxIterations, tol);
      if (test.feasible) {
        cur.lb = savedLb;
        essentialVarBounds.push({
          kind: "var_bound",
          name: v.name,
          detail: `${v.name} >= ${savedLb}`,
          range: findVarSourceRange(v, model),
        });
      }
    }
    if (Number.isFinite(cur.ub)) {
      const savedUb = cur.ub;
      cur.ub = Infinity;
      const test = propagateAbstractDomains(variables, currentCons, varOverrides, maxIterations, tol);
      if (test.feasible) {
        cur.ub = savedUb;
        essentialVarBounds.push({
          kind: "var_bound",
          name: v.name,
          detail: `${v.name} <= ${savedUb}`,
          range: findVarSourceRange(v, model),
        });
      }
    }
  }

  const members: IisMember[] = currentCons.map((c) => ({
    kind: "constraint" as const,
    name: c.name,
    detail: `${formatFlatExprSummary(c.expr, variables)} in [${c.lb}, ${c.ub}]`,
    range: findConstraintSourceRange(c.name, model),
  }));

  members.push(...essentialVarBounds);
  return members;
}

/**
 * Checks whether a linear problem has an unbounded recession ray `d` such that
 * `A d` stays inside constraint recession directions and `c^T d` strictly improves the objective.
 */
function findLinearRecessionRay(
  problem: InstantiatedProblem,
  box: Map<string, NumericalInterval>,
  tol: number,
): { varName: string; direction: "below" | "above" } | null {
  if (problem.objective.expr.nonlinearTree || problem.objective.expr.quadraticTerms?.length) {
    return null;
  }
  const activeCons = problem.constraints.filter((c) => !c.dropped);
  if (activeCons.some((c) => c.expr.nonlinearTree || c.expr.quadraticTerms?.length)) {
    return null;
  }

  const n = problem.variables.length;
  const isMax = problem.objective.direction === "maximize";
  const objCoeffs = new Array<number>(n).fill(0);
  for (const t of problem.objective.expr.linearTerms) {
    if (t.varId >= 0 && t.varId < n) {
      objCoeffs[t.varId] = (objCoeffs[t.varId] ?? 0) + (isMax ? t.coeff : -t.coeff);
    }
  }

  const canGoUp = new Array<boolean>(n).fill(false);
  const canGoDown = new Array<boolean>(n).fill(false);
  for (let j = 0; j < n; j++) {
    const iv = box.get(problem.variables[j]!.name);
    if (!iv) continue;
    canGoUp[j] = iv.high === Infinity;
    canGoDown[j] = iv.low === -Infinity;
  }

  const isRayValid = (d: number[]): boolean => {
    let objGain = 0;
    for (let j = 0; j < n; j++) {
      const dj = d[j]!;
      if (dj > tol && !canGoUp[j]) return false;
      if (dj < -tol && !canGoDown[j]) return false;
      objGain += objCoeffs[j]! * dj;
    }
    if (objGain <= tol) return false;

    for (const c of activeCons) {
      let act = 0;
      for (const t of c.expr.linearTerms) {
        act += t.coeff * (d[t.varId] ?? 0);
      }
      if (Number.isFinite(c.ub) && act > tol) return false;
      if (Number.isFinite(c.lb) && act < -tol) return false;
    }
    return true;
  };

  // Test single-coordinate rays
  for (let j = 0; j < n; j++) {
    if (canGoUp[j] && objCoeffs[j]! > tol) {
      const d = new Array<number>(n).fill(0);
      d[j] = 1;
      if (isRayValid(d)) return { varName: problem.variables[j]!.name, direction: "above" };
    }
    if (canGoDown[j] && objCoeffs[j]! < -tol) {
      const d = new Array<number>(n).fill(0);
      d[j] = -1;
      if (isRayValid(d)) return { varName: problem.variables[j]!.name, direction: "below" };
    }
  }

  // Test objective-projected ray
  const gradRay = new Array<number>(n).fill(0);
  let bestVar = -1;
  let bestMag = 0;
  for (let j = 0; j < n; j++) {
    const c = objCoeffs[j]!;
    if (c > tol && canGoUp[j]) gradRay[j] = c;
    else if (c < -tol && canGoDown[j]) gradRay[j] = c;
    if (Math.abs(gradRay[j]!) > bestMag) {
      bestMag = Math.abs(gradRay[j]!);
      bestVar = j;
    }
  }
  if (bestVar >= 0 && isRayValid(gradRay)) {
    return {
      varName: problem.variables[bestVar]!.name,
      direction: gradRay[bestVar]! > 0 ? "above" : "below",
    };
  }

  // Test pairwise recession rays (e.g. x - y <= 10 with max x => d = (1, 1))
  if (n <= 40) {
    for (let j = 0; j < n; j++) {
      for (let k = j + 1; k < n; k++) {
        for (const sj of [-1, 0, 1]) {
          if (sj === 1 && !canGoUp[j]) continue;
          if (sj === -1 && !canGoDown[j]) continue;
          for (const sk of [-1, 0, 1]) {
            if (sj === 0 && sk === 0) continue;
            if (sk === 1 && !canGoUp[k]) continue;
            if (sk === -1 && !canGoDown[k]) continue;
            const d = new Array<number>(n).fill(0);
            d[j] = sj;
            d[k] = sk;
            if (isRayValid(d)) {
              const targetIdx = Math.abs(objCoeffs[j]!) >= Math.abs(objCoeffs[k]!) ? j : k;
              return {
                varName: problem.variables[targetIdx]!.name,
                direction: d[targetIdx]! > 0 ? "above" : "below",
              };
            }
          }
        }
      }
    }
  }

  return null;
}

/**
 * Lightweight linear OBBT bound over `restExpr` subject to `otherCons` and variable `box`.
 * Uses dual-multiplier combination of active linear constraints when linear, intersecting with interval bounds.
 */
function computeLinearObbtBounds(
  restExpr: FlatExpression,
  variables: InstantiatedVar[],
  otherCons: InstantiatedConstraint[],
  box: Map<string, NumericalInterval>,
): { low: number; high: number } {
  const hc4Box = toHc4Box(box);
  const iv = evalFlatExprInterval(restExpr, hc4Box, variables);
  let bestLo = iv.lo;
  let bestHi = iv.hi;

  if (restExpr.nonlinearTree || restExpr.quadraticTerms?.length) {
    return { low: bestLo, high: bestHi };
  }

  // Check if any linear constraint `c` in `otherCons` dominates a positive-scaled combination of `restExpr`
  // Specifically, for each constraint `c` with linear form `a^T x in [c.lb, c.ub]`, write:
  //   restExpr = alpha * (a^T x) + residual(x)
  // and evaluate `alpha * [c.lb, c.ub] + interval(residual(x))`!
  // This exact Lagrangian / OBBT relaxation tightens coupled sums like `x + y <= 10` when restExpr = `2*x + 2*y`!
  const n = variables.length;
  const rCoeffs = new Array<number>(n).fill(0);
  for (const t of restExpr.linearTerms) {
    rCoeffs[t.varId] = (rCoeffs[t.varId] ?? 0) + t.coeff;
  }

  for (const c of otherCons) {
    if (c.dropped || c.expr.nonlinearTree || c.expr.quadraticTerms?.length) continue;
    const cCoeffs = new Array<number>(n).fill(0);
    for (const t of c.expr.linearTerms) {
      cCoeffs[t.varId] = (cCoeffs[t.varId] ?? 0) + t.coeff;
    }

    // Collect candidate multipliers alpha = r_j / c_j
    const alphas = new Set<number>();
    for (let j = 0; j < n; j++) {
      if (Math.abs(cCoeffs[j]!) > 1e-12 && Math.abs(rCoeffs[j]!) > 1e-12) {
        alphas.add(rCoeffs[j]! / cCoeffs[j]!);
      }
    }

    for (const alpha of alphas) {
      // Check bounds from c: a^T x in [c.lb - c.constant, c.ub - c.constant]
      const cBodyLo = Number.isFinite(c.lb) ? c.lb - c.expr.constant : -Infinity;
      const cBodyHi = Number.isFinite(c.ub) ? c.ub - c.expr.constant : Infinity;
      const scaledC =
        alpha >= 0
          ? new Interval(
              cBodyLo === -Infinity ? -Infinity : alpha * cBodyLo,
              cBodyHi === Infinity ? Infinity : alpha * cBodyHi,
            )
          : new Interval(
              cBodyHi === Infinity ? -Infinity : alpha * cBodyHi,
              cBodyLo === -Infinity ? Infinity : alpha * cBodyLo,
            );

      // Residual = restExpr.constant + sum_j (r_j - alpha * c_j) * x_j
      let resIv = new Interval(restExpr.constant, restExpr.constant);
      for (let j = 0; j < n; j++) {
        const diffCoeff = rCoeffs[j]! - alpha * cCoeffs[j]!;
        if (Math.abs(diffCoeff) <= 1e-12) continue;
        const vIv = hc4Box.get(variables[j]!.name) ?? new Interval(variables[j]!.lb, variables[j]!.ub);
        const loTerm = diffCoeff >= 0 ? diffCoeff * vIv.lo : diffCoeff * vIv.hi;
        const hiTerm = diffCoeff >= 0 ? diffCoeff * vIv.hi : diffCoeff * vIv.lo;
        resIv = new Interval(resIv.lo + loTerm, resIv.hi + hiTerm);
      }

      const candLo = scaledC.lo + resIv.lo;
      const candHi = scaledC.hi + resIv.hi;
      if (Number.isFinite(candLo) && candLo > bestLo) bestLo = candLo;
      if (Number.isFinite(candHi) && candHi < bestHi) bestHi = candHi;
    }
  }

  return { low: bestLo, high: bestHi };
}

/**
 * Runs abstract-interpretation pre-solve verification on an `InstantiatedProblem`.
 */
export function analyzeAmplPresolveAI(
  problem: InstantiatedProblem,
  model?: AmplModel | undefined,
  options: PresolveAIOptions = {},
): PresolveAIResult {
  const maxIterations = options.maxIterations ?? 25;
  const minBigMCandidate = options.minBigMCandidate ?? 100;
  const weakBigMFactor = options.weakBigMFactor ?? 2;
  const tol = options.tolerance ?? 1e-8;
  const enableObbt = options.enableObbt ?? true;

  const diagnostics: DiagnosticItem[] = [];
  const activeCons = problem.constraints.filter((c) => !c.dropped);

  // 1. Run abstract domain fixpoint propagation
  const prop = propagateAbstractDomains(problem.variables, activeCons, undefined, maxIterations, tol);

  const tightenedBounds: Record<string, { low: number; high: number }> = {};
  const unboundedVariables: PresolveAIResult["unboundedVariables"] = [];

  for (const v of problem.variables) {
    const iv = prop.box.get(v.name) ?? new NumericalInterval(v.lb, v.ub);
    tightenedBounds[v.name] = { low: iv.low, high: iv.high };
    if (prop.feasible && (iv.low === -Infinity || iv.high === Infinity)) {
      const dir = iv.low === -Infinity && iv.high === Infinity ? "both" : iv.low === -Infinity ? "below" : "above";
      unboundedVariables.push({
        name: v.name,
        direction: dir,
        range: findVarSourceRange(v, model),
      });
    }
  }

  // 2. Early Infeasibility + Minimal IIS Extraction (M9520)
  if (!prop.feasible) {
    const minimalIis = extractMinimalIis(problem.variables, activeCons, model, maxIterations, tol);
    const primaryRange =
      minimalIis.find((m) => m.range)?.range ??
      (prop.conflictConName ? findConstraintSourceRange(prop.conflictConName, model) : undefined);

    const summaryList =
      minimalIis.length > 0
        ? minimalIis.map((m) => m.name).join(", ")
        : (prop.conflictReason ?? "abstract domain conflict");

    diagnostics.push({
      code: AmplErrorCode.EARLY_INFEASIBILITY.code,
      rule: AmplErrorCode.EARLY_INFEASIBILITY.rule,
      severity: AmplErrorCode.EARLY_INFEASIBILITY.severity,
      message: AmplErrorCode.EARLY_INFEASIBILITY.message(
        `${prop.conflictReason ?? "empty feasible region"}; minimal IIS: [${summaryList}]`,
      ),
      range: primaryRange,
      relatedInformation: minimalIis.map((m) => rangeToRelatedInfo(`IIS ${m.kind} '${m.name}': ${m.detail}`, m.range)),
    });

    return {
      feasible: false,
      unbounded: false,
      tightenedBounds,
      objectiveBounds: { low: Infinity, high: -Infinity },
      minimalIis,
      unboundedVariables: [],
      bigMAnalysis: [],
      diagnostics,
      domainsUsed: ["NumericalInterval", "Hc4Contractor", "OctagonDBMF64", "TvpiState"],
    };
  }

  // 3. Objective interval enclosure + Unboundedness Detection (M9521)
  const hc4Box = toHc4Box(prop.box);
  const objIv = evalFlatExprInterval(problem.objective.expr, hc4Box, problem.variables);
  const isMax = problem.objective.direction === "maximize";
  const objUnboundedInDir = isMax ? objIv.hi === Infinity : objIv.lo === -Infinity;
  const linearRay = findLinearRecessionRay(problem, prop.box, tol);
  const isNonlinearObj =
    Boolean(problem.objective.expr.nonlinearTree) ||
    Boolean(problem.objective.expr.quadraticTerms && problem.objective.expr.quadraticTerms.length > 0);

  let unbounded = false;
  if (linearRay) {
    unbounded = true;
    const targetVar = problem.variables.find((v) => v.name === linearRay.varName);
    const range =
      (targetVar ? findVarSourceRange(targetVar, model) : undefined) ??
      findObjectiveSourceRange(problem.objective.name, model);
    diagnostics.push({
      code: AmplErrorCode.UNBOUNDED_MODEL.code,
      rule: AmplErrorCode.UNBOUNDED_MODEL.rule,
      severity: AmplErrorCode.UNBOUNDED_MODEL.severity,
      message: AmplErrorCode.UNBOUNDED_MODEL.message(linearRay.varName, linearRay.direction),
      range,
    });
  } else if (objUnboundedInDir && (isNonlinearObj || activeCons.length === 0)) {
    unbounded = true;
    const objRange = findObjectiveSourceRange(problem.objective.name, model);
    const unboundedVarInObj = problem.objective.expr.linearTerms
      .map((t) => problem.variables[t.varId])
      .find((v) => v && (prop.box.get(v.name)?.low === -Infinity || prop.box.get(v.name)?.high === Infinity));
    const targetName = unboundedVarInObj?.name ?? problem.objective.name;
    diagnostics.push({
      code: AmplErrorCode.UNBOUNDED_MODEL.code,
      rule: AmplErrorCode.UNBOUNDED_MODEL.rule,
      severity: AmplErrorCode.UNBOUNDED_MODEL.severity,
      message: AmplErrorCode.UNBOUNDED_MODEL.message(targetName, isMax ? "above (+Infinity)" : "below (-Infinity)"),
      range: (unboundedVarInObj ? findVarSourceRange(unboundedVarInObj, model) : undefined) ?? objRange,
    });
  }

  // 4. Big-M Tightening & OBBT Weak Big-M Detection (M9522)
  const bigMAnalysis: BigMSynthesisItem[] = [];
  for (const con of activeCons) {
    const binaryTerms = con.expr.linearTerms.filter((t) => {
      const v = problem.variables[t.varId];
      return v && isBinaryVar(v) && Math.abs(t.coeff) >= minBigMCandidate;
    });

    for (const bTerm of binaryTerms) {
      const zVar = problem.variables[bTerm.varId]!;
      const mCoeff = bTerm.coeff;

      // Build problem box using all constraints EXCEPT `con` so Big-M isn't self-bounding
      const otherCons = activeCons.filter((c) => c.id !== con.id);
      const subProp = propagateAbstractDomains(problem.variables, otherCons, undefined, maxIterations, tol);
      if (!subProp.feasible) continue;

      const restExpr: FlatExpression = {
        constant: con.expr.constant,
        linearTerms: con.expr.linearTerms.filter((t) => t.varId !== bTerm.varId),
        quadraticTerms: con.expr.quadraticTerms,
        nonlinearTree: con.expr.nonlinearTree,
      };

      const restBounds = enableObbt
        ? computeLinearObbtBounds(restExpr, problem.variables, otherCons, subProp.box)
        : (() => {
            const iv = evalFlatExprInterval(restExpr, toHc4Box(subProp.box), problem.variables);
            return { low: iv.lo, high: iv.hi };
          })();

      let currentM: number | null = null;
      let tightM: number | null = null;

      if (Number.isFinite(con.ub)) {
        if (mCoeff < 0) {
          // restExpr - M * z <= ub  => active when z=0, relaxed when z=1: M >= rHi - ub
          currentM = -mCoeff;
          if (Number.isFinite(restBounds.high)) {
            tightM = Math.max(0, restBounds.high - con.ub);
          }
        } else if (mCoeff > 0 && con.ub >= mCoeff - 1e-6) {
          // restExpr + M * z <= rhs0 + M => active when z=1, relaxed when z=0: M >= rHi - rhs0
          const rhs0 = con.ub - mCoeff;
          currentM = mCoeff;
          if (Number.isFinite(restBounds.high)) {
            tightM = Math.max(0, restBounds.high - rhs0);
          }
        }
      }

      if (tightM === null && Number.isFinite(con.lb)) {
        if (mCoeff > 0) {
          // restExpr + M * z >= lb => active when z=0, relaxed when z=1: M >= lb - rLo
          currentM = mCoeff;
          if (Number.isFinite(restBounds.low)) {
            tightM = Math.max(0, con.lb - restBounds.low);
          }
        } else if (mCoeff < 0 && con.lb <= mCoeff + 1e-6) {
          // restExpr - M * z >= rhs0 - M => M >= rhs0 - rLo
          const rhs0 = con.lb - mCoeff;
          currentM = -mCoeff;
          if (Number.isFinite(restBounds.low)) {
            tightM = Math.max(0, rhs0 - restBounds.low);
          }
        }
      }

      if (currentM !== null && tightM !== null && Number.isFinite(tightM)) {
        const roundedTight = Math.ceil(tightM * 1e6) / 1e6;
        const isWeak = currentM > Math.max(roundedTight * weakBigMFactor, roundedTight + 10);
        const range = findConstraintSourceRange(con.name, model);

        bigMAnalysis.push({
          constraintName: con.name,
          binaryVarName: zVar.name,
          currentBigM: currentM,
          synthesizedTightBigM: roundedTight,
          isWeak,
          range,
        });

        if (isWeak) {
          diagnostics.push({
            code: AmplErrorCode.WEAK_BIG_M.code,
            rule: AmplErrorCode.WEAK_BIG_M.rule,
            severity: AmplErrorCode.WEAK_BIG_M.severity,
            message: AmplErrorCode.WEAK_BIG_M.message(con.name, currentM, roundedTight),
            range,
          });
        }
      }
    }
  }

  return {
    feasible: true,
    unbounded,
    tightenedBounds,
    objectiveBounds: { low: objIv.lo, high: objIv.hi },
    minimalIis: [],
    unboundedVariables,
    bigMAnalysis,
    diagnostics,
    domainsUsed: ["NumericalInterval", "Hc4Contractor", "OctagonDBMF64", "TvpiState"],
  };
}
