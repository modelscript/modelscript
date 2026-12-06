// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for OMOLA (1989, Lund University).
 */

export interface OmolaSpan {
  startOffset: number;
  endOffset: number;
  /** 1-indexed start line. */
  line: number;
  /** 1-indexed start column. */
  col: number;
}

export interface OmolaParseDiagnostic {
  message: string;
  span: OmolaSpan;
  code?: string | undefined;
}

export interface OmolaComment {
  text: string;
  span: OmolaSpan;
}

export type OmolaUnaryOp = "+" | "-" | "NOT";

export type OmolaBinaryOp = "+" | "-" | "*" | "/" | "^" | "=" | "<>" | "<" | "<=" | ">" | ">=" | "AND" | "OR";

export type OmolaExpr =
  | {
      kind: "number";
      value: number;
      raw: string;
      span: OmolaSpan;
    }
  | {
      kind: "boolean";
      value: boolean;
      span: OmolaSpan;
    }
  | {
      kind: "string";
      value: string;
      span: OmolaSpan;
    }
  | {
      kind: "ident";
      name: string;
      span: OmolaSpan;
    }
  | {
      kind: "der";
      varName: string;
      order: number;
      span: OmolaSpan;
    }
  | {
      kind: "member";
      object: string;
      member: string;
      span: OmolaSpan;
    }
  | {
      kind: "unary";
      op: OmolaUnaryOp;
      operand: OmolaExpr;
      span: OmolaSpan;
    }
  | {
      kind: "binary";
      op: OmolaBinaryOp;
      left: OmolaExpr;
      right: OmolaExpr;
      span: OmolaSpan;
    }
  | {
      kind: "call";
      callee: string;
      args: OmolaExpr[];
      span: OmolaSpan;
    };

export interface OmolaParameterDecl {
  name: string;
  baseType?: string | undefined;
  value?: number | undefined;
  expr?: OmolaExpr | undefined;
  span: OmolaSpan;
}

export interface OmolaVariableDecl {
  name: string;
  baseType?: string | undefined;
  variability: "continuous" | "discrete";
  startValue?: number | undefined;
  expr?: OmolaExpr | undefined;
  span: OmolaSpan;
}

export interface OmolaTerminalDecl {
  name: string;
  baseType?: string | undefined;
  causality: "input" | "output" | "local";
  expr?: OmolaExpr | undefined;
  span: OmolaSpan;
}

export interface OmolaComponentDecl {
  name: string;
  typeName: string;
  span: OmolaSpan;
}

export interface OmolaEquation {
  lhs: OmolaExpr;
  rhs: OmolaExpr;
  rawLhs: string;
  rawRhs: string;
  isDifferential: boolean;
  span: OmolaSpan;
}

export interface OmolaEventAssignment {
  target: string;
  expr: OmolaExpr;
  span: OmolaSpan;
}

export interface OmolaEventDecl {
  name?: string | undefined;
  condition: OmolaExpr;
  rawCondition: string;
  assignments: OmolaEventAssignment[];
  span: OmolaSpan;
}

export interface OmolaClassDecl {
  name: string;
  superClass?: string | undefined;
  hasClassKeyword: boolean;
  closed: boolean;
  endName?: string | undefined;
  parameters: OmolaParameterDecl[];
  variables: OmolaVariableDecl[];
  terminals: OmolaTerminalDecl[];
  components: OmolaComponentDecl[];
  equations: OmolaEquation[];
  events: OmolaEventDecl[];
  span: OmolaSpan;
}

export interface OmolaProgram {
  uri: string;
  classes: OmolaClassDecl[];
  primaryClass?: OmolaClassDecl | undefined;
  comments: OmolaComment[];
  parseDiagnostics: OmolaParseDiagnostic[];
}
