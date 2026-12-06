// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/scpi` — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes SCPI and IEEE-488.2 GPIB instrument control sequences (`.scpi`, `.gpib`)
 * into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseScpi } from "./parser/index.js";

export const scpiIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".scpi") || lower.endsWith(".gpib")) {
      return true;
    }
    if (!text) return false;
    return /\*IDN\?|\*RST\b/i.test(text) || /(?:^|[\s;]):(?:MEAS|SOUR|CONF)/i.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseScpi(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.instrumentName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        commandCount: program.commands.length,
        setpointCount: program.setpoints.length,
        measurementCount: program.measurements.length,
      },
      {
        ruleName: "Program",
        namePath: "instrumentName",
      },
    );

    for (const sp of program.setpoints) {
      ctx.addSymbol(
        sp.parameterName,
        "Variable",
        rootId,
        sp.span.startOffset,
        sp.span.endOffset,
        {
          header: sp.header,
          ...(sp.value !== undefined ? { value: sp.value } : {}),
          ...(sp.keywordValue !== undefined ? { keywordValue: sp.keywordValue } : {}),
          ...(sp.unit !== undefined ? { unit: sp.unit } : {}),
          ...(sp.channel !== undefined ? { channel: sp.channel } : {}),
        },
        {
          ruleName: "CommandStmt",
          namePath: sp.parameterName,
          aliases: [sp.header],
        },
      );
    }

    for (const meas of program.measurements) {
      ctx.addSymbol(
        meas.id,
        "Function",
        rootId,
        meas.span.startOffset,
        meas.span.endOffset,
        {
          header: meas.header,
          quantity: meas.quantity,
          ...(meas.channel !== undefined ? { channel: meas.channel } : {}),
        },
        {
          ruleName: "CommandStmt",
          namePath: meas.header,
          aliases: [meas.header],
        },
      );
    }

    for (const cmd of program.commands) {
      if (cmd.kind === "common") {
        ctx.addSymbol(
          cmd.canonicalHeader,
          "Constant",
          rootId,
          cmd.span.startOffset,
          cmd.span.endOffset,
          {
            isQuery: cmd.isQuery,
          },
          {
            ruleName: "CommonCommand",
            namePath: cmd.canonicalHeader,
          },
        );
      }
    }
  },
};
