// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/inchi — Cheminformatics Linter for InChI, SMARTS, and Reaction SMIRKS.
 */

import { type DiagnosticItem, InchiErrorCode } from "../errors.js";
import type { InchiDocument, InchiRange, SmartsRecord } from "../types.js";

const VALID_INCHI_LAYER_PREFIXES = new Set(["c", "h", "q", "p", "b", "t", "m", "s", "i", "f", "r", "o"]);

function lintSmartsPattern(
  rec: SmartsRecord,
  diagnostics: DiagnosticItem[],
  rangeOverride?: InchiRange | undefined,
): void {
  const range = rangeOverride ?? rec.range;
  if (rec.unbalancedBrackets || rec.unbalancedParens) {
    const parts: string[] = [];
    if (rec.unbalancedBrackets) parts.push("'[' / ']'");
    if (rec.unbalancedParens) parts.push("'(' / ')'");
    diagnostics.push({
      code: InchiErrorCode.UNBALANCED_BRACKETS.code,
      rule: InchiErrorCode.UNBALANCED_BRACKETS.rule,
      severity: InchiErrorCode.UNBALANCED_BRACKETS.severity,
      message: InchiErrorCode.UNBALANCED_BRACKETS.message(rec.pattern, parts.join(" and ")),
      range,
    });
  }

  if (rec.unclosedRings.length > 0) {
    diagnostics.push({
      code: InchiErrorCode.UNCLOSED_RING.code,
      rule: InchiErrorCode.UNCLOSED_RING.rule,
      severity: InchiErrorCode.UNCLOSED_RING.severity,
      message: InchiErrorCode.UNCLOSED_RING.message(rec.pattern, rec.unclosedRings),
      range,
    });
  }
}

export function lintInchi(doc: InchiDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  for (const rec of doc.inchis) {
    if (rec.prefix !== "InChI=1S" && rec.prefix !== "InChI=1") {
      diagnostics.push({
        code: InchiErrorCode.INVALID_INCHI_PREFIX.code,
        rule: InchiErrorCode.INVALID_INCHI_PREFIX.rule,
        severity: InchiErrorCode.INVALID_INCHI_PREFIX.severity,
        message: InchiErrorCode.INVALID_INCHI_PREFIX.message(rec.prefix),
        range: rec.range,
      });
    }

    if (!rec.hasFormulaSeparator || rec.formula.length === 0) {
      diagnostics.push({
        code: InchiErrorCode.MISSING_FORMULA_LAYER.code,
        rule: InchiErrorCode.MISSING_FORMULA_LAYER.rule,
        severity: InchiErrorCode.MISSING_FORMULA_LAYER.severity,
        message: InchiErrorCode.MISSING_FORMULA_LAYER.message(rec.raw),
        range: rec.range,
      });
    } else if (!rec.formulaValid) {
      diagnostics.push({
        code: InchiErrorCode.INVALID_FORMULA_LAYER.code,
        rule: InchiErrorCode.INVALID_FORMULA_LAYER.rule,
        severity: InchiErrorCode.INVALID_FORMULA_LAYER.severity,
        message: InchiErrorCode.INVALID_FORMULA_LAYER.message(rec.formula),
        range: rec.range,
      });
    }

    for (const layer of rec.layers) {
      if (!VALID_INCHI_LAYER_PREFIXES.has(layer.prefix)) {
        diagnostics.push({
          code: InchiErrorCode.UNKNOWN_INCHI_LAYER.code,
          rule: InchiErrorCode.UNKNOWN_INCHI_LAYER.rule,
          severity: InchiErrorCode.UNKNOWN_INCHI_LAYER.severity,
          message: InchiErrorCode.UNKNOWN_INCHI_LAYER.message(layer.prefix),
          range: rec.range,
        });
      }
    }
  }

  for (const smarts of doc.smarts) {
    lintSmartsPattern(smarts, diagnostics);
  }

  for (const smirks of doc.smirks) {
    if (!smirks.reactantsRaw.trim() || !smirks.productsRaw.trim()) {
      diagnostics.push({
        code: InchiErrorCode.INVALID_SMIRKS_SYNTAX.code,
        rule: InchiErrorCode.INVALID_SMIRKS_SYNTAX.rule,
        severity: InchiErrorCode.INVALID_SMIRKS_SYNTAX.severity,
        message: InchiErrorCode.INVALID_SMIRKS_SYNTAX.message(smirks.raw),
        range: smirks.range,
      });
      continue;
    }

    lintSmartsPattern(smirks.reactants, diagnostics, smirks.range);
    if (smirks.agents) {
      lintSmartsPattern(smirks.agents, diagnostics, smirks.range);
    }
    lintSmartsPattern(smirks.products, diagnostics, smirks.range);

    // Check heavy-atom & charge balance when both sides specify atoms
    if (smirks.reactants.atoms.length > 0 && smirks.products.atoms.length > 0) {
      const mismatches: string[] = [];
      const allElems = new Set([
        ...Object.keys(smirks.reactants.atomCounts),
        ...Object.keys(smirks.products.atomCounts),
      ]);
      for (const elem of allElems) {
        if (elem === "H") continue;
        const rCount = smirks.reactants.atomCounts[elem] ?? 0;
        const pCount = smirks.products.atomCounts[elem] ?? 0;
        if (rCount !== pCount) {
          mismatches.push(`${elem}: ${rCount} -> ${pCount}`);
        }
      }
      if (smirks.reactants.formalCharge !== smirks.products.formalCharge) {
        mismatches.push(`charge: ${smirks.reactants.formalCharge} -> ${smirks.products.formalCharge}`);
      }
      if (mismatches.length > 0) {
        diagnostics.push({
          code: InchiErrorCode.UNBALANCED_REACTION_ATOMS.code,
          rule: InchiErrorCode.UNBALANCED_REACTION_ATOMS.rule,
          severity: InchiErrorCode.UNBALANCED_REACTION_ATOMS.severity,
          message: InchiErrorCode.UNBALANCED_REACTION_ATOMS.message(mismatches.join(", ")),
          range: smirks.range,
        });
      }
    }
  }

  return diagnostics;
}
