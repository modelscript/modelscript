// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Runtime Dynamic Polyglot Importer (`msImportFile`, `msImportSource`, `msImportPsseSources`).
// Provides an extensible adapter registry so native language bridges plug in cleanly without
// hard-coding unported `languages/*` modules during bootstrap.
import { alloc } from "@modelscript/std/mem/arena";
import { readFile } from "@modelscript/std/sys/bootstrap/fs";
import {
  LANG_MODELICA,
  LANG_PSCAD,
  LANG_PSSE,
  LANG_SYSML2,
  LANG_UNKNOWN,
  PolyglotImportResult,
  langDetect,
  langHasSiblingDyrPath,
  langIsDyrPath,
  polyglotResultNew,
} from "./polyglot-types";

export const MAX_POLYGLOT_LANG_ID: i32 = 32;

// Metadata envelope attached to `PolyglotImportResult.auxPtr` when a language is recognized
// but no native language lowering adapter has been linked yet.
export class PolyglotSourceMeta {
  lang: i32;
  srcPtr: usize;
  srcLen: i32;
  dyrPtr: usize;
  dyrLen: i32;
  targetPtr: usize;
  targetLen: i32;

  constructor(
    lang: i32,
    srcPtr: usize,
    srcLen: i32,
    dyrPtr: usize,
    dyrLen: i32,
    targetPtr: usize,
    targetLen: i32
  ) {
    this.lang = lang;
    this.srcPtr = srcPtr;
    this.srcLen = srcLen;
    this.dyrPtr = dyrPtr;
    this.dyrLen = dyrLen;
    this.targetPtr = targetPtr;
    this.targetLen = targetLen;
  }
}

export interface PolyglotLangAdapter {
  importSource(
    srcPtr: usize,
    srcLen: i32,
    dyrPtr: usize,
    dyrLen: i32,
    targetPtr: usize,
    targetLen: i32
  ): usize;
}

// Keep `PolyglotLangAdapter` live for standalone imports of `@modelscript/std/interop`.
class DefaultNoopLangAdapter implements PolyglotLangAdapter {
  importSource(
    srcPtr: usize,
    srcLen: i32,
    dyrPtr: usize,
    dyrLen: i32,
    targetPtr: usize,
    targetLen: i32
  ): usize {
    let _ = srcPtr + (srcLen as usize) + dyrPtr + (dyrLen as usize) + targetPtr + (targetLen as usize);
    return 0;
  }
}

let gLangAdapters: usize* = 0 as usize*;
let gLangAdapterReady: i32 = 0;

function liEnsureAdapterTable(): void {
  if (gLangAdapterReady != 0) return;
  unsafe {
    let bytes: usize = (MAX_POLYGLOT_LANG_ID as usize) * sizeof(usize);
    gLangAdapters = alloc(bytes) as usize*;
    for (let i: i32 = 0; i < MAX_POLYGLOT_LANG_ID; i += 1) {
      gLangAdapters[i] = 0;
    }
  }
  gLangAdapterReady = 1;
}

export function registerLangAdapter(langKind: i32, adapter: PolyglotLangAdapter): bool {
  if (langKind <= LANG_UNKNOWN || langKind >= MAX_POLYGLOT_LANG_ID) return false;
  liEnsureAdapterTable();
  unsafe {
    gLangAdapters[langKind] = adapter as usize;
  }
  return true;
}

export function clearLangAdapter(langKind: i32): void {
  if (langKind <= LANG_UNKNOWN || langKind >= MAX_POLYGLOT_LANG_ID) return;
  if (gLangAdapterReady == 0) return;
  unsafe {
    gLangAdapters[langKind] = 0;
  }
}

export function langHasAdapter(langKind: i32): bool {
  if (langKind <= LANG_UNKNOWN || langKind >= MAX_POLYGLOT_LANG_ID) return false;
  if (gLangAdapterReady == 0) return false;
  unsafe {
    return gLangAdapters[langKind] != 0;
  }
}

export function langIsBuiltinSupported(langKind: i32): bool {
  return langKind == LANG_MODELICA ||
    langKind == LANG_SYSML2 ||
    langKind == LANG_PSSE ||
    langKind == LANG_PSCAD;
}

function liReadWholeFileDyn(pathPtr: usize, pathLen: i32, outLenPtr: usize): usize {
  unsafe {
    if (pathPtr == 0 || pathLen <= 0) {
      if (outLenPtr != 0) (outLenPtr as i32*)[0] = 0;
      return 0;
    }
    let cap: i32 = 65536;
    while (cap <= 16777216) {
      let buf: usize = alloc((cap + 1) as usize);
      let n: i32 = readFile(pathPtr, pathLen as usize, buf, cap as usize);
      if (n == -2 || n >= cap) {
        cap = cap * 2;
        continue;
      }
      if (n < 0) {
        if (outLenPtr != 0) (outLenPtr as i32*)[0] = 0;
        return 0;
      }
      (buf as u8*)[n] = 0u8;
      if (outLenPtr != 0) (outLenPtr as i32*)[0] = n;
      return buf;
    }
    if (outLenPtr != 0) (outLenPtr as i32*)[0] = 0;
    return 0;
  }
}

