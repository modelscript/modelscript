// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for Cadence LEF / DEF
 * (Library Exchange Format & Design Exchange Format).
 */

export interface LefDefSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type LefDefSeverity = "error" | "warning" | "info";

export interface LefDefParseDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: LefDefSeverity;
  message: string;
  span: LefDefSpan;
}

export type LefDefFormatKind = "lef" | "def" | "unknown";

export interface LefDefPoint {
  x: number;
  y: number;
}

export interface LefDefRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface LefDefUnits {
  databaseMicrons?: number | undefined;
  distanceMicrons?: number | undefined;
  span: LefDefSpan;
}

export interface LefDefLayer {
  name: string;
  type?: string | undefined;
  direction?: string | undefined;
  width?: number | undefined;
  pitch?: number | undefined;
  spacing?: number | undefined;
  offset?: number | undefined;
  resistancePerSq?: number | undefined;
  capacitancePerSqDist?: number | undefined;
  hasEnd: boolean;
  span: LefDefSpan;
  endSpan?: LefDefSpan | undefined;
}

export interface LefDefViaLayerRect {
  layer: string;
  rects: LefDefRect[];
  span: LefDefSpan;
}

export interface LefDefVia {
  name: string;
  isDefault: boolean;
  layers: LefDefViaLayerRect[];
  hasEnd: boolean;
  span: LefDefSpan;
  endSpan?: LefDefSpan | undefined;
}

export interface LefDefSite {
  name: string;
  className?: string | undefined;
  symmetry?: string[] | undefined;
  size?: { width: number; height: number } | undefined;
  hasEnd: boolean;
  span: LefDefSpan;
  endSpan?: LefDefSpan | undefined;
}

export interface LefDefPort {
  layer?: string | undefined;
  rects: LefDefRect[];
  span: LefDefSpan;
}

export interface LefDefMacroPin {
  name: string;
  direction?: string | undefined;
  use?: string | undefined;
  shape?: string | undefined;
  ports: LefDefPort[];
  hasEnd: boolean;
  span: LefDefSpan;
  endSpan?: LefDefSpan | undefined;
}

export interface LefDefObs {
  ports: LefDefPort[];
  hasEnd: boolean;
  span: LefDefSpan;
  endSpan?: LefDefSpan | undefined;
}

export interface LefDefMacro {
  name: string;
  className?: string | undefined;
  origin?: LefDefPoint | undefined;
  size?: { width: number; height: number } | undefined;
  symmetry?: string[] | undefined;
  site?: string | undefined;
  pins: LefDefMacroPin[];
  obs: LefDefObs[];
  hasEnd: boolean;
  span: LefDefSpan;
  endSpan?: LefDefSpan | undefined;
}

export interface LefDefComponent {
  instanceName: string;
  macroName: string;
  placementStatus?: string | undefined;
  location?: LefDefPoint | undefined;
  orientation?: string | undefined;
  span: LefDefSpan;
}

export interface LefDefDesignPin {
  name: string;
  netName?: string | undefined;
  direction?: string | undefined;
  use?: string | undefined;
  layer?: string | undefined;
  placementStatus?: string | undefined;
  location?: LefDefPoint | undefined;
  orientation?: string | undefined;
  span: LefDefSpan;
}

export interface LefDefNetConnection {
  instanceName: string;
  pinName: string;
  span: LefDefSpan;
}

export interface LefDefNet {
  name: string;
  connections: LefDefNetConnection[];
  use?: string | undefined;
  span: LefDefSpan;
}

export interface LefDefProgram {
  uri: string;
  format: LefDefFormatKind;
  version?: string | undefined;
  versionSpan?: LefDefSpan | undefined;
  designName?: string | undefined;
  designSpan?: LefDefSpan | undefined;
  units?: LefDefUnits | undefined;
  dieArea?: LefDefPoint[] | undefined;
  dieAreaSpan?: LefDefSpan | undefined;
  layers: LefDefLayer[];
  vias: LefDefVia[];
  sites: LefDefSite[];
  macros: LefDefMacro[];
  componentsDeclaredCount?: number | undefined;
  componentsSpan?: LefDefSpan | undefined;
  componentsHasEnd: boolean;
  components: LefDefComponent[];
  pinsDeclaredCount?: number | undefined;
  pinsSpan?: LefDefSpan | undefined;
  pinsHasEnd: boolean;
  designPins: LefDefDesignPin[];
  netsDeclaredCount?: number | undefined;
  netsSpan?: LefDefSpan | undefined;
  netsHasEnd: boolean;
  nets: LefDefNet[];
  hasEndLibrary: boolean;
  hasEndDesign: boolean;
  parseDiagnostics: LefDefParseDiagnostic[];
}

export type LefDefDocument = LefDefProgram;
