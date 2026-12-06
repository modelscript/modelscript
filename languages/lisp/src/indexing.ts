// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lisp — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes LISP 1.5 and Macsyma source files (`.lsp`, `.lisp`, `.mac`, `.max`)
 * and sniffed symbolic/CAS snippets into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseLisp } from "./parser/index.js";

export const lispIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".lsp") || lower.endsWith(".lisp") || lower.endsWith(".mac") || lower.endsWith(".max")) {
      return true;
    }
    if (!text) return false;
    return /\(\s*(?:DEFUN|SETQ)\b/i.test(text) || /\b(?:diff|integrate)\s*\(/i.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseLisp(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.name,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        dialect: program.dialect,
        functionCount: program.functions.length,
        assignmentCount: program.assignments.length,
        equationCount: program.equations.length,
      },
      {
        ruleName: "Program",
        namePath: program.name,
      },
    );

    for (const fn of program.functions) {
      const fnId = ctx.addSymbol(
        fn.name,
        "Function",
        rootId,
        fn.span.startOffset,
        fn.span.endOffset,
        {
          kind: "defun",
          dialect: fn.dialect,
          params: fn.params,
        },
        {
          ruleName: "DefunForm",
          namePath: fn.name,
        },
      );

      for (const paramName of fn.params) {
        ctx.addSymbol(
          paramName,
          "Variable",
          fnId,
          fn.span.startOffset,
          fn.span.endOffset,
          {
            kind: "parameter",
            parentFunction: fn.name,
          },
          {
            ruleName: "ParamList",
            namePath: `${fn.name}.${paramName}`,
          },
        );
      }
    }

    for (const assign of program.assignments) {
      ctx.addSymbol(
        assign.target,
        "Variable",
        rootId,
        assign.span.startOffset,
        assign.span.endOffset,
        {
          kind: assign.dialect === "lisp" ? "SETQ" : "bind",
          dialect: assign.dialect,
          value: assign.rawValue,
        },
        {
          ruleName: "SetqForm",
          namePath: assign.target,
        },
      );
    }

    for (const eq of program.equations) {
      if (eq.name) {
        ctx.addSymbol(
          eq.name,
          "Property",
          rootId,
          eq.span.startOffset,
          eq.span.endOffset,
          {
            kind: "equation",
            rawText: eq.rawText,
          },
          {
            ruleName: "MacsymaTopItem",
            namePath: `${eq.name}.equation`,
          },
        );
      }
    }
  },
};
