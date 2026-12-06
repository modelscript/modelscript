// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core domain IR types for `@modelscript/plankalkul` (Konrad Zuse's Plankalkul, 1942-1945).
 */

export interface PlankalkulSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export type PlankalkulVarRole = "V" | "Z" | "R";

export interface PlankalkulType {
  kind: "bit" | "word" | "real" | "array" | "unknown";
  raw: string;
  bitWidth?: number | undefined;
  elementCount?: number | undefined;
  span?: PlankalkulSpan | undefined;
}

export interface PlankalkulVarDecl {
  name: string;
  role: PlankalkulVarRole;
  index: number;
  typeAnnotation?: PlankalkulType | undefined;
  isParameter: boolean;
  isResult: boolean;
  span: PlankalkulSpan;
}

export type PlankalkulBinaryOp =
  | "+"
  | "-"
  | "*"
  | "/"
  | "%"
  | "^"
  | "**"
  | "="
  | "=="
  | "!="
  | "<>"
  | "/="
  | "<"
  | "<="
  | ">"
  | ">="
  | "&"
  | "&&"
  | "|"
  | "||"
  | "and"
  | "or"
  | "xor";

export type PlankalkulUnaryOp = "+" | "-" | "!" | "~" | "not";

export type PlankalkulExpr =
  | {
      kind: "number";
      value: number;
      isInteger: boolean;
      raw: string;
      span?: PlankalkulSpan | undefined;
    }
  | {
      kind: "boolean";
      value: boolean;
      span?: PlankalkulSpan | undefined;
    }
  | {
      kind: "ident";
      name: string;
      span?: PlankalkulSpan | undefined;
    }
  | {
      kind: "subscript";
      target: string;
      indices: PlankalkulExpr[];
      span?: PlankalkulSpan | undefined;
    }
  | {
      kind: "unary";
      op: PlankalkulUnaryOp;
      operand: PlankalkulExpr;
      span?: PlankalkulSpan | undefined;
    }
  | {
      kind: "binary";
      op: PlankalkulBinaryOp;
      left: PlankalkulExpr;
      right: PlankalkulExpr;
      span?: PlankalkulSpan | undefined;
    }
  | {
      kind: "call";
      callee: string;
      args: PlankalkulExpr[];
      span?: PlankalkulSpan | undefined;
    };

export interface PlankalkulAssignmentStmt {
  kind: "assign";
  expr: PlankalkulExpr;
  rawExpr: string;
  target: string;
  targetRole: PlankalkulVarRole | "other";
  indices?: PlankalkulExpr[] | undefined;
  guard?: PlankalkulExpr | undefined;
  inLoop: boolean;
  span: PlankalkulSpan;
}

export interface PlankalkulGuardedStmt {
  kind: "guarded";
  condition: PlankalkulExpr;
  body: PlankalkulStatement;
  span: PlankalkulSpan;
}

export interface PlankalkulLoopStmt {
  kind: "loop";
  operator: string;
  countExpr?: PlankalkulExpr | undefined;
  body: PlankalkulStatement[];
  span: PlankalkulSpan;
}

export interface PlankalkulBlockStmt {
  kind: "block";
  statements: PlankalkulStatement[];
  span: PlankalkulSpan;
}

export interface PlankalkulFinStmt {
  kind: "fin";
  span: PlankalkulSpan;
}

export type PlankalkulStatement =
  PlankalkulAssignmentStmt | PlankalkulGuardedStmt | PlankalkulLoopStmt | PlankalkulBlockStmt | PlankalkulFinStmt;

export interface PlankalkulPlanDecl {
  planId: string;
  name: string;
  inputs: PlankalkulVarDecl[];
  outputs: PlankalkulVarDecl[];
  locals: PlankalkulVarDecl[];
  statements: PlankalkulStatement[];
  assignments: PlankalkulAssignmentStmt[];
  hasFin: boolean;
  span: PlankalkulSpan;
}

export interface PlankalkulComment {
  text: string;
  span: PlankalkulSpan;
}

export interface PlankalkulParseError {
  code: number;
  id: string;
  rule: string;
  message: string;
  span: PlankalkulSpan;
}

export interface PlankalkulProgram {
  name: string;
  uri: string;
  plans: PlankalkulPlanDecl[];
  variables: PlankalkulVarDecl[];
  assignments: PlankalkulAssignmentStmt[];
  comments: PlankalkulComment[];
  parseDiagnostics: PlankalkulParseError[];
  span: PlankalkulSpan;
}
