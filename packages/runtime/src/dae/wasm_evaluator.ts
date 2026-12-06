// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WASM Evaluator runtime module.
 * Provides high-performance expression evaluation and forward-mode Automatic Differentiation (AD)
 * over the DAEBuilder AST.
 */

export { evaluateArrayBuiltin, evaluateBuiltinMathFunction } from "./evaluator/builtins.js";
export { Dual, computeArenaExprPurityBitset, evaluateArenaDualJacobianColumnWasm } from "./evaluator/dual.js";
export { evaluateArenaDualExpression } from "./evaluator/dual_expr_eval.js";
export { evaluateArenaDualFlat } from "./evaluator/dual_flat_eval.js";
export {
  arenaValueToScalar,
  canUseScalarFastPath,
  evaluateArenaArgValue,
  evaluateArenaRuntime,
  evaluateWhenConditionRuntime,
  setInitPreVarIds,
} from "./evaluator/runtime_eval.js";
export { evaluateArenaExpression } from "./evaluator/symbolic_eval.js";
export { evalRawSubscriptIndex } from "./evaluator/symbolic_helpers.js";
export {
  buildArenaFilledArray,
  flattenArenaArray,
  getArenaArrayShape,
  getSequenceElements,
  isArenaObject,
  splitTopLevelIndices,
  type ArenaObjectValue,
  type ArenaValue,
} from "./evaluator/value_types.js";
