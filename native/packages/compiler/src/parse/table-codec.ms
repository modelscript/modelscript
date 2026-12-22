// SPDX-License-Identifier: AGPL-3.0-or-later
// Binary GLR Table Serializer & Loader (`TBLB` v2 TLV Section Container + v1 Read Fallback)
// Features:
//   - TLV section directory: [magic="TBLB", version=2, sectionCount, ...{fourcc, offset, byteLen}]
//   - Canonical sections: CORE, LEXT, PREC, FLDS, SYMN, SEMT, LSPT, RECV (unknown tags skipped cleanly)
//   - Default-reduce + exact def-mask + row-displacement (comb) compression with group-ID deduplication
//   - O(1) comb lookup API (`glrLookupActionComb`, `glrLookupGotoComb`) ready for GLR/recovery runtime
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { DslLexer } from "./lexer";
import { decodeLextDfa } from "./regex";
import { glrAddPrecRule, glrNewPrecTable } from "./disambig";
import { GlrAction, GlrTableView } from "./recovery";

export const TBLB_MAGIC: i32 = 0x54424C42; // "TBLB"
export const TBLB_VERSION_V1: i32 = 1;
export const TBLB_VERSION_V2: i32 = 2;
export const TBLB_VERSION: i32 = 2;

// Canonical TBLB v2 section FourCC tags (little-endian ASCII)
export const TBLB_TAG_CORE: i32 = 0x45524F43; // "CORE"
export const TBLB_TAG_LEXT: i32 = 0x5458454C; // "LEXT"
export const TBLB_TAG_PREC: i32 = 0x43455250; // "PREC"
export const TBLB_TAG_FLDS: i32 = 0x53444C46; // "FLDS"
export const TBLB_TAG_SYMN: i32 = 0x4E4D5953; // "SYMN"
export const TBLB_TAG_SEMT: i32 = 0x544D4553; // "SEMT"
export const TBLB_TAG_LSPT: i32 = 0x5450534C; // "LSPT"
export const TBLB_TAG_RECV: i32 = 0x56434552; // "RECV"

// Backwards-compatible aliases
export const TBLB_LEXT_MAGIC: i32 = 0x5458454C; // "LEXT"
export const TBLB_PREC_MAGIC: i32 = 0x43455250; // "PREC"

// CORE section encoding versions
export const TBLB_CORE_FMT_COMB_U16: i32 = 1; // u16 group/check/gotoVal (states & groups <= 65534)
export const TBLB_CORE_FMT_COMB_U32: i32 = 2; // u32 group/check/gotoVal (arbitrary sizes)

export struct TblbCombStats {
  actNzRaw: i32;
  actKept: i32;
  actCombLen: i32;
  actMaskWords: i32;
  actMaskRowCount: i32;
  actDedupRows: i32;
  gotoNzRaw: i32;
  gotoKept: i32;
  gotoCombLen: i32;
  gotoDedupRows: i32;
  denseTableBytes: i32;
  combCoreBytes: i32;
}

export struct GlrCombTable {
  numStates: i32;
  numTerms: i32;
  numNonTerms: i32;
  numProds: i32;
  conflictLen: i32;
  actCombLen: i32;
  actMaskWords: i32;
  actMaskRowCount: i32;
  gotoCombLen: i32;
  wideIds: i32;            // 0 = u16 group/check/gotoVal, 1 = u32
  actNzRaw: i32;
  gotoNzRaw: i32;
  actBasePtr: usize;       // i32[numStates]
  actGroupPtr: usize;      // u16[numStates] or u32[numStates]
  actDefaultPtr: usize;    // i32[numStates]
  actDefMaskRowPtr: usize; // i32[numStates] (-1 if no default)
  actMaskBitsPtr: usize;   // u32[actMaskRowCount * actMaskWords]
  actCheckPtr: usize;      // u16[actCombLen] or u32[actCombLen]
  actValPtr: usize;        // u32[actCombLen]
  gotoBasePtr: usize;      // i32[numStates]
  gotoGroupPtr: usize;     // u16[numStates] or u32[numStates]
  gotoCheckPtr: usize;     // u16[gotoCombLen] or u32[gotoCombLen]
  gotoValPtr: usize;       // u16[gotoCombLen] or u32[gotoCombLen]
  ruleLhsPtr: usize;       // u32[numProds]
  ruleLenPtr: usize;       // u32[numProds]
  ruleKindPtr: usize;      // u32[numProds]
  conflictPtr: usize;      // u32[conflictLen]
  termMapPtr: usize;       // u32[numTerms]
}

export struct GlrFieldEntry {
  ptr: usize;
  len: i32;
}

export struct GlrFieldMapEntry {
  prodId: i32;
  childIndex: i32;
  fieldId: i32;
}

export struct GlrSymNameEntry {
  ptr: usize;
  len: i32;
  category: i32; // 0=nonterm, 1=keyword, 2=contextual, 3=operator, 4=punct, 5=literal, 6=ident, 7=eof
  tokId: i32;
}

export struct GlrRecvPair {
  openTokId: i32;
  closeTokId: i32;
  closeInsertCost: i32;
  bracketDeletePenalty: i32;
}

export struct GlrRecvSync {
  tokId: i32;
  insertCost: i32;
  eofPriority: i32;
  flags: i32; // bit 0 = panicSync, bit 1 = eofCloser
}

export struct GlrRecvTable {
  costIdentInsert: i32;
  costBaseInsert: i32;
  costOpenerInsert: i32;
  costBaseDelete: i32;
  costSubstituteBase: i32;
  penaltyNewlineCross: i32;
  eofMaxCompletions: i32;
  pairCount: i32;
  pairsPtr: usize;
  syncCount: i32;
  syncsPtr: usize;
}

export struct GlrSemtEntry {
  tokId: i32;
  semKind: i32;
  flags: i32; // bit 0 = explicit semanticToken(), bit 1 = inferred fallback, bit 2 = contextual
}

export struct GlrLsptFoldRule {
  cstKind: i32;
  flags: i32; // bit 0 = region
}

export struct GlrLsptSymRule {
  cstKind: i32;
  lspSymKind: i32;
  nameFieldId: i32;
  flags: i32;
}

export struct GlrLsptCompKw {
  tokId: i32;
  compKind: i32; // 14 = keyword, 25 = primitive type
  ptr: usize;
  len: i32;
}

export struct GlrLsptTable {
  foldCount: i32;
  foldsPtr: usize;
  symCount: i32;
  symsPtr: usize;
  compKwCount: i32;
  compKwsPtr: usize;
}

function readLeU16(b: u8*, pos: i32): i32 {
  unsafe { return (b[pos] as i32) | ((b[pos + 1] as i32) << 8); }
}

function readLeU32(b: u8*, pos: i32): i32 {
  unsafe { return (b[pos] as i32) |
    ((b[pos + 1] as i32) << 8) |
    ((b[pos + 2] as i32) << 16) |
    ((b[pos + 3] as i32) << 24); }
}

function readU32(p: usize, idx: i32): i32 {
  unsafe { let ptr = (p + (idx as usize) * 4) as i32*;
  return ptr[0]; }
}

function writeU32(p: usize, idx: i32, val: i32): void {
  unsafe { let ptr = (p + (idx as usize) * 4) as i32*;
  ptr[0] = val; }
}

function align4(n: i32): i32 {
  return (n + 3) & ~3;
}

function padBuf4(out: ByteBuffer): void {
  while ((out.len & 3) != 0) {
    out.writeByte(0);
  }
}

function writeU16Pad4(out: ByteBuffer, vals: i32*, count: i32): void {
  for (let i = 0; i < count; i++) {
    unsafe { let v = vals[i];
    out.writeByte(v & 255);
    out.writeByte((v >> 8) & 255); }
  }
  padBuf4(out);
}

function writeU32Arr(out: ByteBuffer, vals: i32*, count: i32): void {
  for (let i = 0; i < count; i++) {
    unsafe { out.writeU32(vals[i]); }
  }
}

function nextPow2(v: i32): i32 {
  let p = 16;
  while (p < v) p = p << 1;
  return p;
}

function hashI32Mix(h: i32, v: i32): i32 {
  let x = h ^ v;
  return x * 16777619;
}

// ============================================================================
// O(1) Comb Lookup API (100% exact including Err & row deduplication)
// ============================================================================

