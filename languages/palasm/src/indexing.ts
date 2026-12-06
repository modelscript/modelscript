// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * UnifiedWorkspace indexing configuration for `@modelscript/palasm`.
 *
 * Indexes PALASM, ABEL, and CUPL source files (`.pal`, `.abl`, `.pld`, `.cupl`,
 * or documents containing `CHIP`/`MODULE` and `EQUATIONS`).
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parsePalasm } from "./parser/index.js";

export const palasmIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".pal") || lower.endsWith(".abl") || lower.endsWith(".pld") || lower.endsWith(".cupl")) {
      return true;
    }
    if (!text) return false;
    return /\b(?:CHIP|MODULE)\b/i.test(text) && /\bEQUATIONS\b/i.test(text);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parsePalasm(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.moduleName,
      "Module",
      null,
      program.span.startOffset,
      program.span.endOffset,
      {
        dialect: program.dialect,
        device: program.device,
        title: program.title,
      },
      {
        ruleName: "Program",
        namePath: program.moduleName,
      },
    );

    for (const pin of program.pins) {
      ctx.addSymbol(
        pin.name,
        pin.direction === "output" ? "Port" : "Variable",
        rootId,
        pin.span.startOffset,
        pin.span.endOffset,
        {
          direction: pin.direction,
          pinNumber: pin.pinNumber,
          activeLow: pin.activeLow,
          mode: pin.mode,
        },
        {
          ruleName: "PinDecl",
          namePath: `${program.moduleName}.${pin.name}`,
        },
      );
    }

    for (const eq of program.equations) {
      ctx.addSymbol(
        eq.target,
        "Property",
        rootId,
        eq.span.startOffset,
        eq.span.endOffset,
        {
          registered: eq.registered,
          targetInverted: eq.targetInverted,
        },
        {
          ruleName: "EquationStmt",
          namePath: `${program.moduleName}.${eq.target}`,
        },
      );
    }

    for (const sm of program.stateMachines) {
      ctx.addSymbol(
        sm.stateVar,
        "Class",
        rootId,
        sm.span.startOffset,
        sm.span.endOffset,
        {
          states: sm.states,
          transitions: sm.transitions.length,
        },
        {
          ruleName: "StateDiagramStmt",
          namePath: `${program.moduleName}.${sm.stateVar}`,
        },
      );
    }
  },
};
