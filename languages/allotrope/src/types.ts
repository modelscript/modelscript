// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/allotrope — Allotrope Simple Model (ASM) AST & Data Types.
 */

export interface AllotropeRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface AllotropeQuantityValue {
  name: string;
  value: number;
  unit: string;
  range?: AllotropeRange | undefined;
}

export interface AllotropePeak {
  identifier?: string | undefined;
  index?: number | undefined;
  compoundName?: string | undefined;
  retentionTime?: AllotropeQuantityValue | undefined;
  peakArea?: AllotropeQuantityValue | undefined;
  peakHeight?: AllotropeQuantityValue | undefined;
  relativePeakArea?: AllotropeQuantityValue | undefined;
  peakWidth?: AllotropeQuantityValue | undefined;
  range?: AllotropeRange | undefined;
}

export interface AllotropeDataCube {
  name: string;
  label?: string | undefined;
  dimensions: number[];
  measures: number[];
  unit?: string | undefined;
  range?: AllotropeRange | undefined;
}

export type AllotropeTechnique = "chromatography" | "spectrometry" | "bioreactor" | "analytical";

export interface AllotropeMeasurementChannel {
  measurementId: string;
  technique: AllotropeTechnique;
  measurementTime?: string | undefined;
  sampleId?: string | undefined;
  deviceType?: string | undefined;
  detectionType?: string | undefined;
  quantities: Map<string, AllotropeQuantityValue>;
  peaks: AllotropePeak[];
  hasPeakList: boolean;
  dataCubes: AllotropeDataCube[];
  range?: AllotropeRange | undefined;
}

export interface AllotropeMeasurementAggregate {
  aggregateId: string;
  techniqueKey?: string | undefined;
  measurements: AllotropeMeasurementChannel[];
  range?: AllotropeRange | undefined;
}

export interface AllotropeDeviceControl {
  deviceType?: string | undefined;
  productManufacturer?: string | undefined;
  modelNumber?: string | undefined;
  serialNumber?: string | undefined;
}

export interface AllotropeDocument {
  asmManifest?: string | undefined;
  hasAsmManifest: boolean;
  hasMeasurementAggregate: boolean;
  techniqueKey?: string | undefined;
  deviceControl?: AllotropeDeviceControl | undefined;
  aggregates: AllotropeMeasurementAggregate[];
  measurements: AllotropeMeasurementChannel[];
  rawKeys: string[];
  parseErrors: string[];
  sourceFile?: string | undefined;
}
