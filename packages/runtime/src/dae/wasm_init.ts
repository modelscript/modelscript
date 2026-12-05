// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dedicated Initialization BLT Transformer & Initial Equation Solver.
 *
 * Constructs bipartite graphs and solves initial conditions natively on the DAEBuilder
 * at t=0 before time integration begins:
 *   - Treats `fixed=true` variables and parameters as hard knowns
 *   - Rotates derivatives der(x) into pure algebraic unknowns
 *   - Solves explicit assignments and implicit algebraic loops via sparse analytical Newton-Raphson
 *   - Provides multi-strategy homotopy continuation fallback for stiff/nonlinear initialization
 */

export { buildInitBLT } from "./wasm_init/blt.js";
export { _depsExcluding, extractVariableBoundsAndNominal } from "./wasm_init/helpers.js";
export {
  FixedPointHomotopy,
  ParameterContinuation,
  ResidualHomotopy,
  SymbolicHomotopy,
  resolveStrategies,
  runArenaHomotopyFallback,
  runOperatorHomotopy,
  solveWithAutoHomotopy,
} from "./wasm_init/homotopy_strategies.js";
export { solveImplicitBlock, solveInitialEquationsArena } from "./wasm_init/solver.js";
export {
  diagnoseInitializationSystem,
  type AlgorithmInitBlock,
  type ArenaInitSolverResult,
  type ExplicitInitBlock,
  type HomotopyMode,
  type HomotopyResult,
  type HomotopyStrategy,
  type ImplicitInitBlock,
  type InitBLTResult,
  type InitBlock,
  type InitSystemDiagnostic,
  type VariableBoundsAndNominal,
} from "./wasm_init/types.js";
