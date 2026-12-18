// SPDX-License-Identifier: AGPL-3.0-or-later
// AOT binary GLR parser driver: loads `packages/compiler/gen/modelscript.tblb` once and parses source.
import { alloc } from "@modelscript/std/mem/arena";
import { printError } from "@modelscript/std/io";
import { readFile } from "@modelscript/std/fs";
import { StringView } from "@modelscript/std/text/string-view";
import { DslLexer } from "./lexer";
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

  constructor() {
    this.lastArena = null;
    this.cachedBlobPtr = 0;
    this.cachedBlobLen = 0;
    this.cachedTblPtr = 0;
    this.cachedTermMapPtr = 0;
    this.cachedPrecTblPtr = 0;
  }

  ensureTblbLoaded(): bool {
    if (this.cachedTblPtr != 0) return true;
    let maxBlob = 1048576;
    let blobBuf = alloc(maxBlob);
    let tblbPath: StringView = "packages/compiler/gen/modelscript.tblb";
    let n = readFile(tblbPath.data as usize, tblbPath.len as i32, blobBuf, maxBlob);
    if (n <= 0) {
      let msg: StringView = "error: failed to read packages/compiler/gen/modelscript.tblb\n";
      printError(msg.data as usize, msg.len as i32);
      return false;
    }
    let tmOut = alloc(8) as usize*;
    let blob = StringView.new(blobBuf, n);
    let tblPtr = glrLoadTablesBlob(blob, tmOut);
    if (tblPtr == 0) {
      let msg: StringView = "error: invalid TBLB binary in packages/compiler/gen/modelscript.tblb\n";
      printError(msg.data as usize, msg.len as i32);
      return false;
    }
    this.cachedBlobPtr = blobBuf;
    this.cachedBlobLen = n;
    this.cachedTblPtr = tblPtr;
    this.cachedTermMapPtr = tmOut[0];
    this.cachedPrecTblPtr = glrLoadTablesBlobPrec(blob);
    return true;
  }

  parse(src: StringView): i32 {
    if (!this.ensureTblbLoaded()) return -1;
    let tbl = this.cachedTblPtr as GlrTable;
    let lex = new DslLexer(src.data as usize, src.len);
    glrLoadTablesBlobLexer(StringView.new(this.cachedBlobPtr, this.cachedBlobLen), lex);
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

export function parseWithAot(src: StringView): i32 {
  return getParserDriver().parse(src);
}
