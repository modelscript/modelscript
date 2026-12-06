// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for SIMULA 67 (1967, Nygaard & Dahl).
 */

/** Source span with 0-based byte offsets and 1-based line/column coordinates. */
export interface Simula67Span {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

/** Primitive and reference variable types in SIMULA 67. */
export type Simula67VarType = "REAL" | "INTEGER" | "BOOLEAN" | "TEXT" | "CHARACTER" | "REF";

/** Variable declaration within a block, class, or procedure scope. */
export interface Simula67VarDecl {
  name: string;
  varType: Simula67VarType;
  refTarget?: string | undefined;
  scope: string;
  span: Simula67Span;
}

/** Arithmetic, boolean, reference, and call expressions in SIMULA 67. */
export type Simula67Expr =
  | { kind: "number"; value: number; isInteger: boolean; span: Simula67Span }
  | { kind: "boolean"; value: boolean; span: Simula67Span }
  | { kind: "string"; value: string; span: Simula67Span }
  | { kind: "ident"; name: string; span: Simula67Span }
  | { kind: "member"; object: string; member: string; span: Simula67Span }
  | { kind: "unary"; op: "+" | "-" | "NOT"; operand: Simula67Expr; span: Simula67Span }
  | {
      kind: "binary";
      op: "+" | "-" | "*" | "/" | "//" | "**" | "=" | "<>" | "<" | "<=" | ">" | ">=" | "AND" | "OR";
      left: Simula67Expr;
      right: Simula67Expr;
      span: Simula67Span;
    }
  | { kind: "call"; callee: string; args: Simula67Expr[]; span: Simula67Span }
  | { kind: "new"; className: string; args: Simula67Expr[]; span: Simula67Span };

/** Procedure declaration inside a simulation block or class. */
export interface Simula67ProcedureDecl {
  name: string;
  returnType?: Simula67VarType | undefined;
  params: Simula67VarDecl[];
  declarations: Simula67VarDecl[];
  statements: Simula67Statement[];
  scope: string;
  span: Simula67Span;
}

/** Class or prefixed process class declaration (`[PREFIX] CLASS Name`). */
export interface Simula67ClassDecl {
  name: string;
  superClass?: string | undefined;
  isProcess: boolean;
  params: Simula67VarDecl[];
  declarations: Simula67VarDecl[];
  procedures: Simula67ProcedureDecl[];
  statements: Simula67Statement[];
  span: Simula67Span;
}

/** Executable and discrete-event statements in SIMULA 67. */
export type Simula67Statement =
  | {
      kind: "assign";
      target: string;
      objectRef?: string | undefined;
      isRefAssign: boolean;
      expr: Simula67Expr;
      rawExpr: string;
      scope: string;
      span: Simula67Span;
    }
  | {
      kind: "hold";
      durationExpr: Simula67Expr;
      rawDuration: string;
      scope: string;
      span: Simula67Span;
    }
  | {
      kind: "activate";
      target: string;
      isNew: boolean;
      isReactivate: boolean;
      delayExpr?: Simula67Expr | undefined;
      atTimeExpr?: Simula67Expr | undefined;
      scope: string;
      span: Simula67Span;
    }
  | {
      kind: "passivate";
      scope: string;
      span: Simula67Span;
    }
  | {
      kind: "inspect";
      target: string;
      body: Simula67Statement[];
      otherwise?: Simula67Statement[] | undefined;
      scope: string;
      span: Simula67Span;
    }
  | {
      kind: "if";
      condition: Simula67Expr;
      thenBranch: Simula67Statement[];
      elseBranch: Simula67Statement[];
      scope: string;
      span: Simula67Span;
    }
  | {
      kind: "while";
      condition: Simula67Expr;
      body: Simula67Statement[];
      scope: string;
      span: Simula67Span;
    }
  | {
      kind: "for";
      variable: string;
      body: Simula67Statement[];
      scope: string;
      span: Simula67Span;
    }
  | {
      kind: "call";
      callee: string;
      args: Simula67Expr[];
      scope: string;
      span: Simula67Span;
    }
  | {
      kind: "block";
      statements: Simula67Statement[];
      scope: string;
      span: Simula67Span;
    };

/** Parse-time diagnostic recorded during error-recovering parsing. */
export interface Simula67ParseDiagnostic {
  code: string;
  message: string;
  severity: "error" | "warning" | "info";
  span: Simula67Span;
}

/** Root parsed SIMULA 67 program document. */
export interface Simula67Program {
  name: string;
  uri: string;
  isSimulationBlock: boolean;
  classes: Simula67ClassDecl[];
  procedures: Simula67ProcedureDecl[];
  declarations: Simula67VarDecl[];
  statements: Simula67Statement[];
  holdStatements: Array<Extract<Simula67Statement, { kind: "hold" }>>;
  comments: Array<{ text: string; span: Simula67Span }>;
  parseDiagnostics: Simula67ParseDiagnostic[];
}
