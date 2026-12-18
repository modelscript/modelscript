// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation SFNT / TrueType / OpenType / WOFF1 table parser.
// Runs identically on bare-metal x86-64 and WASM using caller-provided buffers.
import { inflateZlib } from "./inflate";
import { decompressBrotli, decompressBrotliWithDict } from "./brotli";

export const TTF_TAG_HEAD: i32 = 0x68656164; // 'head'
export const TTF_TAG_MAXP: i32 = 0x6D617870; // 'maxp'
export const TTF_TAG_HHEA: i32 = 0x68686561; // 'hhea'
export const TTF_TAG_HMTX: i32 = 0x686D7478; // 'hmtx'
export const TTF_TAG_VHEA: i32 = 0x76686561; // 'vhea'
export const TTF_TAG_VMTX: i32 = 0x766D7478; // 'vmtx'
export const TTF_TAG_CMAP: i32 = 0x636D6170; // 'cmap'
export const TTF_TAG_LOCA: i32 = 0x6C6F6361; // 'loca'
export const TTF_TAG_GLYF: i32 = 0x676C7966; // 'glyf'
export const TTF_TAG_KERN: i32 = 0x6B65726E; // 'kern'
export const TTF_TAG_GSUB: i32 = 0x47535542; // 'GSUB'
export const TTF_TAG_GPOS: i32 = 0x47504F53; // 'GPOS'
export const TTF_TAG_CFF:  i32 = 0x43464620; // 'CFF '
export const TTF_TAG_CFF2: i32 = 0x43464632; // 'CFF2'
export const TTF_TAG_COLR: i32 = 0x434F4C52; // 'COLR'
export const TTF_TAG_CPAL: i32 = 0x4350414C; // 'CPAL'
export const TTF_TAG_FVAR: i32 = 0x66766172; // 'fvar'
export const TTF_TAG_AVAR: i32 = 0x61766172; // 'avar'
export const TTF_TAG_GVAR: i32 = 0x67766172; // 'gvar'
export const TTF_TAG_HVAR: i32 = 0x48564152; // 'HVAR'
export const TTF_TAG_FPGM: i32 = 0x6670676D; // 'fpgm'
export const TTF_TAG_PREP: i32 = 0x70726570; // 'prep'
export const TTF_TAG_CVT:  i32 = 0x63767420; // 'cvt '
export const TTF_TAG_CBLC: i32 = 0x43424C43; // 'CBLC'
export const TTF_TAG_CBDT: i32 = 0x43424454; // 'CBDT'
export const TTF_TAG_SBIX: i32 = 0x73626978; // 'sbix'
export const TTF_TAG_SVG:  i32 = 0x53564720; // 'SVG '

export struct TtfFont {
  data: usize;
  len: i32;
  sfntOff: i32;
  numGlyphs: i32;
  unitsPerEm: i32;
  indexToLocFormat: i32;
  ascent: i32;
  descent: i32;
  lineGap: i32;
  numHMetrics: i32;
  cmapOff: i32;
  locaOff: i32;
  glyfOff: i32;
  hmtxOff: i32;
  kernOff: i32;
  gsubOff: i32;
  gposOff: i32;
  cffOff: i32;
  cff2Off: i32;
  colrOff: i32;
  cpalOff: i32;
  fvarOff: i32;
  avarOff: i32;
  gvarOff: i32;
  hvarOff: i32;
  fpgmOff: i32;
  prepOff: i32;
  cvtOff: i32;
  varNorm0: i32; // 2.14 normalized axis 0..3 (-16384..+16384)
  varNorm1: i32;
  varNorm2: i32;
  varNorm3: i32;
  isWoff: i32;
}

export function beU16(p: usize): i32 {
  return ((load<u8>(p) as i32) << 8) | (load<u8>(p + 1) as i32);
}

export function beI16(p: usize): i32 {
  let v: i32 = beU16(p);
  if ((v & 0x8000) != 0) return v - 65536;
  return v;
}

export function beU32(p: usize): i32 {
  return ((load<u8>(p) as i32) << 24)
    | ((load<u8>(p + 1) as i32) << 16)
    | ((load<u8>(p + 2) as i32) << 8)
    | (load<u8>(p + 3) as i32);
}

export function beI32(p: usize): i32 {
  return beU32(p);
}

export function ttfFindTable(fontPtr: usize, tag: i32): i32 {
  if (fontPtr == 0) return -1;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.data == 0 || f.sfntOff < 0) return -1;
  if (f.isWoff != 0) {
    if (f.len < 44) return -1;
    let numTables: i32 = beU16(f.data + 12);
    if (44 + numTables * 20 > f.len) return -1;
    for (let i: i32 = 0; i < numTables; i++) {
      let rec: usize = f.data + ((44 + i * 20) as usize);
      if (beU32(rec) == tag) {
        let off: i32 = beU32(rec + 4);
        let compLen: i32 = beU32(rec + 8);
        let origLen: i32 = beU32(rec + 12);
        if (compLen == origLen && off >= 0 && off < f.len) return off;
        return -1;
      }
    }
    return -1;
  }
  if (f.sfntOff + 12 > f.len) return -1;
  let sfnt: usize = f.data + (f.sfntOff as usize);
  let numTables: i32 = beU16(sfnt + 4);
  if (f.sfntOff + 12 + numTables * 16 > f.len) return -1;
  for (let i: i32 = 0; i < numTables; i++) {
    let rec: usize = sfnt + ((12 + i * 16) as usize);
    if (beU32(rec) == tag) {
      let off: i32 = beU32(rec + 8);
      if (off >= 0 && off < f.len) return off;
      return -1;
    }
  }
  return -1;
}

export function ttfFindTableLen(fontPtr: usize, tag: i32): i32 {
  if (fontPtr == 0) return -1;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.data == 0 || f.sfntOff < 0 || f.isWoff != 0) return -1;
  if (f.sfntOff + 12 > f.len) return -1;
  let sfnt: usize = f.data + (f.sfntOff as usize);
  let numTables: i32 = beU16(sfnt + 4);
  if (f.sfntOff + 12 + numTables * 16 > f.len) return -1;
  for (let i: i32 = 0; i < numTables; i++) {
    let rec: usize = sfnt + ((12 + i * 16) as usize);
    if (beU32(rec) == tag) return beU32(rec + 12);
  }
  return -1;
}

export function ttfInitCollection(fontPtr: usize, data: usize, len: i32, faceIdx: i32): i32 {
  if (fontPtr == 0 || data == 0 || len < 12 || faceIdx < 0) return -1;
  let sfntOff: i32 = 0;
  let isWoff: i32 = 0;
  let magic: i32 = beU32(data);
  if (magic == 0x74746366) { // 'ttcf' TrueType Collection
    let numFonts: i32 = beU32(data + 8);
    if (faceIdx >= numFonts || 12 + (faceIdx + 1) * 4 > len) return -1;
    sfntOff = beU32(data + ((12 + faceIdx * 4) as usize));
  } else if (magic == 0x774F4646) { // 'wOFF' WOFF1
    if (faceIdx != 0 || len < 44) return -1;
    isWoff = 1;
  } else if (faceIdx != 0) {
    return -1;
  }
  let f: TtfFont = (fontPtr as TtfFont);
  f.data = data;
  f.len = len;
  f.sfntOff = sfntOff;
  f.isWoff = isWoff;
  f.varNorm0 = 0;
  f.varNorm1 = 0;
  f.varNorm2 = 0;
  f.varNorm3 = 0;
  f.numGlyphs = 0;
  f.unitsPerEm = 1000;
  f.indexToLocFormat = 0;
  f.ascent = 0;
  f.descent = 0;
  f.lineGap = 0;
  f.numHMetrics = 0;

  let headOff: i32 = ttfFindTable(fontPtr, TTF_TAG_HEAD);
  let maxpOff: i32 = ttfFindTable(fontPtr, TTF_TAG_MAXP);
  let hheaOff: i32 = ttfFindTable(fontPtr, TTF_TAG_HHEA);
  f.cmapOff = ttfFindTable(fontPtr, TTF_TAG_CMAP);
  f.locaOff = ttfFindTable(fontPtr, TTF_TAG_LOCA);
  f.glyfOff = ttfFindTable(fontPtr, TTF_TAG_GLYF);
  f.hmtxOff = ttfFindTable(fontPtr, TTF_TAG_HMTX);
  f.kernOff = ttfFindTable(fontPtr, TTF_TAG_KERN);
  f.gsubOff = ttfFindTable(fontPtr, TTF_TAG_GSUB);
  f.gposOff = ttfFindTable(fontPtr, TTF_TAG_GPOS);
  f.cffOff  = ttfFindTable(fontPtr, TTF_TAG_CFF);
  f.cff2Off = ttfFindTable(fontPtr, TTF_TAG_CFF2);
  f.colrOff = ttfFindTable(fontPtr, TTF_TAG_COLR);
  f.cpalOff = ttfFindTable(fontPtr, TTF_TAG_CPAL);
  f.fvarOff = ttfFindTable(fontPtr, TTF_TAG_FVAR);
  f.avarOff = ttfFindTable(fontPtr, TTF_TAG_AVAR);
  f.gvarOff = ttfFindTable(fontPtr, TTF_TAG_GVAR);
  f.hvarOff = ttfFindTable(fontPtr, TTF_TAG_HVAR);
  f.fpgmOff = ttfFindTable(fontPtr, TTF_TAG_FPGM);
  f.prepOff = ttfFindTable(fontPtr, TTF_TAG_PREP);
  f.cvtOff  = ttfFindTable(fontPtr, TTF_TAG_CVT);

  if (headOff < 0 || f.cmapOff < 0) return -2;
  if (headOff + 54 <= len) {
    f.unitsPerEm = beU16(data + ((headOff + 18) as usize));
    if (f.unitsPerEm <= 0) f.unitsPerEm = 1000;
    f.indexToLocFormat = beI16(data + ((headOff + 50) as usize));
  }
  if (maxpOff >= 0 && maxpOff + 6 <= len) {
    f.numGlyphs = beU16(data + ((maxpOff + 4) as usize));
  }
  if (hheaOff >= 0 && hheaOff + 36 <= len) {
    f.ascent = beI16(data + ((hheaOff + 4) as usize));
    f.descent = beI16(data + ((hheaOff + 6) as usize));
    f.lineGap = beI16(data + ((hheaOff + 8) as usize));
    f.numHMetrics = beU16(data + ((hheaOff + 34) as usize));
  }
  return 0;
}

export function ttfInit(fontPtr: usize, data: usize, len: i32): i32 {
  return ttfInitCollection(fontPtr, data, len, 0);
}

function writeBeU16(p: usize, v: i32): void {
  store<u8>(p + 0, ((v >> 8) & 0xFF) as u8);
  store<u8>(p + 1, (v & 0xFF) as u8);
}

function writeBeU32(p: usize, v: i32): void {
  store<u8>(p + 0, ((v >> 24) & 0xFF) as u8);
  store<u8>(p + 1, ((v >> 16) & 0xFF) as u8);
  store<u8>(p + 2, ((v >> 8) & 0xFF) as u8);
  store<u8>(p + 3, (v & 0xFF) as u8);
}

// Decompress a zlib-compressed (or uncompressed) WOFF1 font into `outSfntBuf` and initialize `fontPtr`.
// `scratch8k` must be >= 8192 bytes.
export function ttfInitWoff(
  fontPtr: usize,
  woffData: usize,
  woffLen: i32,
  outSfntBuf: usize,
  outSfntCap: i32,
  scratch8k: usize
): i32 {
  if (fontPtr == 0 || woffData == 0 || woffLen < 44 || outSfntBuf == 0 || scratch8k == 0) return -1;
  if (beU32(woffData) != 0x774F4646) return ttfInit(fontPtr, woffData, woffLen);
  let flavor: i32 = beU32(woffData + 4);
  let numTables: i32 = beU16(woffData + 12);
  let dirEnd: i32 = 12 + numTables * 16;
  if (44 + numTables * 20 > woffLen || dirEnd > outSfntCap) return -2;

  writeBeU32(outSfntBuf + 0, flavor);
  writeBeU16(outSfntBuf + 4, numTables);
  writeBeU16(outSfntBuf + 6, 0);
  writeBeU16(outSfntBuf + 8, 0);
  writeBeU16(outSfntBuf + 10, 0);

  let outOff: i32 = dirEnd;
  for (let i: i32 = 0; i < numTables; i++) {
    let wRec: usize = woffData + ((44 + i * 20) as usize);
    let tag: i32 = beU32(wRec + 0);
    let tOff: i32 = beU32(wRec + 4);
    let compLen: i32 = beU32(wRec + 8);
    let origLen: i32 = beU32(wRec + 12);
    if (tOff < 0 || tOff + compLen > woffLen || outOff + origLen > outSfntCap) return -3;

    if (compLen == origLen) {
      for (let b: i32 = 0; b < origLen; b++) {
        store<u8>(outSfntBuf + ((outOff + b) as usize), load<u8>(woffData + ((tOff + b) as usize)));
      }
    } else {
      let dec: i32 = inflateZlib(woffData + (tOff as usize), compLen, outSfntBuf + (outOff as usize), origLen, scratch8k);
      if (dec != origLen) return -4;
    }

    let sRec: usize = outSfntBuf + ((12 + i * 16) as usize);
    writeBeU32(sRec + 0, tag);
    writeBeU32(sRec + 4, 0);
    writeBeU32(sRec + 8, outOff);
    writeBeU32(sRec + 12, origLen);
    let pad: i32 = (4 - (origLen & 3)) & 3;
    for (let p: i32 = 0; p < pad; p++) store<u8>(outSfntBuf + ((outOff + origLen + p) as usize), 0u8);
    outOff += origLen + pad;
  }
  return ttfInit(fontPtr, outSfntBuf, outOff);
}

function woff2KnownTag(idx: i32): i32 {
  if (idx == 0) return 0x636D6170; // cmap
  if (idx == 1) return 0x68656164; // head
  if (idx == 2) return 0x68686561; // hhea
  if (idx == 3) return 0x686D7478; // hmtx
  if (idx == 4) return 0x6D617870; // maxp
  if (idx == 5) return 0x6E616D65; // name
  if (idx == 6) return 0x4F532F32; // OS/2
  if (idx == 7) return 0x706F7374; // post
  if (idx == 8) return 0x63767420; // cvt
  if (idx == 9) return 0x6670676D; // fpgm
  if (idx == 10) return 0x676C7966; // glyf
  if (idx == 11) return 0x6C6F6361; // loca
  if (idx == 12) return 0x70726570; // prep
  if (idx == 13) return 0x43464620; // CFF
  if (idx == 14) return 0x564F5247; // VORG
  if (idx == 15) return 0x45424454; // EBDT
  if (idx == 16) return 0x45424C43; // EBLC
  if (idx == 17) return 0x47415350; // gasp
  if (idx == 18) return 0x68646D78; // hdmx
  if (idx == 19) return 0x6B65726E; // kern
  if (idx == 20) return 0x4C545348; // LTSH
  if (idx == 21) return 0x50434C54; // PCLT
  if (idx == 22) return 0x56444D58; // VDMX
  if (idx == 23) return 0x76686561; // vhea
  if (idx == 24) return 0x766D7478; // vmtx
  if (idx == 25) return 0x42415345; // BASE
  if (idx == 26) return 0x47444546; // GDEF
  if (idx == 27) return 0x47504F53; // GPOS
  if (idx == 28) return 0x47535542; // GSUB
  if (idx == 29) return 0x45425343; // EBSC
  if (idx == 30) return 0x4A535446; // JSTF
  if (idx == 31) return 0x4D415448; // MATH
  if (idx == 32) return 0x43424454; // CBDT
  if (idx == 33) return 0x43424C43; // CBLC
  if (idx == 34) return 0x434F4C52; // COLR
  if (idx == 35) return 0x4350414C; // CPAL
  if (idx == 36) return 0x53564720; // SVG
  if (idx == 37) return 0x73626978; // sbix
  if (idx == 38) return 0x61636E74; // acnt
  if (idx == 39) return 0x61766172; // avar
  if (idx == 40) return 0x62646174; // bdat
  if (idx == 41) return 0x626C6F63; // bloc
  if (idx == 42) return 0x62736C6E; // bsln
  if (idx == 43) return 0x63766172; // cvar
  if (idx == 44) return 0x66647363; // fdsc
  if (idx == 45) return 0x66656174; // feat
  if (idx == 46) return 0x666D7478; // fmtx
  if (idx == 47) return 0x66766172; // fvar
  if (idx == 48) return 0x67766172; // gvar
  if (idx == 49) return 0x68766172; // hvar
  if (idx == 50) return 0x6A757374; // just
  if (idx == 51) return 0x6C636172; // lcar
  if (idx == 52) return 0x6D6F7274; // mort
  if (idx == 53) return 0x6D6F7278; // morx
  if (idx == 54) return 0x6F706264; // opbd
  if (idx == 55) return 0x70726F70; // prop
  if (idx == 56) return 0x7472616B; // trak
  if (idx == 57) return 0x5A617066; // Zapf
  if (idx == 58) return 0x53696C66; // Silf
  if (idx == 59) return 0x476C6174; // Glat
  if (idx == 60) return 0x476C6F63; // Gloc
  if (idx == 61) return 0x46656174; // Feat
  if (idx == 62) return 0x53696C6C; // Sill
  return 0;
}

function woff2ReadBase128(data: usize, posPtr: usize): i32 {
  let pos: i32 = load<i32>(posPtr);
  let accum: i32 = 0;
  for (let i: i32 = 0; i < 5; i++) {
    let b: i32 = load<u8>(data + (pos as usize)) as i32;
    pos += 1;
    accum = (accum << 7) | (b & 0x7F);
    if ((b & 0x80) == 0) {
      store<i32>(posPtr, pos);
      return accum;
    }
  }
  store<i32>(posPtr, pos);
  return accum;
}

function woff2Read255U16(p: usize, posPtr: usize): i32 {
  let pos: i32 = load<i32>(posPtr);
  let code: i32 = load<u8>(p + (pos as usize)) as i32;
  pos += 1;
  let val: i32 = code;
  if (code == 253) {
    val = ((load<u8>(p + (pos as usize)) as i32) << 8) | (load<u8>(p + ((pos + 1) as usize)) as i32);
    pos += 2;
  } else if (code == 254) {
    val = 506 + (load<u8>(p + (pos as usize)) as i32);
    pos += 1;
  } else if (code == 255) {
    val = 253 + (load<u8>(p + (pos as usize)) as i32);
    pos += 1;
  }
  store<i32>(posPtr, pos);
  return val;
}

