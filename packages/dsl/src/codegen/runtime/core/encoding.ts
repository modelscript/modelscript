// SPDX-License-Identifier: AGPL-3.0-or-later
// --- Fast Linear-Memory Hex & Packed15 Array Decoders ---

import { atomicChunkAlloc } from "../arena";
import { UnmanagedUint8Array, UnmanagedUint16Array, UnmanagedUint32Array } from "./array";

const PACKED15_OFFSET: u32 = 0x4e00;

export function decodeHexIntArray(hex: string, numElements: i32): usize {
  let raw = atomicChunkAlloc(4 + numElements * 4 + 4);
  let ptr = (raw + 3) & ~3;
  store<i32>(ptr, numElements);
  let dataPtr = ptr + 4;
  let arr = changetype<UnmanagedUint32Array>(dataPtr);
  for (let i = 0; i < numElements; i++) {
    let val: u32 = 0;
    for (let j = 0; j < 8; j++) {
      let c = hex.charCodeAt(i * 8 + j);
      let nibble = c >= 97 ? c - 97 + 10 : c >= 65 ? c - 65 + 10 : c - 48;
      val = (val << 4) | (nibble as u32);
    }
    arr[i] = val;
  }
  return dataPtr;
}

export function decodeHexU16Array(hex: string, numElements: i32): usize {
  let raw = atomicChunkAlloc(4 + numElements * 2 + 4);
  let ptr = (raw + 3) & ~3;
  store<i32>(ptr, numElements);
  let dataPtr = ptr + 4;
  let arr = changetype<UnmanagedUint16Array>(dataPtr);
  for (let i = 0; i < numElements; i++) {
    let val: u32 = 0;
    let base = i * 4;
    for (let j = 0; j < 4; j++) {
      let c = hex.charCodeAt(base + j);
      let nibble = c >= 97 ? c - 97 + 10 : c >= 65 ? c - 65 + 10 : c - 48;
      val = (val << 4) | (nibble as u32);
    }
    arr[i] = val as u16;
  }
  return dataPtr;
}

export function decodeHexByteArray(hex: string, numElements: i32): usize {
  let raw = atomicChunkAlloc(4 + numElements + 4);
  let ptr = (raw + 3) & ~3;
  store<i32>(ptr, numElements);
  let dataPtr = ptr + 4;
  let arr = changetype<UnmanagedUint8Array>(dataPtr);
  for (let i = 0; i < numElements; i++) {
    let base = i * 2;
    let c0 = hex.charCodeAt(base);
    let c1 = hex.charCodeAt(base + 1);
    let n0 = c0 >= 97 ? c0 - 97 + 10 : c0 >= 65 ? c0 - 65 + 10 : c0 - 48;
    let n1 = c1 >= 97 ? c1 - 97 + 10 : c1 >= 65 ? c1 - 65 + 10 : c1 - 48;
    arr[i] = ((n0 << 4) | n1) as u8;
  }
  return dataPtr;
}

/**
 * Decodes a 15-bit-per-UTF16-code-unit packed string (offset by 0x0100) into a
 * length-prefixed little-endian `u32` array in linear memory.
 */
export function decodePackedIntArray(packed: string, numElements: i32): usize {
  let raw = atomicChunkAlloc(4 + numElements * 4 + 4);
  let ptr = (raw + 3) & ~3;
  store<i32>(ptr, numElements);
  let dataPtr = ptr + 4;
  let arr = changetype<UnmanagedUint32Array>(dataPtr);
  let pos: u32 = 0;
  let acc: u32 = 0;
  let bits: u32 = 0;
  for (let i = 0; i < numElements; i++) {
    while (bits < 16) {
      let chunk = (packed.charCodeAt(pos) as u32) - PACKED15_OFFSET;
      pos++;
      acc |= chunk << bits;
      bits += 15;
    }
    let lo = acc & 0xffff;
    acc >>>= 16;
    bits -= 16;
    while (bits < 16) {
      let chunk = (packed.charCodeAt(pos) as u32) - PACKED15_OFFSET;
      pos++;
      acc |= chunk << bits;
      bits += 15;
    }
    let hi = acc & 0xffff;
    acc >>>= 16;
    bits -= 16;
    arr[i] = lo | (hi << 16);
  }
  return dataPtr;
}

/**
 * Decodes a 15-bit-per-UTF16-code-unit packed string (offset by 0x0100) into a
 * length-prefixed little-endian `u16` array in linear memory.
 */
export function decodePackedU16Array(packed: string, numElements: i32): usize {
  let raw = atomicChunkAlloc(4 + numElements * 2 + 4);
  let ptr = (raw + 3) & ~3;
  store<i32>(ptr, numElements);
  let dataPtr = ptr + 4;
  let arr = changetype<UnmanagedUint16Array>(dataPtr);
  let pos: u32 = 0;
  let acc: u32 = 0;
  let bits: u32 = 0;
  for (let i = 0; i < numElements; i++) {
    while (bits < 16) {
      let chunk = (packed.charCodeAt(pos) as u32) - PACKED15_OFFSET;
      pos++;
      acc |= chunk << bits;
      bits += 15;
    }
    arr[i] = (acc & 0xffff) as u16;
    acc >>>= 16;
    bits -= 16;
  }
  return dataPtr;
}

/**
 * Decodes a 15-bit-per-UTF16-code-unit packed string (offset by 0x0100) into a
 * length-prefixed byte array in linear memory.
 */
export function decodePackedByteArray(packed: string, numElements: i32): usize {
  let raw = atomicChunkAlloc(4 + numElements + 4);
  let ptr = (raw + 3) & ~3;
  store<i32>(ptr, numElements);
  let dataPtr = ptr + 4;
  let arr = changetype<UnmanagedUint8Array>(dataPtr);
  let pos: u32 = 0;
  let acc: u32 = 0;
  let bits: u32 = 0;
  for (let i = 0; i < numElements; i++) {
    while (bits < 8) {
      let chunk = (packed.charCodeAt(pos) as u32) - PACKED15_OFFSET;
      pos++;
      acc |= chunk << bits;
      bits += 15;
    }
    arr[i] = (acc & 0xff) as u8;
    acc >>>= 8;
    bits -= 8;
  }
  return dataPtr;
}
