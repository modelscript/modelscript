// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Arena-based DAE printer — reads directly from DAEBuilder
 * without materializing any legacy ModelicaExpression objects.
 *
 * Moved to `@modelscript/runtime` to eliminate the dependency on the symbolics
 * package. Operator string constants are inlined.
 */

import { printDAE as printDAEImpl, printFunction as printFunctionImpl } from "./dae_printer/dae_section_printer.js";
import {
  printEq as printEqImpl,
  printState as printStateImpl,
  printStateMachine as printStateMachineImpl,
  printStmt as printStmtImpl,
} from "./dae_printer/eq_stmt_printer.js";
import {
  getExprRank as getExprRankImpl,
  getExprStringFallback as getExprStringFallbackImpl,
  isNegatedLiteral as isNegatedLiteralImpl,
  printExprToString as printExprToStringImpl,
} from "./dae_printer/expr_helpers.js";
import { printExpr as printExprImpl } from "./dae_printer/expr_printer.js";
import type { PrinterState, Writer } from "./dae_printer/types.js";
import { printVar as printVarImpl } from "./dae_printer/var_printer.js";
import { ArenaStateMachine, ArenaStateMachineState, DAEBuilder } from "./wasm_dae.js";

export type { Writer } from "./dae_printer/types.js";

/**
 * Formats and pretty-prints a flattened {@link DAEBuilder} arena directly into canonical
 * Modelica / OpenModelica flat DAE syntax without allocating intermediate AST objects.
 */
export class ArenaDAEPrinter {
  private readonly state: PrinterState;

  /**
   * Creates a new `ArenaDAEPrinter`.
   *
   * @param out - Output writer receiving formatted text.
   * @param arena - Root DAE arena to print.
   * @param omcCompatibility - If true, enables OpenModelica-compatible canonical ordering and formatting.
   */
  constructor(out: Writer, arena: DAEBuilder, omcCompatibility = false) {
    this.state = {
      out,
      depth: 0,
      arena,
      omcCompatibility,
      visitedFunctions: new Set<DAEBuilder>(),
      isInsideAlgorithm: false,
      insideState: false,
      isOldFrontend: Boolean(arena.extensionMetadata?.["isOldFrontend"]),
      insideDivLhs: false,
    };
  }

  /**
   * Computes a structural sorting rank for an expression node used when canonicalizing
   * commutative/associative operands.
   *
   * @param id - Expression arena ID.
   * @returns Numeric rank (lower values sort earlier).
   */
  public getExprRank(id: number): number {
    return getExprRankImpl(this.state.arena, id);
  }

  /**
   * Returns a lightweight string representation of simple expressions (names, literals, `der`)
   * for lexicographical tie-breaking during operand sorting.
   *
   * @param id - Expression arena ID.
   * @returns Fallback string representation, or `""` for complex expressions.
   */
  public getExprStringFallback(id: number): string {
    return getExprStringFallbackImpl(this.state.arena, id);
  }

  /**
   * Check if an expression is a negated numeric literal (Negate(lit) or Unary(Negate, lit)).
   */
  public isNegatedLiteral(id: number): boolean {
    return isNegatedLiteralImpl(this.state.arena, id);
  }

  /**
   * Formats an expression node into a standalone string without writing to the primary output stream.
   *
   * @param id - Expression arena ID.
   * @returns Formatted Modelica expression string.
   */
  printExprToString(id: number): string {
    return printExprToStringImpl(this.state, id, printExprImpl);
  }

  /**
   * Formats an expression node from the active arena and writes it to the output stream.
   *
   * @param id - Expression arena ID.
   */
  printExpr(id: number): void {
    printExprImpl(this.state, id);
  }

  /**
   * Formats and prints a single variable or parameter declaration at index `idx`,
   * including prefixes, type, array dimensions, attributes, binding expression, and annotations.
   *
   * @param idx - Variable index in the active arena.
   */
  printVar(idx: number): void {
    printVarImpl(this.state, idx);
  }

  /**
   * Formats and prints an equation at index `idx` in the active arena (`Simple`, `Array`,
   * `When`, `For`, `If`, `FunctionCall`, etc.).
   *
   * @param idx - Equation index in the active arena.
   */
  printEq(idx: number): void {
    printEqImpl(this.state, idx);
  }

  /**
   * Formats and prints an algorithm statement starting at index `idx` and returns
   * the index of the next sibling statement following any nested statement blocks.
   *
   * @param idx - Statement index in the active arena.
   * @returns Next sibling statement index.
   */
  printStmt(idx: number): number {
    return printStmtImpl(this.state, idx);
  }

  /**
   * Formats and prints a synchronous state machine block (`stateMachine ... end ...;`)
   * including all member states and transition/initial-state equations.
   *
   * @param sm - State machine metadata record.
   * @param indentLevel - Leading space indentation count.
   */
  printStateMachine(sm: ArenaStateMachine, indentLevel = 0): void {
    printStateMachineImpl(this.state, sm, indentLevel);
  }

  /**
   * Formats and prints a single state block within a synchronous state machine,
   * including state-local variables, nested state machines, and state equations.
   *
   * @param state - State metadata record.
   * @param indentLevel - Leading space indentation count.
   */
  printState(state: ArenaStateMachineState, indentLevel: number): void {
    printStateImpl(this.state, state, indentLevel);
  }

  /**
   * Formats and prints a complete flattened DAE arena, including referenced function
   * definitions, class header, variable declarations, state machines, initial equations/algorithms,
   * regular equations/algorithms, and annotations.
   *
   * @param dae - Flattened DAE arena to print.
   */
  printDAE(dae: DAEBuilder): void {
    printDAEImpl(this.state, dae, (fn) => this.printFunction(fn));
  }

  /**
   * Formats and prints a Modelica function or record constructor definition from its
   * own `DAEBuilder` arena, including inputs, outputs, protected locals, algorithm
   * statements, external declarations, and nested helper functions.
   *
   * @param fn - Function DAE arena to print.
   */
  printFunction(fn: DAEBuilder): void {
    printFunctionImpl(this.state, fn);
  }
}

/**
 * Convenience function: print an DAEBuilder to a string.
 */
export function printArenaDAE(arena: DAEBuilder, omcCompatibility = false): string {
  const chunks: string[] = [];
  const writer: Writer = {
    write: (s: string) => {
      chunks.push(s);
    },
  };
  const printer = new ArenaDAEPrinter(writer, arena, omcCompatibility);
  printer.printDAE(arena);
  return chunks.join("");
}
