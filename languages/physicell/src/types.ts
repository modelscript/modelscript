// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/physicell — PhysiCell / MultiCellDS XML AST & Data Types.
 */

export interface PhysiCellRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface PhysiCellDomain {
  xMin?: number | undefined;
  xMax?: number | undefined;
  yMin?: number | undefined;
  yMax?: number | undefined;
  zMin?: number | undefined;
  zMax?: number | undefined;
  dx?: number | undefined;
  dy?: number | undefined;
  dz?: number | undefined;
  use2D?: boolean | undefined;
  range?: PhysiCellRange | undefined;
}

export interface PhysiCellOverall {
  maxTime?: number | undefined;
  timeUnits?: string | undefined;
  spaceUnits?: string | undefined;
  dtDiffusion?: number | undefined;
  dtMechanics?: number | undefined;
  dtPhenotype?: number | undefined;
  ompNumThreads?: number | undefined;
  range?: PhysiCellRange | undefined;
}

export interface PhysiCellSubstrate {
  id: string;
  name: string;
  units?: string | undefined;
  diffusionCoefficient?: number | undefined;
  decayRate?: number | undefined;
  initialCondition?: number | undefined;
  dirichletBoundaryEnabled?: boolean | undefined;
  dirichletBoundaryValue?: number | undefined;
  range?: PhysiCellRange | undefined;
}

export interface PhysiCellCyclePhaseRate {
  startIndex: number;
  endIndex: number;
  rate: number;
  fixedDuration?: boolean | undefined;
}

export interface PhysiCellCycle {
  code?: string | undefined;
  name?: string | undefined;
  phaseTransitionRates: PhysiCellCyclePhaseRate[];
}

export interface PhysiCellDeathModel {
  code?: string | undefined;
  name: string;
  deathRate?: number | undefined;
  range?: PhysiCellRange | undefined;
}

export interface PhysiCellMotility {
  speed?: number | undefined;
  persistenceTime?: number | undefined;
  migrationBias?: number | undefined;
  enabled?: boolean | undefined;
  use2D?: boolean | undefined;
  chemotaxisEnabled?: boolean | undefined;
  chemotaxisSubstrate?: string | undefined;
}

export interface PhysiCellSecretion {
  substrateName: string;
  secretionRate?: number | undefined;
  secretionTarget?: number | undefined;
  uptakeRate?: number | undefined;
  netExportRate?: number | undefined;
}

export interface PhysiCellCellDefinition {
  id: string;
  name: string;
  parentType?: string | undefined;
  initialPopulation?: number | undefined;
  volumeTotal?: number | undefined;
  cycle?: PhysiCellCycle | undefined;
  deathModels: PhysiCellDeathModel[];
  motility?: PhysiCellMotility | undefined;
  secretions: PhysiCellSecretion[];
  range?: PhysiCellRange | undefined;
}

export interface PhysiCellUserParameter {
  name: string;
  value: string;
  numericValue?: number | undefined;
  units?: string | undefined;
  type?: string | undefined;
  range?: PhysiCellRange | undefined;
}

export interface PhysiCellDocument {
  hasPhysiCellRoot: boolean;
  rootTagName?: string | undefined;
  version?: string | undefined;
  domain?: PhysiCellDomain | undefined;
  overall?: PhysiCellOverall | undefined;
  substrates: PhysiCellSubstrate[];
  cellDefinitions: PhysiCellCellDefinition[];
  userParameters: Map<string, PhysiCellUserParameter>;
  range?: PhysiCellRange | undefined;
  sourceFile?: string | undefined;
}
