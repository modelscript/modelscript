// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for UC Berkeley SAP IV / SAP2000
 * structural finite-element input models (`.s2k`, `.sap`, `.sap4`).
 */

export interface SapSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export interface SapParseDiagnostic {
  code: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: SapSpan;
}

export interface SapField {
  key: string;
  raw: string;
  value: string | number | boolean;
  isNumber: boolean;
  isQuoted: boolean;
  span: SapSpan;
}

export interface SapTableRow {
  tableName: string;
  fields: Record<string, SapField>;
  orderedFields: SapField[];
  span: SapSpan;
}

export interface SapTableBlock {
  name: string;
  rows: SapTableRow[];
  span: SapSpan;
}

export interface SapJointRestraints {
  u1: boolean;
  u2: boolean;
  u3: boolean;
  r1: boolean;
  r2: boolean;
  r3: boolean;
}

export interface SapJoint {
  id: string;
  x: number;
  y: number;
  z: number;
  coordSys?: string | undefined;
  coordType?: string | undefined;
  restraints?: SapJointRestraints | undefined;
  span: SapSpan;
}

export interface SapFrameElement {
  id: string;
  jointI: string;
  jointJ: string;
  section?: string | undefined;
  material?: string | undefined;
  isCurved?: boolean | undefined;
  span: SapSpan;
}

export interface SapMaterial {
  name: string;
  type?: string | undefined;
  e1: number;
  g12?: number | undefined;
  u12?: number | undefined;
  a1?: number | undefined;
  unitWeight?: number | undefined;
  unitMass?: number | undefined;
  span: SapSpan;
}

export interface SapLoadPattern {
  name: string;
  designType?: string | undefined;
  selfWtMultiplier?: number | undefined;
  span: SapSpan;
}

export interface SapNodalLoad {
  joint: string;
  loadPat: string;
  f1: number;
  f2: number;
  f3: number;
  m1: number;
  m2: number;
  m3: number;
  span: SapSpan;
}

export interface SapControlInfo {
  programName?: string | undefined;
  version?: string | undefined;
  currUnits?: string | undefined;
  heading?: string | undefined;
}

export interface SapClassicCard {
  keyword: string;
  args: string[];
  raw: string;
  span: SapSpan;
}

export interface SapComment {
  text: string;
  span: SapSpan;
}

export interface SapProgram {
  uri: string;
  format: "sap2000" | "sap4" | "mixed";
  hasEndTableData: boolean;
  control: SapControlInfo;
  tables: SapTableBlock[];
  joints: SapJoint[];
  frames: SapFrameElement[];
  materials: SapMaterial[];
  loadPatterns: SapLoadPattern[];
  nodalLoads: SapNodalLoad[];
  classicCards: SapClassicCard[];
  comments: SapComment[];
  parseDiagnostics: SapParseDiagnostic[];
}

export type SapDocument = SapProgram;
