// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pharmml — DDMoRe PharmML (Pharmacometrics Markup Language) AST & Data Types.
 */

export interface PharmmlRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface PharmmlVariabilityLevel {
  id: string;
  referenceLevel?: string | undefined;
  type?: string | undefined;
  range?: PharmmlRange | undefined;
}

export interface PharmmlVariabilityModel {
  id: string;
  type: string;
  levels: PharmmlVariabilityLevel[];
  range?: PharmmlRange | undefined;
}

export interface PharmmlParameter {
  symbId: string;
  kind: "population" | "individual" | "simple" | "random";
  value?: number | undefined;
  formula?: string | undefined;
  referencedSymbols: string[];
  variabilityLevelRef?: string | undefined;
  units?: string | undefined;
  range?: PharmmlRange | undefined;
}

export interface PharmmlParameterModel {
  blkId: string;
  parameters: Map<string, PharmmlParameter>;
  range?: PharmmlRange | undefined;
}

export interface PharmmlVariable {
  symbId: string;
  symbolType: string;
  isDerivative: boolean;
  independentVariable?: string | undefined;
  initialCondition?: number | undefined;
  initialConditionFormula?: string | undefined;
  formula?: string | undefined;
  referencedSymbols: string[];
  units?: string | undefined;
  range?: PharmmlRange | undefined;
}

export interface PharmmlStructuralModel {
  blkId: string;
  variables: Map<string, PharmmlVariable>;
  derivativeVariables: Map<string, PharmmlVariable>;
  range?: PharmmlRange | undefined;
}

export interface PharmmlObservation {
  symbId: string;
  type: "continuous" | "discrete";
  outputRef?: string | undefined;
  errorModel?: string | undefined;
  residualErrorRef?: string | undefined;
  referencedSymbols: string[];
  range?: PharmmlRange | undefined;
}

export interface PharmmlObservationModel {
  blkId: string;
  observations: Map<string, PharmmlObservation>;
  range?: PharmmlRange | undefined;
}

export interface PharmmlIntervention {
  oid: string;
  route: "bolus" | "infusion" | "oral" | "other";
  doseAmount?: number | undefined;
  dosingTimes: number[];
  duration?: number | undefined;
  targetVariable?: string | undefined;
  range?: PharmmlRange | undefined;
}

export interface PharmmlArm {
  id: string;
  size?: number | undefined;
  interventionRefs: string[];
  observationTimes: number[];
  range?: PharmmlRange | undefined;
}

export interface PharmmlTrialDesign {
  arms: PharmmlArm[];
  interventions: Map<string, PharmmlIntervention>;
  observationTimes: number[];
  range?: PharmmlRange | undefined;
}

export interface PharmmlModelDefinition {
  id: string;
  name?: string | undefined;
  variabilityModels: PharmmlVariabilityModel[];
  parameterModels: PharmmlParameterModel[];
  structuralModels: PharmmlStructuralModel[];
  observationModels: PharmmlObservationModel[];
  range?: PharmmlRange | undefined;
}

export interface PharmmlDocument {
  writtenVersion: string;
  name?: string | undefined;
  modelDefinition: PharmmlModelDefinition;
  trialDesign?: PharmmlTrialDesign | undefined;
  sourceFile?: string | undefined;
}
