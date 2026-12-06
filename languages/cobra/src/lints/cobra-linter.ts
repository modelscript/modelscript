// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cobra — Genome-Scale Metabolic Model Linter.
 */

import { CobraErrorCode, type DiagnosticItem } from "../errors.js";
import type { CobraDocument } from "../types.js";

function extractGenesFromRule(rule: string): string[] {
  const tokens = rule
    .replace(/[()]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && t.toLowerCase() !== "and" && t.toLowerCase() !== "or");
  return Array.from(new Set(tokens));
}

export function lintCobra(doc: CobraDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  if (doc.parseError) {
    diagnostics.push({
      code: CobraErrorCode.INVALID_JSON_SYNTAX.code,
      rule: CobraErrorCode.INVALID_JSON_SYNTAX.rule,
      severity: CobraErrorCode.INVALID_JSON_SYNTAX.severity,
      message: CobraErrorCode.INVALID_JSON_SYNTAX.message(doc.parseError),
      range: doc.parseErrorRange,
    });
    return diagnostics;
  }

  for (const dupMet of doc.duplicateMetaboliteIds) {
    diagnostics.push({
      code: CobraErrorCode.DUPLICATE_METABOLITE_ID.code,
      rule: CobraErrorCode.DUPLICATE_METABOLITE_ID.rule,
      severity: CobraErrorCode.DUPLICATE_METABOLITE_ID.severity,
      message: CobraErrorCode.DUPLICATE_METABOLITE_ID.message(dupMet),
      range: doc.metaboliteMap.get(dupMet)?.range,
    });
  }

  for (const dupRxn of doc.duplicateReactionIds) {
    diagnostics.push({
      code: CobraErrorCode.DUPLICATE_REACTION_ID.code,
      rule: CobraErrorCode.DUPLICATE_REACTION_ID.rule,
      severity: CobraErrorCode.DUPLICATE_REACTION_ID.severity,
      message: CobraErrorCode.DUPLICATE_REACTION_ID.message(dupRxn),
      range: doc.reactionMap.get(dupRxn)?.range,
    });
  }

  const hasCompartmentTable = Object.keys(doc.compartments).length > 0;
  if (hasCompartmentTable) {
    for (const met of doc.metabolites) {
      if (met.compartment && !(met.compartment in doc.compartments)) {
        diagnostics.push({
          code: CobraErrorCode.UNDEFINED_COMPARTMENT.code,
          rule: CobraErrorCode.UNDEFINED_COMPARTMENT.rule,
          severity: CobraErrorCode.UNDEFINED_COMPARTMENT.severity,
          message: CobraErrorCode.UNDEFINED_COMPARTMENT.message(met.id, met.compartment),
          range: met.range,
        });
      }
    }
  }

  const hasGeneTable = doc.genes.length > 0;
  for (const rxn of doc.reactions) {
    if (rxn.lower_bound > rxn.upper_bound) {
      diagnostics.push({
        code: CobraErrorCode.INVERTED_FLUX_BOUNDS.code,
        rule: CobraErrorCode.INVERTED_FLUX_BOUNDS.rule,
        severity: CobraErrorCode.INVERTED_FLUX_BOUNDS.severity,
        message: CobraErrorCode.INVERTED_FLUX_BOUNDS.message(rxn.id, rxn.lower_bound, rxn.upper_bound),
        range: rxn.range,
      });
    }

    for (const metId of Object.keys(rxn.metabolites)) {
      if (!doc.metaboliteMap.has(metId)) {
        diagnostics.push({
          code: CobraErrorCode.UNDEFINED_METABOLITE_REF.code,
          rule: CobraErrorCode.UNDEFINED_METABOLITE_REF.rule,
          severity: CobraErrorCode.UNDEFINED_METABOLITE_REF.severity,
          message: CobraErrorCode.UNDEFINED_METABOLITE_REF.message(rxn.id, metId),
          range: rxn.range,
        });
      }
    }

    if (hasGeneTable && rxn.gene_reaction_rule) {
      for (const geneId of extractGenesFromRule(rxn.gene_reaction_rule)) {
        if (!doc.geneMap.has(geneId)) {
          diagnostics.push({
            code: CobraErrorCode.UNDEFINED_GENE_REF.code,
            rule: CobraErrorCode.UNDEFINED_GENE_REF.rule,
            severity: CobraErrorCode.UNDEFINED_GENE_REF.severity,
            message: CobraErrorCode.UNDEFINED_GENE_REF.message(rxn.id, geneId),
            range: rxn.range,
          });
        }
      }
    }
  }

  if (doc.reactions.length > 0 && !doc.reactions.some((r) => r.objective_coefficient !== 0)) {
    diagnostics.push({
      code: CobraErrorCode.MISSING_OBJECTIVE_REACTION.code,
      rule: CobraErrorCode.MISSING_OBJECTIVE_REACTION.rule,
      severity: CobraErrorCode.MISSING_OBJECTIVE_REACTION.severity,
      message: CobraErrorCode.MISSING_OBJECTIVE_REACTION.message(doc.id),
      range: doc.reactions[0]?.range,
    });
  }

  return diagnostics;
}
