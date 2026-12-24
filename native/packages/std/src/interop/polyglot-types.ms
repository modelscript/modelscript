// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared Polyglot Import Contract for Static & Dynamic Language Bridges.
// Stage-0 compatible (zero generics, zero closures, strictly unsafe-audited).
import { alloc } from "@modelscript/std/mem/arena";

export const LANG_UNKNOWN: i32 = 0;
export const LANG_MODELICA: i32 = 1;
export const LANG_SYSML2: i32 = 2;
export const LANG_PSSE: i32 = 3;
export const LANG_PSCAD: i32 = 4;
export const LANG_DYNAMIC_BASE: i32 = 5;
export const MAX_POLYGLOT_LANG_ID: i32 = 512;

// Static symbol kinds for eager Language Bridge AST materialization.
export const PG_SYM_ENTITY: i32 = 1;
export const PG_SYM_META: i32 = 2;
export const PG_SYM_PARAM: i32 = 3;
export const PG_SYM_PORT: i32 = 4;
export const PG_SYM_EQUATION: i32 = 5;

export class PolyglotSymbolEntry {
  kind: i32;
  parentIdx: i32;
  namePtr: usize;
  nameLen: i32;
  typePtr: usize;
  typeLen: i32;
  defaultVal: f64;
  hasDefault: i32;

  constructor(
    kind: i32,
    parentIdx: i32,
    namePtr: usize,
    nameLen: i32,
    typePtr: usize,
    typeLen: i32,
    defaultVal: f64,
    hasDefault: i32
  ) {
    this.kind = kind;
    this.parentIdx = parentIdx;
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.typePtr = typePtr;
    this.typeLen = typeLen;
    this.defaultVal = defaultVal;
    this.hasDefault = hasDefault;
  }
}

export class PolyglotLangDescriptor {
  langId: i32;
  schemePtr: usize;
  schemeLen: i32;
  ext1Ptr: usize;
  ext1Len: i32;
  ext2Ptr: usize;
  ext2Len: i32;
  shebangPtr: usize;
  shebangLen: i32;

  constructor(
    langId: i32,
    schemePtr: usize,
    schemeLen: i32,
    ext1Ptr: usize,
    ext1Len: i32,
    ext2Ptr: usize,
    ext2Len: i32,
    shebangPtr: usize,
    shebangLen: i32
  ) {
    this.langId = langId;
    this.schemePtr = schemePtr;
    this.schemeLen = schemeLen;
    this.ext1Ptr = ext1Ptr;
    this.ext1Len = ext1Len;
    this.ext2Ptr = ext2Ptr;
    this.ext2Len = ext2Len;
    this.shebangPtr = shebangPtr;
    this.shebangLen = shebangLen;
  }
}

let gDynLangTable: usize* = 0 as usize*;
let gDynLangCount: i32 = 0;

function pgEnsureDynLangTable(): void {
  if ((gDynLangTable as usize) != 0) return;
  unsafe {
    let bytes: usize = (MAX_POLYGLOT_LANG_ID as usize) * sizeof(usize);
    gDynLangTable = alloc(bytes) as usize*;
    for (let i: i32 = 0; i < MAX_POLYGLOT_LANG_ID; i += 1) {
      gDynLangTable[i] = 0;
    }
  }
}

function pgCopyCStr(ptr: usize, len: i32): usize {
  if (ptr == 0 || len <= 0) return 0;
  unsafe {
    let out: usize = alloc((len + 1) as usize);
    let dst = out as u8*;
    let src = ptr as u8*;
    for (let i: i32 = 0; i < len; i += 1) {
      dst[i] = src[i];
    }
    dst[len] = 0u8;
    return out;
  }
}

