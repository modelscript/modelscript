// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * UnifiedWorkspace Indexing Configuration for `@modelscript/apl`.
 *
 * Indexes `.apl`, `.aplf`, `.dyalog` files and APL glyph-bearing snippets (`[←∇⍴⍳⌈⌊∘⎕]`).
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseApl } from "./parser/index.js";

const APL_GLYPH_SNIFF_RE = /[←∇⍴⍳⌈⌊∘⎕]/;

export const aplIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".apl") || lower.endsWith(".aplf") || lower.endsWith(".dyalog")) {
      return true;
    }
    if (!text) return false;
    return APL_GLYPH_SNIFF_RE.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseApl(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.title,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        tradfns: program.tradfns.size,
        dfns: program.dfns.size,
        variables: program.variables.size,
      },
      {
        ruleName: "Program",
        namePath: "title",
      },
    );

    for (const [name, fn] of program.tradfns) {
      ctx.addSymbol(
        name,
        "Function",
        rootId,
        fn.span.startOffset,
        fn.span.endOffset,
        {
          kind: "tradfn",
          resultVar: fn.resultVar,
          leftArg: fn.leftArg,
          rightArg: fn.rightArg,
        },
        {
          ruleName: "TradfnBlock",
          namePath: name,
        },
      );
    }

    for (const [name, dfn] of program.dfns) {
      ctx.addSymbol(
        name,
        "Function",
        rootId,
        dfn.span.startOffset,
        dfn.span.endOffset,
        {
          kind: "dfn",
          usesAlpha: dfn.usesAlpha,
          usesOmega: dfn.usesOmega,
        },
        {
          ruleName: "AssignStmt",
          namePath: name,
        },
      );
    }

    for (const [name, info] of program.variables) {
      if (program.dfns.has(name)) continue;
      ctx.addSymbol(
        name,
        info.numericValue !== undefined || info.vectorValues !== undefined ? "Constant" : "Variable",
        rootId,
        info.span.startOffset,
        info.span.endOffset,
        {
          valueKind: info.valueKind,
          isVector: info.isVector,
          vectorLength: info.vectorLength,
        },
        {
          ruleName: "AssignStmt",
          namePath: name,
        },
      );
    }
  },
};
