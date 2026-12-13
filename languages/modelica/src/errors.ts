// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module errors
 *
 * Central diagnostic and error code registry for the Modelica compiler, flattener,
 * and CST/semantic linters.
 *
 * Defines structured `ModelicaDiagnostic` records, the `ModelicaErrorCode` catalog
 * (categorized into `1xxx` syntax, `2xxx` name resolution, `3xxx` type checking,
 * `4xxx` structural/inheritance semantics, `5xxx` equations/algorithms/CFA,
 * `6xxx` synchronous clocks/state machines, and `7xxx` formal verification),
 * and formatting/lookup utilities.
 */

import type { Range } from "@modelscript/dsl/utils";

/**
 * Severity level for a diagnostic.
 */
export type DiagnosticSeverity = "error" | "warning" | "info" | "notification";

/**
 * A structured diagnostic emitted by the compiler or linter.
 * Replaces plain string errors with error codes, human-readable messages, and positional info.
 */
export interface ModelicaDiagnostic {
  /** Numeric error code (e.g. 3001). */
  code: number;
  /** Short rule name for tooling (e.g. "type-mismatch"). */
  rule: string;
  /** Severity level. */
  severity: DiagnosticSeverity;
  /** Human-readable message with interpolated details. */
  message: string;
  /** Source range in the file, if available. */
  range: Range | null;
}

// ---------------------------------------------------------------------------
// Error code definition
// ---------------------------------------------------------------------------

/**
 * Schema for a registered Modelica diagnostic code entry in {@link ModelicaErrorCode}.
 */
export interface ErrorCodeDef {
  /** Numeric error code (e.g. `1001`, `3001`, `5001`). */
  code: number;
  /** Kebab-case rule identifier used by CLI/LSP configuration (e.g. `"parse-error"`). */
  rule: string;
  /** Default diagnostic severity (`"error" | "warning" | "info" | "notification"`). */
  severity: DiagnosticSeverity;
  /** Template function that produces the human-readable message matching OpenModelica's format. */
  message: (...args: never[]) => string;
}

/**
 * Central registry of all Modelica diagnostic codes.
 *
 * Naming: `M{code}` — e.g. `M1001`, `M3001`.
 * Ranges:
 * - `1xxx` — Syntax / GLR parse errors
 * - `2xxx` — Name & scope resolution
 * - `3xxx` — Type system & operator/function signatures
 * - `4xxx` — Structural / inheritance / modification / connector semantics
 * - `5xxx` — Equations, algorithms, control-flow analysis (CFA) & structural singularity
 * - `6xxx` — Synchronous clocks (MLS Chapter 16), state machines (MLS Chapter 17) & purity
 */
