// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dwsim — DWSIM XML Flowsheet AST & Data Types.
 *
 * Models DWSIM <DWSIM_Simulation_Data> flowsheets containing Compounds,
 * PropertyPackages, SimulationObjects (MaterialStreams, EnergyStreams,
 * UnitOperations), and topological Connections.
 */

export interface DwsimRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface DwsimCompound {
  name: string;
  casNumber?: string | undefined;
  molarWeight?: number | undefined;
  criticalTempK?: number | undefined;
  criticalPressurePa?: number | undefined;
  range?: DwsimRange | undefined;
}

export interface DwsimPropertyPackage {
  id: string;
  name: string;
  packageType: string;
  compounds: string[];
  range?: DwsimRange | undefined;
}

export interface DwsimMaterialStream {
  id: string;
  name: string;
  tag?: string | undefined;
  objectType: string;
  temperatureK?: number | undefined;
  pressurePa?: number | undefined;
  massFlowKgS?: number | undefined;
  molarFlowMolS?: number | undefined;
  enthalpyJkg?: number | undefined;
  specificHeatJkgK?: number | undefined;
  composition: Map<string, number>;
  propertyPackageRef?: string | undefined;
  range?: DwsimRange | undefined;
}

export interface DwsimEnergyStream {
  id: string;
  name: string;
  tag?: string | undefined;
  objectType: string;
  energyFlowW?: number | undefined;
  range?: DwsimRange | undefined;
}

export interface DwsimUnitOperation {
  id: string;
  name: string;
  tag?: string | undefined;
  unitType: string;
  propertyPackageRef?: string | undefined;
  inletStreamIds: string[];
  outletStreamIds: string[];
  energyStreamIds: string[];
  heatDutyW?: number | undefined;
  pressureDropPa?: number | undefined;
  outletTemperatureK?: number | undefined;
  outletPressurePa?: number | undefined;
  efficiency?: number | undefined;
  range?: DwsimRange | undefined;
}

export interface DwsimConnection {
  id?: string | undefined;
  fromId: string;
  toId: string;
  streamId?: string | undefined;
  kind: "material" | "energy";
  range?: DwsimRange | undefined;
}

export interface DwsimSimulationInfo {
  simulationName?: string | undefined;
  buildVersion?: string | undefined;
  date?: string | undefined;
  author?: string | undefined;
}

export interface DwsimFlowsheetModel {
  id: string;
  name?: string | undefined;
  hasSimulationDataElement: boolean;
  info: DwsimSimulationInfo;
  compounds: DwsimCompound[];
  propertyPackages: DwsimPropertyPackage[];
  materialStreams: DwsimMaterialStream[];
  energyStreams: DwsimEnergyStream[];
  unitOperations: DwsimUnitOperation[];
  connections: DwsimConnection[];
  range?: DwsimRange | undefined;
}

export interface DwsimDocument {
  model: DwsimFlowsheetModel;
  sourceFile?: string | undefined;
}