// Reconstruct standard SFNT `glyf` + `loca` from WOFF2 transformed `glyf` stream (Section 5.1).
// Returns bytes written to `outGlyf` (>= 0), and writes `loca` length to `outLocaLenPtr`.
function woff2ReconstructGlyfLoca(
  xglyf: usize,
  outGlyf: usize,
  outGlyfCap: i32,
  outLoca: usize,
  outLocaCap: i32,
  outLocaLenPtr: usize,
  scratch: usize
): i32 {
  let numGlyphs: i32 = beU16(xglyf + 4);
  let indexFormat: i32 = beU16(xglyf + 6);
  let nContSz: i32 = beU32(xglyf + 8);
  let nPtsSz: i32 = beU32(xglyf + 12);
  let flagSz: i32 = beU32(xglyf + 16);
  let glyphSz: i32 = beU32(xglyf + 20);
  let compSz: i32 = beU32(xglyf + 24);
  let bboxSz: i32 = beU32(xglyf + 28);

  let nContPtr: usize = xglyf + 36;
  let nPtsPtr: usize = nContPtr + (nContSz as usize);
  let flagPtr: usize = nPtsPtr + (nPtsSz as usize);
  let glyphPtr: usize = flagPtr + (flagSz as usize);
  let compPtr: usize = glyphPtr + (glyphSz as usize);
  let bboxPtr: usize = compPtr + (compSz as usize);
  let instrPtr: usize = bboxPtr + (bboxSz as usize);

  let nPtsPos: usize = scratch + 0;
  let flagPos: usize = scratch + 4;
  let glyphPos: usize = scratch + 8;
  let instrPos: usize = scratch + 12;
  let endPtsBuf: usize = scratch + 64;
  let ptsXBuf: usize = scratch + 1024;
  let ptsYBuf: usize = scratch + 3072;
  let onCBuf: usize = scratch + 5120;
  store<i32>(nPtsPos, 0);
  store<i32>(flagPos, 0);
  store<i32>(glyphPos, 0);
  store<i32>(instrPos, 0);

  let gOut: i32 = 0;
  for (let g: i32 = 0; g < numGlyphs; g++) {
    let locaOff: usize = outLoca + ((g * 2 if indexFormat == 0 else g * 4) as usize);
    if (indexFormat == 0) writeBeU16(locaOff, gOut >> 1);
    else writeBeU32(locaOff, gOut);

    let nCont: i32 = beI16(nContPtr + ((g * 2) as usize));
    if (nCont <= 0) continue;

    let totPts: i32 = 0;
    for (let c: i32 = 0; c < nCont && c < 256; c++) {
      let np: i32 = woff2Read255U16(nPtsPtr, nPtsPos);
      totPts += np;
      writeBeU16(endPtsBuf + ((c * 2) as usize), totPts - 1);
    }

    let curX: i32 = 0; let curY: i32 = 0;
    let xMin: i32 = 32767; let yMin: i32 = 32767;
    let xMax: i32 = -32768; let yMax: i32 = -32768;
    for (let p: i32 = 0; p < totPts && p < 1024; p++) {
      let fp: i32 = load<i32>(flagPos);
      let fl: i32 = load<u8>(flagPtr + (fp as usize)) as i32;
      store<i32>(flagPos, fp + 1);
      let onC: i32 = 1 if (fl & 0x80) == 0 else 0;
      let idx: i32 = fl & 0x7F;
      let dx: i32 = 0; let dy: i32 = 0;
      let gp: i32 = load<i32>(glyphPos);

      if (idx < 10) {
        let b0: i32 = load<u8>(glyphPtr + (gp as usize)) as i32; gp += 1;
        let mag: i32 = ((idx >> 1) << 8) + b0;
        dy = mag if (idx & 1) != 0 else -mag;
      } else if (idx < 20) {
        let b0: i32 = load<u8>(glyphPtr + (gp as usize)) as i32; gp += 1;
        let mag: i32 = (((idx - 10) >> 1) << 8) + b0;
        dx = mag if ((idx - 10) & 1) != 0 else -mag;
      } else if (idx < 84) {
        let b0: i32 = load<u8>(glyphPtr + (gp as usize)) as i32; gp += 1;
        let bidx: i32 = idx - 20;
        let xMag: i32 = 1 + (((bidx >> 4) & 3) << 4) + (b0 >> 4);
        let yMag: i32 = 1 + (((bidx >> 2) & 3) << 4) + (b0 & 15);
        dx = xMag if (bidx & 1) != 0 else -xMag;
        dy = yMag if (bidx & 2) != 0 else -yMag;
      } else if (idx < 120) {
        let b0: i32 = load<u8>(glyphPtr + (gp as usize)) as i32;
        let b1: i32 = load<u8>(glyphPtr + ((gp + 1) as usize)) as i32;
        gp += 2;
        let bidx: i32 = idx - 84;
        let xMag: i32 = 1 + ((bidx / 12) << 8) + b0;
        let yMag: i32 = 1 + (((bidx % 12) >> 2) << 8) + b1;
        dx = xMag if (bidx & 1) != 0 else -xMag;
        dy = yMag if (bidx & 2) != 0 else -yMag;
      } else if (idx < 124) {
        let b0: i32 = load<u8>(glyphPtr + (gp as usize)) as i32;
        let b1: i32 = load<u8>(glyphPtr + ((gp + 1) as usize)) as i32;
        let b2: i32 = load<u8>(glyphPtr + ((gp + 2) as usize)) as i32;
        gp += 3;
        let xMag: i32 = (b0 << 4) | (b1 >> 4);
        let yMag: i32 = ((b1 & 15) << 8) | b2;
        dx = xMag if (idx & 1) != 0 else -xMag;
        dy = yMag if (idx & 2) != 0 else -yMag;
      } else {
        let xMag: i32 = ((load<u8>(glyphPtr + (gp as usize)) as i32) << 8) | (load<u8>(glyphPtr + ((gp + 1) as usize)) as i32);
        let yMag: i32 = ((load<u8>(glyphPtr + ((gp + 2) as usize)) as i32) << 8) | (load<u8>(glyphPtr + ((gp + 3) as usize)) as i32);
        gp += 4;
        dx = xMag if (idx & 1) != 0 else -xMag;
        dy = yMag if (idx & 2) != 0 else -yMag;
      }
      store<i32>(glyphPos, gp);
      curX += dx; curY += dy;
      if (curX < xMin) xMin = curX; if (curX > xMax) xMax = curX;
      if (curY < yMin) yMin = curY; if (curY > yMax) yMax = curY;
      store<i32>(ptsXBuf + ((p * 4) as usize), dx);
      store<i32>(ptsYBuf + ((p * 4) as usize), dy);
      store<u8>(onCBuf + (p as usize), onC as u8);
    }

    let instrLen: i32 = woff2Read255U16(glyphPtr, glyphPos);
    let recNeed: i32 = 10 + nCont * 2 + 2 + instrLen + totPts * 5 + 4;
    if (gOut + recNeed > outGlyfCap) return -1;

    let dst: usize = outGlyf + (gOut as usize);
    writeBeU16(dst + 0, nCont);
    writeBeU16(dst + 2, xMin); writeBeU16(dst + 4, yMin);
    writeBeU16(dst + 6, xMax); writeBeU16(dst + 8, yMax);
    let w: i32 = 10;
    for (let c: i32 = 0; c < nCont; c++) {
      writeBeU16(dst + (w as usize), beU16(endPtsBuf + ((c * 2) as usize)));
      w += 2;
    }
    writeBeU16(dst + (w as usize), instrLen); w += 2;
    let ip: i32 = load<i32>(instrPos);
    for (let i: i32 = 0; i < instrLen; i++) {
      store<u8>(dst + ((w + i) as usize), load<u8>(instrPtr + ((ip + i) as usize)));
    }
    store<i32>(instrPos, ip + instrLen);
    w += instrLen;
    for (let p: i32 = 0; p < totPts; p++) {
      store<u8>(dst + ((w + p) as usize), load<u8>(onCBuf + (p as usize)));
    }
    w += totPts;
    for (let p: i32 = 0; p < totPts; p++) {
      writeBeU16(dst + (w as usize), load<i32>(ptsXBuf + ((p * 4) as usize)));
      w += 2;
    }
    for (let p: i32 = 0; p < totPts; p++) {
      writeBeU16(dst + (w as usize), load<i32>(ptsYBuf + ((p * 4) as usize)));
      w += 2;
    }
    if ((w & 1) != 0) { store<u8>(dst + (w as usize), 0u8); w += 1; }
    gOut += w;
  }
  let endLocaOff: usize = outLoca + ((numGlyphs * 2 if indexFormat == 0 else numGlyphs * 4) as usize);
  if (indexFormat == 0) writeBeU16(endLocaOff, gOut >> 1);
  else writeBeU32(endLocaOff, gOut);
  store<i32>(outLocaLenPtr, (numGlyphs + 1) * (2 if indexFormat == 0 else 4));
  return gOut;
}

// Decompress a Brotli-compressed WOFF2 font into `outSfntBuf` and initialize `fontPtr`.
// `tmpDecompBuf` holds the decompressed table stream; `scratch128k` needs >= 131072 bytes.
export function ttfInitWoff2(
  fontPtr: usize,
  woff2Data: usize,
  woff2Len: i32,
  outSfntBuf: usize,
  outSfntCap: i32,
  tmpDecompBuf: usize,
  tmpDecompCap: i32,
  scratch128k: usize
): i32 {
  if (fontPtr == 0 || woff2Data == 0 || woff2Len < 48 || outSfntBuf == 0 || tmpDecompBuf == 0 || scratch128k == 0) return -1;
  if (beU32(woff2Data) != 0x774F4632) return ttfInit(fontPtr, woff2Data, woff2Len); // 'wOF2'
  let flavor: i32 = beU32(woff2Data + 4);
  let numTables: i32 = beU16(woff2Data + 12);
  let totalCompSize: i32 = beU32(woff2Data + 20);
  if (numTables <= 0 || numTables > 64) return -2;

  let dirEnd: i32 = 12 + numTables * 16;
  if (dirEnd > outSfntCap) return -2;
  writeBeU32(outSfntBuf + 0, flavor);
  writeBeU16(outSfntBuf + 4, numTables);
  writeBeU16(outSfntBuf + 6, 0);
  writeBeU16(outSfntBuf + 8, 0);
  writeBeU16(outSfntBuf + 10, 0);

  let posPtr: usize = scratch128k;
  store<i32>(posPtr, 48);
  let metaTbls: usize = scratch128k + 16; // numTables * 16 bytes (tag, flags, origLen, compLen)
  let expectedDecomp: i32 = 0;
  for (let i: i32 = 0; i < numTables; i++) {
    let p: i32 = load<i32>(posPtr);
    if (p >= woff2Len) return -3;
    let flags: i32 = load<u8>(woff2Data + (p as usize)) as i32;
    store<i32>(posPtr, p + 1);
    let tagIdx: i32 = flags & 0x3F;
    let tag: i32 = 0;
    if (tagIdx == 63) {
      let tp: i32 = load<i32>(posPtr);
      tag = beU32(woff2Data + (tp as usize));
      store<i32>(posPtr, tp + 4);
    } else {
      tag = woff2KnownTag(tagIdx);
    }
    let origLen: i32 = woff2ReadBase128(woff2Data, posPtr);
    let xformVer: i32 = (flags >> 6) & 3;
    let streamLen: i32 = origLen;
    if (((tag == TTF_TAG_GLYF || tag == TTF_TAG_LOCA) && xformVer == 0) || (tag == TTF_TAG_HMTX && xformVer == 1)) {
      streamLen = woff2ReadBase128(woff2Data, posPtr);
    }
    let m: usize = metaTbls + ((i * 16) as usize);
    store<i32>(m + 0, tag);
    store<i32>(m + 4, xformVer);
    store<i32>(m + 8, origLen);
    store<i32>(m + 12, streamLen);
    expectedDecomp += streamLen;
  }

  let compOff: i32 = load<i32>(posPtr);
  if (compOff + totalCompSize > woff2Len || expectedDecomp > tmpDecompCap) return -4;
  let decLen: i32 = decompressBrotli(
    woff2Data + (compOff as usize),
    totalCompSize,
    tmpDecompBuf,
    tmpDecompCap,
    scratch128k + 2048
  );
  if (decLen < expectedDecomp) return -5;

  let srcOff: i32 = 0;
  let outOff: i32 = dirEnd;
  let xglyfSrc: usize = 0;
  let glyfRecIdx: i32 = -1;
  let locaRecIdx: i32 = -1;
  let xhmtxSrc: usize = 0;
  let hmtxRecIdx: i32 = -1;
  let headOff: i32 = -1;
  let maxpOff: i32 = -1;
  let hheaOff: i32 = -1;
  for (let i: i32 = 0; i < numTables; i++) {
    let m: usize = metaTbls + ((i * 16) as usize);
    let tag: i32 = load<i32>(m + 0);
    let xver: i32 = load<i32>(m + 4);
    let origLen: i32 = load<i32>(m + 8);
    let streamLen: i32 = load<i32>(m + 12);
    if (tag == TTF_TAG_GLYF && xver == 0) {
      xglyfSrc = tmpDecompBuf + (srcOff as usize);
      glyfRecIdx = i;
      srcOff += streamLen;
      continue;
    }
    if (tag == TTF_TAG_LOCA && xver == 0) {
      locaRecIdx = i;
      srcOff += streamLen;
      continue;
    }
    if (tag == TTF_TAG_HMTX && xver == 1) {
      xhmtxSrc = tmpDecompBuf + (srcOff as usize);
      hmtxRecIdx = i;
      srcOff += streamLen;
      continue;
    }
    if (tag == TTF_TAG_HEAD) headOff = outOff;
    else if (tag == TTF_TAG_MAXP) maxpOff = outOff;
    else if (tag == TTF_TAG_HHEA) hheaOff = outOff;
    if (outOff + streamLen > outSfntCap) return -6;
    for (let b: i32 = 0; b < streamLen; b++) {
      store<u8>(outSfntBuf + ((outOff + b) as usize), load<u8>(tmpDecompBuf + ((srcOff + b) as usize)));
    }
    let sRec: usize = outSfntBuf + ((12 + i * 16) as usize);
    writeBeU32(sRec + 0, tag);
    writeBeU32(sRec + 4, 0);
    writeBeU32(sRec + 8, outOff);
    writeBeU32(sRec + 12, origLen);
    let pad: i32 = (4 - (streamLen & 3)) & 3;
    for (let p: i32 = 0; p < pad; p++) store<u8>(outSfntBuf + ((outOff + streamLen + p) as usize), 0u8);
    srcOff += streamLen;
    outOff += streamLen + pad;
  }
  if (xglyfSrc != 0 && glyfRecIdx >= 0) {
    let locaLenPtr: usize = scratch128k + 128;
    let glyfOff: i32 = outOff;
    let gWritten: i32 = woff2ReconstructGlyfLoca(
      xglyfSrc,
      outSfntBuf + (glyfOff as usize),
      outSfntCap - glyfOff,
      outSfntBuf + ((glyfOff + ((outSfntCap - glyfOff) >> 1)) as usize),
      (outSfntCap - glyfOff) >> 1,
      locaLenPtr,
      scratch128k + 1024
    );
    if (gWritten < 0) return -7;
    let gPad: i32 = (4 - (gWritten & 3)) & 3;
    for (let p: i32 = 0; p < gPad; p++) store<u8>(outSfntBuf + ((glyfOff + gWritten + p) as usize), 0u8);
    let gRec: usize = outSfntBuf + ((12 + glyfRecIdx * 16) as usize);
    writeBeU32(gRec + 0, TTF_TAG_GLYF);
    writeBeU32(gRec + 4, 0);
    writeBeU32(gRec + 8, glyfOff);
    writeBeU32(gRec + 12, gWritten);
    outOff = glyfOff + gWritten + gPad;

    let locaLen: i32 = load<i32>(locaLenPtr);
    let tmpLoca: usize = outSfntBuf + ((glyfOff + ((outSfntCap - glyfOff) >> 1)) as usize);
    if (locaRecIdx >= 0 && outOff + locaLen <= outSfntCap) {
      for (let b: i32 = 0; b < locaLen; b++) {
        store<u8>(outSfntBuf + ((outOff + b) as usize), load<u8>(tmpLoca + (b as usize)));
      }
      let lRec: usize = outSfntBuf + ((12 + locaRecIdx * 16) as usize);
      writeBeU32(lRec + 0, TTF_TAG_LOCA);
      writeBeU32(lRec + 4, 0);
      writeBeU32(lRec + 8, outOff);
      writeBeU32(lRec + 12, locaLen);
      let lPad: i32 = (4 - (locaLen & 3)) & 3;
      outOff += locaLen + lPad;
    }
  }
  if (xhmtxSrc != 0 && hmtxRecIdx >= 0 && maxpOff >= 0 && hheaOff >= 0) {
    // WOFF2 Section 5.2 Transformed hmtx reconstruction
    let numG: i32 = beU16(outSfntBuf + ((maxpOff + 4) as usize));
    let numHM: i32 = beU16(outSfntBuf + ((hheaOff + 34) as usize));
    let idxFmt: i32 = beI16(outSfntBuf + ((headOff + 50) as usize)) if (headOff >= 0) else 0;
    let glyfBase: usize = (outSfntBuf + (beU32(outSfntBuf + ((12 + glyfRecIdx * 16 + 8) as usize)) as usize)) if (glyfRecIdx >= 0) else 0;
    let locaBase: usize = (outSfntBuf + (beU32(outSfntBuf + ((12 + locaRecIdx * 16 + 8) as usize)) as usize)) if (locaRecIdx >= 0) else 0;
    let hmtxFlags: i32 = load<u8>(xhmtxSrc) as i32;
    let hasPropLsb: bool = (hmtxFlags & 1) == 0;
    let hasMonoLsb: bool = (hmtxFlags & 2) == 0;
    let advPtr: usize = xhmtxSrc + 1;
    let propLsbPtr: usize = advPtr + ((numHM * 2) as usize);
    let monoLsbPtr: usize = propLsbPtr + (((numHM * 2) as usize) if hasPropLsb else 0);
    let hmtxNeed: i32 = numHM * 4 + ((numG - numHM) * 2 if numG > numHM else 0);
    if (outOff + hmtxNeed <= outSfntCap) {
      let dstH: usize = outSfntBuf + (outOff as usize);
      for (let g: i32 = 0; g < numG; g++) {
        let lsbVal: i32 = 0;
        if (g < numHM && hasPropLsb) {
          lsbVal = beI16(propLsbPtr + ((g * 2) as usize));
        } else if (g >= numHM && hasMonoLsb) {
          lsbVal = beI16(monoLsbPtr + (((g - numHM) * 2) as usize));
        } else if (glyfBase != 0 && locaBase != 0) {
          let g0: i32 = beU32(locaBase + ((g * 4) as usize)) if (idxFmt != 0) else (beU16(locaBase + ((g * 2) as usize)) * 2);
          let g1: i32 = beU32(locaBase + (((g + 1) * 4) as usize)) if (idxFmt != 0) else (beU16(locaBase + (((g + 1) * 2) as usize)) * 2);
          if (g1 > g0) lsbVal = beI16(glyfBase + ((g0 + 2) as usize));
        }
        if (g < numHM) {
          let advVal: i32 = beU16(advPtr + ((g * 2) as usize));
          writeBeU16(dstH + ((g * 4) as usize), advVal);
          writeBeU16(dstH + ((g * 4 + 2) as usize), lsbVal);
        } else {
          writeBeU16(dstH + ((numHM * 4 + (g - numHM) * 2) as usize), lsbVal);
        }
      }
      let hRec: usize = outSfntBuf + ((12 + hmtxRecIdx * 16) as usize);
      writeBeU32(hRec + 0, TTF_TAG_HMTX);
      writeBeU32(hRec + 4, 0);
      writeBeU32(hRec + 8, outOff);
      writeBeU32(hRec + 12, hmtxNeed);
      let hPad: i32 = (4 - (hmtxNeed & 3)) & 3;
      for (let p: i32 = 0; p < hPad; p++) store<u8>(outSfntBuf + ((outOff + hmtxNeed + p) as usize), 0u8);
      outOff += hmtxNeed + hPad;
    }
  }
  return ttfInit(fontPtr, outSfntBuf, outOff);
}

function cpalReadColor(cpal: usize, colorsOff: i32, palIdx: i32, outAlphaPtr: usize): i32 {
  if (palIdx == 0xFFFF) {
    store<i32>(outAlphaPtr, 255);
    return 0x00FFFFFF;
  }
  let cPtr: usize = cpal + ((colorsOff + palIdx * 4) as usize);
  let b: i32 = load<u8>(cPtr + 0) as i32;
  let g: i32 = load<u8>(cPtr + 1) as i32;
  let r: i32 = load<u8>(cPtr + 2) as i32;
  store<i32>(outAlphaPtr, load<u8>(cPtr + 3) as i32);
  return (r << 16) | (g << 8) | b;
}

function colrV1ReadColorStop(cpal: usize, colorsOff: i32, cl: usize, stopIdx: i32, stride: i32): i32 {
  let palIdx: i32 = beU16(cl + ((5 + stopIdx * stride) as usize));
  if (palIdx == 0xFFFF) return 0x00FFFFFF;
  let cPtr: usize = cpal + ((colorsOff + palIdx * 4) as usize);
  return ((load<u8>(cPtr + 2) as i32) << 16) | ((load<u8>(cPtr + 1) as i32) << 8) | (load<u8>(cPtr + 0) as i32);
}

function colrV1ReadColorStopArgb(
  fontPtr: usize,
  ivsPtr: usize,
  varIdxMapPtr: usize,
  cpal: usize,
  colorsOff: i32,
  cl: usize,
  stopIdx: i32,
  isVar: bool
): i32 {
  let stride: i32 = 10 if isVar else 6;
  let base: usize = cl + ((3 + stopIdx * stride) as usize);
  let palIdx: i32 = beU16(base + 2);
  let aF214: i32 = beI16(base + 4);
  if (isVar && ivsPtr != 0) {
    let vBase: i32 = beU32(base + 6);
    if (vBase != -1) aF214 += ttfEvalItemVariationStore(fontPtr, ivsPtr, varIdxMapPtr, vBase + 1);
  }
  let rgb: i32 = 0x00FFFFFF;
  let alpha: i32 = 255;
  if (palIdx != 0xFFFF) {
    let cPtr: usize = cpal + ((colorsOff + palIdx * 4) as usize);
    rgb = ((load<u8>(cPtr + 2) as i32) << 16) | ((load<u8>(cPtr + 1) as i32) << 8) | (load<u8>(cPtr + 0) as i32);
    alpha = load<u8>(cPtr + 3) as i32;
  }
  let tmpAlpha: i32 = (alpha * aF214) >> 14;
  if (tmpAlpha < 0) tmpAlpha = 0;
  if (tmpAlpha > 255) tmpAlpha = 255;
  return (tmpAlpha << 24) | (rgb & 0x00FFFFFF);
}

// Fast integer Bhaskara I sine for angle in F2DOT14 * 180 deg (16384 = pi rad). Returns 16.16 fixed-point.
function colrV1Sin16(angF214: i32): i32 {
  let a: i32 = angF214 & 32767;
  let neg: bool = false;
  if (a >= 16384) {
    a -= 16384;
    neg = true;
  }
  let p: i64 = (a as i64) * ((16384 - a) as i64);
  let num: i64 = (16i64) * p * (65536i64);
  let den: i64 = (5i64) * (16384i64) * (16384i64) - (4i64) * p;
  let res: i32 = ((num / den) if den > (0i64) else (0i64)) as i32;
  return -res if neg else res;
}

function colrV1Cos16(angF214: i32): i32 {
  return colrV1Sin16(angF214 + 8192);
}

function colrV1Mul16(a: i32, b: i32): i32 {
  return (((a as i64) * (b as i64)) >> 16) as i32;
}

function colrV1Delta(fontPtr: usize, ivsPtr: usize, varIdxMapPtr: usize, vBase: i32, offset: i32): i32 {
  if (ivsPtr == 0 || vBase == -1) return 0;
  return ttfEvalItemVariationStore(fontPtr, ivsPtr, varIdxMapPtr, vBase + offset);
}

