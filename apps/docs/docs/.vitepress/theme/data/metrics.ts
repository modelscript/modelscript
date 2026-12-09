// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Single source of truth for platform-wide numeric metrics across the
 * landing page, VitePress configuration, Markdown prose, and doc generators.
 *
 * Keep this file free of Vue / browser / Node-fs imports so it runs identically
 * in VitePress (SSR + client), Node scripts (`tsx`), and ESLint/TypeScript.
 */

import cliData from "./cli.generated.json" with { type: "json" };
import { INDUSTRIES } from "./industries";
import {
  ALL_POLYGLOT_LANGUAGES,
  ENGINEERING_LANGUAGE_COUNT,
  ENGINEERING_TIER_COUNTS,
  LANGUAGE_COUNT,
  TIER_COUNTS,
} from "./languages";
import languagesData from "./languages.generated.json" with { type: "json" };
import lintRulesData from "./lint-rules.generated.json" with { type: "json" };
import mcpData from "./mcp-tools.generated.json" with { type: "json" };
import platformMetricsData from "./platform-metrics.generated.json" with { type: "json" };

const totalLintRules = languagesData.reduce((sum, lang) => sum + (lang.ruleCount || 0), 0);
const totalLintRulesCatalog = lintRulesData.reduce((sum, lang) => sum + lang.rules.length, 0);
const lintedLanguageCount = languagesData.filter((lang) => (lang.ruleCount || 0) > 0).length;
const daeLanguageCount = languagesData.filter((lang) => Boolean(lang.capabilities?.dae)).length;
const simulatedLanguageCount = languagesData.filter((lang) => Boolean(lang.capabilities?.simulate)).length;
const modelicaLintRuleCount = lintRulesData.find((lang) => lang.slug === "modelica")?.rules.length ?? 0;
const sysml2LintRuleCount = lintRulesData.find((lang) => lang.slug === "sysml2")?.rules.length ?? 0;
const mcpToolCount = typeof mcpData.toolCount === "number" ? mcpData.toolCount : mcpData.tools.length;

export const METRICS = {
  /** Documented public polyglot languages/formats (respects SHOW_MODELSCRIPT_LANG). */
  languages: LANGUAGE_COUNT,
  /** Engineering & scientific formats (excludes Digital Humanities/music/linguistics). */
  engineeringLanguages: ENGINEERING_LANGUAGE_COUNT,
  /** Engineering Beta-tier languages. */
  engineeringBetaLanguages: ENGINEERING_TIER_COUNTS.beta,
  /** Engineering Alpha-tier languages. */
  engineeringAlphaLanguages: ENGINEERING_TIER_COUNTS.alpha,
  /** Engineering Pre-Alpha-tier languages. */
  engineeringPreAlphaLanguages: ENGINEERING_TIER_COUNTS["pre-alpha"],
  /** Documented formats with DAE arena lowering. */
  daeLanguages: daeLanguageCount,
  /** Documented formats with numerical/domain simulation. */
  simulatedLanguages: simulatedLanguageCount,
  /** Total workspace language packages including hidden experimental languages. */
  workspaceLanguages: ALL_POLYGLOT_LANGUAGES.length,
  /** Documented Beta-tier languages. */
  betaLanguages: TIER_COUNTS.beta,
  /** Documented Alpha-tier languages. */
  alphaLanguages: TIER_COUNTS.alpha,
  /** Documented Pre-Alpha-tier languages. */
  preAlphaLanguages: TIER_COUNTS["pre-alpha"],
  /** Built-in clean-room standard library WASM bundles scanned from languages/. */
  cleanroomStdlibs: platformMetricsData.cleanroomStdlibs,
  /** Total specialized domain theory oracles exported in packages/runtime/src/formal/oracles. */
  theoryOracles: platformMetricsData.theoryOracles,
  /** Engineering & SMT domain theory oracles (excluding humanities oracles). */
  engineeringTheoryOracles: platformMetricsData.engineeringTheoryOracles,
  /** Clean-room IEEE/WECC PSS/E-compatible dynamic models in @modelscript/psse. */
  psseModels: platformMetricsData.psseModels,
  /** Clean-room Simulink-compatible blocks in @modelscript/simulink. */
  simulinkBlocks: platformMetricsData.simulinkBlocks,
  /** Clean-room Aspen-compatible unit operations in @modelscript/aspen. */
  aspenUnitOps: platformMetricsData.aspenUnitOps,
  /** Total static lint rules across documented languages. */
  lintRules: totalLintRules,
  /** Locale-formatted static lint rule count (e.g. "2,381"). */
  lintRulesFormatted: totalLintRules.toLocaleString("en-US"),
  /** Total static lint rules across all cataloged languages in lint-rules.generated.json. */
  lintRulesCatalogTotal: totalLintRulesCatalog,
  /** Number of documented languages that expose cataloged lint rules. */
  lintedLanguages: lintedLanguageCount,
  /** Number of registered top-level CLI commands in `msx`. */
  cliCommands: cliData.length,
  /** Number of static MCP engineering tools exposed by `@modelscript/mcp`. */
  mcpTools: mcpToolCount,
  /** Number of documented industry verticals. */
  industries: INDUSTRIES.length,
  /** Number of Modelica diagnostic rules. */
  modelicaLintRules: modelicaLintRuleCount,
  /** Number of SysML v2 diagnostic rules. */
  sysml2LintRules: sysml2LintRuleCount,
} as const;

