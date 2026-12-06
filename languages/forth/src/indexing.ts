// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/forth` — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes Forth source files (`.fth`, `.4th`, `.forth`, `.fs`), using content
 * sniffing on `.fs` to avoid colliding with F# sources.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseForth } from "./parser/index.js";

function basenameFromUri(uri: string): string {
  const idx = Math.max(uri.lastIndexOf("/"), uri.lastIndexOf("\\"));
  return idx >= 0 ? uri.slice(idx + 1) : uri;
}

export const forthIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".fth") || lower.endsWith(".4th") || lower.endsWith(".forth")) {
      return true;
    }
    if (lower.endsWith(".fs")) {
      if (!text) return false;
      return (
        /(?:^|\s):\s+\S/.test(text) ||
        /\b2?VARIABLE\b/i.test(text) ||
        /\bCONSTANT\b/i.test(text) ||
        /(?:^|\r?\n)\\[ \t]/.test(text)
      );
    }
    if (!text) return false;
    return /:\s+\S+[\s\S]*?;/.test(text) && /\b(?:VARIABLE|CONSTANT|DUP|SWAP|OVER|DROP)\b/i.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseForth(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootName = basenameFromUri(ctx.uri) || "forth";
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        constantCount: program.constants.length,
        variableCount: program.variables.length,
        wordCount: program.words.length,
      },
      {
        ruleName: "Program",
        namePath: rootName,
      },
    );

    for (const c of program.constants) {
      ctx.addSymbol(
        c.name,
        "Constant",
        rootId,
        c.span.startOffset,
        c.span.endOffset,
        {
          kind: "CONSTANT",
          value: c.value,
        },
        {
          ruleName: "ConstantDecl",
          namePath: c.name,
          nameStartOffset: c.nameSpan.startOffset,
          nameEndOffset: c.nameSpan.endOffset,
        },
      );
    }

    for (const v of program.variables) {
      ctx.addSymbol(
        v.name,
        "Variable",
        rootId,
        v.span.startOffset,
        v.span.endOffset,
        {
          kind: v.kind.toUpperCase(),
          cells: v.cells,
        },
        {
          ruleName: v.kind === "2variable" ? "TwoVariableDecl" : "VariableDecl",
          namePath: v.name,
          nameStartOffset: v.nameSpan.startOffset,
          nameEndOffset: v.nameSpan.endOffset,
        },
      );
    }

    for (const w of program.words) {
      ctx.addSymbol(
        w.name,
        "Function",
        rootId,
        w.span.startOffset,
        w.span.endOffset,
        {
          kind: "WORD",
          ...(w.stackEffect !== undefined ? { stackEffect: w.stackEffect } : {}),
          inputs: w.inputs,
          outputs: w.outputs,
        },
        {
          ruleName: "WordDefinition",
          namePath: w.name,
          nameStartOffset: w.nameSpan.startOffset,
          nameEndOffset: w.nameSpan.endOffset,
        },
      );
    }
  },
};
