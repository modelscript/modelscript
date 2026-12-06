// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for Humdrum `**kern` (`@modelscript/humdrum`). */
export const HumdrumErrorCode = {
  PARSE_ERROR: {
    code: "H1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `Humdrum syntax error near '${snippet}'.`,
  },
  INCONSISTENT_SPINE_COUNT: {
    code: "H2001",
    rule: "inconsistent-spine-count",
    severity: "error" as const,
    message: (expected: number, found: number, line: number) =>
      `Expected ${expected} spine column(s) on line ${line}, found ${found}.`,
  },
  MISSING_SPINE_TERMINATOR: {
    code: "H2002",
    rule: "missing-spine-terminator",
    severity: "error" as const,
    message: (openSpines: number) =>
      `Missing '*-' spine terminator (${openSpines} active spine(s) still open at end of stream).`,
  },
  INVALID_KERN_TOKEN: {
    code: "H3001",
    rule: "invalid-kern-token",
    severity: "error" as const,
    message: (token: string, spineIndex: number, reason: string) =>
      `Invalid **kern token '${token}' in spine ${spineIndex + 1}: ${reason}.`,
  },
  PARALLEL_FIFTHS_OCTAVES: {
    code: "H4001",
    rule: "parallel-fifths-octaves",
    severity: "warning" as const,
    message: (kind: "fifths" | "octaves", spineA: number, spineB: number, prevPair: string, currPair: string) =>
      `Parallel ${kind} detected between spines ${spineA + 1} and ${spineB + 1} (${prevPair} -> ${currPair}).`,
  },
} as const;

export type HumdrumErrorCodeKey = keyof typeof HumdrumErrorCode;
