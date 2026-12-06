// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for Berkeley BLIF
 * (Berkeley Logic Interchange Format, UC Berkeley SIS).
 */

export interface BlifSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type BlifSignalKind = "input" | "output" | "clock";

export interface BlifSignalDecl {
  name: string;
  kind: BlifSignalKind;
  span: BlifSpan;
}

export interface BlifCube {
  /** Input pattern string composed of `'0'`, `'1'`, and `'-'`, or `""` for 0-input constants. */
  inputs: string;
  /** Output literal (`'1'` for on-set or `'0'` for off-set). */
  output: string;
  span: BlifSpan;
}

export interface BlifNamesGate {
  /** Ordered fan-in signal names. */
  inputs: string[];
  /** Driven output signal name. */
  output: string;
  /** PLA truth-table cover cubes. */
  cubes: BlifCube[];
  span: BlifSpan;
}

export type BlifLatchType = "fe" | "re" | "ah" | "al" | "as";

export interface BlifLatch {
  input: string;
  output: string;
  latchType?: BlifLatchType | undefined;
  rawLatchType?: string | undefined;
  control?: string | undefined;
  initValue?: number | undefined;
  span: BlifSpan;
}

export interface BlifSubcktBinding {
  formal: string;
  actual: string;
  span: BlifSpan;
}

export interface BlifSubckt {
  modelName: string;
  bindings: BlifSubcktBinding[];
  span: BlifSpan;
}

export interface BlifComment {
  text: string;
  span: BlifSpan;
}

export interface BlifParseDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: BlifSpan;
}

export interface BlifModel {
  name: string;
  inputs: BlifSignalDecl[];
  outputs: BlifSignalDecl[];
  clocks: BlifSignalDecl[];
  names: BlifNamesGate[];
  latches: BlifLatch[];
  subckts: BlifSubckt[];
  hasExdc: boolean;
  hasEnd: boolean;
  span: BlifSpan;
  endSpan?: BlifSpan | undefined;
}

export interface BlifProgram {
  uri: string;
  models: BlifModel[];
  comments: BlifComment[];
  parseDiagnostics: BlifParseDiagnostic[];
}
