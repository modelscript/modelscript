// SPDX-License-Identifier: AGPL-3.0-or-later

/** Diagnostic rule metadata catalog for SEL relay settings & SELogic (`@modelscript/sel`). */
export const SelErrorCode = {
  MISSING_RELAY_METADATA: {
    code: "SEL1001",
    rule: "missing-relay-metadata",
    severity: "warning" as const,
    message: () => "Relay identifier (RID) or relay model type is missing or using default placeholder.",
  },
  UNDEFINED_SELOGIC_REFERENCE: {
    code: "SEL2001",
    rule: "undefined-selogic-reference",
    severity: "error" as const,
    message: (group: string, token: string, target: string) =>
      `Group ${group}: Undefined Relay Word bit or equation reference '${token}' in '${target}'.`,
  },
  INVERTED_PICKUP_OR_REACH: {
    code: "SEL3001",
    rule: "inverted-pickup-or-reach",
    severity: "error" as const,
    message: (group: string) =>
      `Group ${group}: Instantaneous pickup 50P1P or distance zone reach ordering violates coordination bounds.`,
  },
  CIRCULAR_SELOGIC_DEPENDENCY: {
    code: "SEL4001",
    rule: "circular-selogic-dependency",
    severity: "error" as const,
    message: (group: string, variable: string) =>
      `Group ${group}: Circular SELogic dependency detected involving variable '${variable}'.`,
  },
};
