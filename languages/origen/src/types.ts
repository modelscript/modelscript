// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain IR types for ORNL ORIGEN / ORIGEN2 (1973, Oak Ridge National Laboratory).
 */

export interface OrigenSpan {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
  endLine?: number | undefined;
  endCol?: number | undefined;
}

export type OrigenCardKind = "TIT" | "BAS" | "LIB" | "PHO" | "INP" | "IRP" | "DEC" | "OUT" | "OPTL" | "END";

export interface OrigenTitleCard {
  kind: "TIT";
  text: string;
  span: OrigenSpan;
}

export interface OrigenBasisCard {
  kind: "BAS";
  text: string;
  span: OrigenSpan;
}

export interface OrigenNumericCard {
  kind: "LIB" | "PHO" | "INP" | "OUT" | "OPTL" | "END";
  values: number[];
  span: OrigenSpan;
}

export interface OrigenIrpCard {
  kind: "IRP";
  time: number;
  powerOrFlux: number;
  inVector: number;
  outVector: number;
  timeUnit: number;
  option: number;
  values: number[];
  span: OrigenSpan;
}

export interface OrigenDecCard {
  kind: "DEC";
  time: number;
  inVector: number;
  outVector: number;
  timeUnit: number;
  option: number;
  values: number[];
  span: OrigenSpan;
}

export type OrigenControlCard = OrigenTitleCard | OrigenBasisCard | OrigenNumericCard | OrigenIrpCard | OrigenDecCard;

export interface OrigenNuclideDecl {
  zai: number;
  zaiText: string;
  name: string;
  symbol: string;
  z: number;
  a: number;
  m: number;
  amount: number;
  extraValues: number[];
  span: OrigenSpan;
  zaiSpan: OrigenSpan;
}

export interface OrigenDecayEquation {
  nuclideSymbol: string;
  zai: number;
  halfLifeDays: number;
  decayConstant: number;
  initialAmount: number;
  span: OrigenSpan;
}

export interface OrigenComment {
  text: string;
  span: OrigenSpan;
}

export interface OrigenParseDiagnostic {
  code: string;
  numericCode: number;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  span: OrigenSpan;
}

export interface OrigenProgram {
  uri: string;
  title: string;
  basis?: string | undefined;
  cards: OrigenControlCard[];
  nuclides: OrigenNuclideDecl[];
  irradiationSteps: OrigenIrpCard[];
  decaySteps: OrigenDecCard[];
  equations: OrigenDecayEquation[];
  hasEnd: boolean;
  hasOut: boolean;
  comments: OrigenComment[];
  parseDiagnostics: OrigenParseDiagnostic[];
}
