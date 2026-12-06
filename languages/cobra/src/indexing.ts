// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cobra — UnifiedWorkspace Indexing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { getPreloadedWasmParser } from "@modelscript/dsl/bindings";
import { parseCobraText } from "./parser/cobra-core.js";

export const cobraIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (
      lower.endsWith(".cobra.json") ||
      lower.endsWith(".escher.json") ||
      lower.endsWith(".cobra") ||
      lower.endsWith(".escher")
    ) {
      return true;
    }
    return Boolean(text && text.includes('"metabolites"') && text.includes('"reactions"'));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const preloaded = getPreloadedWasmParser("cobra");
      if (preloaded) {
        const tree = preloaded.parse(ctx.text);
        if (tree && typeof (tree as { delete?: () => void }).delete === "function") {
          (tree as { delete: () => void }).delete();
        }
      }
      const doc = parseCobraText(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);

      const rootName = doc.id || ctx.uri.split("/").pop() || "CobraModel";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          format: doc.format,
          metaboliteCount: doc.metabolites.length,
          reactionCount: doc.reactions.length,
          geneCount: doc.genes.length,
        },
        { ruleName: "cobra_symbol", namePath: rootName },
      );

      for (const met of doc.metabolites) {
        ctx.addSymbol(
          met.id,
          "variable",
          rootId,
          met.range?.startOffset ?? 0,
          met.range?.endOffset ?? 30,
          { compartment: met.compartment, formula: met.formula, charge: met.charge },
          { ruleName: "cobra_symbol", namePath: met.id },
        );
      }

      for (const rxn of doc.reactions) {
        ctx.addSymbol(
          rxn.id,
          "function",
          rootId,
          rxn.range?.startOffset ?? 0,
          rxn.range?.endOffset ?? 30,
          {
            lower_bound: rxn.lower_bound,
            upper_bound: rxn.upper_bound,
            objective_coefficient: rxn.objective_coefficient,
          },
          { ruleName: "cobra_symbol", namePath: rxn.id },
        );
      }
    } catch {
      // Tolerant indexing
    }
  },
};
