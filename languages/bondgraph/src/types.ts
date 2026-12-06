// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain IR types for ENPORT / Bond Graph models.
 */

export interface BondgraphSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type BondgraphElementKind = "SE" | "SF" | "I" | "C" | "R" | "TF" | "GY" | "0" | "1";

export interface BondgraphNodeDecl {
  name: string;
  kind: BondgraphElementKind;
  value?: number | undefined;
  valueExpr?: string | undefined;
  declaredAs: "element" | "node" | "junction" | "implicit";
  span: BondgraphSpan;
}

export interface BondgraphParamDecl {
  kind: "PARAM" | "INCON";
  name: string;
  value: number;
  span: BondgraphSpan;
}

export interface BondgraphBond {
  id: string;
  index: number;
  from: string;
  to: string;
  explicitSyntax: "BOND" | "DIRECT";
  span: BondgraphSpan;
}

export interface BondgraphParseDiagnostic {
  code: string;
  message: string;
  span: BondgraphSpan;
}

export interface BondgraphProgram {
  systemName: string;
  systemSpan?: BondgraphSpan | undefined;
  nodes: Map<string, BondgraphNodeDecl>;
  nodeList: BondgraphNodeDecl[];
  parameters: Map<string, BondgraphParamDecl>;
  initialConditions: Map<string, BondgraphParamDecl>;
  paramList: BondgraphParamDecl[];
  bonds: BondgraphBond[];
  hasEnd: boolean;
  parseDiagnostics: BondgraphParseDiagnostic[];
}
