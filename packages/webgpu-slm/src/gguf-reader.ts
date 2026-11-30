// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — GGUF v3 Binary Parser & Tensor Dequantizer.
 *
 * Parses GGUF v2/v3 metadata KV entries and tensor headers, and reads/dequantizes
 * `F32` (0), `F16` (1), `Q4_0` (2), and `Q8_0` (8) tensors into `Float32Array`
 * via the WASM `dequantize_*` C-ABI primitives.
 */

import type { SlmWasmHandle } from "./wasm-bridge.js";

export const GGML_TYPE_F32 = 0;
export const GGML_TYPE_F16 = 1;
export const GGML_TYPE_Q4_0 = 2;
export const GGML_TYPE_Q8_0 = 8;

const GGUF_VAL_UINT8 = 0;
const GGUF_VAL_INT8 = 1;
const GGUF_VAL_UINT16 = 2;
const GGUF_VAL_INT16 = 3;
const GGUF_VAL_UINT32 = 4;
const GGUF_VAL_INT32 = 5;
const GGUF_VAL_FLOAT32 = 6;
const GGUF_VAL_BOOL = 7;
const GGUF_VAL_STRING = 8;
const GGUF_VAL_ARRAY = 9;
const GGUF_VAL_UINT64 = 10;
const GGUF_VAL_INT64 = 11;
const GGUF_VAL_FLOAT64 = 12;

export interface GgufParsedTensorInfo {
  name: string;
  nDims: number;
  dims: number[];
  ggmlType: number;
  offset: number;
  elemCount: number;
  byteLength: number;
  dataSectionOffset: number;
}

export interface GgufParsedFile {
  version: number;
  tensorCount: number;
  kvCount: number;
  alignment: number;
  dataSectionOffset: number;
  metadata: Record<string, unknown>;
  tensors: GgufParsedTensorInfo[];
  tensorMap: Map<string, GgufParsedTensorInfo>;
}

const textDecoder = new TextDecoder();

function alignUp(value: number, align: number): number {
  const a = Math.max(1, align);
  return Math.ceil(value / a) * a;
}

function computeTensorByteLength(ggmlType: number, elemCount: number): number {
  if (elemCount <= 0) return 0;
  switch (ggmlType) {
    case GGML_TYPE_F32:
      return elemCount * 4;
    case GGML_TYPE_F16:
      return elemCount * 2;
    case GGML_TYPE_Q4_0:
      return Math.ceil(elemCount / 32) * 18;
    case GGML_TYPE_Q8_0:
      return Math.ceil(elemCount / 32) * 34;
    default:
      return 0;
  }
}

class BinaryCursor {
  private readonly dv: DataView;
  private readonly bytes: Uint8Array;
  public pos = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  private ensure(n: number): void {
    if (this.pos + n > this.bytes.byteLength) {
      throw new Error(`Unexpected end of GGUF stream at offset ${this.pos} (need ${n} bytes).`);
    }
  }

  public readU8(): number {
    this.ensure(1);
    const v = this.dv.getUint8(this.pos);
    this.pos += 1;
    return v;
  }

  public readI8(): number {
    this.ensure(1);
    const v = this.dv.getInt8(this.pos);
    this.pos += 1;
    return v;
  }

  public readU16(): number {
    this.ensure(2);
    const v = this.dv.getUint16(this.pos, true);
    this.pos += 2;
    return v;
  }

  public readI16(): number {
    this.ensure(2);
    const v = this.dv.getInt16(this.pos, true);
    this.pos += 2;
    return v;
  }

