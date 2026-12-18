// SPDX-License-Identifier: AGPL-3.0-or-later
// Compact CSR Binary GLR Table Serializer & Loader (`TBLB` v1)
// Ported from packages/dsl/src/codegen/parser/{tables-blob,tables-loader}.ts
import { alloc } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { DslLexer } from "./lexer";
import { glrAddPrecRule, glrNewPrecTable } from "./disambig";
import { GlrAction, GlrTableView } from "./recovery";

export const TBLB_MAGIC: i32 = 0x54424C42; // "TBLB"
export const TBLB_VERSION: i32 = 1;
export const TBLB_LEXT_MAGIC: i32 = 0x5458454C; // "LEXT"
export const TBLB_PREC_MAGIC: i32 = 0x43455250; // "PREC"

function readLeU32(b: u8*, pos: i32): i32 {
  return (b[pos] as i32) |
    ((b[pos + 1] as i32) << 8) |
    ((b[pos + 2] as i32) << 16) |
    ((b[pos + 3] as i32) << 24);
}

function readU32(p: usize, idx: i32): i32 {
  return (p as i32*)[idx];
}

function writeU32(p: usize, idx: i32, val: i32): void {
  (p as i32*)[idx] = val;
}

// Header: [magic, version, numStates, numTerms, numNonTerms, numProds, conflictLen, actionNz, gotoNz]
export function glrSerializeTablesBlob(
  tblPtr: usize,
  numProds: i32,
  conflictLen: i32,
  termMapPtr: usize,
  out: ByteBuffer
): i32 {
  let tbl = tblPtr as GlrTableView;
  let nAct = tbl.numStates * tbl.numTerms;
  let nGoto = tbl.numStates * tbl.numNonTerms;

  let actNz = 0;
  for (let i = 0; i < nAct; i++) {
    let v = readU32(tbl.actionPtr, i);
    if (((v >> 24) & 0xff) != GlrAction.Err) actNz += 1;
  }
  let gotoNz = 0;
  for (let i = 0; i < nGoto; i++) {
    if (readU32(tbl.gotoPtr, i) != 0) gotoNz += 1;
  }

  out.writeU32(TBLB_MAGIC);
  out.writeU32(TBLB_VERSION);
  out.writeU32(tbl.numStates);
  out.writeU32(tbl.numTerms);
  out.writeU32(tbl.numNonTerms);
  out.writeU32(numProds);
  out.writeU32(conflictLen);
  out.writeU32(actNz);
  out.writeU32(gotoNz);

  // CSR Action row offsets + (col, val) pairs
  let actRun = 0;
  for (let s = 0; s < tbl.numStates; s++) {
    out.writeU32(actRun);
    for (let t = 0; t < tbl.numTerms; t++) {
      let v = readU32(tbl.actionPtr, s * tbl.numTerms + t);
      if (((v >> 24) & 0xff) != GlrAction.Err) actRun += 1;
    }
  }
  out.writeU32(actRun);
  for (let s = 0; s < tbl.numStates; s++) {
    for (let t = 0; t < tbl.numTerms; t++) {
      let v = readU32(tbl.actionPtr, s * tbl.numTerms + t);
      if (((v >> 24) & 0xff) != GlrAction.Err) {
        out.writeU32(t);
        out.writeU32(v);
      }
    }
  }

  // CSR Goto row offsets + (col, val) pairs
  let gotoRun = 0;
  for (let s = 0; s < tbl.numStates; s++) {
    out.writeU32(gotoRun);
    for (let nt = 0; nt < tbl.numNonTerms; nt++) {
      if (readU32(tbl.gotoPtr, s * tbl.numNonTerms + nt) != 0) gotoRun += 1;
    }
  }
  out.writeU32(gotoRun);
  for (let s = 0; s < tbl.numStates; s++) {
    for (let nt = 0; nt < tbl.numNonTerms; nt++) {
      let gv = readU32(tbl.gotoPtr, s * tbl.numNonTerms + nt);
      if (gv != 0) {
        out.writeU32(nt);
        out.writeU32(gv);
      }
    }
  }

  for (let p = 0; p < numProds; p++) out.writeU32(readU32(tbl.ruleLhsPtr, p));
  for (let p = 0; p < numProds; p++) out.writeU32(readU32(tbl.ruleLenPtr, p));
  for (let p = 0; p < numProds; p++) out.writeU32(readU32(tbl.ruleKindPtr, p));
  for (let c = 0; c < conflictLen; c++) out.writeU32(readU32(tbl.conflictPtr, c));
  for (let t = 0; t < tbl.numTerms; t++) out.writeU32(readU32(termMapPtr, t));

  return out.len;
}

