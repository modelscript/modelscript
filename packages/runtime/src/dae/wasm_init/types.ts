// SPDX-License-Identifier: AGPL-3.0-or-later

import { StaticTapeBuilder } from "../../autodiff/wasm_tape.js";

/** An explicit assignment block: target = expr (no unknowns on RHS). */
export interface ExplicitInitBlock {
  type: "explicit";
  /** Variable name being assigned. */
  target: string;
  /** Expression ID to evaluate. */
  expr: number;
}

/** An implicit algebraic loop block requiring Newton/homotopy solving. */
export interface ImplicitInitBlock {
  type: "implicit";
  /** Unknown variable names in this loop. */
  unknowns: string[];
  /** Equations in the loop (LHS = RHS pairs). */
  equations: { lhs: number; rhs: number }[];
  /** Whether this block contains discrete (Integer/Boolean) variables. */
  hasDiscreteVars: boolean;
}

/** An algorithm section block executed procedurally during initialization. */
export interface AlgorithmInitBlock {
  type: "algorithm";
  /** Start statement index in DAEBuilder. */
  sectionStart: number;
  /** Number of statements in this section. */
  sectionCount: number;
  /** Variables assigned by this algorithm section. */
  targets: string[];
  /** Whether this block comes from an `initial algorithm` section. */
  isInitial: boolean;
}

export type InitBlock = ExplicitInitBlock | ImplicitInitBlock | AlgorithmInitBlock;

/** Result of the initialization BLT transformation. */
export interface InitBLTResult {
  /** Ordered sequence of init blocks (dependencies first). */
  blocks: InitBlock[];
  /** Set of known variable names (parameters, fixed, time). */
  knowns: Set<string>;
  /** Set of unknown variable names (to be solved). */
  unknowns: Set<string>;
  /** Total initial equations considered. */
  equationCount?: number;
  /** Number of equations matched into blocks. */
  matchedEquationCount?: number;
}

export interface InitSystemDiagnostic {
  status: "balanced" | "under-determined" | "over-determined";
  numUnknowns: number;
  numEquations: number;
  /** Positive = missing initial equations (DOF); negative = redundant/conflicting initial equations. */
  degreesOfFreedom: number;
  /** Unknowns not solved by any explicit or implicit initialization block. */
  unmatchedUnknowns: string[];
  message: string;
}

/**
 * Produces structured under/over-determined structural diagnostics for a DAE initialization system
 * (`ModelingToolkit.jl` `InitializationProblem` structural analysis parity).
 */
export function diagnoseInitializationSystem(initBlt: InitBLTResult): InitSystemDiagnostic {
  const solved = new Set<string>();
  let blockEqCount = 0;
  for (const blk of initBlt.blocks) {
    if (blk.type === "explicit") {
      solved.add(blk.target);
      blockEqCount += 1;
    } else if (blk.type === "algorithm") {
      for (const t of blk.targets) solved.add(t);
      blockEqCount += blk.targets.length;
    } else {
      for (const u of blk.unknowns) solved.add(u);
      blockEqCount += blk.equations.length;
    }
  }
  const numUnknowns = initBlt.unknowns.size;
  const numEquations = initBlt.equationCount ?? blockEqCount;
  const degreesOfFreedom = numUnknowns - numEquations;
  const unmatchedUnknowns: string[] = [];
  for (const u of initBlt.unknowns) {
    if (!solved.has(u)) unmatchedUnknowns.push(u);
  }

  let status: InitSystemDiagnostic["status"] = "balanced";
  let message = `Initialization system is balanced (${numEquations} equations, ${numUnknowns} unknowns).`;
  if (degreesOfFreedom > 0 || unmatchedUnknowns.length > 0) {
    status = "under-determined";
    message = `Initialization system is under-determined: ${numUnknowns} unknowns vs ${numEquations} equations (${unmatchedUnknowns.length} unmatched: ${unmatchedUnknowns.slice(0, 5).join(", ")}).`;
  } else if (degreesOfFreedom < 0) {
    status = "over-determined";
    message = `Initialization system is over-determined: ${numEquations} equations for ${numUnknowns} unknowns (${-degreesOfFreedom} redundant/conflicting constraint(s)).`;
  }

  return { status, numUnknowns, numEquations, degreesOfFreedom, unmatchedUnknowns, message };
}

/** Result of initial equation solving natively on the arena. */
export interface ArenaInitSolverResult {
  valuesByStringId: Float64Array;
  iterations: number;
  residualNorm: number;
  converged: boolean;
}

/** Homotopy continuation strategy mode. */
export type HomotopyMode = "none" | "residual" | "symbolic" | "fixed-point" | "parameter" | "auto";

/** Result of a homotopy solve attempt. */
export interface HomotopyResult {
  /** Solved variable values. */
  values: Map<string, number>;
  /** Total iterations used. */
  iterations: number;
  /** Final residual norm. */
  residualNorm: number;
  /** Whether the solver converged (λ reached 1). */
  converged: boolean;
  /** Strategy that was used. */
  strategy: string;
}

/** Common interface for all homotopy strategies. */
export interface HomotopyStrategy {
  /** Human-readable strategy name. */
  name: string;
  /** Attempt to solve the system via homotopy continuation. */
  solve(
    tapeData: { ops: StaticTapeBuilder; outputIndex: number }[],
    unknownList: string[],
    nSolve: number,
    env: Map<string, number>,
    startValues: Map<string, number>,
    maxSteps: number,
  ): HomotopyResult;
}

/** Variable box bounds and nominal scaling value used during initialization. */
export interface VariableBoundsAndNominal {
  min: number;
  max: number;
  nominal: number;
}
