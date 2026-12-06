// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/mmcif — UnifiedWorkspace Indexing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseMmcif } from "./parser/mmcif-parser.js";

export const mmcifIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".mmcif")) return true;
    if (
      lower.endsWith(".cif") &&
      text &&
      (text.includes("_atom_site.") || text.includes("_entity.") || text.includes("_chem_comp."))
    ) {
      return true;
    }
    return Boolean(text && text.includes("data_") && text.includes("_atom_site."));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parseMmcif(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);

      const rootName = doc.entryId || ctx.uri.split("/").pop() || "MmcifStructure";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          atomCount: doc.atoms.length,
          entityCount: doc.entities.length,
          chemCompCount: doc.chemComps.length,
          loopCount: doc.loops.length,
        },
        { ruleName: "mmcif_symbol", namePath: rootName },
      );

      for (const block of doc.dataBlocks) {
        ctx.addSymbol(
          `data_${block.id}`,
          "namespace",
          rootId,
          block.range.startOffset,
          block.range.endOffset,
          { id: block.id },
          { ruleName: "mmcif_symbol", namePath: block.id },
        );
      }

      for (const entity of doc.entities) {
        ctx.addSymbol(
          `entity_${entity.id}`,
          "class",
          rootId,
          entity.range.startOffset,
          entity.range.endOffset,
          { type: entity.type, description: entity.description },
          { ruleName: "mmcif_symbol", namePath: `entity_${entity.id}` },
        );
      }

      for (const comp of doc.chemComps) {
        ctx.addSymbol(
          comp.id,
          "struct",
          rootId,
          comp.range.startOffset,
          comp.range.endOffset,
          { name: comp.name, formula: comp.formula },
          { ruleName: "mmcif_symbol", namePath: comp.id },
        );
      }
    } catch {
      // Tolerant indexing
    }
  },
};
