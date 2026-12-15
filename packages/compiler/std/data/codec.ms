// SPDX-License-Identifier: AGPL-3.0-or-later
// Declarative Fixed-Width Binary Record Codec Schema (u8 / i32 LE / f64 LE).
import { stdAlloc } from "../alloc/arena";

export const CODEC_U8: i32 = 1;
export const CODEC_I32_LE: i32 = 2;
export const CODEC_F64_LE: i32 = 3;

export struct CodecField {
  kind: i32;
  offset: i32;
  size: i32;
}

export struct CodecSchema {
  fieldsPtr: usize;
  count: i32;
  cap: i32;
  totalBytes: i32;
}

export function codecNewSchema(cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 64;
  let sp: usize = stdAlloc(sizeof(CodecSchema));
  let s: CodecSchema = changetype<CodecSchema>(sp);
  s.cap = c;
  s.count = 0;
  s.totalBytes = 0;
  s.fieldsPtr = stdAlloc(c * sizeof(CodecField));
  return sp;
}

export function codecAddField(schemaPtr: usize, kind: i32): i32 {
  if (schemaPtr == 0) return -1;
  let s: CodecSchema = changetype<CodecSchema>(schemaPtr);
  if (s.count >= s.cap) return -1;
  let sz: i32 = 1;
  if (kind == CODEC_I32_LE) sz = 4;
  else if (kind == CODEC_F64_LE) sz = 8;
  let idx: i32 = s.count;
  let f: CodecField = changetype<CodecField>(s.fieldsPtr + ((idx * sizeof(CodecField)) as usize));
  f.kind = kind;
  f.offset = s.totalBytes;
  f.size = sz;
  s.totalBytes += sz;
  s.count += 1;
  return idx;
}

export function codecTotalBytes(schemaPtr: usize): i32 {
  return schemaPtr != 0 ? changetype<CodecSchema>(schemaPtr).totalBytes : 0;
}

export function codecFieldOffset(schemaPtr: usize, idx: i32): i32 {
  if (schemaPtr == 0) return -1;
  let s: CodecSchema = changetype<CodecSchema>(schemaPtr);
  if (idx < 0 || idx >= s.count) return -1;
  return changetype<CodecField>(s.fieldsPtr + ((idx * sizeof(CodecField)) as usize)).offset;
}

export function codecWriteU8(schemaPtr: usize, bufPtr: usize, idx: i32, val: i32): void {
  let off: i32 = codecFieldOffset(schemaPtr, idx);
  if (off < 0) return;
  store<u8>(bufPtr + (off as usize), (val & 255) as u8);
}

export function codecReadU8(schemaPtr: usize, bufPtr: usize, idx: i32): i32 {
  let off: i32 = codecFieldOffset(schemaPtr, idx);
  if (off < 0) return 0;
  return load<u8>(bufPtr + (off as usize)) as i32;
}

export function codecWriteI32(schemaPtr: usize, bufPtr: usize, idx: i32, val: i32): void {
  let off: i32 = codecFieldOffset(schemaPtr, idx);
  if (off < 0) return;
  let dst: ptr<u8> = (bufPtr + (off as usize)) as ptr<u8>;
  dst[0] = (val & 255) as u8;
  dst[1] = ((val >> 8) & 255) as u8;
  dst[2] = ((val >> 16) & 255) as u8;
  dst[3] = ((val >> 24) & 255) as u8;
}

export function codecReadI32(schemaPtr: usize, bufPtr: usize, idx: i32): i32 {
  let off: i32 = codecFieldOffset(schemaPtr, idx);
  if (off < 0) return 0;
  let src: ptr<u8> = (bufPtr + (off as usize)) as ptr<u8>;
  return (src[0] as i32) | ((src[1] as i32) << 8) | ((src[2] as i32) << 16) | ((src[3] as i32) << 24);
}

export function codecWriteF64(schemaPtr: usize, bufPtr: usize, idx: i32, val: f64): void {
  let off: i32 = codecFieldOffset(schemaPtr, idx);
  if (off < 0) return;
  let scratch: usize = stdAlloc(8);
  store<f64>(scratch, val);
  let sp: ptr<u8> = scratch as ptr<u8>;
  let dp: ptr<u8> = (bufPtr + (off as usize)) as ptr<u8>;
  for (let i: i32 = 0; i < 8; i++) dp[i] = sp[i];
}

export function codecReadF64(schemaPtr: usize, bufPtr: usize, idx: i32): f64 {
  let off: i32 = codecFieldOffset(schemaPtr, idx);
  if (off < 0) return 0.0;
  let scratch: usize = stdAlloc(8);
  let sp: ptr<u8> = scratch as ptr<u8>;
  let src: ptr<u8> = (bufPtr + (off as usize)) as ptr<u8>;
  for (let i: i32 = 0; i < 8; i++) sp[i] = src[i];
  return load<f64>(scratch);
}
