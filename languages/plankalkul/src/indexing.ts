// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/plankalkul — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes linearized Plankalkul plans (.pk, .plk, .plankalkul) and sniffed
 * Plankalkul source blocks into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parsePlankalkul } from "./parser/index.js";

export const plankalkulIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".pk") || lower.endsWith(".plk") || lower.endsWith(".plankalkul")) {
      return true;
    }
    if (!text) return false;
    return (/\bP\d+(?:\.\d+)?\b/.test(text) || /\bR\d*\s*\(/.test(text)) && text.includes("=>") && /\bFin\b/.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parsePlankalkul(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.name,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        planCount: program.plans.length,
        assignmentCount: program.assignments.length,
      },
      {
        ruleName: "Program",
        namePath: program.name,
      },
    );

    for (const plan of program.plans) {
      const planSymId = ctx.addSymbol(
        plan.name,
        "Function",
        rootId,
        plan.span.startOffset,
        plan.span.endOffset,
        {
          kind: "plan",
          planId: plan.planId,
          inputs: plan.inputs.map((v) => v.name),
          outputs: plan.outputs.map((v) => v.name),
          hasFin: plan.hasFin,
        },
        {
          ruleName: "PlanDecl",
          namePath: plan.name,
        },
      );

      for (const inp of plan.inputs) {
        ctx.addSymbol(
          inp.name,
          "Variable",
          planSymId,
          inp.span.startOffset,
          inp.span.endOffset,
          {
            kind: "Vorwert",
            role: inp.role,
            typeSpecifier: inp.typeAnnotation?.raw ?? "S1.16",
          },
          {
            ruleName: "TypedVar",
            namePath: `${plan.name}.${inp.name}`,
          },
        );
      }

      for (const out of plan.outputs) {
        ctx.addSymbol(
          out.name,
          "Variable",
          planSymId,
          out.span.startOffset,
          out.span.endOffset,
          {
            kind: "Resultatwert",
            role: out.role,
            typeSpecifier: out.typeAnnotation?.raw ?? "S1.16",
          },
          {
            ruleName: "TypedVar",
            namePath: `${plan.name}.${out.name}`,
          },
        );
      }

      for (const loc of plan.locals) {
        ctx.addSymbol(
          loc.name,
          "Variable",
          planSymId,
          loc.span.startOffset,
          loc.span.endOffset,
          {
            kind: "Zwischenwert",
            role: loc.role,
            typeSpecifier: loc.typeAnnotation?.raw ?? "S1.16",
          },
          {
            ruleName: "AssignStmt",
            namePath: `${plan.name}.${loc.name}`,
          },
        );
      }
    }
  },
};
