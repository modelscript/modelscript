// SPDX-License-Identifier: AGPL-3.0-or-later
// Static Polyglot `import` Dispatch & AST Reification for `.mo`, `.sysml`, `.kerml`, `.raw`, `.dyr`, `.pscx`
// with shebang fallback, sibling `.dyr` resolution, and content-addressed import caching.
// Stage-0 compatible (zero generics, zero closures, strictly unsafe-audited).
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { readFile } from "@modelscript/std/sys/bootstrap/fs";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import {
  LANG_MODELICA,
  LANG_PSCAD,
  LANG_PSSE,
  LANG_SYSML2,
  LANG_UNKNOWN,
  PolyglotImportResult,
  PolyglotSymbolEntry,
  langDetect,
  langDetectScheme,
  langHasSiblingDyrPath,
  langIsDyrPath,
  langKindName,
  langStemName,
  polyglotResultSymbolAt,
} from "@modelscript/std/interop/polyglot-types";
import {
  PolyglotLangAdapter,
  langHasAdapter,
  langIsBuiltinSupported,
  msImportPsseSources,
  msImportSource,
} from "@modelscript/std/interop/lang-import";

// Keep `PolyglotLangAdapter` interface live for standalone compiler builds that import this module.
class NoopPolyglotAdapter implements PolyglotLangAdapter {
  importSource(
    srcPtr: usize,
    srcLen: i32,
    dyrPtr: usize,
    dyrLen: i32,
    targetPtr: usize,
    targetLen: i32
  ): usize {
    return 0;
  }
}
import { AstNode, NodeKind, appendChild, invalidateAppendChildCache, newNode } from "../ir/ast";

export function detectPolyglotImportLang(pathPtr: usize, pathLen: i32, srcPtr: usize, srcLen: i32): i32 {
  return langDetect(pathPtr, pathLen, srcPtr, srcLen);
}

function pdReadPolyglotFile(pathPtr: usize, pathLen: i32, outLenPtr: usize): usize {
  unsafe {
    if (pathPtr == 0 || pathLen <= 0) {
      (outLenPtr as i32*)[0] = -1;
      return 0;
    }
    let cap: i32 = 524288;
    let savedOff: usize = scratchMark();
    while (true) {
      let tmpBuf: usize = scratchAlloc(cap as usize);
      let n: i32 = readFile(pathPtr, pathLen as usize, tmpBuf, cap as usize);
      if (n == -2 || n >= cap) {
        scratchReset(savedOff);
        if (cap >= 67108864) {
          (outLenPtr as i32*)[0] = -2;
          return 0;
        }
        cap = cap * 2;
        continue;
      }
      (outLenPtr as i32*)[0] = n;
      if (n < 0) {
        scratchReset(savedOff);
        return 0;
      }
      let outBuf: usize = alloc((n + 1) as usize);
      let dst = outBuf as u8*;
      let src = tmpBuf as u8*;
      for (let i: i32 = 0; i < n; i += 1) dst[i] = src[i];
      dst[n] = 0u8;
      scratchReset(savedOff);
      return outBuf;
    }
  }
  return 0;
}

function pdReportErr(pathPtr: usize, pathLen: i32, msg: u8*, code: i32): void {
  let b = new ByteBuffer(256);
  unsafe {
    b.writeString("polyglot import error (" as u8*);
    if (pathPtr != 0 && pathLen > 0) b.writeBytes(pathPtr as u8*, pathLen as isize);
    b.writeString("): " as u8*);
    b.writeString(msg);
    if (code != 0) {
      b.writeString(" (errCount=" as u8*);
      b.writeDecimalI32(code);
      b.writeString(")" as u8*);
    }
    b.writeString("\n" as u8*);
    printError(b.data as usize, b.len as usize);
  }
}

class PolyglotCacheEntry {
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

  constructor() {
    this.langKind = 0;
    this.pathLen = 0;
    this.targetLen = 0;
    this.srcLen = 0;
    this.dyrLen = 0;
    this.srcHash = 0;
    this.dyrHash = 0;
    this.pathPtr = 0;
    this.targetPtr = 0;
    this.resPtr = 0;
  }
}

