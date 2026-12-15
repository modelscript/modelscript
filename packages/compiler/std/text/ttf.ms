// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation SFNT / TrueType / OpenType / WOFF1 table parser.
// Runs identically on bare-metal x86-64 and WASM using caller-provided buffers.
import { inflateZlib } from "./inflate";
import { decompressBrotli } from "./brotli";

export const TTF_TAG_HEAD: i32 = 0x68656164; // 'head'
export const TTF_TAG_MAXP: i32 = 0x6D617870; // 'maxp'
export const TTF_TAG_HHEA: i32 = 0x68686561; // 'hhea'
export const TTF_TAG_HMTX: i32 = 0x686D7478; // 'hmtx'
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
export const TTF_TAG_GVAR: i32 = 0x67766172; // 'gvar'
export const TTF_TAG_HVAR: i32 = 0x48564152; // 'HVAR'
export const TTF_TAG_FPGM: i32 = 0x6670676D; // 'fpgm'
export const TTF_TAG_PREP: i32 = 0x70726570; // 'prep'
export const TTF_TAG_CVT:  i32 = 0x63767420; // 'cvt '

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

export function ttfFindTable(fontPtr: usize, tag: i32): i32 {
  if (fontPtr == 0) return -1;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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
    for (let p: i32 = 0; p < pad; p++) store<u8>(outSfntBuf + ((outOff + origLen + p) as usize), 0 as u8);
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
    if ((tag == TTF_TAG_GLYF || tag == TTF_TAG_LOCA) && xformVer == 0) {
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
  for (let i: i32 = 0; i < numTables; i++) {
    let m: usize = metaTbls + ((i * 16) as usize);
    let tag: i32 = load<i32>(m + 0);
    let origLen: i32 = load<i32>(m + 8);
    let streamLen: i32 = load<i32>(m + 12);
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
    for (let p: i32 = 0; p < pad; p++) store<u8>(outSfntBuf + ((outOff + streamLen + p) as usize), 0 as u8);
    srcOff += streamLen;
    outOff += streamLen + pad;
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

function colrV1EmitPaint(
  colr: usize,
  cpal: usize,
  colorsOff: i32,
  layerListPtr: usize,
  paintOff: i32,
  curGid: i32,
  outLayers: usize,
  curIdx: i32,
  maxLayers: i32,
  depth: i32
): i32 {
  if (depth > 16 || curIdx >= maxLayers || paintOff <= 0) return curIdx;
  let p: usize = colr + (paintOff as usize);
  let fmt: i32 = load<u8>(p) as i32;
  if (fmt == 1) {
    // PaintColrLayers: numLayers (u8) at +1, firstLayerIndex (u32) at +2
    let nL: i32 = load<u8>(p + 1) as i32;
    let firstIdx: i32 = beU32(p + 2);
    if (layerListPtr != 0) {
      for (let i: i32 = 0; i < nL && curIdx < maxLayers; i++) {
        let childOff: i32 = beU32(layerListPtr + ((4 + (firstIdx + i) * 4) as usize));
        curIdx = colrV1EmitPaint(colr, cpal, colorsOff, layerListPtr, childOff, curGid, outLayers, curIdx, maxLayers, depth + 1);
      }
    }
    return curIdx;
  }
  if (fmt == 2 || fmt == 3) {
    // PaintSolid / PaintVarSolid: paletteIndex (u16) at +1, alpha (F2Dot14) at +3
    let palIdx: i32 = beU16(p + 1);
    let aF214: i32 = beI16(p + 3);
    let tmpAlpha: i32 = 255;
    let cPtr: usize = cpal + ((colorsOff + palIdx * 4) as usize);
    let rgb: i32 = 0x00FFFFFF;
    let alpha: i32 = 255;
    if (palIdx != 0xFFFF) {
      let b: i32 = load<u8>(cPtr + 0) as i32;
      let g: i32 = load<u8>(cPtr + 1) as i32;
      let r: i32 = load<u8>(cPtr + 2) as i32;
      alpha = load<u8>(cPtr + 3) as i32;
      rgb = (r << 16) | (g << 8) | b;
    }
    tmpAlpha = (alpha * aF214) >> 14;
    if (tmpAlpha < 0) tmpAlpha = 0;
    if (tmpAlpha > 255) tmpAlpha = 255;
    if (curGid >= 0 && curIdx < maxLayers) {
      let dst: usize = outLayers + ((curIdx * 12) as usize);
      store<i32>(dst + 0, curGid);
      store<i32>(dst + 4, rgb);
      store<i32>(dst + 8, tmpAlpha);
      curIdx += 1;
    }
    return curIdx;
  }
  if (fmt == 4 || fmt == 6 || fmt == 8) {
    // PaintLinearGradient / Radial / Sweep: colorLineOffset (Offset24) at +1
    let clOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    let cl: usize = p + (clOff as usize);
    let nStops: i32 = beU16(cl + 1);
    if (nStops > 0 && curGid >= 0 && curIdx < maxLayers) {
      let palIdx: i32 = beU16(cl + 5); // first stop paletteIndex
      let aF214: i32 = beI16(cl + 7);
      let rgb: i32 = 0x00FFFFFF;
      let alpha: i32 = 255;
      if (palIdx != 0xFFFF) {
        let cPtr: usize = cpal + ((colorsOff + palIdx * 4) as usize);
        rgb = ((load<u8>(cPtr + 2) as i32) << 16) | ((load<u8>(cPtr + 1) as i32) << 8) | (load<u8>(cPtr + 0) as i32);
        alpha = ((load<u8>(cPtr + 3) as i32) * aF214) >> 14;
      }
      let dst: usize = outLayers + ((curIdx * 12) as usize);
      store<i32>(dst + 0, curGid);
      store<i32>(dst + 4, rgb);
      store<i32>(dst + 8, alpha);
      curIdx += 1;
    }
    return curIdx;
  }
  if (fmt == 10) {
    // PaintGlyph: paintOffset (Offset24) at +1, glyphID (u16) at +4
    let subOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    let gid: i32 = beU16(p + 4);
    return colrV1EmitPaint(colr, cpal, colorsOff, layerListPtr, paintOff + subOff, gid, outLayers, curIdx, maxLayers, depth + 1);
  }
  if (fmt == 12 || fmt == 14 || fmt == 16 || fmt == 18 || fmt == 20 || fmt == 22 || fmt == 24 || fmt == 26 || fmt == 28 || fmt == 30) {
    // Transform / Translate / Scale / Rotate / Skew wrappers: paintOffset (Offset24) at +1
    let subOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    return colrV1EmitPaint(colr, cpal, colorsOff, layerListPtr, paintOff + subOff, curGid, outLayers, curIdx, maxLayers, depth + 1);
  }
  if (fmt == 32) {
    // PaintComposite: sourcePaintOffset (Offset24) at +1, mode (u8) at +4, backdropPaintOffset (Offset24) at +5
    let srcOff: i32 = ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
    let bdOff: i32 = ((load<u8>(p + 5) as i32) << 16) | ((load<u8>(p + 6) as i32) << 8) | (load<u8>(p + 7) as i32);
    curIdx = colrV1EmitPaint(colr, cpal, colorsOff, layerListPtr, paintOff + bdOff, curGid, outLayers, curIdx, maxLayers, depth + 1);
    curIdx = colrV1EmitPaint(colr, cpal, colorsOff, layerListPtr, paintOff + srcOff, curGid, outLayers, curIdx, maxLayers, depth + 1);
    return curIdx;
  }
  return curIdx;
}

// Lookup COLR/CPAL (v0 or v1) color layers for `glyphId`.
// `outLayers` holds 12-byte records `{ layerGid: i32, rgb: i32, alpha: i32 }`.
// Returns number of color layers (0 if monochrome).
export function ttfGetColorLayers(fontPtr: usize, glyphId: i32, outLayers: usize, maxLayers: i32): i32 {
  if (fontPtr == 0 || outLayers == 0 || maxLayers <= 0) return 0;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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
      let layerListPtr: usize = (layerListOff > 0) ? (colr + (layerListOff as usize)) : 0;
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
          return colrV1EmitPaint(colr, cpal, colorsOff, layerListPtr, baseGlyphListOff + pOff, -1, outLayers, 0, maxLayers, 0);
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
      let outCnt: i32 = nLayers < maxLayers ? nLayers : maxLayers;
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
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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
    let g: i32 = glyphId < mapCnt ? glyphId : (mapCnt - 1);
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
      let d: i32 = r < wordDeltaCnt ? beI16(rowPtr + ((r * 2) as usize)) : gvarReadDeltaByte(rowPtr, load<u8>(rowPtr + ((wordDeltaCnt + r) as usize)) as i32);
      deltaSum += (d * scalar) >> 14;
    }
  }
  return deltaSum;
}

export function ttfGetHMetrics(fontPtr: usize, glyphId: i32, outAdv: usize, outLsb: usize): void {
  if (fontPtr == 0) return;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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

export function ttfGetKerning(fontPtr: usize, leftGid: i32, rightGid: i32): i32 {
  if (fontPtr == 0) return 0;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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

    let subDx: i32 = (flags & 0x02) != 0 ? dxOff + arg1 : dxOff;
    let subDy: i32 = (flags & 0x02) != 0 ? dyOff + arg2 : dyOff;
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
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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
        let targetIdx: usize = b0 == 10 ? lsubrIdx : gsubrIdx;
        let bias: i32 = b0 == 10 ? lsubrBias : gsubrBias;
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
      let idx: i32 = (b0 == 21 && (sp & 1) != 0) ? 1 : (b0 != 21 && sp > 1 ? 1 : 0);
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
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (axisIdx == 0) f.varNorm0 = norm2_14;
  else if (axisIdx == 1) f.varNorm1 = norm2_14;
  else if (axisIdx == 2) f.varNorm2 = norm2_14;
  else if (axisIdx == 3) f.varNorm3 = norm2_14;
}

export function ttfSetAxis(fontPtr: usize, axisTag: i32, val16_16: i32): i32 {
  if (fontPtr == 0) return 0;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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
        norm = (((v - defV) * (16384 as i64)) / (maxV - defV)) as i32;
      } else if (v < defV && defV > minV) {
        if (v < minV) v = minV;
        norm = -((((defV - v) * (16384 as i64)) / (defV - minV)) as i32);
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
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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
      if (load<u8>(p) == (0 as u8)) p += 1; // 0 = all points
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
    let coord: i32 = (a == 0) ? f.varNorm0 : ((a == 1) ? f.varNorm1 : ((a == 2) ? f.varNorm2 : f.varNorm3));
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

function cff2ReadContours(
  fontPtr: usize,
  glyphId: i32,
  outPts: usize,
  maxPts: i32,
  outEndPts: usize,
  maxContours: i32,
  outNumContours: usize
): i32 {
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  if (f.cff2Off < 0 || f.cff2Off + 5 > f.len) return -1;
  let cff2: usize = f.data + (f.cff2Off as usize);
  let hdrSize: i32 = load<u8>(cff2 + 2) as i32;
  let topDictLen: i32 = beU16(cff2 + 3);
  if (f.cff2Off + hdrSize + topDictLen > f.len) return -1;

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

  let ivs: usize = (ivsOff > 0 && f.cff2Off + ivsOff + 8 <= f.len) ? (cff2 + (ivsOff as usize)) : 0;
  let cp: usize = csIdx + (gStart as usize);
  let cpEnd: usize = csIdx + (gEnd as usize);
  let st0: i32 = 0; let st1: i32 = 0; let st2: i32 = 0; let st3: i32 = 0;
  let st4: i32 = 0; let st5: i32 = 0; let st6: i32 = 0; let st7: i32 = 0;
  let st8: i32 = 0; let st9: i32 = 0; let st10: i32 = 0; let st11: i32 = 0;
  let st12: i32 = 0; let st13: i32 = 0; let st14: i32 = 0; let st15: i32 = 0;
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
      let v: i32 = b0 - 139;
      if (sp == 0) st0 = v; else if (sp == 1) st1 = v; else if (sp == 2) st2 = v; else if (sp == 3) st3 = v;
      else if (sp == 4) st4 = v; else if (sp == 5) st5 = v; else if (sp == 6) st6 = v; else if (sp == 7) st7 = v;
      else if (sp == 8) st8 = v; else if (sp == 9) st9 = v; else if (sp == 10) st10 = v; else if (sp == 11) st11 = v;
      else if (sp == 12) st12 = v; else if (sp == 13) st13 = v; else if (sp == 14) st14 = v; else if (sp == 15) st15 = v;
      if (sp < 16) sp += 1;
    } else if (b0 >= 247 && b0 <= 250) {
      let b1: i32 = load<u8>(cp) as i32; cp += 1;
      let v: i32 = (b0 - 247) * 256 + b1 + 108;
      if (sp == 0) st0 = v; else if (sp == 1) st1 = v; else if (sp == 2) st2 = v; else if (sp == 3) st3 = v;
      else if (sp == 4) st4 = v; else if (sp == 5) st5 = v; else if (sp == 6) st6 = v; else if (sp == 7) st7 = v;
      else if (sp == 8) st8 = v; else if (sp == 9) st9 = v; else if (sp == 10) st10 = v; else if (sp == 11) st11 = v;
      else if (sp == 12) st12 = v; else if (sp == 13) st13 = v; else if (sp == 14) st14 = v; else if (sp == 15) st15 = v;
      if (sp < 16) sp += 1;
    } else if (b0 >= 251 && b0 <= 254) {
      let b1: i32 = load<u8>(cp) as i32; cp += 1;
      let v: i32 = -(b0 - 251) * 256 - b1 - 108;
      if (sp == 0) st0 = v; else if (sp == 1) st1 = v; else if (sp == 2) st2 = v; else if (sp == 3) st3 = v;
      else if (sp == 4) st4 = v; else if (sp == 5) st5 = v; else if (sp == 6) st6 = v; else if (sp == 7) st7 = v;
      else if (sp == 8) st8 = v; else if (sp == 9) st9 = v; else if (sp == 10) st10 = v; else if (sp == 11) st11 = v;
      else if (sp == 12) st12 = v; else if (sp == 13) st13 = v; else if (sp == 14) st14 = v; else if (sp == 15) st15 = v;
      if (sp < 16) sp += 1;
    } else if (b0 == 28) {
      let v: i32 = beI16(cp); cp += 2;
      if (sp == 0) st0 = v; else if (sp == 1) st1 = v; else if (sp == 2) st2 = v; else if (sp == 3) st3 = v;
      else if (sp == 4) st4 = v; else if (sp == 5) st5 = v; else if (sp == 6) st6 = v; else if (sp == 7) st7 = v;
      else if (sp == 8) st8 = v; else if (sp == 9) st9 = v; else if (sp == 10) st10 = v; else if (sp == 11) st11 = v;
      else if (sp == 12) st12 = v; else if (sp == 13) st13 = v; else if (sp == 14) st14 = v; else if (sp == 15) st15 = v;
      if (sp < 16) sp += 1;
    } else if (b0 == 255) {
      let v: i32 = beI16(cp); cp += 4;
      if (sp == 0) st0 = v; else if (sp == 1) st1 = v; else if (sp == 2) st2 = v; else if (sp == 3) st3 = v;
      else if (sp == 4) st4 = v; else if (sp == 5) st5 = v; else if (sp == 6) st6 = v; else if (sp == 7) st7 = v;
      if (sp < 16) sp += 1;
    } else if (b0 == 15) {
      // vsindex
      if (sp >= 1) vsIndex = st0;
      sp = 0;
    } else if (b0 == 16 && sp >= 2) {
      // blend: N is top of stack; base[0..N-1], deltas[N..N + N*R - 1]
      let nArgs: i32 = (sp == 1) ? st0 : ((sp == 2) ? st1 : ((sp == 3) ? st2 : ((sp == 4) ? st3 : ((sp == 5) ? st4 : ((sp == 6) ? st5 : ((sp == 7) ? st6 : ((sp == 8) ? st7 : ((sp == 9) ? st8 : ((sp == 10) ? st9 : ((sp == 11) ? st10 : ((sp == 12) ? st11 : st12)))))))))));
      let rem: i32 = sp - 1 - nArgs;
      if (nArgs > 0 && rem > 0 && ivs != 0) {
        let regCnt: i32 = rem / nArgs;
        for (let a: i32 = 0; a < nArgs; a++) {
          let baseVal: i32 = (a == 0) ? st0 : ((a == 1) ? st1 : ((a == 2) ? st2 : ((a == 3) ? st3 : st4)));
          let deltaSum: i32 = 0;
          for (let r: i32 = 0; r < regCnt; r++) {
            let dIdx: i32 = nArgs + a * regCnt + r;
            let dVal: i32 = (dIdx == 1) ? st1 : ((dIdx == 2) ? st2 : ((dIdx == 3) ? st3 : ((dIdx == 4) ? st4 : ((dIdx == 5) ? st5 : ((dIdx == 6) ? st6 : ((dIdx == 7) ? st7 : ((dIdx == 8) ? st8 : ((dIdx == 9) ? st9 : ((dIdx == 10) ? st10 : st11)))))))));
            let sc: i32 = cff2ComputeRegionScalar(f, ivs, vsIndex, r);
            deltaSum += (dVal * sc) >> 14;
          }
          let res: i32 = baseVal + deltaSum;
          if (a == 0) st0 = res; else if (a == 1) st1 = res; else if (a == 2) st2 = res; else if (a == 3) st3 = res; else st4 = res;
        }
        sp = nArgs;
      } else {
        sp = nArgs;
      }
    } else if (b0 == 21 && sp >= 2) {
      if (nPts > 0 && nCont < maxContours) { store<i32>(outEndPts + ((nCont * 4) as usize), nPts - 1); nCont += 1; }
      curX += st0; curY += st1;
      nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1); sp = 0;
    } else if (b0 == 22 && sp >= 1) {
      if (nPts > 0 && nCont < maxContours) { store<i32>(outEndPts + ((nCont * 4) as usize), nPts - 1); nCont += 1; }
      curX += st0;
      nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1); sp = 0;
    } else if (b0 == 4 && sp >= 1) {
      if (nPts > 0 && nCont < maxContours) { store<i32>(outEndPts + ((nCont * 4) as usize), nPts - 1); nCont += 1; }
      curY += st0;
      nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1); sp = 0;
    } else if (b0 == 5 && sp >= 2) {
      curX += st0; curY += st1;
      nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1); sp = 0;
    } else if (b0 == 6 && sp >= 1) {
      curX += st0; nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1);
      if (sp >= 2) { curY += st1; nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1); }
      if (sp >= 3) { curX += st2; nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1); }
      if (sp >= 4) { curY += st3; nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1); }
      sp = 0;
    } else if (b0 == 7 && sp >= 1) {
      curY += st0; nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1);
      if (sp >= 2) { curX += st1; nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1); }
      if (sp >= 3) { curY += st2; nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1); }
      if (sp >= 4) { curX += st3; nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1); }
      sp = 0;
    } else if (b0 == 8 && sp >= 6) {
      let c1x: i32 = curX + st0; let c1y: i32 = curY + st1;
      let c2x: i32 = c1x + st2; let c2y: i32 = c1y + st3;
      curX = c2x + st4; curY = c2y + st5;
      nPts = cffEmitPt(outPts, nPts, maxPts, c1x, c1y, 2);
      nPts = cffEmitPt(outPts, nPts, maxPts, c2x, c2y, 2);
      nPts = cffEmitPt(outPts, nPts, maxPts, curX, curY, 1);
      sp = 0;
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
  let f: TtfFont = changetype<TtfFont>(fontPtr);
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