function colrV1EmitPaint(
  fontPtr: usize,
  ivsPtr: usize,
  varIdxMapPtr: usize,
  colr: usize,
  cpal: usize,
  colorsOff: i32,
  layerListPtr: usize,
  paintOff: i32,
  curGid: i32,
  outLayers: usize,
  outRich: usize,
  outRichEx: usize,
  curIdx: i32,
  maxLayers: i32,
  depth: i32,
  mXX: i32,
  mYX: i32,
  mXY: i32,
  mYY: i32,
  mDX: i32,
  mDY: i32,
  compMode: i32
): i32 {
  if (depth > 16 || curIdx >= maxLayers || paintOff <= 0) return curIdx;
  let p: usize = colr + (paintOff as usize);
  let fmt: i32 = load<u8>(p) as i32;
  if (fmt == 1) {
    let nL: i32 = load<u8>(p + 1) as i32;
    let firstIdx: i32 = beU32(p + 2);
    if (layerListPtr != 0) {
      for (let i: i32 = 0; i < nL && curIdx < maxLayers; i++) {
        let childOff: i32 = beU32(layerListPtr + ((4 + (firstIdx + i) * 4) as usize));
        curIdx = colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, childOff, curGid, outLayers, outRich, outRichEx, curIdx, maxLayers, depth + 1, mXX, mYX, mXY, mYY, mDX, mDY, compMode);
      }
    }
    return curIdx;
  }
  if (fmt == 2 || fmt == 3) {
    let palIdx: i32 = beU16(p + 1);
    let aF214: i32 = beI16(p + 3);
    if (fmt == 3) aF214 += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, beU32(p + 5), 0);
    let cPtr: usize = cpal + ((colorsOff + palIdx * 4) as usize);
    let rgb: i32 = 0x00FFFFFF;
    let alpha: i32 = 255;
    if (palIdx != 0xFFFF) {
      rgb = ((load<u8>(cPtr + 2) as i32) << 16) | ((load<u8>(cPtr + 1) as i32) << 8) | (load<u8>(cPtr + 0) as i32);
      alpha = load<u8>(cPtr + 3) as i32;
    }
    let tmpAlpha: i32 = (alpha * aF214) >> 14;
    if (tmpAlpha < 0) tmpAlpha = 0;
    if (tmpAlpha > 255) tmpAlpha = 255;
    if (curGid >= 0 && curIdx < maxLayers) {
      if (outLayers != 0) {
        let dst: usize = outLayers + ((curIdx * 12) as usize);
        store<i32>(dst + 0, curGid); store<i32>(dst + 4, rgb); store<i32>(dst + 8, tmpAlpha);
      }
      if (outRich != 0) {
        let rDst: usize = outRich + ((curIdx * 40) as usize);
        store<i32>(rDst + 0, curGid); store<i32>(rDst + 4, 2);
        store<i32>(rDst + 32, rgb); store<i32>(rDst + 36, rgb);
      }
      if (outRichEx != 0) {
        let eDst: usize = outRichEx + ((curIdx * 136) as usize);
        store<i32>(eDst + 0, curGid); store<i32>(eDst + 4, 2);
        store<i32>(eDst + 32, compMode); store<i32>(eDst + 36, 0);
        store<i32>(eDst + 40, 1);
        store<i32>(eDst + 44, mXX); store<i32>(eDst + 48, mYX);
        store<i32>(eDst + 52, mXY); store<i32>(eDst + 56, mYY);
        store<i32>(eDst + 60, mDX); store<i32>(eDst + 64, mDY);
        store<i32>(eDst + 68, 0);
        store<i32>(eDst + 100, (tmpAlpha << 24) | (rgb & 0x00FFFFFF));
      }
      curIdx += 1;
    }
    return curIdx;
  }
  if (fmt == 4 || fmt == 5 || fmt == 6 || fmt == 7 || fmt == 8 || fmt == 9) {
    let isVar: bool = (fmt == 5 || fmt == 7 || fmt == 9);
    let baseFmt: i32 = 4 if (fmt == 5) else (6 if (fmt == 7) else (8 if (fmt == 9) else fmt));
    let clOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    let cl: usize = p + (clOff as usize);
    let extendMode: i32 = load<u8>(cl + 0) as i32;
    let nStops: i32 = beU16(cl + 1);
    let stride: i32 = 10 if isVar else 6;
    if (nStops > 0 && curGid >= 0 && curIdx < maxLayers) {
      let rgb0: i32 = colrV1ReadColorStop(cpal, colorsOff, cl, 0, stride);
      let rgb1: i32 = colrV1ReadColorStop(cpal, colorsOff, cl, nStops - 1, stride) if (nStops >= 2) else rgb0;
      if (outLayers != 0) {
        let dst: usize = outLayers + ((curIdx * 12) as usize);
        store<i32>(dst + 0, curGid); store<i32>(dst + 4, rgb0); store<i32>(dst + 8, 255);
      }
      let vBase: i32 = beU32(p + (12 if (baseFmt == 8) else 16)) if isVar else -1;
      let rawX0: i32 = beI16(p + 4) + (colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 0) if isVar else 0);
      let rawY0: i32 = beI16(p + 6) + (colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 1) if isVar else 0);
      let tx0: i32 = (((mXX as i64) * (rawX0 as i64) + (mXY as i64) * (rawY0 as i64) + (mDX as i64)) >> 16) as i32;
      let ty0: i32 = (((mYX as i64) * (rawX0 as i64) + (mYY as i64) * (rawY0 as i64) + (mDY as i64)) >> 16) as i32;
      let tx1: i32 = 0; let ty1: i32 = 0; let tr0: i32 = 0; let tr1: i32 = 0;
      if (baseFmt == 4) {
        let rawX1: i32 = beI16(p + 8) + (colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 2) if isVar else 0);
        let rawY1: i32 = beI16(p + 10) + (colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 3) if isVar else 0);
        tx1 = (((mXX as i64) * (rawX1 as i64) + (mXY as i64) * (rawY1 as i64) + (mDX as i64)) >> 16) as i32;
        ty1 = (((mYX as i64) * (rawX1 as i64) + (mYY as i64) * (rawY1 as i64) + (mDY as i64)) >> 16) as i32;
      } else if (baseFmt == 6) {
        let rawR0: i32 = beU16(p + 8) + (colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 2) if isVar else 0);
        let rawX1: i32 = beI16(p + 10) + (colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 3) if isVar else 0);
        let rawY1: i32 = beI16(p + 12) + (colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 4) if isVar else 0);
        let rawR1: i32 = beU16(p + 14) + (colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 5) if isVar else 0);
        tx1 = (((mXX as i64) * (rawX1 as i64) + (mXY as i64) * (rawY1 as i64) + (mDX as i64)) >> 16) as i32;
        ty1 = (((mYX as i64) * (rawX1 as i64) + (mYY as i64) * (rawY1 as i64) + (mDY as i64)) >> 16) as i32;
        let avgScale: i64 = (((-mXX if mXX < 0 else mXX) + (-mYY if mYY < 0 else mYY)) >> 1) as i64;
        tr0 = (((rawR0 as i64) * avgScale) >> 16) as i32;
        tr1 = (((rawR1 as i64) * avgScale) >> 16) as i32;
      } else {
        // PaintSweepGradient: x1 = startAngle (F2DOT14 * 180 deg), y1 = endAngle (F2DOT14 * 180 deg)
        tx1 = beI16(p + 8) + (colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 2) if isVar else 0);
        ty1 = beI16(p + 10) + (colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 3) if isVar else 0);
      }
      if (outRich != 0) {
        let rDst: usize = outRich + ((curIdx * 40) as usize);
        store<i32>(rDst + 0, curGid); store<i32>(rDst + 4, baseFmt);
        store<i32>(rDst + 8, tx0); store<i32>(rDst + 12, ty0);
        store<i32>(rDst + 16, tx1); store<i32>(rDst + 20, ty1);
        store<i32>(rDst + 24, tr0); store<i32>(rDst + 28, tr1);
        store<i32>(rDst + 32, rgb0); store<i32>(rDst + 36, rgb1);
      }
      if (outRichEx != 0) {
        let eDst: usize = outRichEx + ((curIdx * 136) as usize);
        let cnt: i32 = nStops if nStops < 8 else 8;
        store<i32>(eDst + 0, curGid); store<i32>(eDst + 4, baseFmt);
        store<i32>(eDst + 8, tx0); store<i32>(eDst + 12, ty0);
        store<i32>(eDst + 16, tx1); store<i32>(eDst + 20, ty1);
        store<i32>(eDst + 24, tr0); store<i32>(eDst + 28, tr1);
        store<i32>(eDst + 32, compMode); store<i32>(eDst + 36, extendMode);
        store<i32>(eDst + 40, cnt);
        store<i32>(eDst + 44, mXX); store<i32>(eDst + 48, mYX);
        store<i32>(eDst + 52, mXY); store<i32>(eDst + 56, mYY);
        store<i32>(eDst + 60, mDX); store<i32>(eDst + 64, mDY);
        for (let s: i32 = 0; s < cnt; s++) {
          let sBase: usize = cl + ((3 + s * stride) as usize);
          let sOff: i32 = beI16(sBase);
          if (isVar) sOff += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, beU32(sBase + 6), 0);
          let sArgb: i32 = colrV1ReadColorStopArgb(fontPtr, ivsPtr, varIdxMapPtr, cpal, colorsOff, cl, s, isVar);
          store<i32>(eDst + ((68 + s * 4) as usize), sOff);
          store<i32>(eDst + ((100 + s * 4) as usize), sArgb);
        }
      }
      curIdx += 1;
    }
    return curIdx;
  }
  if (fmt == 10) {
    let subOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    let gid: i32 = beU16(p + 4);
    return colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, paintOff + subOff, gid, outLayers, outRich, outRichEx, curIdx, maxLayers, depth + 1, mXX, mYX, mXY, mYY, mDX, mDY, compMode);
  }
  if (fmt == 12 || fmt == 13) {
    let subOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    let tOff: i32 = ((load<u8>(p + 4) as i32) << 16) | ((load<u8>(p + 5) as i32) << 8) | (load<u8>(p + 6) as i32);
    let tp: usize = p + (tOff as usize);
    let cxx: i32 = beI32(tp + 0); let cyx: i32 = beI32(tp + 4);
    let cxy: i32 = beI32(tp + 8); let cyy: i32 = beI32(tp + 12);
    let cdx: i32 = beI32(tp + 16); let cdy: i32 = beI32(tp + 20);
    if (fmt == 13) {
      let vBase: i32 = beU32(tp + 24);
      cxx += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 0) << 2;
      cyx += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 1) << 2;
      cxy += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 2) << 2;
      cyy += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 3) << 2;
      cdx += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 4) << 16;
      cdy += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 5) << 16;
    }
    let nXX: i32 = colrV1Mul16(mXX, cxx) + colrV1Mul16(mXY, cyx);
    let nYX: i32 = colrV1Mul16(mYX, cxx) + colrV1Mul16(mYY, cyx);
    let nXY: i32 = colrV1Mul16(mXX, cxy) + colrV1Mul16(mXY, cyy);
    let nYY: i32 = colrV1Mul16(mYX, cxy) + colrV1Mul16(mYY, cyy);
    let nDX: i32 = colrV1Mul16(mXX, cdx) + colrV1Mul16(mXY, cdy) + mDX;
    let nDY: i32 = colrV1Mul16(mYX, cdx) + colrV1Mul16(mYY, cdy) + mDY;
    return colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, paintOff + subOff, curGid, outLayers, outRich, outRichEx, curIdx, maxLayers, depth + 1, nXX, nYX, nXY, nYY, nDX, nDY, compMode);
  }
  if (fmt == 14 || fmt == 15) {
    let subOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    let dxRaw: i32 = beI16(p + 4);
    let dyRaw: i32 = beI16(p + 6);
    if (fmt == 15) {
      let vBase: i32 = beU32(p + 8);
      dxRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 0);
      dyRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 1);
    }
    let cdx: i32 = dxRaw << 16;
    let cdy: i32 = dyRaw << 16;
    let nDX: i32 = colrV1Mul16(mXX, cdx) + colrV1Mul16(mXY, cdy) + mDX;
    let nDY: i32 = colrV1Mul16(mYX, cdx) + colrV1Mul16(mYY, cdy) + mDY;
    return colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, paintOff + subOff, curGid, outLayers, outRich, outRichEx, curIdx, maxLayers, depth + 1, mXX, mYX, mXY, mYY, nDX, nDY, compMode);
  }
  if (fmt >= 16 && fmt <= 23) {
    let subOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    let isVar: bool = (fmt & 1) != 0;
    let sxRaw: i32 = beI16(p + 4);
    let syRaw: i32 = sxRaw if (fmt >= 20) else beI16(p + 6);
    let cxRaw: i32 = beI16(p + 8) if (fmt == 18 || fmt == 19) else (beI16(p + 6) if (fmt == 22 || fmt == 23) else 0);
    let cyRaw: i32 = beI16(p + 10) if (fmt == 18 || fmt == 19) else (beI16(p + 8) if (fmt == 22 || fmt == 23) else 0);
    if (isVar) {
      let vOff: i32 = 8 if (fmt == 17) else (12 if (fmt == 19) else (6 if (fmt == 21) else 10));
      let vBase: i32 = beU32(p + (vOff as usize));
      sxRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 0);
      if (fmt >= 20) {
        syRaw = sxRaw;
        if (fmt == 23) {
          cxRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 1);
          cyRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 2);
        }
      } else {
        syRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 1);
        if (fmt == 19) {
          cxRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 2);
          cyRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 3);
        }
      }
    }
    let sx: i32 = sxRaw << 2;
    let sy: i32 = syRaw << 2;
    let cx: i32 = cxRaw << 16;
    let cy: i32 = cyRaw << 16;
    let cdx: i32 = cx - colrV1Mul16(sx, cx);
    let cdy: i32 = cy - colrV1Mul16(sy, cy);
    let nXX: i32 = colrV1Mul16(mXX, sx); let nYX: i32 = colrV1Mul16(mYX, sx);
    let nXY: i32 = colrV1Mul16(mXY, sy); let nYY: i32 = colrV1Mul16(mYY, sy);
    let nDX: i32 = colrV1Mul16(mXX, cdx) + colrV1Mul16(mXY, cdy) + mDX;
    let nDY: i32 = colrV1Mul16(mYX, cdx) + colrV1Mul16(mYY, cdy) + mDY;
    return colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, paintOff + subOff, curGid, outLayers, outRich, outRichEx, curIdx, maxLayers, depth + 1, nXX, nYX, nXY, nYY, nDX, nDY, compMode);
  }
  if (fmt >= 24 && fmt <= 27) {
    let subOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    let isVar: bool = (fmt & 1) != 0;
    let ang: i32 = beI16(p + 4);
    let cxRaw: i32 = beI16(p + 6) if (fmt >= 26) else 0;
    let cyRaw: i32 = beI16(p + 8) if (fmt >= 26) else 0;
    if (isVar) {
      let vBase: i32 = beU32(p + ((10 if fmt == 27 else 6) as usize));
      ang += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 0);
      if (fmt == 27) {
        cxRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 1);
        cyRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 2);
      }
    }
    let cx: i32 = cxRaw << 16;
    let cy: i32 = cyRaw << 16;
    let c: i32 = colrV1Cos16(ang);
    let s: i32 = colrV1Sin16(ang);
    let cdx: i32 = cx - colrV1Mul16(c, cx) + colrV1Mul16(s, cy);
    let cdy: i32 = cy - colrV1Mul16(s, cx) - colrV1Mul16(c, cy);
    let nXX: i32 = colrV1Mul16(mXX, c) + colrV1Mul16(mXY, s);
    let nYX: i32 = colrV1Mul16(mYX, c) + colrV1Mul16(mYY, s);
    let nXY: i32 = colrV1Mul16(mXX, -s) + colrV1Mul16(mXY, c);
    let nYY: i32 = colrV1Mul16(mYX, -s) + colrV1Mul16(mYY, c);
    let nDX: i32 = colrV1Mul16(mXX, cdx) + colrV1Mul16(mXY, cdy) + mDX;
    let nDY: i32 = colrV1Mul16(mYX, cdx) + colrV1Mul16(mYY, cdy) + mDY;
    return colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, paintOff + subOff, curGid, outLayers, outRich, outRichEx, curIdx, maxLayers, depth + 1, nXX, nYX, nXY, nYY, nDX, nDY, compMode);
  }
  if (fmt >= 28 && fmt <= 31) {
    let subOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    let isVar: bool = (fmt & 1) != 0;
    let xSkew: i32 = beI16(p + 4);
    let ySkew: i32 = beI16(p + 6);
    let cxRaw: i32 = beI16(p + 8) if (fmt >= 30) else 0;
    let cyRaw: i32 = beI16(p + 10) if (fmt >= 30) else 0;
    if (isVar) {
      let vBase: i32 = beU32(p + ((12 if fmt == 31 else 8) as usize));
      xSkew += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 0);
      ySkew += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 1);
      if (fmt == 31) {
        cxRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 2);
        cyRaw += colrV1Delta(fontPtr, ivsPtr, varIdxMapPtr, vBase, 3);
      }
    }
    let cosX: i32 = colrV1Cos16(xSkew);
    let sinX: i32 = colrV1Sin16(xSkew);
    let cosY: i32 = colrV1Cos16(ySkew);
    let sinY: i32 = colrV1Sin16(ySkew);
    let cxy: i32 = (((-(sinX as i64)) << 16) / (cosX as i64)) as i32 if (cosX != 0) else 0;
    let cyx: i32 = (((sinY as i64) << 16) / (cosY as i64)) as i32 if (cosY != 0) else 0;
    let cx: i32 = cxRaw << 16;
    let cy: i32 = cyRaw << 16;
    let cdx: i32 = -colrV1Mul16(cxy, cy);
    let cdy: i32 = -colrV1Mul16(cyx, cx);
    let nXX: i32 = mXX + colrV1Mul16(mXY, cyx);
    let nYX: i32 = mYX + colrV1Mul16(mYY, cyx);
    let nXY: i32 = colrV1Mul16(mXX, cxy) + mXY;
    let nYY: i32 = colrV1Mul16(mYX, cxy) + mYY;
    let nDX: i32 = colrV1Mul16(mXX, cdx) + colrV1Mul16(mXY, cdy) + mDX;
    let nDY: i32 = colrV1Mul16(mYX, cdx) + colrV1Mul16(mYY, cdy) + mDY;
    return colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, paintOff + subOff, curGid, outLayers, outRich, outRichEx, curIdx, maxLayers, depth + 1, nXX, nYX, nXY, nYY, nDX, nDY, compMode);
  }
  if (fmt == 32) {
    let srcOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    let cMode: i32 = load<u8>(p + 4) as i32;
    let bdOff: i32 = ((load<u8>(p + 5) as i32) << 16) | ((load<u8>(p + 6) as i32) << 8) | (load<u8>(p + 7) as i32);
    curIdx = colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, paintOff + bdOff, curGid, outLayers, outRich, outRichEx, curIdx, maxLayers, depth + 1, mXX, mYX, mXY, mYY, mDX, mDY, compMode);
    curIdx = colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, paintOff + srcOff, curGid, outLayers, outRich, outRichEx, curIdx, maxLayers, depth + 1, mXX, mYX, mXY, mYY, mDX, mDY, cMode);
    return curIdx;
  }
  return curIdx;
}

function ttfLookupColrV1PaintOff(fontPtr: usize, glyphId: i32, outColr: usize, outCpal: usize, outColorsOff: usize, outLayerList: usize, outBglOff: usize): i32 {
  if (fontPtr == 0) return -1;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.colrOff < 0 || f.cpalOff < 0 || f.colrOff + 26 > f.len || f.cpalOff + 12 > f.len) return -1;
  let colr: usize = f.data + (f.colrOff as usize);
  if (beU16(colr) != 1) return -1;
  let cpal: usize = f.data + (f.cpalOff as usize);
  let colorsOff: i32 = beU32(cpal + 8);
  let baseGlyphListOff: i32 = beU32(colr + 14);
  let layerListOff: i32 = beU32(colr + 18);
  if (baseGlyphListOff <= 0) return -1;
  let bgl: usize = colr + (baseGlyphListOff as usize);
  let nBaseV1: i32 = beU32(bgl);
  let layerListPtr: usize = (colr + (layerListOff as usize)) if (layerListOff > 0) else 0;
  let lo1: i32 = 0; let hi1: i32 = nBaseV1 - 1;
  while (lo1 <= hi1) {
    let mid1: i32 = (lo1 + hi1) >> 1;
    let rec1: usize = bgl + ((4 + mid1 * 6) as usize);
    let bgid1: i32 = beU16(rec1);
    if (glyphId < bgid1) hi1 = mid1 - 1;
    else if (glyphId > bgid1) lo1 = mid1 + 1;
    else {
      let pOff: i32 = beU32(rec1 + 2);
      store<usize>(outColr, colr);
      store<usize>(outCpal, cpal);
      store<i32>(outColorsOff, colorsOff);
      store<usize>(outLayerList, layerListPtr);
      store<i32>(outBglOff, baseGlyphListOff + pOff);
      return 0;
    }
  }
  return -1;
}

