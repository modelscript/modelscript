// SPDX-License-Identifier: AGPL-3.0-or-later
// Static Polyglot `import` Dispatch & AST Reification for `.mo`, `.sysml`, `.kerml`, `.raw`, `.dyr`, `.pscx`.

import {
  alloc,
  host_eprint,
  host_read_file,
  scratchAlloc,
  scratchMark,
  scratchReset,
  sliceEq,
} from "../stage0/arena";
import { AstNode, NK_IMPORT, NK_PROP } from "../stage0/ast";
import { Buf, bufBytes, bufI32, bufNew, bufStr } from "./buf";
import {
  LANG_MODELICA,
  LANG_PSCAD,
  LANG_PSSE,
  LANG_SYSML2,
  langHasSiblingDyrPath,
  langStemName,
  PolyglotImportResult,
} from "../std/interop/polyglot-types";
import {
  appendOntoBlocksToEntity,
  appendPscadTableBlockToEntity,
  appendPsseTableBlocksToEntity,
  appendSysmlTableBlockToEntity,
  daeBuilderToAstEntity,
  ontoModelToAstEntity,
} from "./polyglot-ast";
import { modelicaImportSource } from "../languages/modelica/import-adapter";
import { sysml2ImportSource } from "../languages/sysml2/import-adapter";
import { psseImportSource } from "../languages/psse/import-adapter";
import { pscadImportSource } from "../languages/pscad/import-adapter";

@unsafe
fn readPolyglotFile(pathPtr: usize, pathLen: i32, outLenPtr: usize): usize {
  if (pathPtr == 0 || pathLen <= 0) {
    store<i32>(outLenPtr, -1);
    return 0;
  }
  let cap: i32 = 524288;
  let mark: usize = scratchMark();
  while (true) {
    let tmpBuf: usize = scratchAlloc(cap);
    let n: i32 = host_read_file(pathPtr, pathLen, tmpBuf, cap);
    if (n == -2 || n >= cap) {
      scratchReset(mark);
      if (cap >= 67108864) {
        store<i32>(outLenPtr, -2);
        return 0;
      }
      cap = cap * 2;
      continue;
    }
    store<i32>(outLenPtr, n);
    if (n < 0) {
      scratchReset(mark);
      return 0;
    }
    let outBuf: usize = alloc(n + 1);
    for (let i: i32 = 0; i < n; i += 1) {
      store<u8>(outBuf + (i as usize), load<u8>(tmpBuf + (i as usize)));
    }
    store<u8>(outBuf + (n as usize), 0);
    scratchReset(mark);
    return outBuf;
  }
  return 0;
}

