// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/inchi — Cheminformatics Diagnostic Definitions for InChI, SMARTS, and SMIRKS.
 */

import type { InchiRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: InchiRange | undefined;
}

export const InchiErrorCode = {
  INVALID_INCHI_PREFIX: {
    code: 9601,
    rule: "invalid-inchi-prefix",
    severity: "error" as DiagnosticSeverity,
    message: (prefix: string) =>
      `Invalid InChI prefix or version '${prefix}'; expected standard 'InChI=1S/' or non-standard 'InChI=1/'.`,
  },
  MISSING_FORMULA_LAYER: {
    code: 9602,
    rule: "missing-formula-layer",
    severity: "error" as DiagnosticSeverity,
    message: (raw: string) => `InChI identifier '${raw}' is missing the mandatory chemical formula layer.`,
  },
  INVALID_FORMULA_LAYER: {
    code: 9603,
    rule: "invalid-formula-layer",
    severity: "error" as DiagnosticSeverity,
    message: (formula: string) =>
      `InChI chemical formula layer '${formula}' contains invalid element symbols or stoichiometry.`,
  },
  UNBALANCED_BRACKETS: {
    code: 9604,
    rule: "unbalanced-brackets",
    severity: "error" as DiagnosticSeverity,
    message: (pattern: string, detail: string) =>
      `Unbalanced delimiters (${detail}) in SMARTS/SMIRKS pattern '${pattern}'.`,
  },
  UNCLOSED_RING: {
    code: 9605,
    rule: "unclosed-ring",
    severity: "error" as DiagnosticSeverity,
    message: (pattern: string, rings: number[]) =>
      `Unclosed ring closure label(s) [${rings.join(", ")}] in SMARTS/SMIRKS pattern '${pattern}'.`,
  },
  INVALID_SMIRKS_SYNTAX: {
    code: 9606,
    rule: "invalid-smirks-syntax",
    severity: "error" as DiagnosticSeverity,
    message: (raw: string) =>
      `Malformed Reaction SMIRKS '${raw}'; expected non-empty reactants and products separated by '>>' or '>agents>'.`,
  },
  UNBALANCED_REACTION_ATOMS: {
    code: 9607,
    rule: "unbalanced-reaction-atoms",
    severity: "warning" as DiagnosticSeverity,
    message: (detail: string) =>
      `Reaction SMIRKS stoichiometry or formal charge mismatch between reactants and products: ${detail}.`,
  },
  UNKNOWN_INCHI_LAYER: {
    code: 9608,
    rule: "unknown-inchi-layer",
    severity: "warning" as DiagnosticSeverity,
    message: (layerPrefix: string) => `Unrecognized InChI layer prefix '/${layerPrefix}'.`,
  },
} as const;