export function glrLoadTablesBlob(blob: StringView, outTermMap: usize*): usize {
  let blobPtr = blob.data as usize;
  let blobLen = blob.len;
  if (blobLen < 36) return 0;
  if (readU32(blobPtr, 0) != TBLB_MAGIC || readU32(blobPtr, 1) != TBLB_VERSION) return 0;

  let numStates = readU32(blobPtr, 2);
  let numTerms = readU32(blobPtr, 3);
  let numNonTerms = readU32(blobPtr, 4);
  let numProds = readU32(blobPtr, 5);
  let conflictLen = readU32(blobPtr, 6);
  let actNz = readU32(blobPtr, 7);
  let gotoNz = readU32(blobPtr, 8);

  if (
    numStates <= 0 ||
    numTerms <= 0 ||
    numNonTerms < 0 ||
    numProds < 0 ||
    conflictLen < 0 ||
    actNz < 0 ||
    gotoNz < 0
  ) return 0;

  let totalWords: i64 =
    9i64 +
    ((numStates as i64) + 1i64) +
    (actNz as i64) * 2i64 +
    ((numStates as i64) + 1i64) +
    (gotoNz as i64) * 2i64 +
    (numProds as i64) * 3i64 +
    (conflictLen as i64) +
    (numTerms as i64);
  if (totalWords < 9i64 || totalWords * 4i64 > (blobLen as i64)) return 0;

  let tblPtr = alloc(sizeof(GlrTableView));
  let tbl = tblPtr as GlrTableView;
  tbl.numStates = numStates;
  tbl.numTerms = numTerms;
  tbl.numNonTerms = numNonTerms;
  tbl.actionPtr = alloc(numStates * numTerms * 4 + 16);
  tbl.gotoPtr = alloc(numStates * numNonTerms * 4 + 16);
  tbl.ruleLhsPtr = alloc(numProds * 4 + 8);
  tbl.ruleLenPtr = alloc(numProds * 4 + 8);
  tbl.ruleKindPtr = alloc(numProds * 4 + 8);
  tbl.conflictPtr = alloc(conflictLen * 4 + 16);
  let termMapPtr = alloc(numTerms * 4 + 8);
  if ((outTermMap as usize) != 0) outTermMap[0] = termMapPtr;

  let actRowBase = 9;
  let actPairBase = actRowBase + numStates + 1;
  for (let s = 0; s < numStates; s++) {
    let rStart = readU32(blobPtr, actRowBase + s);
    let rEnd = readU32(blobPtr, actRowBase + s + 1);
    if (rStart < 0 || rEnd < rStart || rEnd > actNz) return 0;
    for (let k = rStart; k < rEnd; k++) {
      let col = readU32(blobPtr, actPairBase + k * 2);
      let val = readU32(blobPtr, actPairBase + k * 2 + 1);
      if (col < 0 || col >= numTerms) return 0;
      writeU32(tbl.actionPtr, s * numTerms + col, val);
    }
  }

  let gotoRowBase = actPairBase + actNz * 2;
  let gotoPairBase = gotoRowBase + numStates + 1;
  for (let s = 0; s < numStates; s++) {
    let rStart = readU32(blobPtr, gotoRowBase + s);
    let rEnd = readU32(blobPtr, gotoRowBase + s + 1);
    if (rStart < 0 || rEnd < rStart || rEnd > gotoNz) return 0;
    for (let k = rStart; k < rEnd; k++) {
      let col = readU32(blobPtr, gotoPairBase + k * 2);
      let val = readU32(blobPtr, gotoPairBase + k * 2 + 1);
      if (col < 0 || col >= numNonTerms) return 0;
      writeU32(tbl.gotoPtr, s * numNonTerms + col, val);
    }
  }

  let prodBase = gotoPairBase + gotoNz * 2;
  for (let p = 0; p < numProds; p++) writeU32(tbl.ruleLhsPtr, p, readU32(blobPtr, prodBase + p));
  for (let p = 0; p < numProds; p++) writeU32(tbl.ruleLenPtr, p, readU32(blobPtr, prodBase + numProds + p));
  for (let p = 0; p < numProds; p++) writeU32(tbl.ruleKindPtr, p, readU32(blobPtr, prodBase + numProds * 2 + p));

  let confBase = prodBase + numProds * 3;
  for (let c = 0; c < conflictLen; c++) writeU32(tbl.conflictPtr, c, readU32(blobPtr, confBase + c));

  let tmBase = confBase + conflictLen;
  for (let t = 0; t < numTerms; t++) writeU32(termMapPtr, t, readU32(blobPtr, tmBase + t));

  return tblPtr;
}

