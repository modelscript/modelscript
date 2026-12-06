// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/physicell — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes PhysiCell / MultiCellDS XML simulation configurations into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parsePhysicell } from "./parser/physicell-parser.js";

export const physicellIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".physicell.xml") || lower.endsWith(".multicellds.xml")) return true;
    return Boolean(text && (text.includes("<PhysiCell_settings") || text.includes("<MultiCellDS")));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parsePhysicell(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);

      const rootName = doc.rootTagName || "PhysiCell_settings";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          substrateCount: doc.substrates.length,
          cellDefinitionCount: doc.cellDefinitions.length,
          maxTime: doc.overall?.maxTime,
        },
        {
          ruleName: "physicell_symbol",
          namePath: rootName,
        },
      );

      for (const sub of doc.substrates) {
        ctx.addSymbol(
          sub.name,
          "variable",
          rootId,
          sub.range?.startOffset ?? 0,
          sub.range?.endOffset ?? ctx.text.length,
          {
            id: sub.id,
            units: sub.units,
            diffusionCoefficient: sub.diffusionCoefficient,
            decayRate: sub.decayRate,
          },
          {
            ruleName: "physicell_symbol",
            namePath: sub.name,
          },
        );
      }

      for (const cell of doc.cellDefinitions) {
        const cellId = ctx.addSymbol(
          cell.name,
          "struct",
          rootId,
          cell.range?.startOffset ?? 0,
          cell.range?.endOffset ?? ctx.text.length,
          {
            id: cell.id,
            parentType: cell.parentType,
            deathModels: cell.deathModels.length,
          },
          {
            ruleName: "physicell_symbol",
            namePath: cell.name,
          },
        );

        for (const dm of cell.deathModels) {
          ctx.addSymbol(
            dm.name,
            "constant",
            cellId,
            dm.range?.startOffset ?? cell.range?.startOffset ?? 0,
            dm.range?.endOffset ?? cell.range?.endOffset ?? ctx.text.length,
            { deathRate: dm.deathRate, code: dm.code },
            { ruleName: "physicell_symbol", namePath: `${cell.name}.${dm.name}` },
          );
        }
      }
    } catch {
      // Ignore parse failures during background workspace indexing
    }
  },
};
