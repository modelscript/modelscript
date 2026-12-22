// SPDX-License-Identifier: AGPL-3.0-or-later
// AOT binary GLR parser driver: loads embedded TBLB v2 bytes (or `--tables=<path>` override) once and parses source.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { readFile } from "@modelscript/std/sys/bootstrap/fs";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { DslLexer, LANG_EN, LexerModeSnapshot, LEX_EOF, LEX_FLOAT, LEX_IDENT, LEX_KW_BASE, LEX_OP_BASE, Token } from "./lexer";
import { CstArena, CstErrorMeta, TextEdit } from "./cst";
import { glrParse, glrParseIncremental, glrSetActiveCombTable, glrSetActiveFieldMap, GlrTable } from "./glr";
import { glrSetActivePrecTable } from "./disambig";
import { GlrAction, recSetActiveCombTable, recSetActiveRecvTable } from "./recovery";
import {
  GlrCombTable,
  GlrFieldEntry,
  GlrLsptCompKw,
  GlrLsptFoldRule,
  GlrLsptSymRule,
  GlrLsptTable,
  GlrRecvTable,
  GlrSemtEntry,
  GlrSymNameEntry,
  glrLoadTablesBlob,
  glrLoadTablesBlobComb,
  glrLoadTablesBlobFieldMap,
  glrLoadTablesBlobFields,
  glrLoadTablesBlobLexer,
  glrLoadTablesBlobLspt,
  glrLoadTablesBlobPrec,
  glrLoadTablesBlobRecv,
  glrLoadTablesBlobSemt,
  glrLoadTablesBlobSymNames,
  glrLookupActionComb,
  glrLookupGotoComb,
  glrWrapCombAsTableView,
  TBLB_MAGIC,
  TBLB_VERSION_V2,
} from "./table-codec";
import { loadEmbeddedModelscriptTblb } from "../../gen/modelscript-tblb";

function readLeU32Safe(ptr: usize, off: i32): i32 {
  unsafe { let b = ptr as u8*;
  return (b[off] as i32) |
    ((b[off + 1] as i32) << 8) |
    ((b[off + 2] as i32) << 16) |
    ((b[off + 3] as i32) << 24); }
}

function hasLangDirectivePrefix(src: String): bool {
  let sLen = src.len as i32;
  let limit = sLen if sLen < 512 else 512;
  let b = src.data as u8*;
  let i = 0;
  while (i + 4 < limit) {
    unsafe { if (
      (b[i] as i32) == '@' &&
      (b[i + 1] as i32) == 'l' &&
      (b[i + 2] as i32) == 'a' &&
      (b[i + 3] as i32) == 'n' &&
      (b[i + 4] as i32) == 'g'
    ) {
      return true;
    } }
    i += 1;
  }
  return false;
}