export const ModelicaErrorCode = {
  // ── 1xxx: Syntax & Parse ──────────────────────────────────────────────
  PARSE_ERROR: {
    code: 1001,
    rule: "parse-error",
    severity: "error",
    message: () => "Parse error.",
  },
  PARSE_MISSING: {
    code: 1002,
    rule: "parse-missing",
    severity: "error",
    message: (expected: string) => `Parse error: '${expected}' expected.`,
  },
  IDENTITY_ARG_COUNT: {
    code: 1000,
    rule: "identity-arg-count",
    severity: "error",
    message: () => "Wrong number of arguments to identity.",
  },
  IDENTITY_FIRST_ARG_INTEGER: {
    code: 1004,
    rule: "identity-first-arg-integer",
    severity: "error",
    message: (compName: string = "<NO COMPONENT>") =>
      `First argument to identity in component ${compName} must be Integer expression.`,
  },
  WASM_FLATTENER_UNSUPPORTED: {
    code: 1099,
    rule: "wasm-flattener-unsupported",
    severity: "error",
    message: (rootName: string) =>
      `[ModelicaFlattener] Model '${rootName}' could not be flattened using strict WASM backend.`,
  },

  // ── 2xxx: Name Resolution ─────────────────────────────────────────────
  DUPLICATE_ELEMENT: {
    code: 2001,
    rule: "duplicate-element",
    severity: "error",
    message: (name: string) => `An element with name ${name} is already declared in this scope.`,
  },
  VARIABLE_NOT_FOUND: {
    code: 2002,
    rule: "variable-not-found",
    severity: "error",
    message: (name: string, scope: string) => `Variable ${name} not found in scope ${scope}.`,
  },
  CLASS_NOT_FOUND: {
    code: 2003,
    rule: "class-not-found",
    severity: "error",
    message: (className: string, scope: string) =>
      `Class ${className} not found in scope ${scope} (looking for a function or record).`,
  },
  CLASS_NOT_FOUND_IN_SCOPE: {
    code: 2012,
    rule: "class-not-found-in-scope",
    severity: "error",
    message: (className: string, scope: string) => `Class ${className} not found in scope ${scope}.`,
  },
  BASE_CLASS_NOT_FOUND_IN_SCOPE: {
    code: 2013,
    rule: "base-class-not-found-in-scope",
    severity: "error",
    message: (className: string, scope: string) => `Base class ${className} not found in scope ${scope}.`,
  },
  MODIFIER_NOT_FOUND: {
    code: 2004,
    rule: "modifier-not-found",
    severity: "error",
    message: (modName: string, componentName: string, className: string) =>
      `In modifier of '${componentName}', class or component '${modName}' not found in '${className}'.`,
  },
  IDENTIFIER_MISMATCH: {
    code: 2005,
    rule: "identifier-mismatch",
    severity: "error",
    message: () => "Parse error: The identifier at start and end are different",
  },
  MODIFIED_ELEMENT_NOT_FOUND: {
    code: 2006,
    rule: "modified-element-not-found",
    severity: "error",
    message: (modName: string, className: string) => `Modified element ${modName} not found in class ${className}.`,
  },
  MODIFIER_CLASS_NOT_FOUND: {
    code: 2007,
    rule: "modifier-class-not-found",
    severity: "error",
    message: (modText: string, modName: string, className: string) =>
      `In modifier (${modText}), class or component ${modName} not found in <${className}>.`,
  },
  PARTIAL_BASE_CLASS: {
    code: 2014,
    rule: "partial-base-class",
    severity: "error",
    message: (partName: string, extName: string) => `Part ${partName} of base class name ${extName} is not a class.`,
  },
  BASE_CLASS_AMBIGUOUS: {
    code: 2015,
    rule: "base-class-ambiguous",
    severity: "error",
    message: (partName: string, candidateNames: string) =>
      `The base class name ${partName} was found in one or more base classes: ${candidateNames}.`,
  },
  BASE_CLASS_FOUND_IN: {
    code: 2016,
    rule: "base-class-found-in",
    severity: "error",
    message: (partName: string, baseName: string) => `${partName} was found in base class ${baseName}.`,
  },
  EXPECTED_CLASS_FOUND_COMPONENT: {
    code: 2025,
    rule: "expected-class-found-component",
    severity: "error",
    message: (name: string) => `Expected ${name} to be a class, but found component instead.`,
  },
  CLASS_FOUND_VIA_COMPONENT: {
    code: 2026,
    rule: "class-found-via-component",
    severity: "error",
    message: (name: string) =>
      `Class name '${name}' was found via a component (only component and function call names may be accessed in this way).`,
  },
  EXPECTED_FUNCTION_FOUND_COMPONENT: {
    code: 2027,
    rule: "expected-function-found-component",
    severity: "error",
    message: (name: string) => `Expected ${name} to be a function, but found component instead.`,
  },
  FOUND_COMPONENT_IN_COMPOSITE_NAME: {
    code: 2028,
    rule: "found-component-in-composite-name",
    severity: "error",
    message: (compName: string, fullChain: string) =>
      `Found component '${compName}' in composite name '${fullChain}', expected class.`,
  },
  ILLEGAL_PROTECTED_ACCESS: {
    code: 2029,
    rule: "illegal-protected-access",
    severity: "error",
    message: (elemName: string) => `Illegal access of protected element ${elemName}.`,
  },
  FUNCTION_NOT_FOUND_IN_SCOPE: {
    code: 2030,
    rule: "function-not-found-in-scope",
    severity: "error",
    message: (fnName: string, scopeName: string) => `Function ${fnName} not found in scope ${scopeName}.`,
  },
  NOTIFICATION_FROM_HERE: {
    code: 2090,
    rule: "from-here",
    severity: "notification" as DiagnosticSeverity,
    message: () => "From here:",
  },
  NOTIFICATION_REDECLARE_FINAL_COMPONENT: {
    code: 2091,
    rule: "redeclare-final-component-notification",
    severity: "info",
    message: () => "From here:",
  },
  NOTIFICATION_REDECLARE_CONSTANT_COMPONENT: {
    code: 2092,
    rule: "redeclare-constant-component-notification",
    severity: "info",
    message: () => "From here:",
  },
  NOTIFICATION_DUPLICATE_MODIFICATION: {
    code: 2093,
    rule: "duplicate-modification-notification",
    severity: "info",
    message: () => "From here:",
  },
  NOTIFICATION_FROM_HERE_TRACE: {
    code: 2095,
    rule: "from-here-trace",
    severity: "notification" as DiagnosticSeverity,
    message: () => "From here:",
  },
  NOTIFICATION_REDECLARE_NON_REPLACEABLE: {
    code: 2096,
    rule: "redeclare-non-replaceable-notification",
    severity: "info",
    message: () => "From here:",
  },
  NOTIFICATION_PROTECTED_MODIFICATION: {
    code: 2097,
    rule: "protected-modification-notification",
    severity: "info",
    message: () => "From here:",
  },

  // ── 3xxx: Type System ─────────────────────────────────────────────────
  TYPE_MISMATCH_BINDING: {
    code: 3001,
    rule: "type-mismatch-binding",
    severity: "error",
    message: (componentName: string, expectedType: string, actualExpr: string, actualType: string) =>
      `Type mismatch in binding ${componentName} = ${actualExpr}, expected subtype of ${expectedType}, got type ${actualType}.`,
  },
  TYPE_MISMATCH_MODIFIER: {
    code: 3002,
    rule: "type-mismatch-modifier",
    severity: "error",
    message: (modName: string, expectedType: string, actualType: string) =>
      `Type mismatch: '${modName}' expects type '${expectedType}' but got '${actualType}'.`,
  },
  TYPE_MISMATCH_MODIFIER_BINDING: {
    code: 3020,
    rule: "type-mismatch-modifier-binding",
    severity: "error",
    message: (compName: string, expectedType: string, exprText: string, actualType: string) =>
      `Type mismatch in modifier of component ${compName}, expected type ${expectedType}, got modifier ${exprText} of type ${actualType}.`,
  },
  NOT_PLUG_COMPATIBLE: {
    code: 3003,
    rule: "not-plug-compatible",
    severity: "error",
    message: (ref1: string, ref2: string) => `The connectors in connect(${ref1}, ${ref2}) are not type compatible.`,
  },
  NOT_A_CONNECTOR: {
    code: 3004,
    rule: "not-a-connector",
    severity: "error",
    message: (which: string) => `${which} is not a valid connector.`,
  },
  CONNECT_INVALID_FORM: {
    code: 3007,
    rule: "connect-invalid-form",
    severity: "error",
    message: (ref: string) =>
      `${ref} is not a valid form for a connector, connectors must be either c1.c2...cn or m.c (where c is a connector and m is a non-connector).`,
  },
  REDECLARE_TYPE_MISMATCH: {
    code: 3005,
    rule: "redeclare-type-mismatch",
    severity: "error",
    message: (redeclaredName: string, newType: string, constrainingType: string) =>
      `Redeclare of '${redeclaredName}': type '${newType}' is not compatible with constraining type '${constrainingType}'.`,
  },
  FUNCTION_ARG_TYPE_MISMATCH: {
    code: 3006,
    rule: "function-arg-type-mismatch",
    severity: "error",
    message: (callExpr: string, argPosition: string, argTypeSignature: string, expectedTypeSignature: string) =>
      `Type mismatch for positional argument ${argPosition} in ${callExpr}. The argument has type:\n` +
      `  ${argTypeSignature}\n` +
      `expected type:\n` +
      `  ${expectedTypeSignature}`,
  },
  FUNCTION_RETURN_TYPE_MISMATCH: {
    code: 3021,
    rule: "function-return-type-mismatch",
    severity: "error",
    message: (funcName: string, expectedType: string, actualType: string) =>
      `Function '${funcName}' returns type '${actualType}' but '${expectedType}' expected.`,
  },
  ARRAY_INDEX_TYPE_MISMATCH: {
    code: 3009,
    rule: "array-index-type-mismatch",
    severity: "error",
    message: (actualType: string) => `Array index type mismatch: expected Integer or Boolean, but got '${actualType}'.`,
  },
  UNIT_MISMATCH: {
    code: 3010,
    rule: "unit-mismatch",
    severity: "warning",
    message: (lhsUnit: string, rhsUnit: string) =>
      `Unit mismatch: Left-hand side has unit '${lhsUnit}' but right-hand side has incompatible unit '${rhsUnit}'.`,
  },
  UNIT_MISMATCH_BINDING: {
    code: 3022,
    rule: "unit-mismatch-binding",
    severity: "warning",
    message: (bindingText: string) => `Unit mismatch in component binding '${bindingText}'.`,
  },

  // ── 4xxx: Structural / Semantic ───────────────────────────────────────
  DIMENSION_NOT_PARAMETER: {
    code: 4000,
    rule: "dimension-not-parameter",
    severity: "error",
    message: (exprName: string, dim: number | string, callText: string) =>
      `Expression '${exprName}' that determines the size of dimension '${dim}' of '${callText}' is not an evaluable parameter expression.`,
  },
  CONDITIONAL_EXPRESSION_NOT_EVALUATED: {
    code: 4095,
    rule: "conditional-expression-not-evaluated",
    severity: "error",
    message: (condText: string) => `The conditional expression ${condText} could not be evaluated.`,
  },
  DUPLICATE_INHERITED_ELEMENT_NOT_IDENTICAL: {
    code: 4056,
    rule: "duplicate-inherited-element-not-identical",
    severity: "error",
    message: (currText: string, prevText: string) =>
      `Duplicate elements (due to inherited elements) not identical:\n  first element is:  ${currText}\n  second element is: ${prevText}`,
  },
  WHEN_IN_INITIAL_EQUATION: {
    code: 5038,
    rule: "when-in-initial-equation",
    severity: "error",
    message: () => "when-clause is not allowed in initial section.",
  },
  EXTENDS_CYCLE: {
    code: 4001,
    rule: "extends-cycle",
    severity: "error",
    message: (baseName: string) => `extends ${baseName} causes an instantiation loop.`,
  },
  DUPLICATE_MODIFICATION: {
    code: 4002,
    rule: "duplicate-modification",
    severity: "error",
    message: (
      elementName: string,
      componentName: string,
      kind: "component" | "extends" | "inherited class" = "component",
    ) => `Duplicate modification of element ${elementName} on ${kind} ${componentName}.`,
  },
  ARRAY_DIMENSION_MISMATCH: {
    code: 4003,
    rule: "array-dimension-mismatch",
    severity: "error",
    message: (componentName: string, exprText: string, expectedShape: string, actualShape: string) =>
      `Type mismatch in binding '${componentName} = ${exprText}', expected array dimensions [${expectedShape}], got [${actualShape}].`,
  },
  UNBALANCED_MODEL: {
    code: 4004,
    rule: "unbalanced-model",
    severity: "warning",
    message: (classKind: string, name: string, nEquations: string, nVariables: string) =>
      `The ${classKind} '${name}' is not balanced: ${nEquations} equation(s) and ${nVariables} variable(s).`,
  },
  FUNCTION_PUBLIC_VARIABLE: {
    code: 4007,
    rule: "function-public-variable",
    severity: "error",
    message: (varName: string) =>
      `Invalid public variable ${varName}, function variables that are not input/output must be protected.`,
  },
  ARRAY_SUBSCRIPT_COUNT_MISMATCH: {
    code: 4008,
    rule: "array-subscript-count-mismatch",
    severity: "error",
    message: (refStr: string, actualCount: number | string, expectedCount: number | string) =>
      `Wrong number of subscripts in ${refStr} (${actualCount} subscripts for ${expectedCount} dimensions).`,
  },
  FUNCTION_DEFAULT_ARG_CYCLE: {
    code: 4009,
    rule: "function-default-arg-cycle",
    severity: "error",
    message: (paramName: string) => `The default value of ${paramName} causes a cyclic dependency.`,
  },
  FUNCTION_INVALID_VAR_TYPE: {
    code: 4010,
    rule: "function-invalid-var-type",
    severity: "error",
    message: (typeName: string, varName: string) => `Invalid type ${typeName} for function component ${varName}.`,
  },
  FUNCTION_PROTECTED_IO: {
    code: 4011,
    rule: "function-protected-io",
    severity: "error",
    message: (varName: string) =>
      `Invalid protected variable ${varName}, function variables that are input/output must be public.`,
  },
  FUNCTION_ARG_VARIABILITY: {
    code: 4012,
    rule: "function-arg-variability",
    severity: "error",
    message: (
      paramName: string,
      argExpr: string,
      funcName: string,
      requiredVariability: string,
      actualVariability = "continuous",
    ) =>
      `Function argument ${paramName}=${argExpr} in call to ${funcName} has variability ${actualVariability} which is not a ${requiredVariability} expression.`,
  },
  RESTRICTION_VIOLATION: {
    code: 4017,
    rule: "restriction-violation",
    severity: "error",
    message: (what: string, classKind: string) => `${what} are not allowed in ${classKind}.`,
  },
  PARTIAL_INSTANTIATION: {
    code: 4018,
    rule: "partial-instantiation",
    severity: "error",
    message: (className: string) => `Illegal to instantiate partial class ${className}.`,
  },
  PARTIAL_LOOKUP_DISALLOWED: {
    code: 2038,
    rule: "partial-lookup-disallowed",
    severity: "error",
    message: (className: string) => `${className} is partial, name lookup is not allowed in partial classes.`,
  },
  CALLED_FUNCTION_PARTIAL: {
    code: 4097,
    rule: "called-function-partial",
    severity: "error",
    message: (fnName: string) => `Called function '${fnName}' is partial.`,
  },
  INNER_CLASS_EXPECTED_COMPONENT: {
    code: 4155,
    rule: "inner-class-expected-component",
    severity: "error",
    message: (name: string) => `Found inner class ${name} instead of expected component.`,
  },
  INNER_COMPONENT_EXPECTED_CLASS: {
    code: 4156,
    rule: "inner-component-expected-class",
    severity: "error",
    message: (name: string) => `Found inner component ${name} instead of expected class.`,
  },
  REDECLARE_NON_REPLACEABLE: {
    code: 4019,
    rule: "redeclare-non-replaceable",
    severity: "error",
    message: (elementName: string) => `Redeclaration with a new type requires '${elementName}' to be replaceable.`,
  },
  REDECLARE_NON_INHERITED: {
    code: 4061,
    rule: "redeclare-non-inherited",
    severity: "error",
    message: (elementName: string) =>
      `Illegal redeclare of element ${elementName}, no inherited element with that name exists.`,
  },
  INVALID_EXTERNAL_OBJECT: {
    code: 4062,
    rule: "invalid-external-object",
    severity: "error",
    message: (className: string, elemName: string) =>
      `External object ${className} contains invalid element '${elemName}'.`,
  },
  EXTERNAL_OBJECT_MISSING_DESTRUCTOR: {
    code: 4113,
    rule: "external-object-missing-destructor",
    severity: "error",
    message: (className: string) => `External object ${className} is missing a destructor.`,
  },
  EXTERNAL_OBJECT_MISSING_CONSTRUCTOR: {
    code: 4067,
    rule: "external-object-missing-constructor",
    severity: "error",
    message: (className: string) => `External object ${className} is missing a constructor.`,
  },
  EXTERNAL_OBJECT_NOT_REPLACEABLE: {
    code: 4115,
    rule: "external-object-not-replaceable",
    severity: "error",
    message: (elemName: string) => `'${elemName}' may not be replaceable.`,
  },
  EXTERNAL_OBJECT_RETURN_RESTRICTION: {
    code: 4069,
    rule: "external-object-return-restriction",
    severity: "error",
    message: (fnName: string, extObjName: string) =>
      `Function ${fnName} returns an external object, but the only function allowed to return this object is ${extObjName}.constructor.`,
  },
  EXTERNAL_INVALID_LANGUAGE: {
    code: 4071,
    rule: "external-invalid-language",
    severity: "error",
    message: (lang: string) => `'${lang}' is not a valid language for an external function.`,
  },
  EXTERNAL_INVALID_ARG_EXPR: {
    code: 4072,
    rule: "external-invalid-arg-expr",
    severity: "error",
    message: (expr: string) =>
      `Expression ${expr} cannot be an external argument. Only identifiers, scalar constants, and size-expressions are allowed.`,
  },
  EXTERNAL_INVALID_ARG_SIZE_CONST: {
    code: 4073,
    rule: "external-invalid-arg-size-const",
    severity: "error",
    message: (expr: string) =>
      `Invalid external argument '${expr}', the dimension index must be a constant expression.`,
  },
  EXTERNAL_ARRAY_RETURN_NOT_ALLOWED: {
    code: 4074,
    rule: "external-array-return-not-allowed",
    severity: "error",
    message: (typeStr: string) =>
      `The lhs (result) of the external function declaration has array type (${typeStr}), but this is not allowed in the specification. You need to pass it as an input to the function (preferably also with a size()-expression to avoid out-of-bounds errors in the external call).`,
  },
  FUNCTION_CALL_CONTAINS_SUBSCRIPTS: {
    code: 5015,
    rule: "function-call-contains-subscripts",
    severity: "error",
    message: (cref: string) => `Function call ${cref} contains subscripts.`,
  },
  TUPLE_SUBSCRIPT_NOT_ALLOWED: {
    code: 5016,
    rule: "tuple-subscript-not-allowed",
    severity: "error",
    message: () => `Tuple expression can not be subscripted.`,
  },
  CLASS_EXTENDS_NON_INHERITED: {
    code: 4063,
    rule: "class-extends-non-inherited",
    severity: "error",
    message: (className: string) =>
      `Base class targeted by class extends ${className} not found in the inherited classes.`,
  },
  PROTECTED_IN_CONNECTOR: {
    code: 4064,
    rule: "protected-in-connector",
    severity: "error",
    message: () => `Protected sections are not allowed in connector.`,
  },
  EQUATIONS_IN_CONNECTOR: {
    code: 4065,
    rule: "equations-in-connector",
    severity: "error",
    message: () => `Equations are not allowed in connector.`,
  },
  ALGORITHM_IN_CONNECTOR: {
    code: 4066,
    rule: "algorithm-in-connector",
    severity: "error",
    message: () => `Algorithm sections are not allowed in connector.`,
  },
  REDECLARE_CONDITION_ATTRIBUTE: {
    code: 4068,
    rule: "redeclare-condition-attribute",
    severity: "error",
    message: (elementName: string) =>
      `Invalid redeclaration of ${elementName}, a redeclare may not have a condition attribute.`,
  },
  RANGE_STEP_TOO_SMALL: {
    code: 4021,
    rule: "range-step-too-small",
    severity: "error",
    message: (stepSize: string) => `Step size ${stepSize} in range is too small.`,
  },
  ENUM_RANGE_WITH_STEP: {
    code: 4022,
    rule: "enum-range-with-step",
    severity: "error",
    message: (enumType: string) => `Range of type enumeration ${enumType} may not specify a step size.`,
  },
  BUILTIN_TIME_INVALID: {
    code: 4020,
    rule: "builtin-time-invalid",
    severity: "error",
    message: () => `time is not allowed in a function.`,
  },
  RESERVED_BUILTIN_TIME: {
    code: 2008,
    rule: "reserved-builtin-time",
    severity: "error",
    message: () => `Identifier time is reserved for the built-in element with the same name.`,
  },
  TERMINATE_IN_FUNCTION: {
    code: 4078,
    rule: "terminate-in-function",
    severity: "error",
    message: () => `terminate is not allowed in a function.`,
  },
  RETURN_OUTSIDE_FUNCTION: {
    code: 4079,
    rule: "return-outside-function",
    severity: "error",
    message: () => `'return' may not be used outside function.`,
  },
  WHEN_ILLEGAL_CONTEXT: {
    code: 5017,
    rule: "when-illegal-context",
    severity: "error",
    message: () => `A when-statement may not be used inside a function or a while, if, or for-clause.`,
  },
  EXTERNAL_NON_FUNCTION: {
    code: 4070,
    rule: "external-non-function",
    severity: "error",
    message: (className: string, specialization: string) =>
      `Class specialization violation: ${className} is a ${specialization}, which may not contain an external declaration.`,
  },
  FUNCTION_INVALID_PREFIX: {
    code: 4032,
    rule: "function-invalid-prefix",
    severity: "error",
    message: (prefix: string, varName: string) => `Invalid prefix ${prefix} on formal parameter ${varName}.`,
  },
  MISSING_INNER: {
    code: 2094,
    rule: "missing-inner",
    severity: "warning",
    message: (typeName: string, componentName: string, _scopeName: string, inners: string) =>
      `No corresponding 'inner' declaration found for component .${typeName} ${componentName} declared as 'outer'.\n` +
      `  The existing 'inner' components are:\n` +
      `    ${inners}\n` +
      `  Check if you have not misspelled the 'outer' component name.\n` +
      `  Please declare an 'inner' component with the same name in the top scope.\n` +
      `  Continuing flattening by only considering the 'outer' component declaration.`,
  },

  // ── 5xxx: Equations & Algorithms ──────────────────────────────────────
  EQUATION_TYPE_MISMATCH: {
    code: 5001,
    rule: "equation-type-mismatch",
    severity: "error",
    message: (lhsExpanded: string, rhsExpanded: string, lhsType: string, rhsType: string) =>
      `Type mismatch in equation ${lhsExpanded}=${rhsExpanded} of type ${lhsType}=${rhsType}.`,
  },
  CONSTRAINEDBY_TYPE_MISMATCH: {
    code: 5002,
    rule: "constrainedby-type-mismatch",
    severity: "error",
    message: (componentName: string, defaultType: string, constrainingType: string) =>
      `Replaceable '${componentName}': default type '${defaultType}' is not compatible with constraining type '${constrainingType}'.`,
  },
  EXTENDS_TYPE_MISMATCH: {
    code: 3008,
    rule: "extends-type-mismatch",
    severity: "error",
    message: (className: string, redeclaredName: string, newType: string, originalType: string) =>
      `In extends of '${className}': redeclared '${redeclaredName}' of type '${newType}' is not compatible with original type '${originalType}'.`,
  },
  IF_BRANCH_TYPE_MISMATCH: {
    code: 5003,
    rule: "if-branch-type-mismatch",
    severity: "error",
    message: (varName: string, branchType: string, expectedType: string) =>
      `If-equation branch type mismatch: '${varName}' assigned type '${branchType}' but expected '${expectedType}'.`,
  },
  CONNECT_FLOW_MISMATCH: {
    code: 5004,
    rule: "connect-flow-mismatch",
    severity: "error",
    message: (flowComp: string, nonFlowComp: string) =>
      `Cannot connect flow component ${flowComp} to non-flow component ${nonFlowComp}.`,
  },
  REINIT_TYPE_MISMATCH: {
    code: 5024,
    rule: "reinit-type-mismatch",
    severity: "error",
    message: (varName: string, actualType: string) =>
      `The first argument to reinit must be a subtype of Real, but ${varName} has type ${actualType}.`,
  },
  REINIT_NOT_CONTINUOUS: {
    code: 5033,
    rule: "reinit-not-continuous",
    severity: "error",
    message: (varName: string, variability: string) =>
      `The first argument to reinit must be a continuous time variable, but ${varName} is ${variability}.`,
  },
  PROTECTED_MODIFICATION: {
    code: 4005,
    rule: "protected-modification",
    severity: "error",
    message: (elementName: string, modText: string) =>
      `Protected element '${elementName}' may not be modified, got '${modText}'.`,
  },
  EXTERNAL_WITH_ALGORITHM: {
    code: 4006,
    rule: "external-with-algorithm",
    severity: "error",
    message: () => "Element is not allowed in function context: algorithm",
  },
  FUNCTION_MULTIPLE_ALGORITHM: {
    code: 4033,
    rule: "function-multiple-algorithm",
    severity: "error",
    message: (funcName: string) => `Function ${funcName} has more than one algorithm section or external declaration.`,
  },
  REPLACEABLE_BASE_CLASS: {
    code: 4034,
    rule: "replaceable-base-class",
    severity: "error",
    message: (className: string, extendsText: string) =>
      `Class '${className}' in 'extends ${extendsText}' is replaceable, the base class name must be transitively non-replaceable.`,
  },
  CYCLIC_DIMENSION_DEPENDENCY: {
    code: 4035,
    rule: "cyclic-dimension-dependency",
    severity: "error",
    message: (dimNum: string, varName: string, exprText: string) =>
      `Dimension ${dimNum} of ${varName}, '${exprText}', could not be evaluated due to a cyclic dependency.`,
  },
  NOT_A_STREAM_VARIABLE: {
    code: 5013,
    rule: "not-a-stream-variable",
    severity: "error",
    message: (operand: string, operator: string) =>
      `Operand '${operand}' to operator '${operator}' is not a stream variable.`,
  },
  DIVISION_BY_ZERO: {
    code: 5005,
    rule: "division-by-zero",
    severity: "error",
    message: (lhs: string) => `Division by zero: ${lhs} / 0.`,
  },
  ASSIGNMENT_TYPE_MISMATCH: {
    code: 5006,
    rule: "assignment-type-mismatch",
    severity: "error",
    message: (target: string, targetType: string, source: string, sourceType: string) =>
      `Type mismatch in assignment in ${target} := ${source} of ${targetType} := ${sourceType}`,
  },
  FOR_ITERATOR_NOT_1D: {
    code: 5007,
    rule: "for-iterator-not-1d",
    severity: "error",
    message: (iteratorName: string, shape: string) =>
      `Iterator ${iteratorName}, has type ${shape}, but expected a 1D array expression.`,
  },
  ASSIGNMENT_TO_CONSTANT: {
    code: 5008,
    rule: "assignment-to-constant",
    severity: "error",
    message: (componentName: string, exprText?: string) =>
      exprText
        ? `Trying to assign to constant component in ${componentName} := ${exprText}`
        : `Trying to assign to constant component ${componentName}`,
  },
  ASSIGNMENT_TO_INPUT: {
    code: 5009,
    rule: "assignment-to-input",
    severity: "error",
    message: (componentName: string) => `Trying to assign to input component '${componentName}'.`,
  },
  ASSIGNMENT_TO_PARAMETER: {
    code: 5011,
    rule: "assignment-to-parameter",
    severity: "error",
    message: (componentName: string, exprText?: string) =>
      exprText
        ? `Trying to assign to parameter component in ${componentName} := ${exprText}`
        : `Trying to assign to parameter component ${componentName}`,
  },
  ASSIGNMENT_TO_ITERATOR: {
    code: 5012,
    rule: "assignment-to-iterator",
    severity: "error",
    message: (iteratorName: string) => `Assignment to iterator '${iteratorName}'.`,
  },
  ASSIGNMENT_TO_NON_VARIABLE: {
    code: 5014,
    rule: "assignment-to-non-variable",
    severity: "error",
    message: (componentName: string, specialization: string) =>
      `Component '${componentName}' may not be assigned to due to class specialization '${specialization}'.`,
  },
  INVALID_SIZE_INDEX: {
    code: 5036,
    rule: "invalid-size-index",
    severity: "error",
    message: (dim: number | string, arrName: string, maxDim: number | string) =>
      `Invalid index ${dim} in call to size of ${arrName}, valid index interval is [1,${maxDim}].`,
  },
  REINIT_OUTSIDE_WHEN: {
    code: 5040,
    rule: "reinit-outside-when",
    severity: "error",
    message: () => "Operator reinit may only be used in the body of a when equation.",
  },
  REINIT_IN_ALGORITHM: {
    code: 5041,
    rule: "reinit-in-algorithm",
    severity: "error",
    message: () =>
      "Operator reinit may not be used in an algorithm section (use translation flag --allowNonStandardModelica=reinitInAlgorithms to ignore).",
  },
  REINIT_ARG1_NOT_VARIABLE: {
    code: 5042,
    rule: "reinit-arg1-not-variable",
    severity: "error",
    message: () => "The first argument to reinit must be a variable of type Real or an array of such variables.",
  },
  REINIT_ARG2_TYPE_MISMATCH: {
    code: 5044,
    rule: "reinit-arg2-type-mismatch",
    severity: "error",
    message: (argText: string, actualType: string, expectedType: string) =>
      `Type mismatch for positional argument 2 in reinit(=${argText}). The argument has type:\n  ${actualType}\nexpected type:\n  ${expectedType}`,
  },
  HOMOTOPY_RECOMMENDED: {
    code: 5010,
    rule: "homotopy-recommended",
    severity: "info",
    message: (term: string) =>
      `Equation contains steep nonlinearity '${term}' without homotopy. Consider wrapping with homotopy(actual, simplified).`,
  },
  NESTED_WHEN: {
    code: 4013,
    rule: "nested-when-statement",
    severity: "error",
    message: () => "Nested when statements are not allowed.",
  },
  WITHIN_IN_SCRIPT: {
    code: 4015,
    rule: "within-in-script",
    severity: "error",
    message: () => "The within directive is not allowed in script mode.",
  },
  STATEMENT_IN_STANDARD_MODE: {
    code: 4016,
    rule: "statement-in-standard-mode",
    severity: "error",
    message: () => "Top-level statements are not allowed in standard Modelica mode.",
  },
  TUPLE_EXPRESSION_CONTEXT: {
    code: 4014,
    rule: "tuple-expression-context",
    severity: "error",
    message: (exprText: string) =>
      `Tuple expressions may only occur on the left side of an assignment or equation with a single function call on the right side.${exprText ? ` Got the following expression: ${exprText}.` : ""}`,
  },
  NO_MATCHING_FUNCTION: {
    code: 3019,
    rule: "no-matching-function",
    severity: "error",
    message: (callExpr: string, callSig: string, candidateSig: string) =>
      `No matching function found for ${callExpr}\nof type\n  ${callSig}\ncandidates are \n  ${candidateSig}`,
  },
  UNUSED_INPUT_VARIABLE: {
    code: 4093,
    rule: "unused-input-variable",
    severity: "warning",
    message: (varName: string, funcName: string) => `Unused input variable ${varName} in function ${funcName}.`,
  },
  BINARY_OP_TYPE_MISMATCH: {
    code: 3011,
    rule: "binary-op-type-mismatch",
    severity: "error",
    message: (expr: string, type1: string, type2: string) =>
      `Cannot resolve type of expression ${expr}. The operands have types ${type1}, ${type2} in component <NO_COMPONENT>.`,
  },
  OPTIMIZATION_OBJECTIVE_TYPE: {
    code: 3012,
    rule: "optimization-objective-type",
    severity: "error",
    message: (typeStr: string) => `Optimization objective must be a scalar Real, but got type '${typeStr}'.`,
  },
  OPTIMIZATION_CONSTRAINT_TYPE: {
    code: 3013,
    rule: "optimization-constraint-type",
    severity: "error",
    message: (typeStr: string) =>
      `Optimization constraints must evaluate to scalar Real or Boolean expressions, but got type '${typeStr}'.`,
  },

  // ── Connect restrictions ─────────────────────────────────────────────
  CONNECT_IN_WHEN: {
    code: 4023,
    rule: "connect-in-when",
    severity: "error",
    message: (connectExpr: string) => `connect may not be used inside when-equations (found ${connectExpr}).`,
  },
  CONNECT_IN_INITIAL: {
    code: 4024,
    rule: "connect-in-initial",
    severity: "error",
    message: () => "Connect equations are not allowed in initial equation sections.",
  },
  CONNECT_IN_NON_PARAM_IF: {
    code: 4025,
    rule: "connect-in-non-param-if",
    severity: "error",
    message: (connectExpr: string) =>
      `connect may not be used inside if-equations with non-parametric conditions (found ${connectExpr}).`,
  },
  CONNECTOR_NON_PARAMETER_SUBSCRIPT: {
    code: 4082,
    rule: "connector-non-parameter-subscript",
    severity: "error",
    message: (connRef: string, subscriptText: string) =>
      `Connector '${connRef}' has non-parameter subscript '${subscriptText}'.`,
  },
  ENUM_DUPLICATE_LITERAL: {
    code: 4083,
    rule: "enum-duplicate-literal",
    severity: "error",
    message: (dup: string, list: string) => `Enumeration has duplicate names: ${dup} in list of names ${list}.`,
  },
  ENUM_RESERVED_ATTRIBUTE_LITERAL: {
    code: 4084,
    rule: "enum-reserved-attribute-literal",
    severity: "error",
    message: (name: string) => `Invalid use of reserved attribute name ${name} as enumeration literal.`,
  },

  // ── Final override ───────────────────────────────────────────────────
  FINAL_OVERRIDE: {
    code: 4026,
    rule: "final-override",
    severity: "error",
    message: (elementName: string, modText: string) =>
      `Trying to override final element ${elementName} with modifier '${modText}'.`,
  },

  // ── Variability binding mismatch ─────────────────────────────────────
  VARIABILITY_BINDING_MISMATCH: {
    code: 4027,
    rule: "variability-binding-mismatch",
    severity: "error",
    message: (componentName: string, compVariability: string, bindingExpr: string, bindingVariability: string) =>
      `Component ${componentName} of variability ${compVariability} has binding '${bindingExpr}' of higher variability ${bindingVariability}.`,
  },

  // ── Partial type component ───────────────────────────────────────────
  PARTIAL_TYPE_COMPONENT: {
    code: 4028,
    rule: "partial-type-component",
    severity: "error",
    message: (componentName: string, typeName: string) =>
      `Component '${componentName}' has partial type '${typeName}'.`,
  },

  // ── Component binding restriction ────────────────────────────────────
  COMPONENT_BINDING_RESTRICTION: {
    code: 4029,
    rule: "component-binding-restriction",
    severity: "error",
    message: (componentName: string, classKind: string) =>
      `Component '${componentName}' may not have a binding equation due to class specialization '${classKind}'.`,
  },

  // ── Outer modifier ───────────────────────────────────────────────────
  OUTER_MODIFIER: {
    code: 4030,
    rule: "outer-modifier",
    severity: "error",
    message: (modText: string, elementName: string) => `Modifier '${modText}' found on outer element ${elementName}.`,
  },

  TOP_LEVEL_OUTER_ELEMENT: {
    code: 4101,
    rule: "top-level-outer-element",
    severity: "error",
    message: (elementName: string) =>
      `The model can't be instantiated due to top-level outer element '${elementName}', it may only be used as part of a simulation model.`,
  },

  INNER_NOT_FOUND_EXISTING_DECL: {
    code: 4102,
    rule: "inner-not-found-existing-decl",
    severity: "error",
    message: (elementName: string) =>
      `An inner declaration for outer element '${elementName}' could not be found, and could not be automatically generated due to an existing declaration of that name.`,
  },

  MISSING_REDECLARE_KEYWORD: {
    code: 4103,
    rule: "missing-redeclare-keyword",
    severity: "error",
    message: (className: string) => `Missing redeclare keyword on attempted redeclaration of class ${className}.`,
  },

  INVALID_REDECLARATION_CLASS_AS_COMPONENT: {
    code: 4104,
    rule: "invalid-redeclaration-class-as-component",
    severity: "error",
    message: (className: string) => `Invalid redeclaration of class ${className} as component.`,
  },

  DUPLICATE_REDECLARE: {
    code: 4105,
    rule: "duplicate-redeclare",
    severity: "error",
    message: (name: string) => `${name} is already redeclared in this scope.`,
  },

  INVALID_REDECLARATION_PREFIX: {
    code: 4106,
    rule: "invalid-redeclaration-prefix",
    severity: "error",
    message: (newPrefix: string, name: string, origPrefix: string) =>
      `Invalid redeclaration '${newPrefix} ${name}', original element is declared '${origPrefix}'.`,
  },

  INVALID_REDECLARATION_COMPONENT_AS_CLASS: {
    code: 4107,
    rule: "invalid-redeclaration-component-as-class",
    severity: "error",
    message: (compName: string) => `Invalid redeclaration of component ${compName} as class.`,
  },

  REDECLARE_ENUM_NOT_SUBTYPE_GENERIC: {
    code: 4108,
    rule: "redeclare-enum-not-subtype-generic",
    severity: "error",
    message: (name: string) =>
      `Redeclaration of enumeration '${name}' is not a subtype of the redeclared element (use enumeration(:) for a generic replaceable enumeration).`,
  },

  REDECLARE_ENUM_NOT_SUBTYPE: {
    code: 4109,
    rule: "redeclare-enum-not-subtype",
    severity: "error",
    message: (name: string) => `Redeclaration of enumeration '${name}' is not a subtype of the redeclared element.`,
  },

  EXTENDS_OTHER_BASE_CLASS: {
    code: 4112,
    rule: "extends-other-base-class",
    severity: "error",
    message: (baseName: string) => `Found other base class for extends ${baseName} after instantiating extends.`,
  },

  INVALID_REDECLARATION_BASIC_TYPE_ATTRIBUTE: {
    code: 4111,
    rule: "invalid-redeclaration-basic-type-attribute",
    severity: "error",
    message: (attrName: string) =>
      `Invalid redeclaration of ${attrName}, attributes of basic types may not be redeclared.`,
  },

  // ── Array Bounds ─────────────────────────────────────────────────────
  ARRAY_INDEX_OUT_OF_BOUNDS: {
    code: 4031,
    rule: "array-index-out-of-bounds",
    severity: "error",
    message: (index: string, dimensionIndex: string, dimensionSize: string, arrayName: string) =>
      `Subscript '${index}' for dimension ${dimensionIndex} (size = ${dimensionSize}) of ${arrayName} is out of bounds.`,
  },

  // ── Elsewhen variable mismatch ───────────────────────────────────────
  ELSEWHEN_VARIABLE_MISMATCH: {
    code: 5023,
    rule: "elsewhen-variable-mismatch",
    severity: "error",
    message: () => "The same variables must be solved in elsewhen clause as in the when clause.",
  },
  EVAL_EXTERNAL_BUILTIN: {
    code: 5034,
    rule: "eval-external-builtin",
    severity: "error",
    message: (funcName: string) => `Internal error NFCeval.evalBuiltinCall: unimplemented case for ${funcName}`,
  },
  ARGUMENT_NOT_DIFFERENTIABLE: {
    code: 5035,
    rule: "argument-not-differentiable",
    severity: "error",
    message: (argName: string) => `Argument '${argName}' of der is not differentiable.`,
  },
  OUTPUT_NOT_DEFINITELY_ASSIGNED: {
    code: 5020,
    rule: "output-not-definitely-assigned",
    severity: "error",
    message: (varName: string, funcName: string) =>
      `Output variable '${varName}' in function '${funcName}' is not definitely assigned on all control flow paths.`,
  },
  UNINITIALIZED_VARIABLE_READ: {
    code: 5021,
    rule: "uninitialized-variable-read",
    severity: "warning",
    message: (varName: string) => `Variable '${varName}' is read before being definitely assigned.`,
  },
  UNREACHABLE_STATEMENT: {
    code: 5022,
    rule: "unreachable-statement",
    severity: "warning",
    message: () => `Unreachable statement detected.`,
  },
  PACKAGE_VARIABLE_NOT_CONSTANT: {
    code: 4036,
    rule: "package-variable-not-constant",
    severity: "error",
    message: (varName: string, packageName: string) => `Variable ${varName} in package ${packageName} is not constant.`,
  },
  CONNECTOR_VARIABILITY: {
    code: 4037,
    rule: "connector-variability",
    severity: "error",
    message: (variability: string, connectorName: string) =>
      `Invalid variability ${variability} on connector '${connectorName}'.`,
  },
  FLOW_OUTSIDE_CONNECTOR: {
    code: 4038,
    rule: "flow-outside-connector",
    severity: "warning",
    message: () => `Prefix 'flow' used outside connector declaration.`,
  },
  DISCRETE_NOT_ON_LHS: {
    code: 4039,
    rule: "discrete-not-on-lhs",
    severity: "error",
    message: (varName: string) =>
      `Following variable is discrete, but does not appear on the LHS of a when-statement: '${varName}'.`,
  },
  CLASS_SPECIALIZATION_VIOLATION: {
    code: 4098,
    rule: "class-specialization-violation",
    severity: "error",
    message: (className: string, errorDetail: string) => `Class specialization violation: ${className} ${errorDetail}.`,
  },
  NEGATIVE_DIMENSION: {
    code: 4041,
    rule: "negative-dimension",
    severity: "error",
    message: (dim: string, varName: string) => `Negative dimension index (${dim}) for component ${varName}.`,
  },
  CONSTANT_HAS_NO_VALUE: {
    code: 4042,
    rule: "constant-has-no-value",
    severity: "error",
    message: (qualifiedName: string) => `Constant '${qualifiedName}' has no value.`,
  },
  CONSTANT_VARIABILITY_VIOLATION: {
    code: 4043,
    rule: "constant-variability-violation",
    severity: "error",
    message: (componentName: string, bindingText: string, bindingVariability: string) =>
      `Component ${componentName} of variability constant has binding '${bindingText}' of higher variability ${bindingVariability}.`,
  },
  NON_ARRAY_MODIFICATION: {
    code: 4044,
    rule: "non-array-modification",
    severity: "error",
    message: (modText: string, componentName: string) =>
      `Non-array modification '${modText}' for array component '${componentName}', possibly due to missing 'each'.`,
  },
  CST_MODIFIED_ELEMENT_NOT_FOUND: {
    code: 4045,
    rule: "modified-element-not-found-cst",
    severity: "error",
    message: (modName: string, className: string = "") =>
      className
        ? `Modified element ${modName} not found in class ${className}.`
        : `Modified element ${modName} not found.`,
  },
  BINDING_DIMENSION_MISMATCH: {
    code: 4092,
    rule: "binding-dimension-mismatch",
    severity: "error",
    message: (componentName: string, bindingText: string, expectedDims: string, actualDims: string) =>
      `Type mismatch in binding '${componentName} = ${bindingText}', expected array dimensions [${expectedDims}], got [${actualDims}].`,
  },
  CONSTANT_NOT_FIXED: {
    code: 4046,
    rule: "constant-not-fixed",
    severity: "error",
    message: (componentName: string) => `Constant '${componentName}' must be fixed but has 'fixed = false'`,
  },
  BUILTIN_ATTRIBUTE_TYPE_MISMATCH: {
    code: 3014,
    rule: "builtin-attribute-type-mismatch",
    severity: "error",
    message: (attrName: string, bindingText: string, expectedType: string, actualType: string) =>
      `Type mismatch in binding ${attrName} = ${bindingText}, expected subtype of ${expectedType}, got type ${actualType}.`,
  },
  CARDINALITY_INVALID_CONTEXT: {
    code: 4047,
    rule: "cardinality-invalid-context",
    severity: "error",
    message: () => `cardinality may only be used in the condition of an if-statement/equation or an assert.`,
  },
  CARDINALITY_EXPECTED_COMPONENT: {
    code: 4048,
    rule: "cardinality-expected-component",
    severity: "error",
    message: (name: string) => `Expected ${name} to be a component, but found class instead.`,
  },
  EMPTY_ARRAY_CONSTRUCTOR: {
    code: 1003,
    rule: "empty-array-constructor",
    severity: "error",
    message: () => "Parse error: Empty array constructors are not valid in Modelica.",
  },
  SUBSCRIPTED_MODIFIER: {
    code: 1005,
    rule: "subscripted-modifier",
    severity: "error",
    message: () =>
      "Subscripting modifiers is not allowed. Apply the modification on the whole identifier using an array-expression or an each-modifier.",
  },
  BREAK_ON_NON_COMPONENT: {
    code: 4049,
    rule: "break-on-non-component",
    severity: "error",
    message: (name: string) => `Invalid use of break on non-component '${name}'.`,
  },
  BREAK_COMPONENT_INVALID_TYPE: {
    code: 4050,
    rule: "break-component-invalid-type",
    severity: "error",
    message: (name: string) =>
      `Invalid use of break on component '${name}', component must be a model, block, or connector.`,
  },
  BREAK_CONNECT_NOT_FOUND: {
    code: 4051,
    rule: "break-connect-not-found",
    severity: "error",
    message: (connText: string) => `No matching element found for '${connText}'.`,
  },
  REDECLARE_FINAL_COMPONENT: {
    code: 4052,
    rule: "redeclare-final-component",
    severity: "error",
    message: (name: string) => `Redeclaration of final component ${name} is not allowed.`,
  },
  REDECLARE_CONSTANT_COMPONENT: {
    code: 4053,
    rule: "redeclare-constant-component",
    severity: "error",
    message: (name: string) => `Redeclaration of constant component ${name} is not allowed.`,
  },
  STREAM_UNBALANCED_CONNECTOR: {
    code: 4054,
    rule: "stream-unbalanced-connector",
    severity: "error",
    message: (connectorName: string, flowCount: string | number) =>
      `Invalid stream connector ${connectorName.startsWith(".") ? connectorName.slice(1) : connectorName}: A stream connector must have exactly one flow variable, this connector has ${flowCount} flow variables.`,
  },
  CANNOT_CONNECT_EXPANDABLE_WITH_NON_EXPANDABLE: {
    code: 4055,
    rule: "cannot-connect-expandable-with-non-expandable",
    severity: "error",
    message: (expName: string, nonExpName: string) =>
      `Cannot connect expandable connector ${expName} with non-expandable connector ${nonExpName}.`,
  },
  CANNOT_CONNECT_UNDECLARED_EXPANDABLE_CONNECTORS: {
    code: 4099,
    rule: "cannot-connect-undeclared-expandable-connectors",
    severity: "error",
    message: (c1: string, c2: string) =>
      `Cannot connect undeclared connectors ${c1} with ${c2}. At least one of them must be declared.`,
  },
  EXPANDABLE_CONNECTOR_FLOW_ELEMENT: {
    code: 4057,
    rule: "expandable-connector-flow-element",
    severity: "error",
    message: (compName: string) =>
      `Prefix 'flow' on component '${compName}' not allowed in class specialization 'expandable connector'.`,
  },
  NON_ENCAPSULATED_OPERATOR: {
    code: 4116,
    rule: "operator-encapsulation",
    severity: "error",
    message: (recordName: string, opName: string) => `Operator ${recordName}.'${opName}' is not encapsulated.`,
  },
  OPERATOR_CONSTRUCTOR_INVALID_OUTPUT_COUNT: {
    code: 4117,
    rule: "operator-constructor-outputs",
    severity: "error",
    message: (recordName: string) => `Operator ${recordName}.'constructor' must have exactly one output.`,
  },
  OPERATOR_CONSTRUCTOR_INVALID_OUTPUT_TYPE: {
    code: 4118,
    rule: "operator-constructor-output-type",
    severity: "error",
    message: (recordName: string, outputName: string, actualType: string) =>
      `Output '${outputName}' in operator ${recordName}.'constructor' must be of type ${recordName}, got type ${actualType}.`,
  },
  AMBIGUOUS_OPERATOR_OVERLOAD: {
    code: 4120,
    rule: "ambiguous-operator-overload",
    severity: "error",
    message: (exprText: string, candidatesText: string) =>
      `Ambiguous matching overloaded operator functions found for ${exprText}.\nCandidates are:\n${candidatesText}`,
  },
  NO_MATCHING_OPERATOR_FUNCTION: {
    code: 4121,
    rule: "no-matching-operator-function",
    severity: "error",
    message: (callExprText: string, candidatesText: string) =>
      `No matching function found for ${callExprText}.\nCandidates are:\n${candidatesText}`,
  },
  CANNOT_RESOLVE_OPERATOR_TYPE: {
    code: 4122,
    rule: "cannot-resolve-operator-type",
    severity: "error",
    message: (exprText: string, leftType: string, rightType: string) =>
      `Cannot resolve type of expression ${exprText}. The operands have types ${leftType}, ${rightType} in component <NO_COMPONENT>.`,
  },
  PARAMETER_BOUND_CONTRADICTION: {
    code: 4076,
    rule: "parameter-bound-contradiction",
    severity: "error",
    message: (paramName: string, lower: string, upper: string) =>
      `Contradictory bounds for parameter '${paramName}': lower bound '${lower}' exceeds upper bound '${upper}'.`,
  },
  LOOP_TERMINATION_INCONCLUSIVE: {
    code: 4077,
    rule: "loop-termination-inconclusive",
    severity: "warning",
    message: (loopVar: string, condition: string) =>
      `Loop over '${loopVar}' with condition '${condition}' cannot be proven to terminate.`,
  },
  CYCLIC_CONSTANTS_OR_PARAMETERS: {
    code: 4080,
    rule: "cyclic-constants-or-parameters",
    severity: "error",
    message: (scopeName: string, cycleList: string) =>
      `Cyclically dependent constants or parameters found in scope ${scopeName}: {${cycleList}} (ignore with -d=ignoreCycles).`,
  },
  CYCLIC_FUNCTION_COMPONENTS: {
    code: 4081,
    rule: "cyclic-function-components",
    severity: "error",
    message: (cycleList: string) => `Cyclically dependent function components found: {${cycleList}}`,
  },
  DIMENSION_NOT_PARAMETER_OR_CONSTANT: {
    code: 4085,
    rule: "dimension-not-parameter-or-constant",
    severity: "error",
    message: (exprText: string) => `Dimensions must be parameter or constant expression (in ${exprText}).`,
  },
  EXTENDS_BUILTIN_WITH_ELEMENTS: {
    code: 4086,
    rule: "extends-builtin-with-elements",
    severity: "error",
    message: (baseName: string) => `A class extending from builtin type ${baseName} may not have other elements.`,
  },
  PARTIAL_DERIVATIVE_INVALID_INPUT: {
    code: 4087,
    rule: "partial-derivative-invalid-input",
    severity: "error",
    message: (argName: string, fnName: string) =>
      `'${argName}' in partial derivative of '${fnName}' does not name an input parameter of the function.`,
  },
  PARTIAL_DERIVATIVE_NON_REAL_INPUT: {
    code: 4088,
    rule: "partial-derivative-non-real-input",
    severity: "error",
    message: (argName: string, fnName: string) =>
      `'${argName}' in partial derivative of '${fnName}' is not a scalar Real input parameter of the function.`,
  },
  CONNECTIONS_ROOT_INVALID_ARG: {
    code: 4089,
    rule: "connections-root-invalid-arg",
    severity: "error",
    message: (argText: string) =>
      `The first argument '${argText}' of Connections.root must have the form A.R, where A is a connector and R an over-determined type/record.`,
  },
  BREAK_OUTSIDE_LOOP: {
    code: 4091,
    rule: "break-outside-loop",
    severity: "error",
    message: () => `'break' may only be used in a while- or for-loop.`,
  },
  FUNCTION_NO_NAMED_PARAMETER: {
    code: 5037,
    rule: "function-no-named-parameter",
    severity: "error",
    message: (funcName: string, paramName: string) => `Function ${funcName} has no input parameter named ${paramName}.`,
  },
  SIZE_FIRST_ARG_NOT_ARRAY: {
    code: 5039,
    rule: "size-first-arg-not-array",
    severity: "error",
    message: (argText?: string) =>
      argText
        ? `The first argument of size(${argText}) must be an array expression.`
        : `The first argument of size must be an array expression.`,
  },
  REDUCTION_INVALID_EXPR_TYPE: {
    code: 5018,
    rule: "reduction-invalid-expr-type",
    severity: "error",
    message: (exprText: string, actualType: string, op: string, expectedText: string) =>
      `Invalid expression '${exprText}' of type ${actualType} in ${op} reduction, expected ${expectedText}.`,
  },
  FAILED_TO_DEDUCE_DIMENSION: {
    code: 5019,
    rule: "failed-to-deduce-dimension",
    severity: "error",
    message: (dimIdx: string, varName: string) =>
      `Failed to deduce dimension ${dimIdx} of ${varName} due to missing binding equation.`,
  },
  ILLEGAL_END_USAGE: {
    code: 5043,
    rule: "illegal-end-usage",
    severity: "error",
    message: () => `'end' can not be used outside array subscripts.`,
  },
  INVALID_TYPE_PREFIX_FLOW_NESTED: {
    code: 4075,
    rule: "invalid-type-prefix-flow-nested",
    severity: "error",
    message: (varName: string) =>
      `Invalid type prefix 'flow' on variable ${varName}, due to existing type prefix 'flow'.`,
  },
  INVALID_TYPE_PREFIX_CONFLICT: {
    code: 4110,
    rule: "invalid-type-prefix-conflict",
    severity: "error",
    message: (newPrefix: string, compName: string, existingPrefix: string) =>
      `Invalid type prefix '${newPrefix}' on component ${compName}, due to existing type prefix '${existingPrefix}'.`,
  },
  SAME_NAME_TYPE_SHADOWING: {
    code: 2011,
    rule: "same-name-type-shadowing",
    severity: "error",
    message: (typeSpec: string) => `Found a component with same name when looking for type ${typeSpec}.`,
  },
  ATTRIBUTE_TYPE_MISMATCH: {
    code: 3015,
    rule: "attribute-type-mismatch",
    severity: "error",
    message: (varName: string, attrName: string, actualType: string, expectedType: string) =>
      `Variable ${varName}: Wrong type on builtin attribute ${attrName} (type was: ${actualType}, expected: ${expectedType}).`,
  },
  CONDITIONAL_TYPE_MISMATCH: {
    code: 3016,
    rule: "conditional-type-mismatch",
    severity: "error",
    message: (condExpr: string, actualType: string) =>
      `Type error in conditional '${condExpr}'. Expected Boolean, got ${actualType}.`,
  },
  CONNECT_TYPES_INCONSISTENT: {
    code: 3017,
    rule: "connect-types-inconsistent",
    severity: "error",
    message: (r0Raw: string, type0: string, r1Raw: string, type1: string) =>
      `The type of variables \n${r0Raw} type:\n${type0} and \n${r1Raw} type:\n${type1}\nare inconsistent in connect equations.`,
  },
  ARRAY_ELEMENT_TYPE_MISMATCH: {
    code: 3018,
    rule: "array-element-type-mismatch",
    severity: "error",
    message: (exprText: string = "") =>
      exprText
        ? `Array constructor elements have inconsistent types in '${exprText}'.`
        : `Array constructor elements have inconsistent types.`,
  },
  RECURSIVE_DEFINITION: {
    code: 4058,
    rule: "recursive-definition",
    severity: "error",
    message: (elemName: string, className: string) =>
      `Declaration of element ${elemName} causes recursive definition of class ${className}.`,
  },
  MAX_RECURSION_DEPTH_EXCEEDED: {
    code: 4059,
    rule: "max-recursion-depth-exceeded",
    severity: "error",
    message: (depth: string = "256") =>
      `The maximum recursion depth of ${depth} was reached, probably due to mutually recursive definitions.`,
  },
  IMPLICIT_ITERATOR_SUBSCRIPT_MISSING: {
    code: 5025,
    rule: "implicit-iterator-subscript-missing",
    severity: "error",
    message: (iterName: string) =>
      `Identifier ${iterName} of implicit for iterator must be present as array subscript in the loop body.`,
  },
  IMPLICIT_ITERATION_DIM_MISMATCH: {
    code: 5026,
    rule: "implicit-iteration-dim-mismatch",
    severity: "error",
    message: (dim1: string, name1: string, dim2: string, name2: string) =>
      `Dimension ${dim1} of ${name1} and ${dim2} of ${name2} differs when trying to deduce implicit iteration range.`,
  },
  WHEN_CONDITION_NOT_DISCRETE: {
    code: 5027,
    rule: "when-condition-not-discrete",
    severity: "error",
    message: (condText: string) => `When-condition '${condText}' is not a discrete-time expression.`,
  },
  WHEN_IF_BRANCH_LHS_MISMATCH: {
    code: 5028,
    rule: "when-if-branch-lhs-mismatch",
    severity: "error",
    message: () =>
      "The branches of an if-equation inside a when-equation must have the same set of component references on the left-hand side.",
  },
  CLOCKED_WHEN_HAS_ELSEWHEN: {
    code: 5029,
    rule: "clocked-when-has-elsewhen",
    severity: "error",
    message: () => "Clocked when equation can not contain elsewhen part.",
  },
  CLOCKED_WHEN_BRANCH_IN_WHEN: {
    code: 5030,
    rule: "clocked-when-branch-in-when",
    severity: "error",
    message: () => "Clocked when branch in when equation.",
  },
  INVALID_WHEN_LHS: {
    code: 5031,
    rule: "invalid-when-lhs",
    severity: "error",
    message: (lhsStr: string) => `Invalid left-hand side of when-equation: ${lhsStr}.`,
  },
  WHEN_CONDITIONAL_EXPECTED_BOOLEAN: {
    code: 5032,
    rule: "when-conditional-expected-boolean",
    severity: "error",
    message: (condStr: string) =>
      `Type error in when conditional '${condStr}'. Expected Boolean scalar or vector, got Clock.`,
  },

  // ── 6xxx: Synchronous Clocks, State Machines & Purity ─────────────────
  MIXED_CLOCK_DOMAINS: {
    code: 6001,
    rule: "mixed-clock-domains",
    severity: "error",
    message: (exprText: string) => `Clocked expression '${exprText}' mixes signals from different clock domains.`,
  },
  SAMPLE_FACTOR_NOT_POSITIVE: {
    code: 6002,
    rule: "sample-factor-not-positive",
    severity: "error",
    message: () => `Sub-clock factor must be a non-negative integer (or 0 for inferred factor).`,
  },
  PREVIOUS_OUTSIDE_CLOCKED: {
    code: 6003,
    rule: "previous-outside-clocked",
    severity: "error",
    message: (exprText: string) =>
      `Operator 'previous()' may only be applied to clocked discrete-time variables in '${exprText}'.`,
  },
  HOLD_IN_CONTINUOUS: {
    code: 6004,
    rule: "hold-in-continuous",
    severity: "error",
    message: (exprText: string) =>
      `Operator 'hold()' converts a clocked signal to continuous-time and cannot be used inside a clocked partition: '${exprText}'.`,
  },
  DUPLICATE_INITIAL_STATE: {
    code: 6010,
    rule: "duplicate-initial-state",
    severity: "error",
    message: () => `A state machine partition must have at most one initialState() call.`,
  },
  IMPURE_CALLED_IN_PURE: {
    code: 6020,
    rule: "impure-called-in-pure",
    severity: "error",
    message: (callText: string) => `Impure function '${callText}' cannot be called inside a pure function.`,
  },
  IMPURE_IN_EQUATION_SECTION: {
    code: 6021,
    rule: "impure-in-equation-section",
    severity: "error",
    message: (callText: string) =>
      `Impure function '${callText}' may only be called inside a when-equation or when-statement.`,
  },
  BREAK_CONNECTION_NOT_FOUND: {
    code: 6040,
    rule: "break-connection-not-found",
    severity: "error",
    message: (connText: string) => `Connection '${connText}' in 'break' modifier does not exist in base class.`,
  },
  STREAM_MISSING_INSTREAM: {
    code: 4124,
    rule: "stream-missing-instream",
    severity: "error",
    message: (varName: string) =>
      `Stream variable '${varName}' accessed in connector equation without required inStream() operator.`,
  },
  STREAM_MIXED_WITH_FLOW: {
    code: 4125,
    rule: "stream-mixed-with-flow",
    severity: "error",
    message: (varName: string) => `Variable '${varName}' cannot have both 'stream' and 'flow' prefixes.`,
  },
  INNER_OUTER_CAUSALITY_MISMATCH: {
    code: 4126,
    rule: "inner-outer-causality-mismatch",
    severity: "error",
    message: (outerName: string, innerName: string) =>
      `Outer component '${outerName}' causality conflicts with inner declaration '${innerName}'.`,
  },
  DEPRECATED_CARDINALITY_OPERATOR: {
    code: 5046,
    rule: "deprecated-cardinality-operator",
    severity: "warning",
    message: () => `Operator 'cardinality()' is deprecated in Modelica 3.x; use conditional components instead.`,
  },
  CONTINUOUS_VARIABLE_IN_WHEN: {
    code: 5045,
    rule: "continuous-variable-in-when",
    severity: "error",
    message: (varName: string) =>
      `Direct assignment to continuous state '${varName}' inside when-clause is illegal; use reinit().`,
  },
  CLOCK_TRANSITION_PRIORITY_INVALID: {
    code: 6050,
    rule: "transition-priority-invalid",
    severity: "error",
    message: (priorityText: string) =>
      `Transition priority '${priorityText}' must be a positive integer (>= 1) and unique among transitions exiting the same state.`,
  },
  FIRST_TICK_INVALID_ARGUMENT: {
    code: 6051,
    rule: "first-tick-invalid-argument",
    severity: "error",
    message: (argText: string) =>
      `Operator 'firstTick(${argText})' cannot be applied to continuous-time 'time' or non-clocked constant/parameter expressions.`,
  },
  INTERVAL_INVALID_ARGUMENT: {
    code: 6052,
    rule: "interval-invalid-argument",
    severity: "error",
    message: (argText: string) =>
      `Operator 'interval(${argText})' cannot be applied to continuous-time 'time' or non-clocked constant/parameter expressions.`,
  },
  UNUSED_PROTECTED_PARAMETER: {
    code: 4123,
    rule: "unused-protected-parameter",
    severity: "warning",
    message: (paramName: string) => `Protected parameter '${paramName}' is declared but never referenced.`,
  },
  CLASS_MISSING_DESCRIPTION: {
    code: 4130,
    rule: "class-missing-description",
    severity: "info",
    message: (className: string) => `Class '${className}' is missing a description string.`,
  },
  PARAMETER_MISSING_DESCRIPTION: {
    code: 4131,
    rule: "parameter-missing-description",
    severity: "warning",
    message: (paramName: string) => `Public parameter '${paramName}' is missing a description string.`,
  },
  CONSTANT_MISSING_DESCRIPTION: {
    code: 4132,
    rule: "constant-missing-description",
    severity: "info",
    message: (constName: string) => `Public constant '${constName}' is missing a description string.`,
  },
  CLASS_MISSING_ICON: {
    code: 4133,
    rule: "class-missing-icon",
    severity: "info",
    message: (className: string) => `Class '${className}' is missing an icon annotation and does not inherit one.`,
  },
  BROKEN_MODELICA_URI: {
    code: 4134,
    rule: "broken-modelica-uri",
    severity: "warning",
    message: (uri: string) =>
      `Broken 'modelica://' reference: '${uri}' does not resolve to an existing class or model.`,
  },
  RESOURCE_MISSING: {
    code: 4135,
    rule: "resource-missing",
    severity: "warning",
    message: (res: string) => `Referenced resource file '${res}' does not exist on disk.`,
  },
  RESOURCE_ABSOLUTE_PATH: {
    code: 4136,
    rule: "resource-absolute-path",
    severity: "warning",
    message: (pathStr: string) =>
      `Resource reference '${pathStr}' uses an absolute filesystem path; use a relative path or 'modelica://' URI instead.`,
  },
  TGG_CONFORMANCE_MISSING_PORT: {
    code: 4140,
    rule: "tgg-conformance-missing-port",
    severity: "warning",
    message: (targetName: string, targetLang: string, portName: string, portType: string, sourceName: string) =>
      `TGG conformance warning: '${targetName}' (${targetLang}) is missing counterpart port '${portName}' (${portType}) expected by '${sourceName}'.`,
  },
  TGG_CONFORMANCE_PARAM_MISMATCH: {
    code: 4141,
    rule: "tgg-conformance-param-mismatch",
    severity: "warning",
    message: (paramName: string, expectedType: string, actualType: string) =>
      `TGG conformance warning: parameter or port '${paramName}' type '${actualType}' is incompatible with '${expectedType}'.`,
  },
  TGG_CONFORMANCE_MISSING_COMPONENT: {
    code: 4142,
    rule: "tgg-conformance-missing-component",
    severity: "warning",
    message: (targetName: string, targetLang: string, compName: string, compType: string) =>
      `TGG conformance warning: '${targetName}' (${targetLang}) is missing expected component '${compName}' : '${compType}'.`,
  },
  TGG_CONFORMANCE_UNRESOLVED_TARGET: {
    code: 4143,
    rule: "tgg-conformance-unresolved-target",
    severity: "error",
    message: (sourceName: string, targetLang: string) =>
      `Counterpart element referenced by '${sourceName}' could not be resolved in '${targetLang}'.`,
  },

  // -------------------------------------------------------------------------
  // SOTA parity checks
  // -------------------------------------------------------------------------
  IMPORT_NOT_FOUND: {
    code: 2020,
    rule: "import-not-found",
    severity: "warning",
    message: (importPath: string, className: string) =>
      `Import '${importPath}' in class '${className}' could not be resolved.`,
  },
  IMPORT_CONFLICT: {
    code: 2021,
    rule: "import-conflict",
    severity: "warning",
    message: (shortName: string, className: string) =>
      `Conflicting import short name '${shortName}' in class '${className}' (Modelica specification §13.2.1.1).`,
  },
  ENCAPSULATED_LOOKUP_VIOLATION: {
    code: 2022,
    rule: "encapsulated-lookup-violation",
    severity: "warning",
    message: (targetName: string, encapClassName: string) =>
      `Encapsulated lookup violation: '${targetName}' is referenced inside '${encapClassName}' without being imported or global-rooted (Modelica specification §5.3.1).`,
  },
  WITHIN_MISMATCH: {
    code: 2023,
    rule: "within-mismatch",
    severity: "warning",
    message: (withinPkg: string, filePath: string, reason: string) =>
      `'within ${withinPkg};' in '${filePath}' does not match package structure (${reason}).`,
  },
  UNUSED_IMPORT: {
    code: 2024,
    rule: "unused-import",
    severity: "info",
    message: (shortName: string, className: string) => `Import '${shortName}' in class '${className}' is unused.`,
  },
  REAL_EQUALITY_COMPARISON: {
    code: 3023,
    rule: "real-equality-comparison",
    severity: "warning",
    message: (expr: string, op: string) =>
      `Comparing Real expressions in '${expr}' with '${op}' outside a function is discouraged per Modelica specification §3.5.`,
  },
  INCOMPATIBLE_DISPLAY_UNIT: {
    code: 3024,
    rule: "incompatible-display-unit",
    severity: "warning",
    message: (detail: string) => `${detail}.`,
  },
  FUNCTION_MISSING_DEFAULT_ARG: {
    code: 3025,
    rule: "function-missing-default-arg",
    severity: "error",
    message: (paramName: string) =>
      `Function parameter ${paramName} was not given by the function call, and does not have a default value.`,
  },
  PARAMETER_NO_VALUE: {
    code: 4146,
    rule: "parameter-no-value",
    severity: "warning",
    message: (paramName: string) =>
      `Parameter '${paramName}' has no value and relies on default start value during initialization.`,
  },
  OBSOLETE_CLASS_USAGE: {
    code: 4147,
    rule: "obsolete-class-usage",
    severity: "warning",
    message: (className: string, reason?: string) =>
      reason ? `Class '${className}' is marked obsolete: '${reason}'.` : `Class '${className}' is marked obsolete.`,
  },
  CONNECTOR_UNBALANCED: {
    code: 4148,
    rule: "connector-unbalanced",
    severity: "warning",
    message: (className: string, potCount: string, flowCount: string) =>
      `Connector '${className}' is unbalanced: ${potCount} potential variable(s) vs ${flowCount} flow variable(s) (Modelica specification §9.3.1).`,
  },
  CONNECT_TWO_OUTPUTS: {
    code: 4149,
    rule: "connect-two-outputs",
    severity: "warning",
    message: (lhs: string, rhs: string) =>
      `Connected endpoints '${lhs}' and '${rhs}' are both declared with 'output' causality (Modelica specification §9.3).`,
  },
  DERIVATIVE_ANNOTATION_MISMATCH: {
    code: 4150,
    rule: "derivative-annotation-mismatch",
    severity: "warning",
    message: (fnName: string, derivName: string) =>
      `Derivative function '${derivName}' referenced by annotation on '${fnName}' could not be resolved as a valid function.`,
  },
  UNCONNECTED_INPUT: {
    code: 4151,
    rule: "unconnected-input",
    severity: "warning",
    message: (inputPath: string, compName: string) =>
      `Input '${inputPath}' on component '${compName}' has no connection or modification binding.`,
  },
  EXPERIMENT_ANNOTATION_MISSING: {
    code: 4152,
    rule: "experiment-annotation-missing",
    severity: "info",
    message: (className: string) => `Example class '${className}' is missing an 'experiment(...)' annotation.`,
  },
  MISSING_USES_ANNOTATION: {
    code: 4153,
    rule: "missing-uses-annotation",
    severity: "warning",
    message: (pkgName: string, externalLib: string) =>
      `Library package '${pkgName}' references external library '${externalLib}' without declaring 'uses(${externalLib}(...))' in its annotation.`,
  },
  LOCALLY_UNBALANCED_CLASS: {
    code: 4154,
    rule: "locally-unbalanced-class",
    severity: "warning",
    message: (classKind: string, name: string, localEqs: string, localVars: string) =>
      `The ${classKind} '${name}' is locally unbalanced: ${localEqs} local equation(s) and ${localVars} local unknown variable(s) (Modelica specification §4.8).`,
  },
  DER_OF_NON_REAL: {
    code: 5051,
    rule: "der-of-non-real",
    severity: "warning",
    message: (arg: string) => `Argument '${arg}' of 'der(...)' must have type Real.`,
  },
  STATESELECT_ALWAYS_NOT_STATE: {
    code: 5052,
    rule: "stateselect-always-not-state",
    severity: "warning",
    message: (varName: string) =>
      `Variable '${varName}' declares 'stateSelect = StateSelect.always' but is not selected or differentiated as a continuous state.`,
  },
  LSP_FORMAL_ALGORITHM_PROOF: {
    code: 5101,
    rule: "formal-algorithm-proof",
    severity: "error",
    message: (detail: string) => `${detail}.`,
  },
  LSP_SYSML_CONSTRAINT_VIOLATION: {
    code: 5102,
    rule: "sysml-constraint-violation",
    severity: "error",
    message: (detail: string) => `${detail}.`,
  },
  LSP_DAE_INVARIANT_WARNING: {
    code: 5103,
    rule: "dae-invariant-warning",
    severity: "warning",
    message: (detail: string) => `${detail}.`,
  },
  LSP_STANDARD_COMPLIANCE_VIOLATION: {
    code: 5104,
    rule: "S5020",
    severity: "error",
    message: (detail: string) => `${detail}.`,
  },
  LSP_STANDARD_COMPLIANCE_WARNING: {
    code: 5105,
    rule: "S5021",
    severity: "warning",
    message: (detail: string) => `${detail}.`,
  },

  // -------------------------------------------------------------------------
  // 7xxx: Formal Verification (on-demand structural, abstract interp, SMT, E-graph)
  // -------------------------------------------------------------------------
  FORMAL_STRUCTURALLY_SINGULAR: {
    code: 7101,
    rule: "formal-structurally-singular",
    severity: "error",
    message: (modelName: string, detail: string) => `DAE system '${modelName}' is structurally singular: ${detail}.`,
  },
  FORMAL_OVER_DETERMINED_SUBSYSTEM: {
    code: 7102,
    rule: "formal-over-determined-subsystem",
    severity: "error",
    message: (modelName: string, unmatchedEqs: string) =>
      `DAE system '${modelName}' has an over-determined subsystem with unmatched equation(s) '${unmatchedEqs}'.`,
  },
  FORMAL_HIGH_INDEX_DAE: {
    code: 7103,
    rule: "formal-high-index-dae",
    severity: "warning",
    message: (modelName: string, indexVal: string) =>
      `DAE system '${modelName}' has high structural differential index '${indexVal}' (> 1) requiring Pantelides index reduction.`,
  },
  FORMAL_STATE_SELECTION_AMBIGUOUS: {
    code: 7104,
    rule: "formal-state-selection-ambiguous",
    severity: "warning",
    message: (modelName: string, candidates: string) =>
      `DAE system '${modelName}' has differential index > 1 with candidate state variables (${candidates}) lacking explicit 'stateSelect' priority.`,
  },
  FORMAL_LARGE_ALGEBRAIC_LOOP: {
    code: 7105,
    rule: "formal-large-algebraic-loop",
    severity: "warning",
    message: (blockSize: string, vars: string) =>
      `Coupled algebraic loop of size '${blockSize}' detected involving '${vars}'.`,
  },
  FORMAL_NUMERICALLY_SINGULAR_LOOP: {
    code: 7106,
    rule: "formal-numerically-singular-loop",
    severity: "error",
    message: (blockDesc: string, jacInterval: string) =>
      `Equation block '${blockDesc}' is numerically singular: interval Jacobian '${jacInterval}' contains 0.`,
  },
  FORMAL_ARRAY_EQUATION_UNBALANCED: {
    code: 7107,
    rule: "formal-array-equation-unbalanced",
    severity: "error",
    message: (arrayName: string, detail: string) =>
      `Array variable '${arrayName}' has unbalanced equation coverage: ${detail}.`,
  },
  FORMAL_VARIABLE_WITHOUT_EQUATION: {
    code: 7108,
    rule: "formal-variable-without-equation",
    severity: "warning",
    message: (varName: string) =>
      `Variable '${varName}' has zero incidence in non-alias equations after alias elimination.`,
  },
  FORMAL_ALIAS_CYCLE_NO_SOURCE: {
    code: 7109,
    rule: "formal-alias-cycle-no-source",
    severity: "error",
    message: (modelName: string, cycleVars: string) =>
      `Alias chain cycle in '${modelName}' involving (${cycleVars}) has no grounded source.`,
  },
  FORMAL_UNDER_DETERMINED_SUBSYSTEM: {
    code: 7110,
    rule: "formal-under-determined-subsystem",
    severity: "error",
    message: (modelName: string, unmatchedVars: string) =>
      `DAE system '${modelName}' has an under-determined subsystem with unconstrained variable(s) '${unmatchedVars}'.`,
  },
  FORMAL_INITIALIZATION_UNBALANCED: {
    code: 7111,
    rule: "formal-initialization-unbalanced",
    severity: "warning",
    message: (modelName: string, detail: string) => `Initialization system of '${modelName}' is unbalanced: ${detail}.`,
  },
  FORMAL_ITERATION_VARIABLE_NO_START: {
    code: 7112,
    rule: "formal-iteration-variable-no-start",
    severity: "warning",
    message: (varName: string) =>
      `Tearing iteration variable '${varName}' has no explicit start attribute and defaults to 0.0.`,
  },
  FORMAL_INITIALIZATION_CONFLICT: {
    code: 7113,
    rule: "formal-initialization-conflict",
    severity: "error",
    message: (modelName: string, coreDesc: string) =>
      `Initialization system of '${modelName}' has an inconsistent constraint core: '${coreDesc}'.`,
  },
  FORMAL_INITIALIZATION_CONSISTENT: {
    code: 7114,
    rule: "formal-initialization-consistent",
    severity: "info",
    message: (modelName: string, detail: string) =>
      `Initialization system of '${modelName}' is certified consistent: '${detail}'.`,
  },
  FORMAL_POSSIBLE_DIVISION_BY_ZERO: {
    code: 7201,
    rule: "formal-possible-division-by-zero",
    severity: "error",
    message: (expr: string, intervalStr: string) =>
      `Possible division by zero in '${expr}' (denominator interval '${intervalStr}' contains 0).`,
  },
  FORMAL_SQRT_OF_NEGATIVE: {
    code: 7202,
    rule: "formal-sqrt-of-negative",
    severity: "error",
    message: (expr: string, intervalStr: string) =>
      `Domain error in '${expr}': argument to 'sqrt' reaches negative values ('${intervalStr}').`,
  },
  FORMAL_LOG_OF_NONPOSITIVE: {
    code: 7203,
    rule: "formal-log-of-nonpositive",
    severity: "error",
    message: (expr: string, intervalStr: string) =>
      `Domain error in '${expr}': argument to logarithm reaches non-positive values ('${intervalStr}').`,
  },
  FORMAL_INVERSE_TRIG_DOMAIN: {
    code: 7204,
    rule: "formal-inverse-trig-domain",
    severity: "error",
    message: (expr: string, intervalStr: string) =>
      `Domain error in '${expr}': argument to inverse trigonometric/hyperbolic function leaves its real domain ('${intervalStr}').`,
  },
  FORMAL_POW_DOMAIN_VIOLATION: {
    code: 7205,
    rule: "formal-pow-domain-violation",
    severity: "error",
    message: (expr: string, intervalStr: string) =>
      `Domain error in '${expr}': power base reaches negative or zero values ('${intervalStr}').`,
  },
  FORMAL_ARRAY_INDEX_OUT_OF_BOUNDS: {
    code: 7206,
    rule: "formal-array-index-out-of-bounds",
    severity: "error",
    message: (expr: string, detail: string) => `Array index in '${expr}' may be out of bounds (${detail}).`,
  },
  FORMAL_INTEGER_OVERFLOW: {
    code: 7207,
    rule: "formal-integer-overflow",
    severity: "error",
    message: (expr: string, intervalStr: string) =>
      `32-bit signed Integer overflow hazard in '${expr}' (reachable interval '${intervalStr}' exceeds [-2147483648, 2147483647]).`,
  },
  FORMAL_BINDING_OUTSIDE_MIN_MAX: {
    code: 7208,
    rule: "formal-binding-outside-min-max",
    severity: "error",
    message: (varName: string, valueStr: string, boundsStr: string) =>
      `Binding value '${valueStr}' for '${varName}' lies outside declared bounds '${boundsStr}'.`,
  },
  FORMAL_START_OUTSIDE_MIN_MAX: {
    code: 7209,
    rule: "formal-start-outside-min-max",
    severity: "warning",
    message: (varName: string, startStr: string, boundsStr: string) =>
      `Start attribute '${startStr}' for '${varName}' lies outside declared bounds '${boundsStr}'.`,
  },
  FORMAL_PARAMETER_BOUND_CONTRADICTION: {
    code: 7210,
    rule: "formal-parameter-bound-contradiction",
    severity: "error",
    message: (modelName: string, detail: string) =>
      `Relational parameter constraints in '${modelName}' are infeasible: ${detail}.`,
  },
  FORMAL_NOMINAL_MAGNITUDE_MISMATCH: {
    code: 7211,
    rule: "formal-nominal-magnitude-mismatch",
    severity: "warning",
    message: (varName: string, intervalStr: string, nominalStr: string) =>
      `Reachable range '${intervalStr}' for '${varName}' differs by more than 10^3 from declared nominal '${nominalStr}'.`,
  },
  FORMAL_LOOP_TERMINATION_UNPROVEN: {
    code: 7212,
    rule: "formal-loop-termination-unproven",
    severity: "warning",
    message: (loopCond: string) =>
      `Loop 'while ${loopCond}' lacks a provably decreasing loop variant or explicit 'break' exit.`,
  },
  FORMAL_REACHABLE_BOUND_VIOLATION: {
    code: 7213,
    rule: "formal-variable-bound-violation-reachable",
    severity: "warning",
    message: (varName: string, intervalStr: string, boundsStr: string) =>
      `Reachable interval '${intervalStr}' for '${varName}' violates declared bounds '${boundsStr}'.`,
  },
  FORMAL_ASSERT_ALWAYS_FAILS: {
    code: 7301,
    rule: "formal-assert-always-fails",
    severity: "error",
    message: (cond: string, assertMsg: string) =>
      `Assert condition '${cond}' is provably always false ('${assertMsg}').`,
  },
  FORMAL_ASSERT_TRIVIALLY_TRUE: {
    code: 7302,
    rule: "formal-assert-trivially-true",
    severity: "info",
    message: (cond: string) =>
      `Assert condition '${cond}' is provably always true over declared parameter and variable bounds.`,
  },
  FORMAL_DEAD_IF_BRANCH: {
    code: 7303,
    rule: "formal-dead-if-branch",
    severity: "warning",
    message: (cond: string) => `Conditional branch guard '${cond}' is unsatisfiable under declared bounds.`,
  },
  FORMAL_WHEN_CONDITION_UNSAT: {
    code: 7304,
    rule: "formal-when-condition-never-true",
    severity: "warning",
    message: (cond: string) => `Event condition '${cond}' in 'when' clause is unsatisfiable under declared bounds.`,
  },
  FORMAL_SHADOWED_ELSEIF_GUARD: {
    code: 7305,
    rule: "formal-shadowed-elseif-guard",
    severity: "warning",
    message: (cond: string, earlierCond: string) =>
      `Branch guard '${cond}' is shadowed by earlier condition '${earlierCond}' and cannot execute.`,
  },
  FORMAL_STATE_MACHINE_GUARD_OVERLAP: {
    code: 7306,
    rule: "formal-state-machine-guard-overlap",
    severity: "warning",
    message: (fromState: string, to1: string, to2: string, prio: string) =>
      `Transitions from state '${fromState}' to '${to1}' and '${to2}' with equal priority '${prio}' have potentially overlapping guards.`,
  },
  FORMAL_STATE_MACHINE_DEADLOCK: {
    code: 7307,
    rule: "formal-state-machine-deadlock",
    severity: "warning",
    message: (stateName: string) =>
      `State '${stateName}' has outgoing transition(s) whose guards are all unsatisfiable under declared bounds.`,
  },
  FORMAL_BRANCH_DOMAIN_WITHOUT_NOEVENT: {
    code: 7308,
    rule: "formal-branch-domain-without-noevent",
    severity: "warning",
    message: (expr: string, cond: string) =>
      `Conditional expression '${expr}' relies on event-generating guard '${cond}' without 'noEvent(...)' to prevent domain violations during event iteration.`,
  },
  FORMAL_ZENO_CHATTERING: {
    code: 7401,
    rule: "formal-zeno-chattering",
    severity: "error",
    message: (detail: string) => `Hybrid Zeno chattering hazard: ${detail}.`,
  },
  FORMAL_NONDETERMINISTIC_MODE_SWITCH: {
    code: 7402,
    rule: "formal-nondeterministic-mode-switch",
    severity: "warning",
    message: (detail: string) => `Nondeterministic hybrid mode switch: ${detail}.`,
  },
  FORMAL_REINIT_DISCONTINUITY: {
    code: 7403,
    rule: "formal-reinit-discontinuity",
    severity: "warning",
    message: (varName: string, jumpStr: string) =>
      `Continuous state '${varName}' exhibits discrete jump '${jumpStr}' across hybrid when-event.`,
  },
  FORMAL_SLIDING_MODE_CHATTERING: {
    code: 7404,
    rule: "formal-sliding-mode-chattering",
    severity: "warning",
    message: (guardExpr: string, windowStr: string) =>
      `Sliding-mode chattering hazard near switching surface '${guardExpr}' with root crossing enclosed in '${windowStr}'.`,
  },
  FORMAL_ASSERT_VIOLABLE_DISCRETE: {
    code: 7501,
    rule: "formal-assert-violable-discrete",
    severity: "error",
    message: (cond: string, depth: string) =>
      `Discrete assert '${cond}' is violable within ${depth} step(s) (IC3 bounded counterexample).`,
  },
  FORMAL_CLOCKED_INVARIANT_PROVEN: {
    code: 7502,
    rule: "formal-clocked-invariant-proven",
    severity: "info",
    message: (invExpr: string, detail: string) => `Discrete invariant '${invExpr}' is inductively proven (${detail}).`,
  },
  FORMAL_UNREACHABLE_STATE_MACHINE_STATE: {
    code: 7503,
    rule: "formal-unreachable-state-machine-state",
    severity: "warning",
    message: (stateName: string, initialState: string) =>
      `State machine state '${stateName}' is provably unreachable from initial state '${initialState}' (IC3 inductive proof).`,
  },
  FORMAL_FUNCTION_POSTCONDITION_VIOLATION: {
    code: 7504,
    rule: "formal-function-postcondition-violation",
    severity: "error",
    message: (fnName: string, ensuresClause: string, detail: string) =>
      `Function '${fnName}' can violate postcondition '${ensuresClause}': ${detail}.`,
  },
  FORMAL_FUNCTION_RELATIONAL_VIOLATION: {
    code: 7505,
    rule: "formal-function-nondeterministic",
    severity: "error",
    message: (fnName: string, propertyName: string, detail: string) =>
      `Function '${fnName}' violates relational property '${propertyName}': ${detail}.`,
  },
  FORMAL_CLOCK_DOMAIN_CROSSING_UNSAFE: {
    code: 7506,
    rule: "formal-clock-domain-crossing-unsafe",
    severity: "error",
    message: (modelName: string, detail: string) =>
      `Unsafe synchronous clock-domain crossing or sample/hold freshness violation in '${modelName}': '${detail}'.`,
  },
  FORMAL_STATE_MACHINE_LIVELOCK: {
    code: 7507,
    rule: "formal-state-machine-livelock",
    severity: "warning",
    message: (modelName: string, detail: string) =>
      `State machine livelock or non-progressing cycle detected in '${modelName}': '${detail}'.`,
  },
  FORMAL_PHYSICAL_BOUND_FLOWPIPE: {
    code: 7601,
    rule: "formal-physical-bound-flowpipe",
    severity: "error",
    message: (varName: string, valueStr: string, limitStr: string, timeStr: string) =>
      `Validated continuous reachability tube proves physical bound breach for '${varName}': '${valueStr}' violates '${limitStr}' within t in '[0, ${timeStr}]'.`,
  },
  FORMAL_BARRIER_CERTIFICATE_NOT_FOUND: {
    code: 7602,
    rule: "formal-barrier-certificate-not-found",
    severity: "info",
    message: (modelName: string, detail: string) =>
      `Heuristic quadratic SOS barrier certificate not found for '${modelName}': ${detail}.`,
  },
  FORMAL_REQUIREMENT_STL_VIOLATED: {
    code: 7603,
    rule: "formal-requirement-stl-violated",
    severity: "error",
    message: (formulaText: string, varName: string, rhoStr: string, timeStr: string) =>
      `STL requirement '${formulaText}' violated for '${varName}' (robustness = ${rhoStr} at t = ${timeStr}s).`,
  },
  FORMAL_SYSML_REQUIREMENT_UNSATISFIABLE: {
    code: 7604,
    rule: "formal-sysml-requirement-unsatisfiable",
    severity: "error",
    message: (reqName: string, detail: string) =>
      `SysML requirement '${reqName}' is unsatisfiable under declared model parameter/variable bounds: ${detail}.`,
  },
  FORMAL_POLYGLOT_PARAMETER_DRIFT: {
    code: 7605,
    rule: "formal-polyglot-parameter-drift",
    severity: "warning",
    message: (paramName: string, componentName: string, detail: string) =>
      `Polyglot parameter '${paramName}' on '${componentName}' drifted across models: ${detail}.`,
  },
  FORMAL_REDUNDANT_EQUATION: {
    code: 7701,
    rule: "formal-redundant-equation",
    severity: "warning",
    message: (eqText: string, otherEqText: string) =>
      `Equation '${eqText}' is algebraically equivalent to '${otherEqText}' after E-graph normalization.`,
  },
  FORMAL_EQUATION_TAUTOLOGY: {
    code: 7702,
    rule: "formal-equation-tautology",
    severity: "warning",
    message: (eqText: string) =>
      `Equation '${eqText}' simplifies to the trivial identity '0 = 0' and adds no constraint.`,
  },
  FORMAL_EQUATION_CONTRADICTION: {
    code: 7703,
    rule: "formal-equation-contradiction",
    severity: "error",
    message: (eqText: string, residual: string) =>
      `Equation '${eqText}' simplifies to an inconsistent constant residual '${residual} = 0'.`,
  },
  FORMAL_DIMENSION_MISMATCH_INFERRED: {
    code: 7704,
    rule: "formal-dimension-mismatch-inferred",
    severity: "warning",
    message: (contextExpr: string, lhsDim: string, rhsDim: string) =>
      `Inferred physical dimension mismatch in '${contextExpr}': '${lhsDim}' vs '${rhsDim}'.`,
  },
  CFA_UNINITIALIZED_OR_DEAD_ALGORITHM: {
    code: 7801,
    rule: "cfa-uninitialized-or-dead-algorithm",
    severity: "warning",
    message: (target: string, detail: string) => `Algorithm control-flow hazard in '${target}': ${detail}.`,
  },
  SBG_ARRAY_EQUATION_IMBALANCE: {
    code: 7802,
    rule: "sbg-array-equation-imbalance",
    severity: "error",
    message: (arrayName: string, detail: string) =>
      `Set-Based Graph symbolic slice imbalance on array '${arrayName}': ${detail}.`,
  },
  EGRAPH_DUPLICATE_OR_CONTRADICTORY_EQ: {
    code: 7803,
    rule: "egraph-duplicate-or-contradictory-equation",
    severity: "error",
    message: (eq1: string, eq2: string, detail: string) =>
      `E-graph canonicalizer detected ${detail} between '${eq1}' and '${eq2}'.`,
  },
  HC4_PARAMETER_BOUND_INFEASIBLE: {
    code: 7804,
    rule: "hc4-parameter-bound-infeasible",
    severity: "error",
    message: (paramName: string, detail: string) =>
      `HC4 interval contractor proved parameter/start infeasibility for '${paramName}': ${detail}.`,
  },
  DDE_DELAY_INSTABILITY: {
    code: 7805,
    rule: "dde-delay-instability",
    severity: "warning",
    message: (expr: string, detail: string) => `DDE delay-differential stability check flagged '${expr}': ${detail}.`,
  },
  HYBRID_WHEN_ZENO_OR_AMBIGUITY: {
    code: 7806,
    rule: "hybrid-when-zeno-or-ambiguity",
    severity: "error",
    message: (varName: string, detail: string) =>
      `Hybrid event Star-Set verifier flagged 'when/reinit' hazard on '${varName}': ${detail}.`,
  },
  CHC_ALGORITHM_LOOP_UNBOUNDED: {
    code: 7807,
    rule: "chc-algorithm-loop-unbounded",
    severity: "warning",
    message: (funcName: string, detail: string) =>
      `CHC inductive loop verifier flagged while-loop in '${funcName}': ${detail}.`,
  },
  HJI_DISTURBANCE_BARRIER_BREACH: {
    code: 7808,
    rule: "hji-disturbance-barrier-breach",
    severity: "warning",
    message: (varName: string, detail: string) =>
      `HJI/Stochastic disturbance barrier indicates '${varName}' can breach safety bounds: ${detail}.`,
  },

  // ── 4160-4169: SOTA Pedantic, Annotations & Physical Modeling ───────────
  EACH_PREFIX_VIOLATION: {
    code: 4160,
    rule: "each-prefix-violation",
    severity: "warning",
    message: (componentName: string, modName: string, detail: string) =>
      `Invalid 'each' modifier on '${modName}' of '${componentName}': ${detail}.`,
  },
  FIXED_START_CONFLICT: {
    code: 4161,
    rule: "fixed-start-conflict",
    severity: "warning",
    message: (varName: string, detail: string) =>
      `Conflicting 'fixed'/'start' initialization attribute on '${varName}': ${detail}.`,
  },
  STATESELECT_CONFLICT: {
    code: 4162,
    rule: "stateselect-conflict",
    severity: "warning",
    message: (varName: string, detail: string) =>
      `Conflicting or invalid 'stateSelect' attribute on '${varName}': ${detail}.`,
  },
  DEPRECATED_ANNOTATION: {
    code: 4163,
    rule: "deprecated-annotation",
    severity: "warning",
    message: (annotationName: string, replacement: string) =>
      `Deprecated annotation '${annotationName}'; use '${replacement}' instead.`,
  },
  INVALID_ANNOTATION_SCHEMA: {
    code: 4164,
    rule: "invalid-annotation-schema",
    severity: "warning",
    message: (annotationName: string, detail: string) =>
      `Invalid schema or context for annotation '${annotationName}': ${detail}.`,
  },
  OVERDETERMINED_CONNECTOR_GRAPH: {
    code: 4165,
    rule: "overdetermined-connector-graph",
    severity: "warning",
    message: (className: string, detail: string) =>
      `Over-determined connector graph in '${className}' is missing Connections.* breaking/root operator: ${detail}.`,
  },
  EXPANDABLE_CONNECTOR_MISMATCH: {
    code: 4166,
    rule: "expandable-connector-mismatch",
    severity: "warning",
    message: (signalName: string, detail: string) =>
      `Expandable connector bus signal '${signalName}' has mismatched type/unit across connections: ${detail}.`,
  },
  MISSING_HOMOTOPY_HINT: {
    code: 4167,
    rule: "missing-homotopy-hint",
    severity: "info",
    message: (exprText: string, suggestion: string) =>
      `Nonlinear initialization term '${exprText}' lacks homotopy(...); consider '${suggestion}'.`,
  },
  EVENT_CHATTERING_IDIOM: {
    code: 4168,
    rule: "event-chattering-idiom",
    severity: "warning",
    message: (exprText: string, detail: string) => `Potential event-chattering idiom in '${exprText}': ${detail}.`,
  },
  FMI_EXPORT_READINESS: {
    code: 4169,
    rule: "fmi-export-readiness",
    severity: "warning",
    message: (symbolName: string, detail: string) =>
      `FMI 2.0/3.0 export readiness hazard on '${symbolName}': ${detail}.`,
  },

  // ── 7810-7826: Advanced Formal Verification & Abstract Interpretation ───
  FORMAL_FLOAT_PRECISION_HAZARD: {
    code: 7810,
    rule: "formal-float-precision-hazard",
    severity: "warning",
    message: (exprText: string, detail: string) =>
      `Floating-point precision/cancellation hazard in '${exprText}': ${detail}.`,
  },
  FORMAL_FLOAT_SPECIAL_VALUE: {
    code: 7811,
    rule: "formal-float-special-value",
    severity: "warning",
    message: (exprText: string, detail: string) =>
      `IEEE-754 special-value or subnormal hazard (NaN/Inf/subnormal) in '${exprText}': ${detail}.`,
  },
  FORMAL_PARAMETER_UNIDENTIFIABLE: {
    code: 7812,
    rule: "formal-parameter-unidentifiable",
    severity: "warning",
    message: (paramName: string, detail: string) =>
      `Parameter '${paramName}' is locally structurally unidentifiable or collinear: ${detail}.`,
  },
  FORMAL_EXTERNAL_OBJECT_TYPESTATE: {
    code: 7813,
    rule: "formal-external-object-typestate",
    severity: "error",
    message: (varName: string, detail: string) =>
      `ExternalObject lifecycle typestate violation on '${varName}': ${detail}.`,
  },
  FORMAL_EXTERNAL_TAINT_OVERFLOW: {
    code: 7814,
    rule: "formal-external-taint-overflow",
    severity: "error",
    message: (targetName: string, detail: string) =>
      `Untrusted/tainted value reaches external/array boundary '${targetName}': ${detail}.`,
  },
  FORMAL_ARRAY_SEGMENT_GAP: {
    code: 7815,
    rule: "formal-array-segment-gap",
    severity: "warning",
    message: (arrayName: string, detail: string) =>
      `Symbolic array-segment coverage hazard on '${arrayName}': ${detail}.`,
  },
  FORMAL_LOOP_STRIDE_CONGRUENCE: {
    code: 7816,
    rule: "formal-loop-stride-congruence",
    severity: "warning",
    message: (loopVar: string, detail: string) => `Strided loop congruence hazard on '${loopVar}': ${detail}.`,
  },
  FORMAL_TVPI_INVARIANT_VIOLATION: {
    code: 7817,
    rule: "formal-tvpi-invariant-violation",
    severity: "warning",
    message: (contextName: string, detail: string) =>
      `TVPI two-variable relational invariant violation in '${contextName}': ${detail}.`,
  },
  FORMAL_STOCHASTIC_BARRIER_BREACH: {
    code: 7818,
    rule: "formal-stochastic-barrier-breach",
    severity: "warning",
    message: (varName: string, detail: string) =>
      `Stochastic barrier certificate indicates exit-probability breach on '${varName}': ${detail}.`,
  },
  FORMAL_PBOX_UNCERTAINTY_VIOLATION: {
    code: 7819,
    rule: "formal-pbox-uncertainty-violation",
    severity: "warning",
    message: (varName: string, detail: string) =>
      `Epistemic/aleatory P-box propagation violates bound on '${varName}': ${detail}.`,
  },
  FORMAL_NONLINEAR_FLOWPIPE_PZ: {
    code: 7820,
    rule: "formal-nonlinear-flowpipe-pz",
    severity: "warning",
    message: (varName: string, detail: string) =>
      `Nonlinear Polynomial-Zonotope / Taylor-Model flowpipe breach on '${varName}': ${detail}.`,
  },
  FORMAL_STURM_POLYNOMIAL_SINGULARITY: {
    code: 7821,
    rule: "formal-sturm-polynomial-singularity",
    severity: "error",
    message: (exprText: string, detail: string) =>
      `Sturm real-root certification proved polynomial singularity in '${exprText}': ${detail}.`,
  },
  FORMAL_GROEBNER_ALGEBRAIC_LOOP: {
    code: 7822,
    rule: "formal-groebner-algebraic-loop",
    severity: "warning",
    message: (className: string, detail: string) =>
      `Gröbner basis algebraic-loop analysis in '${className}': ${detail}.`,
  },
  FORMAL_NN_SURROGATE_SAFETY: {
    code: 7823,
    rule: "formal-nn-surrogate-safety",
    severity: "error",
    message: (blockName: string, detail: string) =>
      `Neural/surrogate controller reachability violation in '${blockName}': ${detail}.`,
  },
  FORMAL_LYAPUNOV_LMI_UNSTABLE: {
    code: 7824,
    rule: "formal-lyapunov-lmi-unstable",
    severity: "warning",
    message: (className: string, detail: string) =>
      `SDP Lyapunov LMI stability certificate not found for '${className}': ${detail}.`,
  },
  FORMAL_PASSIVITY_VIOLATION: {
    code: 7825,
    rule: "formal-passivity-violation",
    severity: "error",
    message: (modelId: string, detail: string) =>
      `Macromodel passivity/positive-realness violation in '${modelId}': ${detail}.`,
  },
  FORMAL_INIT_INTERPOLANT_REPAIR: {
    code: 7826,
    rule: "formal-init-interpolant-repair",
    severity: "info",
    message: (className: string, detail: string) =>
      `Craig interpolant / CEGIS initialization repair hint for '${className}': ${detail}.`,
  },
  FORMAL_CPZ_HYBRID_BREACH: {
    code: 7827,
    rule: "formal-cpz-hybrid-breach",
    severity: "warning",
    message: (varName: string, detail: string) =>
      `ConstrainedPolynomialZonotope hybrid mode-switching reachability breach on '${varName}': ${detail}.`,
  },
  FORMAL_EXTERNAL_OWNERSHIP_SHAPE: {
    code: 7828,
    rule: "formal-external-ownership-shape",
    severity: "error",
    message: (handleName: string, detail: string) =>
      `Ownership/shape pointer hazard in external routine for '${handleName}': ${detail}.`,
  },
  FORMAL_TGG_CONFLUENCE_CONFLICT: {
    code: 7829,
    rule: "formal-tgg-confluence-conflict",
    severity: "warning",
    message: (ruleName: string, detail: string) =>
      `Bidirectional Modelica<->SysML2 TGG sync confluence conflict in '${ruleName}': ${detail}.`,
  },
} as const satisfies Record<string, ErrorCodeDef>;

