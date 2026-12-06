// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for PALASM / ABEL / CUPL
 * programmable logic device (PLD) specifications.
 */

export interface PalasmSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type PalasmDialect = "palasm" | "abel" | "cupl";

export type PalasmPinDirection = "input" | "output" | "inout" | "node";

export type PalasmPinMode = "combinatorial" | "registered";

export interface PalasmPinDecl {
  name: string;
  pinNumber?: number | undefined;
  activeLow: boolean;
  direction: PalasmPinDirection;
  mode: PalasmPinMode;
  explicitMode?: PalasmPinMode | undefined;
  isNode: boolean;
  attributes: string[];
  span: PalasmSpan;
}

export type PalasmBinaryOp = "and" | "or" | "xor" | "xnor";

export type PalasmBoolExpr =
  | {
      kind: "literal";
      value: boolean;
      span: PalasmSpan;
    }
  | {
      kind: "signal";
      name: string;
      extension?: string | undefined;
      span: PalasmSpan;
    }
  | {
      kind: "not";
      operand: PalasmBoolExpr;
      span: PalasmSpan;
    }
  | {
      kind: "binary";
      op: PalasmBinaryOp;
      left: PalasmBoolExpr;
      right: PalasmBoolExpr;
      span: PalasmSpan;
    };

export interface PalasmEquation {
  target: string;
  targetInverted: boolean;
  targetExtension?: string | undefined;
  registered: boolean;
  expr: PalasmBoolExpr;
  span: PalasmSpan;
}

export interface PalasmStateTransition {
  fromState: string;
  toState: string;
  condition?: PalasmBoolExpr | undefined;
  span: PalasmSpan;
}

export interface PalasmStateMachine {
  stateVar: string;
  states: string[];
  transitions: PalasmStateTransition[];
  span: PalasmSpan;
}

export interface PalasmParseDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: PalasmSpan;
}

export interface PalasmProgram {
  uri: string;
  dialect: PalasmDialect;
  moduleName: string;
  device?: string | undefined;
  title?: string | undefined;
  pins: PalasmPinDecl[];
  equations: PalasmEquation[];
  stateMachines: PalasmStateMachine[];
  hasEquationsSection: boolean;
  hasEnd: boolean;
  parseDiagnostics: PalasmParseDiagnostic[];
  span: PalasmSpan;
}
