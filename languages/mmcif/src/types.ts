// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/mmcif — PDBx/mmCIF (.cif / .mmcif) AST & Structural Data Types.
 */

export interface MmcifRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface MmcifDataBlock {
  id: string;
  line: number;
  range: MmcifRange;
}

export interface MmcifDataItem {
  tag: string;
  value: string;
  line: number;
  range: MmcifRange;
}

export interface MmcifLoopTable {
  tags: string[];
  rows: string[][];
  rowRanges: MmcifRange[];
  hasColumnMismatch: boolean;
  startLine: number;
  range: MmcifRange;
}

export interface MmcifAtomSite {
  groupPdb: string;
  id: number;
  typeSymbol: string;
  labelAtomId: string;
  labelCompId: string;
  labelAsymId: string;
  labelEntityId: string;
  labelSeqId?: number | undefined;
  authAsymId?: string | undefined;
  x: number;
  y: number;
  z: number;
  occupancy?: number | undefined;
  bIsoOrEquiv?: number | undefined;
  range: MmcifRange;
}

export interface MmcifMalformedAtomSite {
  atomId: string;
  field: string;
  rawValue: string;
  range: MmcifRange;
}

export interface MmcifEntity {
  id: string;
  type?: string | undefined;
  description?: string | undefined;
  formulaWeight?: number | undefined;
  numMolecules?: number | undefined;
  range: MmcifRange;
}

export interface MmcifChemComp {
  id: string;
  name?: string | undefined;
  type?: string | undefined;
  formula?: string | undefined;
  formulaWeight?: number | undefined;
  range: MmcifRange;
}

export interface MmcifDocument {
  sourceFile?: string | undefined;
  hasDataHeader: boolean;
  dataBlocks: MmcifDataBlock[];
  entryId?: string | undefined;
  items: Map<string, MmcifDataItem>;
  loops: MmcifLoopTable[];
  atoms: MmcifAtomSite[];
  malformedAtoms: MmcifMalformedAtomSite[];
  entities: MmcifEntity[];
  chemComps: MmcifChemComp[];
  declaredChains: Set<string>;
}
