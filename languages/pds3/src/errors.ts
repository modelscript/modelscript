// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic error codes for `@modelscript/pds3` (PDS31001–PDS34002).
 */

export const Pds3ErrorCode = {
  SYNTAX_ERROR: {
    code: 1001,
    id: "PDS31001",
    rule: "syntax-error",
    severity: "error" as const,
    message: (detail: string) => `Syntax error in PDS3 ODL label: ${detail}.`,
  },
  UNCLOSED_BLOCK: {
    code: 1002,
    id: "PDS31002",
    rule: "unclosed-block",
    severity: "error" as const,
    message: (kind: string, name: string) =>
      `Unclosed PDS3 ${kind.toUpperCase()} block '${name}'; expected END_${kind.toUpperCase()}.`,
  },
  MISMATCHED_BLOCK_END: {
    code: 1003,
    id: "PDS31003",
    rule: "mismatched-block-end",
    severity: "error" as const,
    message: (expectedKind: string, expectedName: string, actualText: string) =>
      `Mismatched block terminator '${actualText}'; expected END_${expectedKind.toUpperCase()} = ${expectedName}.`,
  },
  DUPLICATE_KEYWORD: {
    code: 2001,
    id: "PDS32001",
    rule: "duplicate-keyword",
    severity: "error" as const,
    message: (key: string, scope: string) => `Duplicate PDS3 keyword '${key}' in ${scope}.`,
  },
  UNEXPECTED_END_BLOCK: {
    code: 2002,
    id: "PDS32002",
    rule: "unexpected-end-block",
    severity: "error" as const,
    message: (terminator: string) => `Unexpected '${terminator}' without a matching open OBJECT or GROUP block.`,
  },
  INVALID_PDS_VERSION: {
    code: 3001,
    id: "PDS33001",
    rule: "invalid-pds-version",
    severity: "error" as const,
    message: (version: string) => `Invalid PDS_VERSION_ID '${version}'; expected 'PDS3'.`,
  },
  MISSING_PDS_VERSION: {
    code: 3002,
    id: "PDS33002",
    rule: "missing-pds-version",
    severity: "error" as const,
    message: () => "Missing required 'PDS_VERSION_ID = PDS3' header attribute in PDS3 ODL label.",
  },
  INVALID_UNIT_EXPRESSION: {
    code: 3003,
    id: "PDS33003",
    rule: "invalid-unit-expression",
    severity: "error" as const,
    message: (unit: string, key: string) =>
      `Empty or malformed PDS3 unit expression '<${unit}>' on attribute '${key}'.`,
  },
  MISSING_END_STATEMENT: {
    code: 4001,
    id: "PDS34001",
    rule: "missing-end-statement",
    severity: "warning" as const,
    message: () => "PDS3 ODL label is missing a terminating 'END' statement.",
  },
  EMPTY_BLOCK: {
    code: 4002,
    id: "PDS34002",
    rule: "empty-block",
    severity: "warning" as const,
    message: (kind: string, name: string) =>
      `PDS3 ${kind.toUpperCase()} block '${name}' contains no attributes or nested blocks.`,
  },
} as const;

export type Pds3ErrorCodeKey = keyof typeof Pds3ErrorCode;