export const METRIC_TOKENS: Record<string, string> = {
  languages: String(METRICS.languages),
  engineeringLanguages: String(METRICS.engineeringLanguages),
  engineeringBetaLanguages: String(METRICS.engineeringBetaLanguages),
  engineeringAlphaLanguages: String(METRICS.engineeringAlphaLanguages),
  engineeringPreAlphaLanguages: String(METRICS.engineeringPreAlphaLanguages),
  daeLanguages: String(METRICS.daeLanguages),
  simulatedLanguages: String(METRICS.simulatedLanguages),
  workspaceLanguages: String(METRICS.workspaceLanguages),
  betaLanguages: String(METRICS.betaLanguages),
  alphaLanguages: String(METRICS.alphaLanguages),
  preAlphaLanguages: String(METRICS.preAlphaLanguages),
  cleanroomStdlibs: String(METRICS.cleanroomStdlibs),
  theoryOracles: String(METRICS.theoryOracles),
  engineeringTheoryOracles: String(METRICS.engineeringTheoryOracles),
  psseModels: String(METRICS.psseModels),
  simulinkBlocks: String(METRICS.simulinkBlocks),
  aspenUnitOps: String(METRICS.aspenUnitOps),
  tierBreakdown: `${METRICS.betaLanguages} Beta, ${METRICS.alphaLanguages} Alpha, ${METRICS.preAlphaLanguages} Pre-Alpha`,
  lintRules: METRICS.lintRulesFormatted,
  lintRulesRaw: String(METRICS.lintRules),
  lintRulesCatalogTotal: String(METRICS.lintRulesCatalogTotal),
  lintedLanguages: String(METRICS.lintedLanguages),
  cliCommands: String(METRICS.cliCommands),
  mcpTools: String(METRICS.mcpTools),
  industries: String(METRICS.industries),
  modelicaLintRules: String(METRICS.modelicaLintRules),
  sysml2LintRules: String(METRICS.sysml2LintRules),
};

export const METRIC_TOKEN_RE = /\{\{metrics\.([a-zA-Z0-9_]+)\}\}/g;

/** Expands `{{metrics.<key>}}` tokens using `METRIC_TOKENS`. Unknown keys are left untouched. */
export function expandMetricTokens(text: string): string {
  return text.replace(METRIC_TOKEN_RE, (full, key: string) => METRIC_TOKENS[key] ?? full);
}
