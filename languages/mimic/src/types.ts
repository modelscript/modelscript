// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain IR types for MIMIC / MIDAS (1963–1965, Wright-Patterson AFB).
 */

export interface MimicSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export type MimicExpr =
  | {
      kind: "number";
      value: number;
      span: MimicSpan;
    }
  | {
      kind: "ident";
      name: string;
      span: MimicSpan;
    }
  | {
      kind: "unary";
      op: "+" | "-";
      operand: MimicExpr;
      span: MimicSpan;
    }
  | {
      kind: "binary";
      op: "+" | "-" | "*" | "/";
      left: MimicExpr;
      right: MimicExpr;
      span: MimicSpan;
    }
  | {
      kind: "call";
      callee: string;
      args: MimicExpr[];
      span: MimicSpan;
    };

export type MimicParamKind = "CON" | "PAR";

export interface MimicParamDecl {
  name: string;
  value: number;
  kind: MimicParamKind;
  span: MimicSpan;
  nameSpan: MimicSpan;
}

export interface MimicAssignmentStmt {
  kind: "assignment";
  target: string;
  expr: MimicExpr;
  span: MimicSpan;
  targetSpan: MimicSpan;
}

export interface MimicBlockStmt {
  kind: "block";
  target: string;
  opcode: string;
  args: MimicExpr[];
  span: MimicSpan;
  targetSpan: MimicSpan;
  opcodeSpan: MimicSpan;
}

export type MimicEquationStmt = MimicAssignmentStmt | MimicBlockStmt;

export interface MimicFinControl {
  kind: "FIN";
  variable: string;
  limit: number;
  span: MimicSpan;
}

export interface MimicHdrControl {
  kind: "HDR";
  variables: string[];
  span: MimicSpan;
}

export interface MimicOutControl {
  kind: "OUT";
  variables: string[];
  span: MimicSpan;
}

export interface MimicEndControl {
  kind: "END";
  span: MimicSpan;
}

export type MimicControlStmt = MimicFinControl | MimicHdrControl | MimicOutControl | MimicEndControl;

export interface MimicComment {
  text: string;
  span: MimicSpan;
}

export interface MimicParseDiagnostic {
  code: string;
  numericCode: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: MimicSpan;
}

export interface MimicProgram {
  uri: string;
  title: string;
  constants: MimicParamDecl[];
  parameters: MimicParamDecl[];
  equations: MimicEquationStmt[];
  controls: MimicControlStmt[];
  comments: MimicComment[];
  fin?: { variable: string; limit: number; span: MimicSpan } | undefined;
  headers: string[][];
  outputs: string[][];
  hasEnd: boolean;
  parseDiagnostics: MimicParseDiagnostic[];
}