const POLY_CACHE_CAP: i32 = 64;
let gPdCache: usize* = 0 as usize*;
let gPdCacheCount: i32 = 0;

export function polyglotCacheCount(): i32 {
  return gPdCacheCount;
}

export function polyglotCacheReset(): void {
  gPdCacheCount = 0;
}

function pdFnvHash(ptr: usize, len: i32): i32 {
  if (ptr == 0 || len <= 0) return 0;
  let h: u32 = 2166136261u32;
  unsafe {
    let s = ptr as u8*;
    for (let i: i32 = 0; i < len; i += 1) {
      h = (h ^ (s[i] as u32)) * 16777619u32;
    }
  }
  return h as i32;
}

function pdCopyPermStr(src: usize, len: i32): usize {
  if (src == 0 || len <= 0) return 0;
  unsafe {
    let out: usize = alloc((len + 1) as usize);
    let d = out as u8*;
    let s = src as u8*;
    for (let i: i32 = 0; i < len; i += 1) d[i] = s[i];
    d[len] = 0u8;
    return out;
  }
}

function pdCStrLen(s: u8*): i32 {
  if ((s as usize) == 0) return 0;
  let n: i32 = 0;
  unsafe {
    while (s[n] != 0u8) n += 1;
  }
  return n;
}

function pdFindCached(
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
  unsafe {
    if ((gPdCache as usize) == 0) return 0;
    for (let i: i32 = 0; i < gPdCacheCount; i += 1) {
      let e = gPdCache[i] as PolyglotCacheEntry;
      if (
        e.langKind == langKind &&
        e.srcLen == srcLen &&
        e.dyrLen == dyrLen &&
        e.srcHash == srcHash &&
        e.dyrHash == dyrHash &&
        bytesSliceEqual(e.pathPtr, e.pathLen as usize, pathPtr, pathLen as usize) &&
        bytesSliceEqual(e.targetPtr, e.targetLen as usize, targetPtr, targetLen as usize)
      ) {
        return e.resPtr;
      }
    }
  }
  return 0;
}

function pdStoreCached(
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
  unsafe {
    if ((gPdCache as usize) == 0) {
      gPdCache = alloc((POLY_CACHE_CAP as usize) * sizeof(usize)) as usize*;
    }
    if (gPdCacheCount >= POLY_CACHE_CAP) return;
    let e = new PolyglotCacheEntry();
    e.langKind = langKind;
    e.pathPtr = pdCopyPermStr(pathPtr, pathLen);
    e.pathLen = pathLen;
    e.targetPtr = pdCopyPermStr(targetPtr, targetLen);
    e.targetLen = targetLen;
    e.srcLen = srcLen;
    e.dyrLen = dyrLen;
    e.srcHash = srcHash;
    e.dyrHash = dyrHash;
    e.resPtr = resPtr;
    gPdCache[gPdCacheCount] = e as usize;
    gPdCacheCount += 1;
  }
}

function pdMakeMetaProp(key: u8*, valPtr: usize, valLen: i32, intVal: i32): AstNode {
  let p: AstNode = newNode(NodeKind.Prop, 1, 1);
  unsafe {
    p.namePtr = key as usize;
    p.nameLen = pdCStrLen(key);
  }
  p.extPtr = valPtr;
  p.extLen = valLen;
  p.intVal = intVal;
  return p;
}