export function glrLookupActionComb(tbl: GlrCombTable, state: i32, term: i32): i32 {
  if (state < 0 || state >= tbl.numStates || term < 0 || term >= tbl.numTerms) return 0;
  let base = readU32(tbl.actBasePtr, state);
  let slot = base + term;
  if (slot >= 0 && slot < tbl.actCombLen) {
    let grp = 0;
    let chk = 0;
    if (tbl.wideIds == 0) {
      unsafe { grp = ((tbl.actGroupPtr + (state as usize) * 2) as u16*)[0] as i32;
      chk = ((tbl.actCheckPtr + (slot as usize) * 2) as u16*)[0] as i32; }
    } else {
      grp = readU32(tbl.actGroupPtr, state);
      chk = readU32(tbl.actCheckPtr, slot);
    }
    if (grp != 0 && chk == grp) {
      return readU32(tbl.actValPtr, slot);
    }
  }
  let defAct = readU32(tbl.actDefaultPtr, state);
  if (defAct != 0) {
    let mRow = readU32(tbl.actDefMaskRowPtr, state);
    if (mRow >= 0) {
      let wordIdx = mRow * tbl.actMaskWords + (term >> 5);
      let word = readU32(tbl.actMaskBitsPtr, wordIdx);
      if (((word >> (term & 31)) & 1) != 0) return defAct;
    }
  }
  return 0;
}

export function glrLookupGotoComb(tbl: GlrCombTable, state: i32, nt: i32): i32 {
  if (state < 0 || state >= tbl.numStates || nt < 0 || nt >= tbl.numNonTerms) return 0;
  let base = readU32(tbl.gotoBasePtr, state);
  let slot = base + nt;
  if (slot >= 0 && slot < tbl.gotoCombLen) {
    let grp = 0;
    let chk = 0;
    if (tbl.wideIds == 0) {
      unsafe { grp = ((tbl.gotoGroupPtr + (state as usize) * 2) as u16*)[0] as i32;
      chk = ((tbl.gotoCheckPtr + (slot as usize) * 2) as u16*)[0] as i32; }
      if (grp != 0 && chk == grp) {
        unsafe { return ((tbl.gotoValPtr + (slot as usize) * 2) as u16*)[0] as i32; }
      }
    } else {
      grp = readU32(tbl.gotoGroupPtr, state);
      chk = readU32(tbl.gotoCheckPtr, slot);
      if (grp != 0 && chk == grp) {
        return readU32(tbl.gotoValPtr, slot);
      }
    }
  }
  return 0;
}

// ============================================================================
// TLV Section Directory Reader & Writer
// ============================================================================

export function glrFindSection(
  blobPtr: usize,
  blobLen: i32,
  tag: i32,
  outOff: i32*,
  outLen: i32*
): bool {
  if (blobLen < 12) return false;
  unsafe { let b = blobPtr as u8*;
  if (readLeU32(b, 0) != TBLB_MAGIC) return false;
  if (readLeU32(b, 4) != TBLB_VERSION_V2) return false;
  let secCount = readLeU32(b, 8);
  if (secCount < 0) return false;
  let dirEnd = 12 + secCount * 12;
  if (dirEnd < 12 || dirEnd > blobLen) return false;
  for (let i = 0; i < secCount; i++) {
    let eOff = 12 + i * 12;
    let eTag = readLeU32(b, eOff);
    let sOff = readLeU32(b, eOff + 4);
    let sLen = readLeU32(b, eOff + 8);
    if (sOff < dirEnd || sLen < 0 || (sOff as i64) + (sLen as i64) > (blobLen as i64)) {
      return false;
    }
    if (eTag == tag) {
      if ((outOff as usize) != 0) outOff[0] = sOff;
      if ((outLen as usize) != 0) outLen[0] = sLen;
      return true;
    }
  } }
  return false;
}

export function glrWriteTblbV2Container(
  out: ByteBuffer,
  tags: i32*,
  ptrs: usize*,
  lens: i32*,
  sectionCount: i32
): i32 {
  if (sectionCount < 0) return -1;
  out.writeU32(TBLB_MAGIC);
  out.writeU32(TBLB_VERSION_V2);
  out.writeU32(sectionCount);

  let curOff = align4(12 + sectionCount * 12);
  for (let i = 0; i < sectionCount; i++) {
    unsafe { let sLen = lens[i];
    if (sLen < 0) return -1;
    out.writeU32(tags[i]);
    out.writeU32(curOff);
    out.writeU32(sLen);
    curOff = align4(curOff + sLen); }
  }
  padBuf4(out);

  for (let i = 0; i < sectionCount; i++) {
    unsafe { let sLen = lens[i];
    if (sLen > 0) {
      out.writeBytes(ptrs[i] as u8*, sLen);
      padBuf4(out);
    } }
  }
  return out.len as i32;
}

// ============================================================================
// Comb Row-Displacement Packer (Default-Reduce + Exact Mask + Row Dedup)
// ============================================================================

struct CombPackResult {
  combLen: i32;
  keptEntries: i32;
  dedupRows: i32;
  groupCount: i32;
  basePtr: usize;  // i32[numStates]
  groupPtr: usize; // i32[numStates]
  checkPtr: usize; // i32[combLen]
  valPtr: usize;   // i32[combLen]
}