  public readU32(): number {
    this.ensure(4);
    const v = this.dv.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  public readI32(): number {
    this.ensure(4);
    const v = this.dv.getInt32(this.pos, true);
    this.pos += 4;
    return v;
  }

  public readF32(): number {
    this.ensure(4);
    const v = this.dv.getFloat32(this.pos, true);
    this.pos += 4;
    return v;
  }

  public readU64(): number {
    this.ensure(8);
    const v = Number(this.dv.getBigUint64(this.pos, true));
    this.pos += 8;
    return v;
  }

  public readI64(): number {
    this.ensure(8);
    const v = Number(this.dv.getBigInt64(this.pos, true));
    this.pos += 8;
    return v;
  }

  public readF64(): number {
    this.ensure(8);
    const v = this.dv.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  public readString(): string {
    const len = this.readU64();
    if (len < 0 || len > this.bytes.byteLength - this.pos) {
      throw new Error(`Invalid GGUF string length ${len} at offset ${this.pos}.`);
    }
    const slice = this.bytes.subarray(this.pos, this.pos + len);
    this.pos += len;
    return textDecoder.decode(slice);
  }

  public readValue(valueType: number): unknown {
    switch (valueType) {
      case GGUF_VAL_UINT8:
        return this.readU8();
      case GGUF_VAL_INT8:
        return this.readI8();
      case GGUF_VAL_UINT16:
        return this.readU16();
      case GGUF_VAL_INT16:
        return this.readI16();
      case GGUF_VAL_UINT32:
        return this.readU32();
      case GGUF_VAL_INT32:
        return this.readI32();
      case GGUF_VAL_FLOAT32:
        return this.readF32();
      case GGUF_VAL_BOOL:
        return this.readU8() !== 0;
      case GGUF_VAL_STRING:
        return this.readString();
      case GGUF_VAL_UINT64:
        return this.readU64();
      case GGUF_VAL_INT64:
        return this.readI64();
      case GGUF_VAL_FLOAT64:
        return this.readF64();
      case GGUF_VAL_ARRAY: {
        const elemType = this.readU32();
        const count = this.readU64();
        const out: unknown[] = [];
        for (let i = 0; i < count; i++) {
          out.push(this.readValue(elemType));
        }
        return out;
      }
      default:
        throw new Error(`Unsupported GGUF metadata value type ${valueType}.`);
    }
  }
}

/**
 * Parses a GGUF v2/v3 binary buffer into metadata KV entries and tensor descriptors.
 */
export function parseGgufBinary(wasm: SlmWasmHandle, bytes: Uint8Array): GgufParsedFile {
  const header = wasm.readGgufHeader(bytes);
  if (!header.valid) {
    throw new Error(`Invalid GGUF binary header (status=${header.status}, version=${header.version}).`);
  }

  const cursor = new BinaryCursor(bytes);
  const magic = cursor.readU32();
  if (magic !== 0x46554747) {
    throw new Error(`Invalid GGUF magic 0x${magic.toString(16)}.`);
  }
  const version = cursor.readU32();
  const tensorCount = cursor.readU64();
  const kvCount = cursor.readU64();

  const metadata: Record<string, unknown> = {};
  for (let i = 0; i < kvCount; i++) {
    const key = cursor.readString();
    const valType = cursor.readU32();
    metadata[key] = cursor.readValue(valType);
  }

  const rawAlign = metadata["general.alignment"];
  const alignment = typeof rawAlign === "number" && Number.isFinite(rawAlign) && rawAlign > 0 ? rawAlign : 32;

  const rawTensors: Omit<GgufParsedTensorInfo, "dataSectionOffset">[] = [];
  for (let i = 0; i < tensorCount; i++) {
    const name = cursor.readString();
    const nDims = cursor.readU32();
    const dims: number[] = [];
    let elemCount = nDims > 0 ? 1 : 0;
    for (let d = 0; d < nDims; d++) {
      const dim = cursor.readU64();
      dims.push(dim);
      elemCount *= dim;
    }
    const ggmlType = cursor.readU32();
    const offset = cursor.readU64();
    const byteLength = computeTensorByteLength(ggmlType, elemCount);
    rawTensors.push({ name, nDims, dims, ggmlType, offset, elemCount, byteLength });
  }

  const dataSectionOffset = alignUp(cursor.pos, alignment);
  const tensors: GgufParsedTensorInfo[] = [];
  const tensorMap = new Map<string, GgufParsedTensorInfo>();
  for (let i = 0; i < rawTensors.length; i++) {
    const info: GgufParsedTensorInfo = { ...rawTensors[i]!, dataSectionOffset };
    tensors.push(info);
    tensorMap.set(info.name, info);
  }

  return {
    version,
    tensorCount,
    kvCount,
    alignment,
    dataSectionOffset,
    metadata,
    tensors,
    tensorMap,
  };
}

/**
 * Reads and dequantizes a tensor (`F32`, `F16`, `Q4_0`, or `Q8_0`) from a GGUF binary
 * into a `Float32Array` using the WASM `dequantize_*` C-ABI primitives.
 */
export function readGgufTensorF32(
  wasm: SlmWasmHandle,
  bytes: Uint8Array,
  tensorInfo: GgufParsedTensorInfo,
): Float32Array {
  const elemCount =
    tensorInfo.elemCount > 0
      ? tensorInfo.elemCount
      : tensorInfo.dims.length > 0
        ? tensorInfo.dims.reduce((acc, d) => acc * d, 1)
        : 0;

  if (elemCount <= 0) {
    return new Float32Array(0);
  }

  const absStart = tensorInfo.dataSectionOffset + tensorInfo.offset;
  const expectedBytes = computeTensorByteLength(tensorInfo.ggmlType, elemCount);
  if (expectedBytes <= 0) {
    throw new Error(`Unsupported GGML tensor type ${tensorInfo.ggmlType} for tensor '${tensorInfo.name}'.`);
  }
  if (absStart < 0 || absStart + expectedBytes > bytes.byteLength) {
    throw new Error(
      `Tensor '${tensorInfo.name}' out of bounds (${absStart}..${absStart + expectedBytes} > ${bytes.byteLength}).`,
    );
  }

  const slice = bytes.subarray(absStart, absStart + expectedBytes);

  switch (tensorInfo.ggmlType) {
    case GGML_TYPE_F32: {
      const out = new Float32Array(elemCount);
      const dv = new DataView(bytes.buffer, bytes.byteOffset + absStart, expectedBytes);
      for (let i = 0; i < elemCount; i++) {
        out[i] = dv.getFloat32(i * 4, true);
      }
      return out;
    }
    case GGML_TYPE_F16: {
      const words = new Uint16Array(elemCount);
      const dv = new DataView(bytes.buffer, bytes.byteOffset + absStart, expectedBytes);
      for (let i = 0; i < elemCount; i++) {
        words[i] = dv.getUint16(i * 2, true);
      }
      return wasm.dequantizeF16(words);
    }
    case GGML_TYPE_Q4_0:
      return wasm.dequantizeQ4_0(slice, elemCount);
    case GGML_TYPE_Q8_0:
      return wasm.dequantizeQ8_0(slice, elemCount);
    default:
      throw new Error(`Unsupported GGML tensor type ${tensorInfo.ggmlType} for tensor '${tensorInfo.name}'.`);
  }
}
