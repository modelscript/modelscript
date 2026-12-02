// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error definitions for C language compilation and static verification.
 * Follows ModelScript diagnostic conventions (quoted identifiers, terminal period).
 */
export const CErrorCode = {
  SYNTAX_ERROR: {
    code: 8400,
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error: ${detail}.`,
  },
  UNINITIALIZED_VARIABLE: {
    code: 8401,
    rule: "uninitialized-variable",
    severity: "warning" as const,
    message: (varName: string) => `Local variable '${varName}' may be read before being initialized.`,
  },
  CONSTANT_DIVISION_BY_ZERO: {
    code: 8402,
    rule: "constant-division-by-zero",
    severity: "error" as const,
    message: () => "Division or modulo by constant zero detected in arithmetic expression.",
  },
  ARRAY_BOUNDS_OVERFLOW: {
    code: 8403,
    rule: "array-bounds-overflow",
    severity: "error" as const,
    message: (arrName: string, index: number, bound: number) =>
      `Static array subscript '${arrName}[${index}]' exceeds declared dimension bound of ${bound}.`,
  },
  UNREACHABLE_CODE: {
    code: 8404,
    rule: "unreachable-code",
    severity: "warning" as const,
    message: () => "Unreachable statements detected following unconditional 'return', 'break', or 'goto'.",
  },
  ASSIGNMENT_IN_CONDITIONAL: {
    code: 8405,
    rule: "assignment-in-conditional",
    severity: "warning" as const,
    message: () => "Assignment operator '=' used inside conditional expression; did you mean '=='?",
  },
  ALGEBRAIC_CYCLE: {
    code: 8406,
    rule: "algebraic-dependency-cycle",
    severity: "error" as const,
    message: (cycle: string) => `Procedural algebraic dependency cycle detected without state lag: '${cycle}'.`,
  },
  NULL_POINTER_DEREFERENCE: {
    code: 8407,
    rule: "null-pointer-dereference",
    severity: "error" as const,
    message: (expr: string) => `Dereference of statically known NULL pointer in expression '${expr}'.`,
  },
  PROTOTYPE_MISMATCH: {
    code: 8408,
    rule: "function-prototype-mismatch",
    severity: "error" as const,
    message: (fnName: string, expected: string, actual: string) =>
      `Function '${fnName}' signature conflicts with declaration: expected '${expected}', got '${actual}'.`,
  },
  MISSING_RETURN_VALUE: {
    code: 8409,
    rule: "missing-return-value",
    severity: "error" as const,
    message: (fnName: string, returnType: string) =>
      `Non-void function '${fnName}' with return type '${returnType}' reaches end of body without returning a value.`,
  },
  IMPLICIT_LOSSY_CONVERSION: {
    code: 8410,
    rule: "implicit-lossy-conversion",
    severity: "info" as const,
    message: (fromType: string, toType: string) =>
      `Implicit floating-point to integer conversion from '${fromType}' to '${toType}' may cause lossy truncation.`,
  },
  UNDECLARED_IDENTIFIER: {
    code: 8411,
    rule: "undeclared-identifier",
    severity: "error" as const,
    message: (name: string) => `'${name}' undeclared (first use in this scope).`,
  },
  DUPLICATE_DECLARATION: {
    code: 8412,
    rule: "duplicate-declaration",
    severity: "error" as const,
    message: (name: string) => `Redeclaration of '${name}' in the same scope.`,
  },
  UNUSED_VARIABLE: {
    code: 8413,
    rule: "unused-variable",
    severity: "warning" as const,
    message: (name: string) => `Unused variable '${name}'.`,
  },
  VARIABLE_SHADOWING: {
    code: 8414,
    rule: "variable-shadowing",
    severity: "warning" as const,
    message: (name: string) => `Declaration of '${name}' shadows a declaration in an enclosing scope.`,
  },
  FORMAT_STRING_MISMATCH: {
    code: 8415,
    rule: "format-string-mismatch",
    severity: "warning" as const,
    message: (detail: string) => `Format string mismatch: ${detail}.`,
  },
  IMPLICIT_FALLTHROUGH: {
    code: 8416,
    rule: "implicit-fallthrough",
    severity: "warning" as const,
    message: () => "This statement may fall through to the next 'case' or 'default' label.",
  },
  TYPE_MISMATCH: {
    code: 8417,
    rule: "type-mismatch",
    severity: "error" as const,
    message: (expected: string, actual: string) =>
      `Incompatible types when assigning or passing '${actual}' to '${expected}'.`,
  },
  SIGN_COMPARE: {
    code: 8418,
    rule: "sign-compare",
    severity: "warning" as const,
    message: (lhsType: string, rhsType: string) =>
      `Comparison of integer expressions of different signedness: '${lhsType}' and '${rhsType}'.`,
  },
  CONST_QUALIFIER_VIOLATION: {
    code: 8419,
    rule: "const-qualifier-violation",
    severity: "error" as const,
    message: (name: string) => `Assignment of read-only variable '${name}'.`,
  },
  INCOMPATIBLE_RETURN_TYPE: {
    code: 8420,
    rule: "incompatible-return-type",
    severity: "error" as const,
    message: (fnName: string, expected: string, actual: string) =>
      `Incompatible return type in '${fnName}': returning '${actual}' from a function expecting '${expected}'.`,
  },
  UNKNOWN_STRUCT_MEMBER: {
    code: 8421,
    rule: "unknown-struct-member",
    severity: "error" as const,
    message: (structName: string, fieldName: string) => `'${structName}' has no member named '${fieldName}'.`,
  },
  INCOMPATIBLE_POINTER_TYPE: {
    code: 8422,
    rule: "incompatible-pointer-type",
    severity: "warning" as const,
    message: (expected: string, actual: string) =>
      `Incompatible pointer type: assigning or passing '${actual}' to '${expected}'.`,
  },
  INCOMPLETE_ENUM_SWITCH: {
    code: 8423,
    rule: "incomplete-enum-switch",
    severity: "warning" as const,
    message: (enumName: string, missingValues: string) =>
      `Enumeration value(s) ${missingValues} of '${enumName}' not handled in switch.`,
  },
  SIZEOF_ARRAY_PARAMETER: {
    code: 8424,
    rule: "sizeof-array-parameter",
    severity: "warning" as const,
    message: (paramName: string) =>
      `'sizeof' on array function parameter '${paramName}' will return size of pointer instead of array.`,
  },
  MEMORY_LEAK: {
    code: 8425,
    rule: "memory-leak",
    severity: "warning" as const,
    message: (varName: string) =>
      `Memory allocated to '${varName}' may leak before function exit without being freed or returned.`,
  },
  UNSAFE_BUFFER_COPY: {
    code: 8426,
    rule: "unsafe-buffer-copy",
    severity: "warning" as const,
    message: (fnName: string, copyBytes: number, bufName: string, bufSize: number) =>
      `Call to '${fnName}' writes ${copyBytes} byte(s) into '${bufName}' of size ${bufSize} byte(s).`,
  },
  FORMAT_SECURITY: {
    code: 8427,
    rule: "format-security",
    severity: "warning" as const,
    message: (fnName: string) =>
      `Format not a string literal and no format arguments in call to '${fnName}' (potential format-security vulnerability).`,
  },
  STRICT_ALIASING: {
    code: 8428,
    rule: "strict-aliasing",
    severity: "warning" as const,
    message: (fromType: string, toType: string) =>
      `Pointer cast from '${fromType}' to '${toType}' violates strict-aliasing rules.`,
  },
  IMPLICIT_FUNCTION_DECLARATION: {
    code: 8429,
    rule: "implicit-function-declaration",
    severity: "warning" as const,
    message: (fnName: string) => `Implicit declaration of function '${fnName}' is invalid in C99/C11.`,
  },
  RETURN_LOCAL_ADDRESS: {
    code: 8430,
    rule: "return-local-address",
    severity: "warning" as const,
    message: (varName: string) => `Function returns address of local variable '${varName}'.`,
  },
  DUPLICATE_CASE_VALUE: {
    code: 8431,
    rule: "duplicate-case-value",
    severity: "error" as const,
    message: (detail: string) =>
      detail === "default"
        ? "Multiple 'default' labels in one 'switch' statement."
        : `Duplicate case value '${detail}' in 'switch' statement.`,
  },
  UNUSED_STATIC_FUNCTION: {
    code: 8432,
    rule: "unused-static-function",
    severity: "warning" as const,
    message: (fnName: string) => `'${fnName}' defined but not used.`,
  },
  HOSTED_HEADER_IN_FREESTANDING: {
    code: 8433,
    rule: "hosted-header-in-freestanding",
    severity: "error" as const,
    message: (headerName: string) =>
      `Hosted or POSIX standard header '<${headerName}>' is not available in freestanding mode.`,
  },
} as const;

export type CErrorCodeKey = keyof typeof CErrorCode;
