// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gromacs — GROMACS (.mdp / .top / .itp) AST & Data Types.
 */

export interface GromacsRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface GromacsParam {
  key: string;
  normalizedKey: string;
  rawValue: string;
  values: string[];
  numericValues: number[];
  line: number;
  range: GromacsRange;
}

export interface GromacsMoleculeType {
  name: string;
  nrexcl: number;
  range: GromacsRange;
}

export interface GromacsAtom {
  nr: number;
  type: string;
  resnr: number;
  residue: string;
  atom: string;
  cgnr: number;
  charge: number;
  mass?: number | undefined;
  range: GromacsRange;
}

export interface GromacsSystemMolecule {
  name: string;
  count: number;
  range: GromacsRange;
}

export interface GromacsSection {
  name: string;
  rows: Array<{ tokens: string[]; line: number; range: GromacsRange }>;
  range: GromacsRange;
}

export interface GromacsInclude {
  path: string;
  line: number;
  range: GromacsRange;
}

export interface GromacsDocument {
  sourceFile?: string | undefined;
  kind: "mdp" | "top" | "mixed";
  params: Map<string, GromacsParam>;
  paramList: GromacsParam[];
  integrator?: string | undefined;
  dt?: number | undefined;
  nsteps?: number | undefined;
  tcoupl?: string | undefined;
  pcoupl?: string | undefined;
  coulombtype?: string | undefined;
  tcGrps?: string[] | undefined;
  tauT?: number[] | undefined;
  refT?: number[] | undefined;
  tauP?: number[] | undefined;
  refP?: number[] | undefined;
  compressibility?: number[] | undefined;
  rcoulomb?: number | undefined;
  rvdw?: number | undefined;
  constraints?: string | undefined;
  genTemp?: number | undefined;
  sections: GromacsSection[];
  moleculetypes: GromacsMoleculeType[];
  atoms: GromacsAtom[];
  systemName?: string | undefined;
  systemRange?: GromacsRange | undefined;
  molecules: GromacsSystemMolecule[];
  includes: GromacsInclude[];
}
