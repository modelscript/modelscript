// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for ELAN Annotation Format (`@modelscript/elan`). */
export const ElanErrorCode = {
  PARSE_ERROR: {
    code: "ELAN1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `ELAN EAF XML syntax error near '${snippet}'.`,
  },
  MISMATCHED_TAG: {
    code: "ELAN1002",
    rule: "mismatched-tag",
    severity: "error" as const,
    message: (openName: string, closeName: string) =>
      `Mismatched closing tag '</${closeName}>' for opening tag '<${openName}>'.`,
  },
  UNDEFINED_TIME_SLOT: {
    code: "ELAN2001",
    rule: "undefined-time-slot",
    severity: "error" as const,
    message: (attrName: string, slotId: string) => `Undefined time slot '${slotId}' referenced in '${attrName}'.`,
  },
  MISSING_PARENT_TIER: {
    code: "ELAN2002",
    rule: "missing-parent-tier",
    severity: "error" as const,
    message: (tierId: string, parentRef: string) =>
      `Tier '${tierId}' references missing PARENT_REF target tier '${parentRef}'.`,
  },
  UNDEFINED_ANNOTATION_REF: {
    code: "ELAN2003",
    rule: "undefined-annotation-ref",
    severity: "error" as const,
    message: (annId: string, refId: string) =>
      `Annotation '${annId}' references undefined ANNOTATION_REF target '${refId}'.`,
  },
  INVERTED_TIME_INTERVAL: {
    code: "ELAN3001",
    rule: "inverted-time-interval",
    severity: "error" as const,
    message: (annId: string, slot1: string, t1: number, slot2: string, t2: number) =>
      `Inverted time interval in annotation '${annId}': ${slot1} (${t1}) > ${slot2} (${t2}).`,
  },
  DUPLICATE_TIME_SLOT_ID: {
    code: "ELAN4001",
    rule: "duplicate-time-slot-id",
    severity: "error" as const,
    message: (slotId: string) => `Duplicate TIME_SLOT_ID '${slotId}'.`,
  },
  DUPLICATE_ANNOTATION_ID: {
    code: "ELAN4002",
    rule: "duplicate-annotation-id",
    severity: "error" as const,
    message: (annId: string) => `Duplicate ANNOTATION_ID '${annId}'.`,
  },
} as const;
