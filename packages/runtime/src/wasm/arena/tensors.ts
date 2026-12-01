// SPDX-License-Identifier: AGPL-3.0-or-later

import { OVERRIDE_TENSOR } from "./node_types";
import { allocTensorArenaAligned, tensorArenaPtr } from "./shared_state";
import {
  ast_markDirty,
  getNodeOverrideType,
  getNodeTensorHandle,
  logSideTableMutation,
  setNodeOverrideType,
  setNodeTensorHandle,
} from "./side_tables";

export enum TensorType {
  Float64 = 0,
  Int32 = 1,
  Boolean = 2,
  Float32 = 3,
  Float16 = 4,
  Int64 = 5,
  Int16 = 6,
  Int8 = 7,
  Uint8 = 8,
  Uint16 = 9,
  Uint32 = 10,
  Uint64 = 11,
}

function getElementSize(type: u32): u32 {
  if (type == TensorType.Float64) return 8;
  if (type == TensorType.Int64) return 8;
  if (type == TensorType.Uint64) return 8;
  if (type == TensorType.Float32) return 4;
  if (type == TensorType.Int32) return 4;
  if (type == TensorType.Uint32) return 4;
  if (type == TensorType.Float16) return 2;
  if (type == TensorType.Int16) return 2;
  if (type == TensorType.Uint16) return 2;
  return 1;
}

@unmanaged
export class TensorHeader {
  type: u32;
  rank: u32;
  elementCount: u32;
  alignedHeaderSize: u32;

  @inline static at(ptr: usize): TensorHeader {
    return changetype<TensorHeader>(ptr);
  }

  @inline getShape(dimIndex: u32): u32 {
    return load<u32>(changetype<usize>(this) + 16 + (dimIndex << 2));
  }

  @inline setShape(dimIndex: u32, size: u32): void {
    store<u32>(changetype<usize>(this) + 16 + (dimIndex << 2), size);
  }

  @inline getDataPtr(flatIndex: u32, elementSize: u32): usize {
    return changetype<usize>(this) + this.alignedHeaderSize + flatIndex * elementSize;
  }
}

export function ast_createTensor(type: u32, rank: u32, elementCount: u32): u32 {
  let headerSize = 16 + rank * 4;
  let alignedHeaderSize = (headerSize + 15) & ~15;
  let elementSize = getElementSize(type);
  let byteSize = alignedHeaderSize + elementCount * elementSize;
  let handle = allocTensorArenaAligned(byteSize);

  let th = TensorHeader.at(tensorArenaPtr + handle);
  th.type = type;
  th.rank = rank;
  th.elementCount = elementCount;
  th.alignedHeaderSize = alignedHeaderSize;

  return handle;
}

export function ast_setTensorShape(handle: u32, dimIndex: u32, size: u32): void {
  TensorHeader.at(tensorArenaPtr + handle).setShape(dimIndex, size);
}

export function ast_getTensorShape(handle: u32, dimIndex: u32): u32 {
  return TensorHeader.at(tensorArenaPtr + handle).getShape(dimIndex);
}

@inline
function getTensorDataPtr(handle: u32, flatIndex: u32, elementSize: u32): usize {
  return TensorHeader.at(tensorArenaPtr + handle).getDataPtr(flatIndex, elementSize);
}

export function ast_setTensorFloat(h: u32, i: u32, v: f64): void {
  store<f64>(getTensorDataPtr(h, i, 8), v);
}
export function ast_getTensorFloat(h: u32, i: u32): f64 {
  return load<f64>(getTensorDataPtr(h, i, 8));
}

export function ast_setTensorFloat32(h: u32, i: u32, v: f32): void {
  store<f32>(getTensorDataPtr(h, i, 4), v);
}
export function ast_getTensorFloat32(h: u32, i: u32): f32 {
  return load<f32>(getTensorDataPtr(h, i, 4));
}

export function ast_setTensorFloat16Raw(h: u32, i: u32, v: u16): void {
  store<u16>(getTensorDataPtr(h, i, 2), v);
}
export function ast_getTensorFloat16Raw(h: u32, i: u32): u16 {
  return load<u16>(getTensorDataPtr(h, i, 2));
}

