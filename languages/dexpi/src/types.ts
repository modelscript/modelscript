// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dexpi — DEXPI / Proteus XML P&ID AST & Data Types.
 *
 * Conforms to DEXPI P&ID (Proteus XML Schema) for process plant equipment,
 * nozzles, piping network systems, piping segments, and process instruments.
 */

export interface DexpiRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface DexpiGenericAttribute {
  name: string;
  value: string;
  units?: string | undefined;
  format?: string | undefined;
}

export interface DexpiNozzle {
  id: string;
  tagName?: string | undefined;
  componentClass?: string | undefined;
  nominalDiameterMm?: number | undefined;
  nominalPressureBar?: number | undefined;
  attributes: Map<string, DexpiGenericAttribute>;
  range?: DexpiRange | undefined;
}

export interface DexpiEquipment {
  id: string;
  tagName: string;
  componentClass: string;
  componentClassUri?: string | undefined;
  nozzles: DexpiNozzle[];
  attributes: Map<string, DexpiGenericAttribute>;
  designPressureBar?: number | undefined;
  designTemperatureC?: number | undefined;
  nominalFlowM3h?: number | undefined;
  volumeM3?: number | undefined;
  range?: DexpiRange | undefined;
}

export interface DexpiConnection {
  fromId?: string | undefined;
  fromNode?: string | undefined;
  toId?: string | undefined;
  toNode?: string | undefined;
  range?: DexpiRange | undefined;
}

export interface DexpiPipingSegment {
  id: string;
  tagName?: string | undefined;
  componentClass: string;
  nominalDiameterMm?: number | undefined;
  operatingPressureBar?: number | undefined;
  operatingTemperatureC?: number | undefined;
  designFlowM3h?: number | undefined;
  connection?: DexpiConnection | undefined;
  attributes: Map<string, DexpiGenericAttribute>;
  range?: DexpiRange | undefined;
}

export interface DexpiPipingNetworkSystem {
  id: string;
  tagName: string;
  componentClass: string;
  fluidCode?: string | undefined;
  segments: DexpiPipingSegment[];
  attributes: Map<string, DexpiGenericAttribute>;
  range?: DexpiRange | undefined;
}

export interface DexpiInstrument {
  id: string;
  tagName: string;
  componentClass: string;
  measuredVariable?: string | undefined;
  processEquipmentRef?: string | undefined;
  attributes: Map<string, DexpiGenericAttribute>;
  range?: DexpiRange | undefined;
}

export interface DexpiPlantInformation {
  application?: string | undefined;
  schemaVersion?: string | undefined;
  date?: string | undefined;
  discipline?: string | undefined;
  units?: string | undefined;
}

export interface DexpiPlantModel {
  id: string;
  name?: string | undefined;
  hasPlantModelElement: boolean;
  plantInfo: DexpiPlantInformation;
  equipment: DexpiEquipment[];
  pipingSystems: DexpiPipingNetworkSystem[];
  instruments: DexpiInstrument[];
  range?: DexpiRange | undefined;
}

export interface DexpiDocument {
  model: DexpiPlantModel;
  sourceFile?: string | undefined;
}
