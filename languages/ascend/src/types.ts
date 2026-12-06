// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for ASCEND (CMU, 1980s).
 */

export interface AscendSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type AscendBinaryOp =
  "+" | "-" | "*" | "/" | "^" | "**" | "=" | "<=" | ">=" | "<" | ">" | "==" | "!=" | "AND" | "OR";

export type AscendUnaryOp = "+" | "-" | "NOT";

export type AscendExpr =
  | {
      kind: "number";
      value: number;
      raw: string;
      span: AscendSpan;
    }
  | {
      kind: "boolean";
      value: boolean;
      span: AscendSpan;
    }
  | {
      kind: "string";
      value: string;
      span: AscendSpan;
    }
  | {
      kind: "ident";
      name: string;
      span: AscendSpan;
    }
  | {
      kind: "unary";
      op: AscendUnaryOp;
      operand: AscendExpr;
      span: AscendSpan;
    }
  | {
      kind: "binary";
      op: AscendBinaryOp;
      left: AscendExpr;
      right: AscendExpr;
      span: AscendSpan;
    }
  | {
      kind: "call";
      callee: string;
      args: AscendExpr[];
      span: AscendSpan;
    }
  | {
      kind: "subscript";
      target: AscendExpr;
      indices: AscendExpr[];
      span: AscendSpan;
    };

export type AscendDeclarationKind = "IS_A" | "WILL_BE" | "ALIASES" | "CONSTANT";

export interface AscendDeclaration {
  names: string[];
  typeName: string;
  kind: AscendDeclarationKind;
  isConstant: boolean;
  defaultValue?: number | undefined;
  targetAlias?: string | undefined;
  span: AscendSpan;
}

export type AscendRelationOp = "=" | "<=" | ">=";

export interface AscendEquation {
  label?: string | undefined;
  lhs: AscendExpr;
  rhs: AscendExpr;
  rawLhs: string;
  rawRhs: string;
  relationOp: AscendRelationOp;
  isDifferential: boolean;
  stateVars: string[];
  span: AscendSpan;
}

export type AscendMethodStmtKind = "FIX" | "FREE" | "ASSIGN" | "RUN" | "SOLVE" | "OTHER";

export interface AscendMethodStmt {
  kind: AscendMethodStmtKind;
  targets: string[];
  valueExpr?: AscendExpr | undefined;
  rawValue?: string | undefined;
  raw: string;
  span: AscendSpan;
}

export interface AscendMethod {
  name: string;
  endName?: string | undefined;
  statements: AscendMethodStmt[];
  span: AscendSpan;
}

export interface AscendModel {
  kind: "MODEL" | "ATOM";
  name: string;
  refines?: string | undefined;
  endName?: string | undefined;
  declarations: AscendDeclaration[];
  equations: AscendEquation[];
  methods: AscendMethod[];
  fixedVars: Set<string>;
  freeVars: Set<string>;
  initialValues: Map<string, number>;
  span: AscendSpan;
}

export interface AscendRequire {
  path: string;
  span: AscendSpan;
}

export interface AscendComment {
  text: string;
  span: AscendSpan;
}

export interface AscendParseDiagnostic {
  id: string;
  code: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: AscendSpan;
}

export interface AscendProgram {
  uri: string;
  requires: AscendRequire[];
  models: AscendModel[];
  parseDiagnostics: AscendParseDiagnostic[];
  comments: AscendComment[];
}
