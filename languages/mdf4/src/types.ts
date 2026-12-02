// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core data model for ASAM MDF 4.x (.mf4, .mdf) measurement files.
 */

export type Mdf4ChannelType = "value" | "master" | "virtual_master" | "sync";

export type Mdf4DataType =
  | "uint_le"
  | "uint_be"
  | "int_le"
  | "int_be"
  | "float_le"
  | "float_be"
  | "string_latin1"
  | "string_utf8"
  | "byte_array";

export type Mdf4ConversionKind = "identity" | "linear" | "rational" | "table";

export interface Mdf4Conversion {
  kind: Mdf4ConversionKind;
  coefficients: number[];
  rawType?: number | undefined;
  unit?: string | undefined;
}

export interface Mdf4ChannelData {
  times: Float64Array;
  values: Float64Array;
  rawBytes?: Uint8Array[] | undefined;
}

export interface Mdf4Channel {
  name: string;
  unit: string;
  dataType: Mdf4DataType;
  bitOffset: number;
  bitCount: number;
  byteOffset?: number | undefined;
  channelType: Mdf4ChannelType;
  syncType?: number | undefined;
  flags?: number | undefined;
  conversion: Mdf4Conversion;
  conversionInvalid?: boolean | undefined;
  conversionErrorDetail?: string | undefined;
  data?: Mdf4ChannelData | undefined;
}

export interface Mdf4ChannelGroup {
  name?: string | undefined;
  recordId?: number | undefined;
  cycleCount: number;
  dataBytes: number;
  invalBytes?: number | undefined;
  channels: Mdf4Channel[];
}

export interface Mdf4DataGroup {
  recordIdSize: number;
  channelGroups: Mdf4ChannelGroup[];
}

export interface Mdf4Header {
  idFile: string;
  idVers: string;
  idProg: string;
  versionNumber: number;
  startTimeNs: bigint;
  tzOffsetMin: number;
  dstOffsetMin: number;
  timeFlags: number;
  timeClass: number;
  comment?: string | undefined;
}

export interface Mdf4ParseError {
  code: "M9651" | "M9652" | "M9657";
  message: string;
  offset?: number | undefined;
}

export interface Mdf4Document {
  header: Mdf4Header;
  dataGroups: Mdf4DataGroup[];
  parseErrors: Mdf4ParseError[];
}
