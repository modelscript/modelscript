// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/autoprotocol — Autoprotocol Liquid-Handling & Thermal Protocol Types.
 */

export interface AutoprotocolRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export interface AutoprotocolRef {
  name: string;
  type?: string | undefined;
  id?: string | undefined;
  isNew?: boolean | undefined;
  discard?: boolean | undefined;
  storeWhere?: string | undefined;
  initialVolumeUl?: number | undefined;
  initialTemperatureC?: number | undefined;
  range?: AutoprotocolRange | undefined;
}

export interface AutoprotocolTransfer {
  from: string;
  fromContainer: string;
  fromWell: string;
  to: string;
  toContainer: string;
  toWell: string;
  volumeUl?: number | undefined;
  rawVolume?: string | number | undefined;
}

export interface AutoprotocolDispenseColumn {
  column: number;
  volumeUl?: number | undefined;
  rawVolume?: string | number | undefined;
}

export interface AutoprotocolThermocycleStep {
  temperatureC?: number | undefined;
  rawTemperature?: string | number | undefined;
  durationS?: number | undefined;
  rawDuration?: string | number | undefined;
}

export interface AutoprotocolThermocycleGroup {
  cycles: number;
  steps: AutoprotocolThermocycleStep[];
}

export type AutoprotocolOp = "pipette" | "dispense" | "incubate" | "thermocycle" | "spin" | "absorbance" | string;

export interface AutoprotocolInstruction {
  op: AutoprotocolOp;
  index: number;
  object?: string | undefined;
  referencedContainers: string[];
  transfers?: AutoprotocolTransfer[] | undefined;
  dispenseColumns?: AutoprotocolDispenseColumn[] | undefined;
  reagent?: string | undefined;
  volumeUl?: number | undefined;
  rawVolume?: string | number | undefined;
  durationS?: number | undefined;
  rawDuration?: string | number | undefined;
  temperatureC?: number | undefined;
  rawTemperature?: string | number | undefined;
  lidTemperatureC?: number | undefined;
  where?: string | undefined;
  shaking?: boolean | undefined;
  accelerationG?: number | undefined;
  wavelengthNm?: number | undefined;
  wells?: string[] | undefined;
  dataref?: string | undefined;
  groups?: AutoprotocolThermocycleGroup[] | undefined;
  range?: AutoprotocolRange | undefined;
}

export interface AutoprotocolDocument {
  sourceFile?: string | undefined;
  refs: Map<string, AutoprotocolRef>;
  instructions: AutoprotocolInstruction[];
  parseError?: string | undefined;
}
