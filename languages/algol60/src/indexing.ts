// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/algol60 — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes ALGOL 60 programs (.alg, .a60, .algol) and sniffed ALGOL 60 source
 * blocks into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseAlgol60 } from "./parser/index.js";
import type { Algol60Declaration } from "./types.js";

function indexDeclarationList(ctx: DslIndexFileContext, decls: Algol60Declaration[], parentId: number): void {
  for (const decl of decls) {
    if (decl.kind === "var") {
      ctx.addSymbol(
        decl.name,
        "Variable",
        parentId,
        decl.span.startOffset,
        decl.span.endOffset,
        {
          kind: decl.varType,
          typeSpecifier: decl.varType,
          own: decl.own,
        },
        {
          ruleName: "TypedDeclaration",
          namePath: decl.name,
        },
      );
    } else if (decl.kind === "array") {
      ctx.addSymbol(
        decl.name,
        "Property",
        parentId,
        decl.span.startOffset,
        decl.span.endOffset,
        {
          kind: "array",
          typeSpecifier: `${decl.elementType} array`,
          dimensions: decl.bounds.length,
          own: decl.own,
        },
        {
          ruleName: "ArrayDeclBody",
          namePath: decl.name,
        },
      );
    } else {
      const procId = ctx.addSymbol(
        decl.name,
        "Function",
        parentId,
        decl.span.startOffset,
        decl.span.endOffset,
        {
          kind: "procedure",
          returnType: decl.returnType ?? "void",
          params: decl.params,
          valueParams: decl.valueParams,
        },
        {
          ruleName: "ProcedureDeclBody",
          namePath: decl.name,
        },
      );

      for (const paramName of decl.params) {
        ctx.addSymbol(
          paramName,
          "Variable",
          procId,
          decl.span.startOffset,
          decl.span.endOffset,
          {
            kind: "parameter",
            typeSpecifier: decl.paramTypes[paramName] ?? "unspecified",
            byValue: decl.valueParams.includes(paramName),
          },
          {
            ruleName: "FormalParamList",
            namePath: `${decl.name}.${paramName}`,
          },
        );
      }

      indexDeclarationList(ctx, decl.declarations, procId);
    }
  }
}

export const algol60Indexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".alg") || lower.endsWith(".a60") || lower.endsWith(".algol")) {
      return true;
    }
    if (!text) return false;
    return /\bbegin\b/.test(text) && /\b(?:real|integer|procedure)\b/.test(text) && text.includes(":=");
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseAlgol60(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.name,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        hasProgramBlock: program.hasProgramBlock,
        procedureCount: program.procedures.length,
        assignmentCount: program.assignments.length,
      },
      {
        ruleName: "Program",
        namePath: program.name,
      },
    );

    indexDeclarationList(ctx, program.declarations, rootId);
  },
};
