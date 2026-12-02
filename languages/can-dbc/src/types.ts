// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core data model for Vector CAN / CAN-FD Signal Databases (.dbc).
 */

export type DbcByteOrder = "intel" | "motorola";

export interface DbcRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface DbcNode {
  name: string;
  comment?: string | undefined;
  line?: number | undefined;
}

export interface DbcSignal {
  name: string;
  startBit: number;
  bitLength: number;
  byteOrder: DbcByteOrder;
  isSigned: boolean;
  factor: number;
  offset: number;
  min: number;
  max: number;
  unit: string;
  receivers: string[];
  muxIndicator?: "M" | number | undefined;
  valueTable?: Record<number, string> | undefined;
  comment?: string | undefined;
  line?: number | undefined;
}

export interface DbcMessage {
  id: number;
  rawId?: number | undefined;
  isExtended: boolean;
  name: string;
  dlc: number;
  transmitter: string;
  signals: DbcSignal[];
  comment?: string | undefined;
  line?: number | undefined;
}

export type DbcObjectType = "BU_" | "BO_" | "SG_" | "EV_" | "";

export interface DbcAttributeDef {
  objectType: DbcObjectType;
  name: string;
  valueType: string;
  min?: number | undefined;
  max?: number | undefined;
  enumValues?: string[] | undefined;
  defaultValue?: string | number | undefined;
  line?: number | undefined;
}

export interface DbcAttribute {
  name: string;
  objectType: DbcObjectType;
  targetName?: string | undefined;
  messageId?: number | undefined;
  isExtended?: boolean | undefined;
  signalName?: string | undefined;
  value: string | number;
  line?: number | undefined;
}

export interface DbcComment {
  objectType: DbcObjectType;
  targetName?: string | undefined;
  messageId?: number | undefined;
  isExtended?: boolean | undefined;
  signalName?: string | undefined;
  text: string;
  line?: number | undefined;
}

export interface DbcBitTiming {
  baudrate?: number | undefined;
  btr1?: number | undefined;
  btr2?: number | undefined;
}

export interface DbcDocument {
  filename?: string | undefined;
  version: string;
  newSymbols: string[];
  bitTiming?: DbcBitTiming | undefined;
  nodes: DbcNode[];
  messages: DbcMessage[];
  attributeDefs: DbcAttributeDef[];
  attributes: DbcAttribute[];
  comments: DbcComment[];
  baudrate: number;
  rawText?: string | undefined;
}