// Lookup COLRv1 rich gradient/solid layers (40 bytes per layer: gid, fmt, x0, y0, x1, y1, r0, r1, rgb0, rgb1).
export function ttfGetColrV1Layers(fontPtr: usize, glyphId: i32, outRich: usize, maxLayers: i32): i32 {
  if (fontPtr == 0 || outRich == 0 || maxLayers <= 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.colrOff < 0 || f.cpalOff < 0 || f.colrOff + 26 > f.len || f.cpalOff + 12 > f.len) return 0;
  let colr: usize = f.data + (f.colrOff as usize);
  if (beU16(colr) != 1) return 0;
  let cpal: usize = f.data + (f.cpalOff as usize);
  let colorsOff: i32 = beU32(cpal + 8);
  let baseGlyphListOff: i32 = beU32(colr + 14);
  let layerListOff: i32 = beU32(colr + 18);
  if (baseGlyphListOff <= 0) return 0;
  let bgl: usize = colr + (baseGlyphListOff as usize);
  let nBaseV1: i32 = beU32(bgl);
  let layerListPtr: usize = (colr + (layerListOff as usize)) if (layerListOff > 0) else 0;
  let varIdxMapPtr: usize = 0;
  let ivsPtr: usize = 0;
  if (f.colrOff + 34 <= f.len) {
    let vimOff: i32 = beU32(colr + 26);
    let ivsOff: i32 = beU32(colr + 30);
    if (vimOff > 0 && f.colrOff + vimOff < f.len) varIdxMapPtr = colr + (vimOff as usize);
    if (ivsOff > 0 && f.colrOff + ivsOff + 8 <= f.len) ivsPtr = colr + (ivsOff as usize);
  }
  let lo1: i32 = 0; let hi1: i32 = nBaseV1 - 1;
  while (lo1 <= hi1) {
    let mid1: i32 = (lo1 + hi1) >> 1;
    let rec1: usize = bgl + ((4 + mid1 * 6) as usize);
    let bgid1: i32 = beU16(rec1);
    if (glyphId < bgid1) hi1 = mid1 - 1;
    else if (glyphId > bgid1) lo1 = mid1 + 1;
    else {
      let pOff: i32 = beU32(rec1 + 2);
      return colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, baseGlyphListOff + pOff, -1, 0, outRich, 0, 0, maxLayers, 0, 65536, 0, 0, 65536, 0, 0, 3);
    }
  }
  return 0;
}

// Extended COLRv1 layers (136 bytes per layer) with multi-stop gradients (up to 8 stops),
// PaintSweepGradient angles, composed 2x3 affine matrix, and PaintComposite mode.
export function ttfGetColrV1LayersEx(fontPtr: usize, glyphId: i32, outRichEx: usize, maxLayers: i32): i32 {
  if (fontPtr == 0 || outRichEx == 0 || maxLayers <= 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.colrOff < 0 || f.cpalOff < 0 || f.colrOff + 26 > f.len || f.cpalOff + 12 > f.len) return 0;
  let colr: usize = f.data + (f.colrOff as usize);
  if (beU16(colr) != 1) return 0;
  let cpal: usize = f.data + (f.cpalOff as usize);
  let colorsOff: i32 = beU32(cpal + 8);
  let baseGlyphListOff: i32 = beU32(colr + 14);
  let layerListOff: i32 = beU32(colr + 18);
  if (baseGlyphListOff <= 0) return 0;
  let bgl: usize = colr + (baseGlyphListOff as usize);
  let nBaseV1: i32 = beU32(bgl);
  let layerListPtr: usize = (colr + (layerListOff as usize)) if (layerListOff > 0) else 0;
  let varIdxMapPtr: usize = 0;
  let ivsPtr: usize = 0;
  if (f.colrOff + 34 <= f.len) {
    let vimOff: i32 = beU32(colr + 26);
    let ivsOff: i32 = beU32(colr + 30);
    if (vimOff > 0 && f.colrOff + vimOff < f.len) varIdxMapPtr = colr + (vimOff as usize);
    if (ivsOff > 0 && f.colrOff + ivsOff + 8 <= f.len) ivsPtr = colr + (ivsOff as usize);
  }
  let lo1: i32 = 0; let hi1: i32 = nBaseV1 - 1;
  while (lo1 <= hi1) {
    let mid1: i32 = (lo1 + hi1) >> 1;
    let rec1: usize = bgl + ((4 + mid1 * 6) as usize);
    let bgid1: i32 = beU16(rec1);
    if (glyphId < bgid1) hi1 = mid1 - 1;
    else if (glyphId > bgid1) lo1 = mid1 + 1;
    else {
      let pOff: i32 = beU32(rec1 + 2);
      return colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, baseGlyphListOff + pOff, -1, 0, 0, outRichEx, 0, maxLayers, 0, 65536, 0, 0, 65536, 0, 0, 3);
    }
  }
  return 0;
}

// Lookup COLR/CPAL (v0 or v1) color layers for `glyphId`.
// `outLayers` holds 12-byte records `{ layerGid: i32, rgb: i32, alpha: i32 }`.
// Returns number of color layers (0 if monochrome).
export function ttfGetColorLayers(fontPtr: usize, glyphId: i32, outLayers: usize, maxLayers: i32): i32 {
  if (fontPtr == 0 || outLayers == 0 || maxLayers <= 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.colrOff < 0 || f.cpalOff < 0 || f.colrOff + 14 > f.len || f.cpalOff + 12 > f.len) return 0;
  let colr: usize = f.data + (f.colrOff as usize);
  let cpal: usize = f.data + (f.cpalOff as usize);
  let ver: i32 = beU16(colr);
  let colorsOff: i32 = beU32(cpal + 8);
  if (ver == 1 && f.colrOff + 26 <= f.len) {
    let baseGlyphListOff: i32 = beU32(colr + 14);
    let layerListOff: i32 = beU32(colr + 18);
    if (baseGlyphListOff > 0) {
      let bgl: usize = colr + (baseGlyphListOff as usize);
      let nBaseV1: i32 = beU32(bgl);
      let layerListPtr: usize = (colr + (layerListOff as usize)) if (layerListOff > 0) else 0;
      let varIdxMapPtr: usize = 0;
      let ivsPtr: usize = 0;
      if (f.colrOff + 34 <= f.len) {
        let vimOff: i32 = beU32(colr + 26);
        let ivsOff: i32 = beU32(colr + 30);
        if (vimOff > 0 && f.colrOff + vimOff < f.len) varIdxMapPtr = colr + (vimOff as usize);
        if (ivsOff > 0 && f.colrOff + ivsOff + 8 <= f.len) ivsPtr = colr + (ivsOff as usize);
      }
      let lo1: i32 = 0;
      let hi1: i32 = nBaseV1 - 1;
      while (lo1 <= hi1) {
        let mid1: i32 = (lo1 + hi1) >> 1;
        let rec1: usize = bgl + ((4 + mid1 * 6) as usize);
        let bgid1: i32 = beU16(rec1);
        if (glyphId < bgid1) hi1 = mid1 - 1;
        else if (glyphId > bgid1) lo1 = mid1 + 1;
        else {
          let pOff: i32 = beU32(rec1 + 2);
          return colrV1EmitPaint(fontPtr, ivsPtr, varIdxMapPtr, colr, cpal, colorsOff, layerListPtr, baseGlyphListOff + pOff, -1, outLayers, 0, 0, 0, maxLayers, 0, 65536, 0, 0, 65536, 0, 0, 3);
        }
      }
    }
  }
  let nBase: i32 = beU16(colr + 2);
  let baseOff: i32 = beU32(colr + 4);
  let layerOff: i32 = beU32(colr + 8);

  let lo: i32 = 0;
  let hi: i32 = nBase - 1;
  while (lo <= hi) {
    let mid: i32 = (lo + hi) >> 1;
    let rec: usize = colr + ((baseOff + mid * 6) as usize);
    let bgid: i32 = beU16(rec);
    if (glyphId < bgid) hi = mid - 1;
    else if (glyphId > bgid) lo = mid + 1;
    else {
      let firstIdx: i32 = beU16(rec + 2);
      let nLayers: i32 = beU16(rec + 4);
      let outCnt: i32 = nLayers if nLayers < maxLayers else maxLayers;
      for (let i: i32 = 0; i < outCnt; i++) {
        let lRec: usize = colr + ((layerOff + (firstIdx + i) * 4) as usize);
        let lGid: i32 = beU16(lRec);
        let palIdx: i32 = beU16(lRec + 2);
        let rgb: i32 = 0x00FFFFFF;
        let alpha: i32 = 255;
        if (palIdx != 0xFFFF) {
          let cPtr: usize = cpal + ((colorsOff + palIdx * 4) as usize);
          let b: i32 = load<u8>(cPtr + 0) as i32;
          let g: i32 = load<u8>(cPtr + 1) as i32;
          let r: i32 = load<u8>(cPtr + 2) as i32;
          alpha = load<u8>(cPtr + 3) as i32;
          rgb = (r << 16) | (g << 8) | b;
        }
        let dst: usize = outLayers + ((i * 12) as usize);
        store<i32>(dst + 0, lGid);
        store<i32>(dst + 4, rgb);
        store<i32>(dst + 8, alpha);
      }
      return outCnt;
    }
  }
  return 0;
}

function cmapLookupFmt4(data: usize, subOff: i32, cp: i32): i32 {
  if (cp < 0 || cp > 0xFFFF) return 0;
  let sub: usize = data + (subOff as usize);
  let segCountX2: i32 = beU16(sub + 6);
  let segCount: i32 = segCountX2 >> 1;
  let endCodeBase: usize = sub + 14;
  let startCodeBase: usize = endCodeBase + (segCountX2 as usize) + 2;
  let idDeltaBase: usize = startCodeBase + (segCountX2 as usize);
  let idRangeBase: usize = idDeltaBase + (segCountX2 as usize);

  for (let i: i32 = 0; i < segCount; i++) {
    let endCode: i32 = beU16(endCodeBase + ((i * 2) as usize));
    if (cp <= endCode) {
      let startCode: i32 = beU16(startCodeBase + ((i * 2) as usize));
      if (cp < startCode) return 0;
      let idDelta: i32 = beI16(idDeltaBase + ((i * 2) as usize));
      let idRangeOff: i32 = beU16(idRangeBase + ((i * 2) as usize));
      if (idRangeOff == 0) {
        return (cp + idDelta) & 0xFFFF;
      }
      let glyphOffPtr: usize = idRangeBase + ((i * 2 + idRangeOff + (cp - startCode) * 2) as usize);
      let gid: i32 = beU16(glyphOffPtr);
      if (gid == 0) return 0;
      return (gid + idDelta) & 0xFFFF;
    }
  }
  return 0;
}

function cmapLookupFmt12(data: usize, subOff: i32, cp: i32): i32 {
  let sub: usize = data + (subOff as usize);
  let numGroups: i32 = beU32(sub + 12);
  let lo: i32 = 0;
  let hi: i32 = numGroups - 1;
  while (lo <= hi) {
    let mid: i32 = (lo + hi) >> 1;
    let grp: usize = sub + ((16 + mid * 12) as usize);
    let startChar: i32 = beU32(grp);
    let endChar: i32 = beU32(grp + 4);
    if (cp < startChar) {
      hi = mid - 1;
    } else if (cp > endChar) {
      lo = mid + 1;
    } else {
      let startGlyph: i32 = beU32(grp + 8);
      return startGlyph + (cp - startChar);
    }
  }
  return 0;
}

export function ttfGetGlyphIndex(fontPtr: usize, cp: i32): i32 {
  if (fontPtr == 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.cmapOff < 0) return 0;
  let cmap: usize = f.data + (f.cmapOff as usize);
  let numSub: i32 = beU16(cmap + 2);
  let bestOff: i32 = -1;
  let bestFmt: i32 = -1;
  let bestScore: i32 = -1;

  for (let i: i32 = 0; i < numSub; i++) {
    let rec: usize = cmap + ((4 + i * 8) as usize);
    let plat: i32 = beU16(rec);
    let enc: i32 = beU16(rec + 2);
    let subOff: i32 = f.cmapOff + beU32(rec + 4);
    if (subOff < 0 || subOff + 4 > f.len) continue;
    let fmt: i32 = beU16(f.data + (subOff as usize));
    if (fmt != 4 && fmt != 12) continue;
    let score: i32 = 0;
    if (plat == 3 && enc == 10 && fmt == 12) score = 100;
    else if (plat == 0 && fmt == 12) score = 90;
    else if (plat == 3 && enc == 1 && fmt == 4) score = 80;
    else if (plat == 0 && fmt == 4) score = 70;
    else score = 10;
    if (score > bestScore) {
      bestScore = score;
      bestOff = subOff;
      bestFmt = fmt;
    }
  }
  if (bestOff < 0) return 0;
  if (bestFmt == 12) return cmapLookupFmt12(f.data, bestOff, cp);
  return cmapLookupFmt4(f.data, bestOff, cp);
}

function getAxisNorm(f: TtfFont, idx: i32): i32 {
  if (idx == 0) return f.varNorm0;
  if (idx == 1) return f.varNorm1;
  if (idx == 2) return f.varNorm2;
  if (idx == 3) return f.varNorm3;
  return 0;
}

function hvarGetAdvDelta(f: TtfFont, glyphId: i32): i32 {
  if (f.hvarOff < 0 || f.hvarOff + 20 > f.len) return 0;
  let hvar: usize = f.data + (f.hvarOff as usize);
  let ivsOff: i32 = beU32(hvar + 4);
  if (ivsOff <= 0 || f.hvarOff + ivsOff + 8 > f.len) return 0;
  let ivs: usize = hvar + (ivsOff as usize);
  let regListOff: i32 = beU32(ivs + 2);
  let varDataCnt: i32 = beU16(ivs + 6);
  if (varDataCnt <= 0) return 0;

  let outerIdx: i32 = 0;
  let innerIdx: i32 = glyphId;
  let advMapOff: i32 = beU32(hvar + 8);
  if (advMapOff > 0 && f.hvarOff + advMapOff + 4 <= f.len) {
    let map: usize = hvar + (advMapOff as usize);
    let fmt: i32 = load<u8>(map + 0) as i32;
    let mapCnt: i32 = beU16(map + 2);
    let g: i32 = glyphId if glyphId < mapCnt else (mapCnt - 1);
    if (g >= 0) {
      let innerBits: i32 = (fmt & 0x0F) + 1;
      let entrySize: i32 = ((fmt & 0x30) >> 4) + 1;
      let ePtr: usize = map + ((4 + g * entrySize) as usize);
      let raw: i32 = 0;
      for (let b: i32 = 0; b < entrySize; b++) raw = (raw << 8) | (load<u8>(ePtr + (b as usize)) as i32);
      outerIdx = raw >> innerBits;
      innerIdx = raw & ((1 << innerBits) - 1);
    }
  }
  if (outerIdx >= varDataCnt) return 0;
  let vd: usize = ivs + (beU32(ivs + ((8 + outerIdx * 4) as usize)) as usize);
  let itemCnt: i32 = beU16(vd + 0);
  let wordDeltaCnt: i32 = beU16(vd + 2) & 0x7FFF;
  let regIdxCnt: i32 = beU16(vd + 4);
  if (innerIdx < 0 || innerIdx >= itemCnt) return 0;

  let regList: usize = ivs + (regListOff as usize);
  let axisCnt: i32 = beU16(regList + 0);
  let rowSize: i32 = wordDeltaCnt + regIdxCnt;
  let rowPtr: usize = vd + ((6 + regIdxCnt * 2 + innerIdx * rowSize) as usize);
  let deltaSum: i32 = 0;
  for (let r: i32 = 0; r < regIdxCnt; r++) {
    let rIdx: i32 = beU16(vd + ((6 + r * 2) as usize));
    let regPtr: usize = regList + ((4 + rIdx * axisCnt * 6) as usize);
    let scalar: i32 = 16384;
    for (let a: i32 = 0; a < axisCnt; a++) {
      let startC: i32 = beI16(regPtr + ((a * 6 + 0) as usize));
      let peakC: i32 = beI16(regPtr + ((a * 6 + 2) as usize));
      let endC: i32 = beI16(regPtr + ((a * 6 + 4) as usize));
      let c: i32 = getAxisNorm(f, a);
      if (peakC == 0) continue;
      if (c < startC || c > endC) { scalar = 0; break; }
      if (c < peakC && peakC > startC) scalar = (scalar * (((c - startC) * 16384) / (peakC - startC))) >> 14;
      else if (c > peakC && endC > peakC) scalar = (scalar * (((endC - c) * 16384) / (endC - peakC))) >> 14;
    }
    if (scalar != 0) {
      let d: i32 = beI16(rowPtr + ((r * 2) as usize)) if r < wordDeltaCnt else gvarReadDeltaByte(rowPtr, load<u8>(rowPtr + ((wordDeltaCnt + r) as usize)) as i32);
      deltaSum += (d * scalar) >> 14;
    }
  }
  return deltaSum;
}

export function ttfGetHMetrics(fontPtr: usize, glyphId: i32, outAdv: usize, outLsb: usize): void {
  if (fontPtr == 0) return;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.hmtxOff < 0 || f.numHMetrics <= 0) {
    if (outAdv != 0) store<i32>(outAdv, f.unitsPerEm >> 1);
    if (outLsb != 0) store<i32>(outLsb, 0);
    return;
  }
  let adv: i32 = 0;
  let lsb: i32 = 0;
  if (glyphId < f.numHMetrics) {
    let p: usize = f.data + ((f.hmtxOff + glyphId * 4) as usize);
    adv = beU16(p);
    lsb = beI16(p + 2);
  } else {
    let lastP: usize = f.data + ((f.hmtxOff + (f.numHMetrics - 1) * 4) as usize);
    adv = beU16(lastP);
    let lsbOff: i32 = f.hmtxOff + f.numHMetrics * 4 + (glyphId - f.numHMetrics) * 2;
    if (lsbOff + 2 <= f.len) lsb = beI16(f.data + (lsbOff as usize));
  }
  if (f.hvarOff >= 0 && (f.varNorm0 != 0 || f.varNorm1 != 0 || f.varNorm2 != 0 || f.varNorm3 != 0)) {
    adv += hvarGetAdvDelta(f, glyphId);
  }
  if (outAdv != 0) store<i32>(outAdv, adv);
  if (outLsb != 0) store<i32>(outLsb, lsb);
}

export function ttfGetVHeader(fontPtr: usize, outAscent: usize, outDescent: usize, outLineGap: usize): bool {
  if (fontPtr == 0) return false;
  let f: TtfFont = (fontPtr as TtfFont);
  let vheaOff: i32 = ttfFindTable(fontPtr, TTF_TAG_VHEA);
  if (vheaOff < 0 || vheaOff + 36 > f.len) return false;
  if (outAscent != 0) store<i32>(outAscent, beI16(f.data + ((vheaOff + 4) as usize)));
  if (outDescent != 0) store<i32>(outDescent, beI16(f.data + ((vheaOff + 6) as usize)));
  if (outLineGap != 0) store<i32>(outLineGap, beI16(f.data + ((vheaOff + 8) as usize)));
  return true;
}

export function ttfGetVMetrics(fontPtr: usize, glyphId: i32, outAdv: usize, outTsb: usize): void {
  if (fontPtr == 0) return;
  let f: TtfFont = (fontPtr as TtfFont);
  let vheaOff: i32 = ttfFindTable(fontPtr, TTF_TAG_VHEA);
  let vmtxOff: i32 = ttfFindTable(fontPtr, TTF_TAG_VMTX);
  let numVMetrics: i32 = beU16(f.data + ((vheaOff + 34) as usize)) if (vheaOff >= 0 && vheaOff + 36 <= f.len) else 0;
  if (vmtxOff < 0 || numVMetrics <= 0 || glyphId < 0) {
    if (outAdv != 0) store<i32>(outAdv, f.unitsPerEm if f.unitsPerEm > 0 else 1000);
    if (outTsb != 0) store<i32>(outTsb, 0);
    return;
  }
  let adv: i32 = f.unitsPerEm if f.unitsPerEm > 0 else 1000;
  let tsb: i32 = 0;
  if (glyphId < numVMetrics) {
    let off: i32 = vmtxOff + glyphId * 4;
    if (off + 4 <= f.len) {
      let p: usize = f.data + (off as usize);
      adv = beU16(p);
      tsb = beI16(p + 2);
    }
  } else {
    let lastOff: i32 = vmtxOff + (numVMetrics - 1) * 4;
    if (lastOff + 4 <= f.len) adv = beU16(f.data + (lastOff as usize));
    let tsbOff: i32 = vmtxOff + numVMetrics * 4 + (glyphId - numVMetrics) * 2;
    if (tsbOff + 2 <= f.len) tsb = beI16(f.data + (tsbOff as usize));
  }
  if (outAdv != 0) store<i32>(outAdv, adv);
  if (outTsb != 0) store<i32>(outTsb, tsb);
}

export function ttfGetKerning(fontPtr: usize, leftGid: i32, rightGid: i32): i32 {
  if (fontPtr == 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.kernOff < 0 || f.kernOff + 4 > f.len) return 0;
  let kern: usize = f.data + (f.kernOff as usize);
  let nTables: i32 = beU16(kern + 2);
  let off: i32 = 4;
  for (let t: i32 = 0; t < nTables; t++) {
    if (f.kernOff + off + 6 > f.len) break;
    let sub: usize = kern + (off as usize);
    let subLen: i32 = beU16(sub + 2);
    let cov: i32 = beU16(sub + 4);
    let fmt: i32 = (cov >> 8) & 0xFF;
    if (fmt == 0 && (cov & 1) != 0 && subLen >= 14) {
      let nPairs: i32 = beU16(sub + 6);
      let key: i32 = (leftGid << 16) | (rightGid & 0xFFFF);
      let lo: i32 = 0;
      let hi: i32 = nPairs - 1;
      while (lo <= hi) {
        let mid: i32 = (lo + hi) >> 1;
        let pair: usize = sub + ((14 + mid * 6) as usize);
        let pKey: i32 = beU32(pair);
        if (key == pKey) return beI16(pair + 4);
        if ((key as u32) < (pKey as u32)) hi = mid - 1;
        else lo = mid + 1;
      }
    }
    off += subLen;
  }
  return 0;
}