// Snapshot-aware incremental relexing using Worker 2B's `LexerModeSnapshot` API.
// Safely supports edits < 512B, block comments, line comments, and nested modal templates
// without forcing a full prefix re-lex.
@alloc(ManualScratch)
export function relexLexerIncrementalWithSnapshots(
  lex: DslLexer,
  prevSrc: String,
  newSrc: String,
  edit: TextEdit
): bool {
  let prevLen = prevSrc.len as i32;
  let newLen = newSrc.len as i32;
  let prevPtr = prevSrc.data as usize;
  let newPtr = newSrc.data as usize;
  let s = edit.startByte;
  let oe = edit.oldEndByte;
  let ne = edit.newEndByte;
  let delta = ne - oe;

  if (
    prevPtr == 0 ||
    newPtr == 0 ||
    prevLen <= 0 ||
    newLen <= 0 ||
    s < 0 ||
    oe < s ||
    ne < s ||
    oe > prevLen ||
    ne > newLen ||
    prevLen + delta != newLen ||
    lex.indentEnabled != 0 ||
    lex.recordTrivia ||
    lex.regexTokens.len > 0 ||
    lex.tokCount <= 1 ||
    lex.modeSnapCount != lex.tokCount ||
    lex.toksPtr == 0 ||
    lex.modeSnapPtr == 0 ||
    lex.srcPtr != prevPtr ||
    lex.srcLen != prevLen
  ) {
    lex.resetForSource(newPtr, newLen);
    lex.setRecordModeSnapshots(true);
    lex.tokenize();
    return false;
  }

  // Re-lex from byte 0 if a top-of-file `@lang(...)` directive could have changed.
  if (s < 512 && (hasLangDirectivePrefix(prevSrc) || hasLangDirectivePrefix(newSrc))) {
    lex.resetForSource(newPtr, newLen);
    lex.setRecordModeSnapshots(true);
    lex.tokenize();
    return false;
  }

  let tokSz = sizeof(Token) as usize;
  let snSz = sizeof(LexerModeSnapshot) as usize;
  let prevToks = lex.toksPtr;
  let prevSnaps = lex.modeSnapPtr;
  let prevTokCount = lex.tokCount;

  // Binary search largest prefix count where prevToks[keepCount - 1].end < edit.startByte.
  let lo = 0;
  let hi = prevTokCount - 1; // exclude trailing LEX_EOF
  let keepCount = 0;
  while (lo < hi) {
    let mid = (lo + hi) >> 1;
    unsafe { let mt = (prevToks + ((mid as usize) * tokSz)) as Token;
    if (mt.end < s) {
      keepCount = mid + 1;
      lo = mid + 1;
    } else {
      hi = mid;
    } }
  }

  // Keep safety margin for raw string prefix `r"..."` and `.0` tuple-index lookbehind.
  while (keepCount > 0) {
    unsafe { let kt = (prevToks + (((keepCount - 1) as usize) * tokSz)) as Token;
    let ktIsRawR =
      kt.kind == LEX_IDENT &&
      kt.end - kt.start == 1 &&
      ((prevPtr + (kt.start as usize)) as u8*)[0] == ('r' as u8);
    let nextMayBeDotNum = false;
    if (keepCount < prevTokCount - 1) {
      let nt = (prevToks + ((keepCount as usize) * tokSz)) as Token;
      if (nt.kind == LEX_FLOAT && nt.start < prevLen && ((prevPtr + (nt.start as usize)) as u8*)[0] == ('.' as u8)) {
        nextMayBeDotNum = true;
      } else if (nt.end - nt.start == 1 && nt.start < prevLen && ((prevPtr + (nt.start as usize)) as u8*)[0] == ('.' as u8)) {
        nextMayBeDotNum = true;
      }
    }
    if (!nextMayBeDotNum) {
      let probe = kt.end;
      while (probe < newLen) {
        let ch = ((newPtr + (probe as usize)) as u8*)[0] as i32;
        if (ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n') {
          probe += 1;
        } else {
          if (ch == '.') nextMayBeDotNum = true;
          break;
        }
      }
    }
    if (ktIsRawR || nextMayBeDotNum) {
      keepCount -= 1;
    } else {
      break;
    } }
  }

  if (keepCount <= 0) {
    lex.resetForSource(newPtr, newLen);
    lex.setRecordModeSnapshots(true);
    lex.tokenize();
    return false;
  }

  unsafe { let relexPos = ((prevToks + (((keepCount - 1) as usize) * tokSz)) as Token).end;
  if (relexPos < 0 || relexPos >= s || relexPos > newLen) {
    lex.resetForSource(newPtr, newLen);
    lex.setRecordModeSnapshots(true);
    lex.tokenize();
    return false;
  }

  let scMk = scratchMark();
  let prefTokBytes = (keepCount as usize) * tokSz;
  let prefSnapBytes = (keepCount as usize) * snSz;
  let savedPrefToks = scratchAlloc(prefTokBytes);
  let savedPrefSnaps = scratchAlloc(prefSnapBytes);
  copyBytes(savedPrefToks, prevToks, prefTokBytes);
  copyBytes(savedPrefSnaps, prevSnaps, prefSnapBytes);

  let resumeSnap = lex.tokenModeAt(keepCount - 1);
  lex.resetForSource(newPtr, newLen);
  lex.setRecordModeSnapshots(true);
  lex.restoreMode(resumeSnap);
  let sufCount = lex.tokenizeFrom(relexPos);

  if (sufCount <= 0 || lex.modeSnapCount != sufCount) {
    scratchReset(scMk);
    lex.resetForSource(newPtr, newLen);
    lex.setRecordModeSnapshots(true);
    lex.tokenize();
    return false;
  }

  let totalCount = keepCount + sufCount;
  let sufTokBytes = (sufCount as usize) * tokSz;
  let sufSnapBytes = (sufCount as usize) * snSz;
  let savedSufToks = scratchAlloc(sufTokBytes);
  let savedSufSnaps = scratchAlloc(sufSnapBytes);
  copyBytes(savedSufToks, lex.toksPtr, sufTokBytes);
  copyBytes(savedSufSnaps, lex.modeSnapPtr, sufSnapBytes);

  if (totalCount > lex.tokCap) {
    let nc = lex.tokCap if lex.tokCap > 0 else 512;
    while (nc < totalCount) nc = nc * 2;
    lex.toksPtr = alloc((nc as usize) * tokSz);
    lex.tokCap = nc;
  }
  copyBytes(lex.toksPtr, savedPrefToks, prefTokBytes);
  copyBytes(lex.toksPtr + prefTokBytes, savedSufToks, sufTokBytes);
  lex.tokCount = totalCount;

  if (totalCount > lex.modeSnapCap) {
    let nc = lex.modeSnapCap if lex.modeSnapCap > 0 else 512;
    while (nc < totalCount) nc = nc * 2;
    lex.modeSnapPtr = alloc((nc as usize) * snSz);
    lex.modeSnapCap = nc;
  }
  copyBytes(lex.modeSnapPtr, savedPrefSnaps, prefSnapBytes);
  copyBytes(lex.modeSnapPtr + prefSnapBytes, savedSufSnaps, sufSnapBytes);
  lex.modeSnapCount = totalCount;

  scratchReset(scMk); }
  return true;
}

class ParserDriver {
  lastArena: CstArena?;
  arenaPool: usize*;
  arenaPoolLen: i32;
  overridePathPtr: usize;
  overridePathLen: i32;
  cachedBlobPtr: usize;
  cachedBlobLen: i32;
  cachedCombTblPtr: usize;
  cachedTblPtr: usize;
  cachedTermMapPtr: usize;
  cachedPrecTblPtr: usize;
  cachedFieldsPtr: usize;
  cachedFieldCount: i32;
  cachedFieldMapPtr: usize;
  cachedFieldMapCount: i32;
  cachedSymNamesPtr: usize;
  cachedSymNameCount: i32;
  cachedRecvTblPtr: usize;
  cachedSemtPtr: usize;
  cachedSemtCount: i32;
  cachedLsptTblPtr: usize;
  cachedLexer: DslLexer?;
  cachedAuxLexer: DslLexer?;
  defaultLangMask: i32;

  constructor() {
    this.lastArena = null;
    unsafe { this.arenaPool = alloc((16 as usize) * (sizeof(usize) as usize)) as usize*; }
    this.arenaPoolLen = 0;
    this.overridePathPtr = 0;
    this.overridePathLen = 0;
    this.cachedBlobPtr = 0;
    this.cachedBlobLen = 0;
    this.cachedCombTblPtr = 0;
    this.cachedTblPtr = 0;
    this.cachedTermMapPtr = 0;
    this.cachedPrecTblPtr = 0;
    this.cachedFieldsPtr = 0;
    this.cachedFieldCount = 0;
    this.cachedFieldMapPtr = 0;
    this.cachedFieldMapCount = 0;
    this.cachedSymNamesPtr = 0;
    this.cachedSymNameCount = 0;
    this.cachedRecvTblPtr = 0;
    this.cachedSemtPtr = 0;
    this.cachedSemtCount = 0;
    this.cachedLsptTblPtr = 0;
    this.cachedLexer = null;
    this.cachedAuxLexer = null;
    this.defaultLangMask = LANG_EN;
  }

