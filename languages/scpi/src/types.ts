// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain intermediate representation (IR) types for SCPI / IEEE-488.2 GPIB scripts.
 */

export interface ScpiSpan {
  /** 0-based start character offset in the source document. */
  startOffset: number;
  /** 0-based end character offset in the source document. */
  endOffset: number;
  /** 1-based line number. */
  line: number;
  /** 1-based column number. */
  col: number;
}

export type ScpiArgKind = "number" | "string" | "keyword" | "channel";

export interface ScpiArgument {
  raw: string;
  kind: ScpiArgKind;
  numericValue?: number | undefined;
  unit?: string | undefined;
  channelNumber?: number | undefined;
  span: ScpiSpan;
}

export type ScpiCommandKind = "common" | "subsystem";

export interface ScpiCommand {
  kind: ScpiCommandKind;
  rawHeader: string;
  canonicalHeader: string;
  segments: string[];
  isQuery: boolean;
  isRooted: boolean;
  args: ScpiArgument[];
  chained: boolean;
  span: ScpiSpan;
}

export interface ScpiSetpoint {
  id: string;
  header: string;
  parameterName: string;
  value?: number | undefined;
  keywordValue?: string | undefined;
  unit?: string | undefined;
  channel?: number | undefined;
  span: ScpiSpan;
}

export interface ScpiMeasurement {
  id: string;
  header: string;
  quantity: string;
  channel?: number | undefined;
  args: ScpiArgument[];
  span: ScpiSpan;
}

export interface ScpiComment {
  text: string;
  span: ScpiSpan;
}

export interface ScpiParseDiagnostic {
  code: string;
  message: string;
  severity: "error" | "warning" | "info";
  span: ScpiSpan;
}

export interface ScpiProgram {
  uri: string;
  instrumentName: string;
  commands: ScpiCommand[];
  setpoints: ScpiSetpoint[];
  measurements: ScpiMeasurement[];
  comments: ScpiComment[];
  parseDiagnostics: ScpiParseDiagnostic[];
  lineCount: number;
}
