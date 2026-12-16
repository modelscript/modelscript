// SPDX-License-Identifier: AGPL-3.0-or-later
// Compact CSR Binary GLR Table Serializer & Loader (`TBLB` v1)
// Ported from packages/dsl/src/codegen/parser/{tables-blob,tables-loader}.ts
import { alloc } from "../stage0/arena";
import { Buf, bufLen, bufU32 } from "../src/buf";
import {
  dslAddBlockComment,
  dslAddKeyword,
  dslAddKeywordLang,
  dslAddLineComment,
  dslAddOp,
  dslAddRegexToken,
  dslEnableIndentScanner,
  dslSetCaseInsensitive,
  dslSetDefaultComments,
  dslSetSingleQuoteIdent,
} from "./automata";
import { GlrTableView } from "./glr-recovery";
import { ACT_ERR } from "./glr-runtime";

export const TBLB_MAGIC: i32 = 0x54424C42; // "TBLB"
export const TBLB_VERSION: i32 = 1;
export const TBLB_LEXT_MAGIC: i32 = 0x5458454C; // "LEXT"

@unsafe
function readU32(p: usize, idx: i32): i32 {
  return load<i32>(p + ((idx * 4) as usize));
}

@unsafe
function writeU32(p: usize, idx: i32, val: i32): void {
  store<i32>(p + ((idx * 4) as usize), val);
}

// Header: [magic, version, numStates, numTerms, numNonTerms, numProds, conflictLen, actionNz, gotoNz]
export function glrSerializeTablesBlob(
  tblPtr: usize,
  numProds: i32,
  conflictLen: i32,
  termMapPtr: usize,
  outBuf: usize
): i32 {
  let tbl: GlrTableView = changetype<GlrTableView>(tblPtr);
  let nAct: i32 = tbl.numStates * tbl.numTerms;
  let nGoto: i32 = tbl.numStates * tbl.numNonTerms;

  let actNz: i32 = 0;
  for (let i: i32 = 0; i < nAct; i++) {
    let v: i32 = readU32(tbl.actionPtr, i);
    if (((v >> 24) & 0xff) != ACT_ERR) actNz += 1;
  }
  let gotoNz: i32 = 0;
  for (let i: i32 = 0; i < nGoto; i++) {
    if (readU32(tbl.gotoPtr, i) != 0) gotoNz += 1;
  }

  bufU32(outBuf, TBLB_MAGIC);
  bufU32(outBuf, TBLB_VERSION);
  bufU32(outBuf, tbl.numStates);
  bufU32(outBuf, tbl.numTerms);
  bufU32(outBuf, tbl.numNonTerms);
  bufU32(outBuf, numProds);
  bufU32(outBuf, conflictLen);
  bufU32(outBuf, actNz);
  bufU32(outBuf, gotoNz);

  // CSR Action row offsets + (col, val) pairs
  let actRun: i32 = 0;
  for (let s: i32 = 0; s < tbl.numStates; s++) {
    bufU32(outBuf, actRun);
    for (let t: i32 = 0; t < tbl.numTerms; t++) {
      let v: i32 = readU32(tbl.actionPtr, s * tbl.numTerms + t);
      if (((v >> 24) & 0xff) != ACT_ERR) actRun += 1;
    }
  }
  bufU32(outBuf, actRun);
  for (let s: i32 = 0; s < tbl.numStates; s++) {
    for (let t: i32 = 0; t < tbl.numTerms; t++) {
      let v: i32 = readU32(tbl.actionPtr, s * tbl.numTerms + t);
      if (((v >> 24) & 0xff) != ACT_ERR) {
        bufU32(outBuf, t);
        bufU32(outBuf, v);
      }
    }
  }

  // CSR Goto row offsets + (col, val) pairs
  let gotoRun: i32 = 0;
  for (let s: i32 = 0; s < tbl.numStates; s++) {
    bufU32(outBuf, gotoRun);
    for (let nt: i32 = 0; nt < tbl.numNonTerms; nt++) {
      if (readU32(tbl.gotoPtr, s * tbl.numNonTerms + nt) != 0) gotoRun += 1;
    }
  }
  bufU32(outBuf, gotoRun);
  for (let s: i32 = 0; s < tbl.numStates; s++) {
    for (let nt: i32 = 0; nt < tbl.numNonTerms; nt++) {
      let gv: i32 = readU32(tbl.gotoPtr, s * tbl.numNonTerms + nt);
      if (gv != 0) {
        bufU32(outBuf, nt);
        bufU32(outBuf, gv);
      }
    }
  }

  for (let p: i32 = 0; p < numProds; p++) bufU32(outBuf, readU32(tbl.ruleLhsPtr, p));
  for (let p: i32 = 0; p < numProds; p++) bufU32(outBuf, readU32(tbl.ruleLenPtr, p));
  for (let p: i32 = 0; p < numProds; p++) bufU32(outBuf, readU32(tbl.ruleKindPtr, p));
  for (let c: i32 = 0; c < conflictLen; c++) bufU32(outBuf, readU32(tbl.conflictPtr, c));
  for (let t: i32 = 0; t < tbl.numTerms; t++) bufU32(outBuf, readU32(termMapPtr, t));

  return bufLen(outBuf);
}

