// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core domain IR types for NASA JPL SPICE Text Kernels.
 */

export interface SpiceKernelsSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type SpiceKernelKind = "FK" | "PCK" | "LSK" | "MK" | "IK" | "SCLK" | "EK" | "UNKNOWN";

export type SpiceValueKind = "number" | "string" | "epoch" | "identifier";

export interface SpiceValue {
  kind: SpiceValueKind;
  value: number | string;
  raw: string;
  span: SpiceKernelsSpan;
}

export type SpiceAssignmentOp = "=" | "+=";

export interface SpiceAssignment {
  key: string;
  operator: SpiceAssignmentOp;
  values: SpiceValue[];
  isVector: boolean;
  inDataBlock: boolean;
  span: SpiceKernelsSpan;
  keySpan: SpiceKernelsSpan;
}

export interface SpiceDataBlock {
  startLine: number;
  endLine?: number | undefined;
  closed: boolean;
  startSpan: SpiceKernelsSpan;
  endSpan?: SpiceKernelsSpan | undefined;
  assignments: SpiceAssignment[];
}

export interface SpiceTextSection {
  text: string;
  span: SpiceKernelsSpan;
}

export interface SpiceParseDiagnostic {
  code: string;
  numericCode: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: SpiceKernelsSpan;
}

export type SpiceVariableDataType = "number" | "string" | "epoch" | "mixed" | "empty";

export interface SpiceKernelsVariable {
  key: string;
  values: SpiceValue[];
  dataType: SpiceVariableDataType;
  isVector: boolean;
  span: SpiceKernelsSpan;
}

export interface SpiceKernelsProgram {
  uri: string;
  header?: string | undefined;
  headerSpan?: SpiceKernelsSpan | undefined;
  kernelKind: SpiceKernelKind;
  title: string;
  dataBlocks: SpiceDataBlock[];
  assignments: SpiceAssignment[];
  variables: Map<string, SpiceKernelsVariable>;
  textSections: SpiceTextSection[];
  parseDiagnostics: SpiceParseDiagnostic[];
}
