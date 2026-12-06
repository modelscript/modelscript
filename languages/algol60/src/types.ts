// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core domain IR types for `@modelscript/algol60` (ALGOL 60, 1960).
 */

export interface Algol60Span {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export type Algol60Type = "real" | "integer" | "Boolean";

export type Algol60BinaryOp =
  "+" | "-" | "*" | "/" | "//" | "div" | "^" | "**" | "<" | "<=" | "=" | ">=" | ">" | "<>" | "!=" | "and" | "or";

export type Algol60UnaryOp = "+" | "-" | "not";

export type Algol60Expr =
  | {
      kind: "number";
      value: number;
      isInteger: boolean;
      raw: string;
      span?: Algol60Span | undefined;
    }
  | {
      kind: "boolean";
      value: boolean;
      span?: Algol60Span | undefined;
    }
  | {
      kind: "string";
      value: string;
      span?: Algol60Span | undefined;
    }
  | {
      kind: "ident";
      name: string;
      span?: Algol60Span | undefined;
    }
  | {
      kind: "unary";
      op: Algol60UnaryOp;
      operand: Algol60Expr;
      span?: Algol60Span | undefined;
    }
  | {
      kind: "binary";
      op: Algol60BinaryOp;
      left: Algol60Expr;
      right: Algol60Expr;
      span?: Algol60Span | undefined;
    }
  | {
      kind: "call";
      callee: string;
      args: Algol60Expr[];
      span?: Algol60Span | undefined;
    }
  | {
      kind: "subscript";
      target: string;
      indices: Algol60Expr[];
      span?: Algol60Span | undefined;
    }
  | {
      kind: "conditional";
      condition: Algol60Expr;
      thenExpr: Algol60Expr;
      elseExpr: Algol60Expr;
      span?: Algol60Span | undefined;
    };

export interface Algol60VarDecl {
  kind: "var";
  name: string;
  varType: Algol60Type;
  own: boolean;
  span: Algol60Span;
}

export interface Algol60ArrayBound {
  lower: Algol60Expr;
  upper: Algol60Expr;
}

export interface Algol60ArrayDecl {
  kind: "array";
  name: string;
  elementType: Algol60Type;
  own: boolean;
  bounds: Algol60ArrayBound[];
  span: Algol60Span;
}

export interface Algol60ProcedureSpec {
  kind: "value" | "type";
  names: string[];
  specType?: Algol60Type | undefined;
  isArray?: boolean | undefined;
  isProcedure?: boolean | undefined;
  span: Algol60Span;
}

export interface Algol60ProcedureDecl {
  kind: "procedure";
  name: string;
  returnType?: Algol60Type | undefined;
  params: string[];
  valueParams: string[];
  paramTypes: Record<string, Algol60Type>;
  specs: Algol60ProcedureSpec[];
  declarations: Algol60Declaration[];
  body: Algol60Statement[];
  span: Algol60Span;
}

export type Algol60Declaration = Algol60VarDecl | Algol60ArrayDecl | Algol60ProcedureDecl;

export interface Algol60AssignmentStmt {
  kind: "assign";
  target: string;
  indices?: Algol60Expr[] | undefined;
  expr: Algol60Expr;
  rawExpr: string;
  inLoop: boolean;
  inProcedure: boolean;
  span: Algol60Span;
}

export interface Algol60BlockStmt {
  kind: "block";
  declarations: Algol60Declaration[];
  statements: Algol60Statement[];
  span: Algol60Span;
}

export interface Algol60ForStmt {
  kind: "for";
  variable: string;
  startExpr: Algol60Expr;
  stepExpr?: Algol60Expr | undefined;
  untilExpr?: Algol60Expr | undefined;
  whileExpr?: Algol60Expr | undefined;
  body: Algol60Statement;
  span: Algol60Span;
}

export interface Algol60IfStmt {
  kind: "if";
  condition: Algol60Expr;
  thenBranch: Algol60Statement;
  elseBranch?: Algol60Statement | undefined;
  span: Algol60Span;
}

export interface Algol60CallStmt {
  kind: "call";
  callee: string;
  args: Algol60Expr[];
  span: Algol60Span;
}

export interface Algol60GotoStmt {
  kind: "goto";
  label: string;
  span: Algol60Span;
}

export interface Algol60LabelStmt {
  kind: "label";
  label: string;
  statement?: Algol60Statement | undefined;
  span: Algol60Span;
}

export interface Algol60EmptyStmt {
  kind: "empty";
  span: Algol60Span;
}

export type Algol60Statement =
  | Algol60AssignmentStmt
  | Algol60BlockStmt
  | Algol60ForStmt
  | Algol60IfStmt
  | Algol60CallStmt
  | Algol60GotoStmt
  | Algol60LabelStmt
  | Algol60EmptyStmt;

export interface Algol60Comment {
  text: string;
  span: Algol60Span;
}

export interface Algol60ParseError {
  code: number;
  id: string;
  rule: string;
  message: string;
  span: Algol60Span;
}

export interface Algol60Program {
  name: string;
  uri: string;
  hasProgramBlock: boolean;
  declarations: Algol60Declaration[];
  statements: Algol60Statement[];
  assignments: Algol60AssignmentStmt[];
  procedures: Algol60ProcedureDecl[];
  comments: Algol60Comment[];
  parseDiagnostics: Algol60ParseError[];
  span: Algol60Span;
}
