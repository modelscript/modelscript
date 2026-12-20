// SPDX-License-Identifier: AGPL-3.0-or-later
// WASM-specific binary encoding helpers (LEB128 varints, names, sections) built on `std/text/byte-buffer.ByteBuffer`.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

export function emitU32(b: ByteBuffer, val: i32): void {
  let v = val as u32;
  while (true) {
    let byte = (v & 0x7f) as i32;
    v = v >> 7;
    if (v != 0) {
      b.writeByte(byte | 0x80);
    } else {
      b.writeByte(byte);
      break;
    }
  }
}

export function emitI32(b: ByteBuffer, val: i32): void {
  let v = val;
  while (true) {
    let byte = v & 0x7f;
    v = v >> 7;
    let signBit = (byte & 0x40) != 0;
    if ((v == 0 && !signBit) || (v == -1 && signBit)) {
      b.writeByte(byte);
      break;
    } else {
      b.writeByte(byte | 0x80);
    }
  }
}

export function emitI64(b: ByteBuffer, val: i64): void {
  let v = val;
  while (true) {
    let byte = (v & (0x7f as i64)) as i32;
    v = v >> (7 as i64);
    let signBit = (byte & 0x40) != 0;
    if ((v == (0 as i64) && !signBit) || (v == (-1 as i64) && signBit)) {
      b.writeByte(byte);
      break;
    } else {
      b.writeByte(byte | 0x80);
    }
  }
}

export function emitName(b: ByteBuffer, ptr: u8*, len: isize): void {
  emitU32(b, len);
  b.writeBytes(ptr, len);
}

export function emitSection(out: ByteBuffer, secId: i32, body: ByteBuffer): void {
  if (body.len == 0) return;
  out.writeByte(secId);
  emitU32(out, body.len);
  out.writeBytes(body.data, body.len);
}