@alloc(ManualScratch)
function packMatrixComb(
  numStates: i32,
  numCols: i32,
  rowStart: i32*,
  rowLen: i32*,
  flatCols: i32*,
  flatVals: i32*,
  keptTotal: i32
): CombPackResult {
  let emptyBase = -numCols - 1;
  unsafe { let baseArr = alloc((numStates as usize) * 4 + 4) as i32*;
  let groupArr = alloc((numStates as usize) * 4 + 4) as i32*;
  for (let s = 0; s < numStates; s++) {
    baseArr[s] = emptyBase;
    groupArr[s] = 0;
  }

  if (keptTotal <= 0 || numStates <= 0 || numCols <= 0) {
    return CombPackResult {
      combLen: 0,
      keptEntries: 0,
      dedupRows: 0,
      groupCount: 0,
      basePtr: baseArr as usize,
      groupPtr: groupArr as usize,
      checkPtr: 0,
      valPtr: 0,
    };
  }

  let mk = scratchMark();
  // Bucket sort states by decreasing entry count (O(numStates + numCols))
  let maxRow = 0;
  for (let s = 0; s < numStates; s++) {
    if (rowLen[s] > maxRow) maxRow = rowLen[s];
  }
  let bucketHead = scratchAlloc(((maxRow + 1) as usize) * 4) as i32*;
  let bucketNext = scratchAlloc((numStates as usize) * 4) as i32*;
  for (let b = 0; b <= maxRow; b++) bucketHead[b] = -1;
  for (let s = numStates - 1; s >= 0; s--) {
    let rl = rowLen[s];
    if (rl <= 0) continue;
    bucketNext[s] = bucketHead[rl];
    bucketHead[rl] = s;
  }

  // Row deduplication open-addressed hash table (stores placed state idx + 1)
  let hCap = nextPow2(numStates * 2 + 8);
  let hMask = hCap - 1;
  let hTab = scratchAlloc((hCap as usize) * 4) as i32*;
  let rowHash = scratchAlloc((numStates as usize) * 4) as i32*;
  for (let i = 0; i < hCap; i++) hTab[i] = 0;

  let combCap = keptTotal * 2 + numCols + 256;
  if (combCap < 256) combCap = 256;
  let usedArr = alloc((combCap as usize)) as u8*;
  let chkArr = alloc((combCap as usize) * 4) as i32*;
  let valArr = alloc((combCap as usize) * 4) as i32*;
  for (let i = 0; i < combCap; i++) {
    usedArr[i] = 0u8;
    chkArr[i] = 0;
    valArr[i] = 0;
  }

  let combLen = 0;
  let firstFree = 0;
  let dedupRows = 0;
  let groupCount = 0;

  for (let rl = maxRow; rl >= 1; rl--) {
    let s = bucketHead[rl];
    while (s >= 0) {
      let off = rowStart[s];
      let h = -2128831035;
      h = hashI32Mix(h, rl);
      for (let i = 0; i < rl; i++) {
        h = hashI32Mix(h, flatCols[off + i]);
        h = hashI32Mix(h, flatVals[off + i]);
      }
      rowHash[s] = h;

      // Lookup identical previously placed row
      let matched = -1;
      let hp = h & hMask;
      while (hTab[hp] != 0) {
        let cand = hTab[hp] - 1;
        if (rowLen[cand] == rl && rowHash[cand] == h) {
          let cOff = rowStart[cand];
          let same = true;
          for (let i = 0; i < rl; i++) {
            if (flatCols[cOff + i] != flatCols[off + i] || flatVals[cOff + i] != flatVals[off + i]) {
              same = false;
              break;
            }
          }
          if (same) {
            matched = cand;
            break;
          }
        }
        hp = (hp + 1) & hMask;
      }

      if (matched >= 0) {
        baseArr[s] = baseArr[matched];
        groupArr[s] = groupArr[matched];
        dedupRows += 1;
      } else {
        let c0 = flatCols[off];
        let cLast = flatCols[off + rl - 1];
        let slot0 = firstFree;
        let placedBase = emptyBase;
        while (true) {
          while (slot0 < combCap && usedArr[slot0] != 0u8) slot0 += 1;
          let bCand = slot0 - c0;
          let needEnd = bCand + cLast + 1;
          if (needEnd > combCap) {
            let newCap = combCap * 2;
            if (newCap < needEnd + numCols + 256) newCap = needEnd + numCols + 256;
            let nUsed = alloc((newCap as usize)) as u8*;
            let nChk = alloc((newCap as usize) * 4) as i32*;
            let nVal = alloc((newCap as usize) * 4) as i32*;
            copyBytes(nUsed as usize, usedArr as usize, combCap as usize);
            copyBytes(nChk as usize, chkArr as usize, (combCap as usize) * 4);
            copyBytes(nVal as usize, valArr as usize, (combCap as usize) * 4);
            for (let z = combCap; z < newCap; z++) {
              nUsed[z] = 0u8;
              nChk[z] = 0;
              nVal[z] = 0;
            }
            usedArr = nUsed;
            chkArr = nChk;
            valArr = nVal;
            combCap = newCap;
          }
          let ok = true;
          for (let i = 0; i < rl; i++) {
            let sl = bCand + flatCols[off + i];
            if (sl < 0 || usedArr[sl] != 0u8) {
              ok = false;
              break;
            }
          }
          if (ok) {
            placedBase = bCand;
            break;
          }
          slot0 += 1;
        }

        groupCount += 1;
        let gid = groupCount;
        for (let i = 0; i < rl; i++) {
          let sl = placedBase + flatCols[off + i];
          usedArr[sl] = 1u8;
          chkArr[sl] = gid;
          valArr[sl] = flatVals[off + i];
          if (sl + 1 > combLen) combLen = sl + 1;
        }
        while (firstFree < combCap && usedArr[firstFree] != 0u8) firstFree += 1;
        baseArr[s] = placedBase;
        groupArr[s] = gid;
        hTab[hp] = s + 1;
      }

      s = bucketNext[s];
    }
  }

  scratchReset(mk);
  return CombPackResult {
    combLen: combLen,
    keptEntries: keptTotal,
    dedupRows: dedupRows,
    groupCount: groupCount,
    basePtr: baseArr as usize,
    groupPtr: groupArr as usize,
    checkPtr: chkArr as usize,
    valPtr: valArr as usize,
  }; }
}

