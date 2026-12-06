// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for `@modelscript/avl`
 * (Athena Vortex Lattice & XFOIL, 1986–1988, Mark Drela, MIT).
 */

export interface AvlSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type AvlFileKind = "avl" | "mass" | "run" | "airfoil";

export type AvlDiagnosticSeverity = "error" | "warning" | "info";

export interface AvlParseDiagnostic {
  code: string;
  message: string;
  span: AvlSpan;
  severity: AvlDiagnosticSeverity;
}

export interface AvlHeader {
  title: string;
  titleSpan: AvlSpan;
  mach?: number | undefined;
  machSpan?: AvlSpan | undefined;
  iYsym?: number | undefined;
  iZsym?: number | undefined;
  zSym?: number | undefined;
  symSpan?: AvlSpan | undefined;
  sRef?: number | undefined;
  cRef?: number | undefined;
  bRef?: number | undefined;
  refSpan?: AvlSpan | undefined;
  xRef?: number | undefined;
  yRef?: number | undefined;
  zRef?: number | undefined;
  momentSpan?: AvlSpan | undefined;
  cdp?: number | undefined;
  cdpSpan?: AvlSpan | undefined;
}

export interface AvlCdClPolar {
  cl1: number;
  cd1: number;
  cl2: number;
  cd2: number;
  cl3: number;
  cd3: number;
  span: AvlSpan;
}

export interface AvlControlSurface {
  name: string;
  gain: number;
  xHinge: number;
  hingeVec: [number, number, number];
  sgnDup: number;
  span: AvlSpan;
}

export interface AvlAirfoilPoint {
  x: number;
  y: number;
  span: AvlSpan;
}

export interface AvlAirfoilRef {
  kind: "NACA" | "AFILE" | "AFIL" | "AIRFOIL";
  value: string;
  inlinePoints?: AvlAirfoilPoint[] | undefined;
  span: AvlSpan;
}

export interface AvlSection {
  index: number;
  xLe: number;
  yLe: number;
  zLe: number;
  chord: number;
  aInc: number;
  nSpanwise?: number | undefined;
  sSpace?: number | undefined;
  airfoil?: AvlAirfoilRef | undefined;
  claf?: number | undefined;
  cdcl?: AvlCdClPolar | undefined;
  controls: AvlControlSurface[];
  design?: { name: string; weight: number } | undefined;
  span: AvlSpan;
}

export interface AvlSurface {
  name: string;
  nChordwise: number;
  cSpace: number;
  nSpanwise?: number | undefined;
  sSpace?: number | undefined;
  yDuplicate?: number | undefined;
  component?: number | undefined;
  angle?: number | undefined;
  scale?: [number, number, number] | undefined;
  translate?: [number, number, number] | undefined;
  noWake: boolean;
  noAlbe: boolean;
  noLoad: boolean;
  cdcl?: AvlCdClPolar | undefined;
  sections: AvlSection[];
  span: AvlSpan;
}

export interface AvlBody {
  name: string;
  nBody: number;
  bSpace: number;
  yDuplicate?: number | undefined;
  bfile?: string | undefined;
  span: AvlSpan;
}

export interface AvlMassItem {
  mass: number;
  x: number;
  y: number;
  z: number;
  ixx: number;
  iyy: number;
  izz: number;
  ixy?: number | undefined;
  ixz?: number | undefined;
  iyz?: number | undefined;
  span: AvlSpan;
}

export interface AvlRunParam {
  name: string;
  target?: string | undefined;
  value: number;
  span: AvlSpan;
}

export interface AvlRunCase {
  index: number;
  name: string;
  params: AvlRunParam[];
  span: AvlSpan;
}

export interface AvlParameterDecl {
  name: string;
  value: number;
  unit?: string | undefined;
  kind: "reference" | "flight" | "surface" | "section" | "control" | "mass" | "run";
  span: AvlSpan;
}

export type AvlStatementKind =
  | "SURFACE"
  | "SECTION"
  | "NACA"
  | "AFILE"
  | "AIRFOIL"
  | "YDUPLICATE"
  | "CONTROL"
  | "CDCL"
  | "CLAF"
  | "BODY"
  | "MASS"
  | "RUN_CASE"
  | "AIRFOIL_POINT";

export interface AvlStatement {
  kind: AvlStatementKind;
  name?: string | undefined;
  span: AvlSpan;
}

export interface AvlEquation {
  lhs: string;
  rhsDescription: string;
  kind: "aspect_ratio" | "prandtl_glauert" | "lift_coefficient" | "drag_polar" | "wing_loading";
  span: AvlSpan;
}

export interface AvlProgram {
  uri: string;
  kind: AvlFileKind;
  title: string;
  header: AvlHeader;
  surfaces: AvlSurface[];
  bodies: AvlBody[];
  massItems: AvlMassItem[];
  massUnits: Record<string, number>;
  runCases: AvlRunCase[];
  airfoilPoints: AvlAirfoilPoint[];
  parameters: AvlParameterDecl[];
  statements: AvlStatement[];
  equations: AvlEquation[];
  parseDiagnostics: AvlParseDiagnostic[];
}
