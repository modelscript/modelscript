// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Procedural algorithm statement execution module.
 * Executes Modelica algorithm sections (`for`, `while`, `assignment`, `if`, `when`, `return`, `break`)
 * using the DAEBuilder AST and dense environment vectors.
 */

export {
  evaluateArenaFunctionCall,
  lookupRecordConstructorArena,
} from "./wasm_statement_executor/ceval_function_call.js";
export { executeArenaCEvalStatements } from "./wasm_statement_executor/ceval_statements.js";
export { executeArenaFunctionAsync, executeArenaStatementsAsync } from "./wasm_statement_executor/runtime_async.js";
export { executeArenaFunction, executeArenaStatements } from "./wasm_statement_executor/runtime_sync.js";
export {
  ArenaBreakSignal,
  ArenaReturnSignal,
  countArenaStatementSlots,
  skipArenaStatement,
  type StatementExecutionDebugger,
} from "./wasm_statement_executor/shared.js";