// Serialize comb-compressed CORE section payload (no TBLB header).
@alloc(ManualScratch)
export function glrSerializeCoreComb(
  tblPtr: usize,
  numProds: i32,
  conflictLen: i32,
  termMapPtr: usize,
  out: ByteBuffer,
  statsOut: usize
): i32 {
  unsafe { let tbl = tblPtr as GlrTableView;
  let numStates = tbl.numStates;
  let numTerms = tbl.numTerms;
  let numNonTerms = tbl.numNonTerms;
  let startLen = out.len as i32;

  let actNzRaw = 0;
  for (let i = 0; i < numStates * numTerms; i++) {
    let v = readU32(tbl.actionPtr, i);
    if (((v >> 24) & 0xff) != GlrAction.Err) actNzRaw += 1;
  }
  let gotoNzRaw = 0;
  for (let i = 0; i < numStates * numNonTerms; i++) {
    if (readU32(tbl.gotoPtr, i) != 0) gotoNzRaw += 1;
  }

  let mk = scratchMark();
  let actMaskWords = (numTerms + 31) >> 5;
  if (actMaskWords < 1) actMaskWords = 1;

  // 1. Choose default-reduce per ACTION state & deduplicate exact lookahead masks
  let actDefault = alloc((numStates as usize) * 4 + 4) as i32*;
  let actDefMaskRow = alloc((numStates as usize) * 4 + 4) as i32*;
  let actRowStart = scratchAlloc((numStates as usize) * 4 + 4) as i32*;
  let actRowLen = scratchAlloc((numStates as usize) * 4 + 4) as i32*;
  let actFlatCols = scratchAlloc(((actNzRaw + 4) as usize) * 4) as i32*;
  let actFlatVals = scratchAlloc(((actNzRaw + 4) as usize) * 4) as i32*;

  let maskCapRows = numStates + 4;
  let maskWordsPool = alloc(((maskCapRows * actMaskWords) as usize) * 4 + 4) as i32*;
  let maskRowCount = 0;
  let mhCap = nextPow2(numStates * 2 + 8);
  let mhMask = mhCap - 1;
  let mhTab = scratchAlloc((mhCap as usize) * 4) as i32*;
  let mhHash = scratchAlloc((maskCapRows as usize) * 4) as i32*;
  for (let i = 0; i < mhCap; i++) mhTab[i] = 0;

  let curMask = scratchAlloc((actMaskWords as usize) * 4) as i32*;
  let actCntVals = scratchAlloc((numTerms as usize) * 4 + 4) as i32*;
  let actCntFreq = scratchAlloc((numTerms as usize) * 4 + 4) as i32*;

  let actKept = 0;
  for (let s = 0; s < numStates; s++) {
    let nRed = 0;
    let bestAct = 0;
    let bestCnt = 0;
    let rowBase = s * numTerms;
    for (let t = 0; t < numTerms; t++) {
      let v = readU32(tbl.actionPtr, rowBase + t);
      let op = (v >> 24) & 0xff;
      if (op == GlrAction.Reduce) {
        let found = -1;
        for (let k = 0; k < nRed; k++) {
          if (actCntVals[k] == v) { found = k; break; }
        }
        if (found < 0) {
          actCntVals[nRed] = v;
          actCntFreq[nRed] = 1;
          found = nRed;
          nRed += 1;
        } else {
          actCntFreq[found] += 1;
        }
        if (actCntFreq[found] > bestCnt) {
          bestCnt = actCntFreq[found];
          bestAct = v;
        }
      }
    }

    if (bestCnt < 2) bestAct = 0;
    actDefault[s] = bestAct;
    if (bestAct != 0) {
      for (let w = 0; w < actMaskWords; w++) curMask[w] = 0;
      for (let t = 0; t < numTerms; t++) {
        if (readU32(tbl.actionPtr, rowBase + t) == bestAct) {
          let wi = t >> 5;
          curMask[wi] = curMask[wi] | (1 << (t & 31));
        }
      }
      let h = -2128831035;
      for (let w = 0; w < actMaskWords; w++) h = hashI32Mix(h, curMask[w]);
      let hp = h & mhMask;
      let foundRow = -1;
      while (mhTab[hp] != 0) {
        let cand = mhTab[hp] - 1;
        if (mhHash[cand] == h) {
          let cOff = cand * actMaskWords;
          let same = true;
          for (let w = 0; w < actMaskWords; w++) {
            if (maskWordsPool[cOff + w] != curMask[w]) { same = false; break; }
          }
          if (same) { foundRow = cand; break; }
        }
        hp = (hp + 1) & mhMask;
      }
      if (foundRow < 0) {
        foundRow = maskRowCount;
        maskRowCount += 1;
        let dOff = foundRow * actMaskWords;
        for (let w = 0; w < actMaskWords; w++) maskWordsPool[dOff + w] = curMask[w];
        mhHash[foundRow] = h;
        mhTab[hp] = foundRow + 1;
      }
      actDefMaskRow[s] = foundRow;
    } else {
      actDefMaskRow[s] = -1;
    }

    actRowStart[s] = actKept;
    let kept = 0;
    for (let t = 0; t < numTerms; t++) {
      let v = readU32(tbl.actionPtr, rowBase + t);
      if (((v >> 24) & 0xff) != GlrAction.Err && v != bestAct) {
        actFlatCols[actKept + kept] = t;
        actFlatVals[actKept + kept] = v;
        kept += 1;
      }
    }
    actRowLen[s] = kept;
    actKept += kept;
  }

  let actPack = packMatrixComb(numStates, numTerms, actRowStart, actRowLen, actFlatCols, actFlatVals, actKept);

  // 2. Pack GOTO rows (no default-reduce needed — sparse 3.7K / 631K)
  let gotoRowStart = scratchAlloc((numStates as usize) * 4 + 4) as i32*;
  let gotoRowLen = scratchAlloc((numStates as usize) * 4 + 4) as i32*;
  let gotoFlatCols = scratchAlloc(((gotoNzRaw + 4) as usize) * 4) as i32*;
  let gotoFlatVals = scratchAlloc(((gotoNzRaw + 4) as usize) * 4) as i32*;
  let gotoKept = 0;
  for (let s = 0; s < numStates; s++) {
    let rowBase = s * numNonTerms;
    gotoRowStart[s] = gotoKept;
    let kept = 0;
    for (let nt = 0; nt < numNonTerms; nt++) {
      let gv = readU32(tbl.gotoPtr, rowBase + nt);
      if (gv != 0) {
        gotoFlatCols[gotoKept + kept] = nt;
        gotoFlatVals[gotoKept + kept] = gv;
        kept += 1;
      }
    }
    gotoRowLen[s] = kept;
    gotoKept += kept;
  }

  let gotoPack = packMatrixComb(numStates, numNonTerms, gotoRowStart, gotoRowLen, gotoFlatCols, gotoFlatVals, gotoKept);
  scratchReset(mk);

  let wideIds = 0;
  if (
    numStates > 65534 ||
    actPack.groupCount > 65534 ||
    gotoPack.groupCount > 65534
  ) {
    wideIds = 1;
  }
  let coreFmt = TBLB_CORE_FMT_COMB_U32 if wideIds != 0 else TBLB_CORE_FMT_COMB_U16;

  // CORE header (12 u32 words = 48 bytes)
  out.writeU32(coreFmt);
  out.writeU32(numStates);
  out.writeU32(numTerms);
  out.writeU32(numNonTerms);
  out.writeU32(numProds);
  out.writeU32(conflictLen);
  out.writeU32(actPack.combLen);
  out.writeU32(actMaskWords);
  out.writeU32(maskRowCount);
  out.writeU32(gotoPack.combLen);
  out.writeU32(actNzRaw);
  out.writeU32(gotoNzRaw);

  // ACTION arrays
  writeU32Arr(out, actPack.basePtr as i32*, numStates);
  if (wideIds == 0) writeU16Pad4(out, actPack.groupPtr as i32*, numStates);
  else writeU32Arr(out, actPack.groupPtr as i32*, numStates);
  writeU32Arr(out, actDefault, numStates);
  writeU32Arr(out, actDefMaskRow, numStates);
  writeU32Arr(out, maskWordsPool, maskRowCount * actMaskWords);
  if (wideIds == 0) writeU16Pad4(out, actPack.checkPtr as i32*, actPack.combLen);
  else writeU32Arr(out, actPack.checkPtr as i32*, actPack.combLen);
  writeU32Arr(out, actPack.valPtr as i32*, actPack.combLen);

  // GOTO arrays
  writeU32Arr(out, gotoPack.basePtr as i32*, numStates);
  if (wideIds == 0) writeU16Pad4(out, gotoPack.groupPtr as i32*, numStates);
  else writeU32Arr(out, gotoPack.groupPtr as i32*, numStates);
  if (wideIds == 0) {
    writeU16Pad4(out, gotoPack.checkPtr as i32*, gotoPack.combLen);
    writeU16Pad4(out, gotoPack.valPtr as i32*, gotoPack.combLen);
  } else {
    writeU32Arr(out, gotoPack.checkPtr as i32*, gotoPack.combLen);
    writeU32Arr(out, gotoPack.valPtr as i32*, gotoPack.combLen);
  }

  // Productions, conflicts, termMap
  for (let p = 0; p < numProds; p++) out.writeU32(readU32(tbl.ruleLhsPtr, p));
  for (let p = 0; p < numProds; p++) out.writeU32(readU32(tbl.ruleLenPtr, p));
  for (let p = 0; p < numProds; p++) out.writeU32(readU32(tbl.ruleKindPtr, p));
  for (let c = 0; c < conflictLen; c++) out.writeU32(readU32(tbl.conflictPtr, c));
  for (let t = 0; t < numTerms; t++) out.writeU32(readU32(termMapPtr, t));

  let coreBytes = (out.len as i32) - startLen;
  if (statsOut != 0) {
    let st = statsOut as TblbCombStats;
    st.actNzRaw = actNzRaw;
    st.actKept = actKept;
    st.actCombLen = actPack.combLen;
    st.actMaskWords = actMaskWords;
    st.actMaskRowCount = maskRowCount;
    st.actDedupRows = actPack.dedupRows;
    st.gotoNzRaw = gotoNzRaw;
    st.gotoKept = gotoKept;
    st.gotoCombLen = gotoPack.combLen;
    st.gotoDedupRows = gotoPack.dedupRows;
    st.denseTableBytes = (numStates * numTerms + numStates * numNonTerms) * 4;
    st.combCoreBytes = coreBytes;
  }
  return coreBytes; }
}

// Single-section TBLB v2 convenience wrapper (matches legacy signature).
export function glrSerializeTablesBlob(
  tblPtr: usize,
  numProds: i32,
  conflictLen: i32,
  termMapPtr: usize,
  out: ByteBuffer
): i32 {
  let coreBuf = new ByteBuffer(65536);
  let coreLen = glrSerializeCoreComb(tblPtr, numProds, conflictLen, termMapPtr, coreBuf, 0);
  if (coreLen <= 0) return -1;
  unsafe { let tags = alloc(4) as i32*;
  let ptrs = alloc(sizeof(usize) as usize) as usize*;
  let lens = alloc(4) as i32*;
  tags[0] = TBLB_TAG_CORE;
  ptrs[0] = coreBuf.data as usize;
  lens[0] = coreLen;
  return glrWriteTblbV2Container(out, tags, ptrs, lens, 1); }
}

// ============================================================================
// Decoders (v2 comb + v1 legacy fallback)
// ============================================================================

function copyU16ArrayFromBlob(b: u8*, pos: i32, count: i32): usize {
  if (count <= 0) return 0;
  let dst = alloc((count as usize) * 2 + 4);
  unsafe { let d = dst as u16*;
  let o = pos;
  for (let i = 0; i < count; i++) {
    d[i] = readLeU16(b, o) as u16;
    o += 2;
  } }
  return dst;
}

function copyU32ArrayFromBlob(b: u8*, pos: i32, count: i32): usize {
  if (count <= 0) return 0;
  let dst = alloc((count as usize) * 4 + 4);
  unsafe { let d = dst as i32*;
  let o = pos;
  for (let i = 0; i < count; i++) {
    d[i] = readLeU32(b, o);
    o += 4;
  } }
  return dst;
}

