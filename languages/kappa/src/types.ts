// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kappa — Kappa Rule-Based Modeling AST & Site-Graph Data Types.
 */

export interface KappaRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface KappaSiteDecl {
  name: string;
  states: string[];
  allowedBonds?: string[] | undefined;
  range?: KappaRange | undefined;
}

export interface KappaAgentDecl {
  name: string;
  sites: KappaSiteDecl[];
  range?: KappaRange | undefined;
}

export type KappaBondState = "unbound" | "wildcard" | "bound_any" | "bound_some" | "bond_id";

export interface KappaSitePattern {
  name: string;
  internalState?: string | undefined;
  bondState: KappaBondState;
  bondId?: string | undefined;
}

export interface KappaAgentPattern {
  name: string;
  sites: KappaSitePattern[];
}

export interface KappaMixturePattern {
  agents: KappaAgentPattern[];
  raw: string;
}

export interface KappaRule {
  name?: string | undefined;
  lhs: KappaMixturePattern;
  rhs: KappaMixturePattern;
  reversible: boolean;
  forwardRateExpr: string;
  forwardRate?: number | undefined;
  reverseRateExpr?: string | undefined;
  reverseRate?: number | undefined;
  raw: string;
  range?: KappaRange | undefined;
}

export interface KappaInit {
  countExpr: string;
  count?: number | undefined;
  mixture: KappaMixturePattern;
  raw: string;
  range?: KappaRange | undefined;
}

export interface KappaVar {
  name: string;
  expr: string;
  numericValue?: number | undefined;
  range?: KappaRange | undefined;
}

export interface KappaObs {
  name: string;
  expr: string;
  mixture?: KappaMixturePattern | undefined;
  range?: KappaRange | undefined;
}

export interface KappaDocument {
  sourceFile?: string | undefined;
  agents: Map<string, KappaAgentDecl>;
  duplicateAgents: Array<{ name: string; range?: KappaRange | undefined }>;
  inits: KappaInit[];
  vars: Map<string, KappaVar>;
  observables: KappaObs[];
  rules: KappaRule[];
}
