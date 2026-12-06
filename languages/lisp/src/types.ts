// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core domain IR types for `@modelscript/lisp` (LISP 1.5, 1958 / Macsyma, 1968).
 */

export interface LispSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export type LispDialect = "lisp" | "macsyma" | "mixed";

export type LispBinaryOp =
  "+" | "-" | "*" | "/" | "^" | "**" | "=" | "<" | "<=" | ">" | ">=" | "/=" | "!=" | "and" | "or";

export type LispUnaryOp = "+" | "-" | "not";

export interface LispCondClause {
  test: LispExpr;
  result: LispExpr;
  span?: LispSpan | undefined;
}

export interface LispLetBinding {
  name: string;
  value: LispExpr;
  span: LispSpan;
}

export type LispExpr =
  | {
      kind: "number";
      value: number;
      isInteger: boolean;
      raw: string;
      span?: LispSpan | undefined;
    }
  | {
      kind: "boolean";
      value: boolean;
      raw: string;
      span?: LispSpan | undefined;
    }
  | {
      kind: "string";
      value: string;
      span?: LispSpan | undefined;
    }
  | {
      kind: "symbol";
      name: string;
      quoted?: boolean | undefined;
      span?: LispSpan | undefined;
    }
  | {
      kind: "unary";
      op: LispUnaryOp;
      operand: LispExpr;
      span?: LispSpan | undefined;
    }
  | {
      kind: "binary";
      op: LispBinaryOp;
      left: LispExpr;
      right: LispExpr;
      span?: LispSpan | undefined;
    }
  | {
      kind: "call";
      callee: string;
      args: LispExpr[];
      style: "sexpr" | "infix";
      quoted?: boolean | undefined;
      span?: LispSpan | undefined;
    }
  | {
      kind: "lambda";
      params: string[];
      body: LispExpr[];
      span?: LispSpan | undefined;
    }
  | {
      kind: "cond";
      clauses: LispCondClause[];
      span?: LispSpan | undefined;
    }
  | {
      kind: "let";
      bindings: LispLetBinding[];
      body: LispExpr[];
      span?: LispSpan | undefined;
    }
  | {
      kind: "diff";
      expr: LispExpr;
      variable: string;
      order: number;
      quoted?: boolean | undefined;
      span?: LispSpan | undefined;
    }
  | {
      kind: "integrate";
      expr: LispExpr;
      variable: string;
      lower?: LispExpr | undefined;
      upper?: LispExpr | undefined;
      quoted?: boolean | undefined;
      span?: LispSpan | undefined;
    }
  | {
      kind: "solve";
      equation: LispExpr;
      variable: string;
      span?: LispSpan | undefined;
    }
  | {
      kind: "list";
      elements: LispExpr[];
      quoted?: boolean | undefined;
      span?: LispSpan | undefined;
    };

export interface LispDefunDecl {
  kind: "defun";
  name: string;
  params: string[];
  body: LispExpr[];
  dialect: "lisp" | "macsyma";
  span: LispSpan;
}

export interface LispSetqStmt {
  kind: "setq";
  target: string;
  value: LispExpr;
  rawValue: string;
  dialect: "lisp" | "macsyma";
  span: LispSpan;
}

export interface LispEquationStmt {
  kind: "equation";
  name?: string | undefined;
  lhs: LispExpr;
  rhs: LispExpr;
  rawText: string;
  span: LispSpan;
}

export interface LispExprStmt {
  kind: "expr";
  expr: LispExpr;
  dialect: "lisp" | "macsyma";
  span: LispSpan;
}

export type LispStatement = LispDefunDecl | LispSetqStmt | LispEquationStmt | LispExprStmt;

export interface LispComment {
  text: string;
  style: "semicolon" | "block";
  span: LispSpan;
}

export interface LispParseError {
  code: number;
  id: string;
  rule: string;
  message: string;
  span: LispSpan;
}

export interface LispProgram {
  name: string;
  uri: string;
  dialect: LispDialect;
  functions: LispDefunDecl[];
  assignments: LispSetqStmt[];
  equations: LispEquationStmt[];
  statements: LispStatement[];
  comments: LispComment[];
  parseDiagnostics: LispParseError[];
  span: LispSpan;
}