// Derive the union type of all error code keys
/**
 * Union of all diagnostic rule keys in {@link ModelicaErrorCode} (e.g. `"PARSE_ERROR" | "VARIABLE_NOT_FOUND"`).
 */
export type ModelicaErrorCodeKey = keyof typeof ModelicaErrorCode;

// ---------------------------------------------------------------------------
// Helper to create diagnostics
// ---------------------------------------------------------------------------

/**
 * Create a ModelicaDiagnostic from an error code definition.
 *
 * @param def - The error code definition from `ModelicaErrorCode`.
 * @param range - Optional source range for the diagnostic.
 * @param args - Arguments to interpolate into the message template.
 * @returns A fully formed ModelicaDiagnostic.
 *
 * @example
 * ```ts
 * makeDiagnostic(ModelicaErrorCode.CLASS_NOT_FOUND, typeSpecifier, "MyClass", "ParentModel")
 * // → { code: 2003, rule: "class-not-found", severity: "error",
 * //     message: "Class 'MyClass' not found in scope 'ParentModel'.", range: ... }
 * ```
 */
export function makeDiagnostic(
  def: ErrorCodeDef,
  range: Range | null | undefined,
  ...args: string[]
): ModelicaDiagnostic {
  return {
    code: def.code,
    rule: def.rule,
    severity: def.severity,
    message: (def.message as (...a: string[]) => string)(...args),
    range: range ?? null,
  };
}