function loadCoreV2Comb(blobPtr: usize, secOff: i32, secLen: i32, outTermMap: usize*): usize {
  if (secLen < 48) return 0;
  unsafe { let b = blobPtr as u8*;
  let p = secOff;
  let secEnd = secOff + secLen;

  let coreFmt = readLeU32(b, p); p += 4;
  if (coreFmt != TBLB_CORE_FMT_COMB_U16 && coreFmt != TBLB_CORE_FMT_COMB_U32) return 0;
  let wideIds = 1 if coreFmt == TBLB_CORE_FMT_COMB_U32 else 0;

  let numStates = readLeU32(b, p); p += 4;
  let numTerms = readLeU32(b, p); p += 4;
  let numNonTerms = readLeU32(b, p); p += 4;
  let numProds = readLeU32(b, p); p += 4;
  let conflictLen = readLeU32(b, p); p += 4;
  let actCombLen = readLeU32(b, p); p += 4;
  let actMaskWords = readLeU32(b, p); p += 4;
  let actMaskRowCount = readLeU32(b, p); p += 4;
  let gotoCombLen = readLeU32(b, p); p += 4;
  let actNzRaw = readLeU32(b, p); p += 4;
  let gotoNzRaw = readLeU32(b, p); p += 4;

  if (
    numStates <= 0 || numTerms <= 0 || numNonTerms < 0 ||
    numProds < 0 || conflictLen < 0 || actCombLen < 0 ||
    actMaskWords < 1 || actMaskRowCount < 0 || gotoCombLen < 0
  ) return 0;

  let idArrBytesStates = (numStates * 4) if wideIds != 0 else align4(numStates * 2);
  let idArrBytesAct = (actCombLen * 4) if wideIds != 0 else align4(actCombLen * 2);
  let idArrBytesGoto = (gotoCombLen * 4) if wideIds != 0 else align4(gotoCombLen * 2);
  let maskBytes = actMaskRowCount * actMaskWords * 4;

  // Validate total byte span inside CORE section before allocating
  let need: i64 =
    48i64 +
    (numStates as i64) * 4i64 + (idArrBytesStates as i64) +
    (numStates as i64) * 4i64 + (numStates as i64) * 4i64 +
    (maskBytes as i64) +
    (idArrBytesAct as i64) + (actCombLen as i64) * 4i64 +
    (numStates as i64) * 4i64 + (idArrBytesStates as i64) +
    (idArrBytesGoto as i64) + (idArrBytesGoto as i64) +
    (numProds as i64) * 12i64 + (conflictLen as i64) * 4i64 + (numTerms as i64) * 4i64;
  if (need > (secLen as i64)) return 0;

  let ctPtr = alloc(sizeof(GlrCombTable) as usize);
  let ct = ctPtr as GlrCombTable;
  ct.numStates = numStates;
  ct.numTerms = numTerms;
  ct.numNonTerms = numNonTerms;
  ct.numProds = numProds;
  ct.conflictLen = conflictLen;
  ct.actCombLen = actCombLen;
  ct.actMaskWords = actMaskWords;
  ct.actMaskRowCount = actMaskRowCount;
  ct.gotoCombLen = gotoCombLen;
  ct.wideIds = wideIds;
  ct.actNzRaw = actNzRaw;
  ct.gotoNzRaw = gotoNzRaw;

  ct.actBasePtr = copyU32ArrayFromBlob(b, p, numStates); p += numStates * 4;
  if (wideIds == 0) ct.actGroupPtr = copyU16ArrayFromBlob(b, p, numStates);
  else ct.actGroupPtr = copyU32ArrayFromBlob(b, p, numStates);
  p += idArrBytesStates;
  ct.actDefaultPtr = copyU32ArrayFromBlob(b, p, numStates); p += numStates * 4;
  ct.actDefMaskRowPtr = copyU32ArrayFromBlob(b, p, numStates); p += numStates * 4;
  ct.actMaskBitsPtr = copyU32ArrayFromBlob(b, p, actMaskRowCount * actMaskWords); p += maskBytes;
  if (wideIds == 0) ct.actCheckPtr = copyU16ArrayFromBlob(b, p, actCombLen);
  else ct.actCheckPtr = copyU32ArrayFromBlob(b, p, actCombLen);
  p += idArrBytesAct;
  ct.actValPtr = copyU32ArrayFromBlob(b, p, actCombLen); p += actCombLen * 4;

  ct.gotoBasePtr = copyU32ArrayFromBlob(b, p, numStates); p += numStates * 4;
  if (wideIds == 0) ct.gotoGroupPtr = copyU16ArrayFromBlob(b, p, numStates);
  else ct.gotoGroupPtr = copyU32ArrayFromBlob(b, p, numStates);
  p += idArrBytesStates;
  if (wideIds == 0) {
    ct.gotoCheckPtr = copyU16ArrayFromBlob(b, p, gotoCombLen); p += idArrBytesGoto;
    ct.gotoValPtr = copyU16ArrayFromBlob(b, p, gotoCombLen); p += idArrBytesGoto;
  } else {
    ct.gotoCheckPtr = copyU32ArrayFromBlob(b, p, gotoCombLen); p += idArrBytesGoto;
    ct.gotoValPtr = copyU32ArrayFromBlob(b, p, gotoCombLen); p += idArrBytesGoto;
  }

  ct.ruleLhsPtr = copyU32ArrayFromBlob(b, p, numProds); p += numProds * 4;
  ct.ruleLenPtr = copyU32ArrayFromBlob(b, p, numProds); p += numProds * 4;
  ct.ruleKindPtr = copyU32ArrayFromBlob(b, p, numProds); p += numProds * 4;
  ct.conflictPtr = copyU32ArrayFromBlob(b, p, conflictLen); p += conflictLen * 4;
  ct.termMapPtr = copyU32ArrayFromBlob(b, p, numTerms); p += numTerms * 4;

  if (p > secEnd) return 0;
  if ((outTermMap as usize) != 0) outTermMap[0] = ct.termMapPtr;
  return ctPtr; }
}

// Loads TBLB v2 CORE directly as compact `GlrCombTable` (no ~3.4 MB dense expansion).
@alloc(ManualScratch)
export function glrLoadTablesBlobComb(blob: String, outTermMap: usize*): usize {
  let blobPtr = blob.data as usize;
  let blobLen = blob.len as i32;
  let mk = scratchMark();
  unsafe { let offOut = scratchAlloc(4) as i32*;
  let lenOut = scratchAlloc(4) as i32*;
  let ok = glrFindSection(blobPtr, blobLen, TBLB_TAG_CORE, offOut, lenOut);
  let sOff = offOut[0];
  let sLen = lenOut[0];
  scratchReset(mk);
  if (!ok) return 0;
  return loadCoreV2Comb(blobPtr, sOff, sLen, outTermMap); }
}

// Wraps a `GlrCombTable` in a zero-expansion `GlrTableView` (actionPtr=0, gotoPtr=0).
// Saves ~4.3 MB of dense table RAM on every compile when `glr.ms` & `recovery.ms` use comb lookup.
export function glrWrapCombAsTableView(ctPtr: usize): usize {
  if (ctPtr == 0) return 0;
  unsafe { let ct = ctPtr as GlrCombTable;
  let tblPtr = alloc(sizeof(GlrTableView) as usize);
  let tbl = tblPtr as GlrTableView;
  tbl.numStates = ct.numStates;
  tbl.numTerms = ct.numTerms;
  tbl.numNonTerms = ct.numNonTerms;
  tbl.actionPtr = 0;
  tbl.gotoPtr = 0;
  tbl.ruleLhsPtr = ct.ruleLhsPtr;
  tbl.ruleLenPtr = ct.ruleLenPtr;
  tbl.ruleKindPtr = ct.ruleKindPtr;
  tbl.conflictPtr = ct.conflictPtr;
  return tblPtr; }
}

// Expands a `GlrCombTable` into legacy dense `GlrTableView` (retained for tests / fallback).
export function glrExpandCombToDenseTable(ctPtr: usize): usize {
  if (ctPtr == 0) return 0;
  unsafe { let ct = ctPtr as GlrCombTable;
  let tblPtr = alloc(sizeof(GlrTableView) as usize);
  let tbl = tblPtr as GlrTableView;
  tbl.numStates = ct.numStates;
  tbl.numTerms = ct.numTerms;
  tbl.numNonTerms = ct.numNonTerms;
  tbl.actionPtr = alloc(((ct.numStates * ct.numTerms) as usize) * 4 + 16);
  tbl.gotoPtr = alloc(((ct.numStates * ct.numNonTerms) as usize) * 4 + 16);
  tbl.ruleLhsPtr = ct.ruleLhsPtr;
  tbl.ruleLenPtr = ct.ruleLenPtr;
  tbl.ruleKindPtr = ct.ruleKindPtr;
  tbl.conflictPtr = ct.conflictPtr;

  for (let s = 0; s < ct.numStates; s++) {
    let aBase = s * ct.numTerms;
    for (let t = 0; t < ct.numTerms; t++) {
      let av = glrLookupActionComb(ct, s, t);
      if (av != 0) writeU32(tbl.actionPtr, aBase + t, av);
    }
    let gBase = s * ct.numNonTerms;
    for (let nt = 0; nt < ct.numNonTerms; nt++) {
      let gv = glrLookupGotoComb(ct, s, nt);
      if (gv != 0) writeU32(tbl.gotoPtr, gBase + nt, gv);
    }
  }
  return tblPtr; }
}

