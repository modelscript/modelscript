// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/gasp4` — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes GASP IV continuous/discrete simulation decks (`.gasp`, `.g4`)
 * and content matching `SUBROUTINE STATE` / `DD(` / `SS(` / `SCOND`.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseGasp4 } from "./parser/index.js";

export const gasp4Indexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".gasp") || lower.endsWith(".g4")) {
      return true;
    }
    if (!text) return false;
    // Exclude SLAM II network decks so shared DD(/SS( tokens do not collide
    if (/\bENDNETWORK\b/i.test(text)) {
      return false;
    }
    return (
      /\bSUBROUTINE\s+STATE\b/i.test(text) ||
      /\bSCOND\b/i.test(text) ||
      /\bDD\s*\(/i.test(text) ||
      /\bSS\s*\(/i.test(text)
    );
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseGasp4(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootName = program.title ?? "GASP4_MODEL";
    const rootId = ctx.addSymbol(
      rootName,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        subroutines: program.subroutines.length,
        hasFin: program.hasFin,
      },
      {
        ruleName: "Program",
        namePath: "title",
      },
    );

    for (const sub of program.subroutines) {
      ctx.addSymbol(
        sub.name,
        "Function",
        rootId,
        sub.span.startOffset,
        sub.span.endOffset,
        {
          kind: sub.kind,
          hasEnd: sub.hasEnd,
        },
        {
          ruleName: "SubroutineStmt",
          namePath: "name",
        },
      );
    }

    for (const [name, param] of program.parameters) {
      ctx.addSymbol(
        name,
        "Variable",
        rootId,
        param.span.startOffset,
        param.span.endOffset,
        {
          kind: "PARAM",
          value: param.value,
        },
        {
          ruleName: "ParamItem",
          namePath: "name",
        },
      );
    }

    const seenStates = new Set<string>();
    for (const assign of program.assignments) {
      if (assign.targetKind === "SS" || assign.targetKind === "DD") {
        const canonical = `${assign.targetKind}(${assign.stateIndex ?? 0})`;
        if (seenStates.has(canonical)) continue;
        seenStates.add(canonical);
        ctx.addSymbol(
          canonical,
          assign.targetKind === "SS" ? "Property" : "Variable",
          rootId,
          assign.span.startOffset,
          assign.span.endOffset,
          {
            kind: assign.targetKind,
            index: assign.stateIndex ?? 0,
            subroutine: assign.subroutine ?? "",
          },
          {
            ruleName: "AssignmentStmt",
            namePath: "target",
          },
        );
      }
    }
  },
};
