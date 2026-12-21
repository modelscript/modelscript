// SPDX-License-Identifier: AGPL-3.0-or-later
// AOT binary GLR parser driver: loads `packages/compiler/gen/modelscript.tblb` once and parses source.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { printError } from "@modelscript/std/sys/bootstrap/io";
import { readFile } from "@modelscript/std/sys/bootstrap/fs";
import { String } from "@modelscript/std/text/string";
import { DslLexer, LANG_EN } from "./lexer";
import { CstArena } from "./cst";
import { glrParse, GlrTable } from "./glr";
import { glrSetActivePrecTable } from "./disambig";
import { glrLoadTablesBlob, glrLoadTablesBlobLexer, glrLoadTablesBlobPrec } from "./table-codec";

class ParserDriver {
  lastArena: CstArena?;
  arenaPool: usize*;
  arenaPoolLen: i32;
  cachedBlobPtr: usize;
  cachedBlobLen: i32;
  cachedTblPtr: usize;
  cachedTermMapPtr: usize;
  cachedPrecTblPtr: usize;
  cachedLexer: DslLexer?;
  defaultLangMask: i32;

  constructor() {
    this.lastArena = null;
    this.arenaPool = alloc((16 as usize) * (sizeof(usize) as usize)) as usize*;
    this.arenaPoolLen = 0;
    this.cachedBlobPtr = 0;
    this.cachedBlobLen = 0;
    this.cachedTblPtr = 0;
    this.cachedTermMapPtr = 0;
    this.cachedPrecTblPtr = 0;
    this.cachedLexer = null;
    this.defaultLangMask = LANG_EN;
  }

  acquireArena(srcPtr: usize, srcLen: i32): CstArena {
    if (this.arenaPoolLen > 0) {
      this.arenaPoolLen -= 1;
      let recycled = (this.arenaPool[this.arenaPoolLen]) as CstArena;
      recycled.reset(srcPtr, srcLen);
      return recycled;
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
      if (this.arenaPool[i] == ap) return;
    }
    if (this.arenaPoolLen < 16) {
      this.arenaPool[this.arenaPoolLen] = ap;
      this.arenaPoolLen += 1;
    }
  }

  private tryReadTblb(path: String, buf: usize, maxBlob: i32): i32 {
    return readFile(path.data as usize, path.len as i32, buf, maxBlob);
  }

  @alloc(ManualScratch)
  ensureTblbLoaded(): bool {
    if (this.cachedTblPtr != 0) return true;
    let maxBlob = 1048576;
    let mark = scratchMark();
    let tmpBuf = scratchAlloc(maxBlob as usize);
    let n = this.tryReadTblb("packages/compiler/gen/modelscript.tblb", tmpBuf, maxBlob);
    if (n <= 0) n = this.tryReadTblb("native/packages/compiler/gen/modelscript.tblb", tmpBuf, maxBlob);
    if (n <= 0) n = this.tryReadTblb("../packages/compiler/gen/modelscript.tblb", tmpBuf, maxBlob);
    if (n <= 0) n = this.tryReadTblb("../../packages/compiler/gen/modelscript.tblb", tmpBuf, maxBlob);
    if (n <= 0) {
      scratchReset(mark);
      let msg: String = "error: failed to read packages/compiler/gen/modelscript.tblb\n";
      printError(msg.data as usize, msg.len as i32);
      return false;
    }
    let blobBuf = alloc(n as usize);
    copyBytes(blobBuf, tmpBuf, n as usize);
    let tmOut = scratchAlloc(8) as usize*;
    let blob = String.new(blobBuf, n);
    let tblPtr = glrLoadTablesBlob(blob, tmOut);
    let termMapPtr = tmOut[0];
    scratchReset(mark);
    if (tblPtr == 0) {
      let msg: String = "error: invalid TBLB binary in packages/compiler/gen/modelscript.tblb\n";
      printError(msg.data as usize, msg.len as i32);
      return false;
    }
    this.cachedBlobPtr = blobBuf;
    this.cachedBlobLen = n;
    this.cachedTblPtr = tblPtr;
    this.cachedTermMapPtr = termMapPtr;
    this.cachedPrecTblPtr = glrLoadTablesBlobPrec(blob);
    let lex = new DslLexer(0, 0);
    glrLoadTablesBlobLexer(blob, lex);
    lex.defaultLangMask = this.defaultLangMask;
    lex.activeLangMask = this.defaultLangMask;
    this.cachedLexer = lex;
    return true;
  }

  parse(src: String): i32 {
    if (!this.ensureTblbLoaded()) return -1;
    let tbl = this.cachedTblPtr as GlrTable;
    let lex = this.cachedLexer;
    if (lex == null) return -1;
    lex.resetForSource(src.data as usize, src.len);
    lex.tokenize();
    let arena = this.acquireArena(src.data as usize, src.len);
    this.lastArena = arena;
    glrSetActivePrecTable(this.cachedPrecTblPtr);
    return glrParse(this.cachedTblPtr, lex, arena, this.cachedTermMapPtr, tbl.numTerms);
  }

  parsePool1(src: String): i32 {
    if (!this.ensureTblbLoaded()) return -1;
    let tbl = this.cachedTblPtr as GlrTable;
    let lex = this.cachedLexer;
    if (lex == null) return -1;
    lex.resetForSource(src.data as usize, src.len);
    lex.tokenize();
    let initCap = (src.len as i32) / 4;
    if (initCap < 256) initCap = 256;
    if (initCap > 65536) initCap = 65536;
    let arena = CstArena.createPool1(src.data as usize, src.len as i32, initCap);
    this.lastArena = arena;
    glrSetActivePrecTable(this.cachedPrecTblPtr);
    return glrParse(this.cachedTblPtr, lex, arena, this.cachedTermMapPtr, tbl.numTerms);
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

export function aotGlrLastArena(): CstArena {
  return getParserDriver().lastArena ?? (0 as CstArena);
}

export function setAotGlrLastArena(arena: CstArena): void {
  getParserDriver().lastArena = arena;
}

export function releaseAotGlrArena(arena: CstArena): void {
  getParserDriver().releaseArena(arena);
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

export function parseWithAotPool1(src: String): i32 {
  return getParserDriver().parsePool1(src);
}