  acquireArena(srcPtr: usize, srcLen: i32): CstArena {
    if (this.arenaPoolLen > 0) {
      this.arenaPoolLen -= 1;
      unsafe { let recycled = (this.arenaPool[this.arenaPoolLen]) as CstArena;
      recycled.reset(srcPtr, srcLen);
      return recycled; }
    }
    let initCap = srcLen / 4;
    if (initCap < 256) initCap = 256;
    if (initCap > 65536) initCap = 65536;
    return new CstArena(srcPtr, srcLen, initCap);
  }

  releaseArena(arena: CstArena): void {
    if ((arena as usize) == 0) return;
    if (arena.usePool1) {
      if (this.lastArena == arena) this.lastArena = null;
      return;
    }
    let ap = arena as usize;
    for (let i = 0; i < this.arenaPoolLen; i += 1) {
      unsafe { if (this.arenaPool[i] == ap) return; }
    }
    if (this.arenaPoolLen < 16) {
      unsafe { this.arenaPool[this.arenaPoolLen] = ap; }
      this.arenaPoolLen += 1;
    }
  }

  setOverridePath(path: String): void {
    let pLen = path.len as i32;
    if (pLen <= 0) {
      if (this.overridePathPtr != 0) {
        this.overridePathPtr = 0;
        this.overridePathLen = 0;
        this.cachedTblPtr = 0;
        this.cachedCombTblPtr = 0;
      }
      return;
    }
    if (
      this.overridePathPtr != 0 &&
      bytesSliceEqual(this.overridePathPtr, this.overridePathLen, path.data as usize, pLen)
    ) {
      return;
    }
    let buf = alloc((pLen as usize) + 1);
    copyBytes(buf, path.data as usize, pLen as usize);
    unsafe { (buf as u8*)[pLen] = 0u8; }
    this.overridePathPtr = buf;
    this.overridePathLen = pLen;
    this.cachedBlobPtr = 0;
    this.cachedBlobLen = 0;
    this.cachedCombTblPtr = 0;
    this.cachedTblPtr = 0;
    this.cachedTermMapPtr = 0;
    this.cachedPrecTblPtr = 0;
    this.cachedFieldsPtr = 0;
    this.cachedFieldCount = 0;
    this.cachedFieldMapPtr = 0;
    this.cachedFieldMapCount = 0;
    this.cachedSymNamesPtr = 0;
    this.cachedSymNameCount = 0;
    this.cachedRecvTblPtr = 0;
    this.cachedSemtPtr = 0;
    this.cachedSemtCount = 0;
    this.cachedLsptTblPtr = 0;
    this.cachedLexer = null;
    this.cachedAuxLexer = null;
  }

  private tryReadTblb(path: String, buf: usize, maxBlob: i32): i32 {
    return readFile(path.data as usize, path.len as i32, buf, maxBlob);
  }

  @alloc(ManualScratch)
  ensureTblbLoaded(): bool {
    if (this.cachedTblPtr != 0) return true;
    let blobBuf: usize = 0;
    let n: i32 = 0;
    let scMk = scratchMark();

    if (this.overridePathPtr != 0 && this.overridePathLen > 0) {
      let maxBlob = 2097152;
      let tmpBuf = scratchAlloc(maxBlob as usize);
      n = readFile(this.overridePathPtr, this.overridePathLen, tmpBuf, maxBlob);
      if (n <= 0) {
        scratchReset(scMk);
        let msg: String = "error: failed to read --tables override file\n";
        printError(msg.data as usize, msg.len as i32);
        return false;
      }
      blobBuf = alloc(n as usize);
      copyBytes(blobBuf, tmpBuf, n as usize);
    } else {
      unsafe { let embLenOut = scratchAlloc(4) as i32*;
      embLenOut[0] = 0;
      blobBuf = loadEmbeddedModelscriptTblb(embLenOut);
      n = embLenOut[0]; }
      if (blobBuf == 0 || n <= 0) {
        let maxBlob = 1048576;
        let tmpBuf = scratchAlloc(maxBlob as usize);
        n = this.tryReadTblb("packages/compiler/gen/modelscript.tblb", tmpBuf, maxBlob);
        if (n <= 0) n = this.tryReadTblb("native/packages/compiler/gen/modelscript.tblb", tmpBuf, maxBlob);
        if (n <= 0) n = this.tryReadTblb("../packages/compiler/gen/modelscript.tblb", tmpBuf, maxBlob);
        if (n <= 0) n = this.tryReadTblb("../../packages/compiler/gen/modelscript.tblb", tmpBuf, maxBlob);
        if (n <= 0) {
          scratchReset(scMk);
          let msg: String = "error: failed to load embedded TBLB or packages/compiler/gen/modelscript.tblb\n";
          printError(msg.data as usize, msg.len as i32);
          return false;
        }
        blobBuf = alloc(n as usize);
        copyBytes(blobBuf, tmpBuf, n as usize);
      }
    }

    unsafe { let tmOut = scratchAlloc(8) as usize*;
    let cntOut = scratchAlloc(4) as i32*;
    tmOut[0] = 0;
    cntOut[0] = 0;
    let blob = String.new(blobBuf, n);
    let combTblPtr: usize = 0;
    let tblPtr: usize = 0;

    if (n >= 12 && readLeU32Safe(blobBuf, 0) == TBLB_MAGIC && readLeU32Safe(blobBuf, 4) == TBLB_VERSION_V2) {
      combTblPtr = glrLoadTablesBlobComb(blob, tmOut);
      if (combTblPtr != 0) {
        // Zero-expansion wrap: glr.ms & recovery.ms look up the comb table directly (~4.3 MB RAM saved).
        tblPtr = glrWrapCombAsTableView(combTblPtr);
      }
    } else {
      tblPtr = glrLoadTablesBlob(blob, tmOut);
    }

    let termMapPtr = tmOut[0];
    let fieldsPtr = glrLoadTablesBlobFields(blob, cntOut);
    let fieldCount = cntOut[0];
    cntOut[0] = 0;
    let fieldMapPtr = glrLoadTablesBlobFieldMap(blob, cntOut);
    let fieldMapCount = cntOut[0];
    cntOut[0] = 0;
    let symNamesPtr = glrLoadTablesBlobSymNames(blob, cntOut);
    let symNameCount = cntOut[0];
    cntOut[0] = 0;
    let semtPtr = glrLoadTablesBlobSemt(blob, cntOut);
    let semtCount = cntOut[0];
    let recvTblPtr = glrLoadTablesBlobRecv(blob);
    let lsptTblPtr = glrLoadTablesBlobLspt(blob);
    scratchReset(scMk);

    if (tblPtr == 0) {
      let msg: String = "error: invalid TBLB binary payload\n";
      printError(msg.data as usize, msg.len as i32);
      return false;
    }

    this.cachedBlobPtr = blobBuf;
    this.cachedBlobLen = n;
    this.cachedCombTblPtr = combTblPtr;
    this.cachedTblPtr = tblPtr;
    this.cachedTermMapPtr = termMapPtr;
    this.cachedPrecTblPtr = glrLoadTablesBlobPrec(blob);
    this.cachedFieldsPtr = fieldsPtr;
    this.cachedFieldCount = fieldCount;
    this.cachedFieldMapPtr = fieldMapPtr;
    this.cachedFieldMapCount = fieldMapCount;
    this.cachedSymNamesPtr = symNamesPtr;
    this.cachedSymNameCount = symNameCount;
    this.cachedRecvTblPtr = recvTblPtr;
    this.cachedSemtPtr = semtPtr;
    this.cachedSemtCount = semtCount;
    this.cachedLsptTblPtr = lsptTblPtr;
    let lex = new DslLexer(0, 0);
    glrLoadTablesBlobLexer(blob, lex);
    lex.defaultLangMask = this.defaultLangMask;
    lex.activeLangMask = this.defaultLangMask;
    this.cachedLexer = lex; }
    recSetActiveCombTable(this.cachedCombTblPtr);
    recSetActiveRecvTable(this.cachedRecvTblPtr);
    return true;
  }

