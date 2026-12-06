// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for IIIF Presentation API 3.0 (`@modelscript/iiif`). */
export const IiifErrorCode = {
  PARSE_ERROR: {
    code: "IIIF1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `IIIF JSON syntax error near '${snippet}'.`,
  },
  MISSING_CONTEXT: {
    code: "IIIF2001",
    rule: "missing-context",
    severity: "error" as const,
    message: (detail: string) => `IIIF Presentation 3.0 '@context' error: ${detail}`,
  },
  MISSING_ID: {
    code: "IIIF2002",
    rule: "missing-id",
    severity: "error" as const,
    message: (resourceKind: string) => `IIIF ${resourceKind} is missing required 'id' string property.`,
  },
  MISSING_TYPE: {
    code: "IIIF2003",
    rule: "missing-type",
    severity: "error" as const,
    message: (resourceKind: string) => `IIIF ${resourceKind} is missing required 'type' string property.`,
  },
  MISSING_ITEMS: {
    code: "IIIF2004",
    rule: "missing-items",
    severity: "error" as const,
    message: (resourceKind: string) => `IIIF ${resourceKind} is missing required 'items' array property.`,
  },
  INVALID_MEDIA_FRAGMENT: {
    code: "IIIF3001",
    rule: "invalid-media-fragment",
    severity: "error" as const,
    message: (detail: string) => `Invalid IIIF media fragment: ${detail}`,
  },
  BROKEN_CANVAS_TARGET: {
    code: "IIIF3002",
    rule: "broken-canvas-target",
    severity: "error" as const,
    message: (targetId: string) =>
      `Annotation target '${targetId}' does not reference any Canvas declared in manifest 'items'.`,
  },
} as const;
