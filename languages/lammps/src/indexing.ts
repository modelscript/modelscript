// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lammps — UnifiedWorkspace Indexing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseLammps } from "./parser/lammps-parser.js";

export const lammpsIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".lmp") || lower.endsWith(".lammps")) return true;
    if (
      lower.endsWith(".in") &&
      text &&
      (text.includes("pair_style") || text.includes("atom_style") || text.includes("fix "))
    ) {
      return true;
    }
    return Boolean(text && text.includes("pair_style") && text.includes("timestep"));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parseLammps(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);

      const rootName = ctx.uri.split("/").pop() || "LammpsScript";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          units: doc.units,
          atomStyle: doc.atomStyle,
          pairStyle: doc.pairStyle?.style,
          fixCount: doc.fixes.length,
        },
        { ruleName: "lammps_symbol", namePath: rootName },
      );

      for (const v of doc.variables.values()) {
        ctx.addSymbol(
          v.name,
          "variable",
          rootId,
          v.range?.startOffset ?? 0,
          v.range?.endOffset ?? 30,
          { style: v.style, expression: v.expression },
          { ruleName: "lammps_symbol", namePath: v.name },
        );
      }

      for (const f of doc.fixes) {
        ctx.addSymbol(
          f.id,
          "function",
          rootId,
          f.range?.startOffset ?? 0,
          f.range?.endOffset ?? 30,
          { group: f.group, style: f.style, targetTemp: f.targetTemp, targetPress: f.targetPress },
          { ruleName: "lammps_symbol", namePath: f.id },
        );
      }
    } catch {
      // Tolerant indexing
    }
  },
};