/**
 * Format a diagnostic as a string with source range and severity.
 * E.g. "[path/to/file.mo:13:3-13:15] Warning: Invalid public variable ..."
 * When no range is available, falls back to "[M3001] Severity: message".
 *
 * @param diag - The structured diagnostic to format.
 * @param resource - Optional relative or absolute resource path prefix.
 * @returns The formatted diagnostic string.
 */
export function formatDiagnostic(diag: ModelicaDiagnostic, resource?: string | null): string {
  const severity = diag.severity.charAt(0).toUpperCase() + diag.severity.slice(1);
  if (diag.range) {
    const r = diag.range;
    // Tree-sitter positions are 0-indexed; display as 1-indexed
    const start = `${r.startPosition.row + 1}:${r.startPosition.column + 1}`;
    const end = `${r.endPosition.row + 1}:${r.endPosition.column + 1}`;
    const prefix = resource ? `${resource}:` : "";
    return `[${prefix}${start}-${end}] ${severity}: ${diag.message}`;
  }
  return `[M${diag.code}] ${severity}: ${diag.message}`;
}

/** Reverse lookup index mapping numeric error codes (`1001`, `3001`, ...) to their first registered {@link ErrorCodeDef}. */
const modelicaErrorCodeByCode = new Map<number, ErrorCodeDef>();
/** Reverse lookup index mapping normalized rule names (lowercase, stripped of `-` and `_`) to their {@link ErrorCodeDef}. */
const modelicaErrorCodeByRule = new Map<string, ErrorCodeDef>();

