// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core domain IR types for `@modelscript/idl` (IDL — Interactive Data Language, 1977).
 */

export interface IdlSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type IdlRoutineKind = "pro" | "function";

export interface IdlKeywordArg {
  name: string;
  value?: IdlExpr | undefined;
  span?: IdlSpan | undefined;
}

export type IdlExpr =
  | { kind: "number"; value: number; isInt: boolean; span?: IdlSpan | undefined }
  | { kind: "string"; value: string; span?: IdlSpan | undefined }
  | { kind: "ident"; name: string; span?: IdlSpan | undefined }
  | { kind: "array"; elements: IdlExpr[]; span?: IdlSpan | undefined }
  | { kind: "unary"; op: "+" | "-" | "NOT" | "~"; operand: IdlExpr; span?: IdlSpan | undefined }
  | { kind: "binary"; op: string; left: IdlExpr; right: IdlExpr; span?: IdlSpan | undefined }
  | { kind: "call"; callee: string; args: IdlExpr[]; keywords: IdlKeywordArg[]; span?: IdlSpan | undefined }
  | { kind: "index"; target: IdlExpr; indices: IdlExpr[]; span?: IdlSpan | undefined }
  | { kind: "paren"; expr: IdlExpr; span?: IdlSpan | undefined };

export interface IdlCommonDecl {
  blockName: string;
  variables: string[];
  span: IdlSpan;
}

export type IdlStatement =
  | {
      kind: "assign";
      target: string;
      rawTarget: string;
      indices?: IdlExpr[] | undefined;
      expr: IdlExpr;
      rawExpr: string;
      span: IdlSpan;
    }
  | {
      kind: "common";
      blockName: string;
      variables: string[];
      span: IdlSpan;
    }
  | {
      kind: "for";
      variable: string;
      start: IdlExpr;
      end: IdlExpr;
      step?: IdlExpr | undefined;
      body: IdlStatement[];
      closed: boolean;
      span: IdlSpan;
      endSpan?: IdlSpan | undefined;
    }
  | {
      kind: "while";
      condition: IdlExpr;
      body: IdlStatement[];
      closed: boolean;
      span: IdlSpan;
      endSpan?: IdlSpan | undefined;
    }
  | {
      kind: "if";
      condition: IdlExpr;
      thenBody: IdlStatement[];
      elseBody: IdlStatement[];
      closed: boolean;
      span: IdlSpan;
      endSpan?: IdlSpan | undefined;
    }
  | {
      kind: "return";
      expr?: IdlExpr | undefined;
      span: IdlSpan;
    }
  | {
      kind: "proCall";
      callee: string;
      args: IdlExpr[];
      keywords: IdlKeywordArg[];
      span: IdlSpan;
    };

export interface IdlRoutineDef {
  kind: IdlRoutineKind;
  name: string;
  params: string[];
  keywords: string[];
  commons: IdlCommonDecl[];
  body: IdlStatement[];
  closed: boolean;
  span: IdlSpan;
  endSpan?: IdlSpan | undefined;
}

export type IdlArrayElementType = "float" | "double" | "int" | "long" | "byte" | "unknown";

export interface IdlArrayAllocation {
  name: string;
  dims: number[];
  elementType: IdlArrayElementType;
  constructorName: string;
  span: IdlSpan;
}

export type IdlValueKind = "real" | "integer" | "boolean" | "array" | "string" | "unknown";

export interface IdlAssignmentInfo {
  name: string;
  expr: IdlExpr;
  rawExpr: string;
  valueKind: IdlValueKind;
  numericValue?: number | undefined;
  arrayDims?: number[] | undefined;
  span: IdlSpan;
}

export interface IdlComment {
  text: string;
  span: IdlSpan;
}

export interface IdlParseDiagnostic {
  code: string;
  message: string;
  span: IdlSpan;
}

export interface IdlProgram {
  uri: string;
  title: string;
  routines: Map<string, IdlRoutineDef>;
  routineOrder: IdlRoutineDef[];
  commons: IdlCommonDecl[];
  variables: Map<string, IdlAssignmentInfo>;
  arrays: Map<string, IdlArrayAllocation>;
  statements: IdlStatement[];
  comments: IdlComment[];
  parseDiagnostics: IdlParseDiagnostic[];
  hasMainEnd: boolean;
}

export type IdlDocument = IdlProgram;
