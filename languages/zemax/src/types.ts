// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for `@modelscript/zemax`
 * (Optical Lens Prescription: Zemax & CODE V, 1970s–1990s).
 */

export interface ZemaxSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type ZemaxFormat = "zemax" | "codev" | "unknown";

export type ZemaxDiagnosticSeverity = "error" | "warning" | "info";

export interface ZemaxParseDiagnostic {
  code: string;
  message: string;
  span: ZemaxSpan;
  severity: ZemaxDiagnosticSeverity;
}

export interface ZemaxWavelength {
  index: number;
  wavelengthUm: number;
  rawValue: number;
  unit: "um" | "nm";
  weight: number;
  span: ZemaxSpan;
}

export interface ZemaxSurface {
  index: number;
  label: string;
  surfaceType: string;
  curvature: number;
  radius: number | null;
  thickness: number;
  isInfiniteThickness: boolean;
  glass?: string | undefined;
  semiDiameter?: number | undefined;
  conic?: number | undefined;
  isStop: boolean;
  span: ZemaxSpan;
  curvSpan?: ZemaxSpan | undefined;
  thickSpan?: ZemaxSpan | undefined;
  glassSpan?: ZemaxSpan | undefined;
  diamSpan?: ZemaxSpan | undefined;
  coniSpan?: ZemaxSpan | undefined;
}

export interface ZemaxParameterDecl {
  name: string;
  value: number;
  unit?: string | undefined;
  kind: "aperture" | "wavelength" | "surface_curv" | "surface_thick" | "surface_diam" | "surface_conic" | "version";
  span: ZemaxSpan;
}

export type ZemaxStatementKind =
  | "VERS"
  | "NAME"
  | "TITLE"
  | "UNIT"
  | "ENPD"
  | "WAVM"
  | "WL"
  | "LEN"
  | "SURF"
  | "TYPE"
  | "CURV"
  | "RDY"
  | "DISZ"
  | "THI"
  | "GLAS"
  | "GLA"
  | "DIAM"
  | "CONI"
  | "STOP"
  | "GO"
  | "DIRECTIVE";

export interface ZemaxStatement {
  kind: ZemaxStatementKind;
  keyword: string;
  raw: string;
  span: ZemaxSpan;
}

export interface ZemaxEquation {
  lhs: string;
  rhsDescription: string;
  kind: "surface_power" | "paraxial_ray" | "total_power" | "focal_length" | "f_number" | "airy_radius";
  span: ZemaxSpan;
}

export interface ZemaxProgram {
  uri: string;
  format: ZemaxFormat;
  title: string;
  titleSpan: ZemaxSpan;
  version?: string | undefined;
  unit?: string | undefined;
  enpd?: number | undefined;
  enpdSpan?: ZemaxSpan | undefined;
  wavelengths: ZemaxWavelength[];
  surfaces: ZemaxSurface[];
  hasGo: boolean;
  parameters: ZemaxParameterDecl[];
  statements: ZemaxStatement[];
  equations: ZemaxEquation[];
  parseDiagnostics: ZemaxParseDiagnostic[];
}
