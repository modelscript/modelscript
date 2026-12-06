// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kappa — UnifiedWorkspace Indexing.
 */

import type { DslIndexFileContext, LanguageIndexingConfig } from "@modelscript/dsl";
import { parseKappa } from "./parser/kappa-parser.js";

export const kappaIndexing: LanguageIndexingConfig = {
  canIndex(uri: string, text: string): boolean {
    const lower = uri.toLowerCase();
    if (lower.endsWith(".ka")) return true;
    return Boolean(text && (text.includes("%agent:") || text.includes("%init:") || text.includes("%obs:")));
  },

  indexFile(ctx: DslIndexFileContext): void {
    try {
      const doc = parseKappa(ctx.text, ctx.uri);
      ctx.setParsedModel(doc);

      const rootName = ctx.uri.split("/").pop() || "KappaModel";
      const rootId = ctx.addSymbol(
        rootName,
        "package",
        null,
        0,
        ctx.text.length,
        {
          agentCount: doc.agents.size,
          ruleCount: doc.rules.length,
          observableCount: doc.observables.length,
        },
        { ruleName: "kappa_symbol", namePath: rootName },
      );

      for (const agent of doc.agents.values()) {
        ctx.addSymbol(
          agent.name,
          "class",
          rootId,
          agent.range?.startOffset ?? 0,
          agent.range?.endOffset ?? 20,
          { sites: agent.sites.map((s) => s.name) },
          { ruleName: "kappa_symbol", namePath: agent.name },
        );
      }

      for (const v of doc.vars.values()) {
        ctx.addSymbol(
          v.name,
          "variable",
          rootId,
          v.range?.startOffset ?? 0,
          v.range?.endOffset ?? 20,
          { expr: v.expr, numericValue: v.numericValue },
          { ruleName: "kappa_symbol", namePath: v.name },
        );
      }

      for (const obs of doc.observables) {
        ctx.addSymbol(
          obs.name,
          "property",
          rootId,
          obs.range?.startOffset ?? 0,
          obs.range?.endOffset ?? 20,
          { expr: obs.expr },
          { ruleName: "kappa_symbol", namePath: obs.name },
        );
      }

      for (let i = 0; i < doc.rules.length; i++) {
        const r = doc.rules[i]!;
        const rName = r.name ?? `rule_${i + 1}`;
        ctx.addSymbol(
          rName,
          "function",
          rootId,
          r.range?.startOffset ?? 0,
          r.range?.endOffset ?? 20,
          { reversible: r.reversible, forwardRateExpr: r.forwardRateExpr },
          { ruleName: "kappa_symbol", namePath: rName },
        );
      }
    } catch {
      // Tolerant indexing
    }
  },
};
