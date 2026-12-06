// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for `@modelscript/csound`
 * (Csound / MUSIC-N, 1957–1985, MIT).
 */

export interface CsoundSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type CsoundExpr =
  | {
      kind: "number";
      value: number;
      span: CsoundSpan;
    }
  | {
      kind: "ident";
      name: string;
      span: CsoundSpan;
    }
  | {
      kind: "unary";
      op: "+" | "-";
      operand: CsoundExpr;
      span: CsoundSpan;
    }
  | {
      kind: "binary";
      op: "+" | "-" | "*" | "/" | "%" | "^";
      left: CsoundExpr;
      right: CsoundExpr;
      span: CsoundSpan;
    }
  | {
      kind: "call";
      callee: string;
      args: CsoundExpr[];
      span: CsoundSpan;
    };

export interface CsoundHeaderAssignment {
  name: string;
  value: number;
  expr: CsoundExpr;
  span: CsoundSpan;
  nameSpan: CsoundSpan;
}

export interface CsoundAssignmentStmt {
  kind: "assignment";
  target: string;
  expr: CsoundExpr;
  span: CsoundSpan;
  targetSpan: CsoundSpan;
}

export interface CsoundOpcodeStmt {
  kind: "opcode";
  targets: string[];
  opcode: string;
  args: CsoundExpr[];
  span: CsoundSpan;
  opcodeSpan: CsoundSpan;
}

export type CsoundStatement = CsoundAssignmentStmt | CsoundOpcodeStmt;

export interface CsoundInstrument {
  id: string;
  numericId: number | undefined;
  statements: CsoundStatement[];
  span: CsoundSpan;
  headerSpan: CsoundSpan;
}

export type CsoundScoreEventKind = "f" | "i" | "t" | "e" | "s" | "a";

export interface CsoundScoreStatement {
  opcode: CsoundScoreEventKind;
  pfields: number[];
  raw: string;
  span: CsoundSpan;
}

export interface CsoundComment {
  text: string;
  span: CsoundSpan;
}

export interface CsoundParseDiagnostic {
  code: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: CsoundSpan;
}

export interface CsoundProgram {
  uri: string;
  title: string;
  format: "orc" | "sco" | "csd";
  headers: CsoundHeaderAssignment[];
  instruments: CsoundInstrument[];
  globalStatements: CsoundStatement[];
  scoreStatements: CsoundScoreStatement[];
  comments: CsoundComment[];
  parseDiagnostics: CsoundParseDiagnostic[];
  hasCsoundSynthesizerTag: boolean;
  hasCsInstrumentsTag: boolean;
  hasCsScoreTag: boolean;
}
