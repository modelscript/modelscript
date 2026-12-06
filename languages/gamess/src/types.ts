// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain IR types for GAMESS / MOPAC quantum chemistry input decks (`@modelscript/gamess`).
 */

export interface GamessSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine: number;
  endCol: number;
}

export type GamessFormat = "gamess" | "mopac" | "zmat";

export type GamessParamValueType = "number" | "integer" | "boolean" | "string";

export interface GamessParamAssignment {
  name: string;
  rawValue: string;
  numericValue?: number | undefined;
  booleanValue?: boolean | undefined;
  valueType: GamessParamValueType;
  group: string;
  span: GamessSpan;
}

export interface GamessNamelistGroup {
  name: string;
  params: GamessParamAssignment[];
  isDataBlock: boolean;
  closed: boolean;
  span: GamessSpan;
}

export interface GamessMopacKeyword {
  name: string;
  rawValue?: string | undefined;
  numericValue?: number | undefined;
  span: GamessSpan;
}

export interface GamessSymmetrySpec {
  group: string;
  order?: number | undefined;
  span: GamessSpan;
}

export interface GamessAtomCoord {
  index: number;
  symbol: string;
  atomicNumber: number;
  nuclearCharge?: number | undefined;
  atomicMass: number;
  symmetryMultiplicity: number;
  coordKind: "cartesian" | "zmatrix";
  x: number;
  y: number;
  z: number;
  bondLength?: number | undefined;
  bondAngle?: number | undefined;
  dihedral?: number | undefined;
  optFlags?: [number, number, number] | undefined;
  connectivity?: [number, number, number] | undefined;
  span: GamessSpan;
}

export interface GamessComment {
  text: string;
  span: GamessSpan;
}

export interface GamessParseDiagnostic {
  code: number;
  id: string;
  rule: string;
  message: string;
  span: GamessSpan;
}

export interface GamessProgram {
  name: string;
  uri: string;
  format: GamessFormat;
  title: string;
  groups: GamessNamelistGroup[];
  mopacKeywords: GamessMopacKeyword[];
  params: GamessParamAssignment[];
  symmetry?: GamessSymmetrySpec | undefined;
  atoms: GamessAtomCoord[];
  comments: GamessComment[];
  parseDiagnostics: GamessParseDiagnostic[];
  uniqueAtomCount: number;
  effectiveAtomCount: number;
  totalNuclearCharge: number;
  charge: number;
  multiplicity: number;
  electronCount: number;
  molecularMass: number;
  span: GamessSpan;
}
