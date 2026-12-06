// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/spice-kernels — UnifiedWorkspace Indexing.
 *
 * Indexes NASA JPL SPICE Text Kernels (.tf, .tpc, .tls, .tm, .ti, .tsc)
 * and content matching `KPL/...` + `\begindata`.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseSpiceKernels } from "./parser/index.js";

const SPICE_EXTENSIONS = [".tf", ".tpc", ".tls", ".tm", ".ti", ".tsc"] as const;

export const spiceKernelsIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    for (const ext of SPICE_EXTENSIONS) {
      if (lower.endsWith(ext)) {
        return true;
      }
    }
    if (!text) return false;
    const trimmed = text.trimStart();
    return trimmed.startsWith("KPL/") && text.includes("\\begindata");
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseSpiceKernels(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.title,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        kernelKind: program.kernelKind,
        header: program.header ?? "unknown",
        variableCount: program.variables.size,
      },
      {
        ruleName: "Program",
        namePath: program.title,
      },
    );

    for (const variable of program.variables.values()) {
      const symbolKind = variable.dataType === "number" ? "Constant" : "Variable";
      ctx.addSymbol(
        variable.key,
        symbolKind,
        rootId,
        variable.span.startOffset,
        variable.span.endOffset,
        {
          dataType: variable.dataType,
          isVector: variable.isVector,
          valueCount: variable.values.length,
        },
        {
          ruleName: "Assignment",
          namePath: `${program.title}.${variable.key}`,
        },
      );
    }
  },
};
