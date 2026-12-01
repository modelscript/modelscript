// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for atopile hardware definitions (`@modelscript/atopile`). */
export const AtopileErrorCode = {
  PARSE_ERROR: {
    code: "A1001",
    rule: "parse-error",
    severity: "error" as const,
    message: (detail: string) => `Atopile syntax error: ${detail}.`,
  },
  DUPLICATE_DECLARATION: {
    code: "A2001",
    rule: "duplicate-declaration",
    severity: "error" as const,
    message: (name: string) => `Duplicate atopile declaration '${name}'.`,
  },
  UNRESOLVED_TYPE: {
    code: "A2002",
    rule: "unresolved-type",
    severity: "error" as const,
    message: (typeName: string, instanceName: string, blockName: string) =>
      `Unresolved type '${typeName}' for instance '${instanceName}' in '${blockName}'.`,
  },
  PHYSICAL_CONSTRAINT_VIOLATED: {
    code: "A3001",
    rule: "physical-constraint-violated",
    severity: "error" as const,
    message: (target: string, raw: string, min: string, max: string, operator: string, boundRaw: string) =>
      `Physical constraint violated: '${target}' (${raw}, range [${min}, ${max}]) fails 'assert ${target} ${operator} ${boundRaw}'.`,
  },
};