  parse(src: String): i32 {
    if (!this.ensureTblbLoaded()) return -1;
    unsafe { let tbl = this.cachedTblPtr as GlrTable;
    let lex = this.cachedLexer;
    if (lex == null) return -1;
    lex.resetForSource(src.data as usize, src.len);
    lex.setRecordModeSnapshots(true);
    lex.tokenize();
    let arena = this.acquireArena(src.data as usize, src.len);
    this.lastArena = arena;
    glrSetActivePrecTable(this.cachedPrecTblPtr);
    glrSetActiveCombTable(this.cachedCombTblPtr);
    glrSetActiveFieldMap(this.cachedFieldMapPtr, this.cachedFieldMapCount);
    recSetActiveCombTable(this.cachedCombTblPtr);
    recSetActiveRecvTable(this.cachedRecvTblPtr);
    return glrParse(this.cachedTblPtr, lex, arena, this.cachedTermMapPtr, tbl.numTerms); }
  }

  parseWithMeta(src: String): i32 {
    if (!this.ensureTblbLoaded()) return -1;
    unsafe { let tbl = this.cachedTblPtr as GlrTable;
    let lex = this.cachedLexer;
    if (lex == null) return -1;
    lex.resetForSource(src.data as usize, src.len);
    lex.setRecordModeSnapshots(true);
    lex.tokenize();
    let arena = this.acquireArena(src.data as usize, src.len);
    arena.enableIncrementalMeta();
    this.lastArena = arena;
    glrSetActivePrecTable(this.cachedPrecTblPtr);
    glrSetActiveCombTable(this.cachedCombTblPtr);
    glrSetActiveFieldMap(this.cachedFieldMapPtr, this.cachedFieldMapCount);
    recSetActiveCombTable(this.cachedCombTblPtr);
    recSetActiveRecvTable(this.cachedRecvTblPtr);
    return glrParse(this.cachedTblPtr, lex, arena, this.cachedTermMapPtr, tbl.numTerms); }
  }

  parsePool1(src: String): i32 {
    if (!this.ensureTblbLoaded()) return -1;
    unsafe { let tbl = this.cachedTblPtr as GlrTable;
    let lex = this.cachedLexer;
    if (lex == null) return -1;
    lex.resetForSource(src.data as usize, src.len);
    lex.setRecordModeSnapshots(false);
    lex.tokenize();
    let initCap = (src.len as i32) / 4;
    if (initCap < 256) initCap = 256;
    if (initCap > 65536) initCap = 65536;
    let arena = CstArena.createPool1(src.data as usize, src.len as i32, initCap);
    this.lastArena = arena;
    glrSetActivePrecTable(this.cachedPrecTblPtr);
    glrSetActiveCombTable(this.cachedCombTblPtr);
    glrSetActiveFieldMap(this.cachedFieldMapPtr, this.cachedFieldMapCount);
    recSetActiveCombTable(this.cachedCombTblPtr);
    recSetActiveRecvTable(this.cachedRecvTblPtr);
    return glrParse(this.cachedTblPtr, lex, arena, this.cachedTermMapPtr, tbl.numTerms); }
  }