function stripDashesAndUnderscores(s: string): string {
  return s.toLowerCase().replaceAll("-", "").replaceAll("_", "");
}

function isEmptyBraceOrBracketPrefix(s: string): boolean {
  if (s.length < 2) return false;
  const open = s[0];
  const close = open === "{" ? "}" : open === "[" ? "]" : "";
  if (!close) return false;
  let i = 1;
  while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\r" || s[i] === "\n")) i++;
  return i < s.length && s[i] === close;
}

function hasTrailingOpenBraceOrBracket(s: string): boolean {
  let i = s.length - 1;
  while (i >= 0 && (s[i] === " " || s[i] === "\t" || s[i] === "\r" || s[i] === "\n")) i--;
  return i >= 0 && (s[i] === "{" || s[i] === "[");
}

function isSubscriptedModifierPrefix(s: string): boolean {
  let i = 0;
  if (s[i] === "(") {
    i++;
    while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\r" || s[i] === "\n")) i++;
    if (i >= s.length) return false;
    const ch0 = s.charCodeAt(i);
    if (!((ch0 >= 65 && ch0 <= 90) || (ch0 >= 97 && ch0 <= 122) || ch0 === 95)) return false;
    i++;
    while (i < s.length) {
      const c = s.charCodeAt(i);
      if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 95 || c === 46) {
        i++;
      } else {
        break;
      }
    }
    while (i < s.length && (s[i] === " " || s[i] === "\t" || s[i] === "\r" || s[i] === "\n")) i++;
  }
  if (s[i] !== "[") return false;
  const close = s.indexOf("]", i + 1);
  if (close <= i + 1) return false;
  let j = close + 1;
  while (j < s.length && (s[j] === " " || s[j] === "\t" || s[j] === "\r" || s[j] === "\n")) j++;
  return j < s.length && s[j] === "=";
}

