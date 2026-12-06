// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kappa — Pre-flight Kappa Site-Graph Diagnostic Definitions.
 */

import type { KappaRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: KappaRange | undefined;
}

export const KappaErrorCode = {
  UNDECLARED_AGENT: {
    code: 9521,
    rule: "undeclared-agent",
    severity: "error" as DiagnosticSeverity,
    message: (agentName: string, context: string) =>
      `Agent '${agentName}' used in ${context} is not declared via '%agent:'.`,
  },
  UNDECLARED_SITE: {
    code: 9522,
    rule: "undeclared-site",
    severity: "error" as DiagnosticSeverity,
    message: (siteName: string, agentName: string, context: string) =>
      `Site '${siteName}' on agent '${agentName}' in ${context} is not declared in '%agent:'.`,
  },
  INVALID_INTERNAL_STATE: {
    code: 9523,
    rule: "invalid-internal-state",
    severity: "error" as DiagnosticSeverity,
    message: (state: string, agentName: string, siteName: string) =>
      `Internal state '${state}' on '${agentName}(${siteName})' is not declared in '%agent:'.`,
  },
  NEGATIVE_RATE_CONSTANT: {
    code: 9524,
    rule: "negative-rate-constant",
    severity: "error" as DiagnosticSeverity,
    message: (ruleName: string, rate: number) =>
      `Reaction rule '${ruleName}' specifies a negative rate constant (${rate}).`,
  },
  DANGLING_BOND_INDEX: {
    code: 9525,
    rule: "dangling-bond-index",
    severity: "error" as DiagnosticSeverity,
    message: (bondId: string, context: string, count: number) =>
      `Dangling bond index '[${bondId}]' in ${context} appears ${count} time(s); each bond index must connect exactly 2 sites.`,
  },
  NEGATIVE_INIT_COUNT: {
    code: 9526,
    rule: "negative-init-count",
    severity: "error" as DiagnosticSeverity,
    message: (count: number) => `Initial condition '%init:' specifies a negative copy count (${count}).`,
  },
  DUPLICATE_AGENT_DECL: {
    code: 9527,
    rule: "duplicate-agent-decl",
    severity: "warning" as DiagnosticSeverity,
    message: (agentName: string) => `Agent '${agentName}' is declared multiple times via '%agent:'.`,
  },
  EMPTY_KAPPA_MODEL: {
    code: 9528,
    rule: "empty-kappa-model",
    severity: "warning" as DiagnosticSeverity,
    message: () => `Kappa model contains no '%agent:' declarations or reaction rules.`,
  },
} as const;
