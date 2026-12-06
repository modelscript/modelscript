// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pharmml — UnifiedWorkspace Indexing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parsePharmml } from "./parser/pharmml-parser.js";

export const pharmmlIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".pharmml") || lower.endsWith(".pharmml.xml")) return true;
    return Boolean(text && text.includes("<PharmML"));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parsePharmml(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);
      const md = doc.modelDefinition;

      const rootName = md.name || md.id || "PharmmlModel";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          writtenVersion: doc.writtenVersion,
          parameterModels: md.parameterModels.length,
          structuralModels: md.structuralModels.length,
        },
        {
          ruleName: "pharmml_symbol",
          namePath: rootName,
        },
      );

      for (const pm of md.parameterModels) {
        for (const [id, p] of pm.parameters) {
          ctx.addSymbol(
            id,
            p.kind === "population" ? "constant" : "parameter",
            rootId,
            p.range?.startOffset ?? 0,
            p.range?.endOffset ?? 50,
            { kind: p.kind, value: p.value, formula: p.formula },
            { ruleName: "pharmml_symbol", namePath: id },
          );
        }
      }

      for (const sm of md.structuralModels) {
        for (const [id, dv] of sm.derivativeVariables) {
          ctx.addSymbol(
            id,
            "variable",
            rootId,
            dv.range?.startOffset ?? 0,
            dv.range?.endOffset ?? 50,
            { isDerivative: true, formula: dv.formula, initialCondition: dv.initialCondition },
            { ruleName: "pharmml_symbol", namePath: id },
          );
        }
        for (const [id, v] of sm.variables) {
          ctx.addSymbol(
            id,
            "variable",
            rootId,
            v.range?.startOffset ?? 0,
            v.range?.endOffset ?? 50,
            { isDerivative: false, formula: v.formula },
            { ruleName: "pharmml_symbol", namePath: id },
          );
        }
      }
    } catch {
      // Tolerant indexing on malformed XML
    }
  },
};
