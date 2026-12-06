// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/simula67` — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes SIMULA 67 object-oriented and discrete-event simulation programs
 * (`.sim67`, `.sim`) into `UnifiedWorkspace` with strict content sniffing for `.sim`.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseSimula67 } from "./parser/index.js";

const SIMULA67_SNIFF_RE = /\b(CLASS|PROCESS|SIMULATION|HOLD|ACTIVATE|PASSIVATE|INSPECT)\b/i;

export const simula67Indexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".sim67")) {
      return true;
    }
    if (!text) {
      return false;
    }
    return SIMULA67_SNIFF_RE.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseSimula67(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.name,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        isSimulationBlock: program.isSimulationBlock,
        classCount: program.classes.length,
        declarationCount: program.declarations.length,
        holdCount: program.holdStatements.length,
      },
      {
        ruleName: "Program",
        namePath: "name",
      },
    );

    for (const decl of program.declarations) {
      ctx.addSymbol(
        decl.name,
        "Variable",
        rootId,
        decl.span.startOffset,
        decl.span.endOffset,
        {
          varType: decl.varType,
          refTarget: decl.refTarget,
          scope: decl.scope,
        },
        {
          ruleName: "VarDecl",
          namePath: "name",
        },
      );
    }

    for (const proc of program.procedures) {
      ctx.addSymbol(
        proc.name,
        "Function",
        rootId,
        proc.span.startOffset,
        proc.span.endOffset,
        {
          returnType: proc.returnType,
          params: proc.params.map((p) => p.name),
        },
        {
          ruleName: "ProcedureDecl",
          namePath: "name",
        },
      );
    }

    for (const cls of program.classes) {
      const classId = ctx.addSymbol(
        cls.name,
        "Class",
        rootId,
        cls.span.startOffset,
        cls.span.endOffset,
        {
          isProcess: cls.isProcess,
          superClass: cls.superClass,
          params: cls.params.map((p) => p.name),
        },
        {
          ruleName: "ClassDecl",
          namePath: "name",
          ...(cls.superClass ? { inherits: [cls.superClass] } : {}),
        },
      );

      for (const member of cls.declarations) {
        ctx.addSymbol(
          member.name,
          "Variable",
          classId,
          member.span.startOffset,
          member.span.endOffset,
          {
            varType: member.varType,
            refTarget: member.refTarget,
            scope: cls.name,
          },
          {
            ruleName: "VarDecl",
            namePath: `${cls.name}.${member.name}`,
          },
        );
      }

      for (const method of cls.procedures) {
        ctx.addSymbol(
          method.name,
          "Function",
          classId,
          method.span.startOffset,
          method.span.endOffset,
          {
            returnType: method.returnType,
            params: method.params.map((p) => p.name),
          },
          {
            ruleName: "ProcedureDecl",
            namePath: `${cls.name}.${method.name}`,
          },
        );
      }
    }
  },
};
