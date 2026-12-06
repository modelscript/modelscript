// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gromacs — UnifiedWorkspace Indexing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseGromacs } from "./parser/gromacs-parser.js";

export const gromacsIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".mdp") || lower.endsWith(".top") || lower.endsWith(".itp")) return true;
    return Boolean(
      text &&
      ((text.includes("integrator") && text.includes("nsteps")) ||
        text.includes("[ moleculetype ]") ||
        text.includes("[ system ]")),
    );
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parseGromacs(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);

      const rootName = ctx.uri.split("/").pop() || "GromacsInput";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          kind: doc.kind,
          integrator: doc.integrator,
          dt: doc.dt,
          nsteps: doc.nsteps,
          moleculetypes: doc.moleculetypes.length,
          atoms: doc.atoms.length,
        },
        { ruleName: "gromacs_symbol", namePath: rootName },
      );

      for (const param of doc.paramList) {
        ctx.addSymbol(
          param.key,
          "variable",
          rootId,
          param.range.startOffset,
          param.range.endOffset,
          { value: param.rawValue },
          { ruleName: "gromacs_symbol", namePath: param.normalizedKey },
        );
      }

      for (const mol of doc.moleculetypes) {
        ctx.addSymbol(
          mol.name,
          "class",
          rootId,
          mol.range.startOffset,
          mol.range.endOffset,
          { nrexcl: mol.nrexcl },
          { ruleName: "gromacs_symbol", namePath: mol.name },
        );
      }

      if (doc.systemName && doc.systemRange) {
        ctx.addSymbol(
          doc.systemName,
          "module",
          rootId,
          doc.systemRange.startOffset,
          doc.systemRange.endOffset,
          { molecules: doc.molecules.length },
          { ruleName: "gromacs_symbol", namePath: doc.systemName },
        );
      }
    } catch {
      // Tolerant indexing
    }
  },
};
