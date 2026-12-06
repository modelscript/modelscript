// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ascend — Declarative UnifiedWorkspace Indexing & Content Sniffing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseAscend } from "./parser/index.js";

export const ascendIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".a4c") || lower.endsWith(".a4l") || lower.endsWith(".asc")) {
      return true;
    }
    if (!text) return false;
    return /\bMODEL\b/i.test(text) && /\bIS_A\b/i.test(text) && /\bEND\b/i.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseAscend(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const primaryModel = program.models[0];
    const rootName = primaryModel?.name ?? ctx.uri.split(/[\\/]/).pop() ?? "ascend_model";
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        modelCount: program.models.length,
        requires: program.requires.map((r) => r.path),
      },
      {
        ruleName: "Program",
        namePath: "name",
      },
    );

    for (const model of program.models) {
      const modelId = ctx.addSymbol(
        model.name,
        "Class",
        rootId,
        model.span.startOffset,
        model.span.endOffset,
        {
          kind: model.kind,
          ...(model.refines ? { refines: model.refines } : {}),
          equationCount: model.equations.length,
        },
        {
          ruleName: model.kind === "ATOM" ? "AtomDef" : "ModelDef",
          namePath: "name",
        },
      );

      for (const decl of model.declarations) {
        for (const varName of decl.names) {
          ctx.addSymbol(
            varName,
            decl.isConstant ? "Constant" : "Variable",
            modelId,
            decl.span.startOffset,
            decl.span.endOffset,
            {
              declKind: decl.kind,
              typeName: decl.typeName,
              fixed: model.fixedVars.has(varName),
            },
            {
              ruleName: decl.kind === "CONSTANT" ? "ConstantStmt" : "DeclStmt",
              namePath: "name",
            },
          );
        }
      }

      for (const eq of model.equations) {
        if (eq.label) {
          ctx.addSymbol(
            eq.label,
            "Property",
            modelId,
            eq.span.startOffset,
            eq.span.endOffset,
            {
              relationOp: eq.relationOp,
              isDifferential: eq.isDifferential,
            },
            {
              ruleName: "EquationStmt",
              namePath: "label",
            },
          );
        }
      }

      for (const method of model.methods) {
        ctx.addSymbol(
          method.name,
          "Method",
          modelId,
          method.span.startOffset,
          method.span.endOffset,
          {
            statementCount: method.statements.length,
          },
          {
            ruleName: "MethodDef",
            namePath: "name",
          },
        );
      }
    }
  },
};
