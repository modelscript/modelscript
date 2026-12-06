// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/mimic — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes MIMIC / MIDAS simulation decks (`.mim`, `.mimic`, `.midas`)
 * into UnifiedWorkspace with content sniffing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseMimic } from "./parser/index.js";

export const mimicIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".mim") || lower.endsWith(".mimic") || lower.endsWith(".midas")) {
      return true;
    }
    if (!text) return false;
    return (
      /\bINT\s*\(/i.test(text) && (/\bCON\s*\(/i.test(text) || /\bPAR\s*\(/i.test(text) || /\bFIN\s*\(/i.test(text))
    );
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseMimic(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.title,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        constants: program.constants.length,
        parameters: program.parameters.length,
        equations: program.equations.length,
        finLimit: program.fin?.limit,
      },
      {
        ruleName: "Program",
        namePath: "title",
      },
    );

    for (const con of program.constants) {
      ctx.addSymbol(
        con.name,
        "Constant",
        rootId,
        con.span.startOffset,
        con.span.endOffset,
        { kind: "CON", value: con.value },
        {
          ruleName: "ConDecl",
          namePath: con.name,
          nameStartOffset: con.nameSpan.startOffset,
          nameEndOffset: con.nameSpan.endOffset,
        },
      );
    }

    for (const par of program.parameters) {
      ctx.addSymbol(
        par.name,
        "Variable",
        rootId,
        par.span.startOffset,
        par.span.endOffset,
        { kind: "PAR", value: par.value },
        {
          ruleName: "ParDecl",
          namePath: par.name,
          nameStartOffset: par.nameSpan.startOffset,
          nameEndOffset: par.nameSpan.endOffset,
        },
      );
    }

    for (const eq of program.equations) {
      const isIntegrator =
        (eq.kind === "block" && eq.opcode === "INT") ||
        (eq.kind === "assignment" && eq.expr.kind === "call" && eq.expr.callee === "INT");
      ctx.addSymbol(
        eq.target,
        isIntegrator ? "Property" : "Variable",
        rootId,
        eq.span.startOffset,
        eq.span.endOffset,
        { kind: isIntegrator ? "INT" : eq.kind === "block" ? eq.opcode : "ASSIGN" },
        {
          ruleName: eq.kind === "assignment" ? "AssignmentStmt" : "BlockStmt",
          namePath: eq.target,
          nameStartOffset: eq.targetSpan.startOffset,
          nameEndOffset: eq.targetSpan.endOffset,
        },
      );
    }
  },
};