export function langRegisterDescriptor(
  schemePtr: usize,
  schemeLen: i32,
  ext1Ptr: usize,
  ext1Len: i32,
  ext2Ptr: usize,
  ext2Len: i32,
  shebangPtr: usize,
  shebangLen: i32
): i32 {
  if (schemePtr == 0 || schemeLen <= 0) return LANG_UNKNOWN;
  let existing: i32 = langDetectScheme(schemePtr, schemeLen);
  if (existing != LANG_UNKNOWN) return existing;
  let nextId: i32 = LANG_DYNAMIC_BASE + gDynLangCount;
  if (nextId >= MAX_POLYGLOT_LANG_ID) return LANG_UNKNOWN;
  pgEnsureDynLangTable();
  let desc = new PolyglotLangDescriptor(
    nextId,
    pgCopyCStr(schemePtr, schemeLen),
    schemeLen,
    pgCopyCStr(ext1Ptr, ext1Len),
    ext1Len if ext1Ptr != 0 && ext1Len > 0 else 0,
    pgCopyCStr(ext2Ptr, ext2Len),
    ext2Len if ext2Ptr != 0 && ext2Len > 0 else 0,
    pgCopyCStr(shebangPtr, shebangLen),
    shebangLen if shebangPtr != 0 && shebangLen > 0 else 0
  );
  unsafe {
    gDynLangTable[nextId] = desc as usize;
  }
  gDynLangCount += 1;
  return nextId;
}

export function langRegisteredCount(): i32 {
  return (LANG_DYNAMIC_BASE - 1) + gDynLangCount;
}

export function langDetectScheme(schemePtr: usize, schemeLen: i32): i32 {
  if (schemePtr == 0 || schemeLen <= 0) return LANG_UNKNOWN;
  unsafe {
    if (pgSliceEqAsciiCI(schemePtr, 0, schemeLen, "modelica" as u8*, 8)) return LANG_MODELICA;
    if (pgSliceEqAsciiCI(schemePtr, 0, schemeLen, "sysml" as u8*, 5) ||
        pgSliceEqAsciiCI(schemePtr, 0, schemeLen, "sysml2" as u8*, 6) ||
        pgSliceEqAsciiCI(schemePtr, 0, schemeLen, "kerml" as u8*, 5)) {
      return LANG_SYSML2;
    }
    if (pgSliceEqAsciiCI(schemePtr, 0, schemeLen, "psse" as u8*, 4)) return LANG_PSSE;
    if (pgSliceEqAsciiCI(schemePtr, 0, schemeLen, "pscad" as u8*, 5)) return LANG_PSCAD;
    if ((gDynLangTable as usize) != 0) {
      let endId: i32 = LANG_DYNAMIC_BASE + gDynLangCount;
      for (let id: i32 = LANG_DYNAMIC_BASE; id < endId; id += 1) {
        let dp: usize = gDynLangTable[id];
        if (dp != 0) {
          let d = dp as PolyglotLangDescriptor;
          if (pgSliceEqAsciiCI(schemePtr, 0, schemeLen, d.schemePtr as u8*, d.schemeLen)) {
            return d.langId;
          }
        }
      }
    }
  }
  return LANG_UNKNOWN;
}

export class PolyglotImportResult {
  lang: i32;
  daePtr: usize;
  ontoPtr: usize;
  tablePtr: usize;
  auxPtr: usize;
  symbolsPtr: usize;
  symbolCount: i32;
  symbolCap: i32;
  errCount: i32;

  constructor(lang: i32) {
    this.lang = lang;
    this.daePtr = 0;
    this.ontoPtr = 0;
    this.tablePtr = 0;
    this.auxPtr = 0;
    this.symbolsPtr = 0;
    this.symbolCount = 0;
    this.symbolCap = 0;
    this.errCount = 0;
  }
}

export function polyglotResultNew(lang: i32): usize {
  let r = new PolyglotImportResult(lang);
  unsafe {
    return r as usize;
  }
}

