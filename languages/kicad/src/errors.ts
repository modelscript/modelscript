// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Canonical Diagnostic Error Codes (K1xxx–K5xxx).
 */

export const KiCadErrorCode = {
  SYNTAX_ERROR: {
    code: "K1001",
    rule: "kicad-syntax-error",
    severity: "error" as const,
    message: (detail: string) => `${detail}`,
  },
  MISSING_ROOT_SEXPR: {
    code: "K1002",
    rule: "kicad-missing-root-sexpr",
    severity: "error" as const,
    message: (expectedRoot: string) => `Missing top-level '(${expectedRoot} ...)' S-expression.`,
  },
  DUPLICATE_PCB_REFDES: {
    code: "K2001",
    rule: "kicad-duplicate-pcb-refdes",
    severity: "error" as const,
    message: (refDes: string) => `Duplicate reference designator '${refDes}' on PCB.`,
  },
  DUPLICATE_SCH_REFDES: {
    code: "K2002",
    rule: "kicad-duplicate-schematic-refdes",
    severity: "error" as const,
    message: (refDes: string) => `Duplicate schematic reference designator '${refDes}'.`,
  },
  UNRESOLVED_LIB_ID: {
    code: "K2003",
    rule: "kicad-unresolved-lib-id",
    severity: "error" as const,
    message: (symbolRef: string, libId: string) =>
      `Symbol '${symbolRef}' references lib_id '${libId}' which is not defined in lib_symbols.`,
  },
  UNANNOTATED_REFDES: {
    code: "K2004",
    rule: "kicad-unannotated-refdes",
    severity: "warning" as const,
    message: (refDes: string) => `Component '${refDes}' is unannotated.`,
  },
  ERC_OUTPUT_CONFLICT: {
    code: "K3001",
    rule: "kicad-erc-output-conflict",
    severity: "error" as const,
    message: (netName: string, drivers: string) =>
      `ERC output conflict on net '${netName}': multiple output pins (${drivers}) connected together.`,
  },
  ERC_UNCONNECTED_PIN: {
    code: "K3002",
    rule: "kicad-erc-unconnected-pin",
    severity: "warning" as const,
    message: (pinRef: string, pinName: string) => `ERC unconnected pin '${pinRef}' (${pinName}).`,
  },
  ERC_UNDRIVEN_POWER_IN: {
    code: "K3003",
    rule: "kicad-erc-undriven-power-in",
    severity: "warning" as const,
    message: (pinRef: string, netName: string) =>
      `ERC power pin '${pinRef}' on net '${netName}' is not driven by a power_out pin or PWR_FLAG.`,
  },
  ERC_PIN_CONFLICT: {
    code: "K3004",
    rule: "kicad-erc-pin-conflict",
    severity: "error" as const,
    message: (netName: string, detail: string) =>
      `ERC pin conflict on net '${netName}': incompatible pins (${detail}) connected together.`,
  },
  ERC_UNDRIVEN_INPUT: {
    code: "K3005",
    rule: "kicad-erc-undriven-input",
    severity: "warning" as const,
    message: (pinRef: string, netName: string) => `ERC input pin '${pinRef}' on net '${netName}' has no driver.`,
  },
  ERC_NO_CONNECT_CONNECTED: {
    code: "K3006",
    rule: "kicad-erc-no-connect-connected",
    severity: "warning" as const,
    message: (pinRef: string, netName: string) =>
      `ERC no_connect marker on '${pinRef}' is connected to net '${netName}'.`,
  },
  ERC_OFF_GRID: {
    code: "K3007",
    rule: "kicad-erc-off-grid",
    severity: "warning" as const,
    message: (target: string, gridMm: number) => `ERC pin or wire '${target}' is off the ${gridMm} mm schematic grid.`,
  },
  ERC_UNMATCHED_SHEET_PIN: {
    code: "K3008",
    rule: "kicad-erc-unmatched-sheet-pin",
    severity: "error" as const,
    message: (sheetName: string, pinName: string, sheetFile: string) =>
      `Sheet '${sheetName}' pin '${pinName}' has no matching hierarchical_label in '${sheetFile}'.`,
  },
  INCOMPLETE_MULTI_UNIT: {
    code: "K3009",
    rule: "kicad-incomplete-multi-unit",
    severity: "warning" as const,
    message: (refDes: string, libId: string, presentUnits: string, expectedUnits: string) =>
      `Multi-unit symbol '${refDes}' (${libId}) is missing unit(s): placed [${presentUnits}], expected [${expectedUnits}].`,
  },
  MISSING_PCB_REFDES: {
    code: "K4001",
    rule: "kicad-missing-pcb-refdes",
    severity: "warning" as const,
    message: (libId: string) => `Footprint '${libId}' is missing a Reference designator.`,
  },
  UNDECLARED_NET_ID: {
    code: "K4002",
    rule: "kicad-undeclared-net-id",
    severity: "error" as const,
    message: (target: string, netId: string) => `${target} references undeclared net ID '${netId}'.`,
  },
  MISSING_VALUE_PROPERTY: {
    code: "K4003",
    rule: "kicad-missing-value-property",
    severity: "warning" as const,
    message: (symbolRef: string) => `Component '${symbolRef}' is missing a Value property.`,
  },
  MISSING_EDGE_CUTS_OUTLINE: {
    code: "K5001",
    rule: "kicad-missing-edge-cuts-outline",
    severity: "warning" as const,
    message: () => "Board is missing a closed outline on layer 'Edge.Cuts'.",
  },
  DIFF_PAIR_SKEW: {
    code: "K5002",
    rule: "kicad-diff-pair-skew",
    severity: "warning" as const,
    message: (pairName: string, skewMm: number, maxSkewMm: number) =>
      `Differential pair '${pairName}' length skew ${skewMm.toFixed(3)} mm exceeds maximum ${maxSkewMm.toFixed(3)} mm.`,
  },
  UNPOURED_COPPER_ZONE: {
    code: "K5003",
    rule: "kicad-unpoured-copper-zone",
    severity: "warning" as const,
    message: (netName: string, layer: string) =>
      `Copper zone on '${layer}' (net '${netName}') has no filled polygons (unpoured).`,
  },
} as const;