  parseIncremental(
    prevSrc: String,
    newSrc: String,
    edit: TextEdit,
    prevArena: CstArena,
    prevRootId: i32
  ): i32 {
    if (!this.ensureTblbLoaded()) return -1;
    unsafe { let tbl = this.cachedTblPtr as GlrTable;
    let lex = this.cachedLexer;
    if (lex == null) return -1;
    if ((prevArena as usize) == 0 || prevRootId < 0 || prevRootId >= prevArena.nodeCount) {
      return this.parse(newSrc);
    }
    if (lex.tokCount > 0 && lex.srcPtr == (prevSrc.data as usize) && lex.srcLen == (prevSrc.len as i32)) {
      relexLexerIncrementalWithSnapshots(lex, prevSrc, newSrc, edit);
    } else {
      lex.resetForSource(newSrc.data as usize, newSrc.len as i32);
      lex.setRecordModeSnapshots(true);
      lex.tokenize();
    }
    glrSetActivePrecTable(this.cachedPrecTblPtr);
    glrSetActiveCombTable(this.cachedCombTblPtr);
    glrSetActiveFieldMap(this.cachedFieldMapPtr, this.cachedFieldMapCount);
    recSetActiveCombTable(this.cachedCombTblPtr);
    recSetActiveRecvTable(this.cachedRecvTblPtr);
    let rootId = glrParseIncremental(
      this.cachedTblPtr,
      lex,
      prevArena,
      prevRootId,
      newSrc.data as usize,
      newSrc.len as i32,
      edit,
      this.cachedTermMapPtr,
      tbl.numTerms
    );
    if (rootId >= 0) {
      this.lastArena = prevArena;
      return rootId;
    } }
    return this.parse(newSrc);
  }
}

let gParserDriver: ParserDriver? = null;

function getParserDriver(): ParserDriver {
  let d = gParserDriver;
  if (d != null) return d;
  let created = new ParserDriver();
  gParserDriver = created;
  return created;
}

// Explicit `--tables=<path>` override (to be wired in main.ms at Gate 1).
export function setTablesPathOverride(path: String): void {
  getParserDriver().setOverridePath(path);
}

export function aotGlrLastArena(): CstArena {
  return getParserDriver().lastArena ?? (0 as CstArena);
}

export function setAotGlrLastArena(arena: CstArena): void {
  getParserDriver().lastArena = arena;
}

export function releaseAotGlrArena(arena: CstArena): void {
  getParserDriver().releaseArena(arena);
}

export function aotGlrCombTable(): usize {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded()) return 0;
  return d.cachedCombTblPtr;
}

export function aotGlrLastBlobPtr(): usize {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded()) return 0;
  return d.cachedBlobPtr;
}

export function aotGlrLastBlobLen(): i32 {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded()) return 0;
  return d.cachedBlobLen;
}

export function aotGlrFieldName(fieldId: i32): String {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded()) return "";
  if (fieldId <= 0 || fieldId > d.cachedFieldCount || d.cachedFieldsPtr == 0) return "";
  let idx = fieldId - 1;
  unsafe { let e = (d.cachedFieldsPtr + (idx as usize) * (sizeof(GlrFieldEntry) as usize)) as GlrFieldEntry;
  return String.new(e.ptr, e.len as isize); }
}

export function aotGlrSymbolName(symId: i32): String {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded()) return "";
  if (symId < 0 || symId >= d.cachedSymNameCount || d.cachedSymNamesPtr == 0) return "";
  unsafe { let e = (d.cachedSymNamesPtr + (symId as usize) * (sizeof(GlrSymNameEntry) as usize)) as GlrSymNameEntry;
  return String.new(e.ptr, e.len as isize); }
}

export function setParserDefaultLangMask(mask: i32): void {
  let d = getParserDriver();
  d.defaultLangMask = mask;
  let lex = d.cachedLexer;
  if (lex != null) {
    lex.defaultLangMask = mask;
    lex.activeLangMask = mask;
  }
}

export function ensureAotTablesLoaded(): bool {
  return getParserDriver().ensureTblbLoaded();
}

export function parseWithAot(src: String): i32 {
  return getParserDriver().parse(src);
}

export function parseWithAotWithMeta(src: String): i32 {
  return getParserDriver().parseWithMeta(src);
}

export function parseWithAotPool1(src: String): i32 {
  return getParserDriver().parsePool1(src);
}

export function parseWithAotIncremental(
  prevSrc: String,
  newSrc: String,
  edit: TextEdit,
  prevArena: CstArena,
  prevRootId: i32
): i32 {
  return getParserDriver().parseIncremental(prevSrc, newSrc, edit, prevArena, prevRootId);
}

// ============================================================================
// Metadata accessors (SYMN / RECV / SEMT / LSPT) & Rich Diagnostics / GLR Completions
// ============================================================================

export function aotGlrCachedLexer(): DslLexer? {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded()) return null;
  return d.cachedLexer;
}

// Separate auxiliary lexer for LSP semantic tokens, folding trivia, and state-aware completions
// so incremental parser lexer snapshots are never clobbered.
export function aotGlrAuxLexer(): DslLexer? {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded() || d.cachedBlobPtr == 0 || d.cachedBlobLen <= 0) return null;
  let existing = d.cachedAuxLexer;
  if (existing != null) {
    existing.defaultLangMask = d.defaultLangMask;
    return existing;
  }
  let lex = new DslLexer(0, 0);
  let blob = String.new(d.cachedBlobPtr, d.cachedBlobLen as isize);
  glrLoadTablesBlobLexer(blob, lex);
  lex.defaultLangMask = d.defaultLangMask;
  lex.activeLangMask = d.defaultLangMask;
  d.cachedAuxLexer = lex;
  return lex;
}

export function aotGlrRecvTable(): usize {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded()) return 0;
  return d.cachedRecvTblPtr;
}

export function aotGlrLsptTable(): usize {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded()) return 0;
  return d.cachedLsptTblPtr;
}

export function aotGlrSemtKindForTok(tokId: i32): i32 {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded() || d.cachedSemtPtr == 0 || d.cachedSemtCount <= 0) return -1;
  let eSz = sizeof(GlrSemtEntry) as usize;
  for (let i = 0; i < d.cachedSemtCount; i += 1) {
    unsafe { let e = (d.cachedSemtPtr + (i as usize) * eSz) as GlrSemtEntry;
    if (e.tokId == tokId) return e.semKind; }
  }
  return -1;
}

