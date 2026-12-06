// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for GASP IV (Pritsker, 1974).
 */

export interface Gasp4Span {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export type Gasp4StateArrayKind = "SS" | "DD" | "ATRIB" | "SSL" | "DDL";

export type Gasp4BinaryOp =
  "+" | "-" | "*" | "/" | "**" | ".EQ." | ".NE." | ".LT." | ".LE." | ".GT." | ".GE." | ".AND." | ".OR.";

export type Gasp4UnaryOp = "+" | "-" | ".NOT.";

export type Gasp4Expr =
  | {
      kind: "number";
      value: number;
      span: Gasp4Span;
    }
  | {
      kind: "ident";
      name: string;
      span: Gasp4Span;
    }
  | {
      kind: "stateRef";
      array: Gasp4StateArrayKind;
      index: number;
      span: Gasp4Span;
    }
  | {
      kind: "unary";
      op: Gasp4UnaryOp;
      operand: Gasp4Expr;
      span: Gasp4Span;
    }
  | {
      kind: "binary";
      op: Gasp4BinaryOp;
      left: Gasp4Expr;
      right: Gasp4Expr;
      span: Gasp4Span;
    }
  | {
      kind: "call";
      callee: string;
      args: Gasp4Expr[];
      span: Gasp4Span;
    };

export interface Gasp4ParameterDecl {
  name: string;
  value: number;
  span: Gasp4Span;
  duplicate?: boolean | undefined;
}

export interface Gasp4Assignment {
  kind: "assignment";
  targetKind: Gasp4StateArrayKind | "VAR";
  targetName: string;
  stateIndex?: number | undefined;
  expr: Gasp4Expr;
  subroutine?: string | undefined;
  span: Gasp4Span;
}

export type Gasp4DirectiveKind = "GEN" | "STAT" | "HIST" | "TIMST" | "FIN";

export interface Gasp4Directive {
  kind: Gasp4DirectiveKind;
  args: string[];
  raw: string;
  subroutine?: string | undefined;
  span: Gasp4Span;
}

export interface Gasp4CallStmt {
  kind: "call";
  callee: string;
  args: Gasp4Expr[];
  subroutine?: string | undefined;
  span: Gasp4Span;
}

export interface Gasp4IfStmt {
  kind: "if";
  condition: Gasp4Expr;
  thenAction: Gasp4CallStmt | Gasp4Assignment | null;
  subroutine?: string | undefined;
  span: Gasp4Span;
}

export interface Gasp4ControlStmt {
  kind: "return" | "end";
  subroutine?: string | undefined;
  span: Gasp4Span;
}

export type Gasp4Statement = Gasp4Assignment | Gasp4Directive | Gasp4CallStmt | Gasp4IfStmt | Gasp4ControlStmt;

export type Gasp4SubroutineKind = "STATE" | "EVNTS" | "SCOND" | "USER";

export interface Gasp4Subroutine {
  name: string;
  kind: Gasp4SubroutineKind;
  args: string[];
  statements: Gasp4Statement[];
  hasReturn: boolean;
  hasEnd: boolean;
  span: Gasp4Span;
}

export interface Gasp4Comment {
  text: string;
  span: Gasp4Span;
}

export interface Gasp4ParseDiagnostic {
  message: string;
  span: Gasp4Span;
}

export interface Gasp4Program {
  uri: string;
  title?: string | undefined;
  subroutines: Gasp4Subroutine[];
  parameters: Map<string, Gasp4ParameterDecl>;
  parameterList: Gasp4ParameterDecl[];
  assignments: Gasp4Assignment[];
  directives: Gasp4Directive[];
  comments: Gasp4Comment[];
  hasFin: boolean;
  parseDiagnostics: Gasp4ParseDiagnostic[];
}
