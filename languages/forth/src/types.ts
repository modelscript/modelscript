// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain intermediate representation (IR) types for Forth (`@modelscript/forth`).
 */

export interface ForthSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export interface ForthComment {
  kind: "line" | "stack";
  text: string;
  span: ForthSpan;
}

export interface ForthConstantDecl {
  kind: "constant";
  name: string;
  value: number;
  rawValue: string;
  hasValidValue: boolean;
  span: ForthSpan;
  nameSpan: ForthSpan;
}

export interface ForthVariableDecl {
  kind: "variable" | "2variable";
  name: string;
  cells: 1 | 2;
  initialValue?: number | undefined;
  span: ForthSpan;
  nameSpan: ForthSpan;
}

export type ForthWordTokenKind = "number" | "stack-op" | "arith-op" | "mem-op" | "control" | "word" | "string";

export interface ForthWordToken {
  kind: ForthWordTokenKind;
  text: string;
  numericValue?: number | undefined;
  span: ForthSpan;
}

export interface ForthWordDef {
  kind: "word-def";
  name: string;
  stackEffect?: string | undefined;
  inputs: string[];
  outputs: string[];
  body: ForthWordToken[];
  span: ForthSpan;
  nameSpan: ForthSpan;
}

export interface ForthTopStatement {
  kind: "statement";
  tokens: ForthWordToken[];
  span: ForthSpan;
}

export type ForthDeclaration = ForthConstantDecl | ForthVariableDecl | ForthWordDef;

export interface ForthParseDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: ForthSpan;
}

export interface ForthProgram {
  uri: string;
  constants: ForthConstantDecl[];
  variables: ForthVariableDecl[];
  words: ForthWordDef[];
  statements: ForthTopStatement[];
  comments: ForthComment[];
  declarations: ForthDeclaration[];
  parseDiagnostics: ForthParseDiagnostic[];
}
