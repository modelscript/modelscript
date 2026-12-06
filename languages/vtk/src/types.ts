// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core Domain IR Types for Legacy ASCII VTK (`@modelscript/vtk`).
 */

export interface VtkSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

export type VtkDatasetType =
  "STRUCTURED_POINTS" | "STRUCTURED_GRID" | "RECTILINEAR_GRID" | "POLYDATA" | "UNSTRUCTURED_GRID";

export type VtkFormat = "ASCII" | "BINARY";

export type VtkCellGroupKeyword = "VERTICES" | "LINES" | "POLYGONS" | "TRIANGLE_STRIPS" | "CELLS";

export type VtkAttributeLocation = "POINT_DATA" | "CELL_DATA";

export interface VtkPoint {
  x: number;
  y: number;
  z: number;
}

export interface VtkCellGroup {
  keyword: VtkCellGroupKeyword;
  count: number;
  totalIntegers: number;
  parsedIntegerCount: number;
  cells: number[][];
  span: VtkSpan;
}

export interface VtkScalarField {
  kind: "SCALARS";
  name: string;
  dataType: string;
  numComp: number;
  lookupTable?: string | undefined;
  hasExplicitLookupTable: boolean;
  values: number[];
  location: VtkAttributeLocation;
  span: VtkSpan;
}

export interface VtkVectorField {
  kind: "VECTORS" | "NORMALS";
  name: string;
  dataType: string;
  values: [number, number, number][];
  location: VtkAttributeLocation;
  span: VtkSpan;
}

export interface VtkLookupTable {
  name: string;
  size?: number | undefined;
  values: number[][];
  span: VtkSpan;
}

export interface VtkParseDiagnostic {
  code: string;
  message: string;
  span: VtkSpan;
  severity: "error" | "warning";
}

export type VtkStatementKind =
  | "HEADER"
  | "TITLE"
  | "FORMAT"
  | "DATASET"
  | "DIMENSIONS"
  | "ORIGIN"
  | "SPACING"
  | "COORDINATES"
  | "POINTS"
  | "CELL_GROUP"
  | "CELL_TYPES"
  | "POINT_DATA"
  | "CELL_DATA"
  | "SCALARS"
  | "VECTORS"
  | "NORMALS"
  | "LOOKUP_TABLE";

export interface VtkStatement {
  kind: VtkStatementKind;
  keyword: string;
  summary: string;
  span: VtkSpan;
}

export interface VtkProgram {
  uri: string;
  version: string | null;
  title: string;
  format: VtkFormat | string | null;
  datasetType: VtkDatasetType | string | null;
  dimensions?: [number, number, number] | undefined;
  origin?: [number, number, number] | undefined;
  spacing?: [number, number, number] | undefined;
  xCoordinates: number[];
  yCoordinates: number[];
  zCoordinates: number[];
  declaredPointCount: number;
  points: VtkPoint[];
  pointDataType?: string | undefined;
  cellGroups: VtkCellGroup[];
  cellTypes: number[];
  declaredCellTypesCount: number;
  pointCount: number;
  cellCount: number;
  pointDataCount?: number | undefined;
  cellDataCount?: number | undefined;
  scalars: VtkScalarField[];
  vectors: VtkVectorField[];
  lookupTables: VtkLookupTable[];
  statements: VtkStatement[];
  parseDiagnostics: VtkParseDiagnostic[];
  headerSpan?: VtkSpan | undefined;
  titleSpan?: VtkSpan | undefined;
  formatSpan?: VtkSpan | undefined;
  datasetSpan?: VtkSpan | undefined;
  pointDataSpan?: VtkSpan | undefined;
  cellDataSpan?: VtkSpan | undefined;
  cellTypesSpan?: VtkSpan | undefined;
}
