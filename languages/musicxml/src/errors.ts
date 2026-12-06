// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for MusicXML (`@modelscript/musicxml`). */
export const MusicXmlErrorCode = {
  PARSE_ERROR: {
    code: "MXML1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `MusicXML syntax error near '${snippet}'.`,
  },
  MISMATCHED_TAG: {
    code: "MXML1002",
    rule: "mismatched-tag",
    severity: "error" as const,
    message: (openTag: string, closeTag: string) =>
      `Mismatched MusicXML closing tag '</${closeTag}>' for '<${openTag}>'.`,
  },
  UNDECLARED_PART: {
    code: "MXML2001",
    rule: "undeclared-part",
    severity: "error" as const,
    message: (partId: string) =>
      partId
        ? `Undeclared MusicXML '<part id="${partId}">' is not listed in '<part-list>'.`
        : `MusicXML '<part>' element is missing a required 'id' attribute declared in '<part-list>'.`,
  },
  INVALID_STEP: {
    code: "MXML2002",
    rule: "invalid-step",
    severity: "error" as const,
    message: (step: string) => `Invalid MusicXML '<step>' value '${step}'; expected a pitch step in 'A'..'G'.`,
  },
  INVALID_OCTAVE: {
    code: "MXML2003",
    rule: "invalid-octave",
    severity: "error" as const,
    message: (octave: string) =>
      `Invalid MusicXML '<octave>' value '${octave}'; expected an integer octave in '0'..'9'.`,
  },
  MEASURE_DURATION_MISMATCH: {
    code: "MXML3001",
    rule: "measure-duration-mismatch",
    severity: "error" as const,
    message: (partId: string, measureNumber: string, actual: string, expected: string) =>
      `Duration mismatch in part '${partId}' measure ${measureNumber}: got ${actual} division(s), expected ${expected} (<divisions>*<beats>*4/<beat-type>).`,
  },
} as const;

export type MusicXmlErrorCodeKey = keyof typeof MusicXmlErrorCode;
