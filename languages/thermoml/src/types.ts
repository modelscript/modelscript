// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/thermoml — IUPAC ThermoML XML AST & Data Types.
 *
 * Models IUPAC ThermoML <DataReport> documents containing <Citation>,
 * <Compound>, and <PureOrMixtureData> datasets with <Component>, <Property>,
 * <Variable>, <NumValues>, and <CombinedUncertainty>.
 */

export interface ThermoMLRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface ThermoMLCitation {
  title?: string | undefined;
  authors: string[];
  publication?: string | undefined;
  year?: number | undefined;
  doi?: string | undefined;
}

export interface ThermoMLCompound {
  orgNum: number;
  commonNames: string[];
  formula?: string | undefined;
  standardInChI?: string | undefined;
  standardInChIKey?: string | undefined;
  casrn?: string | undefined;
  range?: ThermoMLRange | undefined;
}

export interface ThermoMLComponentRef {
  orgNum: number;
  sampleNumber?: number | undefined;
  range?: ThermoMLRange | undefined;
}

export interface ThermoMLUncertainty {
  assessNum?: number | undefined;
  evaluator?: string | undefined;
  evalMethod?: string | undefined;
  confidenceLevel?: number | undefined;
  expandedUncertainty?: number | undefined;
  standardUncertainty?: number | undefined;
  range?: ThermoMLRange | undefined;
}

export interface ThermoMLProperty {
  propNumber: number;
  propGroup?: string | undefined;
  propName: string;
  phase?: string | undefined;
  combinedUncertainty?: ThermoMLUncertainty | undefined;
  range?: ThermoMLRange | undefined;
}

export type ThermoMLVariableKind = "temperature" | "pressure" | "mole-fraction" | "mass-fraction" | "other";

export interface ThermoMLVariable {
  varNumber: number;
  varName: string;
  varKind: ThermoMLVariableKind;
  phase?: string | undefined;
  componentOrgNum?: number | undefined;
  range?: ThermoMLRange | undefined;
}

export interface ThermoMLVariableValue {
  varNumber: number;
  value: number;
  digits?: number | undefined;
  range?: ThermoMLRange | undefined;
}

export interface ThermoMLPropertyValue {
  propNumber: number;
  value: number;
  digits?: number | undefined;
  uncertainty?: number | undefined;
  uncertaintyAssessNum?: number | undefined;
  range?: ThermoMLRange | undefined;
}

export interface ThermoMLNumValues {
  variableValues: ThermoMLVariableValue[];
  propertyValues: ThermoMLPropertyValue[];
  range?: ThermoMLRange | undefined;
}

export interface ThermoMLPureOrMixtureData {
  dataNumber: number;
  components: ThermoMLComponentRef[];
  properties: ThermoMLProperty[];
  variables: ThermoMLVariable[];
  numValues: ThermoMLNumValues[];
  range?: ThermoMLRange | undefined;
}

export interface ThermoMLDataReport {
  hasDataReportElement: boolean;
  versionMajor?: number | undefined;
  versionMinor?: number | undefined;
  citation: ThermoMLCitation;
  compounds: ThermoMLCompound[];
  pureOrMixtureData: ThermoMLPureOrMixtureData[];
  range?: ThermoMLRange | undefined;
}

export interface ThermoMLDocument {
  report: ThermoMLDataReport;
  sourceFile?: string | undefined;
}
