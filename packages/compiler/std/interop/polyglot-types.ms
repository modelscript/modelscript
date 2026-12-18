// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared Polyglot Import Contract for Static & Dynamic Language Bridges.

import { stdAlloc } from "../alloc/arena";

export const LANG_UNKNOWN: i32 = 0;
export const LANG_MODELICA: i32 = 1;
export const LANG_SYSML2: i32 = 2;
export const LANG_PSSE: i32 = 3;
export const LANG_PSCAD: i32 = 4;

export struct PolyglotImportResult {
  lang: i32;
  daePtr: usize;
  ontoPtr: usize;
  tablePtr: usize;
  auxPtr: usize;
  errCount: i32;
}

export function polyglotResultNew(lang: i32): usize {
  let rp: usize = stdAlloc(sizeof(PolyglotImportResult));
  let r: PolyglotImportResult = (rp as PolyglotImportResult);
  r.lang = lang;
  r.daePtr = 0;
  r.ontoPtr = 0;
  r.tablePtr = 0;
  r.auxPtr = 0;
  r.errCount = 0;
  return rp;
}

@unsafe
function lowerAscii(c: i32): i32 {
  if (c >= 65 && c <= 90) return c + 32;
  return c;
}

@unsafe
function endsWithExt(pathPtr: usize, pathLen: i32, extPtr: ptr<u8>, extLen: i32): bool {
  if (pathPtr == 0 || pathLen < extLen) return false;
  let off: i32 = pathLen - extLen;
  for (let i: i32 = 0; i < extLen; i += 1) {
    let a: i32 = lowerAscii(load<u8>(pathPtr + ((off + i) as usize)) as i32);
    let b: i32 = lowerAscii(extPtr[i] as i32);
    if (a != b) return false;
  }
  return true;
}

@unsafe
export function langDetectExt(pathPtr: usize, pathLen: i32): i32 {
  if (endsWithExt(pathPtr, pathLen, ".mo" as ptr<u8>, 3)) return LANG_MODELICA;
  if (endsWithExt(pathPtr, pathLen, ".sysml" as ptr<u8>, 6)) return LANG_SYSML2;
  if (endsWithExt(pathPtr, pathLen, ".kerml" as ptr<u8>, 6)) return LANG_SYSML2;
  if (endsWithExt(pathPtr, pathLen, ".raw" as ptr<u8>, 4)) return LANG_PSSE;
  if (endsWithExt(pathPtr, pathLen, ".dyr" as ptr<u8>, 4)) return LANG_PSSE;
  if (endsWithExt(pathPtr, pathLen, ".pscx" as ptr<u8>, 5)) return LANG_PSCAD;
  return LANG_UNKNOWN;
}

@unsafe
export function langHasSiblingDyrPath(rawPathPtr: usize, rawPathLen: i32, outLenPtr: usize): usize {
  if (!endsWithExt(rawPathPtr, rawPathLen, ".raw" as ptr<u8>, 4)) {
    if (outLenPtr != 0) store<i32>(outLenPtr, 0);
    return 0;
  }
  let buf: usize = stdAlloc(rawPathLen + 1);
  for (let i: i32 = 0; i < rawPathLen - 4; i += 1) {
    store<u8>(buf + (i as usize), load<u8>(rawPathPtr + (i as usize)));
  }
  store<u8>(buf + ((rawPathLen - 4) as usize), 46);  // '.'
  store<u8>(buf + ((rawPathLen - 3) as usize), 100); // 'd'
  store<u8>(buf + ((rawPathLen - 2) as usize), 121); // 'y'
  store<u8>(buf + ((rawPathLen - 1) as usize), 114); // 'r'
  store<u8>(buf + (rawPathLen as usize), 0);
  if (outLenPtr != 0) store<i32>(outLenPtr, rawPathLen);
  return buf;
}

@unsafe
export function langStemName(pathPtr: usize, pathLen: i32, outLenPtr: usize): usize {
  if (pathPtr == 0 || pathLen <= 0) {
    if (outLenPtr != 0) store<i32>(outLenPtr, 0);
    return 0;
  }
  let start: i32 = 0;
  let end: i32 = pathLen;
  for (let i: i32 = pathLen - 1; i >= 0; i -= 1) {
    let ch: i32 = load<u8>(pathPtr + (i as usize)) as i32;
    if (ch == 47 || ch == 92) {
      start = i + 1;
      break;
    }
    if (end == pathLen && ch == 46) {
      end = i;
    }
  }
  if (end <= start) end = pathLen;
  let nLen: i32 = end - start;
  if (nLen <= 0) {
    let fallback: usize = stdAlloc(6);
    store<u8>(fallback, 77); store<u8>(fallback + 1, 111); store<u8>(fallback + 2, 100);
    store<u8>(fallback + 3, 101); store<u8>(fallback + 4, 108); store<u8>(fallback + 5, 0);
    if (outLenPtr != 0) store<i32>(outLenPtr, 5);
    return fallback;
  }
  let out: usize = stdAlloc(nLen + 2);
  let k: i32 = 0;
  let first: i32 = load<u8>(pathPtr + (start as usize)) as i32;
  if (first >= 48 && first <= 57) {
    store<u8>(out, 77); // prefix 'M' if stem starts with digit
    k += 1;
  }
  for (let i: i32 = start; i < end; i += 1) {
    let ch: i32 = load<u8>(pathPtr + (i as usize)) as i32;
    let isAlnum: bool = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch == 95;
    store<u8>(out + (k as usize), (ch as u8) if isAlnum else (95u8));
    k += 1;
  }
  store<u8>(out + (k as usize), 0);
  if (outLenPtr != 0) store<i32>(outLenPtr, k);
  return out;
}
