// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for IEEE 1497 Standard Delay Format (SDF).
 */

export interface SdfSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface SdfDelayTriple {
  min: number | null;
  typ: number | null;
  max: number | null;
  raw: string;
  span: SdfSpan;
}

export type SdfTimescaleUnit = "s" | "ms" | "us" | "ns" | "ps" | "fs";

export interface SdfTimescale {
  value: number;
  unit: SdfTimescaleUnit;
  secondsPerUnit: number;
  raw: string;
  span: SdfSpan;
}

export interface SdfPortRef {
  name: string;
  edge?: "posedge" | "negedge" | undefined;
  raw: string;
  span: SdfSpan;
}

export interface SdfIoPath {
  kind: "IOPATH";
  inputPort: SdfPortRef;
  outputPort: SdfPortRef;
  delays: SdfDelayTriple[];
  span: SdfSpan;
}

export interface SdfInterconnect {
  kind: "INTERCONNECT";
  fromPort: SdfPortRef;
  toPort: SdfPortRef;
  delays: SdfDelayTriple[];
  span: SdfSpan;
}

export interface SdfPortDelay {
  kind: "PORT";
  port: SdfPortRef;
  delays: SdfDelayTriple[];
  span: SdfSpan;
}

export interface SdfDeviceDelay {
  kind: "DEVICE";
  port?: SdfPortRef | undefined;
  delays: SdfDelayTriple[];
  span: SdfSpan;
}

export type SdfTimingSpec = SdfIoPath | SdfInterconnect | SdfPortDelay | SdfDeviceDelay;

export interface SdfDelayBlock {
  mode: "ABSOLUTE" | "INCREMENT";
  specs: SdfTimingSpec[];
  span: SdfSpan;
}

export type SdfTimingCheckKind =
  "SETUP" | "HOLD" | "SETUPHOLD" | "RECOVERY" | "REMOVAL" | "WIDTH" | "PERIOD" | "SKEW" | "NOCHANGE";

export interface SdfTimingCheck {
  kind: SdfTimingCheckKind;
  dataPort: SdfPortRef;
  refPort?: SdfPortRef | undefined;
  limits: SdfDelayTriple[];
  span: SdfSpan;
}

export interface SdfCell {
  cellType?: string | undefined;
  instance?: string | undefined;
  cellTypeSpan?: SdfSpan | undefined;
  instanceSpan?: SdfSpan | undefined;
  delays: SdfDelayBlock[];
  timingChecks: SdfTimingCheck[];
  span: SdfSpan;
}

export interface SdfHeader {
  sdfVersion?: string | undefined;
  design?: string | undefined;
  date?: string | undefined;
  vendor?: string | undefined;
  program?: string | undefined;
  version?: string | undefined;
  divider?: string | undefined;
  voltage?: SdfDelayTriple | undefined;
  process?: string | undefined;
  temperature?: SdfDelayTriple | undefined;
  timescale?: SdfTimescale | undefined;
  invalidTimescaleRaw?: string | undefined;
  invalidTimescaleSpan?: SdfSpan | undefined;
}

export interface SdfParseDiagnostic {
  code: string;
  numericCode: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: SdfSpan;
}

export interface SdfProgram {
  uri: string;
  header: SdfHeader;
  cells: SdfCell[];
  parseDiagnostics: SdfParseDiagnostic[];
  source: string;
  span: SdfSpan;
}

export type SdfDocument = SdfProgram;