export function ast_setTensorInt(h: u32, i: u32, v: i32): void {
  store<i32>(getTensorDataPtr(h, i, 4), v);
}
export function ast_getTensorInt(h: u32, i: u32): i32 {
  return load<i32>(getTensorDataPtr(h, i, 4));
}

export function ast_setTensorUint32(h: u32, i: u32, v: u32): void {
  store<u32>(getTensorDataPtr(h, i, 4), v);
}
export function ast_getTensorUint32(h: u32, i: u32): u32 {
  return load<u32>(getTensorDataPtr(h, i, 4));
}

export function ast_setTensorInt64(h: u32, i: u32, v: i64): void {
  store<i64>(getTensorDataPtr(h, i, 8), v);
}
export function ast_getTensorInt64(h: u32, i: u32): i64 {
  return load<i64>(getTensorDataPtr(h, i, 8));
}

export function ast_setTensorUint64(h: u32, i: u32, v: u64): void {
  store<u64>(getTensorDataPtr(h, i, 8), v);
}
export function ast_getTensorUint64(h: u32, i: u32): u64 {
  return load<u64>(getTensorDataPtr(h, i, 8));
}

export function ast_setTensorInt16(h: u32, i: u32, v: i16): void {
  store<i16>(getTensorDataPtr(h, i, 2), v);
}
export function ast_getTensorInt16(h: u32, i: u32): i16 {
  return load<i16>(getTensorDataPtr(h, i, 2));
}

export function ast_setTensorUint16(h: u32, i: u32, v: u16): void {
  store<u16>(getTensorDataPtr(h, i, 2), v);
}
export function ast_getTensorUint16(h: u32, i: u32): u16 {
  return load<u16>(getTensorDataPtr(h, i, 2));
}

export function ast_setTensorInt8(h: u32, i: u32, v: i8): void {
  store<i8>(getTensorDataPtr(h, i, 1), v);
}
export function ast_getTensorInt8(h: u32, i: u32): i8 {
  return load<i8>(getTensorDataPtr(h, i, 1));
}

export function ast_setTensorUint8(h: u32, i: u32, v: u8): void {
  store<u8>(getTensorDataPtr(h, i, 1), v);
}
export function ast_getTensorUint8(h: u32, i: u32): u8 {
  return load<u8>(getTensorDataPtr(h, i, 1));
}

export function ast_setTensorBool(h: u32, i: u32, v: boolean): void {
  store<u8>(getTensorDataPtr(h, i, 1), v ? 1 : 0);
}
export function ast_getTensorBool(h: u32, i: u32): boolean {
  return load<u8>(getTensorDataPtr(h, i, 1)) !== 0;
}

export function ast_setLiteralTensor(nodeId: u32, handle: u32): void {
  if (nodeId != 0) {
    logSideTableMutation(nodeId, 1, getNodeOverrideType(nodeId));
    logSideTableMutation(nodeId, 7, getNodeTensorHandle(nodeId));
    setNodeTensorHandle(nodeId, handle);
    setNodeOverrideType(nodeId, OVERRIDE_TENSOR);
    ast_markDirty(nodeId);
  }
}

export function ast_getLiteralTensor(nodeId: u32): u32 {
  if (getNodeOverrideType(nodeId) != OVERRIDE_TENSOR) return 0;
  return getNodeTensorHandle(nodeId);
}

export function ast_getTensorType(nodeId: u32): u32 {
  let handle = getNodeTensorHandle(nodeId);
  if (handle == 0) return 0;
  return TensorHeader.at(tensorArenaPtr + handle).type;
}

export function ast_getTensorDimensions(nodeId: u32): u32 {
  let handle = getNodeTensorHandle(nodeId);
  if (handle == 0) return 0;
  return TensorHeader.at(tensorArenaPtr + handle).rank;
}

export function ast_getTensorShapePtr(nodeId: u32): usize {
  let handle = getNodeTensorHandle(nodeId);
  if (handle == 0) return 0;
  return tensorArenaPtr + handle + 16;
}

export function ast_getTensorDataPtr(nodeId: u32): usize {
  let handle = getNodeTensorHandle(nodeId);
  if (handle == 0) return 0;
  return tensorArenaPtr + handle + TensorHeader.at(tensorArenaPtr + handle).alignedHeaderSize;
}