function loadTablesBlobV1(blobPtr: usize, blobLen: i32, outTermMap: usize*): usize {
  if (blobLen < 36) return 0;
  unsafe { let b = blobPtr as u8*;
  if (readLeU32(b, 0) != TBLB_MAGIC || readLeU32(b, 4) != TBLB_VERSION_V1) return 0;

  let numStates = readLeU32(b, 8);
  let numTerms = readLeU32(b, 12);
  let numNonTerms = readLeU32(b, 16);
  let numProds = readLeU32(b, 20);
  let conflictLen = readLeU32(b, 24);
  let actNz = readLeU32(b, 28);
  let gotoNz = readLeU32(b, 32);

  if (
    numStates <= 0 || numTerms <= 0 || numNonTerms < 0 ||
    numProds < 0 || conflictLen < 0 || actNz < 0 || gotoNz < 0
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

  let tblPtr = alloc(sizeof(GlrTableView) as usize);
  let tbl = tblPtr as GlrTableView;
  tbl.numStates = numStates;
  tbl.numTerms = numTerms;
  tbl.numNonTerms = numNonTerms;
  tbl.actionPtr = alloc(((numStates * numTerms) as usize) * 4 + 16);
  tbl.gotoPtr = alloc(((numStates * numNonTerms) as usize) * 4 + 16);
  tbl.ruleLhsPtr = alloc((numProds as usize) * 4 + 8);
  tbl.ruleLenPtr = alloc((numProds as usize) * 4 + 8);
  tbl.ruleKindPtr = alloc((numProds as usize) * 4 + 8);
  tbl.conflictPtr = alloc((conflictLen as usize) * 4 + 16);
  let termMapPtr = alloc((numTerms as usize) * 4 + 8);
  if ((outTermMap as usize) != 0) outTermMap[0] = termMapPtr;

  let actRowBase = 9;
  let actPairBase = actRowBase + numStates + 1;
  for (let s = 0; s < numStates; s++) {
    let rStart = readLeU32(b, (actRowBase + s) * 4);
    let rEnd = readLeU32(b, (actRowBase + s + 1) * 4);
    if (rStart < 0 || rEnd < rStart || rEnd > actNz) return 0;
    for (let k = rStart; k < rEnd; k++) {
      let col = readLeU32(b, (actPairBase + k * 2) * 4);
      let val = readLeU32(b, (actPairBase + k * 2 + 1) * 4);
      if (col < 0 || col >= numTerms) return 0;
      writeU32(tbl.actionPtr, s * numTerms + col, val);
    }
  }

  let gotoRowBase = actPairBase + actNz * 2;
  let gotoPairBase = gotoRowBase + numStates + 1;
  for (let s = 0; s < numStates; s++) {
    let rStart = readLeU32(b, (gotoRowBase + s) * 4);
    let rEnd = readLeU32(b, (gotoRowBase + s + 1) * 4);
    if (rStart < 0 || rEnd < rStart || rEnd > gotoNz) return 0;
    for (let k = rStart; k < rEnd; k++) {
      let col = readLeU32(b, (gotoPairBase + k * 2) * 4);
      let val = readLeU32(b, (gotoPairBase + k * 2 + 1) * 4);
      if (col < 0 || col >= numNonTerms) return 0;
      writeU32(tbl.gotoPtr, s * numNonTerms + col, val);
    }
  }

  let prodBase = gotoPairBase + gotoNz * 2;
  for (let p = 0; p < numProds; p++) writeU32(tbl.ruleLhsPtr, p, readLeU32(b, (prodBase + p) * 4));
  for (let p = 0; p < numProds; p++) writeU32(tbl.ruleLenPtr, p, readLeU32(b, (prodBase + numProds + p) * 4));
  for (let p = 0; p < numProds; p++) writeU32(tbl.ruleKindPtr, p, readLeU32(b, (prodBase + numProds * 2 + p) * 4));

  let confBase = prodBase + numProds * 3;
  for (let c = 0; c < conflictLen; c++) writeU32(tbl.conflictPtr, c, readLeU32(b, (confBase + c) * 4));

  let tmBase = confBase + conflictLen;
  for (let t = 0; t < numTerms; t++) writeU32(termMapPtr, t, readLeU32(b, (tmBase + t) * 4));

  return tblPtr; }
}

// Loads either TBLB v2 (comb-compressed CORE expanded for current GlrTableView) or v1 legacy CSR.
export function glrLoadTablesBlob(blob: String, outTermMap: usize*): usize {
  let blobPtr = blob.data as usize;
  let blobLen = blob.len as i32;
  if (blobLen < 12) return 0;
  unsafe { let b = blobPtr as u8*;
  if (readLeU32(b, 0) != TBLB_MAGIC) return 0;
  let ver = readLeU32(b, 4);
  if (ver == TBLB_VERSION_V2) {
    let ctPtr = glrLoadTablesBlobComb(blob, outTermMap);
    if (ctPtr == 0) return 0;
    return glrExpandCombToDenseTable(ctPtr);
  }
  if (ver == TBLB_VERSION_V1) {
    return loadTablesBlobV1(blobPtr, blobLen, outTermMap);
  } }
  return 0;
}

function decodeLextRecords(blob: String, startPos: i32, endPos: i32, lex: DslLexer): i32 {
  let b = blob.data as u8*;
  if (startPos + 4 > endPos) return 0;
  let count = readLeU32(b, startPos);
  let pos = startPos + 4;
  for (let i = 0; i < count; i++) {
    if (pos + 4 > endPos) break;
    unsafe { let kind = b[pos] as i32;
    let sLen = b[pos + 1] as i32;
    let tokId = (b[pos + 2] as i32) | ((b[pos + 3] as i32) << 8);
    pos += 4;
    if (pos + sLen > endPos) break;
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
      if (pos + 4 + sLen <= endPos) {
        let langMask = readLeU32(b, pos);
        lex.addKeywordLangView(blob.slice((pos + 4) as isize, (pos + 4 + sLen) as isize), tokId, langMask);
        pos += 4;
      }
    } else if (kind == 10) {
      lex.setSingleQuoteIdent(tokId);
    } else if (kind == 11) {
      lex.addContextualKeywordView(blob.slice(pos as isize, (pos + sLen) as isize), tokId);
    } else if (kind == 12) {
      if (pos + 4 <= endPos) {
        let dfaLen = readLeU32(b, pos);
        pos += 4;
        if (dfaLen > 0 && pos + dfaLen <= endPos) {
          let dfaPtr = decodeLextDfa((b as usize) + (pos as usize), dfaLen, 0 as i32*);
          if (dfaPtr != 0) {
            lex.addCompiledRegexDfa(dfaPtr, tokId);
          }
          pos += dfaLen;
        }
      }
    } else if (kind == 13) {
      lex.setEnableModalTemplates(tokId != 0);
    }
    pos += sLen; }
  }
  return count;
}

@alloc(ManualScratch)
export function glrLoadTablesBlobLexer(blob: String, lex: DslLexer): i32 {
  let blobPtr = blob.data as usize;
  let blobLen = blob.len as i32;
  if (blobLen < 12) return 0;
  unsafe { let b = blobPtr as u8*;
  if (readLeU32(b, 0) != TBLB_MAGIC) return 0;
  let ver = readLeU32(b, 4);
  if (ver == TBLB_VERSION_V2) {
    let mk = scratchMark();
    let offOut = scratchAlloc(4) as i32*;
    let lenOut = scratchAlloc(4) as i32*;
    let ok = glrFindSection(blobPtr, blobLen, TBLB_TAG_LEXT, offOut, lenOut);
    let sOff = offOut[0];
    let sLen = lenOut[0];
    scratchReset(mk);
    if (!ok || sLen < 4) return 0;
    return decodeLextRecords(blob, sOff, sOff + sLen, lex);
  }
  if (ver != TBLB_VERSION_V1 || blobLen < 36) return 0;

  let numStates = readLeU32(b, 8);
  let numTerms = readLeU32(b, 12);
  let numProds = readLeU32(b, 20);
  let conflictLen = readLeU32(b, 24);
  let actNz = readLeU32(b, 28);
  let gotoNz = readLeU32(b, 32);

  let coreEnd =
    (9 + (numStates + 1) + actNz * 2 + (numStates + 1) + gotoNz * 2 + numProds * 3 + conflictLen + numTerms) * 4;
  if (coreEnd + 8 > blobLen) return 0;
  if (readLeU32(b, coreEnd) != TBLB_TAG_LEXT) return 0;
  return decodeLextRecords(blob, coreEnd + 4, blobLen, lex); }
}

