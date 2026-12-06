// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core domain IR types for `@modelscript/hpgl` (HP-GL / HP-GL/2, 1977).
 */

export interface HpglSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface HpglDiagnosticItem {
  code: number;
  id: string;
  rule: string;
  message: string;
  span: HpglSpan;
}

export interface HpglPoint {
  x: number;
  y: number;
}

export type HpglCommandCategory =
  | "initialization"
  | "pen-control"
  | "motion"
  | "geometry"
  | "text"
  | "scaling"
  | "plotter-config"
  | "comment"
  | "unknown";

export interface HpglCommand {
  mnemonic: string;
  rawMnemonic: string;
  category: HpglCommandCategory;
  args: number[];
  rawArgs: string[];
  labelText?: string | undefined;
  hasTerminator: boolean;
  span: HpglSpan;
}

export interface HpglScalingWindow {
  xmin: number;
  xmax: number;
  ymin: number;
  ymax: number;
  span: HpglSpan;
}

export interface HpglInputWindow {
  p1x: number;
  p1y: number;
  p2x: number;
  p2y: number;
  span: HpglSpan;
}

export interface HpglSegment {
  from: HpglPoint;
  to: HpglPoint;
  penDown: boolean;
  penNumber: number;
  length: number;
  command: string;
  span: HpglSpan;
}

export interface HpglBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  hasGeometry: boolean;
}

export interface HpglStats {
  commandCount: number;
  penUpDistance: number;
  penDownDistance: number;
  totalTravelDistance: number;
  penSelectCount: number;
  pensUsed: number[];
  circleCount: number;
  arcCount: number;
  labelCount: number;
  bounds: HpglBounds;
}

export interface HpglProgram {
  name: string;
  uri: string;
  commands: HpglCommand[];
  segments: HpglSegment[];
  pens: number[];
  scaling?: HpglScalingWindow | undefined;
  inputWindow?: HpglInputWindow | undefined;
  velocity?: number | undefined;
  hasInitialize: boolean;
  hasPageAdvance: boolean;
  stats: HpglStats;
  parseDiagnostics: HpglDiagnosticItem[];
  span: HpglSpan;
}

export type HpglDocument = HpglProgram;
