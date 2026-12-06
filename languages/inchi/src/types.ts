// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/inchi — IUPAC InChI, SMARTS, and Reaction SMIRKS AST & Data Types.
 */

export interface InchiRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export type InchiEntryKind = "inchi" | "smarts" | "smirks";

export type InchiFormulaCounts = Record<string, number>;

export interface InchiLayer {
  prefix: string;
  raw: string;
  value: string;
}

export interface InchiRecord {
  kind: "inchi";
  raw: string;
  name?: string | undefined;
  prefix: string;
  version: string;
  isStandard: boolean;
  hasFormulaSeparator: boolean;
  formula: string;
  formulaValid: boolean;
  atomCounts: InchiFormulaCounts;
  formalCharge: number;
  protonBalance: number;
  layers: InchiLayer[];
  inchiKey?: string | undefined;
  auxInfo?: string | undefined;
  range: InchiRange;
}

export interface SmartsAtomNode {
  index: number;
  element: string;
  atomicNumber?: number | undefined;
  aromatic: boolean;
  formalCharge: number;
  implicitH: number;
  atomMap?: number | undefined;
  raw: string;
}

export interface SmartsRecord {
  kind: "smarts";
  raw: string;
  name?: string | undefined;
  pattern: string;
  atoms: SmartsAtomNode[];
  atomCounts: InchiFormulaCounts;
  formalCharge: number;
  unbalancedBrackets: boolean;
  unbalancedParens: boolean;
  unclosedRings: number[];
  range: InchiRange;
}

export interface SmirksRecord {
  kind: "smirks";
  raw: string;
  name?: string | undefined;
  reactantsRaw: string;
  agentsRaw?: string | undefined;
  productsRaw: string;
  reactants: SmartsRecord;
  agents?: SmartsRecord | undefined;
  products: SmartsRecord;
  atomMapIds: number[];
  atomCounts: InchiFormulaCounts;
  formalCharge: number;
  range: InchiRange;
}

export type InchiEntry = InchiRecord | SmartsRecord | SmirksRecord;

export interface InchiDocument {
  sourceFile?: string | undefined;
  entries: InchiEntry[];
  inchis: InchiRecord[];
  smarts: SmartsRecord[];
  smirks: SmirksRecord[];
  inchiKeys: string[];
}
