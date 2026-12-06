// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for Universal Dependencies CoNLL-U (`@modelscript/conllu`). */
export const ConlluErrorCode = {
  PARSE_ERROR: {
    code: "C1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `CoNLL-U syntax error near '${snippet}'.`,
  },
  WRONG_COLUMN_COUNT: {
    code: "C2001",
    rule: "wrong-column-count",
    severity: "error" as const,
    message: (found: number, lineNumber: number) =>
      `Expected 10 tab-separated columns on line ${lineNumber}, found ${found}.`,
  },
  INVALID_UPOS: {
    code: "C2002",
    rule: "invalid-upos",
    severity: "error" as const,
    message: (upos: string, tokenId: string) => `Invalid UD v2 UPOS tag '${upos}' on token '${tokenId}'.`,
  },
  HEAD_OUT_OF_RANGE: {
    code: "C3001",
    rule: "head-out-of-range",
    severity: "error" as const,
    message: (head: string, tokenId: string, maxId: number) =>
      `HEAD index '${head}' on token '${tokenId}' is out of range (expected 0..${maxId}).`,
  },
  DEPENDENCY_CYCLE: {
    code: "C3002",
    rule: "dependency-cycle",
    severity: "error" as const,
    message: (cyclePath: string) => `Dependency cycle detected in sentence: ${cyclePath}.`,
  },
  MISSING_ROOT: {
    code: "C3003",
    rule: "missing-root",
    severity: "error" as const,
    message: (sentenceIndex: number) => `Sentence ${sentenceIndex + 1} has no root token (HEAD = 0).`,
  },
  MULTIPLE_ROOTS: {
    code: "C3004",
    rule: "multiple-roots",
    severity: "error" as const,
    message: (sentenceIndex: number, rootIds: string[]) =>
      `Sentence ${sentenceIndex + 1} has multiple root tokens (HEAD = 0): ${rootIds.join(", ")}.`,
  },
} as const;

export type ConlluErrorCodeKey = keyof typeof ConlluErrorCode;