export function polyglotResultAddSymbol(
  resPtr: usize,
  kind: i32,
  parentIdx: i32,
  namePtr: usize,
  nameLen: i32,
  typePtr: usize,
  typeLen: i32,
  defaultVal: f64,
  hasDefault: i32
): i32 {
  if (resPtr == 0 || namePtr == 0 || nameLen <= 0) return -1;
  unsafe {
    let r = resPtr as PolyglotImportResult;
    if (r.symbolCount >= r.symbolCap) {
      let newCap: i32 = 16 if r.symbolCap == 0 else r.symbolCap * 2;
      let newBuf: usize = alloc((newCap as usize) * sizeof(usize));
      let dst = newBuf as usize*;
      if (r.symbolsPtr != 0 && r.symbolCount > 0) {
        let src = r.symbolsPtr as usize*;
        for (let i: i32 = 0; i < r.symbolCount; i += 1) {
          dst[i] = src[i];
        }
      }
      r.symbolsPtr = newBuf;
      r.symbolCap = newCap;
    }
    let sym = new PolyglotSymbolEntry(
      kind,
      parentIdx,
      pgCopyCStr(namePtr, nameLen),
      nameLen,
      pgCopyCStr(typePtr, typeLen),
      typeLen if typePtr != 0 && typeLen > 0 else 0,
      defaultVal,
      hasDefault
    );
    let idx: i32 = r.symbolCount;
    (r.symbolsPtr as usize*)[idx] = sym as usize;
    r.symbolCount = idx + 1;
    return idx;
  }
}

export function polyglotResultSymbolAt(resPtr: usize, idx: i32): usize {
  if (resPtr == 0 || idx < 0) return 0;
  unsafe {
    let r = resPtr as PolyglotImportResult;
    if (idx >= r.symbolCount || r.symbolsPtr == 0) return 0;
    return (r.symbolsPtr as usize*)[idx];
  }
}

export function langKindName(lang: i32): u8* {
  unsafe {
    if (lang == LANG_MODELICA) return "modelica" as u8*;
    if (lang == LANG_SYSML2) return "sysml2" as u8*;
    if (lang == LANG_PSSE) return "psse" as u8*;
    if (lang == LANG_PSCAD) return "pscad" as u8*;
    if (lang >= LANG_DYNAMIC_BASE && lang < LANG_DYNAMIC_BASE + gDynLangCount && (gDynLangTable as usize) != 0) {
      let dp: usize = gDynLangTable[lang];
      if (dp != 0) {
        let d = dp as PolyglotLangDescriptor;
        if (d.schemePtr != 0) return d.schemePtr as u8*;
      }
    }
    return "unknown" as u8*;
  }
}

function pgLowerAscii(c: i32): i32 {
  if (c >= 65 && c <= 90) return c + 32;
  return c;
}

function pgIsWs(c: i32): bool {
  return c == 32 || c == 9 || c == 13;
}

function pgIsIdentChar(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95 || c == 45;
}

function pgEndsWithExt(pathPtr: usize, pathLen: i32, extPtr: u8*, extLen: i32): bool {
  if (pathPtr == 0 || pathLen < extLen) return false;
  let off: i32 = pathLen - extLen;
  unsafe {
    let p = pathPtr as u8*;
    for (let i: i32 = 0; i < extLen; i += 1) {
      let a: i32 = pgLowerAscii(p[off + i] as i32);
      let b: i32 = pgLowerAscii(extPtr[i] as i32);
      if (a != b) return false;
    }
  }
  return true;
}

function pgSliceEqAsciiCI(srcPtr: usize, start: i32, len: i32, litPtr: u8*, litLen: i32): bool {
  if (len != litLen) return false;
  unsafe {
    let s = srcPtr as u8*;
    for (let i: i32 = 0; i < litLen; i += 1) {
      if (pgLowerAscii(s[start + i] as i32) != pgLowerAscii(litPtr[i] as i32)) return false;
    }
  }
  return true;
}

