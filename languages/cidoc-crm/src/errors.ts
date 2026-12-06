// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for CIDOC-CRM / LRMoo (`@modelscript/cidoc-crm`). */
export const CidocCrmErrorCode = {
  PARSE_ERROR: {
    code: "CRM1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (snippet: string) => `CIDOC-CRM syntax error near '${snippet}'.`,
  },
  UNKNOWN_CRM_CLASS: {
    code: "CRM2001",
    rule: "unknown-crm-class",
    severity: "error" as const,
    message: (className: string) => `Unknown CIDOC-CRM / LRMoo class '${className}'.`,
  },
  UNKNOWN_CRM_PROPERTY: {
    code: "CRM2002",
    rule: "unknown-crm-property",
    severity: "error" as const,
    message: (propName: string) => `Unknown CIDOC-CRM / LRMoo property '${propName}'.`,
  },
  UNDEFINED_ENTITY: {
    code: "CRM2003",
    rule: "undefined-entity",
    severity: "error" as const,
    message: (entityId: string) => `Referenced entity '${entityId}' is not declared in this document.`,
  },
  DUPLICATE_ENTITY: {
    code: "CRM2004",
    rule: "duplicate-entity",
    severity: "warning" as const,
    message: (entityId: string) => `Entity or timespan '${entityId}' is declared more than once.`,
  },
  DOMAIN_MISMATCH: {
    code: "CRM3001",
    rule: "domain-mismatch",
    severity: "error" as const,
    message: (subjectId: string, actualClass: string, propName: string, expectedDomain: string) =>
      `Subject '${subjectId}' of class '${actualClass}' is not compatible with domain '${expectedDomain}' of property '${propName}'.`,
  },
  RANGE_MISMATCH: {
    code: "CRM3002",
    rule: "range-mismatch",
    severity: "error" as const,
    message: (objectLabel: string, actualClass: string, propName: string, expectedRange: string) =>
      `Object '${objectLabel}' (${actualClass}) is not compatible with range '${expectedRange}' of property '${propName}'.`,
  },
  TEMPORAL_ANACHRONISM: {
    code: "CRM4001",
    rule: "temporal-anachronism",
    severity: "error" as const,
    message: (activityId: string, activitySpan: string, personId: string, lifespan: string) =>
      `Temporal anachronism: activity '${activityId}' (${activitySpan}) involves '${personId}' outside lifespan (${lifespan}).`,
  },
  INVALID_EDTF: {
    code: "CRM4002",
    rule: "invalid-edtf",
    severity: "error" as const,
    message: (edtf: string) => `Invalid EDTF date or interval expression '${edtf}'.`,
  },
} as const;
