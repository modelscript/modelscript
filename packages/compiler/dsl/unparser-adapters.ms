// SPDX-License-Identifier: AGPL-3.0-or-later
// Block-Structured & Record-Structured Unparser Convenience Adapters.
import { bufByte, bufBytes, bufLen, bufStr } from "../src/buf";

// Format `<header> {\n<indented lines>\n}\n` into `outBuf`.
export function unparseBlock(
  headerPtr: usize,
  headerLen: i32,
  bodyPtr: usize,
  bodyLen: i32,
  indentSpaces: i32,
  outBuf: usize
): i32 {
  if (outBuf == 0) return 0;
  if (headerPtr != 0 && headerLen > 0) {
    bufBytes(outBuf, headerPtr as ptr<u8>, headerLen);
  }
  bufStr(outBuf, " {\n");

  let bp: ptr<u8> = bodyPtr as ptr<u8>;
  let pos: i32 = 0;
  while (pos < bodyLen) {
    let lineStart: i32 = pos;
    while (pos < bodyLen && (bp[pos] as i32) != 10) pos += 1;
    let lineLen: i32 = pos - lineStart;
    if (lineLen > 0) {
      for (let s: i32 = 0; s < indentSpaces; s++) bufByte(outBuf, 32);
      bufBytes(outBuf, (bodyPtr + (lineStart as usize)) as ptr<u8>, lineLen);
    }
    bufByte(outBuf, 10);
    if (pos < bodyLen && (bp[pos] as i32) == 10) pos += 1;
  }

  bufStr(outBuf, "}\n");
  return bufLen(outBuf);
}

// Format `<name> { k0: v0, k1: v1 }` into `outBuf`.
export function unparseRecord(
  namePtr: usize,
  nameLen: i32,
  keysPtr: ptr<usize>,
  keyLens: ptr<i32>,
  valsPtr: ptr<usize>,
  valLens: ptr<i32>,
  count: i32,
  outBuf: usize
): i32 {
  if (outBuf == 0) return 0;
  if (namePtr != 0 && nameLen > 0) {
    bufBytes(outBuf, namePtr as ptr<u8>, nameLen);
  }
  bufStr(outBuf, " { ");
  for (let i: i32 = 0; i < count; i++) {
    if (i > 0) bufStr(outBuf, ", ");
    if (keysPtr[i] != 0 && keyLens[i] > 0) {
      bufBytes(outBuf, keysPtr[i] as ptr<u8>, keyLens[i]);
    }
    bufStr(outBuf, ": ");
    if (valsPtr[i] != 0 && valLens[i] > 0) {
      bufBytes(outBuf, valsPtr[i] as ptr<u8>, valLens[i]);
    }
  }
  bufStr(outBuf, " }");
  return bufLen(outBuf);
}
