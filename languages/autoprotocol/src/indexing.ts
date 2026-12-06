// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/autoprotocol — UnifiedWorkspace Indexing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseAutoprotocol } from "./parser/autoprotocol-parser.js";

export const autoprotocolIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".ap.json") || lower.endsWith(".autoprotocol.json")) return true;
    return Boolean(text && text.includes('"refs"') && text.includes('"instructions"'));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parseAutoprotocol(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);

      const rootName = ctx.uri.split("/").pop() || "Autoprotocol";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          refCount: doc.refs.size,
          instructionCount: doc.instructions.length,
        },
        { ruleName: "autoprotocol_symbol", namePath: rootName },
      );

      for (const ref of doc.refs.values()) {
        ctx.addSymbol(
          ref.name,
          "variable",
          rootId,
          ref.range?.startOffset ?? 0,
          ref.range?.endOffset ?? 20,
          { type: ref.type, storeWhere: ref.storeWhere, discard: ref.discard },
          { ruleName: "autoprotocol_symbol", namePath: ref.name },
        );
      }

      for (const inst of doc.instructions) {
        ctx.addSymbol(
          `${inst.index + 1}:${inst.op}`,
          "function",
          rootId,
          inst.range?.startOffset ?? 0,
          inst.range?.endOffset ?? 20,
          { op: inst.op, object: inst.object, containers: inst.referencedContainers },
          { ruleName: "autoprotocol_symbol", namePath: `${inst.index + 1}:${inst.op}` },
        );
      }
    } catch {
      // Tolerant indexing
    }
  },
};
