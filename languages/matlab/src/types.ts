// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for Classic MATLAB M-Files (1984).
 */

export interface MatlabSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type MatlabBinaryOp =
  | "+"
  | "-"
  | "*"
  | "/"
  | "\\"
  | "^"
  | ".*"
  | "./"
  | ".\\"
  | ".^"
  | ":"
  | "=="
  | "~="
  | "<"
  | "<="
  | ">"
  | ">="
  | "&"
  | "|"
  | "&&"
  | "||";

export type MatlabUnaryOp = "+" | "-" | "~";

export type MatlabExpr =
  | {
      kind: "number";
      value: number;
      raw: string;
      span: MatlabSpan;
    }
  | {
      kind: "ident";
      name: string;
      span: MatlabSpan;
    }
  | {
      kind: "string";
      value: string;
      span: MatlabSpan;
    }
  | {
      kind: "unary";
      op: MatlabUnaryOp;
      operand: MatlabExpr;
      span: MatlabSpan;
    }
  | {
      kind: "transpose";
      op: "'" | ".'";
      operand: MatlabExpr;
      span: MatlabSpan;
    }
  | {
      kind: "binary";
      op: MatlabBinaryOp;
      left: MatlabExpr;
      right: MatlabExpr;
      span: MatlabSpan;
    }
  | {
      kind: "call";
      callee: string;
      args: MatlabExpr[];
      span: MatlabSpan;
    }
  | {
      kind: "matrix";
      rows: MatlabExpr[][];
      span: MatlabSpan;
    }
  | {
      kind: "parens";
      inner: MatlabExpr;
      span: MatlabSpan;
    };

export interface MatlabAssignStmt {
  kind: "assign";
  target: string;
  targets?: string[] | undefined;
  indices?: MatlabExpr[] | undefined;
  expr: MatlabExpr;
  suppressed: boolean;
  span: MatlabSpan;
}

export interface MatlabForStmt {
  kind: "for";
  iterator: string;
  rangeExpr: MatlabExpr;
  body: MatlabStatement[];
  span: MatlabSpan;
  endSpan?: MatlabSpan | undefined;
}

export interface MatlabWhileStmt {
  kind: "while";
  condition: MatlabExpr;
  body: MatlabStatement[];
  span: MatlabSpan;
  endSpan?: MatlabSpan | undefined;
}

export interface MatlabElseIfBranch {
  condition: MatlabExpr;
  body: MatlabStatement[];
  span: MatlabSpan;
}

export interface MatlabIfStmt {
  kind: "if";
  condition: MatlabExpr;
  thenBody: MatlabStatement[];
  elseIfBranches: MatlabElseIfBranch[];
  elseBody: MatlabStatement[];
  span: MatlabSpan;
  endSpan?: MatlabSpan | undefined;
}

export interface MatlabCallStmt {
  kind: "call";
  name: string;
  args: MatlabExpr[];
  suppressed: boolean;
  span: MatlabSpan;
}

export interface MatlabReturnStmt {
  kind: "return";
  span: MatlabSpan;
}

export interface MatlabBreakStmt {
  kind: "break";
  span: MatlabSpan;
}

export interface MatlabGlobalStmt {
  kind: "global";
  names: string[];
  span: MatlabSpan;
}

export interface MatlabExprStmt {
  kind: "expr";
  expr: MatlabExpr;
  suppressed: boolean;
  span: MatlabSpan;
}

export type MatlabStatement =
  | MatlabAssignStmt
  | MatlabForStmt
  | MatlabWhileStmt
  | MatlabIfStmt
  | MatlabCallStmt
  | MatlabReturnStmt
  | MatlabBreakStmt
  | MatlabGlobalStmt
  | MatlabExprStmt;

export interface MatlabFunctionDecl {
  name: string;
  outputs: string[];
  inputs: string[];
  body: MatlabStatement[];
  docComment?: string | undefined;
  span: MatlabSpan;
  endSpan?: MatlabSpan | undefined;
  hasExplicitEnd: boolean;
}

export interface MatlabComment {
  text: string;
  span: MatlabSpan;
}

export interface MatlabOdeCall {
  solver: "ode23" | "ode45";
  rhsName: string;
  tspan?: MatlabExpr | undefined;
  y0?: MatlabExpr | undefined;
  target?: string | undefined;
  targets?: string[] | undefined;
  span: MatlabSpan;
}

export interface MatlabParseDiagnostic {
  id: string;
  code: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: MatlabSpan;
}

export interface MatlabProgram {
  uri: string;
  isFunctionFile: boolean;
  functions: MatlabFunctionDecl[];
  statements: MatlabStatement[];
  comments: MatlabComment[];
  variables: string[];
  parameters: string[];
  odeCalls: MatlabOdeCall[];
  parseDiagnostics: MatlabParseDiagnostic[];
}