function pdSynthesizeEntity(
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
): AstNode? {
  let srcHash: i32 = pdFnvHash(srcPtr, srcLen);
  let dyrHash: i32 = pdFnvHash(dyrPtr, dyrLen);
  let resPtr: usize = pdFindCached(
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
    if (langKind == LANG_PSSE) {
      if (isDyrOnly) {
        resPtr = msImportPsseSources(0, 0, srcPtr, srcLen, targetPtr, targetLen);
      } else {
        resPtr = msImportPsseSources(srcPtr, srcLen, dyrPtr, dyrLen, targetPtr, targetLen);
      }
    } else if (langIsBuiltinSupported(langKind) || langHasAdapter(langKind)) {
      resPtr = msImportSource(langKind, srcPtr, srcLen, targetPtr, targetLen);
    } else {
      unsafe { pdReportErr(pathPtr, pathLen, "unsupported polyglot language kind" as u8*, langKind); }
      return null;
    }
    if (resPtr == 0) {
      unsafe { pdReportErr(pathPtr, pathLen, "import adapter returned null" as u8*, 0); }
      return null;
    }
    unsafe {
      let resCheck = resPtr as PolyglotImportResult;
      if (resCheck.errCount > 0) {
        pdReportErr(pathPtr, pathLen, "adapter failed with errors" as u8*, resCheck.errCount);
        return null;
      }
    }
    pdStoreCached(langKind, pathPtr, pathLen, targetPtr, targetLen, srcLen, srcHash, dyrLen, dyrHash, resPtr);
  }

  let ent: AstNode = newNode(NodeKind.Entity, 1, 1);
  ent.namePtr = pdCopyPermStr(entNamePtr, entNameLen);
  ent.nameLen = entNameLen;
  ent.resolvedIdx = langKind;

  unsafe {
    let langName: u8* = langKindName(langKind);
    appendChild(ent, pdMakeMetaProp("polyglot_lang" as u8*, langName as usize, pdCStrLen(langName), langKind));
    appendChild(ent, pdMakeMetaProp("polyglot_source" as u8*, pdCopyPermStr(pathPtr, pathLen), pathLen, srcLen));
    if (targetPtr != 0 && targetLen > 0) {
      appendChild(ent, pdMakeMetaProp("polyglot_target" as u8*, pdCopyPermStr(targetPtr, targetLen), targetLen, 0));
    }
    if (langKind == LANG_PSSE && dyrLen > 0) {
      appendChild(ent, pdMakeMetaProp("polyglot_dyr_len" as u8*, 0, 0, dyrLen));
    }
    // Eagerly materialize static symbol entries reported by the Language Bridge into native Entity props.
    let resObj = resPtr as PolyglotImportResult;
    for (let si: i32 = 0; si < resObj.symbolCount; si += 1) {
      let sp: usize = polyglotResultSymbolAt(resPtr, si);
      if (sp != 0) {
        let sym = sp as PolyglotSymbolEntry;
        let pn: AstNode = newNode(NodeKind.Prop, 1, 1);
        pn.namePtr = pdCopyPermStr(sym.namePtr, sym.nameLen);
        pn.nameLen = sym.nameLen;
        pn.intVal = sym.kind;
        if (sym.typePtr != 0 && sym.typeLen > 0) {
          let tn: AstNode = newNode(NodeKind.Ident, 1, 1);
          tn.namePtr = pdCopyPermStr(sym.typePtr, sym.typeLen);
          tn.nameLen = sym.typeLen;
          pn.typeNode = tn;
        }
        if (sym.hasDefault != 0) {
          let dv: AstNode = newNode(NodeKind.Float, 1, 1);
          dv.setFloatVal(sym.defaultVal);
          pn.right = dv;
        }
        appendChild(ent, pn);
      }
    }
  }
  return ent;
}

