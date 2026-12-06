// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/excellon — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes Excellon NC Drill files (.drl, .xln, .exc) and sniffed M48 drill
 * streams into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseExcellon } from "./parser/index.js";

export const excellonIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".drl") || lower.endsWith(".xln") || lower.endsWith(".exc")) {
      return true;
    }
    if (!text) return false;
    const stripped = text.replace(/^(?:\s*;[^\r\n]*(?:\r?\n|$)|\s+)*/u, "");
    return /^M48\b/.test(stripped) && (text.includes("T0") || /\b(?:INCH|METRIC)\b/.test(text));
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseExcellon(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.name,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        unit: program.unit ?? "INCH",
        zeroSuppression: program.zeroSuppression,
        toolCount: program.tools.size,
        hitCount: program.hits.length,
        slotCount: program.slots.length,
      },
      {
        ruleName: "Program",
        namePath: program.name,
      },
    );

    for (const tool of program.tools.values()) {
      ctx.addSymbol(
        tool.name,
        "Component",
        rootId,
        tool.span.startOffset,
        tool.span.endOffset,
        {
          toolNumber: tool.toolNumber,
          diameter: tool.diameter,
          diameterMm: tool.diameterMm,
        },
        {
          ruleName: "ToolStmt",
          namePath: tool.name,
          aliases: [tool.name, `T${tool.toolNumber}`],
        },
      );
    }
  },
};