export function glrLoadTablesBlobLexer(blob: StringView, lex: DslLexer): i32 {
  let blobPtr = blob.data as usize;
  let blobLen = blob.len;
  if (blobLen < 36) return 0;
  if (readU32(blobPtr, 0) != TBLB_MAGIC || readU32(blobPtr, 1) != TBLB_VERSION) return 0;

  let numStates = readU32(blobPtr, 2);
  let numTerms = readU32(blobPtr, 3);
  let numProds = readU32(blobPtr, 5);
  let conflictLen = readU32(blobPtr, 6);
  let actNz = readU32(blobPtr, 7);
  let gotoNz = readU32(blobPtr, 8);

  let coreEnd: i32 =
    (9 + (numStates + 1) + actNz * 2 + (numStates + 1) + gotoNz * 2 + numProds * 3 + conflictLen + numTerms) * 4;
  if (coreEnd + 8 > blobLen) return 0;
  let lextHdr = (blobPtr + (coreEnd as usize)) as i32*;
  if (lextHdr[0] != TBLB_LEXT_MAGIC) return 0;

  let count = lextHdr[1];
  let b = blobPtr as u8*;
  let pos = coreEnd + 8;
  for (let i = 0; i < count; i++) {
    if (pos + 4 > blobLen) break;
    let kind = b[pos] as i32;
    let sLen = b[pos + 1] as i32;
    let tokId = (b[pos + 2] as i32) | ((b[pos + 3] as i32) << 8);
    pos += 4;
    if (pos + sLen > blobLen) break;
    if (kind == 1) {
      lex.addKeywordView(blob.slice(pos as isize, (pos + sLen) as isize), tokId);
    } else if (kind == 2) {
      lex.addOpView(blob.slice(pos as isize, (pos + sLen) as isize), tokId);
    } else if (kind == 3) {
      lex.setCaseInsensitive(tokId);
    } else if (kind == 4) {
      lex.setDefaultComments(tokId);
    } else if (kind == 5) {
      lex.enableIndentScanner(tokId);
    } else if (kind == 6) {
      lex.addLineCommentView(blob.slice(pos as isize, (pos + sLen) as isize), tokId);
    } else if (kind == 7) {
      let openLen = tokId;
      let closeLen = sLen - openLen;
      if (openLen > 0 && closeLen > 0) {
        lex.addBlockCommentView(
          blob.slice(pos as isize, (pos + openLen) as isize),
          blob.slice((pos + openLen) as isize, (pos + sLen) as isize)
        );
      }
    } else if (kind == 8) {
      lex.addRegexTokenView(blob.slice(pos as isize, (pos + sLen) as isize), tokId);
    } else if (kind == 9) {
      if (pos + 4 + sLen <= blobLen) {
        let langMask: i32 =
          (b[pos] as i32) |
          ((b[pos + 1] as i32) << 8) |
          ((b[pos + 2] as i32) << 16) |
          ((b[pos + 3] as i32) << 24);
        lex.addKeywordLangView(blob.slice((pos + 4) as isize, (pos + 4 + sLen) as isize), tokId, langMask);
        pos += 4;
      }
    } else if (kind == 10) {
      lex.setSingleQuoteIdent(tokId);
    } else if (kind == 11) {
      lex.addContextualKeywordView(blob.slice(pos as isize, (pos + sLen) as isize), tokId);
    }
    pos += sLen;
  }
  return count;
}

export function glrLoadTablesBlobPrec(blob: StringView): usize {
  let blobPtr = blob.data as usize;
  let blobLen = blob.len;
  if (blobLen < 36) return 0;
  if (readU32(blobPtr, 0) != TBLB_MAGIC || readU32(blobPtr, 1) != TBLB_VERSION) return 0;

  let numStates = readU32(blobPtr, 2);
  let numTerms = readU32(blobPtr, 3);
  let numProds = readU32(blobPtr, 5);
  let conflictLen = readU32(blobPtr, 6);
  let actNz = readU32(blobPtr, 7);
  let gotoNz = readU32(blobPtr, 8);

  let pos: i32 =
    (9 + (numStates + 1) + actNz * 2 + (numStates + 1) + gotoNz * 2 + numProds * 3 + conflictLen + numTerms) * 4;
  let b = blobPtr as u8*;
  if (pos + 8 <= blobLen && readLeU32(b, pos) == TBLB_LEXT_MAGIC) {
    let lextCount = readLeU32(b, pos + 4);
    pos += 8;
    for (let i = 0; i < lextCount; i++) {
      if (pos + 4 > blobLen) return 0;
      let kind = b[pos] as i32;
      let sLen = b[pos + 1] as i32;
      pos += 4;
      if (kind == 9) pos += 4;
      if (pos + sLen > blobLen) return 0;
      pos += sLen;
    }
  }
  if (pos + 8 > blobLen || readLeU32(b, pos) != TBLB_PREC_MAGIC) return 0;
  let precCount = readLeU32(b, pos + 4);
  pos += 8;
  if (precCount <= 0 || pos + precCount * 16 > blobLen) return 0;
  let pt = glrNewPrecTable(precCount);
  for (let i = 0; i < precCount; i++) {
    let ruleId = readLeU32(b, pos);
    let prec = readLeU32(b, pos + 4);
    let assoc = readLeU32(b, pos + 8);
    let isFragile = readLeU32(b, pos + 12);
    glrAddPrecRule(pt, ruleId, prec, assoc, isFragile);
    pos += 16;
  }
  return pt;
}