@unsafe
export function glrLoadTablesBlob(blobPtr: usize, blobLen: i32, outTermMapPtr: usize): usize {
  if (blobLen < 36) return 0;
  if (readU32(blobPtr, 0) != TBLB_MAGIC || readU32(blobPtr, 1) != TBLB_VERSION) return 0;

  let numStates: i32 = readU32(blobPtr, 2);
  let numTerms: i32 = readU32(blobPtr, 3);
  let numNonTerms: i32 = readU32(blobPtr, 4);
  let numProds: i32 = readU32(blobPtr, 5);
  let conflictLen: i32 = readU32(blobPtr, 6);
  let actNz: i32 = readU32(blobPtr, 7);
  let gotoNz: i32 = readU32(blobPtr, 8);

  let tblPtr: usize = alloc(sizeof(GlrTableView));
  let tbl: GlrTableView = changetype<GlrTableView>(tblPtr);
  tbl.numStates = numStates;
  tbl.numTerms = numTerms;
  tbl.numNonTerms = numNonTerms;
  tbl.actionPtr = alloc(numStates * numTerms * 4 + 16);
  tbl.gotoPtr = alloc(numStates * numNonTerms * 4 + 16);
  tbl.ruleLhsPtr = alloc(numProds * 4 + 8);
  tbl.ruleLenPtr = alloc(numProds * 4 + 8);
  tbl.ruleKindPtr = alloc(numProds * 4 + 8);
  tbl.conflictPtr = alloc(conflictLen * 4 + 16);
  let termMapPtr: usize = alloc(numTerms * 4 + 8);
  if (outTermMapPtr != 0) store<usize>(outTermMapPtr, termMapPtr);

  let actRowBase: i32 = 9;
  let actPairBase: i32 = actRowBase + numStates + 1;
  for (let s: i32 = 0; s < numStates; s++) {
    let rStart: i32 = readU32(blobPtr, actRowBase + s);
    let rEnd: i32 = readU32(blobPtr, actRowBase + s + 1);
    for (let k: i32 = rStart; k < rEnd; k++) {
      let col: i32 = readU32(blobPtr, actPairBase + k * 2);
      let val: i32 = readU32(blobPtr, actPairBase + k * 2 + 1);
      writeU32(tbl.actionPtr, s * numTerms + col, val);
    }
  }

  let gotoRowBase: i32 = actPairBase + actNz * 2;
  let gotoPairBase: i32 = gotoRowBase + numStates + 1;
  for (let s: i32 = 0; s < numStates; s++) {
    let rStart: i32 = readU32(blobPtr, gotoRowBase + s);
    let rEnd: i32 = readU32(blobPtr, gotoRowBase + s + 1);
    for (let k: i32 = rStart; k < rEnd; k++) {
      let col: i32 = readU32(blobPtr, gotoPairBase + k * 2);
      let val: i32 = readU32(blobPtr, gotoPairBase + k * 2 + 1);
      writeU32(tbl.gotoPtr, s * numNonTerms + col, val);
    }
  }

  let prodBase: i32 = gotoPairBase + gotoNz * 2;
  for (let p: i32 = 0; p < numProds; p++) writeU32(tbl.ruleLhsPtr, p, readU32(blobPtr, prodBase + p));
  for (let p: i32 = 0; p < numProds; p++) writeU32(tbl.ruleLenPtr, p, readU32(blobPtr, prodBase + numProds + p));
  for (let p: i32 = 0; p < numProds; p++) writeU32(tbl.ruleKindPtr, p, readU32(blobPtr, prodBase + numProds * 2 + p));

  let confBase: i32 = prodBase + numProds * 3;
  for (let c: i32 = 0; c < conflictLen; c++) writeU32(tbl.conflictPtr, c, readU32(blobPtr, confBase + c));

  let tmBase: i32 = confBase + conflictLen;
  for (let t: i32 = 0; t < numTerms; t++) writeU32(termMapPtr, t, readU32(blobPtr, tmBase + t));

  return tblPtr;
}

