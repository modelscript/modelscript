// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kappa — Pre-flight Site-Graph & Kinetic Linter.
 */

import { type DiagnosticItem, KappaErrorCode } from "../errors.js";
import type { KappaDocument, KappaMixturePattern, KappaRange } from "../types.js";

function lintMixture(
  doc: KappaDocument,
  mixture: KappaMixturePattern,
  context: string,
  range: KappaRange | undefined,
  diagnostics: DiagnosticItem[],
): void {
  const bondCounts = new Map<string, number>();

  for (const agent of mixture.agents) {
    const decl = doc.agents.get(agent.name);
    if (!decl) {
      diagnostics.push({
        code: KappaErrorCode.UNDECLARED_AGENT.code,
        rule: KappaErrorCode.UNDECLARED_AGENT.rule,
        severity: KappaErrorCode.UNDECLARED_AGENT.severity,
        message: KappaErrorCode.UNDECLARED_AGENT.message(agent.name, context),
        range,
      });
    }

    for (const site of agent.sites) {
      if (site.bondState === "bond_id" && site.bondId !== undefined) {
        bondCounts.set(site.bondId, (bondCounts.get(site.bondId) ?? 0) + 1);
      }

      if (decl) {
        const siteDecl = decl.sites.find((s) => s.name === site.name);
        if (!siteDecl) {
          diagnostics.push({
            code: KappaErrorCode.UNDECLARED_SITE.code,
            rule: KappaErrorCode.UNDECLARED_SITE.rule,
            severity: KappaErrorCode.UNDECLARED_SITE.severity,
            message: KappaErrorCode.UNDECLARED_SITE.message(site.name, agent.name, context),
            range,
          });
        } else if (
          site.internalState !== undefined &&
          siteDecl.states.length > 0 &&
          !siteDecl.states.includes(site.internalState)
        ) {
          diagnostics.push({
            code: KappaErrorCode.INVALID_INTERNAL_STATE.code,
            rule: KappaErrorCode.INVALID_INTERNAL_STATE.rule,
            severity: KappaErrorCode.INVALID_INTERNAL_STATE.severity,
            message: KappaErrorCode.INVALID_INTERNAL_STATE.message(site.internalState, agent.name, site.name),
            range,
          });
        }
      }
    }
  }

  for (const [bondId, count] of bondCounts) {
    if (count !== 2) {
      diagnostics.push({
        code: KappaErrorCode.DANGLING_BOND_INDEX.code,
        rule: KappaErrorCode.DANGLING_BOND_INDEX.rule,
        severity: KappaErrorCode.DANGLING_BOND_INDEX.severity,
        message: KappaErrorCode.DANGLING_BOND_INDEX.message(bondId, context, count),
        range,
      });
    }
  }
}

export function lintKappa(doc: KappaDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  if (doc.agents.size === 0 && doc.rules.length === 0) {
    diagnostics.push({
      code: KappaErrorCode.EMPTY_KAPPA_MODEL.code,
      rule: KappaErrorCode.EMPTY_KAPPA_MODEL.rule,
      severity: KappaErrorCode.EMPTY_KAPPA_MODEL.severity,
      message: KappaErrorCode.EMPTY_KAPPA_MODEL.message(),
    });
    return diagnostics;
  }

  for (const dup of doc.duplicateAgents) {
    diagnostics.push({
      code: KappaErrorCode.DUPLICATE_AGENT_DECL.code,
      rule: KappaErrorCode.DUPLICATE_AGENT_DECL.rule,
      severity: KappaErrorCode.DUPLICATE_AGENT_DECL.severity,
      message: KappaErrorCode.DUPLICATE_AGENT_DECL.message(dup.name),
      range: dup.range,
    });
  }

  for (let i = 0; i < doc.inits.length; i++) {
    const init = doc.inits[i]!;
    if (init.count !== undefined && init.count < 0) {
      diagnostics.push({
        code: KappaErrorCode.NEGATIVE_INIT_COUNT.code,
        rule: KappaErrorCode.NEGATIVE_INIT_COUNT.rule,
        severity: KappaErrorCode.NEGATIVE_INIT_COUNT.severity,
        message: KappaErrorCode.NEGATIVE_INIT_COUNT.message(init.count),
        range: init.range,
      });
    }
    lintMixture(doc, init.mixture, `%init #${i + 1}`, init.range, diagnostics);
  }

  for (const obs of doc.observables) {
    if (obs.mixture) {
      lintMixture(doc, obs.mixture, `observable '${obs.name}'`, obs.range, diagnostics);
    }
  }

  for (let i = 0; i < doc.rules.length; i++) {
    const rule = doc.rules[i]!;
    const ruleLabel = rule.name ?? `rule_${i + 1}`;

    if (rule.forwardRate !== undefined && rule.forwardRate < 0) {
      diagnostics.push({
        code: KappaErrorCode.NEGATIVE_RATE_CONSTANT.code,
        rule: KappaErrorCode.NEGATIVE_RATE_CONSTANT.rule,
        severity: KappaErrorCode.NEGATIVE_RATE_CONSTANT.severity,
        message: KappaErrorCode.NEGATIVE_RATE_CONSTANT.message(ruleLabel, rule.forwardRate),
        range: rule.range,
      });
    }

    if (rule.reversible && rule.reverseRate !== undefined && rule.reverseRate < 0) {
      diagnostics.push({
        code: KappaErrorCode.NEGATIVE_RATE_CONSTANT.code,
        rule: KappaErrorCode.NEGATIVE_RATE_CONSTANT.rule,
        severity: KappaErrorCode.NEGATIVE_RATE_CONSTANT.severity,
        message: KappaErrorCode.NEGATIVE_RATE_CONSTANT.message(`${ruleLabel} (reverse)`, rule.reverseRate),
        range: rule.range,
      });
    }

    lintMixture(doc, rule.lhs, `LHS of rule '${ruleLabel}'`, rule.range, diagnostics);
    lintMixture(doc, rule.rhs, `RHS of rule '${ruleLabel}'`, rule.range, diagnostics);
  }

  return diagnostics;
}
