// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for Fountain screenplay markup (`@modelscript/fountain`). */
export const FountainErrorCode = {
  PARSE_ERROR: {
    code: "F1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `Fountain syntax error near '${snippet}'.`,
  },
  MALFORMED_SCENE_HEADING: {
    code: "F2001",
    rule: "malformed-scene-heading",
    severity: "error" as const,
    message: (heading: string) =>
      `Empty or malformed scene heading '${heading}' (expected location after scene prefix).`,
  },
  EMPTY_TITLE_KEY: {
    code: "F2002",
    rule: "empty-title-key",
    severity: "warning" as const,
    message: (line: string) => `Malformed or empty title-page entry '${line}' (expected 'Key: Value').`,
  },
  ORPHAN_DIALOGUE: {
    code: "F3001",
    rule: "orphan-dialogue",
    severity: "error" as const,
    message: (snippet: string) => `Dialogue or parenthetical '${snippet}' has no preceding character cue.`,
  },
} as const;

export type FountainErrorCodeKey = keyof typeof FountainErrorCode;
