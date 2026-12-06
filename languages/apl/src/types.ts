// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core domain IR types for `@modelscript/apl` (Iverson APL, 1962/1966).
 */

export interface AplSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type AplExpr =
  | { kind: "number"; value: number; isInt: boolean; span?: AplSpan | undefined }
  | { kind: "vector"; elements: number[]; span?: AplSpan | undefined }
  | { kind: "string"; value: string; span?: AplSpan | undefined }
  | { kind: "ident"; name: string; span?: AplSpan | undefined }
  | { kind: "quad"; name: string; span?: AplSpan | undefined }
  | { kind: "monadic"; op: string; operand: AplExpr; span?: AplSpan | undefined }
  | { kind: "dyadic"; op: string; left: AplExpr; right: AplExpr; span?: AplSpan | undefined }
  | { kind: "reduce"; op: string; axis?: number | undefined; operand: AplExpr; span?: AplSpan | undefined }
  | { kind: "outerProduct"; op: string; left: AplExpr; right: AplExpr; span?: AplSpan | undefined }
  | { kind: "innerProduct"; leftOp: string; rightOp: string; left: AplExpr; right: AplExpr; span?: AplSpan | undefined }
  | { kind: "call"; callee: string; leftArg?: AplExpr | undefined; rightArg: AplExpr; span?: AplSpan | undefined }
  | { kind: "index"; target: AplExpr; indices: AplExpr[]; span?: AplSpan | undefined }
  | { kind: "dfn"; body: AplStatement[]; rawBody: string; span?: AplSpan | undefined }
  | { kind: "paren"; expr: AplExpr; span?: AplSpan | undefined };

export type AplStatement =
  | {
      kind: "assign";
      target: string;
      expr: AplExpr;
      rawExpr: string;
      isQuadOutput: boolean;
      span: AplSpan;
    }
  | {
      kind: "output";
      expr: AplExpr;
      rawExpr: string;
      span: AplSpan;
    }
  | {
      kind: "expr";
      expr: AplExpr;
      rawExpr: string;
      span: AplSpan;
    };

export interface AplTradfnDef {
  name: string;
  resultVar?: string | undefined;
  leftArg?: string | undefined;
  rightArg?: string | undefined;
  locals: string[];
  body: AplStatement[];
  closed: boolean;
  span: AplSpan;
  endSpan?: AplSpan | undefined;
}

export interface AplDfnDef {
  name: string;
  body: AplStatement[];
  rawBody: string;
  usesAlpha: boolean;
  usesOmega: boolean;
  span: AplSpan;
}

export type AplValueKind = "real" | "integer" | "boolean" | "vector" | "dfn" | "unknown";

export interface AplAssignmentInfo {
  name: string;
  expr: AplExpr;
  rawExpr: string;
  isVector: boolean;
  vectorLength?: number | undefined;
  valueKind: AplValueKind;
  numericValue?: number | undefined;
  vectorValues?: number[] | undefined;
  span: AplSpan;
}

export interface AplComment {
  text: string;
  span: AplSpan;
}

export interface AplParseDiagnostic {
  code: string;
  message: string;
  span: AplSpan;
}

export interface AplProgram {
  uri: string;
  title: string;
  assignments: AplAssignmentInfo[];
  variables: Map<string, AplAssignmentInfo>;
  tradfns: Map<string, AplTradfnDef>;
  dfns: Map<string, AplDfnDef>;
  statements: AplStatement[];
  comments: AplComment[];
  parseDiagnostics: AplParseDiagnostic[];
}
