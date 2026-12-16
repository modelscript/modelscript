// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cmg — CMG (IMEX / GEM / STARS) Reservoir Deck AST & Data Types.
 */

export interface CmgRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export type CmgSimulatorMode = "IMEX" | "GEM" | "STARS";

export type CmgUnitSystem = "SI" | "FIELD" | "LAB";

export interface CmgFractureSpacing {
  dx: number;
  dy: number;
  dz: number;
}

export interface CmgGrid {
  ni: number;
  nj: number;
  nk: number;
  di: number;
  dj: number;
  dk: number;
  poro: number;
  permI: number;
  permJ: number;
  permK: number;
  dualPorosity: boolean;
  dualPermeability: boolean;
  fractureSpacing?: CmgFractureSpacing | undefined;
  matrixPoro?: number | undefined;
  fracturePoro?: number | undefined;
  diArray?: number[] | undefined;
  djArray?: number[] | undefined;
  dkArray?: number[] | undefined;
  poroArray?: number[] | undefined;
  permIArray?: number[] | undefined;
  permJArray?: number[] | undefined;
  permKArray?: number[] | undefined;
  range?: CmgRange | undefined;
}

export interface CmgComponent {
  name: string;
  moleFraction: number;
  mw?: number | undefined;
  pc?: number | undefined;
  tc?: number | undefined;
  acentric?: number | undefined;
}

export interface CmgReaction {
  name: string;
  reactants: Record<string, number>;
  products: Record<string, number>;
  activationEnergy?: number | undefined;
  frequencyFactor?: number | undefined;
  enthalpy?: number | undefined;
  range?: CmgRange | undefined;
}

export interface CmgWellPerforation {
  i: number;
  j: number;
  k1: number;
  k2: number;
  wellIndex?: number | undefined;
  range?: CmgRange | undefined;
}

export interface CmgWell {
  name: string;
  type: "PRODUCER" | "INJECTOR";
  i: number;
  j: number;
  k1: number;
  k2: number;
  operateMode: "BHP" | "STO" | "STW" | "STG" | "STEAM";
  targetValue: number;
  steamQuality?: number | undefined;
  injTemp?: number | undefined;
  perforations?: CmgWellPerforation[] | undefined;
  range?: CmgRange | undefined;
}

export interface CmgUndefinedWellReference {
  wellName: string;
  keyword: string;
  range?: CmgRange | undefined;
}

export interface CmgDeck {
  title: string;
  mode: CmgSimulatorMode;
  units: CmgUnitSystem;
  grid: CmgGrid;
  eos?: "PR" | "SRK" | undefined;
  components: CmgComponent[];
  reactions: CmgReaction[];
  initialPressure: number;
  initialTemp: number;
  initialSwat: number;
  tempUnit?: "C" | "F" | "K" | undefined;
  rockHeatCapacity?: number | undefined;
  wells: Map<string, CmgWell>;
  dates: string[];
  rawKeywords: string[];
  undefinedWellReferences?: CmgUndefinedWellReference[] | undefined;
  sourceFile?: string | undefined;
}
