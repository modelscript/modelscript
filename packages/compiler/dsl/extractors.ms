// SPDX-License-Identifier: AGPL-3.0-or-later
// Hook & i18n String Literal Extractors for `meta language` and source files.
import { Buf, bufByte, bufBytes, bufI32, bufLen, bufStr } from "../src/buf";
import { reloc, SymBlockHeader } from "./sym";

function bufJsonBytes(b: usize, p: ptr<u8>, len: i32): void {
  bufByte(b, 34);
  for (let i: i32 = 0; i < len; i++) {
    let c: i32 = p[i] as i32;
    if (c == 34 || c == 92) {
      bufByte(b, 92);
      bufByte(b, c);
    } else if (c == 10) {
      bufByte(b, 92);
      bufByte(b, 110);
    } else if (c >= 32) {
      bufByte(b, c);
    }
  }
  bufByte(b, 34);
}

// Emit JSON list of declared `meta language` sub-block names (e.g. {"hooks":["rules",...]}).
export function extractHooksJson(symPtr: usize, symCount: i32, outBuf: usize, baseDelta: usize): i32 {
  if (outBuf == 0) return 0;
  bufStr(outBuf, "{\"hooks\":[");
  let relSymPtr: usize = symPtr + baseDelta;
  for (let i: i32 = 0; i < symCount; i++) {
    if (i > 0) bufByte(outBuf, 44);
    let hdr: SymBlockHeader = changetype<SymBlockHeader>(relSymPtr + ((i * 24) as usize));
    bufJsonBytes(outBuf, reloc(hdr.blkPtr, baseDelta) as ptr<u8>, hdr.blkLen);
  }
  bufStr(outBuf, "]}");
  return bufLen(outBuf);
}

// Extract all double-quoted string literals from `srcPtr[0..srcLen]` into JSON {"count":N,"strings":[...]}.
export function extractI18nJson(srcPtr: usize, srcLen: i32, outBuf: usize): i32 {
  if (srcPtr == 0 || outBuf == 0) return 0;
  let p: ptr<u8> = srcPtr as ptr<u8>;
  let starts: usize = 0;
  // Pass 1: count strings; Pass 2: emit JSON directly
  let cnt: i32 = 0;
  let pos: i32 = 0;
  while (pos < srcLen) {
    if ((p[pos] as i32) == 34) {
      pos += 1;
      while (pos < srcLen) {
        let c: i32 = p[pos] as i32;
        if (c == 92 && pos + 1 < srcLen) {
          pos += 2;
          continue;
        }
        if (c == 34) {
          pos += 1;
          break;
        }
        pos += 1;
      }
      cnt += 1;
    } else {
      pos += 1;
    }
  }

  bufStr(outBuf, "{\"count\":");
  bufI32(outBuf, cnt);
  bufStr(outBuf, ",\"strings\":[");

  pos = 0;
  let first: i32 = 1;
  while (pos < srcLen) {
    if ((p[pos] as i32) == 34) {
      pos += 1;
      let ss: i32 = pos;
      while (pos < srcLen) {
        let c: i32 = p[pos] as i32;
        if (c == 92 && pos + 1 < srcLen) {
          pos += 2;
          continue;
        }
        if (c == 34) break;
        pos += 1;
      }
      let slen: i32 = pos - ss;
      if (pos < srcLen && (p[pos] as i32) == 34) pos += 1;
      if (first == 0) bufByte(outBuf, 44);
      first = 0;
      bufByte(outBuf, 34);
      if (slen > 0) bufBytes(outBuf, (srcPtr + (ss as usize)) as ptr<u8>, slen);
      bufByte(outBuf, 34);
    } else {
      pos += 1;
    }
  }
  bufStr(outBuf, "]}");
  return bufLen(outBuf);
}
