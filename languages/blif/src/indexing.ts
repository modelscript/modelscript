// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * `@modelscript/blif` — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes Berkeley BLIF (`.blif`, `.mv`) gate-level and FSM synthesis netlists
 * into `UnifiedWorkspace`.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseBlif } from "./parser/index.js";

export const blifIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".blif") || lower.endsWith(".mv")) {
      return true;
    }
    if (!text) return false;
    const hasModel = /^\s*\.model\b/im.test(text);
    const hasSection = /^\s*\.(?:inputs|outputs|names)\b/im.test(text);
    return hasModel && hasSection;
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseBlif(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    for (const model of program.models) {
      const modelId = ctx.addSymbol(
        model.name,
        "Module",
        null,
        model.span.startOffset,
        model.endSpan?.endOffset ?? ctx.text.length,
        {
          inputs: model.inputs.length,
          outputs: model.outputs.length,
          clocks: model.clocks.length,
          gates: model.names.length,
          latches: model.latches.length,
          subckts: model.subckts.length,
        },
        {
          ruleName: "ModelStmt",
          namePath: model.name,
        },
      );

      for (const sig of model.inputs) {
        ctx.addSymbol(
          sig.name,
          "Property",
          modelId,
          sig.span.startOffset,
          sig.span.endOffset,
          { direction: "input" },
          { ruleName: "InputsStmt", namePath: `${model.name}.${sig.name}` },
        );
      }

      for (const sig of model.outputs) {
        ctx.addSymbol(
          sig.name,
          "Property",
          modelId,
          sig.span.startOffset,
          sig.span.endOffset,
          { direction: "output" },
          { ruleName: "OutputsStmt", namePath: `${model.name}.${sig.name}` },
        );
      }

      for (const clk of model.clocks) {
        ctx.addSymbol(
          clk.name,
          "Property",
          modelId,
          clk.span.startOffset,
          clk.span.endOffset,
          { direction: "clock" },
          { ruleName: "ClockStmt", namePath: `${model.name}.${clk.name}` },
        );
      }

      for (const gate of model.names) {
        ctx.addSymbol(
          gate.output,
          "Function",
          modelId,
          gate.span.startOffset,
          gate.span.endOffset,
          { inputs: gate.inputs, cubeCount: gate.cubes.length },
          { ruleName: "NamesStmt", namePath: `${model.name}.${gate.output}` },
        );
      }

      for (const latch of model.latches) {
        ctx.addSymbol(
          latch.output,
          "Variable",
          modelId,
          latch.span.startOffset,
          latch.span.endOffset,
          {
            role: "latch",
            input: latch.input,
            ...(latch.latchType !== undefined ? { latchType: latch.latchType } : {}),
            ...(latch.control !== undefined ? { control: latch.control } : {}),
            ...(latch.initValue !== undefined ? { initValue: latch.initValue } : {}),
          },
          { ruleName: "LatchStmt", namePath: `${model.name}.${latch.output}` },
        );
      }

      for (const sub of model.subckts) {
        ctx.addSymbol(
          sub.modelName,
          "Class",
          modelId,
          sub.span.startOffset,
          sub.span.endOffset,
          { bindingCount: sub.bindings.length },
          { ruleName: "SubcktStmt", namePath: `${model.name}.${sub.modelName}` },
        );
      }
    }
  },
};
