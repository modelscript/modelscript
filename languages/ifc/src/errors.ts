// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ifc — Standard Diagnostic Error Codes (IFC1001–IFC5004).
 *
 * Numbering scheme:
 * - IFC1xxx: SPF syntax, framing & header schema
 * - IFC2xxx: Entity references, identifiers & hierarchy cycles
 * - IFC3xxx: Schema keywords, attribute arity, enums & units
 * - IFC4xxx: BIM spatial containment, boundaries & EXPRESS WHERE rules
 * - IFC5xxx: IDS requirements, 3D clash/clearance & fire/thermal compliance
 */

export const IfcErrorCode = {
  // 1xxx — Syntax & Header
  IFC_SYNTAX_ERROR: {
    code: 1001,
    rule: "ifc-syntax-error",
    severity: "error" as const,
    message: (detail: string) => `IFC SPF syntax error: ${detail}.`,
  },
  MISSING_ISO_HEADER: {
    code: 1002,
    rule: "missing-iso-header",
    severity: "error" as const,
    message: () => `IFC exchange file is missing mandatory opening tag 'ISO-10303-21;'.`,
  },
  MISSING_ISO_TRAILER: {
    code: 1003,
    rule: "missing-iso-trailer",
    severity: "error" as const,
    message: () => `IFC exchange file is missing mandatory closing tag 'END-ISO-10303-21;'.`,
  },
  MISSING_FILE_SCHEMA: {
    code: 1004,
    rule: "missing-file-schema",
    severity: "error" as const,
    message: () => `IFC HEADER section is missing mandatory 'FILE_SCHEMA' declaration.`,
  },
  UNSUPPORTED_IFC_SCHEMA: {
    code: 1005,
    rule: "unsupported-ifc-schema",
    severity: "error" as const,
    message: (schema: string) => `Unsupported IFC schema '${schema}'; expected 'IFC2X3', 'IFC4', or 'IFC4X3*'.`,
  },

  // 2xxx — References, Identifiers & Cycles
  DANGLING_ENTITY_REF: {
    code: 2001,
    rule: "dangling-entity-ref",
    severity: "error" as const,
    message: (refId: number | string) => `Referenced IFC entity '#${refId}' is not declared in the DATA section.`,
  },
  DUPLICATE_ENTITY_ID: {
    code: 2002,
    rule: "duplicate-entity-id",
    severity: "error" as const,
    message: (entityId: number | string) =>
      `IFC entity ID '#${entityId}' is declared more than once in the DATA section.`,
  },
  DUPLICATE_GLOBAL_ID: {
    code: 2003,
    rule: "duplicate-global-id",
    severity: "error" as const,
    message: (globalId: string, otherId: number | string) =>
      `Duplicate IFC GlobalId '${globalId}' already assigned to entity '#${otherId}'.`,
  },
  INVALID_GLOBAL_ID: {
    code: 2004,
    rule: "invalid-global-id",
    severity: "warning" as const,
    message: (globalId: string) =>
      `IFC GlobalId '${globalId}' does not match the 22-character compressed Base64 IFC-GUID format.`,
  },
  CYCLIC_HIERARCHY: {
    code: 2005,
    rule: "cyclic-hierarchy",
    severity: "error" as const,
    message: (kind: string, entityId: number | string) =>
      `Cyclic '${kind}' hierarchy detected involving entity '#${entityId}'.`,
  },

  // 3xxx — Schema Keywords, Arity, Enums & Units
  UNKNOWN_IFC_ENTITY: {
    code: 3001,
    rule: "unknown-ifc-entity",
    severity: "warning" as const,
    message: (keyword: string) => `Unknown or unrecognized IFC entity keyword '${keyword}'.`,
  },
  ATTRIBUTE_ARITY_MISMATCH: {
    code: 3002,
    rule: "attribute-arity-mismatch",
    severity: "error" as const,
    message: (keyword: string, actual: number, expected: string) =>
      `Entity '${keyword}' has ${actual} attribute(s), expected ${expected}.`,
  },
  INVALID_ENUM_LITERAL: {
    code: 3003,
    rule: "invalid-enum-literal",
    severity: "error" as const,
    message: (literal: string, keyword: string, attrName: string) =>
      `Invalid enumeration literal '${literal}' for '${keyword}.${attrName}'.`,
  },
  MISSING_UNIT_ASSIGNMENT: {
    code: 3004,
    rule: "missing-unit-assignment",
    severity: "warning" as const,
    message: (projectId: number | string) =>
      `IfcProject '#${projectId}' is missing a valid 'IfcUnitAssignment' in UnitsInContext.`,
  },

  // 4xxx — BIM Containment, Boundaries & EXPRESS WHERE Rules
  ORPHANED_BUILDING_ELEMENT: {
    code: 4001,
    rule: "orphaned-building-element",
    severity: "error" as const,
    message: (ifcType: string, entityId: number | string) =>
      `Building element '${ifcType}' '#${entityId}' is not contained in any 'IfcBuildingStorey' or 'IfcBuilding'.`,
  },
  MISSING_IFC_PROJECT: {
    code: 4002,
    rule: "missing-ifc-project",
    severity: "error" as const,
    message: () => `IFC model is missing a mandatory 'IfcProject' root entity.`,
  },
  MISSING_SPACE_BOUNDARY: {
    code: 4003,
    rule: "missing-space-boundary",
    severity: "warning" as const,
    message: (spaceName: string, spaceId: number | string) =>
      `IfcSpace '${spaceName}' '#${spaceId}' has no 'IfcRelSpaceBoundary' thermal/spatial boundary links.`,
  },
  EXPRESS_WHERE_VIOLATION: {
    code: 4004,
    rule: "express-where-violation",
    severity: "error" as const,
    message: (ruleName: string, detail: string) => `EXPRESS WHERE rule '${ruleName}' violated: ${detail}.`,
  },

  // 5xxx — IDS, 3D Clash/Clearance & Fire/Thermal
  IDS_REQUIREMENT_FAILED: {
    code: 5001,
    rule: "ids-requirement-failed",
    severity: "error" as const,
    message: (specName: string, detail: string) => `IDS specification '${specName}' failed: ${detail}.`,
  },
  HARD_GEOMETRIC_CLASH: {
    code: 5002,
    rule: "hard-geometric-clash",
    severity: "error" as const,
    message: (elemA: string, elemB: string, depthMm: string) =>
      `Hard 3D clash between ${elemA} and ${elemB} (penetration ${depthMm} mm).`,
  },
  SOFT_CLEARANCE_VIOLATION: {
    code: 5003,
    rule: "soft-clearance-violation",
    severity: "warning" as const,
    message: (elemA: string, elemB: string, distMm: string, reqMm: string) =>
      `Soft clearance violation between ${elemA} and ${elemB} (${distMm} mm < required ${reqMm} mm).`,
  },
  MISSING_FIRE_THERMAL_PROPERTY: {
    code: 5004,
    rule: "missing-fire-thermal-property",
    severity: "warning" as const,
    message: (ifcType: string, entityId: number | string) =>
      `Element '${ifcType}' '#${entityId}' is missing fire rating or thermal transmittance properties.`,
  },
} as const;

export type IfcErrorCodeKey = keyof typeof IfcErrorCode;

/**
 * Format a numeric IFC diagnostic code as its canonical string identifier (e.g. `IFC2001`).
 */
export function formatIfcErrorCode(numericCode: number): string {
  return `IFC${numericCode}`;
}