export function langDetectExt(pathPtr: usize, pathLen: i32): i32 {
  unsafe {
    if (pgEndsWithExt(pathPtr, pathLen, ".mo" as u8*, 3)) return LANG_MODELICA;
    if (pgEndsWithExt(pathPtr, pathLen, ".sysml" as u8*, 6)) return LANG_SYSML2;
    if (pgEndsWithExt(pathPtr, pathLen, ".kerml" as u8*, 6)) return LANG_SYSML2;
    if (pgEndsWithExt(pathPtr, pathLen, ".raw" as u8*, 4)) return LANG_PSSE;
    if (pgEndsWithExt(pathPtr, pathLen, ".dyr" as u8*, 4)) return LANG_PSSE;
    if (pgEndsWithExt(pathPtr, pathLen, ".pscx" as u8*, 5)) return LANG_PSCAD;
    if ((gDynLangTable as usize) != 0) {
      let endId: i32 = LANG_DYNAMIC_BASE + gDynLangCount;
      for (let id: i32 = LANG_DYNAMIC_BASE; id < endId; id += 1) {
        let dp: usize = gDynLangTable[id];
        if (dp != 0) {
          let d = dp as PolyglotLangDescriptor;
          if (d.ext1Ptr != 0 && d.ext1Len > 0 && pgEndsWithExt(pathPtr, pathLen, d.ext1Ptr as u8*, d.ext1Len)) {
            return d.langId;
          }
          if (d.ext2Ptr != 0 && d.ext2Len > 0 && pgEndsWithExt(pathPtr, pathLen, d.ext2Ptr as u8*, d.ext2Len)) {
            return d.langId;
          }
        }
      }
    }
  }
  return LANG_UNKNOWN;
}

// Inspects a leading `#!...` shebang line (e.g., `#!/usr/bin/env modelica`) for polyglot language dispatch.
export function langDetectShebang(srcPtr: usize, srcLen: i32): i32 {
  if (srcPtr == 0 || srcLen < 3) return LANG_UNKNOWN;
  let lineEnd: i32 = srcLen;
  unsafe {
    let s = srcPtr as u8*;
    if (s[0] != 35u8 || s[1] != 33u8) return LANG_UNKNOWN;
    for (let i: i32 = 2; i < srcLen; i += 1) {
      if (s[i] == 10u8) {
        lineEnd = i;
        break;
      }
    }
    let pos: i32 = 2;
    while (pos < lineEnd && pgIsWs(s[pos] as i32)) pos += 1;
    // Scan tokens on the shebang line (handles both `/usr/bin/modelica` and `/usr/bin/env -S modelica`)
    let tokStart: i32 = pos;
    let lastBaseStart: i32 = -1;
    let lastBaseLen: i32 = 0;
    while (pos <= lineEnd) {
      let atEnd: bool = pos == lineEnd || pgIsWs(s[pos] as i32);
      if (atEnd) {
        if (pos > tokStart) {
          let baseStart: i32 = tokStart;
          for (let k: i32 = pos - 1; k >= tokStart; k -= 1) {
            if (s[k] == 47u8 || s[k] == 92u8) {
              baseStart = k + 1;
              break;
            }
          }
          let baseLen: i32 = pos - baseStart;
          if (!pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, "env" as u8*, 3) &&
              !(baseLen >= 1 && s[baseStart] == 45u8)) {
            if (pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, "modelica" as u8*, 8) ||
                pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, "omc" as u8*, 3)) {
              return LANG_MODELICA;
            }
            if (pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, "sysml" as u8*, 5) ||
                pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, "sysml2" as u8*, 6) ||
                pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, "kerml" as u8*, 5)) {
              return LANG_SYSML2;
            }
            if (pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, "psse" as u8*, 4) ||
                pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, "raw" as u8*, 3) ||
                pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, "dyr" as u8*, 3)) {
              return LANG_PSSE;
            }
            if (pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, "pscad" as u8*, 5) ||
                pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, "pscx" as u8*, 4)) {
              return LANG_PSCAD;
            }
            if ((gDynLangTable as usize) != 0) {
              let endId: i32 = LANG_DYNAMIC_BASE + gDynLangCount;
              for (let id: i32 = LANG_DYNAMIC_BASE; id < endId; id += 1) {
                let dp: usize = gDynLangTable[id];
                if (dp != 0) {
                  let d = dp as PolyglotLangDescriptor;
                  if (pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, d.schemePtr as u8*, d.schemeLen)) {
                    return d.langId;
                  }
                  if (d.shebangPtr != 0 && d.shebangLen > 0 &&
                      pgSliceEqAsciiCI(srcPtr, baseStart, baseLen, d.shebangPtr as u8*, d.shebangLen)) {
                    return d.langId;
                  }
                }
              }
            }
            lastBaseStart = baseStart;
            lastBaseLen = baseLen;
          }
        }
        tokStart = pos + 1;
      }
      pos += 1;
    }
    if (lastBaseStart >= 0 && lastBaseLen > 0) {
      let c0: i32 = s[lastBaseStart] as i32;
      if (!pgIsIdentChar(c0)) return LANG_UNKNOWN;
    }
  }
  return LANG_UNKNOWN;
}

