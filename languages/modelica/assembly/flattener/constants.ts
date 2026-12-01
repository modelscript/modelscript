// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck

/** Modification entry bitflag (`bit 0`): Modification is declared `final` and cannot be overridden by outer scopes. */
export const FLAG_MOD_FINAL: u32 = 0x01;
/** Modification entry bitflag (`bit 1`): Modification is prefixed with `each` and broadcasts across array elements. */
export const FLAG_MOD_EACH: u32 = 0x02;
/** Modification entry bitflag (`bit 2`): Modification is a `redeclare` clause replacing a replaceable type or component. */
export const FLAG_MOD_REDECLARE: u32 = 0x04;
/** Modification entry bitflag (`bit 3`): Modified element is declared `replaceable`. */
export const FLAG_MOD_REPLACEABLE: u32 = 0x08;
/** Variable bitflag (`bit 6`, value `64`): Variable was conditionally disabled (`if false`) or removed during alias elimination. */
export const FLAG_VAR_REMOVED: i32 = 1 << 6;
/** Variable bitflag (`bit 7`, value `128`): Variable belongs to a `protected` section. */
export const FLAG_VAR_PROTECTED: i32 = 1 << 7;
/** Variable bitflag (`bit 8`, value `256`): Variable or parameter is declared `final`. */
export const FLAG_VAR_FINAL: i32 = 1 << 8;
/** Variable bitflag (`bit 9`, value `512`): Variable is a virtual connector/record placeholder not emitted in scalar output. */
export const FLAG_VAR_VIRTUAL: i32 = 1 << 9;
/** Variable bitflag (`bit 10`, value `1024`): Parameter marked with `annotation(Evaluate = true)` or structural evaluation. */
export const FLAG_VAR_EVALUATE: i32 = 1 << 10;

/**
 * Reasons the WASM flattening kernel bails out of a model. The numeric values are
 * stable identifiers that cross the WASM boundary (`flattener_getErrorCode`) and are
 * mirrored on the host side in `src/flattener/support/wasm-bail-reasons.ts` — keep
 * both lists in sync.
 */
export const enum WasmBailReason {
  /** No bail-out occurred; WASM flattening succeeded. */
  None = 0,
  /** Encountered a complex `when` or `if` equation requiring TS fallback expansion. */
  WhenOrIfEquation = 3290,
  /** `for` equation is missing a valid loop index clause. */
  ForEquationNoIndex = 3291,
  /** `for` equation iteration range could not be statically evaluated in WASM. */
  ForEquationRange = 3292,
  /** `for` equation has an empty or missing equation body. */
  ForEquationNoBody = 3293,
  /** Simple equation is missing left-hand or right-hand operand CST nodes. */
  SimpleEquationOperands = 3323,
  /** Simple equation operand expression failed to lower in WASM. */
  SimpleEquationExpr = 3330,
  /** Array equation left-hand and right-hand sides have mismatched or unknown dimensions. */
  ArrayEquationSize = 3348,
  /** Array equation involves a non-constructor array expression requiring TS scalarization. */
  ArrayEquationNonCtor = 3363,
  /** Left-hand side of a simple equation contains an unresolved identifier reference. */
  EquationLhsUnresolved = 3370,
  /** Right-hand side of a simple equation contains an unresolved identifier reference. */
  EquationRhsUnresolved = 3377,
  /** `connect(a, b)` argument could not be resolved to a valid connector reference. */
  ConnectRefExpr = 3425,
  /** Type-prefix array dimensions on a component clause could not be statically evaluated. */
  ClauseDimensions = 3570,
  /** Component declaration array dimensions could not be statically evaluated. */
  DeclarationDimensions = 3609,
  /** Variable binding expression (`= expr`) failed to lower in WASM. */
  BindingExpr = 3625,
  /** Array variable binding expression has mismatched shape or rank. */
  ArrayBindingShape = 3626,
  /** Type mismatch between `Integer` and `Real` in a variable binding expression. */
  IntegerRealBinding = 3629,
  /** Type mismatch between `Integer` and `Real` in a modification expression. */
  IntegerRealModifier = 3645,
  /** Branches of an array `if`-expression have incompatible array sizes. */
  IfExprArraySize = 3760,
  /** Nested `if`-expression returning arrays exceeds WASM scalarization support. */
  IfExprArrayNesting = 3770,
  /** `if`-expression mixes array and scalar branches. */
  IfExprArrayScalarMix = 3775,
  /** Algorithm section contains a statement kind not yet supported in the WASM kernel. */
  AlgorithmStatementUnsupported = 3800,
  /** Invalid `reinit(...)` call outside a `when` clause or with invalid arguments. */
  AlgorithmReinit = 3801,
  /** `for` statement uses an implicit iteration range (`for i in arr`) requiring type reflection. */
  ForStatementImplicitRange = 3802,
  /** `when` equation illegally placed inside an `initial equation` section. */
  WhenInInitialEquation = 3810,
  /** `connect(...)` equation illegally placed inside a `when` equation. */
  ConnectInWhen = 3811,
  /** `connect(...)` equation placed inside an `if` equation with a non-parameter condition. */
  ConnectInDynamicIf = 3812,
  /** Equation inside a `when` clause has an invalid left-hand side. */
  InvalidWhenLhs = 3813,
  /** `when` condition expression is not discrete-time or boolean-typed. */
  WhenConditionNonDiscrete = 3814,
}

/** Sentinel expression ID representing a `= break` modifier that clears an inherited binding or attribute. */
export const EXPR_BREAK_SENTINEL: u32 = 0xfffffffe;
/** Sentinel expression ID representing a prefix `break comp` modifier that removes an inherited component. */
export const EXPR_BREAK_COMPONENT_SENTINEL: u32 = 0xfffffffd;

/** Number of preallocated ring-buffer slots for ephemeral `CstNodeView` wrappers. */
export const CST_NODE_VIEW_SLOTS: u32 = 256;
/** Bitmask (`255`) for wrapping `g_cstNodeViewIdx` into `[0, CST_NODE_VIEW_SLOTS)`. */
export const CST_NODE_VIEW_MASK: u32 = CST_NODE_VIEW_SLOTS - 1;

/** Number of preallocated ring-buffer slots for ephemeral `ModEntryView` wrappers. */
export const MOD_ENTRY_SLOTS: u32 = 256;
/** Bitmask (`255`) for wrapping `g_modEntryIdx` into `[0, MOD_ENTRY_SLOTS)`. */
export const MOD_ENTRY_MASK: u32 = MOD_ENTRY_SLOTS - 1;

/** Number of preallocated ring-buffer slots for ephemeral `ConnectionPairView` wrappers. */
export const CONN_PAIR_SLOTS: u32 = 64;
/** Bitmask (`63`) for wrapping `g_connPairIdx` into `[0, CONN_PAIR_SLOTS)`. */
export const CONN_PAIR_MASK: u32 = CONN_PAIR_SLOTS - 1;