export function ttfGetGlyphOffset(fontPtr: usize, glyphId: i32): i32 {
  if (fontPtr == 0) return -1;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.locaOff < 0 || f.glyfOff < 0 || glyphId < 0 || glyphId >= f.numGlyphs) return -1;
  let g1: i32 = 0;
  let g2: i32 = 0;
  if (f.indexToLocFormat != 0) {
    let p: usize = f.data + ((f.locaOff + glyphId * 4) as usize);
    g1 = beU32(p);
    g2 = beU32(p + 4);
  } else {
    let p: usize = f.data + ((f.locaOff + glyphId * 2) as usize);
    g1 = beU16(p) * 2;
    g2 = beU16(p + 2) * 2;
  }
  if (g1 == g2) return -1; // Empty glyph (e.g. space)
  let absOff: i32 = f.glyfOff + g1;
  if (absOff < 0 || absOff + 10 > f.len) return -1;
  return absOff;
}

export function ttfGetGlyphBox(fontPtr: usize, glyphId: i32, out4i32: usize): i32 {
  if (out4i32 == 0) return -1;
  let off: i32 = ttfGetGlyphOffset(fontPtr, glyphId);
  if (off < 0) {
    store<i32>(out4i32 + 0, 0);
    store<i32>(out4i32 + 4, 0);
    store<i32>(out4i32 + 8, 0);
    store<i32>(out4i32 + 12, 0);
    return -1;
  }
  let f: TtfFont = (fontPtr as TtfFont);
  let g: usize = f.data + (off as usize);
  store<i32>(out4i32 + 0, beI16(g + 2));
  store<i32>(out4i32 + 4, beI16(g + 4));
  store<i32>(out4i32 + 8, beI16(g + 6));
  store<i32>(out4i32 + 12, beI16(g + 8));
  return 0;
}

function readSimpleGlyph(
  g: usize,
  outPts: usize,
  ptBase: i32,
  maxPts: i32,
  outEndPts: usize,
  contourBase: i32,
  maxContours: i32,
  numContours: i32,
  dxOff: i32,
  dyOff: i32
): i32 {
  if (contourBase + numContours > maxContours) return -1;
  let endPtsBase: usize = g + 10;
  let nPts: i32 = beU16(endPtsBase + (((numContours - 1) * 2) as usize)) + 1;
  if (ptBase + nPts > maxPts) return -1;

  for (let c: i32 = 0; c < numContours; c++) {
    let ep: i32 = beU16(endPtsBase + ((c * 2) as usize)) + ptBase;
    store<i32>(outEndPts + (((contourBase + c) * 4) as usize), ep);
  }

  let insLenOff: usize = endPtsBase + ((numContours * 2) as usize);
  let insLen: i32 = beU16(insLenOff);
  let flagsPtr: usize = insLenOff + 2 + (insLen as usize);

  // Pass 1: decode flags into onCurve field (temporary) & store raw flag byte in x field
  let fOff: i32 = 0;
  let pIdx: i32 = 0;
  while (pIdx < nPts) {
    let fl: i32 = load<u8>(flagsPtr + (fOff as usize)) as i32;
    fOff += 1;
    let rep: i32 = 1;
    if ((fl & 0x08) != 0) {
      rep = (load<u8>(flagsPtr + (fOff as usize)) as i32) + 1;
      fOff += 1;
    }
    for (let r: i32 = 0; r < rep && pIdx < nPts; r++) {
      let dst: usize = outPts + (((ptBase + pIdx) * 12) as usize);
      store<i32>(dst + 0, fl);         // temp: raw flags
      store<i32>(dst + 8, fl & 0x01);  // onCurve
      pIdx += 1;
    }
  }

  // Pass 2: decode X coordinates
  let curPtr: usize = flagsPtr + (fOff as usize);
  let curX: i32 = 0;
  for (let i: i32 = 0; i < nPts; i++) {
    let dst: usize = outPts + (((ptBase + i) * 12) as usize);
    let fl: i32 = load<i32>(dst + 0);
    let dx: i32 = 0;
    if ((fl & 0x02) != 0) {
      dx = load<u8>(curPtr) as i32;
      curPtr += 1;
      if ((fl & 0x10) == 0) dx = -dx;
    } else if ((fl & 0x10) == 0) {
      dx = beI16(curPtr);
      curPtr += 2;
    }
    curX += dx;
    store<i32>(dst + 4, fl);          // temp: stash flags in y
    store<i32>(dst + 0, curX + dxOff);
  }

  // Pass 3: decode Y coordinates
  let curY: i32 = 0;
  for (let i: i32 = 0; i < nPts; i++) {
    let dst: usize = outPts + (((ptBase + i) * 12) as usize);
    let fl: i32 = load<i32>(dst + 4);
    let dy: i32 = 0;
    if ((fl & 0x04) != 0) {
      dy = load<u8>(curPtr) as i32;
      curPtr += 1;
      if ((fl & 0x20) == 0) dy = -dy;
    } else if ((fl & 0x20) == 0) {
      dy = beI16(curPtr);
      curPtr += 2;
    }
    curY += dy;
    store<i32>(dst + 4, curY + dyOff);
  }
  return nPts;
}

function readContoursRec(
  fontPtr: usize,
  glyphId: i32,
  outPts: usize,
  ptBase: i32,
  maxPts: i32,
  outEndPts: usize,
  contourBase: i32,
  maxContours: i32,
  outTotalContours: usize,
  dxOff: i32,
  dyOff: i32,
  depth: i32
): i32 {
  if (depth > 4) return 0;
  let off: i32 = ttfGetGlyphOffset(fontPtr, glyphId);
  if (off < 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  let g: usize = f.data + (off as usize);
  let nContours: i32 = beI16(g);
  if (nContours >= 0) {
    let added: i32 = readSimpleGlyph(
      g, outPts, ptBase, maxPts, outEndPts, contourBase, maxContours, nContours, dxOff, dyOff
    );
    if (added < 0) return -1;
    store<i32>(outTotalContours, contourBase + nContours);
    return added;
  }

  // Composite glyph (nContours < 0)
  let comp: usize = g + 10;
  let totalPts: i32 = 0;
  let totalC: i32 = contourBase;
  while (true) {
    let flags: i32 = beU16(comp);
    let subGid: i32 = beU16(comp + 2);
    comp += 4;
    let arg1: i32 = 0;
    let arg2: i32 = 0;
    if ((flags & 0x01) != 0) {
      arg1 = beI16(comp);
      arg2 = beI16(comp + 2);
      comp += 4;
    } else {
      arg1 = load<u8>(comp) as i32;
      if (arg1 >= 128) arg1 -= 256;
      arg2 = load<u8>(comp + 1) as i32;
      if (arg2 >= 128) arg2 -= 256;
      comp += 2;
    }
    let matA: i32 = 16384; // 1.0 in 2.14 fixed point
    let matB: i32 = 0;
    let matC: i32 = 0;
    let matD: i32 = 16384;
    if ((flags & 0x08) != 0) {
      let sc: i32 = beI16(comp); comp += 2;
      matA = sc; matD = sc;
    } else if ((flags & 0x40) != 0) {
      matA = beI16(comp); matD = beI16(comp + 2); comp += 4;
    } else if ((flags & 0x80) != 0) {
      matA = beI16(comp); matB = beI16(comp + 2);
      matC = beI16(comp + 4); matD = beI16(comp + 6); comp += 8;
    }

    let subDx: i32 = dxOff + arg1 if (flags & 0x02) != 0 else dxOff;
    let subDy: i32 = dyOff + arg2 if (flags & 0x02) != 0 else dyOff;
    let subPts: i32 = readContoursRec(
      fontPtr, subGid, outPts, ptBase + totalPts, maxPts, outEndPts,
      totalC, maxContours, outTotalContours, 0, 0, depth + 1
    );
    if (subPts < 0) return -1;
    // Apply 2x2 matrix (2.14 fixed-point) + translation to newly added points
    for (let pi: i32 = 0; pi < subPts; pi++) {
      let ptPtr: usize = outPts + (((ptBase + totalPts + pi) * 12) as usize);
      let px: i32 = load<i32>(ptPtr + 0);
      let py: i32 = load<i32>(ptPtr + 4);
      let tx: i32 = ((px * matA + py * matC) >> 14) + subDx;
      let ty: i32 = ((px * matB + py * matD) >> 14) + subDy;
      store<i32>(ptPtr + 0, tx);
      store<i32>(ptPtr + 4, ty);
    }
    totalPts += subPts;
    totalC = load<i32>(outTotalContours);
    if ((flags & 0x20) == 0) break; // MORE_COMPONENTS
  }
  return totalPts;
}

// Read all points & contour end indices for `glyphId` (TrueType `glyf` or OpenType `CFF `).
// `outPts` holds 12-byte records `{ x: i32, y: i32, onCurve: i32 }`
// where `onCurve`: 1 = on-curve, 0 = quadratic off-curve, 2 = cubic off-curve (CFF).
// Returns total number of points, or -1 on error.
function cffIndexGet(base: usize, idx: i32, outStart: usize, outEnd: usize): i32 {
  let count: i32 = beU16(base);
  if (count <= 0 || idx < 0 || idx >= count) return -1;
  let offSize: i32 = load<u8>(base + 2) as i32;
  if (offSize < 1 || offSize > 4) return -1;
  let offBase: usize = base + 3;
  let dataBase: usize = offBase + (((count + 1) * offSize) as usize) - 1;
  let s0: i32 = 0;
  let s1: i32 = 0;
  for (let b: i32 = 0; b < offSize; b++) {
    s0 = (s0 << 8) | (load<u8>(offBase + ((idx * offSize + b) as usize)) as i32);
    s1 = (s1 << 8) | (load<u8>(offBase + (((idx + 1) * offSize + b) as usize)) as i32);
  }
  store<i32>(outStart, (dataBase - base) as i32 + s0);
  store<i32>(outEnd, (dataBase - base) as i32 + s1);
  return 0;
}

function cffIndexByteSize(base: usize): i32 {
  let count: i32 = beU16(base);
  if (count == 0) return 2;
  let offSize: i32 = load<u8>(base + 2) as i32;
  let offBase: usize = base + 3;
  let lastOff: i32 = 0;
  for (let b: i32 = 0; b < offSize; b++) {
    lastOff = (lastOff << 8) | (load<u8>(offBase + ((count * offSize + b) as usize)) as i32);
  }
  return 3 + (count + 1) * offSize - 1 + lastOff;
}

function cffSubrBias(idxBase: usize): i32 {
  if (idxBase == 0) return 0;
  let cnt: i32 = beU16(idxBase);
  if (cnt < 1240) return 107;
  if (cnt < 33900) return 1131;
  return 32768;
}

function cffReadContours(
  fontPtr: usize,
  glyphId: i32,
  outPts: usize,
  maxPts: i32,
  outEndPts: usize,
  maxContours: i32,
  outNumContours: usize
): i32 {
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.cffOff < 0 || f.cffOff + 4 > f.len) return -1;
  let cff: usize = f.data + (f.cffOff as usize);
  let hdrSize: i32 = load<u8>(cff + 2) as i32;
  let nameIdx: usize = cff + (hdrSize as usize);
  let topDictIdx: usize = nameIdx + (cffIndexByteSize(nameIdx) as usize);
  let stringIdx: usize = topDictIdx + (cffIndexByteSize(topDictIdx) as usize);
  let gsubrIdx: usize = stringIdx + (cffIndexByteSize(stringIdx) as usize);

  // Get Top DICT 0 range
  let dStart: i32 = 0;
  let dEnd: i32 = 0;
  if (cffIndexGet(topDictIdx, 0, outEndPts, outNumContours) != 0) return -1;
  dStart = load<i32>(outEndPts);
  dEnd = load<i32>(outNumContours);
  store<i32>(outNumContours, 0);

  // Parse Top DICT to find CharStrings offset (op 17) & Private DICT (op 18: size, offset)
  let csOff: i32 = -1;
  let privSize: i32 = 0;
  let privOff: i32 = 0;
  let p: usize = topDictIdx + (dStart as usize);
  let pEnd: usize = topDictIdx + (dEnd as usize);
  let prevInt: i32 = 0;
  let lastInt: i32 = 0;
  while (p < pEnd) {
    let b0: i32 = load<u8>(p) as i32;
    p += 1;
    if (b0 >= 32 && b0 <= 246) { prevInt = lastInt; lastInt = b0 - 139; }
    else if (b0 >= 247 && b0 <= 250) { let b1: i32 = load<u8>(p) as i32; p += 1; prevInt = lastInt; lastInt = (b0 - 247) * 256 + b1 + 108; }
    else if (b0 >= 251 && b0 <= 254) { let b1: i32 = load<u8>(p) as i32; p += 1; prevInt = lastInt; lastInt = -(b0 - 251) * 256 - b1 - 108; }
    else if (b0 == 28) { prevInt = lastInt; lastInt = beI16(p); p += 2; }
    else if (b0 == 29) { prevInt = lastInt; lastInt = beU32(p); p += 4; }
    else if (b0 == 12) { p += 1; }
    else if (b0 == 17) { csOff = lastInt; }
    else if (b0 == 18) { privSize = prevInt; privOff = lastInt; }
  }
  if (csOff <= 0 || f.cffOff + csOff >= f.len) return -1;

  // Parse Private DICT for Local Subrs (op 19)
  let lsubrIdx: usize = 0;
  if (privSize > 0 && privOff > 0 && f.cffOff + privOff + privSize <= f.len) {
    let pp: usize = cff + (privOff as usize);
    let ppEnd: usize = pp + (privSize as usize);
    let pLast: i32 = 0;
    while (pp < ppEnd) {
      let b0: i32 = load<u8>(pp) as i32;
      pp += 1;
      if (b0 >= 32 && b0 <= 246) pLast = b0 - 139;
      else if (b0 >= 247 && b0 <= 250) { let b1: i32 = load<u8>(pp) as i32; pp += 1; pLast = (b0 - 247) * 256 + b1 + 108; }
      else if (b0 >= 251 && b0 <= 254) { let b1: i32 = load<u8>(pp) as i32; pp += 1; pLast = -(b0 - 251) * 256 - b1 - 108; }
      else if (b0 == 28) { pLast = beI16(pp); pp += 2; }
      else if (b0 == 29) { pLast = beU32(pp); pp += 4; }
      else if (b0 == 12) { pp += 1; }
      else if (b0 == 19 && pLast > 0) { lsubrIdx = cff + ((privOff + pLast) as usize); break; }
    }
  }

  let csIdx: usize = cff + (csOff as usize);
  if (cffIndexGet(csIdx, glyphId, outEndPts, outNumContours) != 0) return -1;
  let gStart: i32 = load<i32>(outEndPts);
  let gEnd: i32 = load<i32>(outNumContours);
  store<i32>(outNumContours, 0);

  let cp: usize = csIdx + (gStart as usize);
  let cpEnd: usize = csIdx + (gEnd as usize);
  let sp: i32 = 0;
  let nPts: i32 = 0;
  let nContours: i32 = 0;
  let curX: i32 = 0;
  let curY: i32 = 0;
  let hasOpen: bool = false;
  let stackMax: i32 = 32;
  let usablePts: i32 = maxPts - stackMax;
  let stk: usize = outPts + ((usablePts * 12) as usize); // 128B operand stack, +128..+256 call stack (8 frames * 16B)
  let callStk: usize = stk + 128;
  let callDepth: i32 = 0;
  let gsubrBias: i32 = cffSubrBias(gsubrIdx);
  let lsubrBias: i32 = cffSubrBias(lsubrIdx);

  while (cp < cpEnd) {
    let b0: i32 = load<u8>(cp) as i32;
    cp += 1;
    if (b0 >= 32 && b0 <= 246) {
      if (sp < stackMax) { store<i32>(stk + ((sp * 4) as usize), b0 - 139); sp += 1; }
      continue;
    }
    if (b0 >= 247 && b0 <= 250) {
      let b1: i32 = load<u8>(cp) as i32; cp += 1;
      if (sp < stackMax) { store<i32>(stk + ((sp * 4) as usize), (b0 - 247) * 256 + b1 + 108); sp += 1; }
      continue;
    }
    if (b0 >= 251 && b0 <= 254) {
      let b1: i32 = load<u8>(cp) as i32; cp += 1;
      if (sp < stackMax) { store<i32>(stk + ((sp * 4) as usize), -(b0 - 251) * 256 - b1 - 108); sp += 1; }
      continue;
    }
    if (b0 == 28) {
      if (sp < stackMax) { store<i32>(stk + ((sp * 4) as usize), beI16(cp)); sp += 1; }
      cp += 2;
      continue;
    }
    if (b0 == 255) {
      let v16_16: i32 = beU32(cp) >> 16;
      if (sp < stackMax) { store<i32>(stk + ((sp * 4) as usize), v16_16); sp += 1; }
      cp += 4;
      continue;
    }

    // Subroutine calls: callsubr (10), callgsubr (29), return (11)
    if (b0 == 10 || b0 == 29) {
      if (sp > 0 && callDepth < 8) {
        sp -= 1;
        let subrNum: i32 = load<i32>(stk + ((sp * 4) as usize));
        let targetIdx: usize = lsubrIdx if b0 == 10 else gsubrIdx;
        let bias: i32 = lsubrBias if b0 == 10 else gsubrBias;
        let realIdx: i32 = subrNum + bias;
        if (targetIdx != 0 && cffIndexGet(targetIdx, realIdx, outEndPts, outNumContours) == 0) {
          let sStart: i32 = load<i32>(outEndPts);
          let sEnd: i32 = load<i32>(outNumContours);
          store<i32>(outNumContours, 0);
          store<i64>(callStk + ((callDepth * 16) as usize), cp as i64);
          store<i64>(callStk + ((callDepth * 16 + 8) as usize), cpEnd as i64);
          callDepth += 1;
          cp = targetIdx + (sStart as usize);
          cpEnd = targetIdx + (sEnd as usize);
        }
      }
      continue;
    }
    if (b0 == 11) {
      if (callDepth > 0) {
        callDepth -= 1;
        cp = load<i64>(callStk + ((callDepth * 16) as usize)) as usize;
        cpEnd = load<i64>(callStk + ((callDepth * 16 + 8) as usize)) as usize;
        continue;
      }
      break;
    }

    // Operators
    if (b0 == 14) { break; } // endchar
    if (b0 == 21 || b0 == 22 || b0 == 4) { // rmoveto, hmoveto, vmoveto
      if (hasOpen && nContours < maxContours && nPts > 0) {
        store<i32>(outEndPts + ((nContours * 4) as usize), nPts - 1);
        nContours += 1;
      }
      let idx: i32 = 1 if (b0 == 21 && (sp & 1) != 0) else (1 if b0 != 21 && sp > 1 else 0);
      if (b0 == 21 && idx + 1 < sp) {
        curX += load<i32>(stk + ((idx * 4) as usize));
        curY += load<i32>(stk + (((idx + 1) * 4) as usize));
      } else if (b0 == 22 && idx < sp) {
        curX += load<i32>(stk + ((idx * 4) as usize));
      } else if (b0 == 4 && idx < sp) {
        curY += load<i32>(stk + ((idx * 4) as usize));
      }
      if (nPts < usablePts) {
        let pt: usize = outPts + ((nPts * 12) as usize);
        store<i32>(pt + 0, curX); store<i32>(pt + 4, curY); store<i32>(pt + 8, 1);
        nPts += 1;
        hasOpen = true;
      }
      sp = 0;
    } else if (b0 == 5) { // rlineto
      for (let i: i32 = 0; i + 1 < sp; i += 2) {
        curX += load<i32>(stk + ((i * 4) as usize));
        curY += load<i32>(stk + (((i + 1) * 4) as usize));
        if (nPts < usablePts) {
          let pt: usize = outPts + ((nPts * 12) as usize);
          store<i32>(pt + 0, curX); store<i32>(pt + 4, curY); store<i32>(pt + 8, 1);
          nPts += 1;
        }
      }
      sp = 0;
    } else if (b0 == 6 || b0 == 7) { // hlineto, vlineto
      let isX: bool = b0 == 6;
      for (let i: i32 = 0; i < sp; i++) {
        let d: i32 = load<i32>(stk + ((i * 4) as usize));
        if (isX) curX += d; else curY += d;
        isX = !isX;
        if (nPts < usablePts) {
          let pt: usize = outPts + ((nPts * 12) as usize);
          store<i32>(pt + 0, curX); store<i32>(pt + 4, curY); store<i32>(pt + 8, 1);
          nPts += 1;
        }
      }
      sp = 0;
    } else if (b0 == 8) { // rrcurveto: dx1 dy1 dx2 dy2 dx3 dy3
      for (let i: i32 = 0; i + 5 < sp; i += 6) {
        let cx1: i32 = curX + load<i32>(stk + ((i * 4) as usize));
        let cy1: i32 = curY + load<i32>(stk + (((i + 1) * 4) as usize));
        let cx2: i32 = cx1 + load<i32>(stk + (((i + 2) * 4) as usize));
        let cy2: i32 = cy1 + load<i32>(stk + (((i + 3) * 4) as usize));
        curX = cx2 + load<i32>(stk + (((i + 4) * 4) as usize));
        curY = cy2 + load<i32>(stk + (((i + 5) * 4) as usize));
        if (nPts + 3 <= usablePts) {
          let p1: usize = outPts + ((nPts * 12) as usize);
          store<i32>(p1 + 0, cx1); store<i32>(p1 + 4, cy1); store<i32>(p1 + 8, 2);
          let p2: usize = outPts + (((nPts + 1) * 12) as usize);
          store<i32>(p2 + 0, cx2); store<i32>(p2 + 4, cy2); store<i32>(p2 + 8, 2);
          let p3: usize = outPts + (((nPts + 2) * 12) as usize);
          store<i32>(p3 + 0, curX); store<i32>(p3 + 4, curY); store<i32>(p3 + 8, 1);
          nPts += 3;
        }
      }
      sp = 0;
    } else if (b0 == 12) {
      cp += 1; sp = 0;
    } else {
      sp = 0;
    }
  }
  if (hasOpen && nContours < maxContours && nPts > 0) {
    store<i32>(outEndPts + ((nContours * 4) as usize), nPts - 1);
    nContours += 1;
  }
  store<i32>(outNumContours, nContours);
  return nPts;
}

