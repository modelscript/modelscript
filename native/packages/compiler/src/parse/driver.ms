// SPDX-License-Identifier: AGPL-3.0-or-later
// AOT binary GLR parser driver: loads `packages/compiler/gen/modelscript.tblb` once and parses source.
import { alloc } from "@modelscript/std/mem/arena";
import { printError } from "@modelscript/std/io";
import { readFile } from "@modelscript/std/fs";
import { String } from "@modelscript/std/text/string";
import { DslLexer, LANG_EN } from "./lexer";
import { CstArena } from "./cst";
import { glrParse, GlrTable } from "./glr";
import { glrSetActivePrecTable } from "./disambig";
import { glrLoadTablesBlob, glrLoadTablesBlobLexer, glrLoadTablesBlobPrec } from "./table-codec";

class ParserDriver {
  lastArena: CstArena?;
  cachedBlobPtr: usize;
  cachedBlobLen: i32;
  cachedTblPtr: usize;
  cachedTermMapPtr: usize;
  cachedPrecTblPtr: usize;
  cachedLexer: DslLexer?;
  defaultLangMask: i32;

  constructor() {
    this.lastArena = null;
    this.cachedBlobPtr = 0;
    this.cachedBlobLen = 0;
    this.cachedTblPtr = 0;
    this.cachedTermMapPtr = 0;
    this.cachedPrecTblPtr = 0;
    this.cachedLexer = null;
    this.defaultLangMask = LANG_EN;
  }

  private tryReadTblb(path: String, buf: usize, maxBlob: i32): i32 {
    return readFile(path.data as usize, path.len as i32, buf, maxBlob);
  }

  ensureTblbLoaded(): bool {
    if (this.cachedTblPtr != 0) return true;
    let maxBlob = 1048576;
    let blobBuf = alloc(maxBlob);
    let n = this.tryReadTblb("packages/compiler/gen/modelscript.tblb", blobBuf, maxBlob);
    if (n <= 0) n = this.tryReadTblb("native/packages/compiler/gen/modelscript.tblb", blobBuf, maxBlob);
    if (n <= 0) n = this.tryReadTblb("../packages/compiler/gen/modelscript.tblb", blobBuf, maxBlob);
    if (n <= 0) n = this.tryReadTblb("../../packages/compiler/gen/modelscript.tblb", blobBuf, maxBlob);
    if (n <= 0) {
      let msg: String = "error: failed to read packages/compiler/gen/modelscript.tblb\n";
      printError(msg.data as usize, msg.len as i32);
      return false;
    }
    let tmOut = alloc(8) as usize*;
    let blob = String.new(blobBuf, n);
    let tblPtr = glrLoadTablesBlob(blob, tmOut);
    if (tblPtr == 0) {
      let msg: String = "error: invalid TBLB binary in packages/compiler/gen/modelscript.tblb\n";
      printError(msg.data as usize, msg.len as i32);
      return false;
    }
    this.cachedBlobPtr = blobBuf;
    this.cachedBlobLen = n;
    this.cachedTblPtr = tblPtr;
    this.cachedTermMapPtr = tmOut[0];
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
    let arena = new CstArena(src.data as usize, src.len, 1024);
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

export function setParserDefaultLangMask(mask: i32): void {
  let d = getParserDriver();
  d.defaultLangMask = mask;
  let lex = d.cachedLexer;
  if (lex != null) {
    lex.defaultLangMask = mask;
    lex.activeLangMask = mask;
  }
}

export function parseWithAot(src: String): i32 {
  return getParserDriver().parse(src);
}