@unsafe
fn endsWithDyr(pathPtr: usize, pathLen: i32): bool {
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

@unsafe
fn reportPolyglotErr(pathPtr: usize, pathLen: i32, msg: ptr<u8>, code: i32): void {
  let b: usize = bufNew(256);
  bufStr(b, "polyglot import error (");
  if (pathPtr != 0 && pathLen > 0) {
    bufBytes(b, pathPtr as ptr<u8>, pathLen);
  }
  bufStr(b, "): ");
  bufStr(b, msg);
  if (code != 0) {
    bufStr(b, " (errCount=");
    bufI32(b, code);
    bufStr(b, ")");
  }
  bufStr(b, "\n");
  let ob: Buf = changetype<Buf>(b);
  host_eprint(ob.data as usize, ob.len);
}

struct PolyglotCacheEntry {
  langKind: i32;
  pathLen: i32;
  targetLen: i32;
  srcLen: i32;
  dyrLen: i32;
  srcHash: i32;
  dyrHash: i32;
  pathPtr: usize;
  targetPtr: usize;
  resPtr: usize;
}

const POLY_CACHE_CAP: i32 = 64;
let gPolyCache: usize = 0;
let gPolyCacheCount: i32 = 0;

@unsafe
fn polyFnvHash(ptr: usize, len: i32): i32 {
  if (ptr == 0 || len <= 0) return 0;
  let h: u32 = 2166136261 as u32;
  for (let i: i32 = 0; i < len; i += 1) {
    h = (h ^ (load<u8>(ptr + (i as usize)) as u32)) * (16777619 as u32);
  }
  return h as i32;
}

@unsafe
fn copyPermStr(src: usize, len: i32): usize {
  if (src == 0 || len <= 0) return 0;
  let out: usize = alloc(len + 1);
  for (let i: i32 = 0; i < len; i += 1) {
    store<u8>(out + (i as usize), load<u8>(src + (i as usize)));
  }
  store<u8>(out + (len as usize), 0);
  return out;
}

@unsafe
fn findCachedPolyglotResult(
  langKind: i32,
  pathPtr: usize,
  pathLen: i32,
  targetPtr: usize,
  targetLen: i32,
  srcLen: i32,
  srcHash: i32,
  dyrLen: i32,
  dyrHash: i32
): usize {
  if (gPolyCache == 0) return 0;
  for (let i: i32 = 0; i < gPolyCacheCount; i += 1) {
    let e: PolyglotCacheEntry = changetype<PolyglotCacheEntry>(gPolyCache + ((i * sizeof(PolyglotCacheEntry)) as usize));
    if (
      e.langKind == langKind &&
      e.srcLen == srcLen &&
      e.dyrLen == dyrLen &&
      e.srcHash == srcHash &&
      e.dyrHash == dyrHash &&
      sliceEq(e.pathPtr, e.pathLen, pathPtr, pathLen) &&
      sliceEq(e.targetPtr, e.targetLen, targetPtr, targetLen)
    ) {
      return e.resPtr;
    }
  }
  return 0;
}

@unsafe
fn storeCachedPolyglotResult(
  langKind: i32,
  pathPtr: usize,
  pathLen: i32,
  targetPtr: usize,
  targetLen: i32,
  srcLen: i32,
  srcHash: i32,
  dyrLen: i32,
  dyrHash: i32,
  resPtr: usize
): void {
  if (resPtr == 0) return;
  if (gPolyCache == 0) {
    gPolyCache = alloc(POLY_CACHE_CAP * sizeof(PolyglotCacheEntry));
  }
  if (gPolyCacheCount >= POLY_CACHE_CAP) return;
  let e: PolyglotCacheEntry = changetype<PolyglotCacheEntry>(gPolyCache + ((gPolyCacheCount * sizeof(PolyglotCacheEntry)) as usize));
  e.langKind = langKind;
  e.pathPtr = copyPermStr(pathPtr, pathLen);
  e.pathLen = pathLen;
  e.targetPtr = copyPermStr(targetPtr, targetLen);
  e.targetLen = targetLen;
  e.srcLen = srcLen;
  e.dyrLen = dyrLen;
  e.srcHash = srcHash;
  e.dyrHash = dyrHash;
  e.resPtr = resPtr;
  gPolyCacheCount += 1;
}

@unsafe
fn synthesizePolyglotEntity(
  langKind: i32,
  pathPtr: usize,
  pathLen: i32,
  isDyrOnly: bool,
  srcPtr: usize,
  srcLen: i32,
  dyrPtr: usize,
  dyrLen: i32,
  targetPtr: usize,
  targetLen: i32,
  entNamePtr: usize,
  entNameLen: i32
): usize {
  let srcHash: i32 = polyFnvHash(srcPtr, srcLen);
  let dyrHash: i32 = polyFnvHash(dyrPtr, dyrLen);
  let resPtr: usize = findCachedPolyglotResult(
    langKind,
    pathPtr,
    pathLen,
    targetPtr,
    targetLen,
    srcLen,
    srcHash,
    dyrLen,
    dyrHash
  );
  if (resPtr == 0) {
    if (langKind == LANG_MODELICA) {
      resPtr = modelicaImportSource(srcPtr, srcLen, targetPtr, targetLen);
    } else if (langKind == LANG_SYSML2) {
      resPtr = sysml2ImportSource(srcPtr, srcLen, targetPtr, targetLen);
    } else if (langKind == LANG_PSSE) {
      if (isDyrOnly) {
        resPtr = psseImportSource(0, 0, srcPtr, srcLen, targetPtr, targetLen);
      } else {
        resPtr = psseImportSource(srcPtr, srcLen, dyrPtr, dyrLen, targetPtr, targetLen);
      }
    } else if (langKind == LANG_PSCAD) {
      resPtr = pscadImportSource(srcPtr, srcLen, targetPtr, targetLen);
    } else {
      reportPolyglotErr(pathPtr, pathLen, "unsupported polyglot language kind" as ptr<u8>, langKind);
      return 0;
    }

    if (resPtr == 0) {
      reportPolyglotErr(pathPtr, pathLen, "import adapter returned null" as ptr<u8>, 0);
      return 0;
    }

    let resCheck: PolyglotImportResult = changetype<PolyglotImportResult>(resPtr);
    if (resCheck.errCount > 0) {
      reportPolyglotErr(pathPtr, pathLen, "adapter failed with errors" as ptr<u8>, resCheck.errCount);
      return 0;
    }
    storeCachedPolyglotResult(
      langKind,
      pathPtr,
      pathLen,
      targetPtr,
      targetLen,
      srcLen,
      srcHash,
      dyrLen,
      dyrHash,
      resPtr
    );
  }

  let res: PolyglotImportResult = changetype<PolyglotImportResult>(resPtr);

  let entPtr: usize = 0;
  if (res.daePtr != 0) {
    entPtr = daeBuilderToAstEntity(res.daePtr, entNamePtr, entNameLen);
    appendOntoBlocksToEntity(entPtr, res.ontoPtr);
  } else if (res.ontoPtr != 0) {
    entPtr = ontoModelToAstEntity(res.ontoPtr, entNamePtr, entNameLen);
  } else {
    reportPolyglotErr(pathPtr, pathLen, "adapter produced neither DAE nor ontology model" as ptr<u8>, 0);
    return 0;
  }

  if (langKind == LANG_PSSE && res.auxPtr != 0 && !isDyrOnly) {
    appendPsseTableBlocksToEntity(entPtr, res.auxPtr);
  } else if (langKind == LANG_PSCAD && res.tablePtr != 0) {
    appendPscadTableBlockToEntity(entPtr, res.tablePtr);
  } else if (langKind == LANG_SYSML2 && res.tablePtr != 0) {
    appendSysmlTableBlockToEntity(entPtr, res.tablePtr);
  }
  return entPtr;
}

@unsafe
export fn expandPolyglotImports(progPtr: usize): i32 {
  if (progPtr == 0) return 0;
  let prog: AstNode = changetype<AstNode>(progPtr);
  let lenOut: usize = alloc(4);
  let prev: usize = 0;
  let cur: usize = prog.firstChild;

  while (cur != 0) {
    let decl: AstNode = changetype<AstNode>(cur);
    let nextDecl: usize = decl.next;
    if (decl.kind == NK_IMPORT && decl.resolvedIdx > 0) {
      let pathPtr: usize = decl.extPtr != 0 && decl.extLen > 0 ? decl.extPtr : decl.namePtr;
      let pathLen: i32 = decl.extPtr != 0 && decl.extLen > 0 ? decl.extLen : decl.nameLen;
      let srcPtr: usize = readPolyglotFile(pathPtr, pathLen, lenOut);
      let srcLen: i32 = load<i32>(lenOut);
      if (srcLen < 0) {
        reportPolyglotErr(pathPtr, pathLen, "failed to read imported file" as ptr<u8>, 0);
        return -1;
      }

      let isDyrOnly: bool = false;
      let dyrPtr: usize = 0;
      let dyrLen: i32 = 0;
      if (decl.resolvedIdx == LANG_PSSE) {
        if (endsWithDyr(pathPtr, pathLen)) {
          isDyrOnly = true;
        } else {
          let dyrPathLen: i32 = 0;
          store<i32>(lenOut, 0);
          let dyrPathPtr: usize = langHasSiblingDyrPath(pathPtr, pathLen, lenOut);
          dyrPathLen = load<i32>(lenOut);
          if (dyrPathPtr != 0 && dyrPathLen > 0) {
            let sibPtr: usize = readPolyglotFile(dyrPathPtr, dyrPathLen, lenOut);
            let sibLen: i32 = load<i32>(lenOut);
            if (sibLen >= 0 && sibPtr != 0) {
              dyrPtr = sibPtr;
              dyrLen = sibLen;
            }
          }
        }
      }

      let synHead: usize = 0;
      let synTail: usize = 0;
      let hasProp: bool = false;
      let propCur: usize = decl.firstChild;
      while (propCur != 0) {
        let prop: AstNode = changetype<AstNode>(propCur);
        if (prop.kind == NK_PROP && prop.extLen > 0) {
          hasProp = true;
          let targetPtr: usize = prop.extPtr;
          let targetLen: i32 = prop.extLen;
          let entNamePtr: usize = prop.nameLen > 0 ? prop.namePtr : prop.extPtr;
          let entNameLen: i32 = prop.nameLen > 0 ? prop.nameLen : prop.extLen;
          let entPtr: usize = synthesizePolyglotEntity(
            decl.resolvedIdx,
            pathPtr,
            pathLen,
            isDyrOnly,
            srcPtr,
            srcLen,
            dyrPtr,
            dyrLen,
            targetPtr,
            targetLen,
            entNamePtr,
            entNameLen
          );
          if (entPtr == 0) return -1;
          changetype<AstNode>(entPtr).next = 0;
          if (synHead == 0) {
            synHead = entPtr;
            synTail = entPtr;
          } else {
            changetype<AstNode>(synTail).next = entPtr;
            synTail = entPtr;
          }
        }
        propCur = prop.next;
      }

      if (!hasProp) {
        store<i32>(lenOut, 0);
        let stemPtr: usize = langStemName(pathPtr, pathLen, lenOut);
        let stemLen: i32 = load<i32>(lenOut);
        let entPtr: usize = synthesizePolyglotEntity(
          decl.resolvedIdx,
          pathPtr,
          pathLen,
          isDyrOnly,
          srcPtr,
          srcLen,
          dyrPtr,
          dyrLen,
          0,
          0,
          stemPtr,
          stemLen
        );
        if (entPtr == 0) return -1;
        changetype<AstNode>(entPtr).next = 0;
        synHead = entPtr;
        synTail = entPtr;
      }

      if (synHead != 0) {
        changetype<AstNode>(synTail).next = nextDecl;
        if (prev == 0) {
          prog.firstChild = synHead;
        } else {
          changetype<AstNode>(prev).next = synHead;
        }
        prev = synTail;
      } else {
        if (prev == 0) {
          prog.firstChild = nextDecl;
        } else {
          changetype<AstNode>(prev).next = nextDecl;
        }
      }
      cur = nextDecl;
      continue;
    }
    prev = cur;
    cur = nextDecl;
  }

  return 0;
}