function decodePrecPayload(b: u8*, startPos: i32, endPos: i32): usize {
  if (startPos + 4 > endPos) return 0;
  let precCount = readLeU32(b, startPos);
  let pos = startPos + 4;
  if (precCount <= 0 || pos + precCount * 16 > endPos) return 0;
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

@alloc(ManualScratch)
export function glrLoadTablesBlobPrec(blob: String): usize {
  let blobPtr = blob.data as usize;
  let blobLen = blob.len as i32;
  if (blobLen < 12) return 0;
  unsafe { let b = blobPtr as u8*;
  if (readLeU32(b, 0) != TBLB_MAGIC) return 0;
  let ver = readLeU32(b, 4);
  if (ver == TBLB_VERSION_V2) {
    let mk = scratchMark();
    let offOut = scratchAlloc(4) as i32*;
    let lenOut = scratchAlloc(4) as i32*;
    let ok = glrFindSection(blobPtr, blobLen, TBLB_TAG_PREC, offOut, lenOut);
    let sOff = offOut[0];
    let sLen = lenOut[0];
    scratchReset(mk);
    if (!ok || sLen < 4) return 0;
    return decodePrecPayload(b, sOff, sOff + sLen);
  }
  if (ver != TBLB_VERSION_V1 || blobLen < 36) return 0;

  let numStates = readLeU32(b, 8);
  let numTerms = readLeU32(b, 12);
  let numProds = readLeU32(b, 20);
  let conflictLen = readLeU32(b, 24);
  let actNz = readLeU32(b, 28);
  let gotoNz = readLeU32(b, 32);

  let pos =
    (9 + (numStates + 1) + actNz * 2 + (numStates + 1) + gotoNz * 2 + numProds * 3 + conflictLen + numTerms) * 4;
  if (pos + 8 <= blobLen && readLeU32(b, pos) == TBLB_TAG_LEXT) {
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
  if (pos + 8 > blobLen || readLeU32(b, pos) != TBLB_TAG_PREC) return 0;
  return decodePrecPayload(b, pos + 4, blobLen); }
}

// Reads TBLB v2 FLDS section: returns pointer to `GlrFieldEntry[count]`, entry `i` is fieldId `i + 1`.
@alloc(ManualScratch)
export function glrLoadTablesBlobFields(blob: String, outCount: i32*): usize {
  unsafe { if ((outCount as usize) != 0) outCount[0] = 0; }
  let blobPtr = blob.data as usize;
  let blobLen = blob.len as i32;
  let mk = scratchMark();
  unsafe { let offOut = scratchAlloc(4) as i32*;
  let lenOut = scratchAlloc(4) as i32*;
  let ok = glrFindSection(blobPtr, blobLen, TBLB_TAG_FLDS, offOut, lenOut);
  let sOff = offOut[0];
  let sLen = lenOut[0];
  scratchReset(mk);
  if (!ok || sLen < 4) return 0;
  let b = blobPtr as u8*;
  let count = readLeU32(b, sOff);
  if (count <= 0) return 0;
  let entries = alloc((count as usize) * (sizeof(GlrFieldEntry) as usize));
  let pos = sOff + 4;
  let end = sOff + sLen;
  for (let i = 0; i < count; i++) {
    if (pos + 2 > end) return 0;
    let fLen = readLeU16(b, pos);
    pos += 2;
    if (pos + fLen > end) return 0;
    let e = (entries + (i as usize) * (sizeof(GlrFieldEntry) as usize)) as GlrFieldEntry;
    e.ptr = blobPtr + (pos as usize);
    e.len = fLen;
    pos += fLen;
  }
  if ((outCount as usize) != 0) outCount[0] = count;
  return entries; }
}

// Reads TBLB v2 FLDS `(prodId, childIndex) -> fieldId` mapping tail.
// Returns null (0) cleanly on legacy v2 blobs that only carry field names.
@alloc(ManualScratch)
export function glrLoadTablesBlobFieldMap(blob: String, outCount: i32*): usize {
  unsafe { if ((outCount as usize) != 0) outCount[0] = 0; }
  let blobPtr = blob.data as usize;
  let blobLen = blob.len as i32;
  let mk = scratchMark();
  unsafe { let offOut = scratchAlloc(4) as i32*;
  let lenOut = scratchAlloc(4) as i32*;
  let ok = glrFindSection(blobPtr, blobLen, TBLB_TAG_FLDS, offOut, lenOut);
  let sOff = offOut[0];
  let sLen = lenOut[0];
  scratchReset(mk);
  if (!ok || sLen < 4) return 0;
  let b = blobPtr as u8*;
  let nameCount = readLeU32(b, sOff);
  if (nameCount < 0) return 0;
  let pos = sOff + 4;
  let end = sOff + sLen;
  for (let i = 0; i < nameCount; i++) {
    if (pos + 2 > end) return 0;
    let fLen = readLeU16(b, pos);
    pos += 2;
    if (pos + fLen > end) return 0;
    pos += fLen;
  }
  if (pos + 4 > end) return 0;
  let mapCount = readLeU32(b, pos);
  pos += 4;
  if (mapCount <= 0 || pos + mapCount * 8 > end) return 0;
  let entries = alloc((mapCount as usize) * (sizeof(GlrFieldMapEntry) as usize));
  for (let i = 0; i < mapCount; i++) {
    let e = (entries + (i as usize) * (sizeof(GlrFieldMapEntry) as usize)) as GlrFieldMapEntry;
    e.prodId = readLeU16(b, pos);
    e.childIndex = readLeU16(b, pos + 2);
    e.fieldId = readLeU16(b, pos + 4);
    pos += 8;
  }
  if ((outCount as usize) != 0) outCount[0] = mapCount;
  return entries; }
}

// Reads TBLB v2 SYMN section: returns pointer to `GlrSymNameEntry[count]`.
@alloc(ManualScratch)
export function glrLoadTablesBlobSymNames(blob: String, outCount: i32*): usize {
  unsafe { if ((outCount as usize) != 0) outCount[0] = 0; }
  let blobPtr = blob.data as usize;
  let blobLen = blob.len as i32;
  let mk = scratchMark();
  unsafe { let offOut = scratchAlloc(4) as i32*;
  let lenOut = scratchAlloc(4) as i32*;
  let ok = glrFindSection(blobPtr, blobLen, TBLB_TAG_SYMN, offOut, lenOut);
  let sOff = offOut[0];
  let sLen = lenOut[0];
  scratchReset(mk);
  if (!ok || sLen < 4) return 0;
  let b = blobPtr as u8*;
  let count = readLeU32(b, sOff);
  if (count <= 0) return 0;
  let entries = alloc((count as usize) * (sizeof(GlrSymNameEntry) as usize));
  let pos = sOff + 4;
  let end = sOff + sLen;
  for (let i = 0; i < count; i++) {
    if (pos + 4 > end) return 0;
    let cat = b[pos] as i32;
    let nLen = b[pos + 1] as i32;
    let tokId = readLeU16(b, pos + 2);
    pos += 4;
    if (pos + nLen > end) return 0;
    let e = (entries + (i as usize) * (sizeof(GlrSymNameEntry) as usize)) as GlrSymNameEntry;
    e.ptr = blobPtr + (pos as usize);
    e.len = nLen;
    e.category = cat;
    e.tokId = tokId;
    pos += nLen;
  }
  if ((outCount as usize) != 0) outCount[0] = count;
  return entries; }
}

// Reads TBLB v2 SEMT section: returns pointer to `GlrSemtEntry[count]`.
@alloc(ManualScratch)
export function glrLoadTablesBlobSemt(blob: String, outCount: i32*): usize {
  unsafe { if ((outCount as usize) != 0) outCount[0] = 0; }
  let blobPtr = blob.data as usize;
  let blobLen = blob.len as i32;
  let mk = scratchMark();
  unsafe { let offOut = scratchAlloc(4) as i32*;
  let lenOut = scratchAlloc(4) as i32*;
  let ok = glrFindSection(blobPtr, blobLen, TBLB_TAG_SEMT, offOut, lenOut);
  let sOff = offOut[0];
  let sLen = lenOut[0];
  scratchReset(mk);
  if (!ok || sLen < 4) return 0;
  let b = blobPtr as u8*;
  let count = readLeU32(b, sOff);
  if (count <= 0) return 0;
  let pos = sOff + 4;
  let end = sOff + sLen;
  if (pos + count * 4 > end) return 0;
  let entries = alloc((count as usize) * (sizeof(GlrSemtEntry) as usize));
  for (let i = 0; i < count; i++) {
    let e = (entries + (i as usize) * (sizeof(GlrSemtEntry) as usize)) as GlrSemtEntry;
    e.tokId = readLeU16(b, pos);
    e.semKind = b[pos + 2] as i32;
    e.flags = b[pos + 3] as i32;
    pos += 4;
  }
  if ((outCount as usize) != 0) outCount[0] = count;
  return entries; }
}

// Reads TBLB v2 RECV section: returns pointer to `GlrRecvTable`.
@alloc(ManualScratch)
export function glrLoadTablesBlobRecv(blob: String): usize {
  let blobPtr = blob.data as usize;
  let blobLen = blob.len as i32;
  let mk = scratchMark();
  unsafe { let offOut = scratchAlloc(4) as i32*;
  let lenOut = scratchAlloc(4) as i32*;
  let ok = glrFindSection(blobPtr, blobLen, TBLB_TAG_RECV, offOut, lenOut);
  let sOff = offOut[0];
  let sLen = lenOut[0];
  scratchReset(mk);
  if (!ok || sLen < 36) return 0;
  let b = blobPtr as u8*;
  let pos = sOff;
  let end = sOff + sLen;
  let ver = readLeU32(b, pos); pos += 4;
  if (ver != 1) return 0;
  let rtPtr = alloc(sizeof(GlrRecvTable) as usize);
  let rt = rtPtr as GlrRecvTable;
  rt.costIdentInsert = readLeU32(b, pos); pos += 4;
  rt.costBaseInsert = readLeU32(b, pos); pos += 4;
  rt.costOpenerInsert = readLeU32(b, pos); pos += 4;
  rt.costBaseDelete = readLeU32(b, pos); pos += 4;
  rt.costSubstituteBase = readLeU32(b, pos); pos += 4;
  rt.penaltyNewlineCross = readLeU32(b, pos); pos += 4;
  rt.eofMaxCompletions = readLeU32(b, pos); pos += 4;
  let pairCount = readLeU32(b, pos); pos += 4;
  if (pairCount < 0 || pos + pairCount * 8 > end) return 0;
  rt.pairCount = pairCount;
  if (pairCount > 0) {
    let pairs = alloc((pairCount as usize) * (sizeof(GlrRecvPair) as usize));
    for (let i = 0; i < pairCount; i++) {
      let pe = (pairs + (i as usize) * (sizeof(GlrRecvPair) as usize)) as GlrRecvPair;
      pe.openTokId = readLeU16(b, pos);
      pe.closeTokId = readLeU16(b, pos + 2);
      pe.closeInsertCost = readLeU16(b, pos + 4);
      pe.bracketDeletePenalty = readLeU16(b, pos + 6);
      pos += 8;
    }
    rt.pairsPtr = pairs;
  } else {
    rt.pairsPtr = 0;
  }
  if (pos + 4 > end) return 0;
  let syncCount = readLeU32(b, pos); pos += 4;
  if (syncCount < 0 || pos + syncCount * 8 > end) return 0;
  rt.syncCount = syncCount;
  if (syncCount > 0) {
    let syncs = alloc((syncCount as usize) * (sizeof(GlrRecvSync) as usize));
    for (let i = 0; i < syncCount; i++) {
      let se = (syncs + (i as usize) * (sizeof(GlrRecvSync) as usize)) as GlrRecvSync;
      se.tokId = readLeU16(b, pos);
      se.insertCost = readLeU16(b, pos + 2);
      se.eofPriority = readLeU16(b, pos + 4);
      se.flags = readLeU16(b, pos + 6);
      pos += 8;
    }
    rt.syncsPtr = syncs;
  } else {
    rt.syncsPtr = 0;
  }
  return rtPtr; }
}

// Reads TBLB v2 LSPT section: returns pointer to `GlrLsptTable`.
@alloc(ManualScratch)
export function glrLoadTablesBlobLspt(blob: String): usize {
  let blobPtr = blob.data as usize;
  let blobLen = blob.len as i32;
  let mk = scratchMark();
  unsafe { let offOut = scratchAlloc(4) as i32*;
  let lenOut = scratchAlloc(4) as i32*;
  let ok = glrFindSection(blobPtr, blobLen, TBLB_TAG_LSPT, offOut, lenOut);
  let sOff = offOut[0];
  let sLen = lenOut[0];
  scratchReset(mk);
  if (!ok || sLen < 16) return 0;
  let b = blobPtr as u8*;
  let pos = sOff;
  let end = sOff + sLen;
  let ver = readLeU32(b, pos); pos += 4;
  if (ver != 1) return 0;
  let foldCount = readLeU32(b, pos); pos += 4;
  if (foldCount < 0 || pos + foldCount * 4 > end) return 0;
  let ltPtr = alloc(sizeof(GlrLsptTable) as usize);
  let lt = ltPtr as GlrLsptTable;
  lt.foldCount = foldCount;
  if (foldCount > 0) {
    let folds = alloc((foldCount as usize) * (sizeof(GlrLsptFoldRule) as usize));
    for (let i = 0; i < foldCount; i++) {
      let fe = (folds + (i as usize) * (sizeof(GlrLsptFoldRule) as usize)) as GlrLsptFoldRule;
      fe.cstKind = readLeU16(b, pos);
      fe.flags = readLeU16(b, pos + 2);
      pos += 4;
    }
    lt.foldsPtr = folds;
  } else {
    lt.foldsPtr = 0;
  }
  if (pos + 4 > end) return 0;
  let symCount = readLeU32(b, pos); pos += 4;
  if (symCount < 0 || pos + symCount * 8 > end) return 0;
  lt.symCount = symCount;
  if (symCount > 0) {
    let syms = alloc((symCount as usize) * (sizeof(GlrLsptSymRule) as usize));
    for (let i = 0; i < symCount; i++) {
      let se = (syms + (i as usize) * (sizeof(GlrLsptSymRule) as usize)) as GlrLsptSymRule;
      se.cstKind = readLeU16(b, pos);
      se.lspSymKind = readLeU16(b, pos + 2);
      se.nameFieldId = readLeU16(b, pos + 4);
      se.flags = readLeU16(b, pos + 6);
      pos += 8;
    }
    lt.symsPtr = syms;
  } else {
    lt.symsPtr = 0;
  }
  if (pos + 4 > end) return 0;
  let compKwCount = readLeU32(b, pos); pos += 4;
  if (compKwCount < 0) return 0;
  lt.compKwCount = compKwCount;
  if (compKwCount > 0) {
    let kws = alloc((compKwCount as usize) * (sizeof(GlrLsptCompKw) as usize));
    for (let i = 0; i < compKwCount; i++) {
      if (pos + 4 > end) return 0;
      let tokId = readLeU16(b, pos);
      let compKind = b[pos + 2] as i32;
      let nLen = b[pos + 3] as i32;
      pos += 4;
      if (pos + nLen > end) return 0;
      let ke = (kws + (i as usize) * (sizeof(GlrLsptCompKw) as usize)) as GlrLsptCompKw;
      ke.tokId = tokId;
      ke.compKind = compKind;
      ke.ptr = blobPtr + (pos as usize);
      ke.len = nLen;
      pos += nLen;
    }
    lt.compKwsPtr = kws;
  } else {
    lt.compKwsPtr = 0;
  }
  return ltPtr; }
}
