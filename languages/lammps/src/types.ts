// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lammps — LAMMPS Molecular Dynamics Script AST & Data Types.
 */

export interface LammpsRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export type LammpsUnitsStyle = "lj" | "real" | "metal" | "si" | "cgs" | "electron" | "micro" | "nano" | string;

export interface LammpsPairStyle {
  style: string;
  args: string[];
  cutoff?: number | undefined;
  range?: LammpsRange | undefined;
}

export interface LammpsPairCoeff {
  typeI: string;
  typeJ: string;
  args: string[];
  epsilon?: number | undefined;
  sigma?: number | undefined;
  cutoff?: number | undefined;
  range?: LammpsRange | undefined;
}

export interface LammpsFix {
  id: string;
  group: string;
  style: string;
  args: string[];
  targetTemp?: number | undefined;
  targetPress?: number | undefined;
  tempDamp?: number | undefined;
  pressDamp?: number | undefined;
  range?: LammpsRange | undefined;
}

export interface LammpsVariable {
  name: string;
  style: string;
  expression: string;
  numericValue?: number | undefined;
  range?: LammpsRange | undefined;
}

export interface LammpsCompute {
  id: string;
  group: string;
  style: string;
  args: string[];
  range?: LammpsRange | undefined;
}

export interface LammpsCommand {
  name: string;
  args: string[];
  line: number;
  range: LammpsRange;
}

export interface LammpsDocument {
  sourceFile?: string | undefined;
  units: LammpsUnitsStyle;
  unitsExplicit: boolean;
  unitsRange?: LammpsRange | undefined;
  atomStyle?: string | undefined;
  atomStyleRange?: LammpsRange | undefined;
  dimension?: number | undefined;
  boundary?: string[] | undefined;
  pairStyle?: LammpsPairStyle | undefined;
  pairCoeffs: LammpsPairCoeff[];
  fixes: LammpsFix[];
  masses: Map<number, { value: number; range?: LammpsRange | undefined }>;
  variables: Map<string, LammpsVariable>;
  computes: Map<string, LammpsCompute>;
  initialTemperature?: number | undefined;
  timestep?: { value: number; range?: LammpsRange | undefined } | undefined;
  thermo?: { every: number; range?: LammpsRange | undefined } | undefined;
  thermoStyle?: string[] | undefined;
  runs: Array<{ steps: number; range?: LammpsRange | undefined }>;
  minimizes: Array<{ etol: number; ftol: number; maxiter: number; maxeval: number; range?: LammpsRange | undefined }>;
  commands: LammpsCommand[];
}
