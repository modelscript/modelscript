// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/physicell — Pre-flight PhysiCell / MultiCellDS Diagnostic Definitions.
 */

import type { PhysiCellRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: PhysiCellRange | undefined;
}

export const PhysiCellErrorCode = {
  MISSING_PHYSICELL_ROOT: {
    code: 9701,
    rule: "missing-physicell-root",
    severity: "error" as DiagnosticSeverity,
    message: () => `PhysiCell document is missing required <PhysiCell_settings> or <MultiCellDS> root element.`,
  },
  NEGATIVE_DIFFUSION_COEFFICIENT: {
    code: 9702,
    rule: "negative-diffusion-coefficient",
    severity: "error" as DiagnosticSeverity,
    message: (substrateName: string, value: number) =>
      `Substrate '${substrateName}' specifies negative diffusion coefficient (${value}).`,
  },
  NEGATIVE_DECAY_RATE: {
    code: 9703,
    rule: "negative-decay-rate",
    severity: "error" as DiagnosticSeverity,
    message: (substrateName: string, value: number) =>
      `Substrate '${substrateName}' specifies negative decay rate (${value}).`,
  },
  INVALID_DOMAIN_BOUNDS: {
    code: 9704,
    rule: "invalid-domain-bounds",
    severity: "error" as DiagnosticSeverity,
    message: (axis: string, minVal: number, maxVal: number) =>
      `Domain axis '${axis}' has invalid bounds (${axis}_min=${minVal} >= ${axis}_max=${maxVal}).`,
  },
  NON_POSITIVE_DT: {
    code: 9705,
    rule: "non-positive-dt",
    severity: "error" as DiagnosticSeverity,
    message: (dtName: string, value: number) =>
      `Overall time step '${dtName}' specifies non-positive value (${value}).`,
  },
  NEGATIVE_CELL_RATE: {
    code: 9706,
    rule: "negative-cell-rate",
    severity: "error" as DiagnosticSeverity,
    message: (cellName: string, rateKind: string, value: number) =>
      `Cell definition '${cellName}' specifies negative ${rateKind} rate (${value}).`,
  },
  DUPLICATE_SUBSTRATE_ID: {
    code: 9707,
    rule: "duplicate-substrate-id",
    severity: "error" as DiagnosticSeverity,
    message: (substrateName: string) => `Duplicate substrate '${substrateName}' declared in <microenvironment_setup>.`,
  },
  UNDEFINED_SECRETION_SUBSTRATE: {
    code: 9708,
    rule: "undefined-secretion-substrate",
    severity: "warning" as DiagnosticSeverity,
    message: (cellName: string, substrateName: string) =>
      `Cell definition '${cellName}' references undeclared substrate '${substrateName}'.`,
  },
} as const;
