// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for OGC CityGML 2.0/3.0 (`@modelscript/citygml`). */
export const CityGmlErrorCode = {
  PARSE_ERROR: {
    code: 1001,
    id: "CGM1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `CityGML XML syntax error near '${snippet}'.`,
  },
  MISMATCHED_TAG: {
    code: 1002,
    id: "CGM1002",
    rule: "mismatched-tag",
    severity: "error" as const,
    message: (openName: string, closeName: string) =>
      `Mismatched closing tag '</${closeName}>' for opening tag '<${openName}>'.`,
  },
  INVALID_LOD_TAG: {
    code: 3001,
    id: "CGM3001",
    rule: "invalid-lod-tag",
    severity: "error" as const,
    message: (tagName: string) =>
      `Invalid or non-standard CityGML LoD representation tag '<${tagName}>'; expected <lod1Solid>..<lod4Solid>.`,
  },
  NEGATIVE_MEASURED_HEIGHT: {
    code: 3002,
    id: "CGM3002",
    rule: "negative-measured-height",
    severity: "error" as const,
    message: (rawValue: string) =>
      `Invalid <measuredHeight> value '${rawValue}'; expected a non-negative finite height.`,
  },
  UNCLOSED_LINEAR_RING: {
    code: 4001,
    id: "CGM4001",
    rule: "unclosed-linear-ring",
    severity: "error" as const,
    message: (firstVertex: string, lastVertex: string) =>
      `Unclosed <LinearRing>: first vertex (${firstVertex}) does not match last vertex (${lastVertex}).`,
  },
  INVALID_POSLIST_3D: {
    code: 4002,
    id: "CGM4002",
    rule: "invalid-poslist-3d",
    severity: "error" as const,
    message: (count: number) =>
      `Invalid 3D <posList> coordinate count (${count}); expected a multiple of 3 with at least 12 values.`,
  },
} as const;

export type CityGmlErrorKey = keyof typeof CityGmlErrorCode;
