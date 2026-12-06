// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cobra — Genome-Scale Metabolic Model Diagnostic Definitions.
 */

import type { CobraRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: CobraRange | undefined;
}

export const CobraErrorCode = {
  INVALID_JSON_SYNTAX: {
    code: 9701,
    rule: "invalid-json-syntax",
    severity: "error" as DiagnosticSeverity,
    message: (detail: string) => `Invalid COBRA/Escher JSON syntax: ${detail}.`,
  },
  UNDEFINED_METABOLITE_REF: {
    code: 9702,
    rule: "undefined-metabolite-ref",
    severity: "error" as DiagnosticSeverity,
    message: (reactionId: string, metaboliteId: string) =>
      `Reaction '${reactionId}' references undefined metabolite '${metaboliteId}'.`,
  },
  INVERTED_FLUX_BOUNDS: {
    code: 9703,
    rule: "inverted-flux-bounds",
    severity: "error" as DiagnosticSeverity,
    message: (reactionId: string, lb: number, ub: number) =>
      `Reaction '${reactionId}' has inverted flux bounds: lower_bound (${lb}) > upper_bound (${ub}).`,
  },
  MISSING_OBJECTIVE_REACTION: {
    code: 9704,
    rule: "missing-objective-reaction",
    severity: "warning" as DiagnosticSeverity,
    message: (modelId: string) =>
      `Metabolic model '${modelId}' does not specify any reaction with a non-zero 'objective_coefficient'.`,
  },
  UNDEFINED_COMPARTMENT: {
    code: 9705,
    rule: "undefined-compartment",
    severity: "warning" as DiagnosticSeverity,
    message: (metaboliteId: string, compartmentId: string) =>
      `Metabolite '${metaboliteId}' references undeclared compartment '${compartmentId}'.`,
  },
  UNDEFINED_GENE_REF: {
    code: 9706,
    rule: "undefined-gene-ref",
    severity: "warning" as DiagnosticSeverity,
    message: (reactionId: string, geneId: string) =>
      `Reaction '${reactionId}' gene_reaction_rule references undefined gene '${geneId}'.`,
  },
  DUPLICATE_METABOLITE_ID: {
    code: 9707,
    rule: "duplicate-metabolite-id",
    severity: "error" as DiagnosticSeverity,
    message: (metaboliteId: string) => `Duplicate metabolite identifier '${metaboliteId}'.`,
  },
  DUPLICATE_REACTION_ID: {
    code: 9708,
    rule: "duplicate-reaction-id",
    severity: "error" as DiagnosticSeverity,
    message: (reactionId: string) => `Duplicate reaction identifier '${reactionId}'.`,
  },
} as const;
