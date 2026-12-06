// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * UnifiedWorkspace Indexing Configuration for `@modelscript/idl`.
 *
 * Indexes `.pro` and `.idl` files as well as IDL snippets containing
 * `PRO ` or `FUNCTION ` headers paired with `END` / `ENDFOR` / `ENDIF`.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseIdl } from "./parser/index.js";

const IDL_HEADER_SNIFF_RE = /\b(?:PRO|FUNCTION)\s+[A-Za-z_]/i;
const IDL_END_SNIFF_RE = /\b(?:END|ENDFOR|ENDIF)\b/i;

export const idlIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".pro") || lower.endsWith(".idl")) {
      return true;
    }
    if (!text) return false;
    return IDL_HEADER_SNIFF_RE.test(text) && IDL_END_SNIFF_RE.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseIdl(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.title,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        routines: program.routineOrder.length,
        variables: program.variables.size,
        arrays: program.arrays.size,
      },
      {
        ruleName: "Program",
        namePath: "title",
      },
    );

    for (const routine of program.routineOrder) {
      ctx.addSymbol(
        routine.name,
        "Function",
        rootId,
        routine.span.startOffset,
        routine.span.endOffset,
        {
          kind: routine.kind,
          params: routine.params,
          keywords: routine.keywords,
        },
        {
          ruleName: routine.kind === "pro" ? "ProDef" : "FunctionDef",
          namePath: routine.name,
        },
      );
    }

    for (const common of program.commons) {
      ctx.addSymbol(
        common.blockName,
        "Namespace",
        rootId,
        common.span.startOffset,
        common.span.endOffset,
        {
          kind: "COMMON",
          variables: common.variables,
        },
        {
          ruleName: "CommonStmt",
          namePath: common.blockName,
        },
      );
    }

    for (const [name, arr] of program.arrays) {
      ctx.addSymbol(
        name,
        "Property",
        rootId,
        arr.span.startOffset,
        arr.span.endOffset,
        {
          constructorName: arr.constructorName,
          elementType: arr.elementType,
          dims: arr.dims,
        },
        {
          ruleName: "AssignStmt",
          namePath: name,
        },
      );
    }

    for (const [name, info] of program.variables) {
      if (program.arrays.has(name)) continue;
      ctx.addSymbol(
        name,
        info.numericValue !== undefined ? "Constant" : "Variable",
        rootId,
        info.span.startOffset,
        info.span.endOffset,
        {
          valueKind: info.valueKind,
          numericValue: info.numericValue,
        },
        {
          ruleName: "AssignStmt",
          namePath: name,
        },
      );
    }
  },
};