for (const def of Object.values(ModelicaErrorCode)) {
  if (!modelicaErrorCodeByCode.has(def.code)) {
    modelicaErrorCodeByCode.set(def.code, def);
  }
  if (def.rule) {
    const normalized = stripDashesAndUnderscores(def.rule);
    if (!modelicaErrorCodeByRule.has(normalized)) {
      modelicaErrorCodeByRule.set(normalized, def);
    }
  }
}

/**
 * Look up a Modelica error code definition by numeric code or rule name.
 *
 * @param codeOrRule - Numeric code (e.g. `3001`), `"M3001"` string, or rule identifier (e.g. `"type-mismatch-binding"`).
 * @returns The matching {@link ErrorCodeDef}, or `undefined` if not registered.
 */
export function getModelicaErrorCodeDef(codeOrRule: number | string): ErrorCodeDef | undefined {
  if (typeof codeOrRule === "number") {
    return modelicaErrorCodeByCode.get(codeOrRule);
  }
  if (typeof codeOrRule === "string") {
    const numStr = codeOrRule.startsWith("M") || codeOrRule.startsWith("m") ? codeOrRule.slice(1) : codeOrRule;
    const num = Number(numStr);
    if (!isNaN(num) && modelicaErrorCodeByCode.has(num)) {
      return modelicaErrorCodeByCode.get(num);
    }
    const normalized = stripDashesAndUnderscores(codeOrRule);
    return modelicaErrorCodeByRule.get(normalized);
  }
  return undefined;
}