function liDispatchImport(
  langKind: i32,
  srcPtr: usize,
  srcLen: i32,
  dyrPtr: usize,
  dyrLen: i32,
  targetPtr: usize,
  targetLen: i32
): usize {
  if (langKind <= LANG_UNKNOWN || langKind >= MAX_POLYGLOT_LANG_ID) {
    let errPtr: usize = polyglotResultNew(LANG_UNKNOWN);
    unsafe {
      (errPtr as PolyglotImportResult).errCount = 1;
    }
    return errPtr;
  }
  if (gLangAdapterReady != 0) {
    let adapterPtr: usize = 0;
    unsafe {
      adapterPtr = gLangAdapters[langKind];
    }
    if (adapterPtr != 0) {
      unsafe {
        let adapter = adapterPtr as PolyglotLangAdapter;
        return adapter.importSource(srcPtr, srcLen, dyrPtr, dyrLen, targetPtr, targetLen);
      }
    }
  }
  if (!langIsBuiltinSupported(langKind)) {
    let errPtr: usize = polyglotResultNew(LANG_UNKNOWN);
    unsafe {
      (errPtr as PolyglotImportResult).errCount = 1;
    }
    return errPtr;
  }
  let resPtr: usize = polyglotResultNew(langKind);
  let srcMeta = new PolyglotSourceMeta(langKind, srcPtr, srcLen, dyrPtr, dyrLen, targetPtr, targetLen);
  unsafe {
    let r = resPtr as PolyglotImportResult;
    r.auxPtr = srcMeta as usize;
    if ((srcPtr == 0 || srcLen <= 0) && (dyrPtr == 0 || dyrLen <= 0)) {
      r.errCount = 1;
    }
  }
  return resPtr;
}

export function msImportSource(
  langKind: i32,
  srcPtr: usize,
  srcLen: i32,
  targetPtr: usize,
  targetLen: i32
): usize {
  return liDispatchImport(langKind, srcPtr, srcLen, 0, 0, targetPtr, targetLen);
}

export function msImportPsseSources(
  rawSrcPtr: usize,
  rawSrcLen: i32,
  dyrSrcPtr: usize,
  dyrSrcLen: i32,
  targetPtr: usize,
  targetLen: i32
): usize {
  return liDispatchImport(LANG_PSSE, rawSrcPtr, rawSrcLen, dyrSrcPtr, dyrLenOrZero(dyrSrcPtr, dyrSrcLen), targetPtr, targetLen);
}

function dyrLenOrZero(dyrSrcPtr: usize, dyrSrcLen: i32): i32 {
  if (dyrSrcPtr == 0 || dyrSrcLen <= 0) return 0;
  return dyrSrcLen;
}

export function msImportFile(
  pathPtr: usize,
  pathLen: i32,
  targetPtr: usize,
  targetLen: i32
): usize {
  let lenOut: usize = alloc(8);
  let srcPtr: usize = liReadWholeFileDyn(pathPtr, pathLen, lenOut);
  let srcLen: i32 = 0;
  unsafe {
    srcLen = (lenOut as i32*)[0];
  }
  let lang: i32 = langDetect(pathPtr, pathLen, srcPtr, srcLen);
  if (lang == LANG_UNKNOWN) {
    let errPtr: usize = polyglotResultNew(LANG_UNKNOWN);
    unsafe {
      (errPtr as PolyglotImportResult).errCount = 1;
    }
    return errPtr;
  }
  if (srcPtr == 0 || srcLen <= 0) {
    let errPtr: usize = polyglotResultNew(lang);
    unsafe {
      (errPtr as PolyglotImportResult).errCount = 1;
    }
    return errPtr;
  }

  if (lang == LANG_PSSE) {
    if (langIsDyrPath(pathPtr, pathLen)) {
      return liDispatchImport(LANG_PSSE, 0, 0, srcPtr, srcLen, targetPtr, targetLen);
    }
    let dyrPathLenBox: usize = alloc(8);
    let dyrPathPtr: usize = langHasSiblingDyrPath(pathPtr, pathLen, dyrPathLenBox);
    let dyrPathLen: i32 = 0;
    unsafe {
      dyrPathLen = (dyrPathLenBox as i32*)[0];
    }
    let dyrSrcPtr: usize = 0;
    let dyrSrcLen: i32 = 0;
    if (dyrPathPtr != 0 && dyrPathLen > 0) {
      let dyrLenBox: usize = alloc(8);
      dyrSrcPtr = liReadWholeFileDyn(dyrPathPtr, dyrPathLen, dyrLenBox);
      unsafe {
        dyrSrcLen = (dyrLenBox as i32*)[0];
      }
    }
    return liDispatchImport(LANG_PSSE, srcPtr, srcLen, dyrSrcPtr, dyrSrcLen, targetPtr, targetLen);
  }

  return msImportSource(lang, srcPtr, srcLen, targetPtr, targetLen);
}