// Variable Font support: set axis value (16.16 fixed-point, e.g. 700 << 16) via `fvar`.
// Returns normalized 2.14 coordinate (-16384..+16384), or 0 if axis not found.
export function ttfSetAxisNorm(fontPtr: usize, axisIdx: i32, norm2_14: i32): void {
  if (fontPtr == 0) return;
  let f: TtfFont = (fontPtr as TtfFont);
  if (axisIdx == 0) f.varNorm0 = norm2_14;
  else if (axisIdx == 1) f.varNorm1 = norm2_14;
  else if (axisIdx == 2) f.varNorm2 = norm2_14;
  else if (axisIdx == 3) f.varNorm3 = norm2_14;
}

export function ttfSetVarCoords(fontPtr: usize, coordsPtr: usize, axisCount: i32): void {
  if (fontPtr == 0 || coordsPtr == 0 || axisCount <= 0) return;
  let f: TtfFont = (fontPtr as TtfFont);
  f.varNorm0 = load<i32>(coordsPtr + 0) if axisCount > 0 else 0;
  f.varNorm1 = load<i32>(coordsPtr + 4) if axisCount > 1 else 0;
  f.varNorm2 = load<i32>(coordsPtr + 8) if axisCount > 2 else 0;
  f.varNorm3 = load<i32>(coordsPtr + 12) if axisCount > 3 else 0;
}

export function ttfSetAxis(fontPtr: usize, axisTag: i32, val16_16: i32): i32 {
  if (fontPtr == 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.fvarOff < 0 || f.fvarOff + 16 > f.len) return 0;
  let fvar: usize = f.data + (f.fvarOff as usize);
  let axesOff: i32 = beU16(fvar + 4);
  let axisCnt: i32 = beU16(fvar + 8);
  let axisSize: i32 = beU16(fvar + 10);
  for (let i: i32 = 0; i < axisCnt; i++) {
    let rec: usize = fvar + ((axesOff + i * axisSize) as usize);
    if (beU32(rec) == axisTag) {
      let minV: i64 = beU32(rec + 4) as i64;
      let defV: i64 = beU32(rec + 8) as i64;
      let maxV: i64 = beU32(rec + 12) as i64;
      let v: i64 = val16_16 as i64;
      let norm: i32 = 0;
      if (v > defV && maxV > defV) {
        if (v > maxV) v = maxV;
        norm = (((v - defV) * (16384i64)) / (maxV - defV)) as i32;
      } else if (v < defV && defV > minV) {
        if (v < minV) v = minV;
        norm = -((((defV - v) * (16384i64)) / (defV - minV)) as i32);
      }
      if (f.avarOff >= 0 && f.avarOff + 8 <= f.len) {
        let avar: usize = f.data + (f.avarOff as usize);
        let avarAxes: i32 = beU16(avar + 6);
        if (i < avarAxes) {
          let ap: usize = avar + 8;
          for (let ai: i32 = 0; ai < i; ai++) {
            let cnt: i32 = beU16(ap);
            ap += (2 + cnt * 4) as usize;
          }
          let posCnt: i32 = beU16(ap);
          if (posCnt >= 2) {
            let pairs: usize = ap + 2;
            let f0: i32 = beI16(pairs);
            let t0: i32 = beI16(pairs + 2);
            if (norm <= f0) {
              norm = t0;
            } else {
              let mapped: i32 = beI16(pairs + (((posCnt - 1) * 4 + 2) as usize));
              for (let k: i32 = 0; k + 1 < posCnt; k++) {
                let fk: i32 = beI16(pairs + ((k * 4) as usize));
                let tk: i32 = beI16(pairs + ((k * 4 + 2) as usize));
                let fk1: i32 = beI16(pairs + (((k + 1) * 4) as usize));
                let tk1: i32 = beI16(pairs + (((k + 1) * 4 + 2) as usize));
                if (norm <= fk1) {
                  let den: i32 = fk1 - fk;
                  if (den > 0) mapped = tk + ((((norm - fk) as i64) * ((tk1 - tk) as i64)) / (den as i64)) as i32;
                  else mapped = tk1;
                  break;
                }
              }
              norm = mapped;
            }
          }
        }
      }
      if (i == 0) f.varNorm0 = norm;
      else if (i == 1) f.varNorm1 = norm;
      else if (i == 2) f.varNorm2 = norm;
      else if (i == 3) f.varNorm3 = norm;
      return norm;
    }
  }
  return 0;
}

function gvarReadDeltaByte(pPtr: usize, bVal: i32): i32 {
  let v: i32 = bVal;
  if (v >= 128) v -= 256;
  return v;
}

function applyGvarDeltas(fontPtr: usize, glyphId: i32, outPts: usize, nPts: i32): void {
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.gvarOff < 0 || (f.varNorm0 == 0 && f.varNorm1 == 0 && f.varNorm2 == 0 && f.varNorm3 == 0) || glyphId < 0 || glyphId >= f.numGlyphs) return;
  let gvar: usize = f.data + (f.gvarOff as usize);
  if (f.gvarOff + 20 > f.len) return;
  let axisCnt: i32 = beU16(gvar + 4);
  let flags: i32 = beU16(gvar + 14);
  let dataArrOff: i32 = beU32(gvar + 16);
  if (axisCnt < 1) return;

  let off0: i32 = 0;
  let off1: i32 = 0;
  if ((flags & 1) != 0) {
    off0 = beU32(gvar + ((20 + glyphId * 4) as usize));
    off1 = beU32(gvar + ((20 + (glyphId + 1) * 4) as usize));
  } else {
    off0 = beU16(gvar + ((20 + glyphId * 2) as usize)) * 2;
    off1 = beU16(gvar + ((20 + (glyphId + 1) * 2) as usize)) * 2;
  }
  if (off1 <= off0 || f.gvarOff + dataArrOff + off1 > f.len) return;

  let gv: usize = gvar + ((dataArrOff + off0) as usize);
  let tupCntRaw: i32 = beU16(gv);
  let tupCnt: i32 = tupCntRaw & 0x0FFF;
  let serOff: i32 = beU16(gv + 2);
  let hdrPtr: usize = gv + 4;
  let serPtr: usize = gv + (serOff as usize);

  for (let t: i32 = 0; t < tupCnt; t++) {
    let varDataSize: i32 = beU16(hdrPtr);
    let tupIdx: i32 = beU16(hdrPtr + 2);
    hdrPtr += 4;
    let scalar: i32 = 16384;
    if ((tupIdx & 0x8000) != 0) { // EMBEDDED_PEAK_TUPLE
      for (let a: i32 = 0; a < axisCnt; a++) {
        let peakA: i32 = beI16(hdrPtr + ((a * 2) as usize));
        if (peakA != 0) {
          let normA: i32 = getAxisNorm(f, a);
          scalar = (scalar * ((normA * peakA) >> 14)) >> 14;
        }
      }
      hdrPtr += axisCnt * 2;
    } else {
      scalar = 0;
    }
    if ((tupIdx & 0x4000) != 0) { // INTERMEDIATE_REGION
      hdrPtr += axisCnt * 4;
    }
    if (scalar != 0 && (tupIdx & 0x2000) == 0) { // Direct delta list for all points (packed X then packed Y)
      let p: usize = serPtr;
      if (load<u8>(p) == (0u8)) p += 1; // 0 = all points
      // Unpack X deltas for nPts, then Y deltas for nPts
      for (let xy: i32 = 0; xy < 2; xy++) {
        let idx: i32 = 0;
        while (idx < nPts && p < gv + ((off1 - off0) as usize)) {
          let ctrl: i32 = load<u8>(p) as i32;
          p += 1;
          let runCnt: i32 = (ctrl & 0x3F) + 1;
          if ((ctrl & 0x80) != 0) { // DELTAS_ARE_ZERO
            idx += runCnt;
          } else if ((ctrl & 0x40) != 0) { // DELTAS_ARE_WORDS
            for (let r: i32 = 0; r < runCnt && idx < nPts; r++) {
              let d: i32 = beI16(p); p += 2;
              let ptPtr: usize = outPts + ((idx * 12 + xy * 4) as usize);
              store<i32>(ptPtr, load<i32>(ptPtr) + ((d * scalar) >> 14));
              idx += 1;
            }
          } else { // DELTAS_ARE_BYTES
            for (let r: i32 = 0; r < runCnt && idx < nPts; r++) {
              let d: i32 = gvarReadDeltaByte(p, load<u8>(p) as i32); p += 1;
              let ptPtr: usize = outPts + ((idx * 12 + xy * 4) as usize);
              store<i32>(ptPtr, load<i32>(ptPtr) + ((d * scalar) >> 14));
              idx += 1;
            }
          }
        }
      }
    }
    serPtr += varDataSize as usize;
  }
}

function cffReadOff(p: usize, offSize: i32): i32 {
  let v: i32 = 0;
  for (let b: i32 = 0; b < offSize; b++) {
    v = (v << 8) | (load<u8>(p + (b as usize)) as i32);
  }
  return v;
}

function cffEmitPt(outPts: usize, nPts: i32, maxPts: i32, x: i32, y: i32, onCurve: i32): i32 {
  if (nPts < maxPts) {
    let p: usize = outPts + ((nPts * 12) as usize);
    store<i32>(p + 0, x);
    store<i32>(p + 4, y);
    store<i32>(p + 8, onCurve);
  }
  return nPts + 1;
}

function cff2IndexGet(idx: usize, itemIdx: i32, outStart: usize, outEnd: usize): i32 {
  let count: i32 = beU32(idx);
  if (itemIdx < 0 || itemIdx >= count) return -1;
  let offSize: i32 = load<u8>(idx + 4) as i32;
  if (offSize < 1 || offSize > 4) return -1;
  let offBase: usize = idx + 5;
  let dataBase: i32 = 5 + (count + 1) * offSize - 1;
  let sOff: i32 = cffReadOff(offBase + ((itemIdx * offSize) as usize), offSize);
  let eOff: i32 = cffReadOff(offBase + (((itemIdx + 1) * offSize) as usize), offSize);
  store<i32>(outStart, dataBase + sOff);
  store<i32>(outEnd, dataBase + eOff);
  return 0;
}

export function ttfEvalItemVariationStore(fontPtr: usize, ivsPtr: usize, varIdxMapPtr: usize, varIdx: i32): i32 {
  if (fontPtr == 0 || ivsPtr == 0 || varIdx == -1) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.varNorm0 == 0 && f.varNorm1 == 0 && f.varNorm2 == 0 && f.varNorm3 == 0) return 0;
  let outer: i32 = (varIdx >> 16) & 0xFFFF;
  let inner: i32 = varIdx & 0xFFFF;
  if (varIdxMapPtr != 0) {
    let mapFmt: i32 = load<u8>(varIdxMapPtr + 0) as i32;
    let entryFmt: i32 = load<u8>(varIdxMapPtr + 1) as i32;
    let innerBits: i32 = (entryFmt & 0x0F) + 1;
    let entrySize: i32 = ((entryFmt >> 4) & 0x03) + 1;
    let mapCnt: i32 = beU16(varIdxMapPtr + 2) if (mapFmt == 0) else beU32(varIdxMapPtr + 2);
    let dataOff: usize = 4 if (mapFmt == 0) else 6;
    if (mapCnt <= 0) return 0;
    let idx: i32 = varIdx if (varIdx >= 0 && varIdx < mapCnt) else (mapCnt - 1);
    let ep: usize = varIdxMapPtr + dataOff + ((idx * entrySize) as usize);
    let entry: i32 = 0;
    for (let b: i32 = 0; b < entrySize; b++) {
      entry = (entry << 8) | (load<u8>(ep + (b as usize)) as i32);
    }
    outer = entry >> innerBits;
    inner = entry & ((1 << innerBits) - 1);
  }
  let ivdCnt: i32 = beU16(ivsPtr + 6);
  if (outer < 0 || outer >= ivdCnt) return 0;
  let ivdOff: i32 = beU32(ivsPtr + ((8 + outer * 4) as usize));
  if (ivdOff <= 0) return 0;
  let ivd: usize = ivsPtr + (ivdOff as usize);
  let itemCnt: i32 = beU16(ivd + 0);
  if (inner < 0 || inner >= itemCnt) return 0;
  let wordDeltaCnt: i32 = beU16(ivd + 2);
  let longWords: bool = (wordDeltaCnt & 0x8000) != 0;
  let wordCnt: i32 = wordDeltaCnt & 0x7FFF;
  let regIdxCnt: i32 = beU16(ivd + 4);
  if (regIdxCnt <= 0) return 0;
  let rowBytes: i32 = (wordCnt * 4 + (regIdxCnt - wordCnt) * 2) if longWords else (wordCnt * 2 + (regIdxCnt - wordCnt));
  let rowPtr: usize = ivd + ((6 + regIdxCnt * 2 + inner * rowBytes) as usize);
  let deltaSum: i64 = 0;
  let rp: usize = rowPtr;
  for (let r: i32 = 0; r < regIdxCnt; r++) {
    let dVal: i32 = 0;
    if (longWords) {
      if (r < wordCnt) { dVal = beI32(rp); rp += 4; }
      else { dVal = beI16(rp); rp += 2; }
    } else {
      if (r < wordCnt) { dVal = beI16(rp); rp += 2; }
      else {
        dVal = load<u8>(rp) as i32;
        if (dVal >= 128) dVal -= 256;
        rp += 1;
      }
    }
    let sc: i32 = cff2ComputeRegionScalar(f, ivsPtr, outer, r);
    deltaSum += (dVal as i64) * (sc as i64);
  }
  return (deltaSum >> 14) as i32;
}

function cff2ComputeRegionScalar(f: TtfFont, ivs: usize, vsIndex: i32, rIdx: i32): i32 {
  let regListOff: i32 = beU32(ivs + 2);
  let ivdCnt: i32 = beU16(ivs + 6);
  if (vsIndex < 0 || vsIndex >= ivdCnt) return 0;
  let ivdOff: i32 = beU32(ivs + ((8 + vsIndex * 4) as usize));
  let ivd: usize = ivs + (ivdOff as usize);
  let regIdxCnt: i32 = beU16(ivd + 4);
  if (rIdx < 0 || rIdx >= regIdxCnt) return 0;
  let regIdx: i32 = beU16(ivd + ((6 + rIdx * 2) as usize));
  let regList: usize = ivs + (regListOff as usize);
  let axisCnt: i32 = beU16(regList);
  let regCnt: i32 = beU16(regList + 2);
  if (regIdx >= regCnt) return 0;
  let rPtr: usize = regList + ((4 + regIdx * axisCnt * 6) as usize);
  let scalar: i32 = 16384;
  for (let a: i32 = 0; a < axisCnt && a < 4; a++) {
    let coord: i32 = f.varNorm0 if (a == 0) else (f.varNorm1 if (a == 1) else (f.varNorm2 if (a == 2) else f.varNorm3));
    let startC: i32 = beI16(rPtr + ((a * 6) as usize));
    let peakC: i32 = beI16(rPtr + ((a * 6 + 2) as usize));
    let endC: i32 = beI16(rPtr + ((a * 6 + 4) as usize));
    let s: i32 = 16384;
    if (peakC == 0) s = 16384;
    else if (coord < startC || coord > endC) s = 0;
    else if (coord == peakC) s = 16384;
    else if (coord < peakC) s = ((coord - startC) * 16384) / (peakC - startC);
    else s = ((endC - coord) * 16384) / (endC - peakC);
    scalar = (scalar * s) >> 14;
  }
  return scalar;
}

function cff2GetRegionCount(ivs: usize, vsIndex: i32): i32 {
  if (ivs == 0) return 0;
  let ivdCnt: i32 = beU16(ivs + 6);
  if (vsIndex < 0 || vsIndex >= ivdCnt) return 0;
  let ivdOff: i32 = beU32(ivs + ((8 + vsIndex * 4) as usize));
  let ivd: usize = ivs + (ivdOff as usize);
  return beU16(ivd + 4);
}

function cff2ReadContours(
  fontPtr: usize,
  glyphId: i32,
  outPts: usize,
  maxPts: i32,
  outEndPts: usize,
  maxContours: i32,
  outNumContours: usize
): i32 {
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.cff2Off < 0 || f.cff2Off + 5 > f.len) return -1;
  let cff2: usize = f.data + (f.cff2Off as usize);
  let major: i32 = load<u8>(cff2 + 0) as i32;
  if (major != 2) return -1;
  let hdrSize: i32 = load<u8>(cff2 + 2) as i32;
  let topDictLen: i32 = beU16(cff2 + 3);
  if (hdrSize < 5 || f.cff2Off + hdrSize + topDictLen > f.len) return -1;

  let csOff: i32 = -1;
  let ivsOff: i32 = -1;
  let p: usize = cff2 + (hdrSize as usize);
  let pEnd: usize = p + (topDictLen as usize);
  let lastInt: i32 = 0;
  while (p < pEnd) {
    let b0: i32 = load<u8>(p) as i32;
    p += 1;
    if (b0 >= 32 && b0 <= 246) lastInt = b0 - 139;
    else if (b0 >= 247 && b0 <= 250) { let b1: i32 = load<u8>(p) as i32; p += 1; lastInt = (b0 - 247) * 256 + b1 + 108; }
    else if (b0 >= 251 && b0 <= 254) { let b1: i32 = load<u8>(p) as i32; p += 1; lastInt = -(b0 - 251) * 256 - b1 - 108; }
    else if (b0 == 28) { lastInt = beI16(p); p += 2; }
    else if (b0 == 29) { lastInt = beU32(p); p += 4; }
    else if (b0 == 12) { p += 1; }
    else if (b0 == 17) { csOff = lastInt; }
    else if (b0 == 24) { ivsOff = lastInt; }
  }
  if (csOff <= 0 || f.cff2Off + csOff >= f.len) return -1;
  let csIdx: usize = cff2 + (csOff as usize);
  if (cff2IndexGet(csIdx, glyphId, outEndPts, outNumContours) != 0) return -1;
  let gStart: i32 = load<i32>(outEndPts);
  let gEnd: i32 = load<i32>(outNumContours);
  store<i32>(outNumContours, 0);

  let ivs: usize = 0;
  if (ivsOff > 0 && f.cff2Off + ivsOff + 10 <= f.len) {
    let vsBase: usize = cff2 + (ivsOff as usize);
    if (beU16(vsBase) == 1) {
      ivs = vsBase; // Direct ItemVariationStore (format == 1)
    } else if (beU16(vsBase + 2) == 1) {
      ivs = vsBase + 2; // Standard CFF2 VariationStore (uint16 length + ItemVariationStore)
    }
  }

  let stackPts: i32 = 16 if maxPts >= 32 else (maxPts >> 2);
  let usablePts: i32 = maxPts - stackPts;
  let stackMax: i32 = stackPts * 3; // 12 bytes per pt / 4 bytes per i32 = 3 i32s per pt (48 slots when maxPts>=32)
  let stk: usize = outPts + ((usablePts * 12) as usize);

  let cp: usize = csIdx + (gStart as usize);
  let cpEnd: usize = csIdx + (gEnd as usize);
  let sp: i32 = 0;
  let curX: i32 = 0;
  let curY: i32 = 0;
  let nPts: i32 = 0;
  let nCont: i32 = 0;
  let vsIndex: i32 = 0;

  while (cp < cpEnd) {
    let b0: i32 = load<u8>(cp) as i32;
    cp += 1;
    if (b0 >= 32 && b0 <= 246) {
      if (sp < stackMax) { store<i32>(stk + ((sp * 4) as usize), b0 - 139); sp += 1; }
    } else if (b0 >= 247 && b0 <= 250) {
      let b1: i32 = load<u8>(cp) as i32; cp += 1;
      if (sp < stackMax) { store<i32>(stk + ((sp * 4) as usize), (b0 - 247) * 256 + b1 + 108); sp += 1; }
    } else if (b0 >= 251 && b0 <= 254) {
      let b1: i32 = load<u8>(cp) as i32; cp += 1;
      if (sp < stackMax) { store<i32>(stk + ((sp * 4) as usize), -(b0 - 251) * 256 - b1 - 108); sp += 1; }
    } else if (b0 == 28) {
      let v: i32 = beI16(cp); cp += 2;
      if (sp < stackMax) { store<i32>(stk + ((sp * 4) as usize), v); sp += 1; }
    } else if (b0 == 255) {
      let v: i32 = beI16(cp); cp += 4;
      if (sp < stackMax) { store<i32>(stk + ((sp * 4) as usize), v); sp += 1; }
    } else if (b0 == 15) {
      // vsindex: pop 1 operand
      if (sp >= 1) {
        sp -= 1;
        vsIndex = load<i32>(stk + ((sp * 4) as usize));
      }
    } else if (b0 == 16 && sp >= 2) {
      // blend: ... base[0..N-1] deltas[0..N*K-1] N -> ... blended[0..N-1]
      sp -= 1;
      let nArgs: i32 = load<i32>(stk + ((sp * 4) as usize));
      let regCnt: i32 = cff2GetRegionCount(ivs, vsIndex);
      if (regCnt <= 0 && nArgs > 0 && sp > nArgs) {
        regCnt = (sp - nArgs) / nArgs;
      }
      let totalNeeded: i32 = nArgs * (regCnt + 1);
      if (nArgs > 0 && regCnt > 0 && totalNeeded <= sp) {
        let baseStart: i32 = sp - totalNeeded;
        let deltaStart: i32 = baseStart + nArgs;
        if (ivs != 0) {
          for (let a: i32 = 0; a < nArgs; a++) {
            let baseVal: i32 = load<i32>(stk + (((baseStart + a) * 4) as usize));
            let deltaSum: i32 = 0;
            for (let r: i32 = 0; r < regCnt; r++) {
              let dVal: i32 = load<i32>(stk + (((deltaStart + a * regCnt + r) * 4) as usize));
              let sc: i32 = cff2ComputeRegionScalar(f, ivs, vsIndex, r);
              deltaSum += (dVal * sc) >> 14;
            }
            store<i32>(stk + (((baseStart + a) * 4) as usize), baseVal + deltaSum);
          }
        }
        sp = baseStart + nArgs;
      } else {
        sp = 0;
      }
    } else if (b0 == 14) {
      break;
    } else if (b0 == 21 && sp >= 2) {
      if (nPts > 0 && nCont < maxContours) { store<i32>(outEndPts + ((nCont * 4) as usize), nPts - 1); nCont += 1; }
      curX += load<i32>(stk + 0); curY += load<i32>(stk + 4);
      nPts = cffEmitPt(outPts, nPts, usablePts, curX, curY, 1); sp = 0;
    } else if (b0 == 22 && sp >= 1) {
      if (nPts > 0 && nCont < maxContours) { store<i32>(outEndPts + ((nCont * 4) as usize), nPts - 1); nCont += 1; }
      curX += load<i32>(stk + 0);
      nPts = cffEmitPt(outPts, nPts, usablePts, curX, curY, 1); sp = 0;
    } else if (b0 == 4 && sp >= 1) {
      if (nPts > 0 && nCont < maxContours) { store<i32>(outEndPts + ((nCont * 4) as usize), nPts - 1); nCont += 1; }
      curY += load<i32>(stk + 0);
      nPts = cffEmitPt(outPts, nPts, usablePts, curX, curY, 1); sp = 0;
    } else if (b0 == 5 && sp >= 2) {
      for (let i: i32 = 0; i + 1 < sp; i += 2) {
        curX += load<i32>(stk + ((i * 4) as usize));
        curY += load<i32>(stk + (((i + 1) * 4) as usize));
        nPts = cffEmitPt(outPts, nPts, usablePts, curX, curY, 1);
      }
      sp = 0;
    } else if (b0 == 6 || b0 == 7) {
      let isX: bool = b0 == 6;
      for (let i: i32 = 0; i < sp; i++) {
        let d: i32 = load<i32>(stk + ((i * 4) as usize));
        if (isX) curX += d; else curY += d;
        isX = !isX;
        nPts = cffEmitPt(outPts, nPts, usablePts, curX, curY, 1);
      }
      sp = 0;
    } else if (b0 == 8 && sp >= 6) {
      for (let i: i32 = 0; i + 5 < sp; i += 6) {
        let c1x: i32 = curX + load<i32>(stk + ((i * 4) as usize));
        let c1y: i32 = curY + load<i32>(stk + (((i + 1) * 4) as usize));
        let c2x: i32 = c1x + load<i32>(stk + (((i + 2) * 4) as usize));
        let c2y: i32 = c1y + load<i32>(stk + (((i + 3) * 4) as usize));
        curX = c2x + load<i32>(stk + (((i + 4) * 4) as usize));
        curY = c2y + load<i32>(stk + (((i + 5) * 4) as usize));
        nPts = cffEmitPt(outPts, nPts, usablePts, c1x, c1y, 2);
        nPts = cffEmitPt(outPts, nPts, usablePts, c2x, c2y, 2);
        nPts = cffEmitPt(outPts, nPts, usablePts, curX, curY, 1);
      }
      sp = 0;
    } else if (b0 == 12) {
      cp += 1; sp = 0;
    } else {
      sp = 0;
    }
  }
  if (nPts > 0 && nCont < maxContours) {
    store<i32>(outEndPts + ((nCont * 4) as usize), nPts - 1);
    nCont += 1;
  }
  store<i32>(outNumContours, nCont);
  return nPts;
}

