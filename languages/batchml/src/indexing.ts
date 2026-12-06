// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/batchml — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes ISA-88 / BatchML MasterRecipe documents (.batchml, .b2mml.xml) into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseBatchml } from "./parser/batchml-parser.js";

export const batchmlIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".batchml") || lower.endsWith(".b2mml.xml")) return true;
    return Boolean(text && (text.includes("<MasterRecipe") || text.includes("<BatchInformation")));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parseBatchml(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);

      for (const recipe of doc.recipes) {
        const recipeName = recipe.id || "MasterRecipe";
        const rootId = ctx.addSymbol(
          recipeName,
          "package",
          null,
          recipe.range?.startOffset ?? 0,
          recipe.range?.endOffset ?? ctx.text.length,
          {
            version: recipe.version,
            productName: recipe.productName,
            stepCount: recipe.steps.length,
            transitionCount: recipe.transitions.length,
          },
          {
            ruleName: "batchml_symbol",
            namePath: recipeName,
          },
        );

        for (const step of recipe.steps) {
          if (!step.id) continue;
          ctx.addSymbol(
            step.id,
            "variable",
            rootId,
            step.range?.startOffset ?? 0,
            step.range?.endOffset ?? ctx.text.length,
            {
              recipeElementType: step.recipeElementType,
              equipmentRequirementId: step.equipmentRequirementId,
              durationSeconds: step.durationSeconds,
            },
            { ruleName: "batchml_symbol", namePath: `${recipeName}.${step.id}` },
          );
        }

        for (const er of recipe.equipmentRequirements) {
          if (!er.id) continue;
          ctx.addSymbol(
            er.id,
            "struct",
            rootId,
            er.range?.startOffset ?? 0,
            er.range?.endOffset ?? ctx.text.length,
            {
              unitClass: er.unitClass,
              constraint: er.constraint,
            },
            { ruleName: "batchml_symbol", namePath: `${recipeName}.${er.id}` },
          );
        }
      }
    } catch {
      // Ignore parse failures during background workspace indexing
    }
  },
};