export function aotGlrIsFoldableRule(cstKind: i32): bool {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded() || d.cachedLsptTblPtr == 0) return false;
  unsafe { let lt = d.cachedLsptTblPtr as GlrLsptTable;
  if (lt.foldsPtr == 0 || lt.foldCount <= 0) return false;
  let fSz = sizeof(GlrLsptFoldRule) as usize;
  for (let i = 0; i < lt.foldCount; i += 1) {
    let fe = (lt.foldsPtr + (i as usize) * fSz) as GlrLsptFoldRule;
    if (fe.cstKind == cstKind) return true;
  } }
  return false;
}

export function aotGlrSymRuleForCstKind(cstKind: i32): usize {
  let d = getParserDriver();
  if (!d.ensureTblbLoaded() || d.cachedLsptTblPtr == 0) return 0;
  unsafe { let lt = d.cachedLsptTblPtr as GlrLsptTable;
  if (lt.symsPtr == 0 || lt.symCount <= 0) return 0;
  let sSz = sizeof(GlrLsptSymRule) as usize;
  for (let i = 0; i < lt.symCount; i += 1) {
    let se = (lt.symsPtr + (i as usize) * sSz) as GlrLsptSymRule;
    if (se.cstKind == cstKind) return se as usize;
  } }
  return 0;
}

export function aotGlrSymNameForTok(tokId: i32): String {
  if (tokId == LEX_EOF) return "end of input";
  let d = getParserDriver();
  if (!d.ensureTblbLoaded() || d.cachedSymNamesPtr == 0 || d.cachedSymNameCount <= 0) return "";
  let eSz = sizeof(GlrSymNameEntry) as usize;
  for (let i = 0; i < d.cachedSymNameCount; i += 1) {
    unsafe { let e = (d.cachedSymNamesPtr + (i as usize) * eSz) as GlrSymNameEntry;
    if (e.category != 0 && e.tokId == tokId && e.len > 0) {
      return String.new(e.ptr, e.len as isize);
    } }
  }
  return "";
}

export function aotGlrIsKeywordText(word: String): bool {
  if (word.len <= 0) return false;
  let d = getParserDriver();
  if (!d.ensureTblbLoaded()) return false;
  let ltPtr = d.cachedLsptTblPtr;
  if (ltPtr != 0) {
    unsafe { let lt = ltPtr as GlrLsptTable;
    let kSz = sizeof(GlrLsptCompKw) as usize;
    for (let i = 0; i < lt.compKwCount; i += 1) {
      let ke = (lt.compKwsPtr + (i as usize) * kSz) as GlrLsptCompKw;
      if (ke.compKind == 14 && ke.len == (word.len as i32)) {
        if (bytesSliceEqual(ke.ptr, ke.len, word.data as usize, word.len as i32)) return true;
      }
    } }
  }
  return false;
}

export function aotGlrIsPrimitiveTypeText(word: String): bool {
  if (word.len <= 0) return false;
  let d = getParserDriver();
  if (!d.ensureTblbLoaded()) return false;
  let ltPtr = d.cachedLsptTblPtr;
  if (ltPtr != 0) {
    unsafe { let lt = ltPtr as GlrLsptTable;
    let kSz = sizeof(GlrLsptCompKw) as usize;
    for (let i = 0; i < lt.compKwCount; i += 1) {
      let ke = (lt.compKwsPtr + (i as usize) * kSz) as GlrLsptCompKw;
      if (ke.compKind == 25 && ke.len == (word.len as i32)) {
        if (bytesSliceEqual(ke.ptr, ke.len, word.data as usize, word.len as i32)) return true;
      }
    } }
  }
  return false;
}

