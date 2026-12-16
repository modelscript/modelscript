// SPDX-License-Identifier: AGPL-3.0-or-later
// Unified Runtime Dynamic Polyglot Importer for ModelScript (`msImportFile`, `msImportSource`).

import { host_read_file } from "../../stage0/arena";
import { stdAlloc } from "../alloc/arena";
import { modelicaImportSource } from "../../languages/modelica/import-adapter";
import { sysml2ImportSource } from "../../languages/sysml2/import-adapter";
import { psseImportSource } from "../../languages/psse/import-adapter";
import { pscadImportSource } from "../../languages/pscad/import-adapter";
import {
  LANG_MODELICA,
  LANG_PSCAD,
  LANG_PSSE,
  LANG_SYSML2,
  LANG_UNKNOWN,
  langDetectExt,
  langHasSiblingDyrPath,
  PolyglotImportResult,
  polyglotResultNew,
} from "./polyglot-types";

@unsafe
function readWholeFileDyn(pathPtr: usize, pathLen: i32, outLenPtr: usize): usize {
  if (pathPtr == 0 || pathLen <= 0) {
    if (outLenPtr != 0) store<i32>(outLenPtr, 0);
    return 0;
  }
  let cap: i32 = 65536;
  while (cap <= 16777216) {
    let buf: usize = stdAlloc(cap + 1);
    let n: i32 = host_read_file(pathPtr, pathLen, buf, cap);
    if (n == -2 || n >= cap) {
      cap = cap * 2;
      continue;
    }
    if (n < 0) {
      if (outLenPtr != 0) store<i32>(outLenPtr, 0);
      return 0;
    }
    store<u8>(buf + (n as usize), 0);
    if (outLenPtr != 0) store<i32>(outLenPtr, n);
    return buf;
  }
  if (outLenPtr != 0) store<i32>(outLenPtr, 0);
  return 0;
}

@unsafe
function endsWithDyr(pathPtr: usize, pathLen: i32): bool {
  if (pathPtr == 0 || pathLen < 4) return false;
  let off: i32 = pathLen - 4;
  let c0: i32 = load<u8>(pathPtr + (off as usize)) as i32;
  let c1: i32 = load<u8>(pathPtr + ((off + 1) as usize)) as i32;
  let c2: i32 = load<u8>(pathPtr + ((off + 2) as usize)) as i32;
  let c3: i32 = load<u8>(pathPtr + ((off + 3) as usize)) as i32;
  if (c1 >= 65 && c1 <= 90) c1 += 32;
  if (c2 >= 65 && c2 <= 90) c2 += 32;
  if (c3 >= 65 && c3 <= 90) c3 += 32;
  return c0 == 46 && c1 == 100 && c2 == 121 && c3 == 114;
}

export fn msImportSource(
  langKind: i32,
  srcPtr: usize,
  srcLen: i32,
  targetPtr: usize,
  targetLen: i32
): usize {
  if (langKind == LANG_MODELICA) {
    return modelicaImportSource(srcPtr, srcLen, targetPtr, targetLen);
  }
  if (langKind == LANG_SYSML2) {
    return sysml2ImportSource(srcPtr, srcLen, targetPtr, targetLen);
  }
  if (langKind == LANG_PSSE) {
    return psseImportSource(srcPtr, srcLen, 0, 0, targetPtr, targetLen);
  }
  if (langKind == LANG_PSCAD) {
    return pscadImportSource(srcPtr, srcLen, targetPtr, targetLen);
  }
  let errRes: usize = polyglotResultNew(LANG_UNKNOWN);
  changetype<PolyglotImportResult>(errRes).errCount = 1;
  return errRes;
}

export fn msImportPsseSources(
  rawSrcPtr: usize,
  rawSrcLen: i32,
  dyrSrcPtr: usize,
  dyrSrcLen: i32,
  targetPtr: usize,
  targetLen: i32
): usize {
  return psseImportSource(rawSrcPtr, rawSrcLen, dyrSrcPtr, dyrSrcLen, targetPtr, targetLen);
}

@unsafe
export fn msImportFile(
  pathPtr: usize,
  pathLen: i32,
  targetPtr: usize,
  targetLen: i32
): usize {
  let lang: i32 = langDetectExt(pathPtr, pathLen);
  if (lang == LANG_UNKNOWN) {
    let errRes: usize = polyglotResultNew(LANG_UNKNOWN);
    changetype<PolyglotImportResult>(errRes).errCount = 1;
    return errRes;
  }

  let lenOut: usize = stdAlloc(8);
  let srcPtr: usize = readWholeFileDyn(pathPtr, pathLen, lenOut);
  let srcLen: i32 = load<i32>(lenOut);
  if (srcPtr == 0 || srcLen <= 0) {
    let errRes: usize = polyglotResultNew(lang);
    changetype<PolyglotImportResult>(errRes).errCount = 1;
    return errRes;
  }

  if (lang == LANG_PSSE) {
    if (endsWithDyr(pathPtr, pathLen)) {
      return psseImportSource(0, 0, srcPtr, srcLen, targetPtr, targetLen);
    }
    let dyrPathLenBox: usize = stdAlloc(8);
    let dyrPathPtr: usize = langHasSiblingDyrPath(pathPtr, pathLen, dyrPathLenBox);
    let dyrPathLen: i32 = load<i32>(dyrPathLenBox);
    let dyrSrcPtr: usize = 0;
    let dyrSrcLen: i32 = 0;
    if (dyrPathPtr != 0 && dyrPathLen > 0) {
      let dyrLenBox: usize = stdAlloc(8);
      dyrSrcPtr = readWholeFileDyn(dyrPathPtr, dyrPathLen, dyrLenBox);
      dyrSrcLen = load<i32>(dyrLenBox);
    }
    return psseImportSource(srcPtr, srcLen, dyrSrcPtr, dyrSrcLen, targetPtr, targetLen);
  }

  return msImportSource(lang, srcPtr, srcLen, targetPtr, targetLen);
}
