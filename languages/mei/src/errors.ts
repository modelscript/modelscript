// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for Music Encoding Initiative (`@modelscript/mei`). */
export const MeiErrorCode = {
  PARSE_ERROR: {
    code: "MEI1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `MEI XML syntax error near '${snippet}'.`,
  },
  MISMATCHED_TAG: {
    code: "MEI1002",
    rule: "mismatched-tag",
    severity: "error" as const,
    message: (openTag: string, closeTag: string) =>
      `Mismatched MEI XML closing tag '</${closeTag}>' for '<${openTag}>'.`,
  },
  INVALID_PNAME: {
    code: "MEI2001",
    rule: "invalid-pname",
    severity: "error" as const,
    message: (pname: string) => `Invalid MEI '@pname' value '${pname}'; expected a pitch name in 'a'..'g'.`,
  },
  INVALID_OCT: {
    code: "MEI2002",
    rule: "invalid-oct",
    severity: "error" as const,
    message: (oct: string) => `Invalid MEI '@oct' value '${oct}'; expected an integer octave in '0'..'9'.`,
  },
  EMPTY_MEASURE: {
    code: "MEI3001",
    rule: "empty-measure",
    severity: "error" as const,
    message: (measureLabel: string) => `Empty MEI '<measure>' (${measureLabel}) contains no notational events.`,
  },
  MEASURE_DURATION_MISMATCH: {
    code: "MEI3002",
    rule: "measure-duration-mismatch",
    severity: "error" as const,
    message: (measureLabel: string, staffLabel: string, layerLabel: string, actual: string, expected: string) =>
      `Duration mismatch in measure ${measureLabel} (staff ${staffLabel}, layer ${layerLabel}): got ${actual}, expected ${expected}.`,
  },
  PARALLEL_FIFTHS: {
    code: "MEI4001",
    rule: "parallel-fifths",
    severity: "warning" as const,
    message: (voiceA: string, voiceB: string, measureLabel: string, detail: string) =>
      `Parallel fifths between ${voiceA} and ${voiceB} in measure ${measureLabel} (${detail}).`,
  },
  PARALLEL_OCTAVES: {
    code: "MEI4002",
    rule: "parallel-octaves",
    severity: "warning" as const,
    message: (voiceA: string, voiceB: string, measureLabel: string, detail: string) =>
      `Parallel octaves between ${voiceA} and ${voiceB} in measure ${measureLabel} (${detail}).`,
  },
} as const;

export type MeiErrorCodeKey = keyof typeof MeiErrorCode;