// Reifies an in-memory polyglot source buffer directly into an `AstNode` (`NodeKind.Entity`).
// Useful for REPL/IDE/test pipelines and shebang-dispatched virtual buffers without disk I/O.
export function expandPolyglotImportFromSource(
  pathPtr: usize,
  pathLen: i32,
  srcPtr: usize,
  srcLen: i32,
  dyrPtr: usize,
  dyrLen: i32,
  targetPtr: usize,
  targetLen: i32
): AstNode? {
  let lang: i32 = langDetect(pathPtr, pathLen, srcPtr, srcLen);
  if (lang == LANG_UNKNOWN) {
    unsafe { pdReportErr(pathPtr, pathLen, "unrecognized polyglot language extension or shebang" as u8*, 0); }
    return null;
  }
  let isDyrOnly: bool = lang == LANG_PSSE && langIsDyrPath(pathPtr, pathLen);
  let entNamePtr: usize = targetPtr;
  let entNameLen: i32 = targetLen;
  if (entNamePtr == 0 || entNameLen <= 0) {
    let stemLenBox: i32 = 0;
    unsafe {
      let boxPtr: usize = alloc(4);
      entNamePtr = langStemName(pathPtr, pathLen, boxPtr);
      stemLenBox = (boxPtr as i32*)[0];
    }
    entNameLen = stemLenBox;
  }
  return pdSynthesizeEntity(
    lang,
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
}

function pdDetectScheme(rawPtr: usize, rawLen: i32, outPathPtr: usize, outPathLen: usize): i32 {
  if (rawPtr == 0 || rawLen <= 2) return LANG_UNKNOWN;
  let colonIdx: i32 = -1;
  let scanMax: i32 = rawLen if rawLen < 32 else 32;
  unsafe {
    let p = rawPtr as u8*;
    for (let i = 0; i < scanMax; i++) {
      let c = p[i] as i32;
      if (c == 58) { // ':'
        colonIdx = i;
        break;
      }
      if (c == 47 || c == 92 || c == 46) break; // '/', '\', '.'
    }
  }
  if (colonIdx <= 0 || colonIdx + 1 >= rawLen) return LANG_UNKNOWN;
  let lang: i32 = langDetectScheme(rawPtr, colonIdx);
  if (lang != LANG_UNKNOWN) {
    unsafe {
      (outPathPtr as usize*)[0] = rawPtr + ((colonIdx + 1) as usize);
      (outPathLen as i32*)[0] = rawLen - colonIdx - 1;
    }
  }
  return lang;
}

// Walks top-level `NodeKind.Import` nodes in `prog`, dispatching any polyglot import
// (either pre-tagged with `resolvedIdx > 0`, scheme-qualified `<lang>:"path"`, or auto-detected via extension/shebang)
// and replacing the import node with synthesized `NodeKind.Entity` AST nodes.
export function expandPolyglotImports(prog: AstNode?): i32 {
  if (prog == null) return 0;
  let lenOut: usize = alloc(4);
  let strippedPtrOut: usize = alloc(8);
  let strippedLenOut: usize = alloc(4);
  let prev: AstNode? = null;
  let cur: AstNode? = prog.firstChild;

  while (cur != null) {
    let decl: AstNode = cur;
    let nextDecl: AstNode? = decl.next;
    let pathPtr: usize = decl.extPtr if (decl.extPtr != 0 && decl.extLen > 0) else decl.namePtr;
    let pathLen: i32 = decl.extLen if (decl.extPtr != 0 && decl.extLen > 0) else decl.nameLen;
    let schemeLang: i32 = pdDetectScheme(decl.namePtr, decl.nameLen, strippedPtrOut, strippedLenOut);
    if (schemeLang != LANG_UNKNOWN) {
      unsafe {
        pathPtr = (strippedPtrOut as usize*)[0];
        pathLen = (strippedLenOut as i32*)[0];
      }
    }
    let extLang: i32 = decl.resolvedIdx if decl.resolvedIdx > 0 else (schemeLang if schemeLang != LANG_UNKNOWN else langDetect(pathPtr, pathLen, 0, 0));

    if (decl.kind == NodeKind.Import && extLang > 0) {
      let srcPtr: usize = pdReadPolyglotFile(pathPtr, pathLen, lenOut);
      let srcLen: i32 = 0;
      unsafe { srcLen = (lenOut as i32*)[0]; }
      if (srcLen < 0) {
        unsafe { pdReportErr(pathPtr, pathLen, "failed to read imported file" as u8*, 0); }
        return -1;
      }
      let langKind: i32 = langDetect(pathPtr, pathLen, srcPtr, srcLen);
      if (langKind == LANG_UNKNOWN) langKind = extLang;

      let isDyrOnly: bool = false;
      let dyrPtr: usize = 0;
      let dyrLen: i32 = 0;
      if (langKind == LANG_PSSE) {
        if (langIsDyrPath(pathPtr, pathLen)) {
          isDyrOnly = true;
        } else {
          unsafe { (lenOut as i32*)[0] = 0; }
          let dyrPathPtr: usize = langHasSiblingDyrPath(pathPtr, pathLen, lenOut);
          let dyrPathLen: i32 = 0;
          unsafe { dyrPathLen = (lenOut as i32*)[0]; }
          if (dyrPathPtr != 0 && dyrPathLen > 0) {
            let sibPtr: usize = pdReadPolyglotFile(dyrPathPtr, dyrPathLen, lenOut);
            let sibLen: i32 = 0;
            unsafe { sibLen = (lenOut as i32*)[0]; }
            if (sibLen >= 0 && sibPtr != 0) {
              dyrPtr = sibPtr;
              dyrLen = sibLen;
            }
          }
        }
      }

      let synHead: AstNode? = null;
      let synTail: AstNode? = null;
      let hasProp: bool = false;
      let propCur: AstNode? = decl.firstChild;
      while (propCur != null) {
        let prop: AstNode = propCur;
        if (prop.kind == NodeKind.Prop && prop.extLen > 0) {
          hasProp = true;
          let entNamePtr: usize = prop.namePtr if prop.nameLen > 0 else prop.extPtr;
          let entNameLen: i32 = prop.nameLen if prop.nameLen > 0 else prop.extLen;
          let ent: AstNode? = pdSynthesizeEntity(
            langKind,
            pathPtr,
            pathLen,
            isDyrOnly,
            srcPtr,
            srcLen,
            dyrPtr,
            dyrLen,
            prop.extPtr,
            prop.extLen,
            entNamePtr,
            entNameLen
          );
          if (ent == null) return -1;
          let entNode: AstNode = ent;
          entNode.next = null;
          if (synTail == null) {
            synHead = entNode;
            synTail = entNode;
          } else {
            let tailNode: AstNode = synTail;
            tailNode.next = entNode;
            synTail = entNode;
          }
        }
        propCur = prop.next;
      }

      if (!hasProp) {
        unsafe { (lenOut as i32*)[0] = 0; }
        let stemPtr: usize = langStemName(pathPtr, pathLen, lenOut);
        let stemLen: i32 = 0;
        unsafe { stemLen = (lenOut as i32*)[0]; }
        let ent: AstNode? = pdSynthesizeEntity(
          langKind,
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
        if (ent == null) return -1;
        let entNode: AstNode = ent;
        entNode.next = null;
        synHead = entNode;
        synTail = entNode;
      }

      if (synHead != null && synTail != null) {
        synTail.next = nextDecl;
        if (prev == null) prog.firstChild = synHead;
        else prev.next = synHead;
        prev = synTail;
      } else {
        if (prev == null) prog.firstChild = nextDecl;
        else prev.next = nextDecl;
      }
      cur = nextDecl;
      continue;
    }

    prev = cur;
    cur = nextDecl;
  }

  invalidateAppendChildCache();
  return 0;
}

function pdEqAsciiCI(sv: String, lit: u8*, litLen: i32): bool {
  if ((sv.len as i32) != litLen) return false;
  unsafe {
    for (let i: i32 = 0; i < litLen; i += 1) {
      let a = sv.data[i] as i32;
      let b = lit[i] as i32;
      if (a >= 65 && a <= 90) a += 32;
      if (b >= 65 && b <= 90) b += 32;
      if (a != b) return false;
    }
  }
  return true;
}

function pdParseLangFlag(langFlag: String): i32 {
  if (langFlag.len == 0) return LANG_UNKNOWN;
  unsafe {
    if (pdEqAsciiCI(langFlag, "modelica" as u8*, 8) || pdEqAsciiCI(langFlag, "mo" as u8*, 2)) return LANG_MODELICA;
    if (
      pdEqAsciiCI(langFlag, "sysml2" as u8*, 6) ||
      pdEqAsciiCI(langFlag, "sysml" as u8*, 5) ||
      pdEqAsciiCI(langFlag, "kerml" as u8*, 5)
    ) return LANG_SYSML2;
    if (pdEqAsciiCI(langFlag, "pscad" as u8*, 5) || pdEqAsciiCI(langFlag, "pscx" as u8*, 4)) return LANG_PSCAD;
    if (
      pdEqAsciiCI(langFlag, "psse" as u8*, 4) ||
      pdEqAsciiCI(langFlag, "raw" as u8*, 3) ||
      pdEqAsciiCI(langFlag, "dyr" as u8*, 3)
    ) return LANG_PSSE;
  }
  return -1;
}

// Compact CLI helper for `msc check <file> --lang=modelica|sysml2|pscad|psse`.
// Auto-detects language by extension/shebang when `langFlag` is empty.
// Prints a concise parse/check summary and returns 0 on ok or 2 on error.
export function runCliPolyglotCheck(inPath: String, langFlag: String): i32 {
  let pathPtr: usize = inPath.data as usize;
  let pathLen: i32 = inPath.len as i32;
  let forcedLang: i32 = pdParseLangFlag(langFlag);
  if (forcedLang < 0) {
    unsafe { pdReportErr(pathPtr, pathLen, "unknown --lang flag (expected modelica|sysml2|pscad|psse)" as u8*, 0); }
    return 2;
  }

  let lenOut: usize = alloc(4);
  let srcPtr: usize = pdReadPolyglotFile(pathPtr, pathLen, lenOut);
  let srcLen: i32 = 0;
  unsafe { srcLen = (lenOut as i32*)[0]; }
  if (srcLen < 0) {
    unsafe { pdReportErr(pathPtr, pathLen, "failed to read polyglot source file" as u8*, 0); }
    return 2;
  }

  let langKind: i32 = forcedLang if forcedLang > 0 else langDetect(pathPtr, pathLen, srcPtr, srcLen);
  if (langKind == LANG_UNKNOWN) {
    unsafe { pdReportErr(pathPtr, pathLen, "unrecognized polyglot language extension or shebang" as u8*, 0); }
    return 2;
  }

  let dyrLen: i32 = 0;
  let resPtr: usize = 0;
  if (langKind == LANG_PSSE) {
    if (langIsDyrPath(pathPtr, pathLen)) {
      resPtr = msImportPsseSources(0, 0, srcPtr, srcLen, 0, 0);
    } else {
      let dyrPtr: usize = 0;
      unsafe { (lenOut as i32*)[0] = 0; }
      let sibPathPtr: usize = langHasSiblingDyrPath(pathPtr, pathLen, lenOut);
      let sibPathLen: i32 = 0;
      unsafe { sibPathLen = (lenOut as i32*)[0]; }
      if (sibPathPtr != 0 && sibPathLen > 0) {
        let sibPtr: usize = pdReadPolyglotFile(sibPathPtr, sibPathLen, lenOut);
        let sibLen: i32 = 0;
        unsafe { sibLen = (lenOut as i32*)[0]; }
        if (sibLen >= 0 && sibPtr != 0) {
          dyrPtr = sibPtr;
          dyrLen = sibLen;
        }
      }
      resPtr = msImportPsseSources(srcPtr, srcLen, dyrPtr, dyrLen, 0, 0);
    }
  } else {
    resPtr = msImportSource(langKind, srcPtr, srcLen, 0, 0);
  }

  if (resPtr == 0) {
    unsafe { pdReportErr(pathPtr, pathLen, "polyglot adapter returned null" as u8*, 0); }
    return 2;
  }
  unsafe {
    let res = resPtr as PolyglotImportResult;
    if (res.errCount > 0) {
      pdReportErr(pathPtr, pathLen, "polyglot check failed with errors" as u8*, res.errCount);
      return 2;
    }
  }

  let ob = new ByteBuffer(256);
  unsafe {
    ob.writeString("polyglot ok: lang=" as u8*);
    ob.writeString(langKindName(langKind));
    ob.writeString(" file=" as u8*);
    ob.writeView(inPath);
    ob.writeString(" bytes=" as u8*);
    ob.writeDecimalI32(srcLen);
    if (langKind == LANG_PSSE && dyrLen > 0) {
      ob.writeString(" dyr_bytes=" as u8*);
      ob.writeDecimalI32(dyrLen);
    }
    ob.writeString("\n" as u8*);
  }
  print(ob.data as usize, ob.len as usize);
  return 0;
}