@unsafe
export function glrLoadTablesBlobLexer(blobPtr: usize, blobLen: i32, lexPtr: usize): i32 {
  if (blobLen < 36) return 0;
  if (readU32(blobPtr, 0) != TBLB_MAGIC || readU32(blobPtr, 1) != TBLB_VERSION) return 0;

  let numStates: i32 = readU32(blobPtr, 2);
  let numTerms: i32 = readU32(blobPtr, 3);
  let numProds: i32 = readU32(blobPtr, 5);
  let conflictLen: i32 = readU32(blobPtr, 6);
  let actNz: i32 = readU32(blobPtr, 7);
  let gotoNz: i32 = readU32(blobPtr, 8);

  let coreEnd: i32 =
    (9 + (numStates + 1) + actNz * 2 + (numStates + 1) + gotoNz * 2 + numProds * 3 + conflictLen + numTerms) * 4;
  if (coreEnd + 8 > blobLen) return 0;
  if (load<i32>(blobPtr + (coreEnd as usize)) != TBLB_LEXT_MAGIC) return 0;

  let count: i32 = load<i32>(blobPtr + ((coreEnd + 4) as usize));
  let pos: i32 = coreEnd + 8;
  for (let i: i32 = 0; i < count; i++) {
    if (pos + 4 > blobLen) break;
    let kind: i32 = load<u8>(blobPtr + (pos as usize)) as i32;
    let sLen: i32 = load<u8>(blobPtr + ((pos + 1) as usize)) as i32;
    let tokId: i32 =
      (load<u8>(blobPtr + ((pos + 2) as usize)) as i32) |
      ((load<u8>(blobPtr + ((pos + 3) as usize)) as i32) << 8);
    pos += 4;
    if (pos + sLen > blobLen) break;
    if (kind == 1) {
      dslAddKeyword(lexPtr, blobPtr + (pos as usize), sLen, tokId);
    } else if (kind == 2) {
      dslAddOp(lexPtr, blobPtr + (pos as usize), sLen, tokId);
    } else if (kind == 3) {
      dslSetCaseInsensitive(lexPtr, tokId);
    } else if (kind == 4) {
      dslSetDefaultComments(lexPtr, tokId);
    } else if (kind == 5) {
      dslEnableIndentScanner(lexPtr, tokId);
    } else if (kind == 6) {
      dslAddLineComment(lexPtr, blobPtr + (pos as usize), sLen, tokId);
    } else if (kind == 7) {
      let openLen: i32 = tokId;
      let closeLen: i32 = sLen - openLen;
      if (openLen > 0 && closeLen > 0) {
        dslAddBlockComment(
          lexPtr,
          blobPtr + (pos as usize),
          openLen,
          blobPtr + ((pos + openLen) as usize),
          closeLen
        );
      }
    } else if (kind == 8) {
      dslAddRegexToken(lexPtr, blobPtr + (pos as usize), sLen, tokId);
    } else if (kind == 9) {
      if (pos + 4 + sLen <= blobLen) {
        let langMask: i32 =
          (load<u8>(blobPtr + (pos as usize)) as i32) |
          ((load<u8>(blobPtr + ((pos + 1) as usize)) as i32) << 8) |
          ((load<u8>(blobPtr + ((pos + 2) as usize)) as i32) << 16) |
          ((load<u8>(blobPtr + ((pos + 3) as usize)) as i32) << 24);
        dslAddKeywordLang(lexPtr, blobPtr + ((pos + 4) as usize), sLen, tokId, langMask);
        pos += 4;
      }
    } else if (kind == 10) {
      dslSetSingleQuoteIdent(lexPtr, tokId);
    }
    pos += sLen;
  }
  return count;
}