function drvIsAsciiIdentWord(s: String): bool {
  if (s.len < 3) return false;
  unsafe { let c0 = s.data[0] as i32;
  if (!((c0 >= 'A' && c0 <= 'Z') || (c0 >= 'a' && c0 <= 'z') || c0 == '_')) return false; }
  for (let i: isize = 1; i < s.len; i += 1) {
    unsafe { let c = s.data[i] as i32;
    if (!((c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_')) {
      return false;
    } }
  }
  return true;
}

// Levenshtein distance with early cutoff when distance > maxDist (returns maxDist + 1).
@alloc(ManualScratch)
function drvLevenshteinBounded(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32, maxDist: i32): i32 {
  let diff = aLen - bLen;
  if (diff < 0) diff = -diff;
  if (diff > maxDist) return maxDist + 1;
  if (aLen == 0) return bLen;
  if (bLen == 0) return aLen;
  let mk = scratchMark();
  unsafe { let prev = scratchAlloc(((bLen + 1) as usize) * 4) as i32*;
  let curr = scratchAlloc(((bLen + 1) as usize) * 4) as i32*;
  for (let j = 0; j <= bLen; j += 1) {
    (((prev as usize) + (j as usize) * 4) as i32*)[0] = j;
  }
  let aBytes = aPtr as u8*;
  let bBytes = bPtr as u8*;
  for (let i = 1; i <= aLen; i += 1) {
    (((curr as usize) + 0) as i32*)[0] = i;
    let rowMin = i;
    let ca = aBytes[i - 1] as i32;
    for (let j = 1; j <= bLen; j += 1) {
      let cost = 0 if ca == (bBytes[j - 1] as i32) else 1;
      let del = (((prev as usize) + (j as usize) * 4) as i32*)[0] + 1;
      let ins = (((curr as usize) + ((j - 1) as usize) * 4) as i32*)[0] + 1;
      let sub = (((prev as usize) + ((j - 1) as usize) * 4) as i32*)[0] + cost;
      let m = del if del < ins else ins;
      if (sub < m) m = sub;
      (((curr as usize) + (j as usize) * 4) as i32*)[0] = m;
      if (m < rowMin) rowMin = m;
    }
    if (rowMin > maxDist) {
      scratchReset(mk);
      return maxDist + 1;
    }
    let tmp = prev;
    prev = curr;
    curr = tmp;
  }
  let res = (((prev as usize) + (bLen as usize) * 4) as i32*)[0];
  scratchReset(mk);
  return res; }
}

export function aotGlrSuggestKeyword(word: String): String {
  if (!drvIsAsciiIdentWord(word)) return "";
  let d = getParserDriver();
  if (!d.ensureTblbLoaded() || d.cachedLsptTblPtr == 0) return "";
  unsafe { let lt = d.cachedLsptTblPtr as GlrLsptTable;
  if (lt.compKwsPtr == 0 || lt.compKwCount <= 0) return "";
  let wLen = word.len as i32;
  let maxDist = 1 if wLen <= 4 else 2;
  let bestDist = maxDist + 1;
  let bestLenDiff = 999;
  let bestPtr: usize = 0;
  let bestLen = 0;
  let kSz = sizeof(GlrLsptCompKw) as usize;
  for (let i = 0; i < lt.compKwCount; i += 1) {
    let ke = (lt.compKwsPtr + (i as usize) * kSz) as GlrLsptCompKw;
    if (ke.compKind != 14 || ke.len < 3) continue;
    let dist = drvLevenshteinBounded(word.data as usize, wLen, ke.ptr, ke.len, maxDist);
    if (dist <= 0 || dist > maxDist) continue;
    let ldiff = wLen - ke.len;
    if (ldiff < 0) ldiff = -ldiff;
    if (dist < bestDist || (dist == bestDist && ldiff < bestLenDiff)) {
      bestDist = dist;
      bestLenDiff = ldiff;
      bestPtr = ke.ptr;
      bestLen = ke.len;
    }
  }
  if (bestPtr == 0 || bestLen <= 0) return "";
  return String.new(bestPtr, bestLen as isize); }
}

function drvShouldDisplaySymName(nm: String): bool {
  if (nm.len <= 0) return false;
  unsafe { if ((nm.data[0] as i32) == '_' && nm.len >= 2 && (nm.data[1] as i32) == '_') return false; }
  return true;
}

export function aotGlrFormatRichError(
  arena: CstArena,
  errNodeId: i32,
  errStart: i32,
  errEnd: i32,
  src: String
): String {
  let start: isize = errStart as isize;
  if (start < 0) start = 0;
  if (start > src.len) start = src.len;
  let end: isize = errEnd as isize;
  if (end < start) end = start;
  if (end > src.len) end = src.len;

  let snipLen = end - start;
  if (snipLen > 32) snipLen = 32;
  let clippedLen: isize = 0;
  while (clippedLen < snipLen) {
    unsafe { let ch = src.data[start + clippedLen] as i32;
    if (ch == '\n' || ch == '\r') break; }
    clippedLen += 1;
  }
  let foundSlice: String = String.new(0, 0);
  if (clippedLen > 0) {
    foundSlice = src.slice(start, start + clippedLen);
  }

  let metaPtr = arena.findErrorMeta(errNodeId);
  if (metaPtr == 0) metaPtr = arena.findErrorMetaBySpan(errStart, errEnd);

  let foundText = foundSlice;
  let foundIsEof = false;
  if (metaPtr != 0) {
    unsafe { let em = metaPtr as CstErrorMeta;
    if (em.foundTokId == LEX_EOF && clippedLen == 0) {
      foundText = "end of input";
      foundIsEof = true;
    } else if (foundText.len <= 0 && em.foundTokId > 0) {
      foundText = aotGlrSymNameForTok(em.foundTokId);
    } }
  }

  let mb = new ByteBuffer(128);
  if (foundIsEof) {
    mb.writeString("unexpected end of input" as u8*);
  } else if (foundText.len > 0) {
    mb.writeString("unexpected '" as u8*);
    mb.writeView(foundText);
    mb.writeByte('\'');
  } else {
    mb.writeString("unexpected syntax" as u8*);
  }

  if (metaPtr != 0) {
    unsafe { let em = metaPtr as CstErrorMeta;
    let shown = 0;
    let namesPtr = alloc((4 as usize) * (sizeof(usize) as usize)) as usize*;
    let lensPtr = alloc(16) as i32*;
    for (let k = 0; k < em.expectedCount && k < 4; k += 1) {
      let tk = em.expTok0 if k == 0 else (em.expTok1 if k == 1 else (em.expTok2 if k == 2 else em.expTok3));
      if (tk < 0) continue;
      let nm = aotGlrSymNameForTok(tk);
      if (!drvShouldDisplaySymName(nm)) continue;
      (((namesPtr as usize) + (shown as usize) * (sizeof(usize) as usize)) as usize*)[0] = nm.data as usize;
      (((lensPtr as usize) + (shown as usize) * 4) as i32*)[0] = nm.len as i32;
      shown += 1;
    }
    if (shown > 0) {
      mb.writeString(", expected " as u8*);
      for (let i = 0; i < shown; i += 1) {
        if (i > 0) {
          if (shown == 2) mb.writeString(" or " as u8*);
          else if (i == shown - 1) mb.writeString(", or " as u8*);
          else mb.writeString(", " as u8*);
        }
        mb.writeByte('\'');
        let np = (((namesPtr as usize) + (i as usize) * (sizeof(usize) as usize)) as usize*)[0];
        let nl = (((lensPtr as usize) + (i as usize) * 4) as i32*)[0];
        mb.writeBytes(np as u8*, nl as isize);
        mb.writeByte('\'');
      }
    } }
  }

  if (foundSlice.len > 0) {
    let suggestion = aotGlrSuggestKeyword(foundSlice);
    if (suggestion.len > 0) {
      mb.writeString("; did you mean '" as u8*);
      mb.writeView(suggestion);
      mb.writeString("'?" as u8*);
    }
  }
  return mb.toView();
}

function drvMapTokToTerm(tokKind: i32, termMapPtr: usize, numTerms: i32): i32 {
  for (let i = 0; i < numTerms; i += 1) {
    unsafe { if ((((termMapPtr as usize) + (i as usize) * 4) as i32*)[0] == tokKind) return i; }
  }
  return -1;
}

// Fast deterministic comb-table state walk to cursorByte for GLR-state-aware LSP completions.
// Returns count of valid keyword terminal tokIds written into `outToks` (0 if state ambiguous/broken).
@alloc(ManualScratch)
export function aotGlrValidKeywordsAtOffset(
  src: String,
  cursorByte: i32,
  outToks: i32*,
  maxOut: i32
): i32 {
  if (maxOut <= 0 || src.len < 0) return 0;
  let d = getParserDriver();
  if (!d.ensureTblbLoaded() || d.cachedCombTblPtr == 0) return 0;
  unsafe { let ct = d.cachedCombTblPtr as GlrCombTable;
  let lex = aotGlrAuxLexer();
  if (lex == null) return 0;

  let mk = scratchMark();
  lex.resetForSource(src.data as usize, src.len as i32);
  lex.setRecordTrivia(false);
  lex.setRecordModeSnapshots(false);
  lex.tokenize();

  let cap = 256;
  let states = scratchAlloc((cap as usize) * 4) as i32*;
  let sp = 1;
  (((states as usize) + 0) as i32*)[0] = 0;
  let hasCtx = lex.hasContextualKeywords();
  let identTermIdx = drvMapTokToTerm(LEX_IDENT, ct.termMapPtr, ct.numTerms) if hasCtx else -1;
  let ok = true;

  for (let ti = 0; ti < lex.tokCount; ti += 1) {
    let tok = lex.tokenAt(ti) as Token;
    if (tok.kind == LEX_EOF || tok.start >= cursorByte) break;
    // Do not consume partial identifier word currently being typed at cursor.
    if (tok.end == cursorByte && (tok.kind == LEX_IDENT || (tok.kind >= LEX_KW_BASE && tok.kind < LEX_OP_BASE))) {
      break;
    }
    let tIdx = drvMapTokToTerm(tok.kind, ct.termMapPtr, ct.numTerms);
    if (tIdx < 0 && hasCtx && lex.isContextualTok(tok.kind)) tIdx = identTermIdx;
    if (tIdx < 0) { ok = false; break; }

    let steps = 0;
    let shifted = false;
    while (steps < 256) {
      let curSt = (((states as usize) + ((sp - 1) as usize) * 4) as i32*)[0];
      let act = glrLookupActionComb(ct, curSt, tIdx);
      let op = (act >> 24) & 0xff;
      let arg = act & 0xffffff;
      if (op == GlrAction.Reduce) {
        let lhs = (((ct.ruleLhsPtr as usize) + (arg as usize) * 4) as i32*)[0];
        let rlen = (((ct.ruleLenPtr as usize) + (arg as usize) * 4) as i32*)[0];
        if (sp - rlen < 1) { ok = false; break; }
        sp -= rlen;
        let prevSt = (((states as usize) + ((sp - 1) as usize) * 4) as i32*)[0];
        let nextSt = glrLookupGotoComb(ct, prevSt, lhs);
        if (sp >= cap) { ok = false; break; }
        (((states as usize) + (sp as usize) * 4) as i32*)[0] = nextSt;
        sp += 1;
        steps += 1;
        continue;
      }
      if (op == GlrAction.Shift) {
        if (sp >= cap) { ok = false; break; }
        (((states as usize) + (sp as usize) * 4) as i32*)[0] = arg;
        sp += 1;
        shifted = true;
        break;
      }
      if (op == GlrAction.Split) {
        // Pick first viable shift/reduce action inside conflict entry.
        let cOff = arg;
        let cnt = (((ct.conflictPtr as usize) + (cOff as usize) * 4) as i32*)[0];
        let picked = 0;
        for (let ci = 0; ci < cnt; ci += 1) {
          let sub = (((ct.conflictPtr as usize) + ((cOff + 1 + ci) as usize) * 4) as i32*)[0];
          let sop = (sub >> 24) & 0xff;
          if (sop == GlrAction.Shift || sop == GlrAction.Reduce) { picked = sub; break; }
        }
        if (picked == 0) { ok = false; break; }
        let pop = (picked >> 24) & 0xff;
        let parg = picked & 0xffffff;
        if (pop == GlrAction.Shift) {
          if (sp >= cap) { ok = false; break; }
          (((states as usize) + (sp as usize) * 4) as i32*)[0] = parg;
          sp += 1;
          shifted = true;
          break;
        }
        let lhs = (((ct.ruleLhsPtr as usize) + (parg as usize) * 4) as i32*)[0];
        let rlen = (((ct.ruleLenPtr as usize) + (parg as usize) * 4) as i32*)[0];
        if (sp - rlen < 1) { ok = false; break; }
        sp -= rlen;
        let prevSt = (((states as usize) + ((sp - 1) as usize) * 4) as i32*)[0];
        let nextSt = glrLookupGotoComb(ct, prevSt, lhs);
        if (sp >= cap) { ok = false; break; }
        (((states as usize) + (sp as usize) * 4) as i32*)[0] = nextSt;
        sp += 1;
        steps += 1;
        continue;
      }
      break;
    }
    if (!ok || !shifted) { ok = false; break; }
  }

  let outCnt = 0;
  if (ok && sp > 0) {
    let curSt = (((states as usize) + ((sp - 1) as usize) * 4) as i32*)[0];
    for (let t = 0; t < ct.numTerms && outCnt < maxOut; t += 1) {
      let tokId = (((ct.termMapPtr as usize) + (t as usize) * 4) as i32*)[0];
      if (tokId < LEX_KW_BASE || tokId >= LEX_OP_BASE) continue;
      let act = glrLookupActionComb(ct, curSt, t);
      if (((act >> 24) & 0xff) != GlrAction.Err) {
        (((outToks as usize) + (outCnt as usize) * 4) as i32*)[0] = tokId;
        outCnt += 1;
      }
    }
  }
  scratchReset(mk);
  return outCnt; }
}
