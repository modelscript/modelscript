// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core domain IR types for Excellon NC Drill programs (1970s–1980s).
 */

export interface ExcellonSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export type ExcellonUnit = "INCH" | "METRIC";
export type ExcellonZeroSuppression = "TZ" | "LZ" | "NONE";
export type ExcellonCoordMode = "ABSOLUTE" | "INCREMENTAL";

export interface ExcellonToolDef {
  toolNumber: number;
  name: string;
  diameter: number;
  diameterMm: number;
  feedRate?: number | undefined;
  spindleSpeed?: number | undefined;
  span: ExcellonSpan;
}

export interface ExcellonDrillHit {
  kind: "hit";
  toolNumber: number;
  x: number;
  y: number;
  xMm: number;
  yMm: number;
  rawX?: string | undefined;
  rawY?: string | undefined;
  span: ExcellonSpan;
}

export interface ExcellonSlot {
  kind: "slot";
  toolNumber: number;
  startX: number;
  startY: number;
  endX: number;
  endY: number;
  startXMm: number;
  startYMm: number;
  endXMm: number;
  endYMm: number;
  lengthMm: number;
  span: ExcellonSpan;
}

export type ExcellonStatement =
  | { kind: "header_start"; code: "M48"; span: ExcellonSpan }
  | { kind: "unit"; unit: ExcellonUnit; zeroSuppression: ExcellonZeroSuppression; span: ExcellonSpan }
  | { kind: "fmat"; version: number; span: ExcellonSpan }
  | { kind: "tool_def"; tool: ExcellonToolDef; span: ExcellonSpan }
  | { kind: "header_end"; code: "%" | "M95"; span: ExcellonSpan }
  | { kind: "tool_select"; toolNumber: number; name: string; span: ExcellonSpan }
  | { kind: "mode"; code: string; mode: string; span: ExcellonSpan }
  | { kind: "drill_hit"; hit: ExcellonDrillHit; span: ExcellonSpan }
  | { kind: "slot"; slot: ExcellonSlot; span: ExcellonSpan }
  | { kind: "program_end"; code: string; span: ExcellonSpan }
  | { kind: "comment"; text: string; span: ExcellonSpan };

export interface ExcellonParseDiagnostic {
  message: string;
  raw: string;
  span: ExcellonSpan;
}

export interface ExcellonBoundingBox {
  minXMm: number;
  minYMm: number;
  maxXMm: number;
  maxYMm: number;
  widthMm: number;
  heightMm: number;
}

export interface ExcellonComment {
  text: string;
  span: ExcellonSpan;
}

export interface ExcellonProgram {
  name: string;
  uri: string;
  hasHeaderStart: boolean;
  hasHeaderEnd: boolean;
  hasProgramEnd: boolean;
  unit: ExcellonUnit | null;
  zeroSuppression: ExcellonZeroSuppression;
  coordMode: ExcellonCoordMode;
  fmatVersion: number | null;
  tools: Map<number, ExcellonToolDef>;
  toolDefinitions: ExcellonToolDef[];
  hits: ExcellonDrillHit[];
  slots: ExcellonSlot[];
  statements: ExcellonStatement[];
  comments: ExcellonComment[];
  boundingBox: ExcellonBoundingBox;
  parseDiagnostics: ExcellonParseDiagnostic[];
  span: ExcellonSpan;
}