// Extension-first dispatch with shebang fallback.
export function langDetect(pathPtr: usize, pathLen: i32, srcPtr: usize, srcLen: i32): i32 {
  let byExt: i32 = langDetectExt(pathPtr, pathLen);
  if (byExt != LANG_UNKNOWN) return byExt;
  return langDetectShebang(srcPtr, srcLen);
}

export function langIsDyrPath(pathPtr: usize, pathLen: i32): bool {
  unsafe {
    return pgEndsWithExt(pathPtr, pathLen, ".dyr" as u8*, 4);
  }
}

export function langHasSiblingDyrPath(rawPathPtr: usize, rawPathLen: i32, outLenPtr: usize): usize {
  unsafe {
    if (!pgEndsWithExt(rawPathPtr, rawPathLen, ".raw" as u8*, 4)) {
      if (outLenPtr != 0) (outLenPtr as i32*)[0] = 0;
      return 0;
    }
    let buf: usize = alloc((rawPathLen + 1) as usize);
    let dst = buf as u8*;
    let src = rawPathPtr as u8*;
    for (let i: i32 = 0; i < rawPathLen - 4; i += 1) {
      dst[i] = src[i];
    }
    dst[rawPathLen - 4] = 46u8;  // '.'
    dst[rawPathLen - 3] = 100u8; // 'd'
    dst[rawPathLen - 2] = 121u8; // 'y'
    dst[rawPathLen - 1] = 114u8; // 'r'
    dst[rawPathLen] = 0u8;
    if (outLenPtr != 0) (outLenPtr as i32*)[0] = rawPathLen;
    return buf;
  }
}

export function langStemName(pathPtr: usize, pathLen: i32, outLenPtr: usize): usize {
  unsafe {
    if (pathPtr == 0 || pathLen <= 0) {
      if (outLenPtr != 0) (outLenPtr as i32*)[0] = 0;
      return 0;
    }
    let p = pathPtr as u8*;
    let start: i32 = 0;
    let end: i32 = pathLen;
    for (let i: i32 = pathLen - 1; i >= 0; i -= 1) {
      let ch: i32 = p[i] as i32;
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
      let fallback: usize = alloc(6);
      let fb = fallback as u8*;
      fb[0] = 77u8;  // 'M'
      fb[1] = 111u8; // 'o'
      fb[2] = 100u8; // 'd'
      fb[3] = 101u8; // 'e'
      fb[4] = 108u8; // 'l'
      fb[5] = 0u8;
      if (outLenPtr != 0) (outLenPtr as i32*)[0] = 5;
      return fallback;
    }
    let out: usize = alloc((nLen + 2) as usize);
    let dst = out as u8*;
    let k: i32 = 0;
    let first: i32 = p[start] as i32;
    if (first >= 48 && first <= 57) {
      dst[0] = 77u8; // prefix 'M' if stem starts with digit
      k += 1;
    }
    for (let i: i32 = start; i < end; i += 1) {
      let ch: i32 = p[i] as i32;
      let isAlnum: bool = (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || (ch >= 48 && ch <= 57) || ch == 95;
      dst[k] = (ch as u8) if isAlnum else 95u8;
      k += 1;
    }
    dst[k] = 0u8;
    if (outLenPtr != 0) (outLenPtr as i32*)[0] = k;
    return out;
  }
}
