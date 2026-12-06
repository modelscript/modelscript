// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/hpgl — Declarative UnifiedWorkspace Indexing.
 *
 * Indexes HP-GL / HP-GL/2 plotter streams (.hpgl, .plt, .hpg) and sniffed
 * plotter command streams into UnifiedWorkspace.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseHpgl } from "./parser/index.js";

export const hpglIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".hpgl") || lower.endsWith(".plt") || lower.endsWith(".hpg")) {
      return true;
    }
    if (!text) return false;
    const trimmed = text.trimStart();
    if (/^IN\s*;/i.test(trimmed)) {
      return true;
    }
    return /^(?:SP|PU|PD|PA)(?:\s*[+-]?\d|\s*;)/i.test(trimmed);
  },

  indexFile(ctx: DslIndexFileContext): void {
    const program = parseHpgl(ctx.text, ctx.uri);
    ctx.setParsedModel(program);

    const rootId = ctx.addSymbol(
      program.name,
      "Package",
      null,
      0,
      ctx.text.length,
      {
        commandCount: program.stats.commandCount,
        penUpDistance: program.stats.penUpDistance,
        penDownDistance: program.stats.penDownDistance,
        totalTravelDistance: program.stats.totalTravelDistance,
        bounds: program.stats.bounds,
      },
      {
        ruleName: "Program",
        namePath: program.name,
      },
    );

    if (program.inputWindow) {
      ctx.addSymbol(
        "input_window",
        "Constant",
        rootId,
        program.inputWindow.span.startOffset,
        program.inputWindow.span.endOffset,
        {
          kind: "IP",
          p1x: program.inputWindow.p1x,
          p1y: program.inputWindow.p1y,
          p2x: program.inputWindow.p2x,
          p2y: program.inputWindow.p2y,
        },
        {
          ruleName: "CommandStmt",
          namePath: `${program.name}.IP`,
        },
      );
    }

    if (program.scaling) {
      ctx.addSymbol(
        "scaling_window",
        "Constant",
        rootId,
        program.scaling.span.startOffset,
        program.scaling.span.endOffset,
        {
          kind: "SC",
          xmin: program.scaling.xmin,
          xmax: program.scaling.xmax,
          ymin: program.scaling.ymin,
          ymax: program.scaling.ymax,
        },
        {
          ruleName: "CommandStmt",
          namePath: `${program.name}.SC`,
        },
      );
    }

    if (program.velocity !== undefined) {
      const vsCmd = program.commands.find((c) => c.mnemonic === "VS");
      if (vsCmd) {
        ctx.addSymbol(
          "pen_velocity",
          "Variable",
          rootId,
          vsCmd.span.startOffset,
          vsCmd.span.endOffset,
          { kind: "VS", velocity: program.velocity },
          { ruleName: "CommandStmt", namePath: `${program.name}.VS` },
        );
      }
    }

    const indexedPens = new Set<number>();
    let labelIdx = 0;
    for (const cmd of program.commands) {
      if (cmd.mnemonic === "SP") {
        const pen = cmd.args[0] ?? 0;
        if (pen > 0 && !indexedPens.has(pen)) {
          indexedPens.add(pen);
          ctx.addSymbol(
            `pen_${pen}`,
            "Property",
            rootId,
            cmd.span.startOffset,
            cmd.span.endOffset,
            { kind: "SP", pen },
            { ruleName: "CommandStmt", namePath: `${program.name}.pen_${pen}` },
          );
        }
      } else if (cmd.mnemonic === "LB" && cmd.labelText !== undefined) {
        labelIdx++;
        ctx.addSymbol(
          cmd.labelText.trim() || `label_${labelIdx}`,
          "Field",
          rootId,
          cmd.span.startOffset,
          cmd.span.endOffset,
          { kind: "LB", text: cmd.labelText },
          { ruleName: "LabelStmt", namePath: `${program.name}.label_${labelIdx}` },
        );
      } else if (cmd.mnemonic === "CI" || cmd.mnemonic === "AA" || cmd.mnemonic === "AR") {
        ctx.addSymbol(
          `${cmd.mnemonic}(${cmd.args.join(",")})`,
          "Function",
          rootId,
          cmd.span.startOffset,
          cmd.span.endOffset,
          { kind: cmd.mnemonic, args: cmd.args },
          { ruleName: "CommandStmt", namePath: `${program.name}.${cmd.mnemonic}` },
        );
      }
    }
  },
};