export function ttfReadContours(
  fontPtr: usize,
  glyphId: i32,
  outPts: usize,
  maxPts: i32,
  outEndPts: usize,
  maxContours: i32,
  outNumContours: usize
): i32 {
  if (fontPtr == 0 || outPts == 0 || outEndPts == 0 || outNumContours == 0) return -1;
  store<i32>(outNumContours, 0);
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.glyfOff < 0 && f.cff2Off >= 0) {
    return cff2ReadContours(fontPtr, glyphId, outPts, maxPts, outEndPts, maxContours, outNumContours);
  }
  if (f.glyfOff < 0 && f.cffOff >= 0) {
    return cffReadContours(fontPtr, glyphId, outPts, maxPts, outEndPts, maxContours, outNumContours);
  }
  let nPts: i32 = readContoursRec(
    fontPtr, glyphId, outPts, 0, maxPts, outEndPts, 0, maxContours, outNumContours, 0, 0, 0
  );
  if (nPts > 0 && f.gvarOff >= 0 && (f.varNorm0 != 0 || f.varNorm1 != 0 || f.varNorm2 != 0 || f.varNorm3 != 0)) {
    applyGvarDeltas(fontPtr, glyphId, outPts, nPts);
  }
  return nPts;
}

// Return pointer to TrueType `glyf` bytecode instructions for `glyphId` (and length in `outLenPtr`), or 0.
export function ttfGetGlyphInstr(fontPtr: usize, glyphId: i32, outLenPtr: usize): usize {
  store<i32>(outLenPtr, 0);
  if (fontPtr == 0 || glyphId < 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  if (f.glyfOff < 0 || f.locaOff < 0) return 0;
  let gOff: i32 = ttfGetGlyphOffset(fontPtr, glyphId);
  if (gOff < 0 || gOff + 10 > f.len) return 0;
  let g: usize = f.data + (gOff as usize);
  let nCont: i32 = beI16(g);
  if (nCont <= 0) return 0;
  let iLenOff: i32 = 10 + nCont * 2;
  if (gOff + iLenOff + 2 > f.len) return 0;
  let iLen: i32 = beU16(g + (iLenOff as usize));
  if (iLen <= 0 || gOff + iLenOff + 2 + iLen > f.len) return 0;
  store<i32>(outLenPtr, iLen);
  return g + ((iLenOff + 2) as usize);
}

// Helper: skip TrueType bytecode until matching ELSE/EIF (stopOnElse=true) or EIF/ENDF (targetEndf=true)
function ttHintSkipBlock(instrPtr: usize, ipIn: i32, iLen: i32, stopOnElse: bool, targetEndf: bool): i32 {
  let ip: i32 = ipIn;
  let depth: i32 = 1;
  while (ip < iLen) {
    let op: i32 = load<u8>(instrPtr + (ip as usize)) as i32;
    ip += 1;
    if (op == 0x40 && ip < iLen) {
      let n: i32 = load<u8>(instrPtr + (ip as usize)) as i32;
      ip += 1 + n;
    } else if (op == 0x41 && ip < iLen) {
      let n: i32 = load<u8>(instrPtr + (ip as usize)) as i32;
      ip += 1 + n * 2;
    } else if (op >= 0xB0 && op <= 0xB7) {
      ip += (op - 0xB0) + 1;
    } else if (op >= 0xB8 && op <= 0xBF) {
      ip += ((op - 0xB8) + 1) * 2;
    } else if (targetEndf) {
      if (op == 0x2D) return ip; // ENDF
    } else {
      if (op == 0x58) depth += 1; // IF
      else if (op == 0x1B && stopOnElse && depth == 1) return ip; // ELSE
      else if (op == 0x59) { // EIF
        depth -= 1;
        if (depth == 0) return ip;
      }
    }
  }
  return ip;
}

function ttHintExec(
  fData: usize,
  instrPtr: usize,
  iLen: i32,
  cvtLocal: usize,
  cvtCount: i32,
  fdefs: usize,
  pxX: usize,
  pxY: usize,
  origX: usize,
  origY: usize,
  touch: usize,
  nPts: i32,
  endPts: usize,
  nContours: i32,
  ppem: i32,
  uem: i32,
  stack: usize,
  spPtr: usize,
  statePtr: usize,
  depth: i32
): void {
  if (depth > 8 || instrPtr == 0 || iLen <= 0) return;
  let ip: i32 = 0;
  let steps: i32 = 0;
  while (ip < iLen && steps < 16384) {
    steps += 1;
    let op: i32 = load<u8>(instrPtr + (ip as usize)) as i32;
    ip += 1;
    let sp: i32 = load<i32>(spPtr);
    let fvX: i32 = load<i32>(statePtr + 0);
    let rp0: i32 = load<i32>(statePtr + 4);
    let rp1: i32 = load<i32>(statePtr + 8);
    let rp2: i32 = load<i32>(statePtr + 12);
    let sloop: i32 = load<i32>(statePtr + 16);

    if (op == 0x00 || op == 0x02 || op == 0x04) { fvX = 0; }
    else if (op == 0x01 || op == 0x03 || op == 0x05) { fvX = 1; }
    else if (op == 0x10 && sp > 0) { sp -= 1; rp0 = load<i32>(stack + ((sp * 4) as usize)); }
    else if (op == 0x11 && sp > 0) { sp -= 1; rp1 = load<i32>(stack + ((sp * 4) as usize)); }
    else if (op == 0x12 && sp > 0) { sp -= 1; rp2 = load<i32>(stack + ((sp * 4) as usize)); }
    else if (op == 0x17 && sp > 0) { sp -= 1; sloop = load<i32>(stack + ((sp * 4) as usize)); }
    else if (op == 0x20 && sp > 0 && sp < 128) {
      store<i32>(stack + ((sp * 4) as usize), load<i32>(stack + (((sp - 1) * 4) as usize)));
      sp += 1;
    } else if (op == 0x21 && sp > 0) { sp -= 1; }
    else if (op == 0x22) { sp = 0; }
    else if (op == 0x23 && sp >= 2) {
      let a: i32 = load<i32>(stack + (((sp - 1) * 4) as usize));
      let b: i32 = load<i32>(stack + (((sp - 2) * 4) as usize));
      store<i32>(stack + (((sp - 1) * 4) as usize), b);
      store<i32>(stack + (((sp - 2) * 4) as usize), a);
    } else if (op == 0x24 && sp < 128) {
      store<i32>(stack + ((sp * 4) as usize), sp);
      sp += 1;
    } else if ((op == 0x25 || op == 0x26) && sp >= 1) {
      let idx: i32 = load<i32>(stack + (((sp - 1) * 4) as usize));
      if (idx >= 1 && idx <= sp - 1) {
        let pos: i32 = sp - 1 - idx;
        let val: i32 = load<i32>(stack + ((pos * 4) as usize));
        if (op == 0x25) {
          store<i32>(stack + (((sp - 1) * 4) as usize), val);
        } else {
          for (let k: i32 = pos; k < sp - 2; k++) {
            store<i32>(stack + ((k * 4) as usize), load<i32>(stack + (((k + 1) * 4) as usize)));
          }
          store<i32>(stack + (((sp - 2) * 4) as usize), val);
          sp -= 1;
        }
      } else { sp -= 1; }
    } else if (op == 0x8A && sp >= 3) {
      let a: i32 = load<i32>(stack + (((sp - 1) * 4) as usize));
      let b: i32 = load<i32>(stack + (((sp - 2) * 4) as usize));
      let c: i32 = load<i32>(stack + (((sp - 3) * 4) as usize));
      store<i32>(stack + (((sp - 1) * 4) as usize), c);
      store<i32>(stack + (((sp - 2) * 4) as usize), a);
      store<i32>(stack + (((sp - 3) * 4) as usize), b);
    } else if (op == 0x4B && sp < 128) {
      store<i32>(stack + ((sp * 4) as usize), ppem); sp += 1;
    } else if (op == 0x4C && sp < 128) {
      store<i32>(stack + ((sp * 4) as usize), ppem); sp += 1;
    } else if (op == 0x2C && sp >= 1) {
      // FDEF: pop fnId, record body until ENDF
      sp -= 1;
      let fnId: i32 = load<i32>(stack + ((sp * 4) as usize));
      let bodyStart: i32 = ip;
      let endIp: i32 = ttHintSkipBlock(instrPtr, ip, iLen, false, true);
      if (fnId >= 0 && fnId < 64) {
        let fd: usize = fdefs + ((fnId * 8) as usize);
        store<i32>(fd + 0, (instrPtr - fData) as i32 + bodyStart);
        store<i32>(fd + 4, (endIp - bodyStart - 1) if (endIp - bodyStart) > 0 else 0);
      }
      ip = endIp;
    } else if (op == 0x2D) {
      break; // ENDF
    } else if (op == 0x2B && sp >= 1) {
      // CALL
      sp -= 1;
      let fnId: i32 = load<i32>(stack + ((sp * 4) as usize));
      store<i32>(spPtr, sp);
      store<i32>(statePtr + 0, fvX); store<i32>(statePtr + 4, rp0);
      store<i32>(statePtr + 8, rp1); store<i32>(statePtr + 12, rp2); store<i32>(statePtr + 16, sloop);
      if (fnId >= 0 && fnId < 64) {
        let fd: usize = fdefs + ((fnId * 8) as usize);
        let fOff: i32 = load<i32>(fd + 0);
        let fLen: i32 = load<i32>(fd + 4);
        if (fLen > 0) {
          ttHintExec(fData, fData + (fOff as usize), fLen, cvtLocal, cvtCount, fdefs, pxX, pxY, origX, origY, touch, nPts, endPts, nContours, ppem, uem, stack, spPtr, statePtr, depth + 1);
        }
      }
      sp = load<i32>(spPtr); fvX = load<i32>(statePtr + 0);
      rp0 = load<i32>(statePtr + 4); rp1 = load<i32>(statePtr + 8); rp2 = load<i32>(statePtr + 12); sloop = load<i32>(statePtr + 16);
    } else if (op == 0x2A && sp >= 2) {
      // LOOPCALL: pop fnId, pop count
      sp -= 1; let fnId: i32 = load<i32>(stack + ((sp * 4) as usize));
      sp -= 1; let cnt: i32 = load<i32>(stack + ((sp * 4) as usize));
      store<i32>(spPtr, sp);
      store<i32>(statePtr + 0, fvX); store<i32>(statePtr + 4, rp0);
      store<i32>(statePtr + 8, rp1); store<i32>(statePtr + 12, rp2); store<i32>(statePtr + 16, sloop);
      if (fnId >= 0 && fnId < 64) {
        let fd: usize = fdefs + ((fnId * 8) as usize);
        let fOff: i32 = load<i32>(fd + 0);
        let fLen: i32 = load<i32>(fd + 4);
        for (let k: i32 = 0; k < cnt && k < 64 && fLen > 0; k++) {
          ttHintExec(fData, fData + (fOff as usize), fLen, cvtLocal, cvtCount, fdefs, pxX, pxY, origX, origY, touch, nPts, endPts, nContours, ppem, uem, stack, spPtr, statePtr, depth + 1);
        }
      }
      sp = load<i32>(spPtr); fvX = load<i32>(statePtr + 0);
      rp0 = load<i32>(statePtr + 4); rp1 = load<i32>(statePtr + 8); rp2 = load<i32>(statePtr + 12); sloop = load<i32>(statePtr + 16);
    } else if (op == 0x58 && sp >= 1) {
      // IF: pop cond; if 0 skip to ELSE or EIF
      sp -= 1;
      let cond: i32 = load<i32>(stack + ((sp * 4) as usize));
      if (cond == 0) ip = ttHintSkipBlock(instrPtr, ip, iLen, true, false);
    } else if (op == 0x1B) {
      // ELSE (reached from true branch of IF): skip to EIF
      ip = ttHintSkipBlock(instrPtr, ip, iLen, false, false);
    } else if (op == 0x59) {
      // EIF: no-op
    } else if (op == 0x1C && sp >= 1) {
      sp -= 1;
      let off: i32 = load<i32>(stack + ((sp * 4) as usize));
      ip += off - 1;
      if (ip < 0) ip = 0;
    } else if ((op == 0x78 || op == 0x79) && sp >= 2) {
      sp -= 1; let cond: i32 = load<i32>(stack + ((sp * 4) as usize));
      sp -= 1; let off: i32 = load<i32>(stack + ((sp * 4) as usize));
      if ((op == 0x78 && cond != 0) || (op == 0x79 && cond == 0)) {
        ip += off - 1;
        if (ip < 0) ip = 0;
      }
    } else if (op == 0x45 && sp >= 1) {
      // RCVT
      let idx: i32 = load<i32>(stack + (((sp - 1) * 4) as usize));
      let val: i32 = load<i32>(cvtLocal + ((idx * 4) as usize)) if (idx >= 0 && idx < cvtCount) else 0;
      store<i32>(stack + (((sp - 1) * 4) as usize), val);
    } else if ((op == 0x44 || op == 0x70) && sp >= 2) {
      // WCVTP / WCVTF
      sp -= 1; let val: i32 = load<i32>(stack + ((sp * 4) as usize));
      sp -= 1; let idx: i32 = load<i32>(stack + ((sp * 4) as usize));
      if (idx >= 0 && idx < cvtCount) {
        let storeV: i32 = ((val * ppem * 64) / uem) if (op == 0x70) else val;
        store<i32>(cvtLocal + ((idx * 4) as usize), storeV);
      }
    } else if (op == 0x40 && ip < iLen) {
      let n: i32 = load<u8>(instrPtr + (ip as usize)) as i32; ip += 1;
      for (let k: i32 = 0; k < n && ip < iLen && sp < 128; k++) {
        store<i32>(stack + ((sp * 4) as usize), load<u8>(instrPtr + (ip as usize)) as i32);
        sp += 1; ip += 1;
      }
    } else if (op == 0x41 && ip < iLen) {
      let n: i32 = load<u8>(instrPtr + (ip as usize)) as i32; ip += 1;
      for (let k: i32 = 0; k < n && ip + 1 < iLen && sp < 128; k++) {
        store<i32>(stack + ((sp * 4) as usize), beI16(instrPtr + (ip as usize)));
        sp += 1; ip += 2;
      }
    } else if (op >= 0xB0 && op <= 0xB7) {
      let n: i32 = (op - 0xB0) + 1;
      for (let k: i32 = 0; k < n && ip < iLen && sp < 128; k++) {
        store<i32>(stack + ((sp * 4) as usize), load<u8>(instrPtr + (ip as usize)) as i32);
        sp += 1; ip += 1;
      }
    } else if (op >= 0xB8 && op <= 0xBF) {
      let n: i32 = (op - 0xB8) + 1;
      for (let k: i32 = 0; k < n && ip + 1 < iLen && sp < 128; k++) {
        store<i32>(stack + ((sp * 4) as usize), beI16(instrPtr + (ip as usize)));
        sp += 1; ip += 2;
      }
    } else if (op >= 0x50 && op <= 0x55 && sp >= 2) {
      sp -= 1;
      let b: i32 = load<i32>(stack + ((sp * 4) as usize));
      let a: i32 = load<i32>(stack + (((sp - 1) * 4) as usize));
      let res: i32 = 0;
      if (op == 0x50) res = 1 if (a < b) else 0;
      else if (op == 0x51) res = 1 if (a <= b) else 0;
      else if (op == 0x52) res = 1 if (a > b) else 0;
      else if (op == 0x53) res = 1 if (a >= b) else 0;
      else if (op == 0x54) res = 1 if (a == b) else 0;
      else res = 1 if (a != b) else 0;
      store<i32>(stack + (((sp - 1) * 4) as usize), res);
    } else if ((op == 0x5A || op == 0x5B) && sp >= 2) {
      sp -= 1;
      let b: i32 = load<i32>(stack + ((sp * 4) as usize));
      let a: i32 = load<i32>(stack + (((sp - 1) * 4) as usize));
      store<i32>(stack + (((sp - 1) * 4) as usize), (1 if (a != 0 && b != 0) else 0) if (op == 0x5A) else (1 if (a != 0 || b != 0) else 0));
    } else if (op == 0x5C && sp >= 1) {
      let a: i32 = load<i32>(stack + (((sp - 1) * 4) as usize));
      store<i32>(stack + (((sp - 1) * 4) as usize), 1 if (a == 0) else 0);
    } else if ((op >= 0x60 && op <= 0x63) && sp >= 2) {
      sp -= 1;
      let b: i32 = load<i32>(stack + ((sp * 4) as usize));
      let a: i32 = load<i32>(stack + (((sp - 1) * 4) as usize));
      let r: i32 = a + b;
      if (op == 0x61) r = a - b;
      else if (op == 0x62) r = ((a * 64) / b) if (b != 0) else 0;
      else if (op == 0x63) r = (a * b) / 64;
      store<i32>(stack + (((sp - 1) * 4) as usize), r);
    } else if ((op == 0x64 || op == 0x65 || op == 0x66 || op == 0x67) && sp >= 1) {
      let a: i32 = load<i32>(stack + (((sp - 1) * 4) as usize));
      let r: i32 = a;
      if (op == 0x64) r = -a if a < 0 else a;
      else if (op == 0x65) r = -a;
      else if (op == 0x66) r = a & ~63;
      else r = (a + 63) & ~63;
      store<i32>(stack + (((sp - 1) * 4) as usize), r);
    } else if ((op == 0x8B || op == 0x8C) && sp >= 2) {
      sp -= 1;
      let b: i32 = load<i32>(stack + ((sp * 4) as usize));
      let a: i32 = load<i32>(stack + (((sp - 1) * 4) as usize));
      store<i32>(stack + (((sp - 1) * 4) as usize), (a if a > b else b) if (op == 0x8B) else (a if a < b else b));
    } else if ((op == 0x2E || op == 0x2F) && sp >= 1) {
      sp -= 1;
      let ptIdx: i32 = load<i32>(stack + ((sp * 4) as usize));
      if (ptIdx >= 0 && ptIdx < nPts && ptIdx < 128) {
        let arr: usize = pxX if fvX != 0 else pxY;
        if (op == 0x2F) {
          let cur: i32 = load<i32>(arr + ((ptIdx * 4) as usize));
          store<i32>(arr + ((ptIdx * 4) as usize), (cur + 32) & ~63);
        }
        let tMask: i32 = 1 if fvX != 0 else 2;
        store<u8>(touch + (ptIdx as usize), ((load<u8>(touch + (ptIdx as usize)) as i32) | tMask) as u8);
        rp0 = ptIdx; rp1 = ptIdx;
      }
    } else if ((op == 0x3E || op == 0x3F) && sp >= 2) {
      sp -= 1; let cvtIdx: i32 = load<i32>(stack + ((sp * 4) as usize));
      sp -= 1; let ptIdx: i32 = load<i32>(stack + ((sp * 4) as usize));
      if (ptIdx >= 0 && ptIdx < nPts && ptIdx < 128 && cvtIdx >= 0 && cvtIdx < cvtCount) {
        let cvtVal: i32 = load<i32>(cvtLocal + ((cvtIdx * 4) as usize));
        if (op == 0x3F) cvtVal = (cvtVal + 32) & ~63;
        let arr: usize = pxX if fvX != 0 else pxY;
        store<i32>(arr + ((ptIdx * 4) as usize), cvtVal);
        let tMask: i32 = 1 if fvX != 0 else 2;
        store<u8>(touch + (ptIdx as usize), ((load<u8>(touch + (ptIdx as usize)) as i32) | tMask) as u8);
        rp0 = ptIdx; rp1 = ptIdx;
      }
    } else if (op >= 0xC0 && op <= 0xDF && sp >= 1) {
      sp -= 1; let ptIdx: i32 = load<i32>(stack + ((sp * 4) as usize));
      if (ptIdx >= 0 && ptIdx < nPts && ptIdx < 128 && rp0 >= 0 && rp0 < nPts) {
        let arr: usize = pxX if fvX != 0 else pxY;
        let oArr: usize = origX if fvX != 0 else origY;
        let dist: i32 = load<i32>(oArr + ((ptIdx * 4) as usize)) - load<i32>(oArr + ((rp0 * 4) as usize));
        if ((op & 4) != 0) dist = ((dist + 32) & ~63) if dist >= 0 else -((-dist + 32) & ~63);
        store<i32>(arr + ((ptIdx * 4) as usize), load<i32>(arr + ((rp0 * 4) as usize)) + dist);
        let tMask: i32 = 1 if fvX != 0 else 2;
        store<u8>(touch + (ptIdx as usize), ((load<u8>(touch + (ptIdx as usize)) as i32) | tMask) as u8);
        rp1 = rp0; rp2 = ptIdx;
        if ((op & 16) != 0) rp0 = ptIdx;
      }
    } else if (op >= 0xE0 && op <= 0xFF && sp >= 2) {
      sp -= 1; let cvtIdx: i32 = load<i32>(stack + ((sp * 4) as usize));
      sp -= 1; let ptIdx: i32 = load<i32>(stack + ((sp * 4) as usize));
      if (ptIdx >= 0 && ptIdx < nPts && ptIdx < 128 && rp0 >= 0 && rp0 < nPts && cvtIdx >= 0 && cvtIdx < cvtCount) {
        let arr: usize = pxX if fvX != 0 else pxY;
        let cvtVal: i32 = load<i32>(cvtLocal + ((cvtIdx * 4) as usize));
        if ((op & 4) != 0) cvtVal = ((cvtVal + 32) & ~63) if cvtVal >= 0 else -((-cvtVal + 32) & ~63);
        store<i32>(arr + ((ptIdx * 4) as usize), load<i32>(arr + ((rp0 * 4) as usize)) + cvtVal);
        let tMask: i32 = 1 if fvX != 0 else 2;
        store<u8>(touch + (ptIdx as usize), ((load<u8>(touch + (ptIdx as usize)) as i32) | tMask) as u8);
        rp1 = rp0; rp2 = ptIdx;
        if ((op & 16) != 0) rp0 = ptIdx;
      }
    } else if ((op == 0x32 || op == 0x33) && sp >= 1) {
      let refPt: i32 = rp2 if (op == 0x32) else rp1;
      let arr: usize = pxX if fvX != 0 else pxY;
      let oArr: usize = origX if fvX != 0 else origY;
      let delta: i32 = (load<i32>(arr + ((refPt * 4) as usize)) - load<i32>(oArr + ((refPt * 4) as usize))) if (refPt >= 0 && refPt < nPts) else 0;
      let tMask: i32 = 1 if fvX != 0 else 2;
      for (let k: i32 = 0; k < sloop && sp > 0; k++) {
        sp -= 1; let ptIdx: i32 = load<i32>(stack + ((sp * 4) as usize));
        if (ptIdx >= 0 && ptIdx < nPts && ptIdx < 128) {
          store<i32>(arr + ((ptIdx * 4) as usize), load<i32>(arr + ((ptIdx * 4) as usize)) + delta);
          store<u8>(touch + (ptIdx as usize), ((load<u8>(touch + (ptIdx as usize)) as i32) | tMask) as u8);
        }
      }
      sloop = 1;
    } else if (op == 0x30 || op == 0x31) {
      let isX: bool = (op == 0x31);
      let arr: usize = pxX if isX else pxY;
      let oArr: usize = origX if isX else origY;
      let tMask: i32 = 1 if isX else 2;
      let cStart: i32 = 0;
      for (let c: i32 = 0; c < nContours; c++) {
        let cEnd: i32 = load<i32>(endPts + ((c * 4) as usize));
        let firstT: i32 = -1;
        for (let p: i32 = cStart; p <= cEnd && p < 128; p++) {
          if (((load<u8>(touch + (p as usize)) as i32) & tMask) != 0) { firstT = p; break; }
        }
        if (firstT >= 0) {
          let d: i32 = load<i32>(arr + ((firstT * 4) as usize)) - load<i32>(oArr + ((firstT * 4) as usize));
          for (let p: i32 = cStart; p <= cEnd && p < 128; p++) {
            if (((load<u8>(touch + (p as usize)) as i32) & tMask) == 0) {
              store<i32>(arr + ((p * 4) as usize), load<i32>(oArr + ((p * 4) as usize)) + d);
            }
          }
        }
        cStart = cEnd + 1;
      }
    } else if ((op == 0x5D || op == 0x71 || op == 0x72 || op == 0x73 || op == 0x74 || op == 0x75) && sp >= 1) {
      // DELTAP1/2/3 (0x5D, 0x71, 0x72) & DELTAC1/2/3 (0x73, 0x74, 0x75)
      sp -= 1;
      let nExc: i32 = load<i32>(stack + ((sp * 4) as usize));
      let basePpem: i32 = 9 + (16 if (op == 0x71 || op == 0x74) else (32 if (op == 0x72 || op == 0x75) else 0));
      let isCvt: bool = (op >= 0x73);
      for (let k: i32 = 0; k < nExc && sp >= 2; k++) {
        sp -= 1; let idx: i32 = load<i32>(stack + ((sp * 4) as usize));
        sp -= 1; let arg: i32 = load<i32>(stack + ((sp * 4) as usize));
        let relPpem: i32 = (arg >> 4) & 15;
        if (ppem == basePpem + relPpem) {
          let mag: i32 = arg & 15;
          let step: i32 = (mag - 7) if (mag >= 8) else (mag - 8);
          let d26: i32 = step * 8; // 1/8th pixel (8 in 26.6)
          if (isCvt) {
            if (idx >= 0 && idx < cvtCount) {
              store<i32>(cvtLocal + ((idx * 4) as usize), load<i32>(cvtLocal + ((idx * 4) as usize)) + d26);
            }
          } else if (idx >= 0 && idx < nPts && idx < 128) {
            let arr: usize = pxX if fvX != 0 else pxY;
            store<i32>(arr + ((idx * 4) as usize), load<i32>(arr + ((idx * 4) as usize)) + d26);
          }
        }
      }
    }
    store<i32>(spPtr, sp);
    store<i32>(statePtr + 0, fvX); store<i32>(statePtr + 4, rp0);
    store<i32>(statePtr + 8, rp1); store<i32>(statePtr + 12, rp2); store<i32>(statePtr + 16, sloop);
  }
}

// Compact TrueType Hinting VM (26.6 fixed-point grid fitting for `fpgm`/`prep`/`glyf`).
// `scratch` needs >= 4096 bytes.
export function ttHintGlyph(
  fontPtr: usize,
  glyphId: i32,
  ppem: i32,
  pts: usize,
  nPts: i32,
  endPts: usize,
  nContours: i32,
  scratch: usize
): i32 {
  if (fontPtr == 0 || ppem <= 0 || pts == 0 || nPts <= 0 || scratch == 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  let iLenPtr: usize = scratch;
  let instrPtr: usize = ttfGetGlyphInstr(fontPtr, glyphId, iLenPtr);
  let iLen: i32 = load<i32>(iLenPtr);
  if (instrPtr == 0 || iLen <= 0) return 0;

  let spPtr: usize = scratch + 4;
  let statePtr: usize = scratch + 8;
  let stack: usize = scratch + 64;     // 128 * 4 = 512
  let pxX: usize = scratch + 576;      // 128 * 4 = 512
  let pxY: usize = scratch + 1088;     // 128 * 4 = 512
  let origX: usize = scratch + 1600;   // 128 * 4 = 512
  let origY: usize = scratch + 2112;   // 128 * 4 = 512
  let touch: usize = scratch + 2624;   // 128 bytes
  let fdefs: usize = scratch + 2752;   // 64 * 8 = 512 bytes
  let cvtLocal: usize = scratch + 3264;// 128 * 4 = 512 bytes

  for (let i: i32 = 0; i < 64; i++) {
    store<i32>(fdefs + ((i * 8) as usize), 0);
    store<i32>(fdefs + ((i * 8 + 4) as usize), 0);
  }

  let uem: i32 = f.unitsPerEm if f.unitsPerEm > 0 else 1000;
  for (let i: i32 = 0; i < nPts && i < 128; i++) {
    let p: usize = pts + ((i * 12) as usize);
    let x26: i32 = (load<i32>(p + 0) * ppem * 64) / uem;
    let y26: i32 = (load<i32>(p + 4) * ppem * 64) / uem;
    store<i32>(pxX + ((i * 4) as usize), x26);
    store<i32>(pxY + ((i * 4) as usize), y26);
    store<i32>(origX + ((i * 4) as usize), x26);
    store<i32>(origY + ((i * 4) as usize), y26);
    store<u8>(touch + (i as usize), 0u8);
  }

  let cvtCount: i32 = 0;
  if (f.cvtOff >= 0) {
    let cvtLen: i32 = ttfFindTableLen(fontPtr, TTF_TAG_CVT);
    cvtCount = (cvtLen >> 1) if (cvtLen > 0) else 64;
    if (cvtCount > 128) cvtCount = 128;
    let cvtPtr: usize = f.data + (f.cvtOff as usize);
    for (let i: i32 = 0; i < cvtCount; i++) {
      store<i32>(cvtLocal + ((i * 4) as usize), (beI16(cvtPtr + ((i * 2) as usize)) * ppem * 64) / uem);
    }
  }

  store<i32>(spPtr, 0);
  store<i32>(statePtr + 0, 1); // fvX = 1
  store<i32>(statePtr + 4, 0); // rp0
  store<i32>(statePtr + 8, 0); // rp1
  store<i32>(statePtr + 12, 0);// rp2
  store<i32>(statePtr + 16, 1);// sloop

  if (f.fpgmOff >= 0) {
    let fpgmLen: i32 = ttfFindTableLen(fontPtr, TTF_TAG_FPGM);
    if (fpgmLen > 0) {
      ttHintExec(f.data, f.data + (f.fpgmOff as usize), fpgmLen, cvtLocal, cvtCount, fdefs, pxX, pxY, origX, origY, touch, nPts, endPts, nContours, ppem, uem, stack, spPtr, statePtr, 0);
    }
  }
  if (f.prepOff >= 0) {
    let prepLen: i32 = ttfFindTableLen(fontPtr, TTF_TAG_PREP);
    if (prepLen > 0) {
      ttHintExec(f.data, f.data + (f.prepOff as usize), prepLen, cvtLocal, cvtCount, fdefs, pxX, pxY, origX, origY, touch, nPts, endPts, nContours, ppem, uem, stack, spPtr, statePtr, 0);
    }
  }
  ttHintExec(f.data, instrPtr, iLen, cvtLocal, cvtCount, fdefs, pxX, pxY, origX, origY, touch, nPts, endPts, nContours, ppem, uem, stack, spPtr, statePtr, 0);

  for (let i: i32 = 0; i < nPts && i < 128; i++) {
    let p: usize = pts + ((i * 12) as usize);
    store<i32>(p + 0, (load<i32>(pxX + ((i * 4) as usize)) * uem) / (ppem * 64));
    store<i32>(p + 4, (load<i32>(pxY + ((i * 4) as usize)) * uem) / (ppem * 64));
  }
  return 1;
}

// Color Bitmap Emoji lookup in `CBLC` + `CBDT` tables (OpenType bitmap strikes, Format 17/18 PNG).
// Writes `{ dataPtr(usize@0), dataLen(i32@8), width(i32@12), height(i32@16), imgFormat(i32@20) }` to `outInfo` (24 bytes).
// Returns 1 if found, 0 otherwise.
export function ttfLookupCbdtGlyph(fontPtr: usize, glyphId: i32, targetPpem: i32, outInfo: usize): i32 {
  if (fontPtr == 0 || glyphId < 0 || outInfo == 0) return 0;
  let cblcOff: i32 = ttfFindTable(fontPtr, TTF_TAG_CBLC);
  let cbdtOff: i32 = ttfFindTable(fontPtr, TTF_TAG_CBDT);
  if (cblcOff < 0 || cbdtOff < 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  let cblc: usize = f.data + (cblcOff as usize);
  let cbdt: usize = f.data + (cbdtOff as usize);
  let numSizes: i32 = beU32(cblc + 4);
  let bestIdx: i32 = -1;
  let bestDiff: i32 = 999999;
  for (let s: i32 = 0; s < numSizes && s < 32; s++) {
    let rec: usize = cblc + ((8 + s * 48) as usize);
    let ppemX: i32 = load<u8>(rec + 44) as i32;
    let d: i32 = (ppemX - targetPpem) if ppemX >= targetPpem else (targetPpem - ppemX + 100);
    if (d < bestDiff) { bestDiff = d; bestIdx = s; }
  }
  if (bestIdx < 0) return 0;
  let sRec: usize = cblc + ((8 + bestIdx * 48) as usize);
  let idxSubOff: i32 = beU32(sRec + 0);
  let numSub: i32 = beU32(sRec + 8);
  for (let k: i32 = 0; k < numSub && k < 128; k++) {
    let arrRec: usize = cblc + ((idxSubOff + k * 8) as usize);
    let firstG: i32 = beU16(arrRec + 0);
    let lastG: i32 = beU16(arrRec + 2);
    if (glyphId >= firstG && glyphId <= lastG) {
      let subOff: i32 = idxSubOff + beU32(arrRec + 4);
      let sub: usize = cblc + (subOff as usize);
      let idxFmt: i32 = beU16(sub + 0);
      let imgFmt: i32 = beU16(sub + 2);
      let baseImgOff: i32 = beU32(sub + 4);
      let gRel: i32 = glyphId - firstG;
      let gOff: i32 = 0;
      let gNext: i32 = 0;
      if (idxFmt == 1) {
        gOff = baseImgOff + beU32(sub + ((8 + gRel * 4) as usize));
        gNext = baseImgOff + beU32(sub + ((8 + (gRel + 1) * 4) as usize));
      } else if (idxFmt == 3) {
        gOff = baseImgOff + beU16(sub + ((8 + gRel * 2) as usize));
        gNext = baseImgOff + beU16(sub + ((8 + (gRel + 1) * 2) as usize));
      } else continue;
      if (gNext <= gOff) return 0;
      let gPtr: usize = cbdt + (gOff as usize);
      if (imgFmt == 17) {
        // smallMetrics (5 bytes) + dataLen (u32) + PNG bytes
        let h: i32 = load<u8>(gPtr + 0) as i32;
        let w: i32 = load<u8>(gPtr + 1) as i32;
        let dLen: i32 = beU32(gPtr + 5);
        store<usize>(outInfo + 0, gPtr + 9);
        store<i32>(outInfo + 8, dLen);
        store<i32>(outInfo + 12, w);
        store<i32>(outInfo + 16, h);
        store<i32>(outInfo + 20, imgFmt);
        return 1;
      } else if (imgFmt == 18) {
        // bigMetrics (8 bytes) + dataLen (u32) + PNG bytes
        let h: i32 = load<u8>(gPtr + 0) as i32;
        let w: i32 = load<u8>(gPtr + 1) as i32;
        let dLen: i32 = beU32(gPtr + 8);
        store<usize>(outInfo + 0, gPtr + 12);
        store<i32>(outInfo + 8, dLen);
        store<i32>(outInfo + 12, w);
        store<i32>(outInfo + 16, h);
        store<i32>(outInfo + 20, imgFmt);
        return 1;
      }
    }
  }
  return 0;
}

// Apple 'sbix' (Standard Bitmap Graphics) PNG emoji lookup.
// Writes `{ dataPtr(usize@0), dataLen(i32@8), width(i32@12), height(i32@16), imgFormat(i32@20) }` to `outInfo`.
export function ttfLookupSbixGlyph(fontPtr: usize, glyphId: i32, targetPpem: i32, outInfo: usize): i32 {
  if (fontPtr == 0 || glyphId < 0 || outInfo == 0) return 0;
  let sbixOff: i32 = ttfFindTable(fontPtr, TTF_TAG_SBIX);
  if (sbixOff < 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  let sbix: usize = f.data + (sbixOff as usize);
  let numStrikes: i32 = beU32(sbix + 4);
  let bestIdx: i32 = -1;
  let bestDiff: i32 = 999999;
  for (let s: i32 = 0; s < numStrikes && s < 32; s++) {
    let sOff: i32 = beU32(sbix + ((8 + s * 4) as usize));
    let ppem: i32 = beU16(sbix + (sOff as usize));
    let d: i32 = (ppem - targetPpem) if ppem >= targetPpem else (targetPpem - ppem + 100);
    if (d < bestDiff) { bestDiff = d; bestIdx = s; }
  }
  if (bestIdx < 0) return 0;
  let sOff: i32 = beU32(sbix + ((8 + bestIdx * 4) as usize));
  let strike: usize = sbix + (sOff as usize);
  let ppem: i32 = beU16(strike + 0);
  let gOff: i32 = beU32(strike + ((4 + glyphId * 4) as usize));
  let gNext: i32 = beU32(strike + ((4 + (glyphId + 1) * 4) as usize));
  if (gNext <= gOff + 8) return 0;
  let gPtr: usize = strike + (gOff as usize);
  let gType: i32 = beU32(gPtr + 4);
  if (gType != 0x706E6720) return 0; // 'png '
  store<usize>(outInfo + 0, gPtr + 8);
  store<i32>(outInfo + 8, gNext - gOff - 8);
  store<i32>(outInfo + 12, ppem);
  store<i32>(outInfo + 16, ppem);
  store<i32>(outInfo + 20, gType);
  return 1;
}

// OpenType 'SVG ' color glyph document lookup.
// Writes `{ docPtr(usize@0), docLen(i32@8), startGid(i32@12), endGid(i32@16) }` to `outInfo` (20 bytes).
// Returns 1 if found, 0 otherwise.
export function ttfLookupSvgGlyph(fontPtr: usize, glyphId: i32, outInfo: usize): i32 {
  if (fontPtr == 0 || glyphId < 0 || outInfo == 0) return 0;
  let svgOff: i32 = ttfFindTable(fontPtr, TTF_TAG_SVG);
  if (svgOff < 0) return 0;
  let f: TtfFont = (fontPtr as TtfFont);
  if (svgOff + 10 > f.len) return 0;
  let svgTbl: usize = f.data + (svgOff as usize);
  let listOff: i32 = beU32(svgTbl + 2);
  if (listOff <= 0 || svgOff + listOff + 2 > f.len) return 0;
  let docList: usize = svgTbl + (listOff as usize);
  let numEntries: i32 = beU16(docList);
  if (numEntries <= 0) return 0;

  let lo: i32 = 0;
  let hi: i32 = numEntries - 1;
  while (lo <= hi) {
    let mid: i32 = (lo + hi) >> 1;
    if (svgOff + listOff + 2 + (mid + 1) * 12 > f.len) return 0;
    let rec: usize = docList + ((2 + mid * 12) as usize);
    let startGid: i32 = beU16(rec + 0);
    let endGid: i32 = beU16(rec + 2);
    if (glyphId < startGid) {
      hi = mid - 1;
    } else if (glyphId > endGid) {
      lo = mid + 1;
    } else {
      let docOff: i32 = beU32(rec + 4);
      let docLen: i32 = beU32(rec + 8);
      if (docOff <= 0 || docLen <= 0 || svgOff + listOff + docOff + docLen > f.len) return 0;
      store<usize>(outInfo + 0, docList + (docOff as usize));
      store<i32>(outInfo + 8, docLen);
      store<i32>(outInfo + 12, startGid);
      store<i32>(outInfo + 16, endGid);
      return 1;
    }
  }
  return 0;
}
