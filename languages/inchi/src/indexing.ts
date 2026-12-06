// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/inchi — UnifiedWorkspace Indexing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { getPreloadedWasmParser } from "@modelscript/dsl/bindings";
import { parseInchiText } from "./parser/inchi-core.js";

export const inchiIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".inchi") || lower.endsWith(".smarts") || lower.endsWith(".smirks")) {
      return true;
    }
    return Boolean(text && (text.includes("InChI=") || text.includes("InChIKey=")));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const preloaded = getPreloadedWasmParser("inchi");
      if (preloaded) {
        const tree = preloaded.parse(ctx.text);
        if (tree && typeof (tree as { delete?: () => void }).delete === "function") {
          (tree as { delete: () => void }).delete();
        }
      }
      const doc = parseInchiText(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);

      const rootName = ctx.uri.split("/").pop() || "InchiDocument";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          inchiCount: doc.inchis.length,
          smartsCount: doc.smarts.length,
          smirksCount: doc.smirks.length,
        },
        { ruleName: "inchi_symbol", namePath: rootName },
      );

      for (let i = 0; i < doc.entries.length; i++) {
        const entry = doc.entries[i]!;
        const symbolName =
          entry.name ??
          (entry.kind === "inchi"
            ? entry.formula || entry.raw
            : entry.kind === "smirks"
              ? `smirks_${i + 1}`
              : `smarts_${i + 1}`);
        ctx.addSymbol(
          symbolName,
          entry.kind === "smirks" ? "function" : "variable",
          rootId,
          entry.range.startOffset,
          entry.range.endOffset,
          {
            kind: entry.kind,
            formalCharge: entry.formalCharge,
            atomCounts: entry.atomCounts,
          },
          { ruleName: "inchi_symbol", namePath: symbolName },
        );
      }
    } catch {
      // Tolerant indexing
    }
  },
};