/**
 * Maps generic GLR parser syntax error messages to specific Modelica diagnostic messages
 * (e.g. M1003 empty array constructors or M1004 subscripted modifier names) based on the
 * offending source slice.
 *
 * @param message - Raw syntax error message emitted by the WASM GLR parser.
 * @param sourceSlice - Substring of the Modelica source beginning at the unexpected token.
 * @returns A specialized Modelica error message if recognized, or `null` otherwise.
 */
export function normalizeModelicaSyntaxDiagnostic(
  message: string,
  sourceSlice: string,
  fullSource?: string,
  startOffset?: number,
): string | null {
  if (!message.startsWith("Syntax Error: Unexpected")) return null;
  if (isEmptyBraceOrBracketPrefix(sourceSlice)) {
    return ModelicaErrorCode.EMPTY_ARRAY_CONSTRUCTOR.message();
  }
  if (
    fullSource &&
    typeof startOffset === "number" &&
    startOffset > 0 &&
    (sourceSlice.startsWith("}") || sourceSlice.startsWith("]"))
  ) {
    const before = fullSource.slice(0, startOffset);
    if (hasTrailingOpenBraceOrBracket(before)) {
      return ModelicaErrorCode.EMPTY_ARRAY_CONSTRUCTOR.message();
    }
  }
  if (isSubscriptedModifierPrefix(sourceSlice)) {
    return ModelicaErrorCode.SUBSCRIPTED_MODIFIER.message();
  }
  return null;
}
